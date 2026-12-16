// A delegated workspace turn (task kind "workspace") that a restart left running in a disposable
// target goes on in place, on its handle, as a running sub-agent does: TaskService's startup
// recovery re-drives a sub-agent with "Xum restarted while this task was running…"
// (taskService.recoverInterruptedTasks.test.ts is this file's anchor). The owner keeps waiting on
// the same handle, and the target stays. A turn with nothing left to run settles as before. A kept
// target's turn keeps today's path (serviceContainer.delegatedTurnRestart.test.ts pins it): the
// sweep settles it, and the target's own startup auto-retry continues it.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Err, Ok } from "@/common/types/result";
import assert from "@/common/utils/assert";
import type { Config } from "@/node/config";
import {
  createConfigBackedRemoveMock,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  removeWorkspaceFromTestConfig,
} from "@/node/services/taskService.shared.testHarness";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { MAX_TASK_RECOVERY_ATTEMPTS } from "@/node/services/taskStructuredOutput";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";

/** The workspace makeWorkspaceTurnCreateMock creates: a root workspace (no parentWorkspaceId). */
const TARGET = "childworkspace";
const TURN_MODEL = "anthropic:claude-sonnet-4-6";
const REPLY = "The API reference matches the server.";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

interface BackendOptions {
  /** Sends into the target fail, as a send to a session that cannot start does. */
  sendFails?: boolean;
  /** The workspaces whose stream runs (a watcher's wake turn, say); the set may change. */
  streaming?: ReadonlySet<string>;
}

/** One Xum backend on the test's root: TaskService with the turn manager, as in production. */
function startBackend(config: Config, projectPath: string, options: BackendOptions = {}) {
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    if (options.sendFails === true && args[0] === TARGET) {
      return Err({ type: "unknown" as const, raw: "the target's session cannot start" });
    }
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService, remove } = createWorkspaceServiceMocks({
    create: makeWorkspaceTurnCreateMock(config, projectPath),
    remove: createConfigBackedRemoveMock(config),
    sendMessage,
  });
  const { aiService } = createAIServiceMocks(config, {
    isStreaming: mock((workspaceId: string) => options.streaming?.has(workspaceId) === true),
  });
  const { historyService, taskService } = createTaskServiceHarness(config, {
    aiService,
    workspaceService,
  });
  return { sendMessage, remove, historyService, taskService };
}
type Backend = ReturnType<typeof startBackend>;

/** The muxMetadata of a send, when it carries a delegated turn's correlation. */
function correlationOf(options: { muxMetadata?: unknown } | undefined) {
  const muxMetadata = options?.muxMetadata as MuxMessageMetadata | undefined;
  return muxMetadata?.type === "workspace-turn-task" ? muxMetadata : undefined;
}

/**
 * The owner's backend with the owner's delegated turn running in a new root workspace: the
 * turn's prompt is in the target's history, as its accepted send wrote it, and its stream was
 * under way when Xum went down.
 */
