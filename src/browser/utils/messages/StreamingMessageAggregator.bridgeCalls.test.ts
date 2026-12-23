/**
 * Bash-only: a bridged `xum tool` call has no transcript row. Its record (live, or replayed from
 * the side log before caught-up) makes it a nested call of the bash part that made it, and feeds
 * the consumers that read tool calls: the todo panel, review pins, notifications and the
 * question dock.
 */
import { describe, expect, test } from "bun:test";

import type { BridgeCallRecord } from "@/common/types/stream";
import { createMuxMessage, type DisplayedMessage, type MuxMessage } from "@/common/types/message";
import { ASK_USER_QUESTION_ASYNC_SUMMARY } from "@/common/utils/tools/askUserQuestionSummary";
import { findOpenAskUserQuestions } from "./openAskUserQuestions";
import { StreamingMessageAggregator } from "./StreamingMessageAggregator";

const WORKSPACE_ID = "ws-bridge";
const TODOS = [{ content: "Write the plan", status: "in_progress" as const }];

function bashRow(id: string, historySequence: number): MuxMessage {
  return createMuxMessage(id, "assistant", "", { historySequence, timestamp: historySequence }, [
    {
      type: "dynamic-tool",
      toolCallId: `${id}-bash`,
      toolName: "bash",
      state: "output-available",
      input: { command: "xum tool todo_write", description: "Plan" },
      output: { success: true, output: "ok", exitCode: 0, wall_duration_ms: 5 },
    },
  ]);
}

function record(
  messageId: string,
  callId: string,
  toolName: string,
  input: unknown,
  result: BridgeCallRecord["result"]
): BridgeCallRecord {
  return {
    callId,
    messageId,
    parentToolCallId: `${messageId}-bash`,
    toolName,
    input,
    ts: 1,
    processId: null,
    work: null,
    result,
  };
}

const ok = (output: unknown, ui_only: unknown = null) => ({ output, ui_only, ok: true, ts: 2 });

function todoCall(messageId: string, callId: string, todos: unknown = TODOS): BridgeCallRecord {
  return record(messageId, callId, "todo_write", { todos }, ok({ success: true, count: 1 }));
}

function bashToolRow(aggregator: StreamingMessageAggregator, messageId: string) {
  const row = aggregator
    .getDisplayedMessages()
    .find(
      (message): message is Extract<DisplayedMessage, { type: "tool" }> =>
        message.type === "tool" && message.toolCallId === `${messageId}-bash`
    );
  if (row === undefined) throw new Error(`no bash row for ${messageId}`);
  return row;
}

/** A full replay as WorkspaceStore applies it at caught-up: records first, then the rows. */
function fullReplay(
  aggregator: StreamingMessageAggregator,
  rows: MuxMessage[],
  records: BridgeCallRecord[]
): void {
  aggregator.loadBridgeCalls(records);
  aggregator.loadHistoricalMessages(rows, false, { mode: "replace" });
  aggregator.pruneBridgeCalls();
}

class FakeNotification {
  static permission = "granted";
  static created: string[] = [];
  onclick: (() => void) | null = null;
  constructor(title: string) {
    FakeNotification.created.push(title);
  }
  static requestPermission(): Promise<string> {
    return Promise.resolve("granted");
  }
}

function withFakeNotifications(fn: () => void): string[] {
  const holder = globalThis as unknown as { window?: unknown };
  const previous = holder.window;
  FakeNotification.created = [];
  holder.window = { Notification: FakeNotification, focus: () => undefined };
  try {
    fn();
  } finally {
    if (previous === undefined) delete holder.window;
    else holder.window = previous;
  }
  return FakeNotification.created;
}

const notifyCall = (messageId: string, callId: string) =>
  record(
    messageId,
    callId,
    "notify",
    { title: "Build done" },
    ok(
      { success: true, title: "Build done" },
      { notify: { notifiedVia: "browser", workspaceId: WORKSPACE_ID } }
    )
  );

