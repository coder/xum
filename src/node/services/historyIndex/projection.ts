import type { MuxMessage, MuxMetadata, MuxTextPart, MuxToolPart } from "@/common/types/message";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { AGENT_MESSAGE_DELIVERY_TOOL_NAME } from "@/common/utils/agentMessageEnvelope";
import { isDisplayOnlyFilePart } from "@/common/utils/attachments/displayOnlyFileParts";
import { isMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
import { pluginHookContextTexts } from "@/common/utils/messages/pluginHookContext";
import { isHiddenFromSessionHistory } from "@/common/utils/messages/contextWindows";
import { pageToolText } from "@/common/utils/tools/pageToolText";
import {
  REDACTION_LOOKAHEAD_CHARS,
  redactSecretLike,
  redactWithinCap,
} from "@/node/services/memorySecretRedaction";

/**
 * How a persisted history row becomes text for an agent. session_history's own-workspace actions
 * project a whole row (projectHistory); the project history index stores one entry per part
 * (projectMessageParts), because one assistant row can hold dozens of tool calls. Both share one
 * sanitizer, so both drop the same reasoning, media and provider metadata.
 */

type PayloadKind = "json" | "tool" | "calls" | "output";

const SESSION_HISTORY_TOOL_NAME = "session_history";

/** Traverse serialized tool payloads too: PTC records can contain nested history
 * calls or media. Do not recursively amplify a previous history-tool response.
 *
 * Tool names are collected from the same traversal so a tool_name filter can
 * only match canonical tool records (top-level parts and nestedCalls entries)
 * that survive sanitization; a `toolName` key inside ordinary input/output
 * JSON or an omitted history response never supplies a match.
 */
function sanitizeHistoryPayload(
  value: unknown,
  depth: number,
  kind: PayloadKind,
  toolNames: Set<string>
): unknown {
  if (depth > 30) return "[nested data omitted]";
  if (Array.isArray(value))
    return value.map((item) =>
      sanitizeHistoryPayload(item, depth + 1, childKind(kind, null), toolNames)
    );
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  const omitted = omittedPayloadText(object, kind);
  if (omitted != null) return omitted;
  if (kind === "tool" && typeof object.toolName === "string") toolNames.add(object.toolName);
  return Object.fromEntries(
    Object.entries(object)
      .filter(([key]) => !OMITTED_PAYLOAD_KEYS.has(key))
      .map(([key, item]) => [
        key,
        sanitizeHistoryPayload(item, depth + 1, childKind(kind, key), toolNames),
      ])
  );
}

const OMITTED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "providerMetadata",
  "providerOptions",
  "reasoning",
  "reasoningContent",
]);

/** The placeholder that replaces a whole record, or null when the record is kept. */
function omittedPayloadText(object: Record<string, unknown>, kind: PayloadKind): string | null {
  if (object.toolName === SESSION_HISTORY_TOOL_NAME) return "[session_history result omitted]";
  if (object.type === "reasoning") return "[reasoning omitted]";
  // Only canonical tool-output attachments have recursive media semantics.
  // SDK-looking JSON and data URLs in ordinary tool arguments/results are text.
  if (kind === "output" && (isMediaPart(object) || isDisplayOnlyFilePart(object)))
    return "[media omitted]";
  return null;
}

/** The kind of a child payload: an array item (key null) or an object entry. */
function childKind(kind: PayloadKind, key: string | null): PayloadKind {
  if (key === null) return kind === "calls" ? "tool" : kind;
  if (kind === "tool" && key === "output") return "output";
  if (kind === "tool" && key === "nestedCalls") return "calls";
  return kind === "output" ? "output" : "json";
}

