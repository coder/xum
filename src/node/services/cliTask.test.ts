import assert from "node:assert/strict";
import { Err, Ok } from "@/common/types/result";
import type { WorkspaceHost } from "./taskWorkspaceSeam";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import type { StreamEndEvent } from "@/common/types/stream";
import {
  findWorkspaceInConfig,
  createTestConfig,
  createWorkspaceServiceMocks,
  saveLocalParentWorkspace,
  streamEnd,
  streamError,
  workspaceTurnManagerFor,
} from "./taskService.testHarness";
import {
  waitForWorkspaceTaskStatus,
  createAgentTask,
  collectFullHistory,
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "./taskService.shared.testHarness";
import { createCliTask, sendCliTaskMessage } from "./cliTask";

describe("CLI task receipts", () => {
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
  test("a CLI child reports to its receipt and never wakes its parent", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await ctx.report(workspaceId, "checked");
    await ctx.assertNoWake();
    expect(ctx.callbacks.finish).toHaveBeenCalledWith({
      workspaceId,
      requestId: "run-a",
      state: "completed",
      answer: "checked",
    });
  });
  test("a terminal model refusal fails the receipt without reporting to the parent", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await streamError(ctx.taskService, {
      type: "error",
      workspaceId,
      messageId: "assistant-refusal",
      error: "refused",
      errorType: "model_refusal",
    });
    await ctx.assertNoWake();
    expect(ctx.callbacks.finish).toHaveBeenCalledWith({
      workspaceId,
      requestId: "run-a",
      state: "failed",
      error: "refused",
    });
  });
  test("a workspace brief stays untrusted and does not claim the selected parent as sender", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(
      ctx,
      ctx.run,
      { kind: "workspace", workspaceId: "another", generation: "one" },
      ctx.callbacks
    );
    const rows = await collectFullHistory(ctx.historyService, workspaceId);
    expect(rows[0]?.role).toBe("assistant");
    expect(rows[0]?.metadata?.muxMetadata).toMatchObject({
      type: "agent-peer-message",
      fromWorkspaceId: "another",
      relationship: "unrelated",
    });
    expect(ctx.host.sendMessage.mock.calls[0]?.[1]).not.toContain(ctx.run.message);
  });

  test("a follow-up to a reported child gets its own turn and cannot rewrite the first receipt", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await ctx.report(workspaceId, "checked");
    const input = { workspaceId, requestId: "send-b", message: "recheck" };
    expect(await sendCliTaskMessage(ctx, input, { kind: "person" }, ctx.callbacks)).toBe("running");
    const metadata = ctx.sendMessage.mock.calls.at(-1)?.[2].muxMetadata as
      | MuxMessageMetadata
      | undefined;
    expect(metadata?.type).toBe("workspace-turn-task");
    await streamEnd(ctx.taskService, {
      type: "stream-end",
      workspaceId,
      messageId: "assistant-next",
      metadata: { model: "test-model", finishReason: "stop", muxMetadata: metadata },
      parts: [{ type: "text", text: "rechecked" }],
    });
    await ctx.assertNoWake();
    expect(ctx.callbacks.finish).toHaveBeenCalledTimes(2);
    expect(ctx.callbacks.finish).toHaveBeenLastCalledWith({
      workspaceId,
      requestId: "send-b",
      state: "completed",
      answer: "rechecked",
    });
  });
  test("recovery settles a stopped follow-up from its own turn without running the prompt again", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await ctx.report(workspaceId, "done");
    const input = { workspaceId, requestId: "follow-up", message: "recheck" };
    expect(await sendCliTaskMessage(ctx, input, { kind: "person" }, ctx.callbacks)).toBe("running");
    const executionId = findWorkspaceInConfig(ctx.config, workspaceId)?.taskExecutionId;
    assert(executionId);
    ctx.callbacks.finish.mockRejectedValueOnce(new Error("receipt store unavailable"));
    const interrupted = await workspaceTurnManagerFor(ctx.taskService).interruptWorkspaceTurn(
      ctx.parentId,
      executionId
    );
    expect(interrupted.success).toBe(true);
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskCli?.requestIds).toEqual([
      input.requestId,
    ]);

    const reboot = createTaskServiceHarness(ctx.config, {
      workspaceService: ctx.host.workspaceService,
    });
    reboot.taskService.setCliReceiptCallbacks(ctx.callbacks);
    ctx.callbacks.finish.mockClear();
    await reboot.taskService.recoverInterruptedTasks();
    expect(ctx.callbacks.finish).toHaveBeenCalledTimes(1);
    expect(ctx.callbacks.finish).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId, requestId: input.requestId, state: "stopped" })
    );
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskCli?.requestIds).toEqual([]);
    expect(ctx.sendMessage).toHaveBeenCalledTimes(2);
  });

  test("canceling live guidance stops only its receipt and leaves the original request attached", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    ctx.sendMessage.mockResolvedValueOnce(Ok(undefined));
    const input = { workspaceId, requestId: "cancel-me", message: "while running" };
    expect(await sendCliTaskMessage(ctx, input, { kind: "person" }, ctx.callbacks)).toBe("queued");
    const options = ctx.sendMessage.mock.calls.at(-1)?.[3];
    expect(options).toMatchObject({
      acceptanceOrigin: "manual",
      synthetic: false,
      agentInitiated: false,
      cliReceipt: { requestId: input.requestId },
    });
    await options?.onCanceled?.("stopped");
    expect(ctx.callbacks.finish).toHaveBeenCalledTimes(1);
    expect(ctx.callbacks.finish).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId, requestId: input.requestId, state: "stopped" })
    );
    const task = findWorkspaceInConfig(ctx.config, workspaceId);
    expect(task?.taskPendingGuidance).toBeUndefined();
    expect(task?.taskCli?.requestIds).toEqual([ctx.run.requestId]);
    expect(task?.taskStatus).toBe("awaiting_report");
  });

  test("recovery restores manual guidance as user input and peer guidance as an untrusted message", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    ctx.sendMessage.mockResolvedValueOnce(Ok(undefined)).mockResolvedValueOnce(Ok(undefined));
    const manual = { workspaceId, requestId: "manual", message: "check again" };
    const peer = { workspaceId, requestId: "peer", message: "also check this" };
    expect(await sendCliTaskMessage(ctx, manual, { kind: "person" }, ctx.callbacks)).toBe("queued");
    expect(
      await sendCliTaskMessage(
        ctx,
        peer,
        {
          kind: "workspace",
          workspaceId: "another",
          generation: "one",
        },
        ctx.callbacks
      )
    ).toBe("queued");
    const reboot = createTaskServiceHarness(ctx.config, {
      workspaceService: ctx.host.workspaceService,
    });
    reboot.taskService.setCliReceiptCallbacks(ctx.callbacks);
    await reboot.taskService.recoverInterruptedTasks();
    expect(ctx.sendMessage).toHaveBeenCalledTimes(5);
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

  async function queue() {
    const ctx = await setup();
    await ctx.config.editConfig((c) => {
      c.taskSettings = { maxParallelAgentTasks: 1, maxTaskNestingDepth: 1 };
      return c;
    });
    const first = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    const next = await createCliTask(
      ctx,
      { ...ctx.run, requestId: "run-b", message: "second" },
      { kind: "person" },
      ctx.callbacks
    );
    expect(next.state).toBe("queued");
    expect(ctx.sendMessage).toHaveBeenCalledTimes(1);
    const input = { workspaceId: next.workspaceId, requestId: "send-c", message: "also test" };
    expect(await sendCliTaskMessage(ctx, input, { kind: "person" }, ctx.callbacks)).toBe("queued");
    expect(ctx.sendMessage).toHaveBeenCalledTimes(1);
    return { ...ctx, first: first.workspaceId, next: next.workspaceId };
  }
  test("queued guidance joins the scheduled launch, not the previous completion", async () => {
    const ctx = await queue();
    await ctx.report(ctx.first, "checked");
    await waitForWorkspaceTaskStatus(ctx.config, ctx.next, "running", 2500);
    expect(ctx.callbacks.finish).toHaveBeenCalledTimes(1);
    expect(ctx.sendMessage.mock.calls[1]?.[1]).toContain("also test");
    await ctx.report(ctx.next, "combined");
    await ctx.assertNoWake();
    for (const requestId of ["run-b", "send-c"])
      expect(ctx.callbacks.finish).toHaveBeenCalledWith({
        requestId,
        workspaceId: ctx.next,
        state: "completed",
        answer: "combined",
      });
  });
  test("a failed queued launch fails its guidance and launch receipts without waking the parent", async () => {
    const ctx = await queue();
    ctx.sendMessage.mockResolvedValueOnce(Err({ type: "unknown", raw: "failed before stream" }));
    await ctx.report(ctx.first, "checked");
    await ctx.taskService.maybeStartQueuedTasks();
    await ctx.assertNoWake();
    for (const requestId of ["run-b", "send-c"]) {
      expect(ctx.callbacks.finish).toHaveBeenCalledWith(
        expect.objectContaining({ requestId, workspaceId: ctx.next, state: "failed" })
      );
    }
  });
  test("a revoked sender cannot change the queued brief or attach a receipt", async () => {
    const ctx = await queue();
    const before = findWorkspaceInConfig(ctx.config, ctx.next);
    const revoked = {
      ...ctx.callbacks,
      assertActive: () => {
        throw new Error("revoked");
      },
    };
    await assert.rejects(
      sendCliTaskMessage(
        ctx,
        { workspaceId: ctx.next, requestId: "rejected", message: "bad" },
        { kind: "person" },
        revoked
      )
    );
    const after = findWorkspaceInConfig(ctx.config, ctx.next);
    expect(after?.taskPrompt).toBe(before?.taskPrompt);
    expect(after?.taskCli?.requestIds).toEqual(["run-b", "send-c"]);
  });
  test("stopping a queued child stops each attached receipt without launching it", async () => {
    const ctx = await queue();
    const stopped = await ctx.taskService.stopDescendantAgentTask(ctx.parentId, ctx.next);
    expect(stopped.success).toBe(true);
    expect(ctx.sendMessage).toHaveBeenCalledTimes(1);
    for (const requestId of ["run-b", "send-c"])
      expect(ctx.callbacks.finish).toHaveBeenCalledWith(
        expect.objectContaining({ requestId, workspaceId: ctx.next, state: "stopped" })
      );
  });
  test("recovery replays a terminal write interrupted after publication, not the child prompt", async () => {
    const ctx = await setup();
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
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

  test("a detached child never holds its parent's own receipt open", async () => {
    const ctx = await setup();
    const owner = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    const child = await createCliTask(
      ctx,
      { ...ctx.run, requestId: "run-b", parentId: owner.workspaceId, detach: true },
      { kind: "workspace", workspaceId: owner.workspaceId, generation: "one" },
      ctx.callbacks
    );
    await ctx.report(owner.workspaceId, "parent complete");
    expect(ctx.callbacks.finish).toHaveBeenCalledWith({
      requestId: "run-a",
      workspaceId: owner.workspaceId,
      state: "completed",
      answer: "parent complete",
    });
    await ctx.report(child.workspaceId, "child complete");
    expect(ctx.sendMessage).toHaveBeenCalledTimes(2);
    await ctx.assertNoWake();
  });
  test("the CLI cannot exceed the task depth or use a non-runnable agent", async () => {
    const ctx = await setup();
    await ctx.config.editConfig((c) => {
      c.taskSettings = { maxParallelAgentTasks: 1, maxTaskNestingDepth: 1 };
      return c;
    });
    const owner = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await assert.rejects(
      createCliTask(
        ctx,
        { ...ctx.run, parentId: owner.workspaceId, requestId: "too-deep" },
        { kind: "person" },
        ctx.callbacks
      )
    );
    await assert.rejects(
      createCliTask(
        ctx,
        { ...ctx.run, agentId: "compact", requestId: "bad-agent" },
        { kind: "person" },
        ctx.callbacks
      )
    );
    expect(ctx.sendMessage).toHaveBeenCalledTimes(1);
  });
  test("a full scheduler refuses reactivation before writing a message or retiring the attempt", async () => {
    const ctx = await setup();
    await ctx.config.editConfig((c) => {
      c.taskSettings = { maxParallelAgentTasks: 1, maxTaskNestingDepth: 2 };
      return c;
    });
    const { workspaceId } = await createCliTask(ctx, ctx.run, { kind: "person" }, ctx.callbacks);
    await ctx.report(workspaceId, "done");
    const sender = await createCliTask(
      ctx,
      { ...ctx.run, requestId: "sender" },
      { kind: "person" },
      ctx.callbacks
    );
    const before = findWorkspaceInConfig(ctx.config, workspaceId);
    const history = await collectFullHistory(ctx.historyService, workspaceId);
    const input = { workspaceId, requestId: "busy", message: "next" };
    const origin = {
      kind: "workspace" as const,
      workspaceId: sender.workspaceId,
      generation: "one",
    };
    await assert.rejects(sendCliTaskMessage(ctx, input, origin, ctx.callbacks), {
      code: "BAD_REQUEST",
    });
    expect(await collectFullHistory(ctx.historyService, workspaceId)).toEqual(history);
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskAttemptId).toBe(
      before?.taskAttemptId
    );
    const release = ctx.taskService.startForegroundAwait(sender.workspaceId);
    try {
      expect(
        await sendCliTaskMessage(ctx, { ...input, requestId: "retry" }, origin, ctx.callbacks)
      ).toBe("running");
    } finally {
      release();
    }
  });
  test("a new CLI execution in a reported task does not send the answer to its original parent", async () => {
    const ctx = await setup();
    const owner = await createAgentTask(ctx.taskService, ctx.parentId, "original");
    if (!owner.success) throw new Error(owner.error);
    const workspaceId = owner.data.taskId;
    await ctx.report(workspaceId, "original done");
    await flushTerminalAttentionDrains(ctx.taskService);
    const input = { workspaceId, requestId: "send-b", message: "correction" };
    expect(
      await sendCliTaskMessage(
        ctx,
        input,
        { kind: "workspace", workspaceId: "outsider", generation: "one" },
        ctx.callbacks
      )
    ).toBe("running");
    const metadata = ctx.sendMessage.mock.calls.at(-1)?.[2].muxMetadata as
      | MuxMessageMetadata
      | undefined;
    expect(metadata).toMatchObject({
      type: "workspace-turn-task",
      agentPeerMessageTrigger: { fromWorkspaceId: "outsider", relationship: "unrelated" },
    });
    await streamEnd(ctx.taskService, {
      type: "stream-end",
      workspaceId,
      messageId: "assistant-next",
      metadata: { model: "test-model", finishReason: "stop", muxMetadata: metadata },
      parts: [{ type: "text", text: "legacy follow-up" }],
    });
    await flushTerminalAttentionDrains(ctx.taskService);
    expect(ctx.callbacks.finish).toHaveBeenCalledWith({
      workspaceId,
      requestId: "send-b",
      state: "completed",
      answer: "legacy follow-up",
    });
    expect(findWorkspaceInConfig(ctx.config, workspaceId)?.taskCli).toBeUndefined();
    expect(
      JSON.stringify(await collectFullHistory(ctx.historyService, ctx.parentId))
    ).not.toContain("legacy follow-up");
  });
});