const QUESTION_ARGS = {
  questions: [
    {
      question: "Which database?",
      header: "Database",
      options: [
        { label: "Postgres", description: "Relational" },
        { label: "SQLite", description: "Embedded" },
      ],
      multiSelect: false,
    },
  ],
};

const questionCall = (messageId: string) =>
  record(
    messageId,
    "xumtool-q",
    "ask_user_question",
    QUESTION_ARGS,
    ok(
      { summary: ASK_USER_QUESTION_ASYNC_SUMMARY },
      {
        ask_user_question: {
          questions: QUESTION_ARGS.questions,
          answers: {},
          answerDelivery: "message",
        },
      }
    )
  );

/** The user message the dock's non-blocking flow sends for the bridged question. */
const answerRow = (historySequence: number) =>
  createMuxMessage("u-answer", "user", "The user answered", {
    historySequence,
    timestamp: historySequence,
    muxMetadata: {
      type: "normal",
      askUserQuestionAnswer: { toolCallId: "xumtool-q", answers: { "Which database?": "SQLite" } },
    },
  });

describe("bridged calls (bash-only)", () => {
  test("a replayed record is a nested call of its bash part, with ui_only back in its output", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    const question = record(
      "a1",
      "xumtool-q",
      "ask_user_question",
      { questions: [] },
      ok({ summary: "shown" }, { ask_user_question: { answerDelivery: "message" } })
    );
    fullReplay(aggregator, [bashRow("a1", 1)], [todoCall("a1", "xumtool-t"), question]);

    expect(bashToolRow(aggregator, "a1").nestedCalls).toEqual([
      {
        toolCallId: "xumtool-t",
        toolName: "todo_write",
        input: { todos: TODOS },
        output: { success: true, count: 1 },
        state: "output-available",
        timestamp: 1,
      },
      {
        toolCallId: "xumtool-q",
        toolName: "ask_user_question",
        input: { questions: [] },
        output: { summary: "shown", ui_only: { ask_user_question: { answerDelivery: "message" } } },
        state: "output-available",
        timestamp: 1,
      },
    ]);
  });

  test("a bash part without records has no nested calls, and a full replay drops the records of rows it dropped", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    fullReplay(aggregator, [bashRow("a1", 1)], [todoCall("a1", "xumtool-t")]);
    fullReplay(aggregator, [bashRow("a2", 2)], []);
    expect(bashToolRow(aggregator, "a2").nestedCalls).toBeUndefined();
    // An older page brings a1 back without its records: none was left over from the first replay.
    aggregator.loadHistoricalMessages([bashRow("a1", 1)], false, {
      mode: "append",
      skipDerivedState: true,
    });
    expect(bashToolRow(aggregator, "a1").nestedCalls).toBeUndefined();
  });

  test("a record delivered twice lists once, and an older copy never takes back its result", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    const ended = todoCall("a1", "xumtool-t");
    const states = () =>
      (bashToolRow(aggregator, "a1").nestedCalls ?? []).map((call) => [
        call.toolCallId,
        call.state,
      ]);
    fullReplay(aggregator, [bashRow("a1", 1)], [ended]);
    // Its start, delivered after its end (a live event buffered behind the replay).
    aggregator.handleBridgeCall({
      type: "bridge-call",
      workspaceId: WORKSPACE_ID,
      call: { ...ended, result: null },
    });
    expect(states()).toEqual([["xumtool-t", "output-available"]]);
    aggregator.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call: ended });
    expect(states()).toEqual([["xumtool-t", "output-available"]]);
  });

  test("the todo panel shows the last bridged todo_write after a reload, in transcript order", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    const later = [{ content: "Ship it", status: "in_progress" as const }];
    // Side-log order is not transcript order: a2's call started first.
    fullReplay(
      aggregator,
      [bashRow("a1", 1), bashRow("a2", 2)],
      [todoCall("a2", "xumtool-2", later), todoCall("a1", "xumtool-1")]
    );
    expect(aggregator.getCurrentTodos()).toEqual(later);
  });

  // A background bash call keeps running after its turn: its `xum tool todo_write` can land after
  // a later turn's list. Live, the last list to land wins; a reload must agree.
  test("after a reload, the todo panel shows the list that landed last, not the latest row's", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    const fromBackground = [{ content: "Watch the build", status: "in_progress" as const }];
    const later = [{ content: "Ship it", status: "in_progress" as const }];
    fullReplay(
      aggregator,
      [bashRow("a1", 1), bashRow("a2", 2)],
      [
        { ...todoCall("a1", "xumtool-1", fromBackground), ts: 10 },
        { ...todoCall("a2", "xumtool-2", later), ts: 3 },
      ]
    );
    expect(aggregator.getCurrentTodos()).toEqual(fromBackground);
  });

  test("a live todo_write updates the todo panel when its end arrives, not at its start", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    fullReplay(aggregator, [bashRow("a1", 1)], []);
    aggregator.handleBridgeCall({
      type: "bridge-call",
      workspaceId: WORKSPACE_ID,
      call: { ...todoCall("a1", "xumtool-t"), result: null },
    });
    expect(aggregator.getCurrentTodos()).toEqual([]);
    aggregator.handleBridgeCall({
      type: "bridge-call",
      workspaceId: WORKSPACE_ID,
      call: todoCall("a1", "xumtool-t"),
    });
    expect(aggregator.getCurrentTodos()).toEqual(TODOS);
  });

  test("a live bridged notify fires its browser notification once per call, a replayed one never", () => {
    const created = withFakeNotifications(() => {
      const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
      fullReplay(aggregator, [bashRow("a1", 1)], [notifyCall("a1", "xumtool-old")]);
      const live = notifyCall("a1", "xumtool-live");
      aggregator.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call: live });
      // A reconnect delivers it again, live and replayed.
      aggregator.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call: live });
      aggregator.handleBridgeCall({
        type: "bridge-call",
        workspaceId: WORKSPACE_ID,
        call: notifyCall("a1", "xumtool-replayed"),
        replay: true,
      });
    });
    expect(created).toEqual(["Build done"]);
  });

  test("the dock shows a bridged question until its answer row lands", () => {
    const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
    const question = questionCall("a1");
    fullReplay(aggregator, [bashRow("a1", 1)], [question]);

    const open = findOpenAskUserQuestions(WORKSPACE_ID, aggregator.getDisplayedMessages());
    expect(open.map((row) => [row.toolCallId, row.args])).toEqual([["xumtool-q", QUESTION_ARGS]]);
    // The transcript keeps no row of its own for it.
    expect(
      aggregator
        .getDisplayedMessages()
        .some((message) => message.type === "tool" && message.toolName === "ask_user_question")
    ).toBe(false);

    fullReplay(aggregator, [bashRow("a1", 1), answerRow(2)], [question]);
    expect(findOpenAskUserQuestions(WORKSPACE_ID, aggregator.getDisplayedMessages())).toEqual([]);
  });

  test("transcript truncation keeps the bash row of an open bridged question, not of an answered one", () => {
    const shown = (answered: boolean) => {
      const aggregator = new StreamingMessageAggregator("2024-01-01T00:00:00.000Z");
      const later = Array.from({ length: 70 }, (_, index) =>
        createMuxMessage(`later-${index}`, "assistant", `later ${index}`, {
          historySequence: index + 3,
          timestamp: index + 3,
        })
      );
      const rows = [bashRow("a1", 1), ...(answered ? [answerRow(2)] : []), ...later];
      fullReplay(aggregator, rows, [questionCall("a1")]);
      const displayed = aggregator.getDisplayedMessages();
      return {
        truncated: displayed.some((row) => row.type === "history-hidden"),
        bashRowShown: displayed.some((row) => row.type === "tool" && row.toolCallId === "a1-bash"),
        docked: findOpenAskUserQuestions(WORKSPACE_ID, displayed).length,
      };
    };
    expect(shown(false)).toEqual({ truncated: true, bashRowShown: true, docked: 1 });
    expect(shown(true)).toEqual({ truncated: true, bashRowShown: false, docked: 0 });
  });
});
