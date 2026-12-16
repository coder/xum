import * as path from "path";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { mock, spyOn } from "bun:test";
import * as fsPromises from "fs/promises";
import { execSync } from "node:child_process";

import {
  Config,
  SecretsStore,
  type ProjectConfig,
  type ProjectsConfig,
  type Workspace as WorkspaceConfigEntry,
  type WorkspaceMetadataOptions,
} from "@/node/config";
import type { AgentAiDefaults, AgentAiSubagentProfile } from "@/common/types/agentAiDefaults";
import type { ThinkingLevel } from "@/common/types/thinking";
import { Ok, Err, type Result } from "@/common/types/result";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { AIService } from "@/node/services/aiService";
import type { TurnAdmissionToken, WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { makeWorkspaceHostFake } from "@/node/services/taskWorkspaceSeam.testUtils";
import type { InitStateManager } from "@/node/services/initStateManager";
import { TaskService } from "@/node/services/taskService";
import { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { HistoryService } from "@/node/services/historyService";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type { WorkspaceGoalService } from "@/node/services/workspaceGoalService";
import type { DesktopInputCoordinator } from "@/node/services/desktop/DesktopInputCoordinator";
import type { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { createDeferred, type Deferred } from "@/node/utils/oauthUtils";
import type {
  TaskHandleStore,
  WorkspaceTurnTaskHandleRecord,
} from "@/node/services/taskHandleStore";
import type { ErrorEvent, StreamAbortEvent, StreamEndEvent } from "@/common/types/stream";
import type { MuxMessageMetadata } from "@/common/types/message";

export function initGitRepo(projectPath: string): void {
  execSync("git init -b main", { cwd: projectPath, stdio: "ignore" });
  execSync('git config user.email "test@example.com"', { cwd: projectPath, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: projectPath, stdio: "ignore" });
  // Ensure tests don't hang when developers have global commit signing enabled.
  execSync("git config commit.gpgsign false", { cwd: projectPath, stdio: "ignore" });
  execSync("bash -lc 'echo \"hello\" > README.md'", { cwd: projectPath, stdio: "ignore" });
  execSync("git add README.md", { cwd: projectPath, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: projectPath, stdio: "ignore" });
}

export function findWorkspaceInConfig(config: Config, workspaceId: string) {
  return Array.from(config.loadConfigOrDefault().projects.values())
    .flatMap((project) => project.workspaces)
    .find((workspace) => workspace.id === workspaceId);
}

export function createMockInitStateManager(): InitStateManager {
  return {
    startInit: mock(() => undefined),
    enterHookPhase: mock(() => undefined),
    appendOutput: mock(() => undefined),
    reportProgress: mock(() => undefined),
    endInit: mock(() => Promise.resolve()),
    clearInMemoryState: mock(() => undefined),
    getInitState: mock(() => undefined),
    runWhenCheckoutReady: mock(() => false),
    readInitStatus: mock(() => Promise.resolve(null)),
    markCheckoutUnsanitized: mock(() => undefined),
    getUnsanitizedCheckoutError: mock(() => undefined),
  } as unknown as InitStateManager;
}

export async function createTestConfig(rootDir: string): Promise<Config> {
  const config = new Config(rootDir);
  await fsPromises.mkdir(config.srcDir, { recursive: true });
  return config;
}

export async function createTestProject(
  rootDir: string,
  name = "repo",
  options?: { initGit?: boolean }
): Promise<string> {
  const projectPath = path.join(rootDir, name);
  await fsPromises.mkdir(projectPath, { recursive: true });
  if (options?.initGit ?? true) {
    initGitRepo(projectPath);
  }
  return projectPath;
}

type TestConfigOverrides = Omit<ProjectsConfig, "projects">;

type TestTaskSettings = NonNullable<ProjectsConfig["taskSettings"]>;

type SaveProjectWorkspacesOptions = TestConfigOverrides & {
  extraProjects?: Array<[string, ProjectConfig]>;
};

export function testTaskSettings(
  maxParallelAgentTasks = 3,
  maxTaskNestingDepth = 3
): TestTaskSettings {
  return {
    maxParallelAgentTasks,
    maxTaskNestingDepth,
    // Most TaskService tests exercise transient cleanup mechanics. Persistent-by-default behavior
    // has dedicated coverage below, so keep legacy cleanup explicit in the shared fixture.
    preserveSubagentsUntilArchive: false,
  };
}

export function projectWorkspace(
  projectPath: string,
  directoryName: string,
  id: string,
  options: Omit<Partial<WorkspaceConfigEntry>, "id" | "path"> = {}
): WorkspaceConfigEntry {
  const { name = directoryName, ...workspaceOptions } = options;
  return {
    path: path.join(projectPath, directoryName),
    id,
    name,
    ...workspaceOptions,
  };
}

export async function saveTestConfig(
  config: Config,
  projects: Array<[string, ProjectConfig]>,
  overrides: TestConfigOverrides = {}
): Promise<void> {
  await config.editConfig(() => ({
    projects: new Map(projects),
    ...overrides,
    migrations: {
      persistentSubagentsDefaulted: true,
      // Keep explicit test limits (e.g. depth 3) from moving to the raised defaults on load.
      taskSettingsDefaultsRaised: true,
      ...overrides.migrations,
    },
  }));
}

export async function saveWorkspaces(
  config: Config,
  projectPath: string,
  workspaces: WorkspaceConfigEntry[],
  options: SaveProjectWorkspacesOptions | TestTaskSettings = {}
): Promise<void> {
  const normalizedOptions =
    "maxParallelAgentTasks" in options ? { taskSettings: options } : options;
  const { extraProjects = [], ...overrides } = normalizedOptions;
  await saveTestConfig(
    config,
    [[projectPath, { trusted: true, workspaces }], ...extraProjects],
    overrides
  );
}

/**
 * saveWorkspaces plus a real checkout marker (`<path>/.git`) for each workspace: message delivery
 * probes the recipient's worktree checkout and refuses a missing one before anything is persisted
 * (#4305, #4824).
 */
export async function saveWorkspacesWithCheckouts(
  ...args: Parameters<typeof saveWorkspaces>
): Promise<void> {
  await saveWorkspaces(...args);
  for (const workspace of args[2]) {
    await fsPromises.mkdir(path.join(workspace.path, ".git"), { recursive: true });
  }
}

export function mergeTestAgentAiDefaults(
  agentAiDefaults?: AgentAiDefaults,
  subagentAiDefaults?: Record<string, AgentAiSubagentProfile>
): AgentAiDefaults | undefined {
  if (!agentAiDefaults && !subagentAiDefaults) return undefined;

  const merged: AgentAiDefaults = { ...agentAiDefaults };
  for (const [agentId, subagent] of Object.entries(subagentAiDefaults ?? {})) {
    merged[agentId] = { ...merged[agentId], subagent: { ...subagent } };
  }
  return merged;
}

export async function saveLocalParentWorkspace(
  config: Config,
  rootDir: string,
  options?: {
    agentAiDefaults?: AgentAiDefaults;
    subagentAiDefaults?: Record<string, AgentAiSubagentProfile>;
    parentAiSettings?: { model: string; thinkingLevel: ThinkingLevel };
    workspaceName?: string;
  }
): Promise<{ parentId: string; projectPath: string }> {
  const projectPath = await createTestProject(rootDir, "repo", { initGit: false });
  const parentId = "1111111111";
  await saveWorkspaces(
    config,
    projectPath,
    [
      {
        path: projectPath,
        id: parentId,
        name: options?.workspaceName ?? "parent",
        createdAt: new Date().toISOString(),
        runtimeConfig: { type: "local" },
        aiSettings: options?.parentAiSettings ?? {
          model: "anthropic:claude-opus-4-6",
          thinkingLevel: "high",
        },
      },
    ],
    {
      taskSettings: { maxParallelAgentTasks: 3, maxTaskNestingDepth: 3 },
      agentAiDefaults: mergeTestAgentAiDefaults(
        options?.agentAiDefaults,
        options?.subagentAiDefaults
      ),
      migrations: { execSubagentDefaultsSplit: true },
    }
  );
  return { parentId, projectPath };
}

/** Write a runnable exec-derived custom agent definition into the project's .mux/agents. */
export async function writeCustomAgentDefinition(
  projectPath: string,
  extraFrontmatterLines: string[] = []
): Promise<void> {
  const agentsDir = path.join(projectPath, ".mux", "agents");
  await fsPromises.mkdir(agentsDir, { recursive: true });
  await fsPromises.writeFile(
    path.join(agentsDir, "custom.md"),
    [
      "---",
      "name: Custom",
      "description: Exec-derived custom agent for tests",
      "base: exec",
      "subagent:",
      "  runnable: true",
      ...extraFrontmatterLines,
      "---",
      "",
      "Test agent body.",
      "",
    ].join("\n"),
    "utf-8"
  );
}

export function stubStableIds(config: Config, ids: string[], fallbackId = "fffffffff0"): void {
  let nextIdIndex = 0;
  const configWithStableId = config as unknown as { generateStableId: () => string };
  configWithStableId.generateStableId = () => ids[nextIdIndex++] ?? fallbackId;
}

/** Emitters behind createAIServiceMocks' on/off, keyed by the mock AIService they serve. */
const aiServiceEvents = new WeakMap<AIService, EventEmitter>();
/** The AIService event source each createTaskServiceStack TaskService subscribed to. */
const taskServiceStreamEvents = new WeakMap<TaskService, EventEmitter>();

export function createAIServiceMocks(
  config: Config,
  overrides?: Partial<{
    isStreaming: ReturnType<typeof mock>;
    getWorkspaceMetadata: ReturnType<typeof mock>;
    stopStream: ReturnType<typeof mock>;
    createModel: ReturnType<typeof mock>;
    getStreamInfo: ReturnType<typeof mock>;
    getProvidersConfig: ReturnType<typeof mock>;
    on: ReturnType<typeof mock>;
    off: ReturnType<typeof mock>;
  }>
): {
  aiService: AIService;
  isStreaming: ReturnType<typeof mock>;
  getWorkspaceMetadata: ReturnType<typeof mock>;
  stopStream: ReturnType<typeof mock>;
  createModel: ReturnType<typeof mock>;
  getStreamInfo: ReturnType<typeof mock>;
  getProvidersConfig: ReturnType<typeof mock>;
  on: ReturnType<typeof mock>;
  off: ReturnType<typeof mock>;
  events: EventEmitter;
} {
  const isStreaming = overrides?.isStreaming ?? mock(() => false);
  const getWorkspaceMetadata =
    overrides?.getWorkspaceMetadata ??
    mock(
      async (
        workspaceId: string,
        options?: Pick<WorkspaceMetadataOptions, "persistMigrations">
      ): Promise<Result<WorkspaceMetadata>> => {
        // Match AIService: canceled preparation reads must not start migration writes.
        const found = await config.getWorkspaceMetadataById(workspaceId, options);
        return found ? Ok(found) : Err("not found");
      }
    );

  const stopStream =
    overrides?.stopStream ?? mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined)));
  const createModel =
    overrides?.createModel ??
    mock((): Promise<Result<never>> => Promise.resolve(Err("createModel not mocked")));
  const getStreamInfo = overrides?.getStreamInfo ?? mock(() => undefined);
  const getProvidersConfig = overrides?.getProvidersConfig ?? mock(() => null);
  const replayStream = mock(() => Promise.resolve());

  // A real emitter behind on/off so TaskService's stream listeners run exactly as in production
  // (see streamEnd below); tests that script their own subscription override on/off.
  const events = new EventEmitter();
  const on =
    overrides?.on ??
    mock((event: string, listener: (...args: unknown[]) => void) => {
      events.on(event, listener);
    });
  const off =
    overrides?.off ??
    mock((event: string, listener: (...args: unknown[]) => void) => {
      events.off(event, listener);
    });

  const aiService = {
    isStreaming,
    getWorkspaceMetadata,
    stopStream,
    createModel,
    getStreamInfo,
    getProvidersConfig,
    replayStream,
    acquireStreamStartLock: mock(() => Promise.resolve(undefined)),
    on,
    off,
  } as unknown as AIService;
  aiServiceEvents.set(aiService, events);
  return {
    aiService,
    events,
    isStreaming,
    getWorkspaceMetadata,
    stopStream,
    createModel,
    getStreamInfo,
    getProvidersConfig,
    on,
    off,
  };
}