/** One whole row as session_history's own-workspace actions return it. */
export function projectHistory(message: MuxMessage): { text: string; toolNames: Set<string> } {
  const toolNames = new Set<string>();
  if (isHiddenFromSessionHistory(message)) return { text: "", toolNames };
  const text = message.parts
    .flatMap((part) => {
      if (!part || typeof part !== "object") return [];
      if (part.type === "reasoning") return [];
      if (part.type === "file") return ["[media omitted]"];
      if (part.type === "text") return typeof part.text === "string" ? [part.text] : [];
      return [JSON.stringify(sanitizeHistoryPayload(part, 0, "tool", toolNames))];
    })
    .join("\n");
  // A user row's prompt-hook context reached the model inside that row, so search and read_item
  // return it too (Codex PRRT_kwDOPxxmWM6reh6Z).
  return { text: [text, ...pluginHookContextTexts(message)].join("\n"), toolNames };
}

export type IndexedPartKind = "text" | "tool" | "summary" | "peer";

/** One searchable entry of the project history index: one part of one history row. */
export interface IndexedPart {
  /** The row's historySequence: the item ID space session_history already uses. */
  seq: number;
  /** Index into message.parts; prompt-hook context gets the indices after the last part. */
  part: number;
  /** Epoch milliseconds, or null when the row carries no timestamp. */
  ts: number | null;
  role: MuxMessage["role"];
  /** Typed by a person (see isHumanMessage), not by an agent or Xum. */
  human: boolean;
  kind: IndexedPartKind;
  toolName: string | null;
  /** Redacted (redactSecretLike) here, once: no secret reaches the index file. */
  content: string;
}

// Each side of a tool call keeps this many characters; the rest is cut with a visible marker.
// Tool outputs dominate transcript bytes, and their first lines carry most of the signal. On a
// 1.4 GB sample of real sessions, 2,000/2,000 built a 0.59x index and 1,000/600 a 0.51x one;
// most of what is left is agent-written user rows (briefs and reports), kept whole for recall.
export const INDEX_TOOL_INPUT_MAX_CHARS = 1_000;
export const INDEX_TOOL_OUTPUT_MAX_CHARS = 600;

/** `text` cut to `max` UTF-16 units (never inside a surrogate pair), with a visible marker. */
export function clipWithMarker(text: string, max: number): string {
  const page = pageToolText(text, 0, max);
  if (page.nextCharOffset == null) return text;
  return `${page.text}… [clipped ${text.length - page.nextCharOffset} chars]`;
}

/**
 * `text` redacted, then cut to `max` with a visible marker. The redaction reads a lookahead past
 * the cut, so a secret that crosses it is matched whole instead of kept as a readable prefix
 * (redactWithinCap). Nothing redacts this output again: a second pass over redaction output can
 * redact differently (#8126).
 */
function redactedClip(text: string, max: number): string {
  if (text.length <= max) return redactSecretLike(text);
  const window = text.slice(0, max + REDACTION_LOOKAHEAD_CHARS);
  const redacted = redactWithinCap(window, max, { cut: window.length < text.length });
  return `${pageToolText(redacted, 0, max).text}… [clipped ${text.length - max} chars]`;
}

/**
 * Tool payloads as plain lines: strings stay raw (JSON escapes would glue `\n` to the next word
 * for the FTS tokenizer), objects become `key: value` lines.
 */
function toSearchText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return scalarText(value);
  if (Array.isArray(value)) return value.map(toSearchText).join("\n");
  return Object.entries(value)
    .map(([key, item]) => `${key}: ${toSearchText(item)}`)
    .join("\n");
}

/** Numbers and booleans as text; functions and symbols carry no searchable text. */
function scalarText(value: unknown): string {
  const type = typeof value;
  return type === "number" || type === "boolean" || type === "bigint"
    ? String(value as number | boolean | bigint)
    : "";
}

const toolNameOf = (record: Record<string, unknown>): string =>
  typeof record.toolName === "string" ? record.toolName : "tool";

/** A call's output and its nested calls, unredacted and whole; toolCallText cuts it once. */
function rawOutputText(record: Record<string, unknown>): string {
  const nested = Array.isArray(record.nestedCalls) ? record.nestedCalls : [];
  return [
    toSearchText(record.output),
    ...nested.map((call) => {
      if (!isPlainObject(call)) return toSearchText(call);
      return `[nested ${toolNameOf(call)}] ${toSearchText(call.input)} => ${rawOutputText(call)}`;
    }),
  ]
    .filter((text) => text.length > 0)
    .join("\n");
}

