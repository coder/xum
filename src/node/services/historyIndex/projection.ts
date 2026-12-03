import type { MuxMessage } from "@/common/types/message";
import { AGENT_MESSAGE_DELIVERY_TOOL_NAME } from "@/common/utils/agentMessageEnvelope";
import { isDisplayOnlyFilePart } from "@/common/utils/attachments/displayOnlyFileParts";
import { isMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
import { pluginHookContextTexts } from "@/common/utils/messages/pluginHookContext";
import { isHiddenFromSessionHistory } from "@/common/utils/messages/contextWindows";
import { pageToolText } from "@/common/utils/tools/pageToolText";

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
      sanitizeHistoryPayload(item, depth + 1, kind === "calls" ? "tool" : kind, toolNames)
    );
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if (object.toolName === SESSION_HISTORY_TOOL_NAME) return "[session_history result omitted]";
  if (object.type === "reasoning") return "[reasoning omitted]";
  if (kind === "tool" && typeof object.toolName === "string") toolNames.add(object.toolName);
  // Only canonical tool-output attachments have recursive media semantics.
  // SDK-looking JSON and data URLs in ordinary tool arguments/results are text.
  if (kind === "output" && (isMediaPart(value) || isDisplayOnlyFilePart(value)))
    return "[media omitted]";
  return Object.fromEntries(
    Object.entries(object)
      .filter(
        ([key]) =>
          !["providerMetadata", "providerOptions", "reasoning", "reasoningContent"].includes(key)
      )
      .map(([key, item]) => [
        key,
        sanitizeHistoryPayload(item, depth + 1, childKind(kind, key), toolNames),
      ])
  );
}

function childKind(kind: PayloadKind, key: string): PayloadKind {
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
  content: string;
}

// Each side of a tool call keeps this many characters; the rest is cut with a visible marker.
// Tool outputs dominate transcript bytes, and their first lines carry most of the signal.
export const INDEX_TOOL_INPUT_MAX_CHARS = 2_000;
export const INDEX_TOOL_OUTPUT_MAX_CHARS = 2_000;

/** `text` cut to `max` UTF-16 units (never inside a surrogate pair), with a visible marker. */
export function clipWithMarker(text: string, max: number): string {
  const page = pageToolText(text, 0, max);
  if (page.nextCharOffset == null) return text;
  return `${page.text}… [clipped ${text.length - page.nextCharOffset} chars]`;
}

/**
 * Tool payloads as plain lines: strings stay raw (JSON escapes would glue `\n` to the next word
 * for the FTS tokenizer), objects become `key: value` lines.
 */
function toSearchText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return value.map(toSearchText).join("\n");
  return Object.entries(value)
    .map(([key, item]) => `${key}: ${toSearchText(item)}`)
    .join("\n");
}

function toolCallText(record: Record<string, unknown>): string {
  const name = typeof record.toolName === "string" ? record.toolName : "tool";
  const input = clipWithMarker(toSearchText(record.input), INDEX_TOOL_INPUT_MAX_CHARS);
  const nested = Array.isArray(record.nestedCalls) ? record.nestedCalls : [];
  const outputs = [
    toSearchText(record.output),
    ...nested.map((call) =>
      call && typeof call === "object" && !Array.isArray(call)
        ? `[nested ${toolCallText(call as Record<string, unknown>)}]`
        : toSearchText(call)
    ),
  ].filter((text) => text.length > 0);
  const output = clipWithMarker(outputs.join("\n"), INDEX_TOOL_OUTPUT_MAX_CHARS);
  return output.length > 0 ? `[${name}] ${input} => ${output}` : `[${name}] ${input}`;
}

/**
 * A person typed this row: a user row that no agent, retry or Xum feature wrote. Agents that
 * write through the Xum CLI pass this filter too.
 */
export function isHumanMessage(message: MuxMessage): boolean {
  const metadata = message.metadata;
  const type = metadata?.muxMetadata?.type;
  return (
    message.role === "user" &&
    metadata?.synthetic !== true &&
    metadata?.retrySendOptions?.agentInitiated !== true &&
    (type == null || type === "normal" || type === "agent-skill")
  );
}

function isSummaryRow(message: MuxMessage): boolean {
  const compacted = message.metadata?.compacted;
  return (
    message.metadata?.compactionBoundary === true ||
    (compacted !== undefined && compacted !== false)
  );
}

/**
 * The index entries of one history row: text parts verbatim, tool calls as
 * `[toolName] <input> => <output>` with each side clipped, prompt-hook context after the parts.
 * Reasoning, media, session_history's own results and rows session_history hides yield nothing.
 * A row without a historySequence has no item ID, so it yields nothing either.
 */
export function projectMessageParts(message: MuxMessage): IndexedPart[] {
  const seq = message.metadata?.historySequence;
  if (seq == null || !Number.isSafeInteger(seq) || seq < 0) return [];
  if (isHiddenFromSessionHistory(message)) return [];
  const rowTs = message.metadata?.timestamp;
  const human = isHumanMessage(message);
  const textKind: IndexedPartKind = isSummaryRow(message) ? "summary" : "text";
  const base = { seq, role: message.role };
  const tsOf = (partTs: unknown): number | null => {
    const ts = typeof partTs === "number" ? partTs : rowTs;
    return typeof ts === "number" && Number.isFinite(ts) ? ts : null;
  };
  const entries: IndexedPart[] = [];
  message.parts.forEach((part, index) => {
    if (!part || typeof part !== "object") return;
    if (part.type === "text") {
      if (typeof part.text !== "string" || part.text.length === 0) return;
      entries.push({
        ...base,
        part: index,
        ts: tsOf(part.timestamp),
        human,
        kind: textKind,
        toolName: null,
        content: part.text,
      });
      return;
    }
    if (part.type !== "dynamic-tool" || part.toolName === SESSION_HISTORY_TOOL_NAME) return;
    const sanitized = sanitizeHistoryPayload(part, 0, "tool", new Set());
    if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) return;
    entries.push({
      ...base,
      part: index,
      ts: tsOf(undefined),
      human: false,
      kind: part.toolName === AGENT_MESSAGE_DELIVERY_TOOL_NAME ? "peer" : "tool",
      toolName: part.toolName,
      content: toolCallText(sanitized as Record<string, unknown>),
    });
  });
  pluginHookContextTexts(message).forEach((content, offset) => {
    entries.push({
      ...base,
      part: message.parts.length + offset,
      ts: tsOf(undefined),
      human: false,
      kind: "text",
      toolName: null,
      content,
    });
  });
  return entries;
}
