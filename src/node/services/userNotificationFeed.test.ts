import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AIService } from "./aiService";
import { askUserQuestionManager } from "./askUserQuestionManager";
import { MAX_USER_NOTIFICATIONS, UserNotificationFeed } from "./userNotificationFeed";
import {
  createMockAIService,
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

const ALL = ["needs_you", "finished", "failed"] as const;

describe("UserNotificationFeed", () => {
  const named = (id: string) => Promise.resolve({ title: `Chat ${id}`, notifyOnResponse: true });

  test("a client without a cursor starts at now, then gets each news once", async () => {
    const feed = new UserNotificationFeed(() => 5);
    feed.turnEnded("a", "finished", "old");
    const start = await feed.poll({ kinds: ALL }, named);
    expect(start.items).toEqual([]);

    feed.turnEnded("b", "failed", "Overloaded");
    const next = await feed.poll({ after: start.cursor, kinds: ALL }, named);
    expect(next.items).toEqual([
      { workspaceId: "b", kind: "failed", title: "Chat b", body: "Overloaded", at: 5 },
    ]);
    expect((await feed.poll({ after: next.cursor, kinds: ALL }, named)).items).toEqual([]);
  });

  test("a check without news looks no workspace up", async () => {
    const feed = new UserNotificationFeed(() => 0);
    feed.turnEnded("a", "finished", "done");
    const { cursor } = await feed.poll({ kinds: ALL }, named);
    const lookup = () => Promise.reject(new Error("looked up"));
    expect((await feed.poll({ after: cursor, kinds: ALL }, lookup)).items).toEqual([]);
  });

  test("a restarted server sends what it recorded since its start", async () => {
    const before = new UserNotificationFeed(() => 0);
    for (let i = 0; i < 5; i++) before.turnEnded("a", "finished", "x");
    const { cursor } = await before.poll({ kinds: ALL }, named);
    const after = new UserNotificationFeed(() => 0);
    after.turnEnded("b", "finished", "done");
    const { items } = await after.poll({ after: cursor, kinds: ALL }, named);
    expect(items.map((item) => item.workspaceId)).toEqual(["b"]);
  });

  test("a new question wins over its turn's end, and once known does not hide later turns", async () => {
    const feed = new UserNotificationFeed(() => 0);
    const start = await feed.poll({ kinds: ALL }, named);
    feed.turnStarted("a");
    feed.asked("a", "q", "Which one?");
    feed.turnEnded("a", "finished", "Asked you something");
    const first = await feed.poll({ after: start.cursor, kinds: ALL }, named);
    expect(first.items.map((item) => item.body)).toEqual(["Which one?"]);
    feed.turnStarted("a");
    feed.turnEnded("a", "failed", "Overloaded");
    const second = await feed.poll({ after: first.cursor, kinds: ALL }, named);
    expect(second.items.map((item) => item.body)).toEqual(["Overloaded"]);
  });

  test("an answered question and a chat that moved on are no news", async () => {
    const feed = new UserNotificationFeed(() => 0);
    const { cursor } = await feed.poll({ kinds: ALL }, named);
    feed.asked("a", "q", "Which one?");
    feed.answered("a", "q");
    feed.turnEnded("b", "finished", "done");
    feed.turnStarted("b");
    expect((await feed.poll({ after: cursor, kinds: ALL }, named)).items).toEqual([]);
  });

  test("a later question under a reused tool call id is news again", async () => {
    const feed = new UserNotificationFeed(() => 0);
    const start = await feed.poll({ kinds: ALL }, named);
    feed.asked("a", "call_0", "First?");
    feed.asked("a", "call_1", "Other?");
    const first = await feed.poll({ after: start.cursor, kinds: ALL }, named);
    feed.asked("a", "call_0", "Second?");
    const second = await feed.poll({ after: first.cursor, kinds: ALL }, named);
    expect(second.items.map((item) => item.body)).toEqual(["Second?"]);
  });

  test("a blocking question reported twice is news once", async () => {
    const feed = new UserNotificationFeed(() => 0);
    const start = await feed.poll({ kinds: ALL }, named);
    feed.blockingQuestion("a", { toolCallId: "q", body: "Now?" });
    const first = await feed.poll({ after: start.cursor, kinds: ALL }, named);
    expect(first.items).toHaveLength(1);
    feed.blockingQuestion("a", { toolCallId: "q", body: "Now?" });
    expect((await feed.poll({ after: first.cursor, kinds: ALL }, named)).items).toEqual([]);
  });

  test("sends the newest news when there is more than one reply holds", async () => {
    const feed = new UserNotificationFeed(() => 0);
    const { cursor } = await feed.poll({ kinds: ALL }, named);
    for (let i = 0; i < MAX_USER_NOTIFICATIONS + 5; i++) feed.turnEnded(`w${i}`, "failed", "x");
    const { items } = await feed.poll({ after: cursor, kinds: ALL }, named);
    expect(items).toHaveLength(MAX_USER_NOTIFICATIONS);
    expect(items[0].workspaceId).toBe(`w${MAX_USER_NOTIFICATIONS + 4}`);
  });
});

describe("WorkspaceService.pollUserNotifications", () => {
  let harness: WorkspaceServiceHarness;
  let ai: EventEmitter;
  let cursor: string;

  beforeEach(async () => {
    ai = new EventEmitter();
    harness = await createWorkspaceServiceHarness({
      aiService: createMockAIService({
        on: ai.on.bind(ai) as AIService["on"],
        off: ai.off.bind(ai) as AIService["off"],
      }),
    });
    const projectPath = path.join(harness.config.rootDir, "project");
    for (const id of ["loud", "quiet", "side"]) {
      await harness.config.addWorkspace(projectPath, {
        id,
        name: id,
        title: `The ${id} chat`,
        projectPath,
        projectName: "project",
        createdAt: "2026-01-01T00:00:00.000Z",
        runtimeConfig: { type: "local" },
        ...(id === "side" ? { sideChatParentWorkspaceId: "loud" } : {}),
      });
    }
    await harness.config.editConfig((config) => ({
      ...config,
      userPreferences: {
        ...config.userPreferences,
        notifications: { notifyOnResponseByWorkspace: { loud: true } },
      },
    }));
    cursor = (await harness.service.pollUserNotifications({ kinds: [...ALL] })).cursor;
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  const poll = async (kinds: ReadonlyArray<(typeof ALL)[number]> = ALL) =>
    (await harness.service.pollUserNotifications({ after: cursor, kinds: [...kinds] })).items.map(
      ({ workspaceId, kind, title, body }) => ({ workspaceId, kind, title, body })
    );

  const endTurn = (workspaceId: string, parts: unknown[], agentId = "exec") => {
    ai.emit("stream-end", {
      type: "stream-end",
      workspaceId,
      messageId: "m",
      metadata: { model: "x", agentId },
      parts,
    });
  };

  const asyncQuestion = {
    ask_user_question: {
      answerDelivery: "message",
      answers: {},
      questions: [{ question: "Which one?", header: "Pick", options: [], multiSelect: false }],
    },
  };

  test("finished turns follow the workspace's setting; failures and side chats do not", async () => {
    const text = [
      { type: "text", text: "Working on it" },
      {
        type: "dynamic-tool",
        toolCallId: "t",
        toolName: "bash",
        state: "output-available",
        input: {},
        output: {},
      },
      { type: "text", text: "All done." },
    ];
    for (const id of ["loud", "quiet", "side"]) endTurn(id, text);
    expect(await poll()).toEqual([
      { workspaceId: "loud", kind: "finished", title: "The loud chat", body: "All done." },
    ]);
    expect(await poll(["needs_you", "failed"])).toEqual([]);

    for (const id of ["quiet", "side"]) {
      ai.emit("error", { type: "error", workspaceId: id, messageId: "m", error: "Overloaded" });
    }
    expect((await poll(["failed"])).map((item) => item.workspaceId)).toEqual(["quiet"]);
  });

  test("a compaction neither announces itself nor hides what the last turn said", async () => {
    endTurn("loud", [{ type: "text", text: "All done." }]);
    ai.emit("stream-start", {
      type: "stream-start",
      workspaceId: "loud",
      messageId: "c",
      model: "x",
      historySequence: 2,
      startTime: 1,
      agentId: "compact",
    });
    endTurn("loud", [{ type: "text", text: "Summary" }], "compact");
    expect((await poll()).map((item) => item.body)).toEqual(["All done."]);
  });

  test("clearing a chat drops what its last turn said", async () => {
    endTurn("loud", [{ type: "text", text: "All done." }]);
    expect(await poll()).toHaveLength(1);
    expect((await harness.service.truncateHistory("loud", 1)).success).toBe(true);
    expect(await poll()).toEqual([]);
  });

  test("a finished plan needs the user, whatever the workspace's setting", async () => {
    endTurn("quiet", [
      {
        type: "dynamic-tool",
        toolCallId: "p",
        toolName: "propose_plan",
        state: "output-available",
        input: {},
        output: { success: true, planPath: "/p" },
      },
    ]);
    expect((await poll()).map((item) => item.kind)).toEqual(["needs_you"]);
  });

  test("a question asked through bash stays news over later turns until it is answered", async () => {
    ai.emit("bridge-call", {
      type: "bridge-call",
      workspaceId: "quiet",
      call: {
        callId: "xumtool-1",
        messageId: "m",
        parentToolCallId: "bash",
        toolName: "ask_user_question",
        input: {},
        ts: 1,
        processId: null,
        work: null,
        result: { output: {}, ui_only: asyncQuestion, ok: true, ts: 2 },
      },
    });
    endTurn("quiet", [{ type: "text", text: "I asked you." }]);
    const question = {
      workspaceId: "quiet",
      kind: "needs_you" as const,
      title: "The quiet chat",
      body: "Which one?",
    };
    expect(await poll()).toEqual([question]);

    // The send itself fails here (no session); the answer counts from the moment it is sent.
    await harness.service
      .sendMessage("quiet", "answer", {
        model: "anthropic:x",
        agentId: "exec",
        muxMetadata: {
          type: "normal",
          askUserQuestionAnswer: { toolCallId: "xumtool-1", answers: { "Which one?": "A" } },
        },
      })
      .catch(() => undefined);
    expect(await poll()).toEqual([]);
  });

  test("a blocking question and a sandbox approval are news only while they wait", async () => {
    const answer = askUserQuestionManager.registerPending("quiet", "tool-1", [
      { question: "Now?", header: "Pick", options: [], multiSelect: false },
    ]);
    await harness.service.emitPendingQuestionActivity("quiet");
    const approval = {
      type: "bash-sandbox-approval",
      workspaceId: "loud",
      toolCallId: "b",
      script: "curl example.com\nls",
      reason: "network",
      timestamp: 1,
    };
    ai.emit("bash-sandbox-approval", { ...approval, pending: true });
    expect((await poll()).map((item) => item.body)).toEqual(["Approve: curl example.com", "Now?"]);

    askUserQuestionManager.answer("quiet", "tool-1", { "Now?": "Yes" });
    await answer;
    await harness.service.emitPendingQuestionActivity("quiet");
    ai.emit("bash-sandbox-approval", { ...approval, pending: false });
    expect(await poll()).toEqual([]);
  });
});