function toolCallText(record: Record<string, unknown>): string {
  const input = redactedClip(toSearchText(record.input), INDEX_TOOL_INPUT_MAX_CHARS);
  const output = redactedClip(rawOutputText(record), INDEX_TOOL_OUTPUT_MAX_CHARS);
  const head = `[${toolNameOf(record)}] ${input}`;
  return output.length > 0 ? `${head} => ${output}` : head;
}

/**
 * A person typed this row: a user row that no agent, retry or Xum feature wrote. Agents that
 * write through the Xum CLI pass this filter too.
 */
export function isHumanMessage(message: MuxMessage): boolean {
  if (message.role !== "user") return false;
  const metadata = message.metadata;
  if (metadata == null) return true;
  return !isAgentWritten(metadata) && HUMAN_MESSAGE_TYPES.has(metadata.muxMetadata?.type);
}

const HUMAN_MESSAGE_TYPES: ReadonlySet<string | undefined> = new Set([
  undefined,
  "normal",
  "agent-skill",
]);

function isAgentWritten(metadata: MuxMetadata): boolean {
  return metadata.synthetic === true || metadata.retrySendOptions?.agentInitiated === true;
}

function isSummaryRow(metadata: MuxMetadata | undefined): boolean {
  const compacted = metadata?.compacted;
  return metadata?.compactionBoundary === true || (compacted != null && compacted !== false);
}

