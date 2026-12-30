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
type ToolStart = Extract<OnChatEvent, { type: "tool-call-start" }>;
type ToolEnd = Extract<OnChatEvent, { type: "tool-call-end" }>;

/** The events that build one part, or say more about it. */
const PART_EVENTS = new Set<OnChatEvent["type"]>([
  "stream-delta",
  "reasoning-delta",
  "reasoning-end",
  "tool-call-start",
  "tool-call-delta",
  "tool-call-execution-start",
  "tool-call-end",
  "workflow-run-attached",
  "bash-output",
]);

function callPart(start: ToolStart, end: ToolEnd | undefined): unknown {
  const { toolCallId, toolName, args: input, timestamp } = start;
  const call = { type: "dynamic-tool", toolCallId, toolName, input, timestamp };
  return end
    ? { ...call, state: "output-available", output: end.result }
    : { ...call, state: "input-available" };
}

/** The same cut in the events a replay rebuilds the running turn from. */
function recentStream(
  events: readonly OnChatEvent[],
  start: StreamStart,
  budget: number
): { events: OnChatEvent[]; chars: number } {
  const ofTurn = (event: OnChatEvent) =>
    PART_EVENTS.has(event.type) && "messageId" in event && event.messageId === start.messageId;
  const callOf = (event: OnChatEvent) => ("toolCallId" in event ? event.toolCallId : undefined);
  const sizes = new Map<string, number>();
  const ends = new Map<string, ToolEnd>();
  for (const event of events) {
    const id = callOf(event);
    if (id === undefined) continue;
    sizes.set(id, (sizes.get(id) ?? 0) + sizeOf(event));
    if (event.type === "tool-call-end") ends.set(id, event);
  }
  // A call that still runs stays, with all after it: its result comes as a live event.
  const isRunning = (event: OnChatEvent) =>
    event.type === "tool-call-start" && ofTurn(event) && !ends.has(event.toolCallId);
  const firstRunning = events.findIndex(isRunning);
  let chars = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!ofTurn(event)) continue;
    if (event.type !== "tool-call-start") {
      if (callOf(event) === undefined) chars += sizeOf(event);
      continue;
    }
    const size = sizes.get(event.toolCallId) ?? 0;
    const isBeforeRunning = firstRunning < 0 || i < firstRunning;
    if (chars === 0 || chars + size <= budget || !isBeforeRunning) {
      chars += size;
      continue;
    }
    const before = events.slice(0, i + 1).filter(ofTurn);
    const calls = before.filter((e): e is ToolStart => e.type === "tool-call-start");
    const left = new Set(calls.map((call) => call.toolCallId));
    const earlier: EarlierParts = {
      throughToolCallId: event.toolCallId,
      count: before.filter((e) => e.type.endsWith("-delta") || e.type === "tool-call-start").length,
      steps: calls.length,
      hasText: before.some((e) => e.type === "stream-delta" && e.delta.trim() !== ""),
      parts: outliving(calls, (call) => call.toolName).map((call) =>
        callPart(call, ends.get(call.toolCallId))
      ),
    };
    const kept = events.flatMap((e, at) => {
      if (e === start) return [{ ...start, earlier }];
      if (!ofTurn(e)) return [e];
      const id = callOf(e);
      return (id === undefined ? at <= i : left.has(id)) ? [] : [e];
    });
    return { events: kept, chars };
  }
  return { events: [...events], chars };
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

function recentReplay(events: readonly OnChatEvent[]): OnChatEvent[] {
  const start = events.findLast((event): event is StreamStart => event.type === "stream-start");
  // The running turn is the newest: it takes from the budget first.
  const turn = start && recentStream(events, start, RECENT_STEPS_CHARS);
  const rows = turn?.events ?? events;
  return recentRows(recentBridgeCalls(rows), Math.max(0, RECENT_STEPS_CHARS - (turn?.chars ?? 0)));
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
  if (recentSteps !== true) return events;
  return (async function* () {
    let replay: OnChatEvent[] | undefined = [];
    for await (const event of events) {
      if (replay && event.type !== "heartbeat") {
        replay.push(event);
        if (event.type !== "caught-up") continue;
        yield* recentReplay(replay);
        replay = undefined;
      } else if (event.type === "stream-end") {
        // It repeats the whole turn, which the client mostly watched.
        const { parts, earlier } = recentParts(event.parts, RECENT_STEPS_CHARS);
        yield earlier ? { ...event, parts, earlier } : event;
      } else {
        yield event;
      }
    }
    // Ended before `caught-up`: what came is still true.
    if (replay) yield* replay;
  })();
}
