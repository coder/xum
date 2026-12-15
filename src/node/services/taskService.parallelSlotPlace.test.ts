import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as path from "node:path";
import type { Config } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { ParallelSlotWait } from "@/common/types/stream";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import {
  createWorkspaceServiceMocks,
  createTestConfig,
  saveLocalParentWorkspace,
  streamEnd,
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
 * A task(kind: "workspace") call that waits for a parallel slot learns its place in this
 * backend's line (1-based, oldest first) when it starts waiting and each time the place changes.
 */

type TurnResult = Awaited<ReturnType<WorkspaceTurnManager["createWorkspaceTurnWhenSlotFree"]>>;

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
      });
      return cfg;
    });
    return Ok({ metadata });
  });
}

describe("the place a call waiting for a parallel slot is told", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUp(maxParallelAgentTasks: number) {
    const config = await createTestConfig(rootDir);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    await config.editConfig((cfg) => {
      cfg.taskSettings = { maxParallelAgentTasks, maxTaskNestingDepth: 3 };
      return cfg;
    });
    const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
      const internal = args[3] as { onAccepted?: () => Promise<void> | void } | undefined;
      await internal?.onAccepted?.();
      return Ok(undefined);
    });
    const create = createDistinctWorkspaces(config, projectPath);
    const { workspaceService } = createWorkspaceServiceMocks({ create, sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    const manager = workspaceTurnManagerFor(taskService);
    /** Starts a call; `waits` collects what it is told while it waits. */
    const startTurn = (prompt: string, abortSignal?: AbortSignal) => {
      const waits: ParallelSlotWait[] = [];
      const promise = manager.createWorkspaceTurnWhenSlotFree({
        ownerWorkspaceId: parentId,
        prompt,
        title: prompt,
        workspace: { mode: "new" },
        ...(abortSignal != null ? { abortSignal } : {}),
        onSlotWait: (wait) => waits.push(wait),
      });
      return { promise, waits };
    };
    const settle = async () => {
      await taskService.maybeStartQueuedTasks();
      await Bun.sleep(50);
    };
    return { parentId, taskService, startTurn, settle };
  }

  async function endTurn(
    taskService: TaskService,
    ownerWorkspaceId: string,
    turn: TurnResult
  ): Promise<void> {
    if (!turn.success) throw new Error(turn.error);
    const record = await workspaceTurnSnapshot(taskService, ownerWorkspaceId, turn.data.taskId);
    if (record == null) throw new Error(`no handle ${turn.data.taskId}`);
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: turn.data.workspaceId,
      messageId: `${turn.data.taskId}-reply`,
      metadata: {
        model: "anthropic:claude-opus-5-5",
        agentId: "exec",
        finishReason: "stop",
        muxMetadata: workspaceTurnMuxMetadata(ownerWorkspaceId, turn.data.taskId, record.turnId),
      },
      parts: [{ type: "text", text: "Done." }],
    });
    await taskService.maybeStartQueuedTasks();
  }

  test("a call that starts at once is told nothing; waiting calls get their place in line", async () => {
    const { startTurn, settle } = await setUp(1);
    const first = startTurn("First");
    expect(await first.promise).toMatchObject({ success: true });
    const second = startTurn("Second");
    await settle();
    const third = startTurn("Third");
    await settle();

    expect(first.waits).toEqual([]);
    expect(second.waits).toEqual([{ place: 1, running: 1, maxParallel: 1 }]);
    expect(third.waits).toEqual([{ place: 2, running: 1, maxParallel: 1 }]);
  });

  test("a waiting call moves up when an earlier waiting call starts", async () => {
    const { parentId, taskService, startTurn, settle } = await setUp(1);
    const first = startTurn("First");
    const firstResult = await first.promise;
    const second = startTurn("Second");
    await settle();
    const third = startTurn("Third");
    await settle();

    await endTurn(taskService, parentId, firstResult);
    expect(await second.promise).toMatchObject({ success: true });
    await settle();

    expect(second.waits.map((wait) => wait.place)).toEqual([1]);
    expect(third.waits.map((wait) => wait.place)).toEqual([2, 1]);
  });

  test("a waiting call moves up when an earlier waiting call is interrupted", async () => {
    const { startTurn, settle } = await setUp(1);
    await startTurn("First").promise;
    const interrupt = new AbortController();
    const second = startTurn("Second", interrupt.signal);
    await settle();
    const third = startTurn("Third");
    await settle();
    const fourth = startTurn("Fourth");
    await settle();

    interrupt.abort();
    expect(await second.promise).toMatchObject({ success: false });
    await settle();

    expect(third.waits.map((wait) => wait.place)).toEqual([2, 1]);
    expect(fourth.waits.map((wait) => wait.place)).toEqual([3, 2]);
  });
});