type WorkspaceHostMockOverrides = Partial<{
  [K in keyof WorkspaceHost]: ReturnType<typeof mock>;
}>;

/**
 * Task-tree lifecycle holds active in the current async context. TaskService stacks built by
 * createTaskServiceStack (and the WorkspaceTurnManager test host) record their holds here, so
 * the fake WorkspaceHost can tell whether ITS caller holds the lock; an unrelated concurrent
 * holder does not count. A hold is marked released when its operation settles, so work the
 * holder detached keeps no stale claim.
 */
const taskTreeHolds = new AsyncLocalStorage<ReadonlyArray<{ released: boolean }>>();

export async function runWithTaskTreeHold<T>(operation: () => Promise<T>): Promise<T> {
  const hold = { released: false };
  try {
    return await taskTreeHolds.run([...(taskTreeHolds.getStore() ?? []), hold], operation);
  } finally {
    hold.released = true;
  }
}

function holdsTaskTreeLock(): boolean {
  return (taskTreeHolds.getStore() ?? []).some((hold) => !hold.released);
}

function withoutTaskTreeLock<A extends unknown[], R>(
  name: string,
  sink: (...args: A) => R
): (...args: A) => R {
  return (...args: A) => {
    assert(
      !holdsTaskTreeLock(),
      `workspaceService.${name} takes the task-tree lock itself; calling it under the lock deadlocks (use ${name}WhileTaskTreeLocked)`
    );
    return sink(...args);
  };
}

