import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fsPromises from "fs/promises";
import * as path from "path";

import type { CliOrigin, CliReceipt } from "@/common/orpc/schemas/workspaceCli";
import { cliSendId, readCliAnswer, sendCliMessage } from "./cliSend";
import { AgentPeerMessageBroker } from "./agentPeerMessageBroker";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import { Err, Ok } from "@/common/types/result";
import { runSessionTerminalPolicy } from "@/node/services/agentSession.testHarness";
import type { WorkspaceService } from "@/node/services/workspaceService";
import { createRealHostWorkspaceService } from "@/node/services/workspaceService.testHarness";
import { createMuxMessage } from "@/common/types/message";
import { HistoryService } from "@/node/services/historyService";
import * as schemas from "@/common/orpc/schemas";
import { MINTED_SEND_ID_PREFIX, SendMessageOptionsSchema } from "@/common/orpc/schemas/stream";
import {
  computeSendDigest,
  SEND_ID_CONFLICT_MESSAGE,
  SEND_ID_PARTLY_ACCEPTED_MESSAGE,
  SEND_ID_REFUSED_MESSAGE,
} from "@/node/services/sendIds";
import type { StreamStopCause } from "@/common/types/streamStopCause";
import type { TurnCompletion } from "@/node/services/streamManager";
import {
  createTaskServiceStack,
  createTestProject,
  projectWorkspace,
  saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { eventSpine } from "@/node/services/events/eventSpine";

/**
 * Idempotent sends end to end through the real WorkspaceService + AgentSession + MessageQueue +
 * HistoryService (only the AI stream mocked). A held Retry whose first try left a durable
 * row and then failed must find that row ("already accepted"), add no second row, and drop the
 * held entry -- also for a client that sends no ids (the backend mints them).
 */
const workspaceId = "send-ids-ws";
const model = "openai:gpt-5.2";
const sendOptions = { model, agentId: "exec" };

describe("idempotent sends (real host)", () => {
  let fixture: Awaited<ReturnType<typeof createTestHistoryService>>;
  const cleanups: Array<() => Promise<void>> = [];
  beforeEach(async () => {
    fixture = await createTestHistoryService();
  });
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
    await fixture.cleanup();
  });

  /** Another backend on the same session dir accepts a send (its own HistoryService). */
  async function acceptElsewhere(sendId: string, text: string): Promise<void> {
    const other = new HistoryService(fixture.config);
    const capture = await other.captureCompactionReplacement(workspaceId);
    if (!capture.success) throw new Error(capture.error);
    const appended = await other.acceptCompactionReplacement(
      workspaceId,
      capture.data,
      { kind: "append", messages: [createMuxMessage(`elsewhere-${sendId}`, "user", text)] },
      {
        isCurrent: () => true,
        onCommitted: () => undefined,
        sendIds: {
          identities: [{ id: sendId, digest: computeSendDigest({ message: text }) }],
          onDecision: () => undefined,
        },
      }
    );
    expect(appended).toMatchObject({ success: true, data: { kind: "accepted" } });
  }

  async function createStack() {
    const { config, historyService } = fixture;
    await fsPromises.mkdir(config.srcDir, { recursive: true });
    const projectPath = await createTestProject(fixture.tempDir, "repo", { initGit: false });
    await saveWorkspaces(
      config,
      projectPath,
      [
        {
          ...projectWorkspace(projectPath, "ws", workspaceId, { runtimeConfig: { type: "local" } }),
          path: projectPath,
        },
      ],
      testTaskSettings(1)
    );
    const completions: Array<ReturnType<typeof Promise.withResolvers<TurnCompletion>>> = [];
    /** Per stream start, in order: "fail" makes that start fail after the user row is durable. */
    const startPlan: Array<"ok" | "fail"> = [];
    let streamCalls = 0;
    let streaming = false;
    const host = createRealHostWorkspaceService({
      config,
      historyService,
      aiServiceOverrides: {
        isStreaming: () => streaming,
        streamMessage: mock(() => {
          streamCalls++;
          if (startPlan.shift() === "fail") {
            return Promise.resolve(Err({ type: "unknown" as const, raw: "provider refused" }));
          }
          const completion = Promise.withResolvers<TurnCompletion>();
          completions.push(completion);
          streaming = true;
          const messageId = `assistant-${completions.length}`;
          host.aiEmitter.emit("stream-start", {
            type: "stream-start",
            workspaceId,
            messageId,
            model,
            startTime: Date.now(),
          });
          return Promise.resolve(Ok({ messageId, completion: completion.promise }));
        }),
        stopStream: mock(() => {
          streaming = false;
          completions.at(-1)?.resolve({ status: "aborted", abortReason: "user" });
          // The abort reaches the session's terminal policy the way StreamManager reports it.
          void runSessionTerminalPolicy(session, host.aiEmitter, {
            type: "stream-abort",
            workspaceId,
            messageId: `assistant-${completions.length}`,
            abortReason: "user",
          });
          return Promise.resolve(Ok(undefined));
        }),
      },
    });
    const workspaceService = host.service;
    const session = host.session(workspaceId);
    cleanups.push(async () => {
      for (const completion of completions) {
        completion.resolve({ status: "aborted", abortReason: "user" });
      }
      await host.dispose();
    });
    const userRows = async () => {
      const rows = await historyService.getHistoryFromLatestBoundary(workspaceId);
      if (!rows.success) throw new Error(rows.error);
      return (
        rows.data
          // The sends' own rows (snapshot rows are synthetic user rows before them).
          .filter((row) => row.role === "user" && row.metadata?.synthetic !== true)
          .map((row) => ({
            text: row.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
            sendIds: row.metadata?.sendIds,
          }))
      );
    };
    async function until(condition: () => boolean, label: string): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!condition() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!condition()) throw new Error(`timed out waiting for ${label}`);
    }
    /** Start a turn that stays streaming until stopped. */
    // The texts of the rows that launch their turn (their launchId is their own id).
    const launchRows = async () => {
      const rows = await historyService.getHistoryFromLatestBoundary(workspaceId);
      if (!rows.success) throw new Error(rows.error);
      return rows.data
        .filter((row) => row.role === "user" && row.metadata?.launchId === row.id)
        .map((row) =>
          row.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
        );
    };
    const startBusyTurn = async (text: string) => {
      expect(await workspaceService.sendMessage(workspaceId, text, sendOptions)).toEqual(
        Ok(undefined)
      );
      await until(() => streaming, "the first turn to stream");
    };
    /** End the current stream normally (event first, then the completion), as StreamManager does. */
    const endStream = async (text = "done", stopCause?: StreamStopCause) => {
      const index = completions.length - 1;
      const event = {
        type: "stream-end" as const,
        workspaceId,
        messageId: `assistant-${index + 1}`,
        metadata: { model, finishReason: "stop", stopCause },
        parts: [{ type: "text" as const, text }],
      };
      streaming = false;
      const policy = runSessionTerminalPolicy(session, host.aiEmitter, event);
      completions[index]?.resolve({
        status: "completed",
        streamEnd: event as unknown as Extract<
          TurnCompletion,
          { status: "completed" }
        >["streamEnd"],
      });
      await policy;
    };
    const { taskService: scheduler } = createTaskServiceStack(config);
    const { cliSlots } = scheduler;
    const recordDispatch = mock(() => Promise.resolve());
    const sendCli = async (requestId: string, origin: CliOrigin = { kind: "person" }) => {
      const input = { workspaceId, requestId, message: `message ${requestId}` };
      const dispatched = Promise.withResolvers<string>();
      const finished = Promise.withResolvers<CliReceipt>();
      const finish = mock((receipt: CliReceipt) => {
        finished.resolve(receipt);
        return Promise.resolve();
      });
      const taskService = {
        cliSlots,
        prepareCliAgentMessage(sender: string, _target: string, message: string) {
          const { trigger, envelope, relationship, payloadMessageId } = new AgentPeerMessageBroker(
            workspaceService
          ).preparePeerMessage({
            senderWorkspaceId: sender,
            relation: "target_unrelated",
            message,
          });
          const attribution = {
            type: "agent-peer-message" as const,
            fromWorkspaceId: sender,
            relationship,
          };
          const peerTriggerMeta = { ...attribution, payloadMessageId };
          return Promise.resolve({
            trigger,
            peerTriggerMeta,
            muxMetadata: peerTriggerMeta,
            preTurnMessages: [
              createMuxMessage(payloadMessageId, "assistant", envelope, {
                synthetic: true,
                uiVisible: true,
                muxMetadata: attribution,
              }),
            ],
          });
        },
      };
      const state = await sendCliMessage({ workspaceService, config, taskService }, input, origin, {
        created: () => Promise.resolve(),
        started: () => Promise.resolve(),
        dispatched(_id, messageId) {
          dispatched.resolve(messageId);
          return recordDispatch();
        },
        finish,
      });
      return {
        input,
        origin,
        state,
        dispatched: dispatched.promise,
        finished: finished.promise,
        finish,
      };
    };
    return {
      workspaceService,
      session,
      sendCli,
      cliSlots,
      recordDispatch,
      host,
      endStream,
      startPlan,
      streamCalls: () => streamCalls,
      userRows,
      launchRows,
      until,
      startBusyTurn,
    };
  }

  test("CLI dispatch follows its own engine handle through the queue, not the next or a late reply", async () => {
    const h = await createStack();
    const first = await h.sendCli("first");
    // Acceptance may precede the shared scheduler's asynchronous capacity check.
    expect(["queued", "running"]).toContain(first.state);
    expect(await first.dispatched).toBe("assistant-1");
    const next = await h.sendCli("next");
    expect(next.state).toBe("queued");
    const nextId = cliSendId("next", next.origin);
    expect(h.session.getPendingSendIds().has(nextId)).toBe(true);
    await h.endStream("older answer");
    expect(await first.finished).toMatchObject({ state: "completed", answer: "older answer" });
    expect(await next.dispatched).toBe("assistant-2");
    h.host.aiEmitter.emit("stream-end", {
      type: "stream-end",
      workspaceId,
      messageId: "assistant-1",
      metadata: { model },
      parts: [{ type: "text", text: "late answer" }],
    });
    expect(next.finish).not.toHaveBeenCalled();
    expect(await h.userRows()).toEqual([
      { text: "message first", sendIds: [cliSendId("first", first.origin)] },
      { text: "message next", sendIds: [nextId] },
    ]);
    await h.endStream("newer answer");
    expect(await next.finished).toMatchObject({
      requestId: "next",
      state: "completed",
      answer: "newer answer",
    });
    expect(next.finish).toHaveBeenCalledTimes(1);
    const saved = await fixture.historyService.appendToHistory(
      workspaceId,
      createMuxMessage("assistant-2", "assistant", "newer answer")
    );
    expect(saved.success).toBe(true);
    expect(await readCliAnswer(fixture, next.input, next.origin, "assistant-2")).toBe(
      "newer answer"
    );
    expect(await readCliAnswer(fixture, first.input, first.origin, "assistant-2")).toBeUndefined();
    expect(await readCliAnswer(fixture, next.input, next.origin)).toBeUndefined();
  });

  test("a failed dispatch record does not free a running turn's slot or lose its answer", async () => {
    const h = await createStack();
    h.recordDispatch.mockRejectedValueOnce(new Error("dispatch record unavailable"));
    const cli = await h.sendCli("running");
    await cli.dispatched;
    const next = h.cliSlots.acquireCliSlot("next", new AbortController().signal);
    expect(h.cliSlots.isCliQueued("next")).toBe(true);
    await h.endStream("answer");
    expect(await cli.finished).toMatchObject({ state: "completed", answer: "answer" });
    const release = await next;
    expect(release).toBeDefined();
    release?.();
  });

  test("CLI required-tool completion returns its own answer live and after recovery", async () => {
    const h = await createStack();
    const cli = await h.sendCli("reported");
    const messageId = await cli.dispatched;
    const stopCause = { kind: "required-tool" } as const;
    await h.endStream("report", stopCause);
    const saved = await fixture.historyService.appendToHistory(
      workspaceId,
      createMuxMessage(messageId, "assistant", "report", { stopCause })
    );
    expect(saved.success).toBe(true);
    const recovered = await readCliAnswer(fixture, cli.input, cli.origin, messageId);
    expect({ live: await cli.finished, recovered }).toMatchObject({
      live: { state: "completed", answer: "report" },
      recovered: "report",
    });
  });

  test("a turn that a crash cut off has no answer to recover", async () => {
    const h = await createStack();
    const cli = await h.sendCli("crashed");
    const messageId = await cli.dispatched;
    const placeholder = createMuxMessage(messageId, "assistant", "");
    expect(placeholder.parts).toEqual([]);
    const saved = await fixture.historyService.appendToHistory(workspaceId, placeholder);
    expect(saved.success).toBe(true);
    expect(await readCliAnswer(fixture, cli.input, cli.origin, messageId)).toBeUndefined();
  });

  test.each([
    [{ kind: "queued-input", entryId: "next" }, "superseded"],
    [{ kind: "step-limit" }, "failed"],
  ] as const)("CLI stop %j does not expose an incomplete answer", async (stopCause, state) => {
    const h = await createStack();
    const cli = await h.sendCli("interrupted");
    const messageId = await cli.dispatched;
    await h.endStream("partial", stopCause);
    expect(await cli.finished).toMatchObject({ state });
    const saved = await fixture.historyService.appendToHistory(
      workspaceId,
      createMuxMessage(messageId, "assistant", "partial", { stopCause })
    );
    expect(saved.success).toBe(true);
    expect(await readCliAnswer(fixture, cli.input, cli.origin, messageId)).toBeUndefined();
  });

  test("a CLI send survives composer edit, then Stop cancels it without holding it as a draft", async () => {
    const h = await createStack();
    await h.startBusyTurn("busy");
    const cli = await h.sendCli("queued");
    expect(await h.workspaceService.sendMessage(workspaceId, "edit me", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(h.workspaceService.clearQueue(workspaceId, { composerOnly: true }).success).toBe(true);
    expect(h.session.getPendingSendIds()).toEqual(new Set([cliSendId("queued", cli.origin)]));
    expect(await h.workspaceService.sendMessage(workspaceId, "keep me", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect((await h.workspaceService.interruptStream(workspaceId)).success).toBe(true);
    expect(await cli.finished).toMatchObject({ state: "stopped" });
    expect(cli.finish).toHaveBeenCalledTimes(1);
    expect(h.session.getHeldInputs().map((input) => input.send.message)).toEqual(["keep me"]);
    expect(
      h.host
        .chatEvents(workspaceId)
        .filter((event) => event.type === "restore-to-input")
        .map((event) => event.text)
    ).toEqual(["keep me"]);
  });

  test("composer Send now runs the draft ahead of the CLI request without withdrawing it", async () => {
    const h = await createStack();
    await h.startBusyTurn("busy");
    const cli = await h.sendCli("later");
    expect(await h.workspaceService.sendMessage(workspaceId, "send now", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(
      (await h.workspaceService.interruptStream(workspaceId, { sendQueuedImmediately: true }))
        .success
    ).toBe(true);
    await h.until(() => h.streamCalls() === 2, "the visible draft to run");
    expect((await h.userRows()).map((row) => row.text)).toEqual(["busy", "send now"]);
    await h.endStream();
    expect(await Promise.race([cli.dispatched, cli.finished])).toBe("assistant-3");
    await h.endStream("answer");
    expect(await cli.finished).toMatchObject({ state: "completed", answer: "answer" });
  });

  test("queued CLI preparation failure settles its own receipt", async () => {
    const h = await createStack();
    await h.startBusyTurn("busy");
    const cli = await h.sendCli("rejected");
    h.startPlan.push("fail");
    await h.endStream();
    expect(await cli.finished).toMatchObject({ state: "failed", requestId: "rejected" });
    expect(h.session.getHeldInputs()).toEqual([]);
  });

  test.each(["tool-end", "turn-end"] as const)(
    "a busy recipient applies its %s setting to CLI messages",
    async (mode) => {
      const h = await createStack();
      await h.startBusyTurn("busy");
      expect(await h.workspaceService.setAgentMessageDispatchMode(workspaceId, mode)).toEqual(
        Ok(undefined)
      );
      const cli = await h.sendCli("peer", {
        kind: "workspace",
        workspaceId: "elsewhere",
        generation: "one",
      });
      expect(cli.state).toBe("queued");
      expect(h.session.hasQueuedMessages("tool-end")).toBe(mode === "tool-end");
      await h.endStream();
      await cli.dispatched;
      await h.endStream("reply");
      expect(await cli.finished).toMatchObject({ state: "completed", answer: "reply" });
    }
  );

  test("workspace CLI bytes only reach a synthetic assistant payload, with an origin-scoped trigger ID", async () => {
    const h = await createStack();
    await h.startBusyTurn("busy");
    const origin = { kind: "workspace" as const, workspaceId: "elsewhere", generation: "one" };
    const cli = await h.sendCli("from-agent", origin);
    await h.endStream();
    await cli.dispatched;
    const rows = await fixture.historyService.getHistoryFromLatestBoundary(workspaceId);
    if (!rows.success) throw new Error(rows.error);
    const payload = rows.data.flatMap((row) => getAuthenticAgentPeerPayload(row)?.envelope ?? []);
    expect(payload).toMatchObject([{ message: cli.input.message, from: origin.workspaceId }]);
    const trigger = rows.data.at(-1);
    const sendId = cliSendId(cli.input.requestId, origin);
    expect(trigger).toMatchObject({
      role: "user",
      metadata: { synthetic: true, sendIds: [sendId] },
    });
    expect(JSON.stringify(trigger?.parts)).not.toContain(cli.input.message);
    expect(sendId).not.toBe(cliSendId(cli.input.requestId, { ...origin, generation: "two" }));
    await h.endStream("reply to peer");
    expect(await cli.finished).toMatchObject({ state: "completed", answer: "reply to peer" });
  });

  // A held input re-sent is a new manual send: its turn is a launch, so the automatic sends after
  // it run within its agent's tools, not the previous launch's (launchToolPolicy.ts).
  test("a held input re-sent launches its turn", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    expect(await h.workspaceService.sendMessage(workspaceId, "follow-up", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(await h.workspaceService.interruptStream(workspaceId)).toMatchObject({ success: true });
    await h.until(() => h.session.getHeldInputs().length === 1, "Stop to hold the queued send");
    const held = h.session.getHeldInputs()[0];
    await h.until(() => !h.session.isBusy(), "the stopped turn to settle");
    expect(await h.workspaceService.sendHeldInput(workspaceId, held.id)).toEqual(Ok(undefined));
    expect(await h.launchRows()).toEqual(["follow-up"]);
  });

  test("a held Retry whose first try left a durable row then failed finds it, adds no row, and drops the entry (ID-less client)", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    // The client sends no id: the backend mints one, and the queued entry keeps it.
    expect(await h.workspaceService.sendMessage(workspaceId, "follow-up", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(await h.workspaceService.interruptStream(workspaceId)).toMatchObject({ success: true });
    await h.until(() => h.session.getHeldInputs().length === 1, "Stop to hold the queued send");
    const held = h.session.getHeldInputs()[0];
    const mintedId = held.send.sendIdentities?.[0]?.id;
    if (mintedId === undefined) throw new Error("the held send keeps its minted id");
    expect(mintedId.startsWith(MINTED_SEND_ID_PREFIX)).toBe(true);
    // Held input can be re-sent after a publication, so its ids are always read back.
    expect(held.send.sendIdentities?.[0]?.unpublished).toBeUndefined();

    await h.until(() => !h.session.isBusy(), "the stopped turn to settle");
    // The re-send's row becomes durable, then its stream start fails: Err, entry kept.
    h.startPlan.push("fail");
    const failed = await h.workspaceService.sendHeldInput(workspaceId, held.id);
    expect(failed.success).toBe(false);
    expect(h.session.getHeldInputs().map((entry) => entry.id)).toEqual([held.id]);
    expect((await h.userRows()).filter((row) => row.text === "follow-up")).toEqual([
      { text: "follow-up", sendIds: [mintedId] },
    ]);

    // Retry: already accepted. No second row, no stream, and the held entry is gone.
    const calls = h.streamCalls();
    expect(await h.workspaceService.sendHeldInput(workspaceId, held.id)).toEqual(Ok(undefined));
    expect(h.session.getHeldInputs()).toEqual([]);
    expect(h.streamCalls()).toBe(calls);
    expect((await h.userRows()).filter((row) => row.text === "follow-up")).toHaveLength(1);
  });

  test("under the lock: a held Retry whose lookup answered 'not on a row' still adds no second row", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    expect(await h.workspaceService.sendMessage(workspaceId, "follow-up", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(await h.workspaceService.interruptStream(workspaceId)).toMatchObject({ success: true });
    await h.until(() => h.session.getHeldInputs().length === 1, "Stop to hold the queued send");
    const held = h.session.getHeldInputs()[0];
    await h.until(() => !h.session.isBusy(), "the stopped turn to settle");
    h.startPlan.push("fail");
    expect((await h.workspaceService.sendHeldInput(workspaceId, held.id)).success).toBe(false);

    // A stale negative answer (as if read before the first try's row landed) must not authorize
    // a second append: the publication reads history again under the write lock.
    const lookup = spyOn(fixture.historyService, "decideSendIds").mockResolvedValueOnce(
      Ok({ kind: "append" })
    );
    const calls = h.streamCalls();
    expect(await h.workspaceService.sendHeldInput(workspaceId, held.id)).toEqual(Ok(undefined));
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(h.session.getHeldInputs()).toEqual([]);
    expect(h.streamCalls()).toBe(calls);
    expect((await h.userRows()).filter((row) => row.text === "follow-up")).toHaveLength(1);
  });

  test("a client id may not use the backend's minted prefix", () => {
    expect(SendMessageOptionsSchema.safeParse({ ...sendOptions, sendId: "client-1" }).success).toBe(
      true
    );
    expect(
      SendMessageOptionsSchema.safeParse({ ...sendOptions, sendId: `${MINTED_SEND_ID_PREFIX}x` })
        .success
    ).toBe(false);
  });

  test("a client retry under its id adds no row; the same id with another payload is a conflict", async () => {
    const h = await createStack();
    const send = (text: string) =>
      h.workspaceService.sendMessage(workspaceId, text, { ...sendOptions, sendId: "client-1" });
    h.startPlan.push("fail");
    expect((await send("hello")).success).toBe(false);
    const calls = h.streamCalls();
    expect(await send("hello")).toEqual(Ok(undefined));
    expect(h.streamCalls()).toBe(calls);
    expect(await send("changed")).toEqual(Err({ type: "unknown", raw: SEND_ID_CONFLICT_MESSAGE }));
    expect(await h.userRows()).toEqual([{ text: "hello", sendIds: ["client-1"] }]);
  });

  test("concurrent sends of one id run the prompt hooks once", async () => {
    // Codex PRRT_kwDOPxxmWM6rZqyr: a client retry that races its original passed the accepted-row
    // check before either was accepted, so the hooks' side effects (logs, notices) ran twice.
    const h = await createStack();
    let hookCalls = 0;
    const release = Promise.withResolvers<void>();
    const unregister = eventSpine.useBefore(
      "message.send",
      async () => {
        hookCalls++;
        await release.promise;
      },
      { workspaceId }
    );
    try {
      const send = () =>
        h.workspaceService.sendMessage(workspaceId, "hello", { ...sendOptions, sendId: "race-1" });
      // Both in one tick: neither is busy-queued behind the other.
      const first = send();
      const retry = send();
      await h.until(() => hookCalls >= 1, "a send to reach the hooks");
      release.resolve();
      expect(await first).toEqual(Ok(undefined));
      expect(await retry).toEqual(Ok(undefined));
      // The retry was queued behind the first send: end that turn and let the queue dispatch it
      // (Codex PRRT_kwDOPxxmWM6s4Eb5), so a hook run at dispatch would show here.
      await h.until(() => h.streamCalls() === 1, "the first send to stream");
      await h.endStream();
      await h.until(
        () => !h.session.isBusy() && !h.session.hasQueuedMessages(),
        "the queued retry to dispatch"
      );
      expect(hookCalls).toBe(1);
      expect(h.streamCalls()).toBe(1);
      expect(await h.userRows()).toEqual([{ text: "hello", sendIds: ["race-1"] }]);
    } finally {
      unregister();
    }
  });

  test("a queued batch whose id another backend accepted meanwhile is refused whole and held with every id", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    for (const [sendId, text] of [
      ["b1", "one"],
      ["b2", "two"],
    ]) {
      expect(
        await h.workspaceService.sendMessage(workspaceId, text, { ...sendOptions, sendId })
      ).toEqual(Ok(undefined));
    }
    // Another backend on the same session dir accepts b2 (same payload) while the batch waits.
    await acceptElsewhere("b2", "two");

    await h.endStream();
    await h.until(() => h.session.getHeldInputs().length === 1, "the refused batch to be held");
    const held = h.session.getHeldInputs()[0];
    expect(held.send.sendIdentities?.map((entry) => entry.id)).toEqual(["b1", "b2"]);
    expect(held.send.message).toBe("one\ntwo");
    // No partial row: "one" is not sent without its batch, and "two" is not sent twice.
    expect((await h.userRows()).map((row) => row.text)).toEqual(["first", "two"]);
    expect(h.streamCalls()).toBe(1);

    // A Retry of the held batch is refused the same way: nothing is duplicated, the entry stays.
    await h.until(() => !h.session.isBusy(), "the refused dispatch to settle");
    expect(await h.workspaceService.sendHeldInput(workspaceId, held.id)).toEqual(
      Err({ type: "unknown", raw: SEND_ID_PARTLY_ACCEPTED_MESSAGE })
    );
    expect(h.session.getHeldInputs().map((entry) => entry.id)).toEqual([held.id]);
    expect((await h.userRows()).map((row) => row.text)).toEqual(["first", "two"]);
  });

  test("a queued /compact accepted elsewhere is never sent again, and the send typed behind it runs as its own turn", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    const compactMetadata = { type: "compaction-request", rawCommand: "/compact", parsed: {} };
    expect(
      await h.workspaceService.sendMessage(workspaceId, "/compact", {
        ...sendOptions,
        sendId: "c1",
        muxMetadata: compactMetadata,
      })
    ).toEqual(Ok(undefined));
    expect(
      await h.workspaceService.sendMessage(workspaceId, "follow-up", {
        ...sendOptions,
        sendId: "c2",
      })
    ).toEqual(Ok(undefined));
    const other = new HistoryService(fixture.config);
    const capture = await other.captureCompactionReplacement(workspaceId);
    if (!capture.success) throw new Error(capture.error);
    await other.acceptCompactionReplacement(
      workspaceId,
      capture.data,
      { kind: "append", messages: [createMuxMessage("elsewhere-c1", "user", "/compact")] },
      {
        isCurrent: () => true,
        onCommitted: () => undefined,
        sendIds: {
          identities: [
            {
              id: "c1",
              digest: computeSendDigest({ message: "/compact", muxMetadata: compactMetadata }),
            },
          ],
          onDecision: () => undefined,
        },
      }
    );
    await h.endStream();
    // The follow-up is its own queued turn, not part of the compaction request, and the
    // /compact's accepted id covers its queued copy.
    await h.until(() => h.streamCalls() === 2, "the follow-up to dispatch");
    expect(h.session.getHeldInputs()).toEqual([]);
    expect(await h.userRows()).toEqual([
      { text: "first", sendIds: [expect.any(String)] },
      { text: "/compact", sendIds: ["c1"] },
      { text: "follow-up", sendIds: ["c2"] },
    ]);
  });

  test("a client id repeated while queued is queued once; under another payload it is held as a conflict", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    const send = (text: string, sendId: string) =>
      h.workspaceService.sendMessage(workspaceId, text, { ...sendOptions, sendId });
    expect(await send("one", "q1")).toEqual(Ok(undefined));
    // The same send again (a client retry): the queued copy covers it.
    expect(await send("one", "q1")).toEqual(Ok(undefined));
    expect(await send("two", "q2")).toEqual(Ok(undefined));
    // The same id with another payload is never batched with the first copy.
    expect(await send("changed", "q1")).toEqual(Ok(undefined));
    await h.endStream();
    await h.until(() => h.streamCalls() === 2, "the first batch to dispatch");
    await h.endStream();
    await h.until(() => h.session.getHeldInputs().length === 1, "the conflicting copy to be held");
    expect(h.streamCalls()).toBe(2);
    expect(h.session.getHeldInputs()[0].send.message).toBe("changed");
    expect(await h.userRows()).toEqual([
      { text: "first", sendIds: [expect.any(String)] },
      { text: "one\ntwo", sendIds: ["q1", "q2"] },
    ]);
  });

  test("a held Retry while busy is queued on its own, never batched with later input", async () => {
    const h = await createStack();
    await h.startBusyTurn("first");
    expect(await h.workspaceService.sendMessage(workspaceId, "held", sendOptions)).toEqual(
      Ok(undefined)
    );
    expect(await h.workspaceService.interruptStream(workspaceId)).toMatchObject({ success: true });
    await h.until(() => h.session.getHeldInputs().length === 1, "Stop to hold the queued send");
    const held = h.session.getHeldInputs()[0];
    await h.until(() => !h.session.isBusy(), "the stopped turn to settle");

    await h.startBusyTurn("second");
    expect(await h.workspaceService.sendHeldInput(workspaceId, held.id)).toEqual(Ok(undefined));
    expect(await h.workspaceService.sendMessage(workspaceId, "later", sendOptions)).toEqual(
      Ok(undefined)
    );
    await h.endStream();
    await h.until(() => h.streamCalls() === 3, "the held re-send to dispatch");
    await h.endStream();
    await h.until(() => h.streamCalls() === 4, "the later send to dispatch");
    expect((await h.userRows()).map((row) => row.text)).toEqual([
      "first",
      "second",
      "held",
      "later",
    ]);
  });

  // Task launch briefs: an automatic send carries only the ids its
  // caller supplies, and its row keeps them, also when the send returns Err after that row became
  // durable. Only that row tells the launch's caller the brief reached history.
  test("an automatic send stamps the ids its caller supplies, also when it fails after its row is durable", async () => {
    const h = await createStack();
    const sendId = `${MINTED_SEND_ID_PREFIX}task-brief`;

    // The row becomes durable, then the stream start fails: Err, and the row stays.
    h.startPlan.push("fail");
    const failed = await h.workspaceService.sendMessage(workspaceId, "the brief", sendOptions, {
      acceptanceOrigin: "automatic",
      agentInitiated: true,
      sendIdentities: [
        { id: sendId, digest: computeSendDigest({ message: "the brief" }), unpublished: true },
      ],
    });
    expect(failed.success).toBe(false);
    expect(await h.userRows()).toEqual([{ text: "the brief", sendIds: [sendId] }]);

    // Without caller ids an automatic send gets none: nothing is minted for it.
    await h.until(() => !h.session.isBusy(), "the failed send to settle");
    expect(
      await h.workspaceService.sendMessage(workspaceId, "wake", sendOptions, {
        acceptanceOrigin: "automatic",
        agentInitiated: true,
      })
    ).toEqual(Ok(undefined));
    await h.until(() => h.streamCalls() === 2, "the wake to stream");
    expect((await h.userRows()).at(-1)).toEqual({ text: "wake", sendIds: undefined });
  });

  /** Hold every manual publication at its entry until `release` (before the history lock). */
  function gatePublications() {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const original = fixture.historyService.acceptCompactionReplacement.bind(
      fixture.historyService
    );
    const spy = spyOn(fixture.historyService, "acceptCompactionReplacement").mockImplementation(
      async (...args) => {
        reached.resolve();
        await gate.promise;
        return original(...args);
      }
    );
    return {
      reached: reached.promise,
      release: () => {
        gate.resolve();
        spy.mockRestore();
      },
    };
  }

  const statusesOf = (
    answer: Awaited<ReturnType<WorkspaceService["getSendStatus"]>>
  ): Record<string, string> => {
    if (!answer.success) throw new Error(answer.error);
    return Object.fromEntries(answer.data.statuses.map((entry) => [entry.sendId, entry.status]));
  };

  test("lookups: accepted on its row, pending while queued or held, otherwise not accepted and a late arrival is refused", async () => {
    const h = await createStack();
    const send = (text: string, sendId: string) =>
      h.workspaceService.sendMessage(workspaceId, text, { ...sendOptions, sendId });
    expect(await send("on a row", "s-row")).toEqual(Ok(undefined));
    await h.until(() => h.streamCalls() === 1, "the first send to stream");
    expect(await send("queued", "s-queued")).toEqual(Ok(undefined));
    const lookup = (ids: string[], receiverId?: string) =>
      h.workspaceService.getSendStatus(workspaceId, ids, receiverId);

    const first = await lookup(["s-row", "s-queued", "s-none", "__proto__"]);
    // Compared as a list: an object literal cannot hold an own "__proto__" key.
    expect(first.success && first.data.statuses).toEqual([
      { sendId: "s-row", status: "accepted" },
      { sendId: "s-queued", status: "pending" },
      { sendId: "s-none", status: "not-accepted" },
      { sendId: "__proto__", status: "not-accepted" },
    ]);
    // The answer survives the RPC's own output validation, "__proto__" included.
    const parsed = schemas.workspace.getSendStatus.output.parse(first);
    expect(parsed.success && parsed.data.statuses.map((entry) => entry.sendId)).toEqual([
      "s-row",
      "s-queued",
      "s-none",
      "__proto__",
    ]);
    // Late arrivals of ids answered "not accepted" are refused: the client shows them again.
    for (const id of ["s-none", "__proto__"]) {
      expect(await send("late", id)).toEqual(
        Err({ type: "unknown", raw: SEND_ID_REFUSED_MESSAGE })
      );
    }

    // Held input is still pending here.
    expect(await h.workspaceService.interruptStream(workspaceId)).toMatchObject({ success: true });
    await h.until(() => h.session.getHeldInputs().length === 1, "Stop to hold the queued send");
    expect(statusesOf(await lookup(["s-queued"]))).toEqual({ "s-queued": "pending" });
    expect((await h.userRows()).map((row) => row.text)).toEqual(["on a row"]);
  });

  test("lookups name this receiver; another receiver's unknown id is not remembered as refused", async () => {
    const h = await createStack();
    const empty = await h.workspaceService.getSendStatus(workspaceId, []);
    if (!empty.success) throw new Error(empty.error);
    expect(empty.data.statuses).toEqual([]);
    const receiverId = empty.data.receiverId;
    // Asked about a send that another process received: unknown, never a rejection.
    expect(
      statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-other"], "other-process"))
    ).toEqual({ "s-other": "unknown" });
    expect(
      await h.workspaceService.sendMessage(workspaceId, "retried here", {
        ...sendOptions,
        sendId: "s-other",
      })
    ).toEqual(Ok(undefined));
    expect(
      statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-other"], receiverId))
    ).toEqual({ "s-other": "accepted" });
  });

  test("a send still running, or dispatched from the queue but not yet published, is pending, never not-accepted", async () => {
    const h = await createStack();
    // In WorkspaceService's preflight, before the session has seen it.
    const preflight = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    const capture = fixture.historyService.captureCompactionReplacement.bind(
      fixture.historyService
    );
    const captureSpy = spyOn(
      fixture.historyService,
      "captureCompactionReplacement"
    ).mockImplementationOnce(async (...args) => {
      preflightReached.resolve();
      await preflight.promise;
      return capture(...args);
    });
    const early = h.workspaceService.sendMessage(workspaceId, "early", {
      ...sendOptions,
      sendId: "s-early",
    });
    await preflightReached.promise;
    expect(statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-early"]))).toEqual({
      "s-early": "pending",
    });
    preflight.resolve();
    expect(await early).toEqual(Ok(undefined));
    captureSpy.mockRestore();
    await h.until(() => h.streamCalls() === 1, "the early send to stream");
    await h.endStream();
    // Direct send, held before its publication: the WorkspaceService call is still running.
    let gate = gatePublications();
    const direct = h.workspaceService.sendMessage(workspaceId, "direct", {
      ...sendOptions,
      sendId: "s-direct",
    });
    await gate.reached;
    expect(statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-direct"]))).toEqual({
      "s-direct": "pending",
    });
    gate.release();
    expect(await direct).toEqual(Ok(undefined));
    expect(statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-direct"]))).toEqual({
      "s-direct": "accepted",
    });

    // Queued, then dispatched by the drain (no WorkspaceService call running any more).
    expect(
      await h.workspaceService.sendMessage(workspaceId, "queued", {
        ...sendOptions,
        sendId: "s-dispatch",
      })
    ).toEqual(Ok(undefined));
    gate = gatePublications();
    await h.endStream();
    await gate.reached;
    expect(statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-dispatch"]))).toEqual(
      { "s-dispatch": "pending" }
    );
    gate.release();
    await h.until(() => h.streamCalls() === 3, "the queued send to stream");
    expect(statusesOf(await h.workspaceService.getSendStatus(workspaceId, ["s-dispatch"]))).toEqual(
      { "s-dispatch": "accepted" }
    );
  });

  test("a line that proves nothing (torn, unreadable, digestless) is never reported accepted", async () => {
    const h = await createStack();
    const chat = path.join(fixture.config.sessionsDir, workspaceId, "chat.jsonl");
    await fsPromises.mkdir(path.dirname(chat), { recursive: true });
    await fsPromises.appendFile(
      chat,
      [
        JSON.stringify({ id: "noparts", role: "user", metadata: { sendIds: ["s-noparts"] } }),
        JSON.stringify({
          ...createMuxMessage("nodigest", "user", "x"),
          metadata: { sendIds: ["s-nodigest"] },
        }),
        '{"id":"torn","role":"user","metadata":{"sendIds":["s-torn"]',
      ].join("\n")
    );
    expect(
      statusesOf(
        await h.workspaceService.getSendStatus(workspaceId, ["s-noparts", "s-nodigest", "s-torn"])
      )
    ).toEqual({
      "s-noparts": "not-accepted",
      "s-nodigest": "not-accepted",
      "s-torn": "not-accepted",
    });
  });
});
