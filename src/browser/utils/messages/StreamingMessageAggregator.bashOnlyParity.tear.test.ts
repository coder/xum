// Property tests (tear pbt under bun test): the chat's consumers of tool calls (the tool calls each
// card or bash row shows, the todo panel, the question dock, the loaded skills, the browser
// notifications) derive the same state from a bash-only session as from the flat-mode session of
// the same calls: live, after a reconnect and after a reload.
// Authority: the decision by Thomas Kosiewski (GitHub ThomasK33, 2026-12-11) that every consumer
// derives the same state from the bash-only run as from the flat-mode run of the same tool calls;
// bash-only design 11 (the consumers read bridged calls from the side log, live and on reload) and
// 6 (every side-log append reaches the chat when it happens); StreamingMessageAggregator's docs: "A
// reconnect can deliver one twice: it converges", a copy older than the one held "never takes back
// the result", and a live result applies its derived state and notification once.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { DisplayedMessage, MuxMessage } from "@/common/types/message";
import type { BridgeCallRecord } from "@/common/types/stream";
import { getToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import {
  callsOf,
  sessionGen,
  sideLogOf,
  transcriptOf,
  WORKSPACE_ID,
  type ParitySession,
} from "@/common/utils/tools/bridgeCalls.tearFixtures";
import { getNestedToolStatus } from "@/browser/features/Tools/Shared/toolStatus";
import { findOpenAskUserQuestions, findOpenQuestionTranscriptRowIds } from "./openAskUserQuestions";
import { StreamingMessageAggregator } from "./StreamingMessageAggregator";

const SEED = 1;
const CREATED_AT = "2024-01-01T00:00:00.000Z";

type ToolRow = Extract<DisplayedMessage, { type: "tool" }>;

/** What each consumer shows; a bash-only call is named by the call it is, as flat mode names it. */
function consumersOf(aggregator: StreamingMessageAggregator) {
  const displayed = aggregator.getDisplayedMessages();
  const calls: unknown[] = [];
  for (const row of displayed.filter((entry): entry is ToolRow => entry.type === "tool")) {
    if (row.toolName !== "bash") {
      calls.push([row.toolCallId, row.toolName, row.status, row.result ?? null]);
      continue;
    }
    for (const nested of row.nestedCalls ?? []) {
      const status = getNestedToolStatus(
        nested.state,
        nested.output,
        row.status === "interrupted",
        nested.failed
      );
      calls.push([nested.toolCallId, nested.toolName, status, nested.output ?? null]);
    }
  }
  // The transcript rows that hold an open question (kept when the transcript is truncated): its
  // own row in flat mode, the bash row that made it in bash-only; named by the questions they hold.
  const open = findOpenAskUserQuestions(WORKSPACE_ID, displayed).map((row) => row.toolCallId);
  const holding = findOpenQuestionTranscriptRowIds(WORKSPACE_ID, displayed);
  const heldQuestions = displayed
    .filter((row): row is ToolRow => row.type === "tool" && holding.has(row.id))
    .flatMap((row) =>
      row.toolName === "bash"
        ? (row.nestedCalls ?? []).flatMap((call) =>
            open.includes(call.toolCallId) ? [call.toolCallId] : []
          )
        : [row.toolCallId]
    );
  return {
    calls,
    heldQuestions,
    todos: aggregator.getCurrentTodos(),
    // What the dock reads of each open question row.
    openQuestions: findOpenAskUserQuestions(WORKSPACE_ID, displayed).map((row) => ({
      call: row.toolCallId,
      args: row.args,
      result: getToolOutputUiOnly(row.result) ?? null,
      status: row.status,
      isPartial: row.isPartial,
      historySequence: row.historySequence,
      historyId: row.historyId,
      hasId: typeof row.id === "string" && row.id.length > 0,
      timed: typeof row.timestamp === "number",
    })),
    loadedSkills: aggregator.getLoadedSkills().map((skill) => skill.name),
  };
}

/** A full replay as WorkspaceStore applies it at caught-up: records first, then the rows. */
function fullReplay(
  aggregator: StreamingMessageAggregator,
  rows: MuxMessage[],
  records: readonly BridgeCallRecord[]
): void {
  aggregator.loadBridgeCalls(records);
  aggregator.loadHistoricalMessages(rows, false, { mode: "replace" });
  aggregator.pruneBridgeCalls();
}

const created: string[] = [];
class FakeNotification {
  static permission = "granted";
  onclick: (() => void) | null = null;
  constructor(title: string) {
    created.push(title);
  }
  static requestPermission(): Promise<string> {
    return Promise.resolve("granted");
  }
}

/** Runs `fn` with a browser that records the notifications it shows. */
function withBrowser<T>(fn: () => T): { value: T; notifications: string[] } {
  const holder = globalThis as unknown as { window?: unknown };
  const previous = holder.window;
  created.length = 0;
  holder.window = { Notification: FakeNotification, focus: () => undefined };
  try {
    return { value: fn(), notifications: [...created] };
  } finally {
    if (previous === undefined) delete holder.window;
    else holder.window = previous;
  }
}

/**
 * How the live chat receives one record: its start then its end, its start lost, its end twice
 * (a reconnect), or its start delivered after its end (a live event buffered behind a replay).
 */
const DELIVERIES = ["start-end", "end", "end-end", "end-start"] as const;
type Delivery = (typeof DELIVERIES)[number];

function eventsOf(record: BridgeCallRecord, delivery: Delivery): BridgeCallRecord[] {
  const start = { ...record, result: null };
  switch (delivery) {
    case "start-end":
      return [start, record];
    case "end":
      return [record];
    case "end-end":
      return [record, record];
    case "end-start":
      return [record, start];
  }
}

interface Checkpoints {
  live: Array<ReturnType<typeof consumersOf>>;
  reconnect: ReturnType<typeof consumersOf>;
  reload: ReturnType<typeof consumersOf>;
}

/** Bash-only: per turn its rows, then its records live (read after each, as the UI renders). */
function bashOnlyRun(session: ParitySession, deliveries: readonly Delivery[]): Checkpoints {
  const rows = transcriptOf(session, "bashOnly");
  const log = sideLogOf(session);
  const aggregator = new StreamingMessageAggregator(CREATED_AT);
  const live: Array<ReturnType<typeof consumersOf>> = [];
  let next = 0;
  session.turns.forEach((turn, index) => {
    aggregator.loadHistoricalMessages(rows.slice(0, 2 * index + 2), false, { mode: "replace" });
    for (; next < log.length && log[next].messageId === turn.messageId; next += 1) {
      for (const call of eventsOf(log[next], deliveries[next % deliveries.length])) {
        aggregator.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call });
        aggregator.getDisplayedMessages();
      }
    }
    live.push(consumersOf(aggregator));
  });
  // A reconnect: its live events delivered again, then a full replay into the same chat.
  for (const call of log) {
    aggregator.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call });
  }
  fullReplay(
    aggregator,
    rows,
    log.map((record) => ({ ...record }))
  );
  const reconnect = consumersOf(aggregator);
  const fresh = new StreamingMessageAggregator(CREATED_AT);
  fullReplay(fresh, rows, log);
  return { live, reconnect, reload: consumersOf(fresh) };
}