/**
 * Starts a sub-agent Stop and returns once the Stop has done its own work and waits for its
 * latches to drop (#6727), with the still-pending Stop. For tests that settle what holds a latch
 * themselves: awaiting the Stop first would wait for that settlement, up to its 40 s bound.
 * `onWait` runs synchronously when the Stop enters its release wait, before the wait reads the
 * clock or arms anything, with the wait's deadline.
 */
export async function startStopAwaitingRelease(
  taskService: TaskService,
  ancestorWorkspaceId: string,
  taskId: string,
  options: { onWait?: (deadlineMs: number) => void } = {}
): Promise<{ stopped: ReturnType<TaskService["stopDescendantAgentTask"]> }> {
  const internals = taskService as unknown as {
    waitForWorkspaceStopsToRelease(ids: readonly string[], deadlineMs: number): Promise<void>;
  };
  const realWait = internals.waitForWorkspaceStopsToRelease.bind(taskService);
  const waiting = Promise.withResolvers<void>();
  const spy = spyOn(internals, "waitForWorkspaceStopsToRelease").mockImplementation(
    (ids, deadlineMs) => {
      spy.mockRestore();
      options.onWait?.(deadlineMs);
      waiting.resolve();
      return realWait(ids, deadlineMs);
    }
  );
  const stopped = taskService.stopDescendantAgentTask(ancestorWorkspaceId, taskId);
  try {
    // A Stop that fails (or never latched) resolves without waiting.
    await Promise.race([waiting.promise, stopped]);
  } finally {
    spy.mockRestore();
  }
  return { stopped };
}

