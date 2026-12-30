import type { z } from "zod";
import type { ChatEventDetailSchema } from "@/common/orpc/schemas/stream";
import type { OnChatEvent } from "@/common/orpc/types";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { pairSafeStart } from "@/common/utils/tools/pageToolText";

/**
 * How much of each chat event a client on a slow link wants (`workspace.onChat` `detail`).
 * - `trimmed`: everything a transcript draws, without large payloads. A trimmed part carries
 *   `trimmed: true`; `workspace.history.getParts` returns it whole.
 * - `waits`: only what tells whether the chat waits for the user, for a client that follows many
 *   chats it does not show.
 */
export type ChatEventDetail = z.infer<typeof ChatEventDetailSchema>;

/** Longer strings in tool payloads are cut, and longer file URLs are left out. */
export const TRIM_ABOVE_CHARS = 8 * 1024;
/** Both ends stay: a command's summary ("148 passed") is at its end. */
const KEPT_END_CHARS = 2 * 1024;
/** Enough for an alert's body. */
const WAITS_TEXT_CHARS = 400;

/** Tools a transcript draws from their whole payload, not as a collapsed step. */
const DRAWN_WHOLE =
  /^(ask_user_question|propose_plan|todo_|file_edit_|task|agent_report|workflow_)/;
const WAITING_TOOLS = new Set(["ask_user_question", "propose_plan"]);
/** The bridged tools whose records change a transcript outside their bash call's card. */
const READ_BRIDGED_TOOLS = new Set(["ask_user_question", "todo_write"]);

type Fields = Record<string, unknown>;

/** Half an emoji's surrogate pair makes JSON that Foundation refuses: the phone drops the event. */
function trimString(text: string): string {
  if (text.length <= TRIM_ABOVE_CHARS) return text;
  const head = text.slice(0, pairSafeStart(text, KEPT_END_CHARS));
  return `${head}\n…\n${text.slice(pairSafeStart(text, text.length - KEPT_END_CHARS))}`;
}

function trimObject(value: Fields): Fields {
  // Base64 cut in the middle is no file: leave the bytes out and keep what names them.
  if (typeof value.data === "string" && typeof value.mediaType === "string") {
    return value.data.length > TRIM_ABOVE_CHARS ? { ...value, data: "" } : value;
  }
  const entries = Object.entries(value).map(([key, item]) => [key, trimValue(item)] as const);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
}

/** The same reference when nothing was cut, so callers can tell. */
function trimValue(value: unknown): unknown {
  if (typeof value === "string") return trimString(value);
  if (isPlainObject(value)) return trimObject(value);
  if (!Array.isArray(value)) return value;
  const next = value.map(trimValue);
  return next.some((item, i) => item !== value[i]) ? next : value;
}

function trimFields<T extends object>(source: T, keys: readonly string[]): T {
  const fields = source as Fields;
  const cut = keys.flatMap((key) => {
    const next = trimValue(fields[key]);
    return next === fields[key] ? [] : [[key, next] as const];
  });
  return cut.length === 0 ? source : { ...source, ...Object.fromEntries(cut), trimmed: true };
}

interface MessagePart {
  type: string;
  toolName?: string;
  url?: string;
  text?: string;
}

export function trimPart<T extends MessagePart>(part: T): T {
  if (part.type === "file") {
    return (part.url?.length ?? 0) > TRIM_ABOVE_CHARS ? { ...part, url: "", trimmed: true } : part;
  }
  if (part.type !== "dynamic-tool" || DRAWN_WHOLE.test(part.toolName ?? "")) return part;
  return trimFields(part, ["input", "output", "nestedCalls"]);
}

/**
 * A row's or a finished turn's parts, without what a list of waiting chats does not read. A bash
 * call stays by its id: a question asked through `xum tool` is a `bridge-call` that a client
 * places by the bash call that made it.
 */
function waitsParts<T extends MessagePart>(parts: readonly T[]): T[] {
  const text = parts.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
  const waiting = parts.flatMap((part) => {
    if (part.type !== "dynamic-tool") return [];
    if (part.toolName === "bash")
      return [{ ...part, input: {}, output: null, nestedCalls: undefined }];
    return WAITING_TOOLS.has(part.toolName ?? "") ? [part] : [];
  });
  const first = parts.find((part) => part.type === "text");
  const shown = text.trim();
  return first
    ? [{ ...first, text: shown.slice(0, pairSafeStart(shown, WAITS_TEXT_CHARS)) }, ...waiting]
    : waiting;
}

