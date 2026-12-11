/**
 * A crash (kill -9) leaves a blocking `xum tool task --kind workspace` open: its workspace turn
 * still runs, with the notify_on_terminal policy a bridged task gives it, and no bridged wait is
 * left to take the turn's wake. Startup ends the call and tells the workspace once; the turn's
 * own wake must not follow ("Background workspace turn(s) have reached a terminal state").
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { TerminalAttentionStore } from "@/node/services/terminalAttentionStore";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  stubStableIds,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";
import { BRIDGE_OPEN_CALLS_DIR, BridgeCallLog } from "./bridgeCallLog";
import { endBridgeCallsLeftOpen, stopTaskLeftOpen } from "./bridgeRestart";

describe("a restart after a crash ends an open task of kind workspace", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  test("the workspace gets the restart notice, and no wake for the turn it stopped", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
    });
    const { taskService: workspaceTurnManager } = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    // As a bridged `task --kind workspace` starts it, before the process that waited died.
    const created = await workspaceTurnManager.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run sleep 84",
      title: "r2W",
      attentionPolicy: "notify_on_terminal",
      workspace: { mode: "new" },
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    const handleId = created.data.taskId;
    const sideLog = new BridgeCallLog({
      sessionsDir: config.sessionsDir,
      openCallsDir: path.join(config.rootDir, BRIDGE_OPEN_CALLS_DIR),
    });
    const key = {
      workspaceId: parentId,
      callId: "xumtool-1",
      messageId: "msg-1",
      parentToolCallId: "bash-1",
      toolName: "task",
    };
    await sideLog.start(key, { kind: "workspace", title: "r2W" }, null);
    await sideLog.spawned(
      key,
      { kind: "workspace", title: "r2W" },
      {
        kind: "tasks",
        taskIds: [handleId],
      }
    );

    // The next start.
    const notices = await endBridgeCallsLeftOpen({
      sideLog,
      stopTask: (workspaceId, taskId) =>
        stopTaskLeftOpen(
          {
            taskService: {
              stopDescendantAgentTask: () => {
                throw new Error("a workspace turn is not a descendant task");
              },
            },
            workspaceTurnManager,
          },
          workspaceId,
          taskId
        ),
      interruptRun: () => Promise.resolve(),
    });

    // Startup housekeeping, later in the same start, re-sends any turn wake not yet recorded.
    await workspaceTurnManager.recoverTerminalWorkspaceTurnAttentionNotifications();

    expect(notices.get(parentId)).toContain(`It stopped task ${handleId}.`);
    const turn = await new TaskHandleStore(config).getWorkspaceTurn(parentId, handleId);
    expect(turn?.status).toBe("interrupted");
    expect(await new TerminalAttentionStore(config).listPending(parentId)).toEqual([]);
  });
});