/** Flat mode: the same rows with a tool part per call, loaded turn by turn and on a reload. */
function flatRun(session: ParitySession): Checkpoints {
  const rows = transcriptOf(session, "flat");
  const aggregator = new StreamingMessageAggregator(CREATED_AT);
  const live = session.turns.map((_, index) => {
    aggregator.loadHistoricalMessages(rows.slice(0, 2 * index + 2), false, { mode: "replace" });
    return consumersOf(aggregator);
  });
  const fresh = new StreamingMessageAggregator(CREATED_AT);
  fresh.loadHistoricalMessages(rows, false, { mode: "replace" });
  return { live, reconnect: consumersOf(aggregator), reload: consumersOf(fresh) };
}

propTest(
  "the chat's consumers show the same state for a bash-only session as for the flat one",
  { seed: SEED },
  property(
    sessionGen,
    gen.array(gen.constantFrom(...DELIVERIES), { minLength: 1, maxLength: 6 }),
    (session, deliveries, cx) => {
      for (const call of callsOf(session)) cx.collect(call.tool);
      const bashOnly = withBrowser(() => bashOnlyRun(session, deliveries));
      const flat = flatRun(session);
      flat.live.forEach((state, turn) => {
        expect(bashOnly.value.live[turn], `the live chat after turn ${turn}`).toEqual(state);
      });
      expect(bashOnly.value.reconnect, "the chat after a reconnect").toEqual(flat.reconnect);
      expect(bashOnly.value.reload, "the chat after a reload").toEqual(flat.reload);
      // A notification shows when its call's end first arrives live, once; never on a replay.
      const shown = callsOf(session).flatMap((call) =>
        call.tool === "notify" &&
        (call.output as { ui_only: { notify: { notifiedVia: string } } }).ui_only.notify
          .notifiedVia === "browser"
          ? [String(call.input.title)]
          : []
      );
      expect(bashOnly.notifications, "the browser notifications").toEqual(shown);
    }
  )
);