/** Metadata a waiting check reads; usage and provider records make up most of a short row. */
const WAITS_METADATA = [
  "historySequence",
  "timestamp",
  "partial",
  "synthetic",
  "uiVisible",
  "error",
  "errorType",
  "compacted",
  "agentId",
  "mode",
  "model",
];

function waitsMetadata(metadata: Fields | undefined): Fields {
  const kept = Object.fromEntries(
    WAITS_METADATA.flatMap((key) => (metadata?.[key] === undefined ? [] : [[key, metadata[key]]]))
  );
  const mux = metadata?.muxMetadata;
  if (!isPlainObject(mux)) return kept;
  const { type, kind, askUserQuestionAnswer } = mux;
  return { ...kept, muxMetadata: { type, kind, askUserQuestionAnswer } };
}

/** Events that never change what a chat waits for. */
const NOT_IN_WAITS = new Set<OnChatEvent["type"]>([
  "stream-delta",
  "reasoning-delta",
  "reasoning-end",
  "tool-call-execution-start",
  "bash-output",
  "usage-delta",
  "init-start",
  "init-output",
  "init-end",
]);

/** Whether a client with this detail reads the event at all. */
export function wantsChatEvent(event: OnChatEvent, detail: ChatEventDetail): boolean {
  if (event.type === "bridge-call") return READ_BRIDGED_TOOLS.has(event.call.toolName);
  if (detail === "trimmed") return true;
  if ("toolName" in event) {
    if (event.type === "tool-call-delta") return false;
    return event.toolName === "bash" || WAITING_TOOLS.has(event.toolName);
  }
  return !NOT_IN_WAITS.has(event.type);
}

type RowEvent = Extract<OnChatEvent, { type: "message" }>;
type StreamEnd = Extract<OnChatEvent, { type: "stream-end" }>;

function rowAtDetail(row: RowEvent, detail: ChatEventDetail): RowEvent {
  if (detail === "trimmed") return { ...row, parts: row.parts.map(trimPart) };
  const metadata = waitsMetadata(row.metadata) as RowEvent["metadata"];
  // Only a reply's text is read, for the alert that announces it.
  const parts = row.role === "assistant" ? waitsParts(row.parts) : [];
  return { type: row.type, id: row.id, role: row.role, parts, metadata };
}

function streamEndAtDetail(event: StreamEnd, detail: ChatEventDetail): StreamEnd {
  if (detail === "trimmed") return { ...event, parts: event.parts.map(trimPart) };
  const { model, agentId, mode } = event.metadata;
  return { ...event, parts: waitsParts(event.parts), metadata: { model, agentId, mode } };
}

type ToolCallEvent = Extract<OnChatEvent, { type: "tool-call-start" | "tool-call-end" }>;

function toolCallAtDetail(event: ToolCallEvent, detail: ChatEventDetail): ToolCallEvent {
  if (detail === "waits" && event.toolName === "bash") {
    return event.type === "tool-call-start" ? { ...event, args: {} } : { ...event, result: null };
  }
  if (DRAWN_WHOLE.test(event.toolName)) return event;
  return trimFields(event, ["args", "result"]);
}

/**
 * Cuts an event down to `detail`. Runs after the wire schema: `trimmed` is not a persisted field,
 * and nothing here may reach history.
 */
export function withChatDetail(event: OnChatEvent, detail: ChatEventDetail): OnChatEvent {
  switch (event.type) {
    case "message-batch":
      return { ...event, messages: event.messages.map((row) => rowAtDetail(row, detail)) };
    case "message":
      return rowAtDetail(event, detail);
    case "stream-end":
      return streamEndAtDetail(event, detail);
    case "tool-call-start":
    case "tool-call-end":
      return toolCallAtDetail(event, detail);
    default:
      return event;
  }
}

/** `history.loadMore`'s page at `detail`. */
export function withPageDetail<T extends { messages: OnChatEvent[] }>(
  page: T,
  detail: ChatEventDetail | undefined
): T {
  if (detail === undefined) return page;
  return { ...page, messages: page.messages.map((row) => withChatDetail(row, detail)) };
}

/** An onChat stream at `detail`. After validation and session tapes, which need whole events. */
export function atDetail(
  events: AsyncGenerator<OnChatEvent>,
  detail: ChatEventDetail | undefined
): AsyncGenerator<OnChatEvent> {
  if (detail === undefined) return events;
  return (async function* () {
    for await (const event of events) {
      if (wantsChatEvent(event, detail)) yield withChatDetail(event, detail);
    }
  })();
}