export function createWorkspaceServiceMocks(overrides: WorkspaceHostMockOverrides = {}) {
  const isWorkflowInvocationCurrent =
    overrides.isWorkflowInvocationCurrent ?? mock(() => Promise.resolve(true));
  const mocks = {
    acquireIdleTurnExclusion:
      overrides.acquireIdleTurnExclusion ?? mock(() => Ok({ [Symbol.dispose]: () => undefined })),
    sendMessage:
      overrides.sendMessage ?? mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined))),
    resumeStream:
      overrides.resumeStream ??
      mock((): Promise<Result<{ started: boolean }>> => Promise.resolve(Ok({ started: true }))),
    clearQueue: overrides.clearQueue ?? mock((): Result<void> => Ok(undefined)),
    abandonAutoRetry: overrides.abandonAutoRetry ?? mock(() => undefined),
    removeQueuedWorkspaceTurn:
      overrides.removeQueuedWorkspaceTurn ?? mock((): Result<boolean> => Ok(true)),
    isBusyForMessage: overrides.isBusyForMessage ?? mock(() => false),
    getQueueCutCutter: overrides.getQueueCutCutter ?? mock(() => undefined),
    remove:
      overrides.remove ??
      mock(
        async (
          _workspaceId: string,
          _force?: boolean,
          options?: { beforeRemove?: () => Promise<boolean> }
        ): Promise<Result<void>> => {
          // Mirror the real remove(): the under-lock precondition decides whether anything happens.
          await options?.beforeRemove?.();
          return Ok(undefined);
        }
      ),
    removeWhileTaskTreeLocked:
      overrides.removeWhileTaskTreeLocked ??
      mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined))),
    updateTitle:
      overrides.updateTitle ?? mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined))),
    emitChatEvent: overrides.emitChatEvent ?? mock(() => undefined),
    emit: overrides.emit ?? mock(() => true),
    archive:
      overrides.archive ??
      mock((): Promise<Result<{ kind: "archived" }>> => Promise.resolve(Ok({ kind: "archived" }))),
    archiveWhileTaskTreeLocked:
      overrides.archiveWhileTaskTreeLocked ??
      mock((): Promise<Result<{ kind: "archived" }>> => Promise.resolve(Ok({ kind: "archived" }))),
    unarchiveWhileTaskTreeLocked:
      overrides.unarchiveWhileTaskTreeLocked ??
      mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined))),
    isWorkflowInvocationCurrent,
    // Derived from the boolean mock so tests that override isWorkflowInvocationCurrent keep
    // steering the drain's three-state check.
    getWorkflowInvocationCurrentness:
      overrides.getWorkflowInvocationCurrentness ??
      mock(
        async (workspaceId: string, runId: string) =>
          ((await isWorkflowInvocationCurrent(workspaceId, runId)) === true
            ? "current"
            : "not_current") as "current" | "not_current" | "indeterminate"
      ),
    getWorkflowInvocationBoundaryMessageId:
      overrides.getWorkflowInvocationBoundaryMessageId ??
      mock(() => Promise.resolve<string | null>(null)),
    create:
      overrides.create ??
      mock(
        (): Promise<Result<{ metadata: WorkspaceMetadata }>> =>
          Promise.resolve(Err("workspaceHost.create not mocked"))
      ),
    discardExtensionMetadataEntry:
      overrides.discardExtensionMetadataEntry ?? mock(() => Promise.resolve()),
  };
  const workspaceService = makeWorkspaceHostFake({
    ...overrides,
    ...mocks,
    // The fake host has no session, so no turn can ever exist for a send it accepts: a
    // TurnAdmissionToken the send carried is disposed once the mock settled unless the test's
    // own mock already reported admission (a real WorkspaceService fires exactly one of these
    // at its seams; leaving the token pending would retain every stop latch forever).
    sendMessage: ((...args: Parameters<WorkspaceHost["sendMessage"]>) =>
      disposeTokenAfter(
        mocks.sendMessage(...args),
        args[3]?.turnAdmission
      )) as WorkspaceHost["sendMessage"],
    resumeStream: ((...args: Parameters<WorkspaceHost["resumeStream"]>) =>
      disposeTokenAfter(
        mocks.resumeStream(...args),
        args[2]?.turnAdmission
      )) as WorkspaceHost["resumeStream"],
    // Each lifecycle sink has its own mock. The unlocked variants acquire the (non-reentrant)
    // task-tree lock themselves in the real WorkspaceService, so a caller already holding it
    // would deadlock: they assert the caller holds no task-tree lock, and a call site that
    // swaps in the unlocked variant under the lock fails here instead of passing against a
    // shared mock. The WhileTaskTreeLocked variants take no lock and have callers that
    // deliberately bypass it (see createWorkspaceTurn's owner-archived cleanup), so they are
    // only kept separate.
    remove: withoutTaskTreeLock("remove", mocks.remove) as WorkspaceHost["remove"],
    archive: withoutTaskTreeLock("archive", mocks.archive) as WorkspaceHost["archive"],
  });

  return { workspaceService, ...mocks };
}

