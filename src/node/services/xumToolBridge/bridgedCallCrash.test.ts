/**
 * A crash (kill -9) cuts a blocking `xum tool task --kind workspace` while its workspace turn runs.
 * The bridged wait dies with the process and records nothing, so the turn is an ordinary
 * notify_on_terminal turn to the next start: its owner gets the turn's wake once, through the
 * usual terminal-attention recovery, and no second time.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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

describe("a crash during a bridged task of kind workspace", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  test("leaves the owner the turn's own wake, once", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
    });
    const before = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    }).taskService;
    // As a bridged `task --kind workspace` starts it; then the process dies mid-wait.
    const created = await before.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Run sleep 84",
      title: "r2W",
      attentionPolicy: "notify_on_terminal",
      workspace: { mode: "new" },
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    const handleId = created.data.taskId;

    // The next start: a fresh manager over the same root, with no memory of the wait.
    const after = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    }).taskService;
    expect((await after.interruptWorkspaceTurn(parentId, handleId)).success).toBe(true);
    const firstPass = await after.recoverTerminalWorkspaceTurnAttentionNotifications();
    const secondPass = await after.recoverTerminalWorkspaceTurnAttentionNotifications();

    // One wake, owed until the owner awaits the turn; a later pass sends none again.
    expect([firstPass, secondPass]).toEqual([1, 0]);
    const turn = await new TaskHandleStore(config).getWorkspaceTurn(parentId, handleId);
    expect(turn?.terminalAttentionNotifiedAt).toBeString();
    const pending = await new TerminalAttentionStore(config).listPending(parentId);
    expect(pending.map((wake) => wake.sourceId)).toEqual([handleId]);
  });
});