async function setUp(options: { disposable: boolean; anchor?: boolean }) {
  const config = await createTestConfig(rootDir);
  stubStableIds(config, ["handle", "turn"]);
  const { parentId: ownerId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
  const backend = startBackend(config, projectPath);
  const created = await workspaceTurnManagerFor(backend.taskService).createWorkspaceTurn({
    ownerWorkspaceId: ownerId,
    prompt: "Check the API reference.",
    title: "API check",
    workspace: { mode: "new", ...(options.disposable ? { disposable: true } : {}) },
    // A background task(kind: "workspace") call: the owner hears of the turn's end.
    attentionPolicy: "notify_on_terminal",
  });
  assert(created.success, "the owner must delegate the turn");
  assert(created.data.workspaceId === TARGET, "the turn must run in the root target");
  const handleId = created.data.taskId;
  const [sentTo, prompt, sendOptions] = backend.sendMessage.mock.calls[0] ?? [];
  const turn = correlationOf(sendOptions);
  assert(sentTo === TARGET && turn != null, "the turn's prompt went to its target");
  if (options.anchor !== false) {
    const appended = await backend.historyService.appendToHistory(
      TARGET,
      createMuxMessage("turn-prompt", "user", prompt, { muxMetadata: turn })
    );
    assert(appended.success, "the turn's prompt must reach history");
  }
  expect((await workspaceTurnSnapshot(backend.taskService, ownerId, handleId))?.status).toBe(
    "running"
  );

  return {
    config,
    ownerId,
    handleId,
    turn,
    /** The turn has used every recovery prompt it may (MAX_TASK_RECOVERY_ATTEMPTS). */
    spendRecoveryBudget: async () => {
      const store = new TaskHandleStore(config);
      const record = await store.getWorkspaceTurn(ownerId, handleId);
      assert(record != null, "the turn's handle must exist");
      await store.upsertWorkspaceTurn({ ...record, recoveryAttempts: MAX_TASK_RECOVERY_ATTEMPTS });
    },
    /** The owner Stops the turn (task_terminate, or the turn's own Stop) in this backend. */
    stop: () =>
      workspaceTurnManagerFor(backend.taskService).interruptWorkspaceTurn(ownerId, handleId),
    /**
     * Xum restarts: this backend dies (its handle locks go stale), and a new backend on the
     * same root runs startup recovery, then the queue drain it schedules.
     */
    restart: async (
      options: BackendOptions & {
        /** Runs on the new backend before its startup recovery (a drain, say). */
        beforeRecovery?: (next: Backend) => Promise<void>;
      } = {}
    ): Promise<Backend> => {
      const ownerLocks = (
        workspaceTurnManagerFor(backend.taskService) as unknown as {
          turnOwnerLocks: Map<string, () => Promise<void>>;
        }
      ).turnOwnerLocks;
      for (const release of ownerLocks.values()) await release();
      ownerLocks.clear();
      const next = startBackend(await createTestConfig(rootDir), projectPath, options);
      await options.beforeRecovery?.(next);
      await next.taskService.recoverInterruptedTasks();
      // Joins the drain startup scheduled, which sweeps stale workspace turns.
      await next.taskService.maybeStartQueuedTasks();
      await flushTerminalAttentionDrains(next.taskService);
      return next;
    },
    /** What the restarted backend did: its sends into the turn and to the owner, its removals. */
    observe: async (next: Backend) => ({
      status: (await workspaceTurnSnapshot(next.taskService, ownerId, handleId))?.status,
      sendsIntoTurn: next.sendMessage.mock.calls.filter(
        ([workspaceId, , sendOptions]) =>
          workspaceId === TARGET && correlationOf(sendOptions)?.taskHandleId === handleId
      ).length,
      ownerWakes: next.sendMessage.mock.calls.filter(([workspaceId]) => workspaceId === ownerId)
        .length,
      removed: next.remove.mock.calls.map((call: unknown[]) => call[0]),
    }),
  };
}

type Ctx = Awaited<ReturnType<typeof setUp>>;

/** The re-driven turn's stream ends with its reply; its message lands in history first. */
async function endTurn(next: Backend, turn: MuxMessageMetadata) {
  const metadata = { model: TURN_MODEL, agentId: "exec", finishReason: "stop" as const };
  const appended = await next.historyService.appendToHistory(
    TARGET,
    createMuxMessage("turn-reply", "assistant", REPLY, { ...metadata, muxMetadata: turn })
  );
  assert(appended.success, "the reply must reach history");
  await streamEnd(next.taskService, {
    type: "stream-end",
    workspaceId: TARGET,
    messageId: "turn-reply",
    metadata: { ...metadata, muxMetadata: turn },
    parts: [{ type: "text", text: REPLY }],
  });
  await flushTerminalAttentionDrains(next.taskService);
}

async function replyOf(taskService: TaskService, ownerId: string, handleId: string) {
  const record = await workspaceTurnSnapshot(taskService, ownerId, handleId);
  return { status: record?.status, reportMarkdown: record?.reportMarkdown };
}

describe("TaskService: a delegated workspace turn running at a restart in a disposable target", () => {
  test("goes on on its handle, and its reply settles that handle", async () => {
    const ctx = await setUp({ disposable: true });
    const next = await ctx.restart();
    expect(await ctx.observe(next)).toEqual({
      status: "running",
      sendsIntoTurn: 1,
      ownerWakes: 0,
      removed: [],
    });

    await endTurn(next, ctx.turn);
    expect(await replyOf(next.taskService, ctx.ownerId, ctx.handleId)).toEqual({
      status: "completed",
      reportMarkdown: REPLY,
    });
  });

  // Startup starts durable watchers before task recovery, and a watcher's wake turn in the target
  // inherits the open turn's correlation: that live stream already continues the turn.
  test("whose target streams before recovery goes on with that stream, and gets no second prompt", async () => {
    const ctx = await setUp({ disposable: true });
    const streaming = new Set([TARGET]);
    const next = await ctx.restart({ streaming });
    expect(await ctx.observe(next)).toEqual({
      status: "running",
      sendsIntoTurn: 0,
      ownerWakes: 0,
      removed: [],
    });

    streaming.clear();
    await endTurn(next, ctx.turn);
    expect(await replyOf(next.taskService, ctx.ownerId, ctx.handleId)).toEqual({
      status: "completed",
      reportMarkdown: REPLY,
    });
  });

  // Two backends on one root: the first runs the turn's live work, and its restart keeps the
  // turn's live-owner lock, so the second backend's restart leaves the turn to it.
  test("whose target streams in one backend gets no prompt from a second backend's restart", async () => {
    const ctx = await setUp({ disposable: true });
    const first = await ctx.restart({ streaming: new Set([TARGET]) });
    const second = await ctx.restart();
    const untouched: Awaited<ReturnType<Ctx["observe"]>> = {
      status: "running",
      sendsIntoTurn: 0,
      ownerWakes: 0,
      removed: [],
    };
    expect({ first: await ctx.observe(first), second: await ctx.observe(second) }).toEqual({
      first: untouched,
      second: untouched,
    });
  });

  // A drain can count or list the owner's turns before task recovery runs (a watcher's wake turn
  // ends with one): that read must leave the turn to the restart's re-drive.
  test("is neither settled nor removed by a drain that runs before recovery", async () => {
    const ctx = await setUp({ disposable: true });
    let beforeRecovery: unknown;
    const next = await ctx.restart({
      beforeRecovery: async (backend) => {
        const manager = workspaceTurnManagerFor(backend.taskService);
        // The drain counts the turn live and starts the restart pass without waiting for it.
        const counted = await manager.countActiveWorkspaceTurns();
        await manager.redriveRestartedDisposableTurns();
        beforeRecovery = { counted, ...(await ctx.observe(backend)) };
      },
    });
    expect({ beforeRecovery, after: await ctx.observe(next) }).toEqual({
      beforeRecovery: {
        counted: 1,
        status: "running",
        sendsIntoTurn: 1,
        ownerWakes: 0,
        removed: [],
      },
      after: { status: "running", sendsIntoTurn: 1, ownerWakes: 0, removed: [] },
    });
  });

  // Nothing can continue the turn: it settles interrupted, as before, and is not re-driven.
  test.each([
    {
      reason: "target is gone",
      arrange: (ctx: Ctx) => removeWorkspaceFromTestConfig(ctx.config, TARGET),
    },
    {
      reason: "target is archived",
      arrange: (ctx: Ctx) =>
        ctx.config.editConfig((cfg) => {
          const target = [...cfg.projects.values()]
            .flatMap((project) => project.workspaces)
            .find((workspace) => workspace.id === TARGET);
          assert(target != null, "the target row must exist");
          target.archivedAt = new Date().toISOString();
          return cfg;
        }),
    },
    {
      reason: "owner is gone",
      arrange: (ctx: Ctx) => removeWorkspaceFromTestConfig(ctx.config, ctx.ownerId),
    },
  ])("whose $reason is not re-driven", async ({ arrange }) => {
    const ctx = await setUp({ disposable: true });
    await arrange(ctx);
    const next = await ctx.restart();
    const observed = await ctx.observe(next);
    expect({ status: observed.status, sendsIntoTurn: observed.sendsIntoTurn }).toEqual({
      status: "interrupted",
      sendsIntoTurn: 0,
    });
  });

  test("without an anchor row of the turn settles interrupted, and its owner hears of it", async () => {
    const ctx = await setUp({ disposable: true, anchor: false });
    const next = await ctx.restart();
    const observed = await ctx.observe(next);
    expect({
      status: observed.status,
      sendsIntoTurn: observed.sendsIntoTurn,
      ownerWakes: observed.ownerWakes,
    }).toEqual({ status: "interrupted", sendsIntoTurn: 0, ownerWakes: 1 });
  });

  // A hard Stop of the owner holds across the restart (Workspace.hardStoppedAt): the turn is not
  // re-driven, and its interrupted result joins the owner's history quietly.
  test("whose owner a persisted hard Stop holds settles interrupted, and wakes no owner", async () => {
    const ctx = await setUp({ disposable: true });
    await ctx.config.editConfig((cfg) => {
      const owner = [...cfg.projects.values()]
        .flatMap((project) => project.workspaces)
        .find((workspace) => workspace.id === ctx.ownerId);
      assert(owner != null, "the owner row must exist");
      owner.hardStoppedAt = new Date().toISOString();
      return cfg;
    });
    const next = await ctx.restart();
    expect(await ctx.observe(next)).toMatchObject({
      status: "interrupted",
      sendsIntoTurn: 0,
      ownerWakes: 0,
    });
  });

  test("whose restart prompt cannot be sent settles interrupted", async () => {
    const ctx = await setUp({ disposable: true });
    const next = await ctx.restart({ sendFails: true });
    const observed = await ctx.observe(next);
    expect({ status: observed.status, sendsIntoTurn: observed.sendsIntoTurn }).toEqual({
      status: "interrupted",
      sendsIntoTurn: 1,
    });
  });

  // The re-drive charges the recovery budget a turn's prompts to finish share, before its send:
  // a turn that crashed Xum every time it ran ends instead of restarting forever.
  test("whose recovery budget is spent settles error", async () => {
    const ctx = await setUp({ disposable: true });
    await ctx.spendRecoveryBudget();
    const next = await ctx.restart();
    const observed = await ctx.observe(next);
    expect({ status: observed.status, sendsIntoTurn: observed.sendsIntoTurn }).toEqual({
      status: "error",
      sendsIntoTurn: 0,
    });
  });

  // A Stop is final, as for a sub-agent: the restart neither re-drives the turn nor revives it.
  test("that a Stop ended before the restart stays interrupted, and gets no send", async () => {
    const ctx = await setUp({ disposable: true });
    expect((await ctx.stop()).success).toBe(true);
    const next = await ctx.restart();
    const observed = await ctx.observe(next);
    expect({ status: observed.status, sendsIntoTurn: observed.sendsIntoTurn }).toEqual({
      status: "interrupted",
      sendsIntoTurn: 0,
    });
  });
});
