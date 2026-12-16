// Helpers shared by the taskService.*.test.ts files. They were moved here verbatim when
// taskService.test.ts was split by section; each split file wraps its tests in
// describe("TaskService") and calls registerTaskServiceTestRoot() so full test names and the
// per-test temp root are unchanged.
import type { DesktopInputCoordinator } from "@/node/services/desktop/DesktopInputCoordinator";
import * as path from "path";
import { expect, mock, spyOn } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import {
  TASK_TERMINATION_STOP_STREAM_AGGREGATE_TIMEOUT_MS,
  TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS,
} from "@/constants/terminationTimeouts";
import type { Config } from "@/node/config";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { type Workspace as WorkspaceConfigEntry } from "@/node/config";
import type { HistoryService } from "@/node/services/historyService";
import {
  isolateHostHome,
  type IsolatedHostHome,
} from "@/node/services/hostHomeIsolation.testHarness";
import { __closeFileSinkForTests, __resetFileSinkForTests } from "@/node/services/log";
import { upsertSubagentReportArtifact } from "@/node/services/subagentReportArtifacts";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type { WorkspaceGoalService } from "@/node/services/workspaceGoalService";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { Ok, type Result } from "@/common/types/result";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { isDynamicToolPart, type DynamicToolPart } from "@/common/types/toolParts";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { AIService } from "@/node/services/aiService";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import type { InitStateManager } from "@/node/services/initStateManager";
import assert from "node:assert";
import {
  createAIServiceMocks,
  createTestConfig,
  createTaskServiceStack,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  findWorkspaceInConfig,
  projectWorkspace,
  saveLocalParentWorkspace,
  saveWorkspaces,
  stubStableIds,
  takeTerminalAttentionDrainFailures,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnManagerInternals,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";

/**
 * Per-test temp root. Each split file owns its `rootDir` and installs it with
 *   let rootDir: string;
 *   beforeEach(async () => { rootDir = await createTaskServiceTestRoot(); });
 *   afterEach(async () => { await removeTaskServiceTestRoot(rootDir); });
 * so no mutable state is shared across files; helpers below take the root as a parameter.
 *
 * The root also isolates the runtime user's home (HOME, USERPROFILE, XUM_ROOT and os.homedir())
 * from creation to removal. Every agent-task reservation resolves its agent definition, which
 * scans the global plugin roots (<XUM_ROOT>/plugins and ~/.agents/plugins). Without the isolation
 * these tests read, and wait on, the plugins installed on the machine that runs them. At most one
 * root is live at a time: the next root's creation ends the isolation of a root whose removal was
 * skipped, so the os.homedir() spy never nests, and removing a root ends only its own isolation.
 *
 * The os.homedir() override is a spy, so Bun's global mock.restore() also ends it. HOME and
 * XUM_ROOT stay isolated, but "~" expansion falls back to the real home until the root is removed.
 */
let isolation: { rootDir: string; home: IsolatedHostHome } | undefined;

async function releaseIsolation(): Promise<void> {
  if (isolation === undefined) return;
  const { home } = isolation;
  isolation = undefined;
  // The log file sink opens inside the isolated home. Wait until every descriptor of the sink is
  // closed (the open stream, and a rotation's or clear's stream that is in flight) before that
  // folder is deleted, because Windows cannot delete an open file. The sink stays closed while the
  // folder goes, so a late log line cannot reopen it. Then the next log line opens it under the
  // restored home.
  await __closeFileSinkForTests();
  home.restore();
  __resetFileSinkForTests();
}

export async function createTaskServiceTestRoot(): Promise<string> {
  await releaseIsolation();
  const rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-taskService-"));
  isolation = { rootDir, home: isolateHostHome("task-service-host-home") };
  // A log sink that an earlier test opened under the host's home would keep writing there.
  __resetFileSinkForTests();
  return rootDir;
}

export async function removeTaskServiceTestRoot(rootDir: string): Promise<void> {
  try {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  } finally {
    if (isolation?.rootDir === rootDir) await releaseIsolation();
  }
}

export async function collectFullHistory(service: HistoryService, workspaceId: string) {
  const messages: MuxMessage[] = [];
  const result = await service.iterateFullHistory(workspaceId, "forward", (chunk) => {
    messages.push(...chunk);
  });
  assert(result.success, `collectFullHistory failed: ${result.success ? "" : result.error}`);
  return messages;
}

/**
 * Seed a live workspace-turn registration directly: the record goes through the real store, then
 * the owner's private registration map is written. Prefer startLiveWorkspaceTurn, which gets the
 * same state from createWorkspaceTurn. This seed remains only for states that producer cannot
 * reach in the test's scenario: a race window inside a spied step, an owner/target pair no turn
 * can create, or a tree already at its task capacity. "reserved" / "accepted" mirror
 * createWorkspaceTurn's registration before / after the owner's send passed turn admission.
 */
export type LiveWorkspaceTurnSource = "reserved" | "accepted";

export async function registerLiveWorkspaceTurnHandle(
  taskService: TaskService,
  workspaceId: string,
  handleId: string,
  ownerWorkspaceId = "tree-root",
  source: LiveWorkspaceTurnSource = "accepted"
): Promise<void> {
  const internals = workspaceTurnManagerInternals(taskService);
  await internals.taskHandleStore.upsertWorkspaceTurn(
    workspaceTurnRecord(ownerWorkspaceId, workspaceId, handleId, "running", {
      turnId: `${handleId}-turn`,
      createdAt: "2026-08-24T00:00:00.000Z",
      updatedAt: "2026-08-24T00:00:00.000Z",
    })
  );
  internals.activeWorkspaceTurnHandleByWorkspaceId.set(workspaceId, {
    handleId,
    ownerWorkspaceId,
    accepted: source === "accepted",
    createdAt: "2026-08-24T00:00:00.000Z",
  });
}

/**
 * Start a live workspace turn through the owner's real createWorkspaceTurn, the production
 * producer of a live workspace-turn registration (and, for a persistent agent-task child, its
 * running execution mirror). With `workspaceId` the owner continues that existing workspace: a
 * descendant agent task, or (with `ownerCreatedWorkspace`) a workspace an earlier completed turn of
 * the owner created, which the helper persists as that durable record. Without `workspaceId` the
 * owner creates a new workspace through the stack's host `create` mock. The
 * turn's handle id is `handleId` and its turn id `${handleId}-turn`. The prompt goes through
 * createWorkspaceTurn's own sender seam (as a bash-monitor wake does), so the stack's host
 * sendMessage mock records only the test's sends. With `accept: false` the send defers admission
 * like a queued send: the registration stays a reservation until the returned `accept` runs the
 * turn's onAccepted.
 */
export async function startLiveWorkspaceTurn(
  taskService: TaskService,
  config: Config,
  params: {
    ownerWorkspaceId: string;
    handleId: string;
    workspaceId?: string;
    ownerCreatedWorkspace?: boolean;
    accept?: boolean;
    attentionPolicy?: Parameters<WorkspaceTurnManager["createWorkspaceTurn"]>[0]["attentionPolicy"];
  }
): Promise<{ workspaceId: string; accept: () => Promise<void> }> {
  assert(params.handleId.startsWith("wst_"), "startLiveWorkspaceTurn: handleId must be a wst_ id");
  const manager = workspaceTurnManagerFor(taskService);
  if (params.ownerCreatedWorkspace === true) {
    assert(
      params.workspaceId != null,
      "startLiveWorkspaceTurn: ownerCreatedWorkspace needs a target"
    );
    await new TaskHandleStore(config).upsertWorkspaceTurn(
      workspaceTurnRecord(
        params.ownerWorkspaceId,
        params.workspaceId,
        `${params.handleId}_create`,
        "completed",
        { createdWorkspace: true }
      )
    );
  }
  const ids = [params.handleId.slice("wst_".length), `${params.handleId}-turn`];
  const generateStableId = spyOn(config, "generateStableId").mockImplementation(() => {
    const id = ids.shift();
    assert(id != null, "startLiveWorkspaceTurn: createWorkspaceTurn generated an unexpected id");
    return id;
  });
  let onAccepted: (() => Promise<void> | void) | undefined;
  let created: Awaited<ReturnType<WorkspaceTurnManager["createWorkspaceTurn"]>>;
  try {
    created = await manager.createWorkspaceTurn({
      ownerWorkspaceId: params.ownerWorkspaceId,
      prompt: "Continue.",
      title: "Workspace turn",
      ...(params.attentionPolicy != null ? { attentionPolicy: params.attentionPolicy } : {}),
      ...(params.workspaceId != null
        ? {
            allowAgentWorkspace: true,
            workspace: { mode: "existing" as const, workspaceId: params.workspaceId },
          }
        : { workspace: { mode: "new" as const } }),
      sendMessage: async (_workspaceId, _message, _options, internal) => {
        onAccepted = internal?.onAccepted;
        if (params.accept !== false) await onAccepted?.();
        return Ok(undefined);
      },
    });
  } finally {
    generateStableId.mockRestore();
  }
  assert(
    created.success && created.data.taskId === params.handleId,
    `startLiveWorkspaceTurn: createWorkspaceTurn failed: ${JSON.stringify(created)}`
  );
  const workspaceId = created.data.workspaceId;
  assert(
    manager.getLiveWorkspaceTurnRegistration(workspaceId)?.accepted === (params.accept !== false),
    `startLiveWorkspaceTurn: unexpected registration for ${workspaceId}`
  );
  return {
    workspaceId,
    accept: async () => {
      assert(onAccepted != null, "startLiveWorkspaceTurn: the send carried no onAccepted");
      await onAccepted();
    },
  };
}

export async function createAgentTask(
  taskService: TaskService,
  parentWorkspaceId: string,
  prompt: string,
  options: Partial<Parameters<TaskService["create"]>[0]> = {}
) {
  return taskService.create({
    parentWorkspaceId,
    kind: "agent",
    agentType: "explore",
    prompt,
    title: "Test task",
    ...options,
  });
}

export function createTaskServiceHarness(
  config: Config,
  overrides?: {
    historyService?: HistoryService;
    aiService?: AIService;
    workspaceService?: WorkspaceHost;
    initStateManager?: InitStateManager;
    sessionUsageService?: SessionUsageService;
    workspaceGoalService?: WorkspaceGoalService;
    desktopInputCoordinator?: DesktopInputCoordinator;
  }
) {
  const stack = createTaskServiceStack(config, overrides);
  return { ...stack, partialService: stack.historyService };
}

export async function waitForWorkspaceTaskStatus(
  config: Config,
  workspaceId: string,
  expectedStatus: WorkspaceConfigEntry["taskStatus"],
  timeoutMs = 20_000
): Promise<void> {
  const start = Date.now();
  while (findWorkspaceInConfig(config, workspaceId)?.taskStatus !== expectedStatus) {
    if (Date.now() - start > timeoutMs) {
      const actualStatus = findWorkspaceInConfig(config, workspaceId)?.taskStatus;
      throw new Error(
        `Timed out waiting for workspace task status (workspaceId=${workspaceId}, expected=${String(expectedStatus)}, actual=${String(actualStatus)})`
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function createNullInitLogger() {
  return {
    logStep: (_message: string) => undefined,
    logStdout: (_line: string) => undefined,
    logStderr: (_line: string) => undefined,
    logComplete: (_exitCode: number) => undefined,
    enterHookPhase: () => undefined,
  };
}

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
    waitForIdleAndNoQueuedMessages?: ReturnType<typeof mock>;
    waitForPendingStreamErrorRecoveryDecision?: ReturnType<typeof mock>;
    waitForPendingCompactionCompletionDecision?: ReturnType<typeof mock>;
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
  const { historyService, taskService } = createTaskServiceHarness(config, {
    aiService: aiMocks.aiService,
    workspaceService: workspaceMocks.workspaceService,
  });

  const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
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
    workspaceMocks,
    aiMocks,
    historyService,
    created: created.data,
  };
}

export interface BestOfTestChildWorkspace {
  id: string;
  name: string;
  taskStatus: NonNullable<WorkspaceMetadata["taskStatus"]>;
  bestOf: NonNullable<WorkspaceMetadata["bestOf"]>;
  title?: string;
  createdAt?: string;
  pathName?: string;
  agentType?: string;
  agentId?: string;
}

export async function createBestOfTaskServiceTestHarness(params: {
  rootDir: string;
  parentId: string;
  children: readonly BestOfTestChildWorkspace[];
}) {
  const config = await createTestConfig(params.rootDir);
  const projectPath = path.join(params.rootDir, "repo");

  await saveWorkspaces(
    config,
    projectPath,
    [
      projectWorkspace(projectPath, "parent", params.parentId),
      ...params.children.map((child) => ({
        path: path.join(projectPath, child.pathName ?? child.id),
        id: child.id,
        name: child.name,
        ...(child.title ? { title: child.title } : {}),
        parentWorkspaceId: params.parentId,
        agentType: child.agentType ?? "explore",
        ...(child.agentId ? { agentId: child.agentId } : {}),
        taskStatus: child.taskStatus,
        ...(child.createdAt ? { createdAt: child.createdAt } : {}),
        bestOf: child.bestOf,
      })),
    ],
    testTaskSettings()
  );

  const { aiService } = createAIServiceMocks(config);
  const remove = mock(async (workspaceId: string, _force?: boolean): Promise<Result<void>> => {
    await removeWorkspaceFromTestConfig(config, workspaceId);
    return Ok(undefined);
  });
  const { workspaceService } = createWorkspaceServiceMocks({ remove });

  return {
    config,
    remove,
    ...createTaskServiceHarness(config, { aiService, workspaceService }),
  };
}

export async function writePendingBestOfParentPartial(params: {
  partialService: ReturnType<typeof createTaskServiceHarness>["partialService"];
  parentId: string;
  messageId: string;
  toolCallId: string;
  title: string;
  n?: number;
  legacyVariants?: string[];
  timestamp: number;
  prompt?: string;
  additionalParts?: MuxMessage["parts"];
}): Promise<void> {
  const parentPartial = createMuxMessage(
    params.messageId,
    "assistant",
    "Waiting on best-of subagents…",
    { timestamp: params.timestamp },
    [
      {
        type: "dynamic-tool",
        toolCallId: params.toolCallId,
        toolName: "task",
        input: {
          subagent_type: "explore",
          prompt: params.prompt ?? "compare options",
          title: params.title,
          ...(params.n != null ? { n: params.n } : {}),
          ...(params.legacyVariants ? { variants: params.legacyVariants } : {}),
        },
        state: "input-available",
      },
      ...(params.additionalParts ?? []),
    ]
  );
  expect((await params.partialService.writePartial(params.parentId, parentPartial)).success).toBe(
    true
  );
}

export function getTaskToolPart(
  message: MuxMessage | null
): (DynamicToolPart & { state: string; output?: unknown }) | undefined {
  return message?.parts.find((part) => isDynamicToolPart(part) && part.toolName === "task") as
    | (DynamicToolPart & { state: string; output?: unknown })
    | undefined;
}

/**
 * Terminal wake-ups are delivered by an async drain; await any in-flight drains, then await
 * again in case a drain scheduled another (idempotent, settles quickly). Rethrows a drain
 * rejection, which production only logs, so a test asserting that nothing was delivered cannot
 * pass because the drain threw. `passes: 1` awaits only the drains already scheduled, for tests
 * whose owner never goes idle (a busy drain's idle wait would otherwise never settle).
 */
export async function flushTerminalAttentionDrains(
  taskService: TaskService,
  options: { passes?: number } = {}
): Promise<void> {
  const passes = options.passes ?? 3;
  assert(passes > 0, "flushTerminalAttentionDrains needs at least one pass");
  for (let i = 0; i < passes; i++) {
    const drains = (
      taskService as unknown as {
        terminalAttention: { pendingTerminalAttentionDrains: Set<Promise<void>> };
      }
    ).terminalAttention.pendingTerminalAttentionDrains;
    if (drains.size === 0) break;
    await Promise.all([...drains]);
  }
  const failures = takeTerminalAttentionDrainFailures(taskService);
  if (failures.length > 0) {
    throw failures[0];
  }
}

/**
 * Re-derive one owner's workflow wakes through the sweep's public owner-scoped route, the
 * unarchive hook (for a workspace without a completed agent report it does nothing else).
 * Returns how many runs the sweep newly queued, like the private sweep does. The queue is read
 * before the drain the sweep schedules can consume it: that drain first awaits a directory read.
 */
export async function sweepOwnerWorkflowRunAttention(
  taskService: TaskService,
  ownerWorkspaceId: string
): Promise<number> {
  const before = queuedWorkflowRunAttention(taskService, ownerWorkspaceId);
  await taskService.noteWorkspaceUnarchived(ownerWorkspaceId);
  const after = queuedWorkflowRunAttention(taskService, ownerWorkspaceId);
  return [...after].filter((runId) => !before.has(runId)).length;
}

/**
 * Read-only copy of the owner's in-memory workflow wake queue. Nothing public reads it, and some
 * contracts are exactly its contents (a deferred candidate must stay queued; a settled or dropped
 * one must leave). Tests fill it through noteWorkflowRunTerminalAttention or the sweep, never by
 * writing the map.
 */
export function queuedWorkflowRunAttention(
  taskService: TaskService,
  ownerWorkspaceId: string
): ReadonlySet<string> {
  const queue = (
    taskService as unknown as {
      workflowRunAttention: { pendingWorkflowRunAttention: Map<string, Set<string>> };
    }
  ).workflowRunAttention.pendingWorkflowRunAttention;
  return new Set(queue.get(ownerWorkspaceId));
}

export async function upsertTestSubagentReports(params: {
  config: Config;
  parentId: string;
  reports: ReadonlyArray<{
    childTaskId: string;
    reportMarkdown: string;
    title: string;
  }>;
}): Promise<void> {
  const parentSessionDir = path.join(params.config.sessionsDir, params.parentId);
  for (const report of params.reports) {
    await upsertSubagentReportArtifact({
      locks: nodeSessionLocks,
      workspaceId: params.parentId,
      workspaceSessionDir: parentSessionDir,
      childTaskId: report.childTaskId,
      parentWorkspaceId: params.parentId,
      ancestorWorkspaceIds: [params.parentId],
      reportMarkdown: report.reportMarkdown,
      title: report.title,
      nowMs: Date.now(),
    });
  }
}

/**
 * A remove() stand-in that mirrors the real one: the under-lock `beforeRemove` precondition
 * decides whether the workspace actually leaves the config.
 */
export function createConfigBackedRemoveMock(config: Config) {
  return mock(
    async (
      workspaceId: string,
      _force?: boolean,
      options?: { beforeRemove?: () => Promise<boolean> }
    ): Promise<Result<void>> => {
      if (options?.beforeRemove != null && !(await options.beforeRemove())) {
        return Ok(undefined);
      }
      await removeWorkspaceFromTestConfig(config, workspaceId);
      return Ok(undefined);
    }
  );
}

export async function removeWorkspaceFromTestConfig(
  config: Config,
  workspaceId: string
): Promise<void> {
  const cfg = config.loadConfigOrDefault();
  let removed = false;

  for (const project of cfg.projects.values()) {
    const nextWorkspaces = project.workspaces.filter((workspace) => workspace.id !== workspaceId);
    if (nextWorkspaces.length === project.workspaces.length) {
      continue;
    }

    project.workspaces = nextWorkspaces;
    removed = true;
  }

  assert(removed, `Expected workspace ${workspaceId} to exist in test config`);
  await config.editConfig(() => cfg);
}

/** Real time a Stop's bound takes in withStopBoundsPassed: far longer than a stop that settles. */
const STOP_BOUND_PASS_MS = 250;

/**
 * Runs `body` with a Stop's whole time passing at once: a timer of at least the per-stream stop
 * bound and at most the aggregate one (TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS and its aggregate)
 * fires after STOP_BOUND_PASS_MS and moves Date.now forward by the aggregate bound, so a deadline a
 * Stop read from Date.now (the wait for its stop latches' release) has passed too. A stop that
 * settles, file writes included, wins the race to its bound; only one that never settles loses.
 */
export async function withStopBoundsPassed<T>(
  body: () => Promise<T>,
  /** Runs as each bound passes, before what waited on it goes on. */
  onBoundPassed?: () => void
): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  const realNow = Date.now.bind(Date);
  let passedMs = 0;
  const now = spyOn(Date, "now").mockImplementation(() => realNow() + passedMs);
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    timeout?: number
  ) => {
    if (
      timeout == null ||
      timeout < TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS ||
      timeout > TASK_TERMINATION_STOP_STREAM_AGGREGATE_TIMEOUT_MS
    ) {
      return originalSetTimeout(handler, timeout);
    }
    return originalSetTimeout(() => {
      passedMs += TASK_TERMINATION_STOP_STREAM_AGGREGATE_TIMEOUT_MS;
      onBoundPassed?.();
      handler();
    }, STOP_BOUND_PASS_MS);
  }) as typeof setTimeout);
  try {
    return await body();
  } finally {
    timers.mockRestore();
    now.mockRestore();
  }
}
