/**
 * A creator's hard Stop stops every delegated turn it owns, as it stops its sub-agents: a turn
 * that task(kind: "workspace") sent, in a workspace it created or one it continues, and the
 * sub-agents running under a workspace it created. A soft Stop stops neither.
 *
 * The Stop runs through the real WorkspaceService.interruptStream, which decides hard or soft and
 * calls the real TaskService and WorkspaceTurnManager. Only the streams are fakes: a child streams
 * until a stopStream ends it or it ends on its own with its result.
 *
 * Run: bun test ./src/node/services/taskService.creatorStop.test.ts
 */
import * as fsPromises from "fs/promises";
import * as path from "path";
import assert from "node:assert";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import { Err, Ok, type Result } from "@/common/types/result";
import {
  STARTUP_HARD_STOP_READ_CONCURRENCY,
  STARTUP_RECOVERY_PROBE_TIMEOUT_MS,
} from "@/constants/startupRecovery";
import { TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS } from "@/constants/terminationTimeouts";
import {
  createMuxMessage,
  type MuxMessage,
  type WorkspaceTurnTaskCorrelation,
} from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import type { Config } from "@/node/config";
import { createStartedTurnHandle } from "@/node/services/agentSession.testHarness";
import { HistoryService } from "@/node/services/historyService";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import type { TaskService } from "@/node/services/taskService";
import type { SendMessageInternalOptions, WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import type { StopStreamOptions } from "@/node/services/turnEngine/types";
import type { WorkspaceTurnCreateArgs } from "@/node/services/workspaceTurnManager";
import { WorkflowRunStore } from "@/node/services/workflows/WorkflowRunStore";
import {
  createAIServiceMocks,
  createTestConfig,
  createTestProject,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamAbort,
  streamEnd,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import {
  createConfigBackedRemoveMock,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  withStopBoundsPassed,
} from "@/node/services/taskService.shared.testHarness";
import {
  createFrontendWorkspaceMetadata,
  createRealHostWorkspaceService,
} from "@/node/services/workspaceService.testHarness";

const CREATOR = "creator";
/** A workspace an earlier turn of the creator created: mode "existing" may only target one. */
const EXISTING = "existing";
const MODEL = "anthropic:claude-opus-4-6";
const ROW_TIMEOUT_MS = 30_000;
/** `vi` with the fake-timer methods bun implements but bun-types does not declare. */
const fakeTimers = vi as typeof vi & {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
};

/** What a user reads of a child: still running, ended with its result, or stopped for good. */
type Phase = "running" | "settled" | "stopped" | `other:${string}`;
type WaiterState = "none" | "pending" | "resolved" | "rejected";
type StopKind = "hard" | "soft";
/** When the child ends on its own, relative to the creator's Stop. */
type Settles = "before" | "during" | "after";

interface ChildOutcome {
  /** Its stream is still live right after the Stop. */
  live: boolean;
  phase: Phase;
  /** The creator's foreground wait on it, right after the Stop. */
  waiter: WaiterState;
  /** The creator's history holds its result before the creator's next user message. */
  heardWithNextSend: boolean;
}

interface StopOutcome {
  children: ChildOutcome[];
  /** Turns the task tree started from the Stop on: wakes, reports, resumes. */
  wakesSinceStop: string[];
}

interface Child {
  workspaceId: string;
  /** The text of its result, as the creator would read it. */
  result: string;
  /** Ends the child's stream on its own, with its result, when it still streams. */
  settle: () => Promise<void>;
  phase: () => Promise<Phase>;
  waiter: () => WaiterState;
}

function track(wait: Promise<unknown> | undefined): () => WaiterState {
  if (wait == null) return () => "none";
  let state: WaiterState = "pending";
  wait.then(
    () => {
      state = "resolved";
    },
    () => {
      state = "rejected";
    }
  );
  return () => state;
}

/** task(kind: "workspace") targets as WorkspaceService.create writes them: linked to the creator. */
function createdTargetMock(config: Config, projectPath: string) {
  let created = 0;
  return mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
    const id = `made${created++}`;
    const delegated = args[8]?.delegatedCreation;
    await config.editConfig((cfg) => {
      cfg.projects.get(projectPath)?.workspaces.push({
        ...projectWorkspace(projectPath, id, id, { runtimeConfig: { type: "local" } }),
        tags: args[7],
        ...(delegated != null
          ? { delegatedCreation: delegated, creatorWorkspaceId: delegated.ownerWorkspaceId }
          : {}),
      });
      return cfg;
    });
    const metadata = createFrontendWorkspaceMetadata({
      id,
      name: id,
      projectName: "repo",
      projectPath,
      namedWorkspacePath: path.join(projectPath, id),
    });
    return Ok({ metadata });
  });
}

async function saveCreator(config: Config, projectPath: string): Promise<void> {
  await saveWorkspaces(
    config,
    projectPath,
    [
      {
        path: projectPath,
        id: CREATOR,
        name: "creator",
        runtimeConfig: { type: "local" },
        aiSettings: { model: MODEL, thinkingLevel: "high" },
      },
      projectWorkspace(projectPath, EXISTING, EXISTING, {
        runtimeConfig: { type: "local" },
        creatorWorkspaceId: CREATOR,
      }),
    ],
    testTaskSettings()
  );
  await new TaskHandleStore(config).upsertWorkspaceTurn(
    workspaceTurnRecord(CREATOR, EXISTING, "wst_made_existing", "completed", {
      createdWorkspace: true,
    })
  );
}

