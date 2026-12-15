import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as path from "node:path";
import type { Config } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import {
  createWorkspaceServiceMocks,
  createTestConfig,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

/**
 * R8 for task(kind: "workspace"): a turn over maxParallelAgentTasks waits for a slot instead of
 * failing, holds none while it waits, and starts when one frees.
 */

/** create() that registers one new workspace per call: target-1, target-2, ... */
function createDistinctWorkspaces(config: Config, projectPath: string) {
  let created = 0;
  return mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
    created += 1;
    const id = `target-${created}`;
    const metadata: WorkspaceMetadata = {
      id,
      name: id,
      title: args[3],
      projectName: "repo",
      projectPath,
      runtimeConfig: { type: "local" },
      createdAt: "2026-12-15T00:00:00.000Z",
    };
    await config.editConfig((cfg) => {
      cfg.projects.get(projectPath)?.workspaces.push({
        path: path.join(projectPath, id),
        id,
        name: id,
        title: args[3],
        createdAt: metadata.createdAt,
        runtimeConfig: { type: "local" },
        tags: args[7],
      });
      return cfg;
    });
    return Ok({ metadata });
  });
}

describe("workspace turns over maxParallelAgentTasks", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUp(maxParallelAgentTasks: number, stableIds: string[]) {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, stableIds);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    await config.editConfig((cfg) => {
      cfg.taskSettings = { maxParallelAgentTasks, maxTaskNestingDepth: 3 };
      return cfg;
    });
    // Every accepted send reaches acceptance, as WorkspaceService does once the stream starts.
    const sends = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const sendOf = (prompt: string) => {
      const send = sends.get(prompt) ?? Promise.withResolvers<void>();
      sends.set(prompt, send);
      return send;
    };
    const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
      const internal = args[3] as { onAccepted?: () => Promise<void> | void } | undefined;
      await internal?.onAccepted?.();
      sendOf(args[1] as string).resolve();
      return Ok(undefined);
    });
    const { workspaceService } = createWorkspaceServiceMocks({
      create: createDistinctWorkspaces(config, projectPath),
      sendMessage,
    });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    const manager = workspaceTurnManagerFor(taskService);
    const startTurn = (
      prompt: string,
      workspace: { mode: "new" } | { mode: "existing"; workspaceId: string } = { mode: "new" },
      ownerWorkspaceId = parentId
    ) =>
      manager.createWorkspaceTurn({
        ownerWorkspaceId,
        prompt,
        title: prompt,
        overParallelLimit: "queue",
        workspace,
      });
    const sentPrompts = () => sendMessage.mock.calls.map((call) => call[1] as string);
    const sent = (prompt: string) => sendOf(prompt).promise;
    return { config, parentId, taskService, manager, startTurn, sentPrompts, sent };
  }

  /** Ends the turn's stream, then waits for the queue drain its settlement schedules. */
  async function endTurn(
    taskService: TaskService,
    ownerWorkspaceId: string,
    turn: { workspaceId: string },
    ids: { handleId: string; turnId: string }
  ): Promise<void> {
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: turn.workspaceId,
      messageId: `${ids.handleId}-reply`,
      metadata: {
        model: "anthropic:claude-opus-5-5",
        agentId: "exec",
        finishReason: "stop",
        muxMetadata: workspaceTurnMuxMetadata(ownerWorkspaceId, ids.handleId, ids.turnId),
      },
      parts: [{ type: "text", text: "Done." }],
    });
    await taskService.maybeStartQueuedTasks();
  }

  test("a turn over the limit waits, holds no slot, and starts when a slot frees", async () => {
    const { parentId, taskService, manager, startTurn, sentPrompts } = await setUp(1, [
      "first",
      "firstturn",
      "second",
      "secondturn",
    ]);

    const first = await startTurn("First");
    expect(first).toMatchObject({ success: true, data: { status: "running" } });
    const second = await startTurn("Second");
    expect(second).toMatchObject({
      success: true,
      data: { taskId: "wst_second", status: "queued" },
    });
    if (!first.success || !second.success) return;
    await taskService.maybeStartQueuedTasks();
    expect(sentPrompts()).toEqual(["First"]);
    // The owner's turn-end scan sees it as open work, not as a stale handle to settle.
    expect(await manager.listActiveWorkspaceTurnTaskIdsForOwner(parentId)).toContain("wst_second");
    expect(await workspaceTurnSnapshot(taskService, parentId, "wst_second")).toMatchObject({
      status: "queued",
    });

    await endTurn(taskService, parentId, first.data, {
      handleId: "wst_first",
      turnId: "firstturn",
    });

    expect(sentPrompts()).toEqual(["First", "Second"]);
    expect(await workspaceTurnSnapshot(taskService, parentId, "wst_second")).toMatchObject({
      status: "running",
      workspaceId: second.data.workspaceId,
    });
  });

  test("waiting turns start in creation order, one per freed slot", async () => {
    const { parentId, taskService, startTurn, sentPrompts } = await setUp(1, [
      "first",
      "firstturn",
      "second",
      "secondturn",
      "third",
      "thirdturn",
    ]);
    const first = await startTurn("First");
    const second = await startTurn("Second");
    const third = await startTurn("Third");
    if (!first.success || !second.success || !third.success) throw new Error("create failed");
    expect([second.data.status, third.data.status]).toEqual(["queued", "queued"]);

    await endTurn(taskService, parentId, first.data, {
      handleId: "wst_first",
      turnId: "firstturn",
    });
    expect(sentPrompts()).toEqual(["First", "Second"]);

    await endTurn(taskService, parentId, second.data, {
      handleId: "wst_second",
      turnId: "secondturn",
    });
    expect(sentPrompts()).toEqual(["First", "Second", "Third"]);
  });

  test("a waiting turn that is stopped never starts", async () => {
    const { parentId, taskService, manager, startTurn, sentPrompts } = await setUp(1, [
      "first",
      "firstturn",
      "second",
      "secondturn",
    ]);
    const first = await startTurn("First");
    const second = await startTurn("Second");
    if (!first.success || !second.success) throw new Error("create failed");

    const stopped = await manager.interruptWorkspaceTurn(parentId, second.data.taskId);
    expect(stopped.success).toBe(true);
    await endTurn(taskService, parentId, first.data, {
      handleId: "wst_first",
      turnId: "firstturn",
    });

    expect(sentPrompts()).toEqual(["First"]);
    expect(await workspaceTurnSnapshot(taskService, parentId, "wst_second")).toMatchObject({
      status: "interrupted",
    });
  });

  test("a follow-up to an idle workspace over the limit waits and then starts there", async () => {
    const { parentId, taskService, startTurn, sentPrompts } = await setUp(1, [
      "first",
      "firstturn",
      "second",
      "secondturn",
      "followup",
      "followupturn",
    ]);
    const first = await startTurn("First");
    if (!first.success) throw new Error(first.error);
    await endTurn(taskService, parentId, first.data, {
      handleId: "wst_first",
      turnId: "firstturn",
    });
    const second = await startTurn("Second");
    if (!second.success) throw new Error(second.error);

    const followUp = await startTurn("Follow-up", {
      mode: "existing",
      workspaceId: first.data.workspaceId,
    });
    expect(followUp).toMatchObject({ success: true, data: { status: "queued" } });
    expect(sentPrompts()).toEqual(["First", "Second"]);

    await endTurn(taskService, parentId, second.data, {
      handleId: "wst_second",
      turnId: "secondturn",
    });

    expect(sentPrompts()).toEqual(["First", "Second", "Follow-up"]);
    expect(await workspaceTurnSnapshot(taskService, parentId, "wst_followup")).toMatchObject({
      status: "running",
      workspaceId: first.data.workspaceId,
    });
  });

  test("an owner that waits in the foreground frees its own slot for the turn it waits on", async () => {
    const { taskService, manager, startTurn, sentPrompts, sent } = await setUp(1, [
      "outer",
      "outerturn",
      "inner",
      "innerturn",
    ]);
    // The outer turn holds the only slot; its workspace starts the inner turn and waits for it.
    const outer = await startTurn("Outer");
    if (!outer.success) throw new Error(outer.error);
    const inner = await startTurn("Inner", { mode: "new" }, outer.data.workspaceId);
    expect(inner).toMatchObject({ success: true, data: { status: "queued" } });
    if (!inner.success) return;
    await taskService.maybeStartQueuedTasks();
    expect(sentPrompts()).toEqual(["Outer"]);

    // No drain is called here: the wait itself must start the turn it frees a slot for.
    const abort = new AbortController();
    const waiting = manager
      .waitForWorkspaceTurn(inner.data.taskId, {
        requestingWorkspaceId: outer.data.workspaceId,
        abortSignal: abort.signal,
      })
      .catch(() => undefined);
    await sent("Inner");

    expect(sentPrompts()).toEqual(["Outer", "Inner"]);
    abort.abort();
    await waiting;
  });
});
