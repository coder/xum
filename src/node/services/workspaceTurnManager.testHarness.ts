import assert from "node:assert";
import * as path from "path";
import type { Layer } from "effect";
import type { Config } from "@/node/config";
import type { AIService } from "@/node/services/aiService";
import { isActiveWorkflowRunStatus } from "@/common/types/workflow";
import type { SessionLocksTag } from "@/node/services/di/tags";
import { HistoryService } from "@/node/services/historyService";
import { historyServiceWithLocks } from "@/node/services/testHistoryService";
import {
  buildAgentTaskIndex,
  countActiveAgentTasks,
  hasActiveDescendantAgentTasksUsingIndex,
  isDescendantAgentTaskUsingParentById,
  listAgentTaskWorkspaces,
  resolveWorkspaceAISettings,
} from "@/node/services/agentTaskIndex";
import { buildParentAiSettingsFallbacks } from "@/node/services/agentTaskReawakenAi";
import type { InitStateManager } from "@/node/services/initStateManager";
import type { StreamManager } from "@/node/services/streamManager";
import { ForegroundWaitBackgroundedError } from "@/node/services/taskService";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { WorkflowRunStore } from "@/node/services/workflows/WorkflowRunStore";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import type {
  BackgroundableForegroundWaiter,
  WorkspaceHost,
  WorkspaceTurnManagerHost,
  QueueCutAttributionSnapshot,
} from "@/node/services/taskWorkspaceSeam";
import {
  createAIServiceMocks,
  createMockInitStateManager,
  createWorkspaceServiceMocks,
  runWithTaskTreeHold,
  createTestConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  stubStableIds,
} from "@/node/services/taskService.testHarness";
import type { mock } from "bun:test";
import { expect } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";

type WorkspaceTurnManagerHostFake = WorkspaceTurnManagerHost & {
  backgroundForegroundWaitsForWorkspace(workspaceId: string): number;
};