async function createFixture(rootDir: string) {
  const config = await createTestConfig(rootDir);
  const projectPath = await createTestProject(rootDir, "repo", { initGit: false });
  await saveCreator(config, projectPath);
  const live = new Set<string>();
  // A stop of one of these streams never settles while the run lasts: dispose releases it.
  const hung = new Set<string>();
  const hungStops = Promise.withResolvers<Result<void>>();
  const endsAsStopArrives = new Map<string, () => Promise<void>>();
  // A stopped stream reports its abort afterwards, as StreamManager does: a stop that names no
  // reason is a "system" abort, which keeps a workspace turn resumable.
  const aborts: Array<Promise<void>> = [];
  // The creator's Stops, which dispose lets finish before it closes the creator's session.
  const stops: Array<Promise<unknown>> = [];
  const services: { taskService?: TaskService } = {};
  const reportAbort = async (workspaceId: string, options: StopStreamOptions | undefined) => {
    await Promise.resolve();
    assert(services.taskService != null, "the stack must exist before a stream stops");
    await streamAbort(services.taskService, {
      type: "stream-abort",
      workspaceId,
      messageId: `${workspaceId}-stream`,
      abortReason: options?.abortReason ?? "system",
    });
  };
  const ai = createAIServiceMocks(config, {
    isStreaming: mock((workspaceId: string) => live.has(workspaceId)),
    stopStream: mock(
      async (workspaceId: string, options?: StopStreamOptions): Promise<Result<void>> => {
        // The stream ends on its own just as the stop reaches it.
        const endsFirst = endsAsStopArrives.get(workspaceId);
        endsAsStopArrives.delete(workspaceId);
        await endsFirst?.();
        if (hung.has(workspaceId)) return hungStops.promise;
        if (live.delete(workspaceId)) aborts.push(reportAbort(workspaceId, options));
        return Ok(undefined);
      }
    ),
  });
  const host = createWorkspaceServiceMocks({
    create: createdTargetMock(config, projectPath),
    remove: createConfigBackedRemoveMock(config),
  });
  const historyService = new HistoryService(config);
  const { taskService } = createTaskServiceHarness(config, {
    aiService: ai.aiService,
    workspaceService: host.workspaceService,
    historyService,
  });
  services.taskService = taskService;
  // The creator's next turn streams until the test ends.
  const creatorTurn = new AbortController();
  const creatorHost = createRealHostWorkspaceService({
    config,
    historyService,
    aiServiceOverrides: {
      streamMessage: mock(() =>
        Promise.resolve(Ok(createStartedTurnHandle(creatorTurn.signal, "creator-next")))
      ),
    },
  });
  creatorHost.service.setAgentTaskIntegration(taskService);
  // The creator's in-flight task tool call: a hard Stop aborts the creator's stream and with it
  // this call's wait.
  const toolCall = new AbortController();
  return {
    config,
    projectPath,
    live,
    hung,
    endsAsStopArrives,
    stops,
    host,
    historyService,
    taskService,
    creatorHost,
    toolCall,
    /** Waits until every stopped stream reported its abort. */
    abortsReported: async () => {
      while (aborts.length > 0) await Promise.all(aborts.splice(0));
    },
    dispose: async () => {
      hungStops.resolve(Ok(undefined));
      toolCall.abort();
      await Promise.allSettled(stops);
      creatorTurn.abort();
      await creatorHost.dispose();
    },
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/**
 * Xum restarts on the fixture's root: a new backend keeps nothing of the old one's memory and
 * runs its startup; the old one starts nothing more. Returns the turns the new backend
 * starts in a workspace, as wakesOf does.
 */
async function restartBackend(
  fx: Fixture,
  /** Runs on the new backend before its startup: the work startup begins first. */
  beforeStartup?: (taskService: TaskService) => Promise<void>
) {
  const backend = await newBackend(fx);
  await beforeStartup?.(backend.taskService);
  // Desktop startup: restart recovery, then the housekeeping that re-queues what is owed.
  await backend.taskService.initialize();
  await flushTerminalAttentionDrains(backend.taskService);
  return backend;
}

/** A new backend on the fixture's root, before its startup (restartBackend runs it). */
async function newBackend(fx: Fixture) {
  const config = await createTestConfig(fx.config.rootDir);
  const ai = createAIServiceMocks(config);
  const host = createWorkspaceServiceMocks({
    create: createdTargetMock(config, fx.projectPath),
    remove: createConfigBackedRemoveMock(config),
  });
  const historyService = new HistoryService(config);
  const { taskService } = createTaskServiceHarness(config, {
    aiService: ai.aiService,
    workspaceService: host.workspaceService,
    historyService,
  });
  return {
    config,
    taskService,
    historyService,
    wakes: (): string[] => [
      ...host.sendMessage.mock.calls.map((call) => `message:${String(call[0])}`),
      ...host.resumeStream.mock.calls.map((call) => `resume:${String(call[0])}`),
    ],
  };
}

const SUB_AGENT_PHASES: Record<string, Phase> = {
  queued: "running",
  running: "running",
  awaiting_report: "running",
  reported: "settled",
  interrupted: "stopped",
};

const subAgentResult = (workspaceId: string) => `Report from ${workspaceId}`;
const turnResult = (workspaceId: string) => `Answer from ${workspaceId}`;

async function endSubAgentStream(fx: Fixture, workspaceId: string): Promise<void> {
  if (!fx.live.delete(workspaceId)) return;
  const reportMarkdown = subAgentResult(workspaceId);
  await streamEnd(fx.taskService, {
    type: "stream-end",
    workspaceId,
    messageId: `${workspaceId}-report`,
    metadata: { model: MODEL, finishReason: "stop" },
    parts: [
      {
        type: "dynamic-tool",
        toolCallId: `${workspaceId}-report`,
        toolName: "agent_report",
        input: { reportMarkdown },
        state: "output-available",
        output: { success: true, report: { reportMarkdown } },
      },
      { type: "text", text: reportMarkdown },
    ],
  });
}

/** A running sub-agent of `parentWorkspaceId`; `foreground`: the creator's task call awaits it. */
async function startSubAgent(
  fx: Fixture,
  parentWorkspaceId: string,
  workspaceId: string,
  foreground = false
): Promise<Child> {
  await fx.config.editConfig((cfg) => {
    cfg.projects.get(fx.projectPath)?.workspaces.push(
      projectWorkspace(fx.projectPath, workspaceId, workspaceId, {
        runtimeConfig: { type: "local" },
        parentWorkspaceId,
        creatorWorkspaceId: parentWorkspaceId,
        taskStatus: "running",
        agentType: "explore",
      })
    );
    return cfg;
  });
  fx.live.add(workspaceId);
  const wait = foreground
    ? fx.taskService.waitForAgentReport(workspaceId, {
        abortSignal: fx.toolCall.signal,
        requestingWorkspaceId: parentWorkspaceId,
        backgroundOnMessageQueued: true,
      })
    : undefined;
  return {
    workspaceId,
    result: subAgentResult(workspaceId),
    settle: () => endSubAgentStream(fx, workspaceId),
    phase: () => {
      const status = findWorkspaceInConfig(fx.config, workspaceId)?.taskStatus ?? "missing";
      return Promise.resolve(SUB_AGENT_PHASES[status] ?? `other:${status}`);
    },
    waiter: track(wait),
  };
}

const TURN_PHASES: Record<string, Phase> = {
  queued: "running",
  starting: "running",
  running: "running",
  completed: "settled",
};

async function turnPhase(
  fx: Fixture,
  workspaceId: string,
  correlation: WorkspaceTurnTaskCorrelation
): Promise<Phase> {
  const manager = workspaceTurnManagerFor(fx.taskService);
  // Stopped for good: interrupted without an error, so a restart does not resume it.
  if (await manager.isWorkspaceTurnStopped(workspaceId, correlation)) return "stopped";
  const record = await manager.getWorkspaceTurnRecord(
    correlation.ownerWorkspaceId,
    correlation.taskHandleId
  );
  const status = record?.status ?? "missing";
  return TURN_PHASES[status] ?? `other:${status}`;
}

async function endTurnStream(
  fx: Fixture,
  workspaceId: string,
  correlation: WorkspaceTurnTaskCorrelation
): Promise<void> {
  if (!fx.live.delete(workspaceId)) return;
  const event: StreamEndEvent = {
    type: "stream-end",
    workspaceId,
    messageId: `${correlation.taskHandleId}-answer`,
    metadata: {
      model: MODEL,
      agentId: "exec",
      finishReason: "stop",
      muxMetadata: workspaceTurnMuxMetadata(
        correlation.ownerWorkspaceId,
        correlation.taskHandleId,
        correlation.turnId
      ),
    },
    parts: [{ type: "text", text: turnResult(workspaceId) }],
  };
  await streamEnd(fx.taskService, event);
}

/**
 * A running task(kind: "workspace") turn of `owner` (the creator by default), through the real
 * createWorkspaceTurn. `foreground`: the creator's non-bridged task call awaits it (tools/task.ts).
 */
async function startTurn(
  fx: Fixture,
  workspace: WorkspaceTurnCreateArgs["workspace"],
  foreground = false,
  owner = CREATOR
): Promise<Child> {
  const manager = workspaceTurnManagerFor(fx.taskService);
  const created = await manager.createWorkspaceTurn({
    ownerWorkspaceId: owner,
    prompt: "Continue.",
    title: "Workspace turn",
    attentionPolicy: foreground ? "blocking_until_terminal" : "notify_on_terminal",
    workspace,
    // The target's session accepts the prompt at once.
    sendMessage: async (_workspaceId, _message, _options, internal) => {
      await internal?.onAccepted?.();
      return Ok(undefined);
    },
  });
  assert(created.success, `createWorkspaceTurn failed: ${JSON.stringify(created)}`);
  const { taskId, workspaceId } = created.data;
  const record = await manager.getWorkspaceTurnRecord(owner, taskId);
  assert(record?.status === "running", "the turn must be running");
  const correlation = { ownerWorkspaceId: owner, taskHandleId: taskId, turnId: record.turnId };
  fx.live.add(workspaceId);
  const wait = foreground
    ? manager.waitForWorkspaceTurn(taskId, {
        abortSignal: fx.toolCall.signal,
        requestingWorkspaceId: owner,
        backgroundOnMessageQueued: true,
      })
    : undefined;
  return {
    workspaceId,
    result: turnResult(workspaceId),
    settle: () => endTurnStream(fx, workspaceId, correlation),
    phase: () => turnPhase(fx, workspaceId, correlation),
    waiter: track(wait),
  };
}

/** The creator's running follow-up turn on its sub-agent `subAgentId`, as task_send_message sends. */
async function startFollowUpTurn(fx: Fixture, subAgentId: string): Promise<void> {
  const created = await workspaceTurnManagerFor(fx.taskService).createWorkspaceTurn({
    ownerWorkspaceId: CREATOR,
    prompt: "Continue.",
    title: "Follow-up",
    attentionPolicy: "notify_on_terminal",
    workspace: { mode: "existing", workspaceId: subAgentId },
    allowAgentWorkspace: true,
    sendMessage: async (_workspaceId, _message, _options, internal) => {
      await internal?.onAccepted?.();
      return Ok(undefined);
    },
  });
  assert(created.success, `createWorkspaceTurn failed: ${JSON.stringify(created)}`);
  expect(await activeTurnTargets(fx)).toContain(subAgentId);
}

/**
 * A running workflow step under the creator, with a running task(kind: "workspace") turn it
 * delegated and a sub-agent under that turn's workspace.
 */
async function startStep(fx: Fixture) {
  await startSubAgent(fx, CREATOR, "step");
  await fx.config.editConfig((cfg) => {
    const step = cfg.projects.get(fx.projectPath)?.workspaces.find(({ id }) => id === "step");
    if (step != null) step.workflowTask = { runId: "run1", stepId: "slow" };
    return cfg;
  });
  const turn = await startTurn(fx, { mode: "new" }, false, "step");
  const under = await startSubAgent(fx, turn.workspaceId, "under");
  return { turn, under };
}

/** The targets of the turns that still run, as a restart would resume them. */
async function activeTurnTargets(fx: Fixture): Promise<string[]> {
  const turns = await workspaceTurnManagerFor(fx.taskService).listAllWorkspaceTurns({
    statuses: ["queued", "starting", "running"],
  });
  return turns.map((turn) => turn.workspaceId);
}

/** A child that does not end on its own in this run: only a Stop ends it. */
function keepsRunning(child: Child): Child {
  return { ...child, settle: () => Promise.resolve() };
}

async function settleAll(children: readonly Child[]): Promise<void> {
  // Leaves first, as a tree ends.
  for (const child of [...children].reverse()) await child.settle();
}

/**
 * The creator's Stop through WorkspaceService.interruptStream, with the options the Stop button
 * sends for a hard Stop. `during` runs once the Stop began, before the creator's own stream
 * stops; a hard Stop then aborts that stream, which ends the creator's in-flight tool call.
 */
function beginStop(
  fx: Fixture,
  stop: StopKind,
  during: (() => Promise<void>) | undefined
): ReturnType<Fixture["creatorHost"]["service"]["interruptStream"]> {
  const session = fx.creatorHost.session(CREATOR);
  const interrupt = session.interruptStream.bind(session);
  const spy = spyOn(session, "interruptStream").mockImplementation(async (options) => {
    await during?.();
    if (options?.soft !== true) fx.toolCall.abort();
    return interrupt(options);
  });
  const stopped = fx.creatorHost.service
    .interruptStream(
      CREATOR,
      stop === "hard" ? { retireBashMonitorAttention: true } : { soft: true }
    )
    .finally(() => spy.mockRestore());
  fx.stops.push(stopped);
  return stopped;
}

async function stopCreator(
  fx: Fixture,
  stop: StopKind | "none",
  during: (() => Promise<void>) | undefined
): Promise<void> {
  if (stop === "none") {
    await during?.();
    return;
  }
  const stopped = await beginStop(fx, stop, during);
  expect(stopped.success).toBe(true);
}

/** Every turn the task tree started in a workspace: a message (wake, report) or a resume. */
function wakesOf(fx: Fixture): string[] {
  return [
    ...fx.host.sendMessage.mock.calls.map((call) => `message:${String(call[0])}`),
    ...fx.host.resumeStream.mock.calls.map((call) => `resume:${String(call[0])}`),
  ];
}

async function readChildren(
  children: readonly Child[],
  fx: Fixture
): Promise<Array<Omit<ChildOutcome, "heardWithNextSend">>> {
  const outcomes: Array<Omit<ChildOutcome, "heardWithNextSend">> = [];
  for (const child of children) {
    outcomes.push({
      live: fx.live.has(child.workspaceId),
      phase: await child.phase(),
      waiter: child.waiter(),
    });
  }
  return outcomes;
}

type Launch = (fx: Fixture) => Promise<Child[]>;

/** The text of a history row. */
function rowText(message: MuxMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/**
 * The creator's next user send, through the real WorkspaceService; returns, per result, whether
 * the history that send's turn sees holds it before the user's message.
 */
async function sendNext(fx: Fixture, results: readonly string[]): Promise<boolean[]> {
  const next = await fx.creatorHost.service.sendMessage(CREATOR, "Next", {
    model: MODEL,
    agentId: "exec",
  });
  expect(next.success).toBe(true);
  const history = await fx.historyService.getHistoryFromLatestBoundary(CREATOR);
  assert(history.success, "the creator's history must be readable");
  const userMessage = history.data.findLastIndex(
    (message) => message.role === "user" && rowText(message) === "Next"
  );
  const seen = history.data.slice(0, userMessage).map(rowText).join("\n");
  return results.map((result) => seen.includes(result));
}

/**
 * The creator's history rows that carry `text`, each read as the chat reads a row: a synthetic
 * row is shown only when it is uiVisible (StreamingMessageAggregator's transcript filter).
 */
async function rowsCarrying(fx: Fixture, text: string): Promise<Array<{ shown: boolean }>> {
  const history = await fx.historyService.getHistoryFromLatestBoundary(CREATOR);
  assert(history.success, "the creator's history must be readable");
  return history.data
    .filter((message) => rowText(message).includes(text))
    .map((message) => ({
      shown: message.metadata?.synthetic !== true || message.metadata.uiVisible === true,
    }));
}

/** A finished notify_on_terminal workflow run of the creator, as its durable run store holds it. */
async function saveFinishedWorkflowRun(
  fx: Fixture,
  report: string,
  owner = CREATOR
): Promise<string> {
  const runId = `wfr_${owner}_stop`;
  const runStore = new WorkflowRunStore({ sessionDir: path.join(fx.config.sessionsDir, owner) });
  await runStore.createRun({
    id: runId,
    workspaceId: owner,
    workflow: {
      name: "research",
      description: "Research workflow",
      scope: "built-in",
      executable: true,
    },
    source: "export default function workflow() { return { reportMarkdown: 'done' }; }\n",
    args: {},
    attentionPolicy: "notify_on_terminal",
    now: "2026-06-19T00:00:00.000Z",
  });
  await runStore.appendStatus(runId, "running", "2026-06-19T00:00:01.000Z");
  await runStore.appendNextEvent(runId, {
    type: "result",
    at: "2026-06-19T00:00:02.000Z",
    result: { reportMarkdown: report },
  });
  await runStore.appendStatus(runId, "completed", "2026-06-19T00:00:03.000Z");
  return runId;
}

/**
 * Launch, Stop, then the creator's next send once the backend settled what the Stop left, then
 * for "after" the children end on their own, and the creator goes idle, which drains what is
 * owed to it.
 */
async function runStop(
  fx: Fixture,
  launch: Launch,
  stop: StopKind | "none",
  settles: Settles
): Promise<StopOutcome> {
  const children = await launch(fx);
  if (settles === "before") await settleAll(children);
  await flushTerminalAttentionDrains(fx.taskService);
  const wakesBefore = wakesOf(fx).length;
  await stopCreator(fx, stop, settles === "during" ? () => settleAll(children) : undefined);
  await fx.abortsReported();
  const afterStop = await readChildren(children, fx);
  await flushTerminalAttentionDrains(fx.taskService);
  const heard = await sendNext(
    fx,
    children.map((child) => child.result)
  );
  if (settles === "after") await settleAll(children);
  await fx.abortsReported();
  fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
  await flushTerminalAttentionDrains(fx.taskService);
  return {
    children: afterStop.map((outcome, index) => ({ ...outcome, heardWithNextSend: heard[index] })),
    wakesSinceStop: wakesOf(fx).slice(wakesBefore),
  };
}

/** A StopOutcome where the rule leaves a field open: it holds a matcher (expect.any) there. */
interface ExpectedStopOutcome {
  children: Array<Record<keyof ChildOutcome, unknown>>;
  wakesSinceStop: string[];
}

/** Where the rule leaves open how a child's result reached the creator. */
const OPEN: unknown = expect.any(Boolean);

/** Rows a sent wake leaves to the session that runs it: the fake send here writes none. */
const OPEN_ROWS: unknown = expect.any(Array);

/**
 * Whether the creator's next user turn finds the child's result in its history. A result that
 * came before the Stop reached the creator then, by its path's own means (a wake, a report row),
 * as did one a foreground wait received (its tool result): both are left open.
 */
const HEARD_WITH_NEXT_SEND: Record<Settles, (foreground: boolean) => unknown> = {
  before: () => OPEN,
  during: (foreground) => (foreground ? OPEN : true),
  after: () => false,
};

/**
 * The hard-Stop rule: after a hard Stop no delegated result starts a creator turn, and a result
 * that finished before or during the Stop reaches the creator with its next user-started turn. No
 * child still streams. A child still running when the Stop reaches it reads stopped for good,
 * and the creator's wait on it was rejected. A child that ended on its own keeps its result.
 */
function hardStopOutcome(children: readonly ChildSpec[], settles: Settles): ExpectedStopOutcome {
  return {
    children: children.map((child) =>
      hardStopChildOutcome(child.foreground, child.settles ?? settles)
    ),
    wakesSinceStop: [],
  };
}

function hardStopChildOutcome(
  foreground: boolean,
  settles: Settles
): ExpectedStopOutcome["children"][number] {
  const endedOnItsOwn = settles !== "after";
  return {
    live: false,
    phase: endedOnItsOwn ? "settled" : "stopped",
    waiter: foreground ? (endedOnItsOwn ? "resolved" : "rejected") : "none",
    heardWithNextSend: HEARD_WITH_NEXT_SEND[settles](foreground),
  };
}

/**
 * A child of a scenario: whether the creator's task call awaits it, and, when it ends at another
 * moment than the run's, that moment ("after": still running when the Stop reaches it).
 */
interface ChildSpec {
  foreground: boolean;
  settles?: Settles;
}

/**
 * How long a step of a hung-stop row may run before the row reads it as hung. The Stop's own
 * bound fires at once there (withImmediateStopBound), so a bounded step ends well within it.
 */
const HUNG_GUARD_MS = 5_000;

type Guarded<T> = { settled: true; value: T } | { settled: false };

async function guarded<T>(promise: Promise<T>): Promise<Guarded<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<Guarded<T>>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), HUNG_GUARD_MS);
  });
  try {
    return await Promise.race([promise.then((value) => ({ settled: true as const, value })), hung]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `body` with the Stop's per-stream bound (TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS) firing on
 * a 0 ms macrotask, as taskService.lifecycle's hung-stop tests do: a stop that settles wins the
 * race to it, and only one that never settles loses.
 */
async function withImmediateStopBound<T>(body: () => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    timeout?: number
  ) =>
    originalSetTimeout(
      handler,
      timeout === TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS ? 0 : timeout
    )) as typeof setTimeout);
  try {
    return await body();
  } finally {
    spy.mockRestore();
  }
}

