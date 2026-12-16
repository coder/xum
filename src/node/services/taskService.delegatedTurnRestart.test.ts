// A delegated workspace turn (task kind "workspace") that was running when Xum restarted goes on
// in place, on its handle, as a running sub-agent does: TaskService.recoverInterruptedTasks
// re-drives a sub-agent with "Xum restarted while this task was running…"
// (taskService.recoverInterruptedTasks.test.ts is this file's anchor). The owner keeps waiting
// on the same handle, and its target, disposable or not, stays. A turn with nothing left to run
// settles as before: one whose target is gone, or one a Stop ended before the restart.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";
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
import {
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

/** One Xum backend on the test's root: TaskService with the turn manager, as in production. */
function startBackend(config: Config, projectPath: string) {
  const sendMessage = mock(async (...args: Parameters<WorkspaceHost["sendMessage"]>) => {
    await args[3]?.onAccepted?.();
    return Ok(undefined);
  });
  const { workspaceService, remove } = createWorkspaceServiceMocks({
    create: makeWorkspaceTurnCreateMock(config, projectPath),
    remove: createConfigBackedRemoveMock(config),
    sendMessage,
  });
  const { historyService, taskService } = createTaskServiceHarness(config, { workspaceService });
  return { sendMessage, remove, historyService, taskService };
}
type Backend = ReturnType<typeof startBackend>;

/** The muxMetadata of a send, when it carries a delegated turn's correlation. */
function correlationOf(options: Parameters<WorkspaceHost["sendMessage"]>[2]) {
  const muxMetadata: MuxMessageMetadata | undefined = options?.muxMetadata;
  return muxMetadata?.type === "workspace-turn-task" ? muxMetadata : undefined;
}

/**
 * The owner's backend with the owner's delegated turn running in a new root workspace: the
 * turn's prompt is in the target's history, as its accepted send wrote it, and its stream was
 * under way when Xum went down.
 */
async function setUp(options: { disposable: boolean }) {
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
  const appended = await backend.historyService.appendToHistory(
    TARGET,
    createMuxMessage("turn-prompt", "user", prompt, { muxMetadata: turn })
  );
  assert(appended.success, "the turn's prompt must reach history");
  expect((await workspaceTurnSnapshot(backend.taskService, ownerId, handleId))?.status).toBe(
    "running"
  );

  return {
    config,
    ownerId,
    handleId,
    turn,
    /** The owner Stops the turn (task_terminate, or the turn's own Stop) in this backend. */
    stop: () =>
      workspaceTurnManagerFor(backend.taskService).interruptWorkspaceTurn(ownerId, handleId),
    /**
     * Xum restarts: this backend dies (its handle locks go stale), and a new backend on the
     * same root runs startup recovery, then the queue drain it schedules.
     */
    restart: async (): Promise<Backend> => {
      const ownerLocks = (
        workspaceTurnManagerFor(backend.taskService) as unknown as {
          turnOwnerLocks: Map<string, () => Promise<void>>;
        }
      ).turnOwnerLocks;
      for (const release of ownerLocks.values()) await release();
      ownerLocks.clear();
      const next = startBackend(await createTestConfig(rootDir), projectPath);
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

describe("TaskService: a delegated workspace turn running at a restart", () => {
  test.each([
    { target: "a disposable target", disposable: true },
    { target: "a kept target", disposable: false },
  ])(
    "goes on in $target on its handle, and its reply settles that handle",
    async ({ disposable }) => {
      const ctx = await setUp({ disposable });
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
    }
  );

  // Nothing is left to run: the restart settles the turn interrupted and tells its owner.
  test("whose target is gone settles interrupted, and its owner hears of it", async () => {
    const ctx = await setUp({ disposable: false });
    await removeWorkspaceFromTestConfig(ctx.config, TARGET);
    const next = await ctx.restart();
    expect(await ctx.observe(next)).toEqual({
      status: "interrupted",
      sendsIntoTurn: 0,
      ownerWakes: 1,
      removed: [],
    });
  });
});

describe("TaskService: a delegated workspace turn a Stop ended before a restart", () => {
  // A Stop is final, as for a sub-agent: the restart neither re-drives the turn nor revives it.
  test("stays interrupted, and the restart sends nothing into its target", async () => {
    const ctx = await setUp({ disposable: false });
    expect((await ctx.stop()).success).toBe(true);
    const next = await ctx.restart();
    const observed = await ctx.observe(next);
    expect({ status: observed.status, sendsIntoTurn: observed.sendsIntoTurn }).toEqual({
      status: "interrupted",
      sendsIntoTurn: 0,
    });
  });
});