function createWorkspaceTurnManagerHost(
  config: Config,
  workspaceService: WorkspaceHost,
  aiService: AIService,
  terminalAttentionStore: TerminalAttentionStore
): WorkspaceTurnManagerHostFake {
  const lifecycleLocks = new MutexMap<string>();
  // Each workspace's stop generation, as TaskStopLatch keeps it: a Stop bumps it.
  const stopEpochs = new Map<string, number>();
  const foregroundWaiters = new Map<string, Set<BackgroundableForegroundWaiter>>();
  const foregroundAwaitCounts = new Map<string, number>();
  // Tree and activity rules come from the production predicates so this host cannot drift from
  // TaskService (queued tasks, archived streams, the streaming fallback, agent-ID normalization).
  const isStreaming = (workspaceId: string) => aiService.isStreaming(workspaceId);
  const isDescendant = (
    cfg: ReturnType<Config["loadConfigOrDefault"]>,
    ancestorWorkspaceId: string,
    taskId: string
  ) =>
    isDescendantAgentTaskUsingParentById(
      buildAgentTaskIndex(cfg).parentById,
      ancestorWorkspaceId,
      taskId
    );
  const backgroundForegroundWaitsForWorkspace = (workspaceId: string) => {
    let signaled = 0;
    for (const waiter of foregroundWaiters.get(workspaceId) ?? []) {
      waiter.cleanup();
      waiter.reject(new ForegroundWaitBackgroundedError());
      signaled += 1;
    }
    return signaled;
  };
  return {
    acquireTaskCreationLock: () =>
      Promise.resolve({
        [Symbol.asyncDispose]: () => Promise.resolve(),
      }),
    backgroundForegroundWaitIfQueued: (enabled, workspaceId) => {
      if (
        !enabled ||
        workspaceId == null ||
        !workspaceService.hasQueuedMessages(workspaceId, "tool-end")
      )
        return;
      backgroundForegroundWaitsForWorkspace(workspaceId);
    },
    backgroundForegroundWaitsForWorkspace,
    buildParentAiSettingsFallbacks,
    bumpWorkspaceStopEpoch: (workspaceId) => {
      stopEpochs.set(workspaceId, (stopEpochs.get(workspaceId) ?? 0) + 1);
    },
    getWorkspaceStopEpoch: (workspaceId) => stopEpochs.get(workspaceId) ?? 0,
    isWorkspaceHardStopped: () => Promise.resolve(false),
    onWorkspaceTurnRegistrationReleased: () => undefined,
    onWorkspaceTurnRegistered: () => undefined,
    countActiveAgentTasks: (cfg) =>
      countActiveAgentTasks(listAgentTaskWorkspaces(cfg), {
        isStreaming,
        isForegroundAwaiting: (workspaceId) => foregroundAwaitCounts.has(workspaceId),
      }),
    editWorkspaceEntry: async (workspaceId, updater, options) => {
      let found = false;
      await config.editConfig((cfg) => {
        for (const project of cfg.projects.values()) {
          const workspace = project.workspaces.find((candidate) => candidate.id === workspaceId);
          if (workspace != null) {
            updater(workspace, cfg);
            found = true;
            break;
          }
        }
        return cfg;
      });
      if (!found && options?.allowMissing !== true)
        throw new Error("Workspace not found: " + workspaceId);
      return found;
    },
    emitWorkspaceMetadata: () => Promise.resolve(),
    enqueueTerminalAttention: async (params) => {
      await terminalAttentionStore.enqueueIfAbsent(params);
    },
    hasActiveDescendantAgentTasks: (cfg, workspaceId) =>
      hasActiveDescendantAgentTasksUsingIndex(buildAgentTaskIndex(cfg), workspaceId, isStreaming),
    heldWorkspaceTurnCorrelation: () => undefined,
    isDescendantAgentTaskInConfig: isDescendant,
    isForegroundAwaiting: (workspaceId) => foregroundAwaitCounts.has(workspaceId),
    // Without TaskService's agent discovery only the built-in plan agent is plan-like, and no
    // plan file is read; suites that need either use createTaskServiceStack.
    isPlanLikeAgentInWorkspace: (_workspaceId, agentId) => Promise.resolve(agentId === "plan"),
    latchWorkspaceStopsInProgress: () => () => undefined,
    listActiveBackgroundWorkflowRunIds: async (workspaceId, referencedRunIds) => {
      if (referencedRunIds.length === 0) return [];
      const runs = await new WorkflowRunStore({
        sessionDir: path.join(config.sessionsDir, workspaceId),
      }).listRuns();
      return runs
        .filter(
          (run) =>
            referencedRunIds.includes(run.id) &&
            run.workspaceId === workspaceId &&
            isActiveWorkflowRunStatus(run.status)
        )
        .map((run) => run.id);
    },
    listActiveWorkflowRunIdsForWorkspaceStrict: async (workspaceId) => {
      const runStore = new WorkflowRunStore({
        sessionDir: path.join(config.sessionsDir, workspaceId),
      });
      const runs = await runStore.listRunsForActivityScan();
      return runs
        .filter(
          (run) =>
            run.workspaceId === workspaceId &&
            run.parentWorkflow == null &&
            isActiveWorkflowRunStatus(run.status)
        )
        .map((run) => run.id);
    },
    listAgentReferencedWorkflowRunIds: () => Promise.resolve([]),
    listAgentTaskExecutionEntries: listAgentTaskWorkspaces,
    markTaskForegroundRelevant: () => undefined,
    maybeStartPatchGenerationForReportedTask: () => Promise.resolve(),
    waitForPatchGeneration: () => Promise.resolve(),
    registerBackgroundableForegroundWaiter: (workspaceId, waiter) => {
      const waiters = foregroundWaiters.get(workspaceId) ?? new Set();
      waiters.add(waiter);
      foregroundWaiters.set(workspaceId, waiters);
    },
    readProposedPlan: () => Promise.resolve(null),
    releaseRetainedStopLatches: () => undefined,
    resolveWorkspaceAISettings,
    scheduleMaybeStartQueuedTasks: () => undefined,
    scheduleTerminalAttentionDrain: () => undefined,
    startForegroundAwait: (workspaceId) => {
      foregroundAwaitCounts.set(workspaceId, (foregroundAwaitCounts.get(workspaceId) ?? 0) + 1);
      return () => {
        const count = foregroundAwaitCounts.get(workspaceId) ?? 0;
        if (count <= 1) foregroundAwaitCounts.delete(workspaceId);
        else foregroundAwaitCounts.set(workspaceId, count - 1);
      };
    },
    unregisterBackgroundableForegroundWaiter: (workspaceId, waiter) => {
      const waiters = foregroundWaiters.get(workspaceId);
      waiters?.delete(waiter);
      if (waiters?.size === 0) foregroundWaiters.delete(workspaceId);
    },
    withTaskTreeLifecycleLock: (workspaceId, operation) =>
      lifecycleLocks.withLock(workspaceId, () => runWithTaskTreeHold(operation)),
  };
}