/** What every entry of one row shares. */
interface RowContext {
  seq: number;
  role: MuxMessage["role"];
  human: boolean;
  textKind: IndexedPartKind;
  rowTs: number | null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The row's item ID as a number, or null when it has no valid historySequence. */
// dry-duplicate-ok: the history item-ID rule, unrelated to the Anthropic replay-point read.
export function historySequenceOf(message: MuxMessage): number | null {
  const seq: unknown = message.metadata?.historySequence;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

function rowContext(message: MuxMessage): RowContext | null {
  const seq = historySequenceOf(message);
  if (seq == null || isHiddenFromSessionHistory(message)) return null;
  return {
    seq,
    role: message.role,
    human: isHumanMessage(message),
    textKind: isSummaryRow(message.metadata) ? "summary" : "text",
    rowTs: finiteOrNull(message.metadata?.timestamp),
  };
}

// A joined text run is stored in chunks of at most this many characters, one entry each. A
// project read returns whole entries and clips one larger than its result budget (16 KiB) with
// no continuation, so a long streamed reply joined into one entry lost its tail. A chunk this
// size fits a read page beside its neighbors and still holds a quoted phrase whole, except at
// a chunk boundary.
export const INDEX_TEXT_CHUNK_CHARS = 4_000;
// A chunk ends after the last whitespace within this many characters of its limit, if any.
const CHUNK_BREAK_WINDOW = 400;

/** `text` in chunks of at most `maxChars`, broken at whitespace near the limit when possible. */
function chunkText(text: string, maxChars: number = INDEX_TEXT_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (text.length - start > maxChars) {
    const end = chunkEnd(text, start, maxChars);
    chunks.push(text.slice(start, end));
    start = end;
  }
  chunks.push(text.slice(start));
  return chunks;
}

/** Where the chunk that starts at `start` ends: after a whitespace near the limit, else at it. */
function chunkEnd(text: string, start: number, maxChars: number): number {
  const limit = start + maxChars;
  for (let i = limit - 1; i > Math.max(start, limit - CHUNK_BREAK_WINDOW); i--) {
    if (/\s/.test(text[i])) return i + 1;
  }
  // Never between the two halves of a surrogate pair.
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/**
 * The entries of one joined text run (parts `first` to `last`): redacted whole, so a secret
 * split across deltas is caught, then chunked into the run's part indexes in order. A run with
 * fewer indexes than chunks gives the rest to its last index (a single huge part stays one
 * entry, as it was before deltas were joined).
 */
function textRunEntries(
  part: MuxTextPart,
  first: number,
  last: number,
  row: RowContext
): IndexedPart[] {
  if (part.text.length === 0) return [];
  const chunks = chunkText(redactSecretLike(part.text));
  const slots = last - first + 1;
  const contents =
    chunks.length <= slots
      ? chunks
      : [...chunks.slice(0, slots - 1), chunks.slice(slots - 1).join("")];
  return contents.map((content, offset) => ({
    seq: row.seq,
    part: first + offset,
    ts: finiteOrNull(part.timestamp) ?? row.rowTs,
    role: row.role,
    human: row.human,
    kind: row.textKind,
    toolName: null,
    content,
  }));
}

function toolEntry(part: MuxToolPart, index: number, row: RowContext): IndexedPart | null {
  // A history result indexed again would return earlier search results as new hits.
  if (part.toolName === SESSION_HISTORY_TOOL_NAME) return null;
  const sanitized = sanitizeHistoryPayload(part, 0, "tool", new Set());
  if (!isPlainObject(sanitized)) return null;
  return {
    seq: row.seq,
    part: index,
    ts: row.rowTs,
    role: row.role,
    human: false,
    kind: part.toolName === AGENT_MESSAGE_DELIVERY_TOOL_NAME ? "peer" : "tool",
    toolName: part.toolName,
    content: toolCallText(sanitized),
  };
}

function partEntries({ part, index, lastIndex }: JoinedPart, row: RowContext): IndexedPart[] {
  if (isTextPart(part)) return textRunEntries(part, index, lastIndex, row);
  // Persisted rows are untrusted: a null or non-object part has no type and is skipped.
  const candidate: MessagePart | null = part;
  if (candidate?.type !== "dynamic-tool") return [];
  const entry = toolEntry(candidate, index, row);
  return entry == null ? [] : [entry];
}

type MessagePart = MuxMessage["parts"][number];

function isTextPart(part: unknown): part is MuxTextPart {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
  );
}

/** A part, or a run of adjacent text parts joined into one, with the indexes it spans. */
interface JoinedPart {
  part: MessagePart;
  index: number;
  lastIndex: number;
}

/**
 * A row's parts with each run of adjacent text parts joined into one part spanning the run's
 * indexes, with the first part's timestamp (textRunEntries chunks it back into entries). A streamed reply is persisted as one text part per
 * delta, often a single token: an entry per delta made most of the index's rows (and its size)
 * a few characters each, and split phrases and secrets across rows, so neither a quoted-phrase
 * search nor redactSecretLike saw them whole.
 */
function joinedTextRuns(parts: readonly MessagePart[]): JoinedPart[] {
  const joined: JoinedPart[] = [];
  let run: { part: MuxTextPart; index: number; lastIndex: number } | null = null;
  parts.forEach((part, index) => {
    if (!isTextPart(part)) {
      run = null;
      joined.push({ part, index, lastIndex: index });
      return;
    }
    if (run === null) {
      run = { part: { ...part }, index, lastIndex: index };
      joined.push(run);
      return;
    }
    run.part.text += part.text;
    run.lastIndex = index;
  });
  return joined;
}

/**
 * The index entries of one history row, redacted: text parts whole, tool calls as
 * `[toolName] <input> => <output>` with each side clipped, prompt-hook context after the parts.
 * Reasoning, media, session_history's own results and rows session_history hides yield nothing.
 * A row without a historySequence has no item ID, so it yields nothing either.
 */
export function projectMessageParts(message: MuxMessage): IndexedPart[] {
  const row = rowContext(message);
  if (row == null) return [];
  const entries = joinedTextRuns(message.parts).flatMap((joined) => partEntries(joined, row));
  const hookContext = pluginHookContextTexts(message).map(
    (content, offset): IndexedPart => ({
      seq: row.seq,
      part: message.parts.length + offset,
      ts: row.rowTs,
      role: row.role,
      human: false,
      kind: "text",
      toolName: null,
      content: redactSecretLike(content),
    })
  );
  return [...entries, ...hookContext];
}
