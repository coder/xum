import type { OnChatEvent } from "@/common/orpc/types";
import { trimPart } from "./chatEventDetail";

/**
 * A replay's newest steps only (`recentSteps`), for a client on a slow link. One agent turn is one
 * history row, and that row alone is most of a chat (median 300 KB, one in ten over 900 KB), so a
 * window of rows cannot make a replay small: the cut is inside the row. The client opens on the
 * newest steps and asks `workspace.history.earlierParts` for the rest when the reader scrolls up.
 */

/** JSON characters of assistant parts that one replay, page or finished turn carries. */
export const RECENT_STEPS_CHARS = 48 * 1024;

interface Part {
  type: string;
  toolName?: string;
  toolCallId?: string;
  text?: string;
}

/** What a cut left out: every part of the row up to and including `throughToolCallId`. */
export interface EarlierParts {
  /**
   * The cut is always right after a tool call and named by it, not by an index: a running turn's
   * text deltas are separate parts that history can join.
   */
  throughToolCallId: string;
  /** Parts and tool calls left out. */
  count: number;
  steps: number;
  /** Whether the agent also wrote something there: a turn of steps alone is shown differently. */
  hasText: boolean;
  /** Left-out calls that a client reads wherever they are: questions and the last todo list. */
  parts: unknown[];
}

const sizeOf = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

/** The left-out calls whose state outlives their place in the transcript. */
function outliving<T>(calls: readonly T[], nameOf: (call: T) => string | undefined): T[] {
  const lastTodo = calls.findLast((call) => nameOf(call) === "todo_write");
  return calls.filter((call) => nameOf(call) === "ask_user_question" || call === lastTodo);
}

/** The newest `parts` within `budget`, at least the last step, and what was left out. */
export function recentParts<T extends Part>(
  parts: readonly T[],
  budget: number
): { parts: T[]; earlier?: EarlierParts; chars: number } {
  let chars = 0;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    const size = sizeOf(part);
    if (part.type === "dynamic-tool" && part.toolCallId && chars > 0 && chars + size > budget) {
      const calls = parts.slice(0, i + 1).filter((p) => p.type === "dynamic-tool");
      const earlier: EarlierParts = {
        throughToolCallId: part.toolCallId,
        count: i + 1,
        steps: calls.length,
        hasText: parts.slice(0, i).some((p) => p.type === "text" && !!p.text?.trim()),
        parts: outliving(calls, (call) => call.toolName),
      };
      return { parts: parts.slice(i + 1), earlier, chars };
    }
    chars += size;
  }
  return { parts: [...parts], chars };
}

/** The page of a row's parts that ends with the call a cut was named by; null when it is gone. */
export function earlierParts(
  parts: readonly Part[],
  throughToolCallId: string
): { parts: Part[]; earlier?: EarlierParts } | null {
  const end = parts.findIndex((part) => part.toolCallId === throughToolCallId);
  if (end < 0) return null;
  const { parts: page, earlier } = recentParts(
    parts.slice(0, end + 1).map(trimPart),
    RECENT_STEPS_CHARS
  );
  return { parts: page, ...(earlier ? { earlier } : {}) };
}

/** Rows oldest first; the newest take from the budget first. */
function recentRows<T extends OnChatEvent>(rows: readonly T[], budget: number): T[] {
  let left = budget;
  return rows
    .toReversed()
    .map((row) => {
      if (row.type !== "message" || row.role !== "assistant") return row;
      const { parts, earlier, chars } = recentParts(row.parts, left);
      left = Math.max(0, left - chars);
      return earlier ? { ...row, parts, earlier } : row;
    })
    .toReversed();
}

/** `history.loadMore`'s page. */
export function withRecentSteps<T extends { messages: OnChatEvent[] }>(
  page: T,
  recentSteps: boolean | undefined
): T {
  if (recentSteps !== true) return page;
  return { ...page, messages: recentRows(page.messages, RECENT_STEPS_CHARS) };
}

type StreamStart = Extract<OnChatEvent, { type: "stream-start" }>;
type ToolEnd = Extract<OnChatEvent, { type: "tool-call-end" }>;

/** The running turn's part that `event` begins, as history would hold it. */
function partOf(event: OnChatEvent, ends: ReadonlyMap<string, ToolEnd>): Part | undefined {
  switch (event.type) {
    case "stream-delta":
      return { type: "text", text: event.delta };
    case "reasoning-delta":
      return { type: "reasoning", text: event.delta };
    case "tool-call-start": {
      const { toolCallId, toolName, args: input, timestamp } = event;
      const end = ends.get(toolCallId);
      const state = end ? "output-available" : "input-available";
      const call = { type: "dynamic-tool", toolCallId, toolName, input, timestamp, state };
      return end ? Object.assign(call, { output: end.result }) : call;
    }
    default:
      return undefined;
  }
}

