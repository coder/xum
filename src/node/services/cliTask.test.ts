import assert from "node:assert/strict";
import { Ok } from "@/common/types/result";
import type { WorkspaceHost } from "./taskWorkspaceSeam";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createMuxMessage } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import {
  findWorkspaceInConfig,
  createTestConfig,
  createWorkspaceServiceMocks,
  saveLocalParentWorkspace,
  streamEnd,
} from "./taskService.testHarness";
import {
  createAgentTask,
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "./taskService.shared.testHarness";

describe("pre-upgrade CLI task receipts", () => {
  let root: string;
  beforeEach(async () => {
    root = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(root);
  });
  async function setup() {
    const config = await createTestConfig(root);
    const { parentId } = await saveLocalParentWorkspace(config, root);
    const sendMessage = mock(
      async (
        ...args: Parameters<WorkspaceHost["sendMessage"]>
      ): ReturnType<WorkspaceHost["sendMessage"]> => {
        await args[3]?.onAccepted?.();
        return Ok(undefined);
      }
    );
    const host = createWorkspaceServiceMocks({ sendMessage });
    const { historyService, taskService } = createTaskServiceHarness(config, {
      workspaceService: host.workspaceService,
    });
    const callbacks = {
      finish: mock(() => Promise.resolve()),
      started: mock(() => Promise.resolve()),
    };
    taskService.setCliReceiptCallbacks(callbacks);
    const run = { parentId, message: "check it", requestId: "run-a" };
    async function report(workspaceId: string, answer: string) {
      const partial = createMuxMessage(
        "assistant-final",
        "assistant",
        "",
        { timestamp: Date.now(), historySequence: 0 },
        [{ type: "text", text: answer }]
      );
      expect((await historyService.writePartial(workspaceId, partial)).success).toBe(true);
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId,
        messageId: partial.id,
        metadata: { model: "test-model", finishReason: "stop" },
        parts: partial.parts as StreamEndEvent["parts"],
      });
    }
    async function assertNoWake() {
      await flushTerminalAttentionDrains(taskService);
      expect(await collectFullHistory(historyService, parentId)).toHaveLength(0);
      expect(host.resumeStream).not.toHaveBeenCalled();
      expect(host.sendMessage.mock.calls.some(([id]) => id === parentId)).toBe(false);
    }
    return {
      config,
      parentId,
      run,
      host,
      sendMessage,
      historyService,
      taskService,
      callbacks,
      report,
      assertNoWake,
    };
  }
  // Older releases wrote these fields before accepting a CLI request. New runs no longer
  // create task records; recovery must still settle those requests without resubmitting them.
  async function legacyRun(ctx: Awaited<ReturnType<typeof setup>>) {
    const created = await createAgentTask(ctx.taskService, ctx.parentId, ctx.run.message);
    assert(created.success);
    const workspaceId = created.data.taskId;
    await ctx.config.editConfig((config) => {
      const row = [...config.projects.values()]
        .flatMap((project) => project.workspaces)
        .find((item) => item.id === workspaceId);
      assert(row);
      row.taskCli = { requestIds: [ctx.run.requestId], receiptOnly: true, manual: true };
      return config;
    });
    return workspaceId;
  }

  test("recovery restores manual guidance as user input and peer guidance as an untrusted message", async () => {
    const ctx = await setup();
    const workspaceId = await legacyRun(ctx);
    const manual = { requestId: "manual", message: "check again" };
    const peer = { requestId: "peer", message: "also check this" };
    await ctx.config.editConfig((config) => {
      const row = [...config.projects.values()]
        .flatMap((project) => project.workspaces)
        .find((item) => item.id === workspaceId);
      assert(row?.taskCli);
      row.taskCli.requestIds.push(manual.requestId, peer.requestId);
      row.taskPendingGuidance = [
        { id: manual.requestId, message: manual.message, queueDispatchMode: "turn-end" },
        {
          id: peer.requestId,
          message: peer.message,
          fromWorkspaceId: "another",
          queueDispatchMode: "turn-end",
        },
      ];
      return config;
    });
    const reboot = createTaskServiceHarness(ctx.config, {
      workspaceService: ctx.host.workspaceService,
    });
    reboot.taskService.setCliReceiptCallbacks(ctx.callbacks);
    await reboot.taskService.recoverInterruptedTasks();
    expect(ctx.sendMessage).toHaveBeenCalledTimes(3);
    const [manualReplay, peerReplay] = ctx.sendMessage.mock.calls.slice(-2);
    expect(manualReplay[1]).toBe(manual.message);
    expect(manualReplay[3]).toMatchObject({
      acceptanceOrigin: "manual",
      cliReceipt: { requestId: manual.requestId },
      synthetic: false,
    });
    expect(peerReplay[1]).not.toContain(peer.message);
    expect(peerReplay[3]).toMatchObject({
      acceptanceOrigin: "automatic",
      cliReceipt: { requestId: peer.requestId },
      synthetic: true,
    });
    expect(peerReplay[3]?.preTurnMessages?.[0]?.metadata?.muxMetadata).toMatchObject({
      type: "agent-peer-message",
      fromWorkspaceId: "another",
      relationship: "unrelated",
    });
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskPendingGuidance).toBeUndefined();
    expect(ctx.callbacks.started).toHaveBeenCalledWith(peer.requestId, workspaceId);
  });

  test("recovery replays a terminal write interrupted after publication, not the child prompt", async () => {
    const ctx = await setup();
    const workspaceId = await legacyRun(ctx);
    ctx.callbacks.finish.mockRejectedValueOnce(new Error("receipt store unavailable"));
    await ctx.report(workspaceId, "recoverable");
    const reboot = createTaskServiceHarness(ctx.config, {
      workspaceService: ctx.host.workspaceService,
    });
    reboot.taskService.setCliReceiptCallbacks(ctx.callbacks);
    await reboot.taskService.recoverInterruptedTasks();
    expect(ctx.callbacks.finish).toHaveBeenLastCalledWith({
      workspaceId,
      requestId: "run-a",
      state: "completed",
      answer: "recoverable",
    });
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskCli?.requestIds).toEqual([]);
    expect(ctx.sendMessage).toHaveBeenCalledTimes(1);
    await ctx.assertNoWake();
  });
});