async function disposeTokenAfter<T>(
  result: Promise<T> | T,
  token: TurnAdmissionToken | undefined
): Promise<T> {
  try {
    return await result;
  } finally {
    token?.onDisposed("no-work");
  }
}

export function workspaceTurnManagerFor(
  service: TaskService | WorkspaceTurnManager
): WorkspaceTurnManager {
  if (service instanceof WorkspaceTurnManager) return service;
  return (
    service as unknown as { getWorkspaceTurnManager(): WorkspaceTurnManager }
  ).getWorkspaceTurnManager();
}

/**
 * Private WorkspaceTurnManager state for tests that seed or spy on it. Production registers live
 * handles only inside createWorkspaceTurn/reawakening, so tests that seed that state (or spy on
 * the exact TaskHandleStore instance the manager uses) must reach the owner's private fields.
 */
export function workspaceTurnManagerInternals(service: TaskService | WorkspaceTurnManager) {
  return workspaceTurnManagerFor(service) as unknown as {
    taskHandleStore: TaskHandleStore;
    activeWorkspaceTurnHandleByWorkspaceId: Map<
      string,
      NonNullable<ReturnType<WorkspaceTurnManager["getLiveWorkspaceTurnRegistration"]>>
    >;
  };
}

export function workspaceTurnRecord(
  ownerWorkspaceId: string,
  workspaceId: string,
  handleId: string,
  status: WorkspaceTurnTaskHandleRecord["status"],
  overrides: Partial<WorkspaceTurnTaskHandleRecord> = {}
): WorkspaceTurnTaskHandleRecord {
  return {
    kind: "workspace_turn",
    ownerWorkspaceId,
    workspaceId,
    handleId,
    turnId: "turn",
    status,
    createdAt: "2026-06-19T00:00:00.000Z",
    updatedAt: "2026-06-19T00:00:01.000Z",
    createdWorkspace: false,
    disposableWorkspace: false,
    ...overrides,
  };
}