/** A hard Stop of the creator while a child's stream never stops, and the creator's next send. */
async function runHungStop(fx: Fixture, launch: Launch) {
  const [child] = await launch(fx);
  fx.hung.add(child.workspaceId);
  return withImmediateStopBound(async () => {
    const stop = await guarded(beginStop(fx, "hard", undefined));
    const next = await guarded(
      fx.creatorHost.service.sendMessage(CREATOR, "Next", { model: MODEL, agentId: "exec" })
    );
    return {
      stop: stop.settled ? (stop.value.success ? "ended" : `failed: ${stop.value.error}`) : "hung",
      phase: await child.phase(),
      /** It keeps its stop latch: nothing starts a turn there before its stream stops. */
      latched: fx.taskService.isWorkspaceStopInProgress(child.workspaceId),
      nextSend: next.settled
        ? next.value.success
          ? "admitted"
          : `refused: ${JSON.stringify(next.value.error)}`
        : "hung",
    };
  });
}

describe("a creator's Stop and the work it delegated", () => {
  let rootDir: string;
  const fixtures: Fixture[] = [];
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    for (const fx of fixtures.splice(0)) await fx.dispose();
    await removeTaskServiceTestRoot(rootDir);
  });

  async function fixture(name: string): Promise<Fixture> {
    const fx = await createFixture(path.join(rootDir, name));
    fixtures.push(fx);
    return fx;
  }

  /** Soft: nothing changes, so the outcome is that of the same run without a Stop. */
  async function expectSoftStopChangesNothing(launch: Launch, settles: Settles): Promise<void> {
    const stopped = await runStop(await fixture("soft"), launch, "soft", settles);
    const unstopped = await runStop(await fixture("none"), launch, "none", settles);
    expect(stopped).toEqual(unstopped);
  }

  type Path = "sub-agent" | "workspace turn";
  interface Scenario {
    /** The children, in launch order. */
    children: ChildSpec[];
    paths: Partial<Record<Path, Launch>>;
  }

  // Each scenario on the sub-agent path and on the workspace-turn path, with the same expected
  // outcome. The workspace-turn children are what task(kind: "workspace") starts.
  const SCENARIOS: Record<string, Scenario> = {
    "a running background child": {
      children: [{ foreground: false }],
      paths: {
        "sub-agent": async (fx) => [await startSubAgent(fx, CREATOR, "sub")],
        "workspace turn": async (fx) => [await startTurn(fx, { mode: "new" })],
      },
    },
    "a running child the creator awaits": {
      children: [{ foreground: true }],
      paths: {
        "sub-agent": async (fx) => [await startSubAgent(fx, CREATOR, "sub", true)],
        "workspace turn": async (fx) => [await startTurn(fx, { mode: "new" }, true)],
      },
    },
    "a sub-agent running under a running child": {
      children: [{ foreground: false }, { foreground: false }],
      paths: {
        "sub-agent": async (fx) => [
          await startSubAgent(fx, CREATOR, "sub"),
          await startSubAgent(fx, "sub", "grandchild"),
        ],
        "workspace turn": async (fx) => {
          const target = await startTurn(fx, { mode: "new" });
          return [target, await startSubAgent(fx, target.workspaceId, "grandchild")];
        },
      },
    },
    // Workspace turns only: a sub-agent has no disposable workspace. A disposable target is
    // removed once its turn settles, so the Stop must reach the sub-agent below it first.
    "a sub-agent running under a running disposable child": {
      children: [{ foreground: false }, { foreground: false }],
      paths: {
        "workspace turn": async (fx) => {
          const target = await startTurn(fx, { mode: "new", disposable: true });
          return [target, await startSubAgent(fx, target.workspaceId, "grandchild")];
        },
      },
    },
    // A disposable target's own task(kind: "workspace") turn runs in a workspace it created.
    "a turn running under a running disposable child's own turn": {
      children: [{ foreground: false }, { foreground: false }],
      paths: {
        "workspace turn": async (fx) => {
          const target = await startTurn(fx, { mode: "new", disposable: true });
          return [target, await startTurn(fx, { mode: "new" }, false, target.workspaceId)];
        },
      },
    },
  };

  /** One row per scenario and path. */
  function rowsOf(scenarios: Record<string, Scenario>) {
    return Object.entries(scenarios).flatMap(([name, scenario]) =>
      Object.entries(scenario.paths).map(([pathName, launch]) => ({
        name,
        path: pathName,
        children: scenario.children,
        launch,
      }))
    );
  }
  const PARITY_ROWS = rowsOf(SCENARIOS);

  test.each(PARITY_ROWS)(
    "a hard Stop stops $name on the $path path, and starts no creator turn",
    async (row) => {
      const outcome = await runStop(await fixture("hard"), row.launch, "hard", "after");
      expect<unknown>(outcome).toEqual(hardStopOutcome(row.children, "after"));
    },
    ROW_TIMEOUT_MS
  );

  // The creator's rule for a result that lands while its hard Stop runs: it starts no creator turn
  // and reaches the creator with its next user-started turn. With a child the creator awaits still
  // running, the result waits for the Stop to end that child before it can be delivered.
  const DURING_SCENARIOS: Record<string, Scenario> = {
    "a background child": SCENARIOS["a running background child"],
    "a background child, while a child the creator awaits still runs,": {
      children: [{ foreground: false }, { foreground: true, settles: "after" }],
      paths: {
        "sub-agent": async (fx) => [
          await startSubAgent(fx, CREATOR, "sub"),
          keepsRunning(await startSubAgent(fx, CREATOR, "awaited", true)),
        ],
        "workspace turn": async (fx) => [
          await startTurn(fx, { mode: "new" }),
          keepsRunning(await startTurn(fx, { mode: "new" }, true)),
        ],
      },
    },
  };

  test.each(rowsOf(DURING_SCENARIOS))(
    "$name that ends during a hard Stop reaches the creator with its next send on the $path path",
    async (row) => {
      const outcome = await runStop(await fixture("hard"), row.launch, "hard", "during");
      expect<unknown>(outcome).toEqual(hardStopOutcome(row.children, "during"));
    },
    ROW_TIMEOUT_MS
  );

  // A child whose stream never stops costs the creator's Stop at most the bound a sub-agent's
  // stop has (TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS): the Stop ends, the child reads stopped
  // for good and keeps its stop latch, and the creator's next send is admitted.
  test.each(rowsOf({ "a running background child": SCENARIOS["a running background child"] }))(
    "a hard Stop ends within the stop bound when $name's stream never stops on the $path path",
    async (row) => {
      const fx = await fixture("hung");
      const outcome = await runHungStop(fx, row.launch);
      // A restart while the stream still hangs: recovery re-enqueues the wake of every
      // interrupted turn its owner was not told of, so the Stop must have suppressed it already.
      const wakesBefore = wakesOf(fx).length;
      await workspaceTurnManagerFor(
        fx.taskService
      ).recoverTerminalWorkspaceTurnAttentionNotifications();
      fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
      await flushTerminalAttentionDrains(fx.taskService);
      expect({ ...outcome, wakesAfterRestart: wakesOf(fx).slice(wakesBefore) }).toEqual({
        stop: "ended",
        phase: "stopped",
        latched: true,
        nextSend: "admitted",
        wakesAfterRestart: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  // task_stop of a sub-agent ends the turns that run on it (a follow-up the creator sent it) before
  // it stops the sub-agent's own stream. Each turn costs that Stop at most the stop bound, as a
  // hard Stop's turns do: the Stop ends, and a restart wakes nobody for the turn it stopped.
  // Calibration: the control (no turn on the sub-agent) passes on main, where an unbounded turn
  // interrupt hangs the Stop.
  test.each([
    { name: "a turn on it", turnOnIt: true },
    { name: "no turn on it", turnOnIt: false },
  ])(
    "task_stop of a sub-agent whose stream never stops, with $name, ends within the stop bound",
    async (row) => {
      const fx = await fixture("task-stop-hung");
      await startSubAgent(fx, CREATOR, "sub");
      if (row.turnOnIt) await startFollowUpTurn(fx, "sub");
      fx.hung.add("sub");
      const stop = await withStopBoundsPassed(() =>
        guarded(fx.taskService.stopDescendantAgentTask(CREATOR, "sub"))
      );
      const wakesBefore = wakesOf(fx).length;
      await workspaceTurnManagerFor(
        fx.taskService
      ).recoverTerminalWorkspaceTurnAttentionNotifications();
      fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
      await flushTerminalAttentionDrains(fx.taskService);
      expect({
        stop: stop.settled ? (stop.value.success ? "ended" : "failed") : "hung",
        activeTurns: await activeTurnTargets(fx),
        wakesAfterRestart: wakesOf(fx).slice(wakesBefore),
      }).toEqual({ stop: "ended", activeTurns: [], wakesAfterRestart: [] });
    },
    ROW_TIMEOUT_MS
  );

  // A delegated turn on a disposable workspace ends with that workspace's removal, which takes
  // the task tree's lifecycle lock (WorkspaceService.remove; the fake host's remove refuses a
  // caller that holds it). task_stop ends such turns once it released that lock, so the
  // workspace goes, and a turn whose stream stops at once costs it no stop bound.
  test(
    "task_stop of a sub-agent ends its delegated turn on a disposable workspace without waiting for the stop bound",
    async () => {
      const fx = await fixture("task-stop-disposable");
      await startSubAgent(fx, CREATOR, "sub");
      const turn = await startTurn(fx, { mode: "new", disposable: true }, false, "sub");
      let boundsPassed = 0;
      const stop = await withStopBoundsPassed(
        () => guarded(fx.taskService.stopDescendantAgentTask(CREATOR, "sub")),
        () => boundsPassed++
      );
      const lockFree = await guarded(
        fx.taskService.withTaskTreeLifecycleLock("sub", () => Promise.resolve(true))
      );
      expect({
        ended: stop.settled,
        boundsPassed,
        targetRemoved: findWorkspaceInConfig(fx.config, turn.workspaceId) == null,
        lockFree: lockFree.settled,
      }).toEqual({ ended: true, boundsPassed: 0, targetRemoved: true, lockFree: true });
    },
    ROW_TIMEOUT_MS
  );

  // An archive stops an active sub-agent and its sub-agent descendants, and ends no turn the
  // sub-agent delegated: it also leaves the sub-agents under that turn's workspace running, so no
  // turn keeps running over a stopped part of its tree.
  test(
    "archiving a sub-agent leaves its delegated turn and the sub-agent under that turn's workspace running",
    async () => {
      const fx = await fixture("archive-delegated");
      const sub = await startSubAgent(fx, CREATOR, "sub");
      const turn = await startTurn(fx, { mode: "new" }, false, "sub");
      const under = await startSubAgent(fx, turn.workspaceId, "under");
      // WorkspaceService.archiveUnlocked, under the sub-agent's task-tree lock.
      await fx.taskService.withTaskTreeLifecycleLock("sub", () =>
        fx.taskService.stopAgentTaskForArchiveWhileTaskTreeLocked("sub")
      );
      await fx.abortsReported();
      const [subAfter, turnAfter, underAfter] = await readChildren([sub, turn, under], fx);
      expect({ sub: subAfter, turn: turnAfter, under: underAfter }).toEqual({
        sub: { live: false, phase: "stopped", waiter: "none" },
        turn: { live: true, phase: "running", waiter: "none" },
        under: { live: true, phase: "running", waiter: "none" },
      });
    },
    ROW_TIMEOUT_MS
  );

  // Every owner a hard Stop stops stays quiet as the root does, until the user or its creator
  // sends to it: a result that lands while the Stop runs starts no turn of a stopped sub-agent in
  // the middle of the tree (R → M → L), nor of the owner of a turn the Stop ends.
  async function stopWhileLeafReports(fx: Fixture) {
    const mid = keepsRunning(await startSubAgent(fx, CREATOR, "mid"));
    const leaf = await startSubAgent(fx, "mid", "leaf");
    await flushTerminalAttentionDrains(fx.taskService);
    const wakesBefore = wakesOf(fx).length;
    fx.endsAsStopArrives.set(leaf.workspaceId, () => leaf.settle());
    await stopCreator(fx, "hard", undefined);
    await fx.abortsReported();
    await flushTerminalAttentionDrains(fx.taskService);
    return {
      phases: [await mid.phase(), await leaf.phase()],
      wakesSinceStop: wakesOf(fx).slice(wakesBefore),
    };
  }

  test(
    "a result that lands as a hard Stop reaches a leaf starts no turn of the stopped sub-agent above it",
    async () => {
      const fx = await fixture("quiet-mid");
      expect(await stopWhileLeafReports(fx)).toEqual({
        phases: ["stopped", "settled"],
        wakesSinceStop: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  test(
    "a stopped sub-agent in the middle of the tree stays quiet across a restart, and its creator's message reaches it",
    async () => {
      const fx = await fixture("quiet-mid-restart");
      const stopped = await stopWhileLeafReports(fx);
      const restarted = await restartBackend(fx);
      const restartWakes = restarted.wakes();
      const sent = await restarted.taskService.sendAgentTreeMessage(CREATOR, "mid", "Go on.");
      expect({
        wakesSinceStop: stopped.wakesSinceStop,
        restartWakes,
        sent: sent.success,
        afterSend: restarted.wakes().slice(restartWakes.length),
      }).toEqual({ wakesSinceStop: [], restartWakes: [], sent: true, afterSend: ["message:mid"] });
    },
    ROW_TIMEOUT_MS
  );

  // The creator's message to a stopped sub-agent reactivates it (guidanceTargetIsInactive), and
  // that send saves a row that is not synthetic: the startup read counts it as typed after the
  // stop, so a restart keeps the sub-agent resumed and removes its stamp. Passes at 1c8952b4462
  // too; it pins that the lift reaches the restart.
  test(
    "a stopped sub-agent that its creator sent new work stays resumed across a restart",
    async () => {
      const fx = await fixture("quiet-mid-guided");
      await stopWhileLeafReports(fx);
      // The user resumes the creator (its send's reset).
      fx.taskService.resetAutoResumeCount(CREATOR);
      // WorkspaceService.sendMessage: the row it saves, its reset, and its acceptance.
      let sends = 0;
      fx.host.sendMessage.mockImplementation((async (
        workspaceId: string,
        message: string,
        _options: unknown,
        internal?: SendMessageInternalOptions
      ) => {
        await fx.historyService.appendToHistory(
          workspaceId,
          createMuxMessage(`sent-${++sends}`, "user", message, {
            timestamp: Date.now(),
            ...(internal?.synthetic === true ? { synthetic: true } : {}),
          })
        );
        if (internal?.skipAutoResumeReset !== true)
          fx.taskService.resetAutoResumeCount(workspaceId);
        await internal?.onAccepted?.();
        return Ok(undefined);
      }) as never);
      const sent = await fx.taskService.sendAgentTreeMessage(CREATOR, "mid", "New work.");
      await flushTerminalAttentionDrains(fx.taskService);
      const restarted = await restartBackend(fx);
      const restartWakes = restarted.wakes();
      const runId = await saveFinishedWorkflowRun(fx, "Workflow finished", "mid");
      restarted.taskService.noteWorkflowRunTerminalAttention({
        ownerWorkspaceId: "mid",
        runId,
        status: "completed",
      });
      await flushTerminalAttentionDrains(restarted.taskService);
      expect({
        sent: sent.success,
        stamp: findWorkspaceInConfig(fx.config, "mid")?.hardStoppedAt,
        afterRestart: restarted.wakes().slice(restartWakes.length),
      }).toEqual({ sent: true, stamp: undefined, afterRestart: ["message:mid"] });
    },
    ROW_TIMEOUT_MS
  );

  // A result owed to the stopped M is still held at the restart (a context change in flight held
  // its delivery), so only M's stamp can keep it quiet there: the restart starts no turn of M, and
  // the creator's message still reaches M.
  test(
    "a result owed at a restart to a stopped sub-agent in the middle of the tree starts no turn of it",
    async () => {
      const fx = await fixture("quiet-mid-owed");
      await startSubAgent(fx, CREATOR, "mid");
      const turn = await startTurn(fx, { mode: "new" }, false, "mid");
      spyOn(fx.host.workspaceService, "isContextMutating").mockImplementation(() => true);
      const wakesBefore = wakesOf(fx).length;
      await stopCreator(fx, "hard", () => turn.settle());
      await fx.abortsReported();
      await flushTerminalAttentionDrains(fx.taskService);
      const beforeRestart = wakesOf(fx).slice(wakesBefore);
      const restarted = await restartBackend(fx);
      const restartWakes = restarted.wakes();
      const sent = await restarted.taskService.sendAgentTreeMessage(CREATOR, "mid", "Go on.");
      expect({
        beforeRestart,
        restartWakes,
        sent: sent.success,
        afterSend: restarted.wakes().slice(restartWakes.length),
      }).toEqual({ beforeRestart: [], restartWakes: [], sent: true, afterSend: ["message:mid"] });
    },
    ROW_TIMEOUT_MS
  );

  // A wake of a turn's owner that began preparing before the Stop listed the turn (after Phase A
  // released the owner) must fail its admission: the listing advances the owner's stop epoch and
  // latches it while the turn stops, as Phase A does for a stopped sub-agent.
  test(
    "a hard Stop fences the owner of a turn it stops while the turn stops",
    async () => {
      const fx = await fixture("quiet-owner-fence");
      await startSubAgent(fx, CREATOR, "mid");
      const turn = await startTurn(fx, { mode: "new" }, false, "mid");
      const manager = workspaceTurnManagerFor(fx.taskService);
      let epochAtListing = -1;
      for (const method of ["listAllWorkspaceTurns", "listWorkspaceTurnTasks"] as const) {
        const list = manager[method].bind(manager) as (...args: unknown[]) => Promise<unknown>;
        spyOn(manager, method).mockImplementation(((...args: unknown[]) => {
          epochAtListing = fx.taskService.getWorkspaceStopEpoch("mid");
          return list(...args);
        }) as never);
      }
      let duringTurnStop: unknown;
      fx.endsAsStopArrives.set(turn.workspaceId, () => {
        duringTurnStop = {
          epochAdvanced: fx.taskService.getWorkspaceStopEpoch("mid") !== epochAtListing,
          latched: fx.taskService.isWorkspaceStopInProgress("mid"),
        };
        return Promise.resolve();
      });
      await stopCreator(fx, "hard", undefined);
      expect({
        duringTurnStop,
        latchedAfter: fx.taskService.isWorkspaceStopInProgress("mid"),
      }).toEqual({
        duringTurnStop: { epochAdvanced: true, latched: true },
        latchedAfter: false,
      });
    },
    ROW_TIMEOUT_MS
  );

  // The quiet marks cost the Stop nothing it did before: when the turns of its reach cannot be
  // read, it loses only the marks of their owners and stops its sub-agents as before.
  test(
    "a hard Stop whose turn listing fails still stops its sub-agents",
    async () => {
      const fx = await fixture("quiet-listing-fails");
      const sub = await startSubAgent(fx, CREATOR, "sub");
      const manager = workspaceTurnManagerFor(fx.taskService);
      const unreadable = () =>
        Promise.reject(new Error("EIO: the handle directory cannot be read"));
      spyOn(manager, "listAllWorkspaceTurns").mockImplementation(unreadable);
      spyOn(manager, "listWorkspaceTurnTasks").mockImplementation(unreadable);
      await stopCreator(fx, "hard", undefined);
      await fx.abortsReported();
      const [after] = await readChildren([sub], fx);
      expect(after).toEqual({ live: false, phase: "stopped", waiter: "none" });
    },
    ROW_TIMEOUT_MS
  );

  // The Stop contains its sub-agents before it reads any turn (one listing, after Phase B): a
  // listing that never answers holds only the turns, never a sub-agent's stream.
  test(
    "a hard Stop whose turn-owner listing never settles still stops its sub-agents' streams",
    async () => {
      const fx = await fixture("quiet-listing-hangs");
      await startSubAgent(fx, CREATOR, "sub");
      const listing = Promise.withResolvers<never[]>();
      spyOn(workspaceTurnManagerFor(fx.taskService), "listWorkspaceTurnTasks").mockImplementation(
        () => listing.promise
      );
      const stopReachedSub = Promise.withResolvers<void>();
      fx.endsAsStopArrives.set("sub", () => {
        stopReachedSub.resolve();
        return Promise.resolve();
      });
      const stop = beginStop(fx, "hard", undefined);
      const reached = await guarded(stopReachedSub.promise);
      listing.resolve([]);
      await stop;
      await fx.abortsReported();
      expect({ subStreamStopped: reached.settled, subLive: fx.live.has("sub") }).toEqual({
        subStreamStopped: true,
        subLive: false,
      });
    },
    ROW_TIMEOUT_MS
  );

  /** The config writes during `body` that changed some row's hardStoppedAt. */
  async function countStampWrites(fx: Fixture, body: () => Promise<void>): Promise<number> {
    const stampsOf = () =>
      JSON.stringify(
        [...fx.config.loadConfigOrDefault().projects.values()]
          .flatMap((project) => project.workspaces)
          .map((row) => [row.id, row.hardStoppedAt])
      );
    let writes = 0;
    const edit = fx.config.editConfig.bind(fx.config);
    const spy = spyOn(fx.config, "editConfig").mockImplementation(async (...args) => {
      const before = stampsOf();
      const result = await edit(...args);
      if (stampsOf() !== before) writes++;
      return result;
    });
    try {
      await body();
    } finally {
      spy.mockRestore();
    }
    return writes;
  }

  /** Rows with a hard Stop of one minute ago, as a previous run's Stop left them. */
  async function saveStampedRows(fx: Fixture, ids: readonly string[]): Promise<string> {
    const hardStoppedAt = new Date(Date.now() - 60_000).toISOString();
    await fx.config.editConfig((cfg) => {
      for (const id of ids) {
        cfg.projects.get(fx.projectPath)?.workspaces.push(
          projectWorkspace(fx.projectPath, id, id, {
            runtimeConfig: { type: "local" },
            parentWorkspaceId: CREATOR,
            creatorWorkspaceId: CREATOR,
            taskStatus: "interrupted",
            agentType: "explore",
            hardStoppedAt,
          })
        );
      }
      return cfg;
    });
    return hardStoppedAt;
  }

  // Each stamp is a full config rewrite: a Stop stamps every owner it quiets in one write, beside
  // the root's own (markHardStop).
  test(
    "a hard Stop over several owners stamps them in one config write",
    async () => {
      const fx = await fixture("stamp-batch");
      for (const id of ["a", "b", "c"]) await startSubAgent(fx, CREATOR, id);
      const writes = await countStampWrites(fx, () => stopCreator(fx, "hard", undefined));
      expect({
        writes,
        stamped: ["a", "b", "c"].map(
          (id) => findWorkspaceInConfig(fx.config, id)?.hardStoppedAt != null
        ),
      }).toEqual({ writes: 2, stamped: [true, true, true] });
    },
    ROW_TIMEOUT_MS
  );

  // A startup reads every stamped row's history: never more than the pool's size at once.
  test(
    "a startup reads at most a pool of stamped rows' histories at once",
    async () => {
      const fx = await fixture("stamp-pool");
      const ids = Array.from({ length: STARTUP_HARD_STOP_READ_CONCURRENCY + 3 }, (_, i) => `s${i}`);
      await saveStampedRows(fx, ids);
      const backend = await newBackend(fx);
      const read = backend.historyService.iterateFullHistory.bind(backend.historyService);
      const poolFull = Promise.withResolvers<void>();
      let inFlight = 0;
      let most = 0;
      spyOn(backend.historyService, "iterateFullHistory").mockImplementation(async (...args) => {
        if (!ids.includes(args[0])) return read(...args);
        inFlight++;
        most = Math.max(most, inFlight);
        if (inFlight === STARTUP_HARD_STOP_READ_CONCURRENCY) poolFull.resolve();
        await poolFull.promise;
        try {
          return await read(...args);
        } finally {
          inFlight--;
        }
      });
      await backend.taskService.initialize();
      expect(most).toBe(STARTUP_HARD_STOP_READ_CONCURRENCY);
    },
    ROW_TIMEOUT_MS
  );

  // A history scan cannot be cancelled: one past its bound still reads its file, so its slot stays
  // taken until it settles, and the rows queued behind a pool of such scans fail closed in time
  // (bound shortened here), stopped, instead of starting more scans.
  test(
    "a startup whose pool is held by scans that never answer starts no more scans",
    async () => {
      const fx = await fixture("stamp-pool-stalled");
      const ids = Array.from({ length: STARTUP_HARD_STOP_READ_CONCURRENCY + 1 }, (_, i) => `s${i}`);
      await saveStampedRows(fx, ids);
      const backend = await newBackend(fx);
      const read = backend.historyService.iterateFullHistory.bind(backend.historyService);
      let started = 0;
      let stalls = true;
      spyOn(backend.historyService, "iterateFullHistory").mockImplementation((...args) => {
        if (!stalls || !ids.includes(args[0])) return read(...args);
        started++;
        return new Promise(() => undefined);
      });
      const originalSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        timeout?: number
      ) =>
        originalSetTimeout(
          handler,
          timeout === STARTUP_RECOVERY_PROBE_TIMEOUT_MS ? 300 : timeout
        )) as typeof setTimeout);
      let settled = false;
      try {
        settled = (await guarded(backend.taskService.recoverInterruptedTasks())).settled;
      } finally {
        timers.mockRestore();
      }
      // The queued row fails closed: stopped, as the rows whose scans stalled. Its history answers
      // again for the result's delivery.
      stalls = false;
      const queued = ids[STARTUP_HARD_STOP_READ_CONCURRENCY];
      const runId = await saveFinishedWorkflowRun(fx, "Workflow finished", queued);
      backend.taskService.noteWorkflowRunTerminalAttention({
        ownerWorkspaceId: queued,
        runId,
        status: "completed",
      });
      await flushTerminalAttentionDrains(backend.taskService);
      expect({ settled, started, wakes: backend.wakes() }).toEqual({
        settled: true,
        started: STARTUP_HARD_STOP_READ_CONCURRENCY,
        wakes: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  // A send that clears a row's stop (resetAutoResumeCount) while that row's read still waits for
  // a slot came after the stop the read is about: the read must not stop the row again.
  test(
    "a stop cleared while its startup read waits for a slot stays cleared",
    async () => {
      const fx = await fixture("stamp-pool-cleared");
      const ids = Array.from({ length: STARTUP_HARD_STOP_READ_CONCURRENCY + 1 }, (_, i) => `s${i}`);
      const queued = ids[STARTUP_HARD_STOP_READ_CONCURRENCY];
      await saveStampedRows(fx, ids);
      const backend = await newBackend(fx);
      const read = backend.historyService.iterateFullHistory.bind(backend.historyService);
      const poolFull = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let inFlight = 0;
      spyOn(backend.historyService, "iterateFullHistory").mockImplementation(async (...args) => {
        if (!ids.includes(args[0]) || args[0] === queued) return read(...args);
        if (++inFlight === STARTUP_HARD_STOP_READ_CONCURRENCY) poolFull.resolve();
        await gate.promise;
        return read(...args);
      });
      const recovery = backend.taskService.recoverInterruptedTasks();
      await poolFull.promise;
      backend.taskService.resetAutoResumeCount(queued);
      gate.resolve();
      await recovery;
      const runId = await saveFinishedWorkflowRun(fx, "Workflow finished", queued);
      backend.taskService.noteWorkflowRunTerminalAttention({
        ownerWorkspaceId: queued,
        runId,
        status: "completed",
      });
      await flushTerminalAttentionDrains(backend.taskService);
      expect(backend.wakes()).toEqual([`message:${queued}`]);
    },
    ROW_TIMEOUT_MS
  );

  // A stamp the user typed after no longer holds: the startup that reads it removes it, so the
  // next one does not read that row again. One that still holds stays.
  test(
    "a startup removes the stamps that no longer hold and keeps the ones that do",
    async () => {
      const fx = await fixture("stamp-gc");
      await saveStampedRows(fx, ["resumed", "held"]);
      await fx.historyService.appendToHistory(
        "resumed",
        createMuxMessage("typed", "user", "Carry on.", { timestamp: Date.now() })
      );
      await restartBackend(fx);
      expect({
        resumed: findWorkspaceInConfig(fx.config, "resumed")?.hardStoppedAt,
        held: findWorkspaceInConfig(fx.config, "held")?.hardStoppedAt != null,
      }).toEqual({ resumed: undefined, held: true });
    },
    ROW_TIMEOUT_MS
  );

  // The removal of lifted stamps is bounded as the reads are: a config write that never settles
  // costs startup recovery at most STARTUP_RECOVERY_PROBE_TIMEOUT_MS (shortened here).
  test(
    "startup recovery finishes when the removal of a lifted stamp never settles",
    async () => {
      const fx = await fixture("stamp-gc-hangs");
      await saveStampedRows(fx, ["resumed"]);
      await fx.historyService.appendToHistory(
        "resumed",
        createMuxMessage("typed", "user", "Carry on.", { timestamp: Date.now() })
      );
      const backend = await newBackend(fx);
      const edit = backend.config.editConfig.bind(backend.config);
      const removesStamp = (...args: Parameters<typeof edit>) =>
        args[0](structuredClone(backend.config.loadConfigOrDefault())).projects
          .get(fx.projectPath)
          ?.workspaces.find((row) => row.id === "resumed")?.hardStoppedAt == null;
      spyOn(backend.config, "editConfig").mockImplementation((...args) =>
        removesStamp(...args) ? new Promise(() => undefined) : edit(...args)
      );
      const originalSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: () => void,
        timeout?: number
      ) =>
        originalSetTimeout(
          handler,
          timeout === STARTUP_RECOVERY_PROBE_TIMEOUT_MS ? 300 : timeout
        )) as typeof setTimeout);
      try {
        const recovered = await guarded(backend.taskService.recoverInterruptedTasks());
        expect(recovered.settled).toBe(true);
      } finally {
        timers.mockRestore();
      }
    },
    ROW_TIMEOUT_MS
  );

  // Peer sends never lift a stopped workspace's quiet (skipAutoResumeReset), and one through the
  // stopped tree is refused (isPeerChainInterrupted), on main too: the chain holds the root.
  test(
    "a peer message to a stopped sub-agent in the middle of the tree starts no turn of it",
    async () => {
      const fx = await fixture("quiet-mid-peer");
      await stopWhileLeafReports(fx);
      const wakesBefore = wakesOf(fx).length;
      await fx.taskService.sendAgentTreeMessage(EXISTING, "mid", "From a peer.");
      await flushTerminalAttentionDrains(fx.taskService);
      expect(wakesOf(fx).slice(wakesBefore)).toEqual([]);
    },
    ROW_TIMEOUT_MS
  );

  test(
    "a hard Stop stamps the owner of a turn it ends below the root",
    async () => {
      const fx = await fixture("quiet-turn-owner");
      const target = await startTurn(fx, { mode: "new" });
      const deeper = await startTurn(fx, { mode: "new" }, false, target.workspaceId);
      await stopCreator(fx, "hard", undefined);
      await fx.abortsReported();
      expect({
        deeper: await deeper.phase(),
        ownerStamped: findWorkspaceInConfig(fx.config, target.workspaceId)?.hardStoppedAt != null,
      }).toEqual({ deeper: "stopped", ownerStamped: true });
    },
    ROW_TIMEOUT_MS
  );

  // Guard: the quiet stays inside the stopped tree. A sub-agent of another workspace is resumed by
  // its child's report while the Stop runs, as without it.
  test(
    "a sub-agent outside the hard-stopped tree is still resumed by its child's report",
    async () => {
      const fx = await fixture("quiet-outside");
      await fx.config.editConfig((cfg) => {
        cfg.projects
          .get(fx.projectPath)
          ?.workspaces.push(
            projectWorkspace(fx.projectPath, "other", "other", { runtimeConfig: { type: "local" } })
          );
        return cfg;
      });
      const outside = await startSubAgent(fx, "other", "outside");
      fx.live.delete(outside.workspaceId);
      const child = await startSubAgent(fx, "outside", "outside-child");
      await startSubAgent(fx, CREATOR, "sub");
      const wakesBefore = wakesOf(fx).length;
      await stopCreator(fx, "hard", () => child.settle());
      await fx.abortsReported();
      await flushTerminalAttentionDrains(fx.taskService);
      expect(wakesOf(fx).slice(wakesBefore)).toEqual(["resume:outside"]);
    },
    ROW_TIMEOUT_MS
  );

  // The turns of one Stop end together: two turns whose streams never stop cost it one bound, not
  // one each. Calibration: interrupting them one by one requests the second stream stop only after
  // the first bound passed.
  test(
    "task_stop of a sub-agent requests every hung turn's stream stop before the first bound passes",
    async () => {
      const fx = await fixture("task-stop-two-hung");
      await startSubAgent(fx, CREATOR, "sub");
      await startSubAgent(fx, "sub", "grandchild");
      await startFollowUpTurn(fx, "sub");
      await startFollowUpTurn(fx, "grandchild");
      fx.hung.add("sub");
      fx.hung.add("grandchild");
      // The fixture's stopStream asks `hung` first: each ask is a requested stream stop.
      const events: string[] = [];
      const asks = fx.hung.has.bind(fx.hung);
      fx.hung.has = (workspaceId: string) => {
        events.push(`stop:${workspaceId}`);
        return asks(workspaceId);
      };
      const stop = await withStopBoundsPassed(
        () => guarded(fx.taskService.stopDescendantAgentTask(CREATOR, "sub")),
        () => events.push("bound")
      );
      expect({
        ended: stop.settled,
        beforeFirstBound: events.slice(0, events.indexOf("bound")).sort(),
      }).toEqual({ ended: true, beforeFirstBound: ["stop:grandchild", "stop:sub"] });
    },
    ROW_TIMEOUT_MS
  );

  // The Stop holds the sub-agent's task-tree lifecycle lock (stopDescendantAgentTask), so a turn
  // that held the Stop held every later Stop of that tree too. Calibration: on main the second
  // Stop waits behind the first.
  test(
    "a task_stop that waits on a turn whose stream never stops lets the next Stop of the tree run once the bound passes",
    async () => {
      const fx = await fixture("task-stop-lock");
      await startSubAgent(fx, CREATOR, "sub");
      await startFollowUpTurn(fx, "sub");
      fx.hung.add("sub");
      const second = await withStopBoundsPassed(async () => {
        const first = fx.taskService.stopDescendantAgentTask(CREATOR, "sub");
        fx.stops.push(first);
        return await guarded(fx.taskService.stopDescendantAgentTask(CREATOR, "sub"));
      });
      expect(second.settled ? (second.value.success ? "ended" : "failed") : "hung").toBe("ended");
    },
    ROW_TIMEOUT_MS
  );

  // Startup recovery re-enqueues the wake of every interrupted turn its owner was not told of; the
  // turns a hard Stop ended owe none (suppressTerminalAttention), so a restart wakes nobody.
  test("a restart after a hard Stop starts no creator turn for the turns it stopped", async () => {
    const fx = await fixture("restart");
    const outcome = await runStop(
      fx,
      async (stopped) => [await startTurn(stopped, { mode: "new" })],
      "hard",
      "after"
    );
    expect<unknown>(outcome).toEqual(hardStopOutcome([{ foreground: false }], "after"));
    const wakesBefore = wakesOf(fx).length;
    await workspaceTurnManagerFor(
      fx.taskService
    ).recoverTerminalWorkspaceTurnAttentionNotifications();
    fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
    await flushTerminalAttentionDrains(fx.taskService);
    expect(wakesOf(fx).slice(wakesBefore)).toEqual([]);
  });

  // A workflow run's result is delegated work too: one that ends while a hard Stop holds the idle
  // creator joins its history quietly, where the creator's next user turn reads it, and starts no
  // turn. Without a Stop, it wakes the creator.
  test.each([
    { stop: "hard" as const, wakes: [], heard: true, rows: [{ shown: true }] },
    { stop: "none" as const, wakes: [`message:${CREATOR}`], heard: OPEN, rows: OPEN_ROWS },
  ])("a workflow run that ends after a $stop Stop of the idle creator", async (row) => {
    const fx = await fixture(`workflow-${row.stop}`);
    const report = "Workflow finished";
    const runId = await saveFinishedWorkflowRun(fx, report);
    const wakesBefore = wakesOf(fx).length;
    await stopCreator(fx, row.stop, undefined);
    fx.taskService.noteWorkflowRunTerminalAttention({
      ownerWorkspaceId: CREATOR,
      runId,
      status: "completed",
    });
    await flushTerminalAttentionDrains(fx.taskService);
    const [heard] = await sendNext(fx, [report]);
    // Delivered once: a drain after the next send owes the run nothing.
    fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
    await flushTerminalAttentionDrains(fx.taskService);
    expect<unknown>({
      wakes: wakesOf(fx).slice(wakesBefore),
      heard,
      rows: await rowsCarrying(fx, report),
    }).toEqual({ wakes: row.wakes, heard: row.heard, rows: row.rows });
  });

  // A quiet row is fenced as a sent wake is: while a reset or clear of the creator's context is
  // in flight, the row could land in the context it replaces, so the result waits; the drain
  // after the clear writes it.
  test("a workflow run's result waits out a context clear in flight while the creator is stopped", async () => {
    const fx = await fixture("workflow-clear");
    const report = "Workflow finished";
    const runId = await saveFinishedWorkflowRun(fx, report);
    await stopCreator(fx, "hard", undefined);
    let mutating = true;
    spyOn(fx.host.workspaceService, "isContextMutating").mockImplementation(() => mutating);
    const wakesBefore = wakesOf(fx).length;
    fx.taskService.noteWorkflowRunTerminalAttention({
      ownerWorkspaceId: CREATOR,
      runId,
      status: "completed",
    });
    await flushTerminalAttentionDrains(fx.taskService);
    const duringClear = await rowsCarrying(fx, report);
    mutating = false;
    fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
    await flushTerminalAttentionDrains(fx.taskService);
    expect<unknown>({
      duringClear,
      afterClear: await rowsCarrying(fx, report),
      wakes: wakesOf(fx).slice(wakesBefore),
    }).toEqual({ duringClear: [], afterClear: [{ shown: true }], wakes: [] });
  });

  // A hard Stop's quiet outlives a restart: a result still owed to the stopped creator when Xum
  // restarts joins its history quietly, as it would have in the same run, and starts no creator
  // turn (verifier F1 on #8748). It is owed because a context clear in flight held its quiet
  // write, or because the run ended as Xum exited, before its attention was noted.
  test.each([
    {
      owed: "a context clear in flight held its quiet write",
      beforeRestart: (fx: Fixture, runId: string) => {
        spyOn(fx.host.workspaceService, "isContextMutating").mockImplementation(() => true);
        fx.taskService.noteWorkflowRunTerminalAttention({
          ownerWorkspaceId: CREATOR,
          runId,
          status: "completed",
        });
        return flushTerminalAttentionDrains(fx.taskService);
      },
    },
    { owed: "it ended as Xum exited", beforeRestart: () => Promise.resolve() },
  ])(
    "a workflow run's result owed to a stopped creator at a restart, as $owed, starts no creator turn",
    async (row) => {
      const fx = await fixture("workflow-restart");
      await stopCreator(fx, "hard", undefined);
      const report = "Workflow finished";
      const runId = await saveFinishedWorkflowRun(fx, report);
      await row.beforeRestart(fx, runId);
      const beforeRestart = await rowsCarrying(fx, report);

      const restarted = await restartBackend(fx);
      expect<unknown>({
        beforeRestart,
        wakes: restarted.wakes(),
        rows: await rowsCarrying(fx, report),
      }).toEqual({ beforeRestart: [], wakes: [], rows: [{ shown: true }] });
    }
  );

  // A delegated turn that ends during the creator's hard Stop owes the creator its result quietly
  // (DURING_SCENARIOS); held by a context clear in flight until a restart, it stays quiet too.
  test("a delegated turn's result owed to a stopped creator at a restart starts no creator turn", async () => {
    const fx = await fixture("turn-restart");
    const turn = await startTurn(fx, { mode: "new" });
    spyOn(fx.host.workspaceService, "isContextMutating").mockImplementation(() => true);
    await stopCreator(fx, "hard", () => turn.settle());
    await flushTerminalAttentionDrains(fx.taskService);
    const beforeRestart = await rowsCarrying(fx, turn.result);

    const restarted = await restartBackend(fx);
    expect<unknown>({
      beforeRestart,
      wakes: restarted.wakes(),
      rows: await rowsCarrying(fx, turn.result),
    }).toEqual({ beforeRestart: [], wakes: [], rows: [{ shown: true }] });
  });

  // Startup starts the durable watchers before task recovery (ServiceContainer.startupCoreSteps,
  // on the server and the desktop path), so a watcher of the stopped creator can wake it, and its
  // wake turn end, before recovery reads the stop back. A watcher's wake is no delegated result
  // and runs, as in the run that stopped the creator; the stream end drains what is owed to the
  // creator (TaskService.admitStreamEnd), and that drain must read the persisted stop too.
  test("a delegated turn's result owed at a restart stays quiet when a watcher's wake turn of the creator ends first", async () => {
    const fx = await fixture("turn-restart-watcher");
    const turn = await startTurn(fx, { mode: "new" });
    spyOn(fx.host.workspaceService, "isContextMutating").mockImplementation(() => true);
    await stopCreator(fx, "hard", () => turn.settle());
    await flushTerminalAttentionDrains(fx.taskService);

    const restarted = await restartBackend(fx, async (taskService) => {
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId: CREATOR,
        messageId: "watcher-wake-reply",
        metadata: { model: MODEL, finishReason: "stop" },
        parts: [{ type: "text", text: "The watched job is still running." }],
      });
      await flushTerminalAttentionDrains(taskService);
    });
    expect<unknown>({
      wakes: restarted.wakes(),
      rows: await rowsCarrying(fx, turn.result),
    }).toEqual({ wakes: [], rows: [{ shown: true }] });
  });

  // Each stamped row's history read is bounded and delays only its own workspace's drains: a
  // read that never answers (a FIFO for chat.jsonl, a hung mount) holds that creator quiet once
  // the bound passes, and a drain of another workspace runs at once.
  test("a stopped creator whose history never answers stays quiet, and another workspace's drain still delivers", async () => {
    const fx = await fixture("refill-stall");
    await stopCreator(fx, "hard", undefined);
    const creatorRun = await saveFinishedWorkflowRun(fx, "Creator's workflow finished");
    const otherRun = await saveFinishedWorkflowRun(fx, "Other workflow finished", EXISTING);
    const next = await newBackend(fx);
    const read = next.historyService.iterateFullHistory.bind(next.historyService);
    // Only the startup read of the stop never answers: the drain's own reads of the creator's
    // history then run, so the row sees what the creator gets once the bound passed.
    let stalled = false;
    spyOn(next.historyService, "iterateFullHistory").mockImplementation((workspaceId, ...rest) => {
      if (workspaceId !== CREATOR || stalled) return read(workspaceId, ...rest);
      stalled = true;
      return new Promise(() => undefined);
    });
    fakeTimers.useFakeTimers();
    try {
      for (const [ownerWorkspaceId, runId] of [
        [EXISTING, otherRun],
        [CREATOR, creatorRun],
      ]) {
        next.taskService.noteWorkflowRunTerminalAttention({
          ownerWorkspaceId,
          runId,
          status: "completed",
        });
      }
      // The creator's drain waits out its read, so wait for the other one's wake alone, yielding
      // to file I/O, which the fake timers leave running. The fake timers freeze every clock, so
      // the bound counts stats, with room for a runner whose stats outpace the drain.
      for (let tick = 0; tick < 50_000 && next.wakes().length === 0; tick++) {
        await fsPromises.stat(fx.config.rootDir);
      }
      const whileStalled = next.wakes();
      fakeTimers.advanceTimersByTime(STARTUP_RECOVERY_PROBE_TIMEOUT_MS);
      fakeTimers.useRealTimers();
      await flushTerminalAttentionDrains(next.taskService);
      expect<unknown>({
        whileStalled,
        wakes: next.wakes(),
        rows: await rowsCarrying(fx, "Creator's workflow finished"),
      }).toEqual({
        whileStalled: [`message:${EXISTING}`],
        wakes: [`message:${EXISTING}`],
        rows: [{ shown: true }],
      });
    } finally {
      fakeTimers.useRealTimers();
    }
  });

  // A read that started before the creator's user send answers for the history it saw: the send
  // cleared the stop meanwhile, so the read must not stop the creator again. Clients can connect
  // while recovery still runs: a recovery past its startup bound keeps running.
  test("a stopped creator's user send during the startup read of its stop keeps it resumed", async () => {
    const fx = await fixture("refill-race");
    await stopCreator(fx, "hard", undefined);
    const next = await newBackend(fx);
    const read = next.historyService.iterateFullHistory.bind(next.historyService);
    const gate = Promise.withResolvers<void>();
    const scanned = Promise.withResolvers<void>();
    spyOn(next.historyService, "iterateFullHistory").mockImplementation(
      async (workspaceId, ...rest) => {
        // The scan reads the history before the send's row lands, and answers after it.
        const answer = await read(workspaceId, ...rest);
        if (workspaceId === CREATOR) {
          scanned.resolve();
          await gate.promise;
        }
        return answer;
      }
    );
    const recovery = next.taskService.recoverInterruptedTasks();
    await scanned.promise;
    const typed = await next.historyService.appendToHistory(
      CREATOR,
      createMuxMessage("user-next", "user", "Next", { timestamp: Date.now() + 1 })
    );
    expect(typed.success).toBe(true);
    next.taskService.resetAutoResumeCount(CREATOR);
    gate.resolve();
    await recovery;
    const runId = await saveFinishedWorkflowRun(fx, "Workflow finished");
    next.taskService.noteWorkflowRunTerminalAttention({
      ownerWorkspaceId: CREATOR,
      runId,
      status: "completed",
    });
    await flushTerminalAttentionDrains(next.taskService);
    expect(next.wakes()).toEqual([`message:${CREATOR}`]);
  });

  // A Stop that did not take, or whose row write failed, leaves no stop on the creator's row: the
  // stop lasts as long as the memory of the run it happened in, and a restart wakes the creator
  // for a result owed to it, as before the stop was persisted.
  test.each([
    {
      // The write landed, then failed (a sync after the rename, say): the key is on disk.
      failure: "row write fails after it landed",
      arrange: (fx: Fixture) => {
        const edit = fx.config.editConfig.bind(fx.config);
        let failed = false;
        spyOn(fx.config, "editConfig").mockImplementation(async (fn, options) => {
          await edit(fn, options);
          if (!failed && findWorkspaceInConfig(fx.config, CREATOR)?.hardStoppedAt != null) {
            failed = true;
            throw new Error("disk full");
          }
        });
      },
    },
    {
      failure: "stream does not stop",
      arrange: (fx: Fixture) => {
        spyOn(fx.creatorHost.session(CREATOR), "interruptStream").mockImplementation(() =>
          Promise.resolve(Err("the stream did not stop"))
        );
      },
    },
  ])("a hard Stop whose $failure leaves the creator woken after a restart", async (row) => {
    const fx = await fixture("failed-stop");
    row.arrange(fx);
    await fx.creatorHost.service.interruptStream(CREATOR, { retireBashMonitorAttention: true });
    await saveFinishedWorkflowRun(fx, "Workflow finished");
    const restarted = await restartBackend(fx);
    expect<unknown>({
      stamp: findWorkspaceInConfig(fx.config, CREATOR)?.hardStoppedAt,
      wakes: restarted.wakes(),
    }).toEqual({ stamp: undefined, wakes: [`message:${CREATOR}`] });
  });

  // The quiet lasts until the creator's next user send, across restarts: a result after that send
  // wakes the creator, after a later restart too. The send writes its row, then
  // WorkspaceService.sendMessage calls resetAutoResumeCount.
  test("a stopped creator's next user send after a restart ends the quiet for good", async () => {
    const fx = await fixture("workflow-restart-resumed");
    await stopCreator(fx, "hard", undefined);
    const first = await restartBackend(fx);
    const typed = await fx.historyService.appendToHistory(
      CREATOR,
      createMuxMessage("user-next", "user", "Next", { timestamp: Date.now() + 1 })
    );
    expect(typed.success).toBe(true);
    first.taskService.resetAutoResumeCount(CREATOR);
    const second = await restartBackend(fx);
    const runId = await saveFinishedWorkflowRun(fx, "Workflow finished");
    second.taskService.noteWorkflowRunTerminalAttention({
      ownerWorkspaceId: CREATOR,
      runId,
      status: "completed",
    });
    await flushTerminalAttentionDrains(second.taskService);
    expect(second.wakes()).toEqual([`message:${CREATOR}`]);
  });

  // The drain reads "quiet" before its awaits. A user send that lands meanwhile resumes the
  // creator (resetAutoResumeCount, then its turn's stream), and that turn has already read its
  // history: the result waits for the drain after the turn, which wakes the creator with it.
  test("a workflow run's result that the creator's resumed turn cannot read stays owed", async () => {
    const fx = await fixture("workflow-resumed");
    const report = "Workflow finished";
    const runId = await saveFinishedWorkflowRun(fx, report);
    await stopCreator(fx, "hard", undefined);
    spyOn(fx.host.workspaceService, "getWorkflowInvocationCurrentness").mockImplementation(() => {
      // The user's next send, while the drain revalidates the run.
      fx.taskService.resetAutoResumeCount(CREATOR);
      fx.live.add(CREATOR);
      return Promise.resolve("current");
    });
    const wakesBefore = wakesOf(fx).length;
    fx.taskService.noteWorkflowRunTerminalAttention({
      ownerWorkspaceId: CREATOR,
      runId,
      status: "completed",
    });
    await flushTerminalAttentionDrains(fx.taskService);
    const duringTurn = {
      rows: await rowsCarrying(fx, report),
      wakes: wakesOf(fx).slice(wakesBefore),
    };
    // The resumed turn ends; the drain after it wakes the creator.
    fx.live.delete(CREATOR);
    fx.taskService.scheduleTerminalAttentionDrain(CREATOR);
    await flushTerminalAttentionDrains(fx.taskService);
    expect<unknown>({ duringTurn, wakes: wakesOf(fx).slice(wakesBefore) }).toEqual({
      duringTurn: { rows: [], wakes: [] },
      wakes: [`message:${CREATOR}`],
    });
  });

  // A workflow run's Stop (a step's hard timeout, interruptRun) ends what the run's tasks
  // delegated, as a hard Stop ends what its creator delegated: a step's task(kind: "workspace")
  // turns and the sub-agents under the workspaces they run in. It reaches only from the run's own
  // tasks, so the run's parent keeps its own turns. Decision by the root maintainer, 2026-12-16.
  const WORKFLOW_STOPS = {
    "hard timeout": (fx: Fixture) =>
      fx.taskService.failAgentTaskForHardTimeout("step", {
        workflowRunId: "run1",
        stepId: "slow",
        inputHash: "hash",
        reason: "timed out",
      }),
    // WorkflowTaskServiceAdapter.interruptRun
    interruptRun: (fx: Fixture) =>
      fx.taskService.terminateAllDescendantAgentTasks(CREATOR, { workflowRunId: "run1" }),
  };
  test.each(Object.keys(WORKFLOW_STOPS) as Array<keyof typeof WORKFLOW_STOPS>)(
    "a workflow step's %s ends its delegated work, and leaves the parent's own turn running",
    async (via) => {
      const fx = await fixture("workflow-stop");
      const own = await startTurn(fx, { mode: "new" });
      const step = await startStep(fx);
      await WORKFLOW_STOPS[via](fx);
      await fx.abortsReported();
      const [turn, under, ownAfter] = await readChildren([step.turn, step.under, own], fx);
      const stopped: Omit<ChildOutcome, "heardWithNextSend"> = {
        live: false,
        phase: "stopped",
        waiter: "none",
      };
      expect({ turn, under, own: ownAfter }).toEqual({
        turn: stopped,
        under: stopped,
        own: { live: true, phase: "running", waiter: "none" },
      });
    },
    ROW_TIMEOUT_MS
  );

  // The hard timeout runs under the step's event lock: a delegated turn whose stream never stops
  // costs it at most the stop bound, and the lock is free once the call returns.
  test(
    "a workflow step's hard timeout ends within the stop bound when its delegated turn's stream never stops",
    async () => {
      const fx = await fixture("workflow-stop-hung");
      const step = await startStep(fx);
      fx.hung.add(step.turn.workspaceId);
      const timedOut = await withStopBoundsPassed(() =>
        guarded(WORKFLOW_STOPS["hard timeout"](fx))
      );
      expect({ ended: timedOut.settled, turn: await step.turn.phase() }).toEqual({
        ended: true,
        turn: "stopped",
      });
    },
    ROW_TIMEOUT_MS
  );

  // task_stop of a sub-agent reaches as far as a hard Stop of it would: the turns it delegated,
  // and the sub-agents under the workspaces they run in.
  test(
    "task_stop of a sub-agent ends the turn it delegated and the sub-agent under that turn's workspace",
    async () => {
      const fx = await fixture("task-stop-delegated");
      await startSubAgent(fx, CREATOR, "sub");
      const turn = await startTurn(fx, { mode: "new" }, false, "sub");
      const under = await startSubAgent(fx, turn.workspaceId, "under");
      const stopped = await fx.taskService.stopDescendantAgentTask(CREATOR, "sub");
      expect(stopped.success).toBe(true);
      await fx.abortsReported();
      const [turnAfter, underAfter] = await readChildren([turn, under], fx);
      expect({ turn: turnAfter, under: underAfter }).toEqual({
        turn: { live: false, phase: "stopped", waiter: "none" },
        under: { live: false, phase: "stopped", waiter: "none" },
      });
    },
    ROW_TIMEOUT_MS
  );

  test.each(PARITY_ROWS)(
    "a soft Stop leaves $name running on the $path path",
    async (row) => {
      await expectSoftStopChangesNothing(row.launch, "after");
    },
    ROW_TIMEOUT_MS
  );

  // The rule over every Stop kind, child kind and moment the child ends on its own. Calibration: a
  // hard Stop that stops sub-agents but leaves delegated turns running fails the "after" row of
  // every turn kind; one that also holds a background turn's result for a wake after the creator's
  // next send fails their "during" rows. Every other row passes on it.
  const CHILD_KINDS: Record<string, { foreground: boolean; launch: Launch }> = {
    "sub-agent": {
      foreground: false,
      launch: async (fx) => [await startSubAgent(fx, CREATOR, "sub")],
    },
    "background turn": {
      foreground: false,
      launch: async (fx) => [await startTurn(fx, { mode: "new" })],
    },
    "foreground turn": {
      foreground: true,
      launch: async (fx) => [await startTurn(fx, { mode: "new" }, true)],
    },
    'mode "existing" turn': {
      foreground: false,
      launch: async (fx) => [await startTurn(fx, { mode: "existing", workspaceId: EXISTING })],
    },
  };
  const STOP_KINDS: StopKind[] = ["hard", "soft"];
  const SETTLES: Settles[] = ["before", "during", "after"];
  const RULE_ROWS = STOP_KINDS.flatMap((stop) =>
    Object.entries(CHILD_KINDS).flatMap(([kind, child]) =>
      SETTLES.map((settles) => ({ stop, kind, settles, ...child }))
    )
  );

  test.each(RULE_ROWS)(
    "rule: a $stop Stop of the creator of a $kind that ends $settles it",
    async (row) => {
      if (row.stop === "soft") {
        await expectSoftStopChangesNothing(row.launch, row.settles);
        return;
      }
      const outcome = await runStop(await fixture("hard"), row.launch, "hard", row.settles);
      expect<unknown>(outcome).toEqual(hardStopOutcome([row], row.settles));
    },
    ROW_TIMEOUT_MS
  );
});
