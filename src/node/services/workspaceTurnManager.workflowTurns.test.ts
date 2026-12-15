import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Ok, type Result } from "@/common/types/result";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import { createTaskServiceHarness } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnSnapshot,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";
import {
  WORKSPACE_TURN_HANDLE_EXISTS_ERROR,
  WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR,
  type WorkspaceTurnCreateArgs,
} from "@/node/services/workspaceTurnManager";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";

const WORKFLOW_TASK = { runId: "wfr_run", stepId: "step", workflowName: "demo" };

describe("workspace turns for workflow steps", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-workflow-turns-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /** A manager whose target creations and prompt sends append to `events`. */
  async function setUp(options: { sendMessage?: () => Promise<Result<void>> } = {}) {
    const config = await createTestConfig(rootDir);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const events: string[] = [];
    const createTarget = makeWorkspaceTurnCreateMock(config, projectPath);
    const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
      events.push("create");
      return await createTarget(...args);
    });
    const workspaceMocks = createWorkspaceServiceMocks({
      create,
      ...(options.sendMessage != null ? { sendMessage: mock(options.sendMessage) } : {}),
    });
    const { taskService: manager } = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const startTurn = (args: Partial<WorkspaceTurnCreateArgs> = {}) =>
      manager.createWorkspaceTurn({
        ownerWorkspaceId: parentId,
        prompt: "Run the step",
        title: "Step",
        workspace: { mode: "new", disposable: true },
        ...args,
      });
    return { config, parentId, manager, events, startTurn };
  }

  test("a turn takes a caller-chosen handle ID once, and names it before its target exists", async () => {
    const { config, parentId, events, startTurn } = await setUp();
    const onHandleReserved = (handleId: string) => {
      events.push(`reserved:${handleId}`);
    };

    const first = await startTurn({ handleId: "wst_rstep", onHandleReserved });
    expect(first).toMatchObject({ success: true, data: { taskId: "wst_rstep" } });
    expect(await new TaskHandleStore(config).getWorkspaceTurn(parentId, "wst_rstep")).toMatchObject(
      { handleId: "wst_rstep", workspaceId: "childworkspace" }
    );

    const second = await startTurn({ handleId: "wst_rstep", onHandleReserved });
    expect(second).toEqual({ success: false, error: WORKSPACE_TURN_HANDLE_EXISTS_ERROR });
    expect(events).toEqual(["reserved:wst_rstep", "create"]);
  });

  test("a reservation callback that throws leaves nothing created, and the ID free", async () => {
    const { config, parentId, events, startTurn } = await setUp();

    const refused = await startTurn({
      handleId: "wst_rstep",
      onHandleReserved: () => {
        throw new Error("journal write failed");
      },
    });

    expect(refused.success).toBe(false);
    expect(events).toEqual([]);
    expect(await new TaskHandleStore(config).hasWorkspaceTurnFile(parentId, "wst_rstep")).toBe(
      false
    );
    expect((await startTurn({ handleId: "wst_rstep" })).success).toBe(true);
    expect(events).toEqual(["create"]);
  });

  test("the workflow step reaches the target's row before its prompt is sent", async () => {
    // The harness's config exists only once setUp returns, after sendMessage is wired.
    const configRef: { current?: Awaited<ReturnType<typeof createTestConfig>> } = {};
    const stepAtSend: unknown[] = [];
    const harness = await setUp({
      sendMessage: (): Promise<Result<void>> => {
        if (configRef.current != null) {
          stepAtSend.push(findWorkspaceInConfig(configRef.current, "childworkspace")?.workflowTask);
        }
        return Promise.resolve(Ok(undefined));
      },
    });
    configRef.current = harness.config;

    expect((await harness.startTurn({ workflowTask: WORKFLOW_TASK })).success).toBe(true);
    expect(stepAtSend).toEqual([WORKFLOW_TASK]);
  });

  test("a tombstone refuses a later creation, and a published turn refuses the tombstone", async () => {
    const { config, parentId, manager, events, startTurn } = await setUp();

    expect((await manager.tombstoneWorkspaceTurn(parentId, "wst_late")).success).toBe(true);
    expect(await startTurn({ handleId: "wst_late" })).toEqual({
      success: false,
      error: WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR,
    });
    expect(events).toEqual([]);

    expect((await startTurn({ handleId: "wst_live" })).success).toBe(true);
    expect(await manager.tombstoneWorkspaceTurn(parentId, "wst_live")).toEqual({
      success: false,
      error: "published",
    });
    expect(
      findWorkspaceInConfig(config, parentId)?.taskReservationTombstones?.includes("wst_live")
    ).not.toBe(true);
  });

  test("a workflow step's turn neither blocks, wakes nor writes into its owner", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
    });
    const { taskService, historyService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run the step",
      title: "Step",
      handleId: "wst_handle",
      workspace: { mode: "new", disposable: true },
      workflowTask: WORKFLOW_TASK,
    });
    expect(created.success).toBe(true);
    const ownerSends = () =>
      workspaceMocks.sendMessage.mock.calls.filter((call) => call[0] === parentId);

    // The owner's turn ends while the step runs: the run reports the step, not a task_await nudge.
    await streamEnd(taskService, {
      type: "stream-end",
      workspaceId: parentId,
      messageId: "parent_msg",
      metadata: { model: "anthropic:claude-opus-4-6", agentId: "exec", finishReason: "stop" },
      parts: [{ type: "text", text: "Parent done" }],
    });
    expect(ownerSends()).toEqual([]);

    // The step's turn ends: the owner gets no wake and no row.
    await streamEnd(taskService, workspaceTurnStreamEndEvent(parentId, "msg_step", "Step done"));
    expect((await workspaceTurnSnapshot(taskService, parentId))?.status).toBe("completed");
    expect(await new TerminalAttentionStore(config).listPending(parentId)).toEqual([]);
    const ownerHistory = await historyService.getHistoryFromLatestBoundary(parentId);
    expect(ownerHistory.success && ownerHistory.data).toEqual([]);
    expect(ownerSends()).toEqual([]);
  });
});