export function workspaceTurnStreamEndEvent(
  ownerWorkspaceId: string,
  messageId: string,
  text: string,
  options: {
    taskHandleId?: string;
    turnId?: string;
    finishReason?: StreamEndEvent["metadata"]["finishReason"];
  } = {}
): StreamEndEvent {
  return {
    type: "stream-end",
    workspaceId: "childworkspace",
    messageId,
    metadata: {
      model: "anthropic:claude-opus-4-6",
      agentId: "exec",
      finishReason: options.finishReason ?? "stop",
      muxMetadata: workspaceTurnMuxMetadata(ownerWorkspaceId, options.taskHandleId, options.turnId),
    },
    parts: [{ type: "text", text }],
  };
}

export function workspaceTurnMuxMetadata(
  ownerWorkspaceId: string,
  taskHandleId = "wst_handle",
  turnId = "turn"
): Extract<MuxMessageMetadata, { type: "workspace-turn-task" }> {
  return { type: "workspace-turn-task", taskHandleId, ownerWorkspaceId, turnId };
}

export function createWorkspaceTurnMetadata(projectPath: string): WorkspaceMetadata {
  return {
    id: "childworkspace",
    name: "workspace-turn",
    title: "Workspace turn",
    projectName: "repo",
    projectPath,
    runtimeConfig: { type: "local" },
    createdAt: "2026-06-19T00:00:00.000Z",
  };
}

export function makeWorkspaceTurnCreateMock(config: Config, projectPath: string) {
  return mock(
    async (
      ...args: Parameters<WorkspaceHost["create"]>
    ): Promise<Result<{ metadata: WorkspaceMetadata }>> => {
      const tags = args[7];
      await config.editConfig((cfg) => {
        const project = cfg.projects.get(projectPath);
        if (project == null) throw new Error("test project must exist");
        project.workspaces.push({
          path: path.join(projectPath, "workspace-turn"),
          id: "childworkspace",
          name: "workspace-turn",
          title: "Workspace turn",
          createdAt: "2026-06-19T00:00:00.000Z",
          runtimeConfig: { type: "local" },
          tags,
        });
        return cfg;
      });
      return Ok({ metadata: createWorkspaceTurnMetadata(projectPath) });
    }
  );
}

export function workspaceTurnSnapshot(
  service: TaskService | WorkspaceTurnManager,
  ownerWorkspaceId: string,
  handleId = "wst_handle"
) {
  return workspaceTurnManagerFor(service).getWorkspaceTurnSnapshot(ownerWorkspaceId, handleId);
}