/** `recentParts` of a running turn: a call that still runs stays, with all after it. */
function recentRunningParts(
  parts: readonly Part[],
  ends: ReadonlyMap<string, ToolEnd>,
  budget: number
) {
  // Its result comes as a live event.
  const running = parts.findIndex((p) => p.toolCallId !== undefined && !ends.has(p.toolCallId));
  const settled = running < 0 ? parts.length : running;
  const runningChars = parts.slice(settled).reduce((sum, part) => sum + sizeOf(part), 0);
  const { earlier, chars } = recentParts(parts.slice(0, settled), budget - runningChars);
  return { earlier, chars: chars + runningChars };
}

/** The same cut in the events a replay rebuilds the running turn from. */
function recentStream(
  events: readonly OnChatEvent[],
  start: StreamStart,
  budget: number
): { events: readonly OnChatEvent[]; chars: number } {
  const ofTurn = events.filter((e) => "messageId" in e && e.messageId === start.messageId);
  const ends = new Map(
    ofTurn.flatMap((e) => (e.type === "tool-call-end" ? [[e.toolCallId, e] as const] : []))
  );
  const begun = ofTurn.flatMap((event) => {
    const part = partOf(event, ends);
    return part ? [{ event, part }] : [];
  });
  const parts = begun.map(({ part }) => part);
  const { earlier, chars } = recentRunningParts(parts, ends, budget);
  if (!earlier) return { events, chars };

  const left = begun.slice(0, earlier.count);
  const leftCalls = new Set(left.map(({ part }) => part.toolCallId));
  const leftEvents = new Set(left.map(({ event }) => event));
  const kept = events
    .filter((e) => !leftEvents.has(e) && !("toolCallId" in e && leftCalls.has(e.toolCallId)))
    .map((e) => (e === start ? { ...start, earlier } : e));
  return { events: kept, chars };
}

/**
 * Bash-only mode's side log can hold a todo list per step; only the last one is read. Questions
 * and todo lists are the only records that `detail` lets through.
 */
function recentBridgeCalls(events: readonly OnChatEvent[]): OnChatEvent[] {
  const calls = events.filter((event) => event.type === "bridge-call");
  const kept = new Set<OnChatEvent>(outliving(calls, (event) => event.call.toolName));
  return events.filter((event) => event.type !== "bridge-call" || kept.has(event));
}

/** A whole replay, up to its `caught-up`, with its newest steps only. */
export function recentReplay(events: readonly OnChatEvent[]): OnChatEvent[] {
  const start = events.findLast((event): event is StreamStart => event.type === "stream-start");
  // The running turn is the newest: it takes from the budget first.
  const turn = start && recentStream(events, start, RECENT_STEPS_CHARS);
  const rows = turn?.events ?? events;
  return recentRows(recentBridgeCalls(rows), Math.max(0, RECENT_STEPS_CHARS - (turn?.chars ?? 0)));
}

/** A finished turn repeats all its parts, which the client mostly watched. */
function recentLive(event: OnChatEvent): OnChatEvent {
  if (event.type !== "stream-end") return event;
  const { parts, earlier } = recentParts(event.parts, RECENT_STEPS_CHARS);
  return earlier ? Object.assign({ ...event, parts }, { earlier }) : event;
}

async function* recentEvents(events: AsyncGenerator<OnChatEvent>): AsyncGenerator<OnChatEvent> {
  const replay: OnChatEvent[] = [];
  let isReplaying = true;
  for await (const event of events) {
    if (!isReplaying || event.type === "heartbeat") {
      yield recentLive(event);
      continue;
    }
    replay.push(event);
    if (event.type !== "caught-up") continue;
    isReplaying = false;
    yield* recentReplay(replay.splice(0));
  }
  // Ended before `caught-up`: what came is still true.
  yield* replay;
}

/**
 * An onChat stream with its newest steps only. The replay is held until it is complete, because
 * its rows come oldest first and the newest decide what fits; heartbeats pass meanwhile. After
 * `atDetail`, so the budget counts what is sent.
 */
export function atRecentSteps(
  events: AsyncGenerator<OnChatEvent>,
  recentSteps: boolean | undefined
): AsyncGenerator<OnChatEvent> {
  return recentSteps === true ? recentEvents(events) : events;
}
