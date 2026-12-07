/**
 * Deterministic regression tests for ordering and promotion violations in the message queue.
 * Each test states the correct contract that the pre-fix behaviour broke.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { createAgentSessionHarness } from "./agentSession.testHarness";
import { MessageQueue } from "./messageQueue";
import { saveWorkspaces } from "./taskService.testHarness";
import type { QueuedDispatchDecision } from "./taskWorkspaceSeam";
import { makeAgentTaskIntegrationFake } from "./taskWorkspaceSeam.testUtils";
import { waitForCondition } from "./testDispatchHelpers";
import { createWorkspaceServiceHarness } from "./workspaceService.testHarness";

const TEST_MODEL = "anthropic:claude-sonnet-4-5";
const options: SendMessageOptions = { model: TEST_MODEL, agentId: "exec" };
// Background sends (peer messages, monitor wakes, sub-agent reports) are hidden and sealed.
const hidden = { synthetic: true, agentInitiated: true, sealed: true };

describe("promoteAheadOfHiddenTurnEnd: hidden entries never block a promoted entry", () => {
  // The promotion used to stop at the first tool-end predecessor, assuming it would cut the
  // stream anyway. A hidden tool-end entry that itself sits behind a hidden turn-end entry cuts
  // nothing, so the promoted report waited for the turn to end.
  test("a promoted tool-end report cuts past a hidden tool-end entry stuck behind a hidden turn-end entry", () => {
    const queue = new MessageQueue();
    queue.add("peer message", { ...options, queueDispatchMode: "turn-end" }, hidden);
    queue.add("bash monitor wake", { ...options, queueDispatchMode: "tool-end" }, hidden);
    queue.add(
      "progress report",
      { ...options, queueDispatchMode: "tool-end" },
      { ...hidden, promoteAheadOfHiddenTurnEnd: true }
    );

    expect(queue.getNextDispatchableMode()).toBe("tool-end");
    expect(queue.getMessages()).toEqual(["progress report", "peer message", "bash monitor wake"]);
  });

  // Same gap through a withdrawn entry: an aborted tool-end entry used to stop the promotion,
  // although nextDispatchableEntry skips it.
  test("a withdrawn tool-end entry does not stop the promotion", () => {
    const queue = new MessageQueue();
    const withdrawn = new AbortController();
    queue.add("peer message", { ...options, queueDispatchMode: "turn-end" }, hidden);
    queue.add(
      "bash monitor wake",
      { ...options, queueDispatchMode: "tool-end" },
      { ...hidden, cancelSignal: withdrawn.signal }
    );
    withdrawn.abort();
    queue.add(
      "progress report",
      { ...options, queueDispatchMode: "tool-end" },
      { ...hidden, promoteAheadOfHiddenTurnEnd: true }
    );

    expect(queue.getNextDispatchableMode()).toBe("tool-end");
  });
});

describe("removeByDedupeKeyPrefix", () => {
  // Removal used to pair messages[i] with [...dedupeKeys][i], which holds only when every add in
  // the entry carried a key. Then it removed only the keyed text from a mixed entry and kept the
  // send's attachments, reviews and options. A keyed add now owns its entry.
  const background = { synthetic: true, agentInitiated: true };
  test("removes the keyed message, not an unkeyed one batched before it", () => {
    const queue = new MessageQueue();
    queue.add("unkeyed", options, background);
    queue.addOnce("keyed", options, "agent-report:child:call-1", background);

    queue.removeByDedupeKeyPrefix("agent-report:child:");

    expect(queue.getMessages()).toEqual(["unkeyed"]);
  });

  test("takes the keyed send's attachment and options with its text", () => {
    const file = { url: "data:image/png;base64,a", mediaType: "image/png" };
    const queue = new MessageQueue();
    queue.addOnce(
      "keyed",
      { model: "anthropic:claude-opus-4-1", agentId: "exec", fileParts: [file] },
      "agent-report:child:call-1",
      background
    );
    queue.add("unkeyed", options, background);

    expect(queue.removeByDedupeKeyPrefix("agent-report:child:").removedCount).toBe(1);

    const dispatched = queue.dequeueNext();
    expect(dispatched.message).toBe("unkeyed");
    expect(dispatched.options?.model).toBe(TEST_MODEL);
    expect(dispatched.options?.fileParts).toBeUndefined();
    expect(queue.isEmpty()).toBe(true);
  });
});

describe("display-metadata sends own their turn", () => {
  // A batch keeps its first send's metadata and its latest send's options. A model one-shot, a
  // workflow result or a question answer batched with a typed send therefore ran the turn on the
  // other send's model, showed one send's command for both texts, or dropped the answer.
  const ONE_SHOT_MODEL = "anthropic:claude-opus-4-1";
  const oneShot: SendMessageOptions = {
    model: ONE_SHOT_MODEL,
    agentId: "exec",
    thinkingLevel: "high",
    muxMetadata: {
      type: "normal",
      rawCommand: "/opus+high first",
      commandPrefix: "/opus+high",
      requestedModel: ONE_SHOT_MODEL,
    },
  };
  const typed: SendMessageOptions = { ...options, muxMetadata: { type: "normal" } };
  const answer: MuxMessageMetadata = {
    type: "normal",
    askUserQuestionAnswer: { toolCallId: "call-1", answers: { "Ship it?": "yes" } },
  };
  const workflowResult: MuxMessageMetadata = {
    type: "workflow-result",
    rawCommand: "/wf",
    runId: "run-1",
  };

  test.each([
    ["a one-shot first", oneShot, typed],
    ["a one-shot last", typed, oneShot],
    ["an answer last", typed, { ...options, muxMetadata: answer }],
    ["a workflow result first", { ...options, muxMetadata: workflowResult }, typed],
  ])("%s: each send dispatches alone with its own options and metadata", (_name, a, b) => {
    const queue = new MessageQueue();
    queue.add("first", a);
    queue.add("second", b);

    for (const [message, sent] of [
      ["first", a],
      ["second", b],
    ] as const) {
      const dispatched = queue.dequeueNext();
      expect(dispatched.message).toBe(message);
      expect(dispatched.options?.model).toBe(sent.model);
      expect(dispatched.options?.muxMetadata).toEqual(sent.muxMetadata);
    }
    expect(queue.isEmpty()).toBe(true);
  });

  // Stop restored only the text, so the re-send ran on the default model.
  test("Stop gives back a queued one-shot as its typed command", () => {
    const queue = new MessageQueue();
    queue.add("first", oneShot);

    expect(queue.getInputForRestore()?.text).toBe("/opus+high first");
    expect(queue.getInputsForRestore().map((input) => input.text)).toEqual(["/opus+high first"]);
  });
});

describe("sends to an idle session holding queued work keep user order", () => {
  /**
   * A real session behind WorkspaceService.sendMessage whose queue head answers the report
   * decision with `decision.current`. It holds at the drain of the turn that just ended, which
   * leaves the session idle with that entry queued. Every turn completes at once, so a queued
   * entry's terminal drain runs after each turn.
   */
  async function createIdleSessionWithHeldEntry(
    workspaceId: string,
    heldEntry: { message: string; internal: { synthetic?: boolean; agentInitiated?: boolean } },
    heldOptions: SendMessageOptions = options
  ) {
    const ws = await createWorkspaceServiceHarness();
    await saveWorkspaces(ws.config, "/tmp/test/project", [
      { id: workspaceId, path: "/tmp/test/workspace", name: "workspace" },
    ]);
    // The workspace's stop latch (TaskService.isWorkspaceStopInProgress), seen by the service
    // and the session alike.
    const stop = { latched: false };
    ws.service.setAgentTaskIntegration(
      makeAgentTaskIntegrationFake({ isWorkspaceStopInProgress: () => stop.latched })
    );
    // Keep sendMessage's fire-and-forget recency write off disk instead of racing cleanup.
    spyOn(ws.extensionMetadata, "updateRecency").mockImplementation((_workspaceId, recency) =>
      Promise.resolve({
        recency: recency ?? Date.now(),
        streaming: false,
        lastModel: null,
        lastThinkingLevel: null,
      })
    );
    const h = await createAgentSessionHarness({
      workspaceId,
      config: ws.config,
      historyService: ws.historyService,
      isStopInProgress: () => stop.latched,
      aiServiceOverrides: {
        streamMessage: () =>
          Promise.resolve(
            Ok({
              messageId: "assistant",
              completion: Promise.resolve({
                status: "completed" as const,
                streamEnd: {
                  type: "stream-end" as const,
                  workspaceId,
                  parts: [],
                  metadata: { model: TEST_MODEL },
                },
              }),
            })
          ),
      },
    });
    ws.service.registerSession(workspaceId, h.session);
    const decision: { current: QueuedDispatchDecision } = { current: "hold" };
    h.session.queueMessage(heldEntry.message, heldOptions, {
      acceptanceOrigin: "manual",
      ...heldEntry.internal,
      turnAdmission: {
        admissionStale: () => false,
        onEnqueued: () => undefined,
        onAdmitted: () => undefined,
        onDisposed: () => undefined,
        resolveDispatch: () => decision.current,
      },
    });
    h.session.sendQueuedMessages("terminal");
    await h.session.waitForIdle();
    expect(h.session.isBusy()).toBe(false);

    const readUserTexts = async (): Promise<string[]> => {
      const history = await h.historyService.getHistoryFromLatestBoundary(workspaceId);
      expect(history.success).toBe(true);
      return history.success
        ? history.data
            .filter((row) => row.role === "user")
            .map((row) => row.parts.map((part) => (part.type === "text" ? part.text : "")).join(""))
        : [];
    };
    const cleanup = async () => {
      await h.session.dispose();
      await h.cleanup();
      await ws.cleanup();
    };
    /** Whether a user message survives a queue clear: in history, or held for the composer. */
    const retained = async (text: string): Promise<boolean> =>
      (await readUserTexts()).includes(text) ||
      h.session.getHeldInputs().some((held) => held.send.message === text);
    return { ws, h, stop, decision, readUserTexts, retained, cleanup };
  }

  // A report-decision hold (TurnAdmissionToken.resolveDispatch) leaves the session idle with the
  // user's queued input in place. WorkspaceService.sendMessage used to queue only while isBusy(),
  // so the user's NEXT message went straight to AgentSession.sendMessage and ran before the
  // earlier queued one.
  test("a later user message never starts a turn before an earlier queued one", async () => {
    const workspaceId = "repro-mq-user-order";
    const { ws, h, decision, readUserTexts, cleanup } = await createIdleSessionWithHeldEntry(
      workspaceId,
      { message: "first", internal: {} }
    );
    try {
      expect((await ws.service.sendMessage(workspaceId, "second", options)).success).toBe(true);
      await h.session.waitForIdle();
      expect(h.session.hasQueuedMessages()).toBe(true); // "second" queued behind the held "first"
      decision.current = "proceed";
      h.session.drainQueuedMessagesIfIdle(); // TaskService re-runs the drain once it decides
      // The turn "first" started ends; its terminal drain dispatches "second".
      await waitForCondition(async () => (await readUserTexts()).length >= 2, {
        timeoutMs: 10_000,
      });
      expect(await readUserTexts()).toEqual(["first", "second"]);
    } finally {
      await cleanup();
    }
  }, 30_000);

  // Queueing on an idle session must not strand the new entry. A promoted wake yields to
  // preflight sends, so its service call has no disposal drain; it overtakes the held hidden
  // turn-end entry and must start now, not when the unrelated decision resolves.
  test("a promoted wake queued ahead of a held hidden entry starts without waiting", async () => {
    const workspaceId = "repro-mq-idle-drain";
    const { ws, h, readUserTexts, cleanup } = await createIdleSessionWithHeldEntry(
      workspaceId,
      { message: "held peer message", internal: hidden },
      { ...options, queueDispatchMode: "turn-end" }
    );
    try {
      const sent = await ws.service.sendMessage(
        workspaceId,
        "progress report",
        { ...options, queueDispatchMode: "tool-end" },
        {
          synthetic: true,
          agentInitiated: true,
          promoteAheadOfHiddenTurnEnd: true,
          yieldToPreflightSends: true,
        }
      );
      expect(sent.success).toBe(true);
      await waitForCondition(async () => (await readUserTexts()).length >= 1, {
        timeoutMs: 10_000,
      });
      expect(await readUserTexts()).toEqual(["progress report"]);
      expect(h.session.hasQueuedMessages()).toBe(true); // the held entry still waits
    } finally {
      await cleanup();
    }
  }, 30_000);

  // A Stop cascade latches the workspace, then clears its queue once (TaskService
  // runWorkspaceStopCleanup, Phase B). A user send that passed sendMessage's entry barrier before
  // the latch and decides queue-or-send after it must not queue behind the held entry only to be
  // cleared: before such sends queued behind the held work, it went direct and the session
  // refused it visibly.
  test("a user send deciding during a Stop cascade is refused or retained, never dropped", async () => {
    const workspaceId = "repro-mq-stop-during-send";
    const { ws, stop, readUserTexts, retained, cleanup } = await createIdleSessionWithHeldEntry(
      workspaceId,
      { message: "first", internal: {} }
    );
    try {
      // Park the send in its preflight (after the entry barrier, before queue-or-send).
      let parked = false;
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      spyOn(
        ws.service as unknown as {
          maybePersistAISettingsFromOptions: (
            workspaceId: string,
            options: unknown
          ) => Promise<void>;
        },
        "maybePersistAISettingsFromOptions"
      ).mockImplementation(async () => {
        parked = true;
        await preflight;
      });
      const sending = ws.service.sendMessage(workspaceId, "second", options);
      await waitForCondition(() => parked);
      stop.latched = true; // Stop begins: epoch bump + latch
      releasePreflight();
      const result = await sending;
      ws.service.clearQueue(workspaceId, { preserveUserInput: true }); // the cascade's Phase B

      // An accepted send must survive the cascade; a refused one is the caller's to keep.
      expect(!result.success || (await retained("second"))).toBe(true);
      expect(await readUserTexts()).not.toContain("second"); // it never ran after the Stop
      // The enqueue point re-checks the latch, so the caller gets the explicit Stop refusal.
      expect(result.success).toBe(false);
    } finally {
      await cleanup();
    }
  }, 30_000);

  // Input queued before the Stop must not run after it, but it is still the user's: the cascade
  // hands it back (held input) instead of discarding it. Before such sends queued behind the
  // held work, this send started its turn directly, so its row was in history when the cascade
  // aborted that turn.
  test("a Stop cascade hands a queued user message back instead of dropping it", async () => {
    const workspaceId = "repro-mq-stop-after-queue";
    const { ws, h, stop, decision, readUserTexts, retained, cleanup } =
      await createIdleSessionWithHeldEntry(workspaceId, { message: "first", internal: {} });
    try {
      expect((await ws.service.sendMessage(workspaceId, "second", options)).success).toBe(true);
      expect(h.session.hasQueuedMessages()).toBe(true);
      stop.latched = true;
      ws.service.clearQueue(workspaceId, { preserveUserInput: true }); // the cascade's Phase B
      expect(await retained("second")).toBe(true);

      stop.latched = false;
      decision.current = "proceed";
      h.session.drainQueuedMessagesIfIdle();
      await h.session.waitForIdle();
      expect(await readUserTexts()).not.toContain("second"); // held input never runs by itself
    } finally {
      await cleanup();
    }
  }, 30_000);
});