/**
 * The production TaskService + WorkspaceTurnManager wiring (see di/layers/core.ts), shared by every
 * TaskService suite. The default AIService is createAIServiceMocks' emitter-backed mock, so
 * streamEnd() drives the real stream-end listener. Suites with their own AIService pass its event
 * source as `aiEvents` when they want streamEnd().
 */
export function createTaskServiceStack(
  config: Config,
  overrides: {
    historyService?: HistoryService;
    aiService?: AIService;
    aiEvents?: EventEmitter;
    workspaceService?: WorkspaceHost;
    initStateManager?: InitStateManager;
    sessionUsageService?: SessionUsageService;
    workspaceGoalService?: WorkspaceGoalService;
    desktopInputCoordinator?: DesktopInputCoordinator;
    terminalAttentionStore?: TerminalAttentionStore;
  } = {}
) {
  const historyService = overrides.historyService ?? new HistoryService(config);
  const aiService = overrides.aiService ?? createAIServiceMocks(config).aiService;
  const workspaceService =
    overrides.workspaceService ?? createWorkspaceServiceMocks().workspaceService;
  const initStateManager = overrides.initStateManager ?? createMockInitStateManager();
  const terminalAttentionStore =
    overrides.terminalAttentionStore ?? new TerminalAttentionStore(config);
  const taskService = new TaskService(
    config,
    historyService,
    aiService,
    workspaceService,
    initStateManager,
    overrides.sessionUsageService,
    overrides.workspaceGoalService,
    new SecretsStore(config.rootDir),
    terminalAttentionStore,
    overrides.desktopInputCoordinator
  );
  const workspaceTurnManager = new WorkspaceTurnManager(
    config,
    historyService,
    aiService,
    workspaceService,
    initStateManager,
    taskService,
    terminalAttentionStore,
    aiService as unknown as ConstructorParameters<typeof WorkspaceTurnManager>[7],
    overrides.desktopInputCoordinator
  );
  taskService.setWorkspaceTurnManager(workspaceTurnManager);
  trackTaskTreeHolds(taskService);
  recordTerminalAttentionDrainFailures(taskService);
  const events = overrides.aiEvents ?? aiServiceEvents.get(aiService);
  if (events != null) {
    taskServiceStreamEvents.set(taskService, events);
    recordHandlerFailures(taskService, "handleStreamEnd");
    recordHandlerFailures(taskService, "handleStreamAbort");
    recordHandlerFailures(taskService, "handleTaskStreamError");
    recordRetryExhaustionFollowUps(taskService);
  }
  return {
    historyService,
    taskService,
    workspaceTurnManager,
    aiService,
    workspaceService,
    initStateManager,
    terminalAttentionStore,
  };
}

/** Record every task-tree hold this TaskService takes (see taskTreeHolds). */
function trackTaskTreeHolds(taskService: TaskService): void {
  const target = taskService as unknown as {
    withTaskTreeLifecycleLocks: (
      ids: readonly string[],
      operation: () => Promise<unknown>
    ) => Promise<unknown>;
  };
  const original = target.withTaskTreeLifecycleLocks.bind(taskService);
  target.withTaskTreeLifecycleLocks = (ids, operation) =>
    original(ids, () => runWithTaskTreeHold(operation));
}

/** Terminal-attention drain rejections not yet taken, per TaskService (see flushTerminalAttentionDrains). */
const terminalAttentionDrainFailures = new WeakMap<TaskService, unknown[]>();

/**
 * Observe (never alter) the private drain: scheduleTerminalAttentionDrain only logs a rejection,
 * so a negative-only test ("nothing was sent") would still pass if the drain threw before
 * deciding anything. Record each rejection so the flush helper can rethrow it.
 */