export function createWorkspaceTurnManagerHarness(
  config: Config,
  overrides?: {
    historyService?: HistoryService;
    /** The SessionLocks layer of the default history service, e.g. withForeignHolders. */
    locks?: Layer.Layer<SessionLocksTag>;
    aiService?: AIService;
    workspaceService?: WorkspaceHost;
    initStateManager?: InitStateManager;
    streamManager?: StreamManager;
  }
): {
  historyService: HistoryService;
  taskService: WorkspaceTurnManager;
  taskHost: WorkspaceTurnManagerHostFake;
  aiService: AIService;
  workspaceService: WorkspaceHost;
  initStateManager: InitStateManager;
} {
  assert(
    overrides?.historyService == null || overrides.locks == null,
    "createWorkspaceTurnManagerHarness: locks only configures the default history service"
  );
  const historyService =
    overrides?.historyService ??
    (overrides?.locks != null
      ? historyServiceWithLocks(config, overrides.locks)
      : new HistoryService(config));
  const aiService = overrides?.aiService ?? createAIServiceMocks(config).aiService;
  const workspaceService =
    overrides?.workspaceService ?? createWorkspaceServiceMocks().workspaceService;
  const initStateManager = overrides?.initStateManager ?? createMockInitStateManager();
  const terminalAttentionStore = new TerminalAttentionStore(config);
  const taskHost = createWorkspaceTurnManagerHost(
    config,
    workspaceService,
    aiService,
    terminalAttentionStore
  );
  const taskService = new WorkspaceTurnManager(
    config,
    historyService,
    aiService,
    workspaceService,
    initStateManager,
    taskHost,
    terminalAttentionStore,
    overrides?.streamManager
  );

  return {
    historyService,
    taskService,
    taskHost,
    aiService,
    workspaceService,
    initStateManager,
  };
}

// Helpers shared by the workspaceTurnManager.*.test.ts section files, moved verbatim when
// workspaceTurnManager.test.ts was split; the describe-level ones that used the suite's
// rootDir now take it as their first parameter.
export async function startWorkspaceTurnForTest(
  rootDir: string,
  options: {
    stableIds?: string[];
    disposable?: boolean;
    sendMessage?: ReturnType<typeof mock>;
    remove?: ReturnType<typeof mock>;
    isStreaming?: ReturnType<typeof mock>;
    hasQueuedMessages?: ReturnType<typeof mock>;
    hasPendingQueuedOrPreparingTurn?: ReturnType<typeof mock>;
    hasPendingBashMonitorWakeContinuation?: ReturnType<typeof mock>;
    hasPendingWorkspaceTurnContinuation?: ReturnType<typeof mock>;
    getQueueCutCutter?: ReturnType<typeof mock>;
    hasPendingAutoRetry?: ReturnType<typeof mock>;
    waitForPendingStreamErrorRecoveryDecision?: ReturnType<typeof mock>;
  } = {}
) {
  const config = await createTestConfig(rootDir);
  stubStableIds(config, options.stableIds ?? ["handle", "turn"]);
  const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);

  const createWorkspace = makeWorkspaceTurnCreateMock(config, projectPath);
  const workspaceMocks = createWorkspaceServiceMocks({ create: createWorkspace, ...options });
  const aiMocks = createAIServiceMocks(config, {
    ...(options.isStreaming != null ? { isStreaming: options.isStreaming } : {}),
  });
  const { historyService, taskService, taskHost } = createWorkspaceTurnManagerHarness(config, {
    aiService: aiMocks.aiService,
    workspaceService: workspaceMocks.workspaceService,
  });

  const created = await taskService.createWorkspaceTurn({
    ownerWorkspaceId: parentId,
    prompt: "Summarize",
    title: "Workspace turn",
    workspace: { mode: "new", ...(options.disposable === true ? { disposable: true } : {}) },
  });
  expect(created.success).toBe(true);
  if (!created.success) {
    throw new Error(created.error);
  }

  return {
    config,
    parentId,
    projectPath,
    taskService,
    taskHost,
    workspaceMocks,
    aiMocks,
    historyService,
    created: created.data,
  };
}

export async function finalizeWorkspaceTurnStreamEndForTest(
  taskService: WorkspaceTurnManager,
  event: StreamEndEvent
): Promise<boolean> {
  const internal = taskService as unknown as {
    captureQueueCutAttributionSnapshot: (workspaceId: string) => QueueCutAttributionSnapshot;
    finalizeWorkspaceTurnFromStreamEnd: (
      event: StreamEndEvent,
      queueCutSnapshot: QueueCutAttributionSnapshot
    ) => Promise<boolean>;
  };
  return await internal.finalizeWorkspaceTurnFromStreamEnd(
    event,
    internal.captureQueueCutAttributionSnapshot(event.workspaceId)
  );
}