function recordTerminalAttentionDrainFailures(taskService: TaskService): void {
  const target = taskService as unknown as {
    drainTerminalAttention: (ownerWorkspaceId: string) => Promise<void>;
  };
  const original = target.drainTerminalAttention.bind(taskService);
  const failures: unknown[] = [];
  terminalAttentionDrainFailures.set(taskService, failures);
  target.drainTerminalAttention = async (ownerWorkspaceId) => {
    try {
      await original(ownerWorkspaceId);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  };
}

/** Remove and return the drain rejections recorded since the last call. */
export function takeTerminalAttentionDrainFailures(taskService: TaskService): unknown[] {
  const failures = terminalAttentionDrainFailures.get(taskService);
  assert(
    failures,
    "drain failures are recorded only for a TaskService built by createTaskServiceStack"
  );
  return failures.splice(0);
}

/** Handler rejections keyed by the event object the listener handed to the handler. */
const handlerFailures = new WeakMap<object, unknown>();

/**
 * Observe (never alter) a private stream handler: its listener only logs a rejection, so record it
 * against the exact event, which keeps overlapping deliveries apart without a global logger spy.
 */
function recordHandlerFailures(
  taskService: TaskService,
  handler: "handleStreamEnd" | "handleStreamAbort" | "handleTaskStreamError"
): void {
  const target = taskService as unknown as Record<
    typeof handler,
    (event: object, ...rest: unknown[]) => Promise<unknown>
  >;
  const original = target[handler].bind(taskService);
  target[handler] = async (event, ...rest) => {
    try {
      // Pass the handler's result through (e.g. handleStreamEnd's "deferred"): observe only.
      return await original(event, ...rest);
    } catch (error) {
      handlerFailures.set(event, error);
      throw error;
    }
  };
}

/** The error listener's failTaskIfAutoRetryExhausted, which runs after the handler's lock. */
const retryExhaustionFollowUps = new WeakMap<object, Deferred<void>>();

/**
 * Observe (never alter) the error listener's follow-up: a handler run that asks for it registers it
 * inside the lock, so a delivery can wait for it without depending on microtask order.
 */
function recordRetryExhaustionFollowUps(taskService: TaskService): void {
  const target = taskService as unknown as Record<
    "handleTaskStreamError" | "failTaskIfAutoRetryExhausted",
    (event: object, ...rest: unknown[]) => Promise<unknown>
  >;
  const handle = target.handleTaskStreamError.bind(taskService);
  target.handleTaskStreamError = async (event, ...rest) => {
    const next = await handle(event, ...rest);
    if (next !== undefined) retryExhaustionFollowUps.set(event, createDeferred<void>());
    return next;
  };
  const followUp = target.failTaskIfAutoRetryExhausted.bind(taskService);
  target.failTaskIfAutoRetryExhausted = async (event, ...rest) => {
    try {
      return await followUp(event, ...rest);
    } catch (error) {
      handlerFailures.set(event, error);
      throw error;
    } finally {
      retryExhaustionFollowUps.get(event)?.resolve();
    }
  };
}

/**
 * Deliver a stream event the way StreamManager does: emit it on the AIService TaskService
 * subscribed to, so the production listener captures its event-time state (queue-cut snapshot,
 * attempt origin) in the event's own tick, registers the stream-end decision and serializes on the
 * workspace event lock. Resolves once that lock drained (and the error listener's follow-up ran),
 * and rethrows this event's handler failure, which the listener only logs.
 */
async function deliverStreamEvent(
  taskService: TaskService,
  name: "stream-end" | "stream-abort" | "error",
  event: StreamEndEvent | StreamAbortEvent | ErrorEvent
): Promise<void> {
  const events = taskServiceStreamEvents.get(taskService);
  assert(events, "stream events need a TaskService built by createTaskServiceStack");
  assert(events.listenerCount(name) > 0, `TaskService is not subscribed to ${name}`);
  // Draining needs the lock itself: the listener's chained handler is not otherwise observable.
  // The handler (and its failure record) finishes inside the lock, before this wait resolves.
  const locks = (taskService as unknown as { workspaceEventLocks: MutexMap<string> })
    .workspaceEventLocks;
  events.emit(name, event);
  await locks.withLock(event.workspaceId, () => Promise.resolve());
  await retryExhaustionFollowUps.get(event)?.promise;
  if (handlerFailures.has(event)) throw handlerFailures.get(event);
}

export function streamEnd(taskService: TaskService, event: StreamEndEvent): Promise<void> {
  return deliverStreamEvent(taskService, "stream-end", event);
}

export function streamAbort(taskService: TaskService, event: StreamAbortEvent): Promise<void> {
  return deliverStreamEvent(taskService, "stream-abort", event);
}

export function streamError(taskService: TaskService, event: ErrorEvent): Promise<void> {
  return deliverStreamEvent(taskService, "error", event);
}
