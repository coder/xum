import {
  MCP_TOOL_RESULT_MAX_TEXT_BYTES,
  MCP_TOOL_RESULT_MAX_TOTAL_BYTES,
} from "@/common/constants/toolLimits";
import assert from "@/common/utils/assert";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { log } from "@/node/services/log";

/**
 * Maximum size of base64 image data in bytes before we drop it.
 *
 * Rationale: providers already accept multi‑megabyte images, but a single
 * 20–30MB screenshot can still blow up request sizes or hit provider limits
 * (e.g., Anthropic ~32MB total request). We keep a generous per‑image guard to
 * pass normal screenshots while preventing pathological payloads.
 */
export const MAX_IMAGE_DATA_BYTES = 8 * 1024 * 1024; // 8MB guard per image

/**
 * Per-result bounds on binary parts, so many parts under the per-image guard
 * cannot multiply it. Clients replay these parts (iOS caches at most 20 cards
 * and 32 MiB per result), so the server stays inside those budgets.
 */
export const MAX_MEDIA_PARTS_PER_RESULT = 20;
export const MAX_MEDIA_DATA_BYTES_PER_RESULT = 24 * 1024 * 1024;
// RFC 6838 caps type and subtype at 127 characters each.
export const MAX_MEDIA_TYPE_CHARS = 255;

/**
 * MCP CallToolResult content types (MCP spec wire shapes)
 */
interface MCPTextContent {
  type: "text";
  text: string;
}

interface MCPImageContent {
  type: "image";
  data: string; // base64
  mimeType: string;
}

interface MCPAudioContent {
  type: "audio";
  data: string; // base64
  mimeType: string;
}

interface MCPResourceContent {
  type: "resource";
  resource: { uri: string; text?: string; blob?: string; mimeType?: string };
}

type MCPContent = MCPTextContent | MCPImageContent | MCPAudioContent | MCPResourceContent;

export interface MCPCallToolResult {
  content?: MCPContent[];
  isError?: boolean;
  toolResult?: unknown;
  structuredContent?: unknown;
}

/**
 * AI SDK LanguageModelV2ToolResultOutput content types
 */
type AISDKContentPart =
  | { type: "text"; text: string }
  | { type: "media"; data: string; mediaType: string };

/**
 * Format byte size as human-readable string (KB or MB).
 * Uses decimal (SI) units (1000-based) — intentionally different from the shared
 * binary-unit formatBytes in @/common/utils/formatBytes which uses 1024-based thresholds.
 */
function formatBytesSI(bytes: number): string {
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1000)} KB`;
}

// Enforce byte budgets on UTF-8 bytes; non-ASCII text can use up to three
// bytes per UTF-16 code unit. Backs up to a UTF-8 sequence boundary before
// decoding.
export function truncateUtf8Bytes(text: string, maxBytes: number, marker: string): string {
  // Encoding at most maxBytes UTF-16 code units bounds the temporary buffer
  // while still covering maxBytes UTF-8 bytes.
  const prefix = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  const bytes = Buffer.from(prefix, "utf8");
  if (prefix === text && bytes.length <= maxBytes) {
    return text;
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return bytes.subarray(0, end).toString("utf8") + marker;
}

/**
 * Shared text budget threaded through one result so many text parts cannot
 * multiply the cap. Charged in serialized JSON bytes (escape expansion plus
 * per-part wrapper overhead), so neither part count nor escape-heavy content
 * (control characters serialize 6x) can multiply the persisted size.
 */
interface TextBudget {
  remaining: number;
}

// Serialized wrapper cost of one {"type":"text","text":"..."} part plus its
// array comma; kept parts may carry small extra fields, which the total
// serialized backstop still bounds.
const PART_SERIALIZATION_OVERHEAD_BYTES = 32;
// Below this many payload bytes a truncated fragment carries no signal; drop
// the part instead.
const MIN_KEPT_TEXT_BYTES = 16;

function textTruncationNotice(byteLength: number): string {
  return `[MCP tool result text truncated: ${formatBytesSI(byteLength)} exceeds the ${formatBytesSI(MCP_TOOL_RESULT_MAX_TEXT_BYTES)} cap. Narrow the query to reduce output size.]`;
}

/** Serialized byte length of `text` as a JSON string, minus the outer quotes. */
function escapedTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

/**
 * Charge `text` against the budget in serialized bytes. Returns the (possibly
 * truncated) text, or null when the remaining budget is too small to carry a
 * useful fragment and the part should be dropped.
 */
function capText(text: string, budget: TextBudget): { text: string; truncated: boolean } | null {
  const rawBytes = Buffer.byteLength(text, "utf8");
  // JSON escaping only expands (multi-byte characters serialize as-is), so raw
  // bytes lower-bound the serialized cost; only measure exactly when the raw
  // size already fits, keeping stringify off pathologically large inputs.
  if (rawBytes + PART_SERIALIZATION_OVERHEAD_BYTES <= budget.remaining) {
    const cost = escapedTextBytes(text) + PART_SERIALIZATION_OVERHEAD_BYTES;
    if (cost <= budget.remaining) {
      budget.remaining -= cost;
      return { text, truncated: false };
    }
  }
  const allowed = budget.remaining - PART_SERIALIZATION_OVERHEAD_BYTES;
  if (allowed < MIN_KEPT_TEXT_BYTES) {
    return null;
  }
  // Escaped size is monotonic in the kept prefix but not linear, so shrink
  // proportionally until the serialized fragment fits. Raw bytes strictly
  // decrease each pass and one escape-dense pass reduces size by at least the
  // overshoot ratio, so this converges in a few iterations.
  let candidate = truncateUtf8Bytes(text, allowed, "");
  let fits = false;
  for (let i = 0; i < 32; i += 1) {
    const escaped = escapedTextBytes(candidate);
    if (escaped <= allowed) {
      fits = true;
      break;
    }
    const candidateRaw = Buffer.byteLength(candidate, "utf8");
    const shrunk = Math.min(candidateRaw - 1, Math.floor((candidateRaw * allowed) / escaped));
    if (shrunk < MIN_KEPT_TEXT_BYTES) {
      return null;
    }
    candidate = truncateUtf8Bytes(candidate, shrunk, "");
  }
  if (!fits) {
    return null;
  }
  budget.remaining = 0;
  return { text: `${candidate}\n\n${textTruncationNotice(rawBytes)}`, truncated: true };
}

function omittedPartsNotice(count: number): string {
  return `[${count} content part(s) omitted: MCP tool result exceeds the ${formatBytesSI(MCP_TOOL_RESULT_MAX_TEXT_BYTES)} text cap]`;
}

function omittedMediaNotice(count: number): string {
  return `[${count} media part(s) omitted: an MCP tool result carries at most ${MAX_MEDIA_PARTS_PER_RESULT} media parts and ${formatBytesSI(MAX_MEDIA_DATA_BYTES_PER_RESULT)} of media data, each with a media type of at most ${MAX_MEDIA_TYPE_CHARS} characters.]`;
}

function omittedValueNotice(kind: string, byteLength: number): string {
  return `[MCP ${kind} omitted: ${formatBytesSI(byteLength)} exceeds the ${formatBytesSI(MCP_TOOL_RESULT_MAX_TEXT_BYTES)} cap. Narrow the query to reduce output size.]`;
}

function metadataOmittedNotice(byteLength: number): string {
  return `[MCP result metadata omitted: result serialized to ${formatBytesSI(byteLength)}, exceeding the ${formatBytesSI(MCP_TOOL_RESULT_MAX_TOTAL_BYTES)} total cap. Narrow the query to reduce output size.]`;
}

function jsonByteLength(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  } catch {
    // Unserializable results (circular refs, BigInt) cannot be persisted to
    // chat.jsonl anyway; treat them as oversized so they become a bounded notice.
    return Number.POSITIVE_INFINITY;
  }
}

/** Binary media guard shared by image/audio content and blob resources. */
function toGuardedMediaPart(
  kind: string,
  data: string | undefined,
  mediaType: string
): AISDKContentPart {
  const dataLength = data?.length ?? 0;
  if (dataLength > MAX_IMAGE_DATA_BYTES) {
    log.warn(`[MCP] ${kind} data too large, omitting from context`, {
      mediaType,
      dataLength,
      maxAllowed: MAX_IMAGE_DATA_BYTES,
    });
    return {
      type: "text",
      text: `[${kind} omitted: ${formatBytesSI(dataLength)} exceeds per-${kind.toLowerCase()} guard of ${formatBytesSI(MAX_IMAGE_DATA_BYTES)}. Reduce resolution or quality and retry.]`,
    };
  }
  return { type: "media", data: data ?? "", mediaType };
}

/** Media admitted so far in one result, and the parts dropped past its caps. */
interface MediaBudget {
  parts: number;
  bytes: number;
  omitted: number;
}

/**
 * Guard one binary part, then charge it against the result's media caps.
 * Returns the part to keep (media, or the per-part omission text), or nothing
 * when it counts toward the result's single omission note.
 */
function admitMediaPart(
  budget: MediaBudget,
  kind: string,
  data: string | undefined,
  mediaType: unknown
): AISDKContentPart[] {
  // Server-supplied, so the declared string type is not trusted.
  if (typeof mediaType !== "string" || mediaType.length > MAX_MEDIA_TYPE_CHARS) {
    budget.omitted += 1;
    return [];
  }
  const part = toGuardedMediaPart(kind, data, mediaType);
  if (part.type !== "media") {
    return [part];
  }
  if (
    budget.parts >= MAX_MEDIA_PARTS_PER_RESULT ||
    budget.bytes + part.data.length > MAX_MEDIA_DATA_BYTES_PER_RESULT
  ) {
    budget.omitted += 1;
    return [];
  }
  budget.parts += 1;
  budget.bytes += part.data.length;
  return [part];
}

function mediaOmissionNotes(budget: MediaBudget): AISDKContentPart[] {
  if (budget.omitted === 0) {
    return [];
  }
  log.warn("[MCP] tool result media exceeded per-result caps, omitting", {
    omittedMediaParts: budget.omitted,
    keptMediaParts: budget.parts,
    keptMediaBytes: budget.bytes,
  });
  return [{ type: "text", text: omittedMediaNotice(budget.omitted) }];
}

/** Only an object-valued `_meta` is protocol metadata; malformed values pass through. */
function carriesMeta(value: unknown): boolean {
  return isPlainObject(value) && isPlainObject(value._meta);
}

/** A content block's own `_meta`, or its embedded resource contents' `_meta`. */
function blockCarriesMeta(block: unknown): boolean {
  return (
    carriesMeta(block) ||
    (isPlainObject(block) && block.type === "resource" && carriesMeta(block.resource))
  );
}

function hasProtocolMeta(result: Record<string, unknown>): boolean {
  return (
    carriesMeta(result) || (Array.isArray(result.content) && result.content.some(blockCarriesMeta))
  );
}

function copyWithoutMeta(value: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...value };
  if (isPlainObject(copy._meta)) {
    delete copy._meta;
  }
  return copy;
}

function omitBlockMeta(block: unknown): unknown {
  if (!isPlainObject(block) || !blockCarriesMeta(block)) {
    return block;
  }
  const copy = copyWithoutMeta(block);
  if (block.type === "resource" && isPlainObject(block.resource)) {
    copy.resource = copyWithoutMeta(block.resource);
  }
  return copy;
}

/**
 * Drop protocol-defined `_meta` from a raw MCP tool result: the result root,
 * each content block, and an embedded resource's inner contents.
 *
 * Why: `_meta` is reserved for protocol/host metadata (tracing, widget
 * hydration, host hints), and nothing in Xum consumes it beyond the server
 * identity key, which the caller extracts first. Persisted output is replayed
 * to the model verbatim as JSON on later turns, and it counts toward the total
 * serialized cap, so large metadata could otherwise flatten small useful text.
 * `_meta` keys elsewhere (inside structuredContent, text, or a legacy
 * toolResult) are application data and stay.
 *
 * Copy-on-write: never mutates the input, and returns the input itself when
 * there is nothing to strip.
 */
export function omitMCPProtocolMeta(result: unknown): unknown {
  if (!isPlainObject(result) || !hasProtocolMeta(result)) {
    return result;
  }
  const stripped = copyWithoutMeta(result);
  if (Array.isArray(result.content)) {
    stripped.content = result.content.map(omitBlockMeta);
  }
  assert(!hasProtocolMeta(stripped), "MCP result still carries protocol _meta after omission");
  return stripped;
}

const MCP_ERROR_CONTENT_MARKER = "[Tool reported an error]";

/**
 * Transform MCP tool result to AI SDK format.
 * Converts MCP binary content (image, audio, embedded blob resources) to AI
 * SDK "media" parts — the single conversion layer for MCP media (mixed
 * text+binary results included). Truncates large payloads to prevent context
 * overflow.
 */
export function transformMCPResult(result: unknown): unknown {
  // Primitive string results skip the content-array capping below, so bound
  // them directly. A full budget always yields a non-null capText result.
  if (typeof result === "string") {
    const capped = capText(result, { remaining: MCP_TOOL_RESULT_MAX_TEXT_BYTES });
    if (!capped?.truncated) {
      return result;
    }
    log.warn("[MCP] string tool result too large, truncating", {
      size: Buffer.byteLength(result, "utf8"),
      cap: MCP_TOOL_RESULT_MAX_TEXT_BYTES,
    });
    return capped.text;
  }

  if (!result || typeof result !== "object") {
    return result;
  }

  const typed = result as MCPCallToolResult;

  // If it has toolResult (non-standard result shape), pass through as-is when
  // it fits the cap; otherwise replace it with a bounded notice.
  if (typed.toolResult !== undefined) {
    const size = jsonByteLength(result);
    if (size <= MCP_TOOL_RESULT_MAX_TEXT_BYTES) {
      return result;
    }
    log.warn("[MCP] toolResult too large, omitting", {
      size,
      cap: MCP_TOOL_RESULT_MAX_TEXT_BYTES,
    });
    return { toolResult: omittedValueNotice("toolResult", size) };
  }

  // If no content array, pass through when it fits the cap; otherwise replace
  // with a bounded notice in MCP text shape so toModelOutput surfaces it.
  if (!typed.content || !Array.isArray(typed.content)) {
    const size = jsonByteLength(result);
    if (size <= MCP_TOOL_RESULT_MAX_TEXT_BYTES) {
      return result;
    }
    log.warn("[MCP] tool result too large, omitting", {
      size,
      cap: MCP_TOOL_RESULT_MAX_TEXT_BYTES,
    });
    return { content: [{ type: "text", text: omittedValueNotice("tool result", size) }] };
  }

  // Only rewrite results carrying binary payloads; text-only results
  // (including text-only errors) stay in MCP shape (converted by the tool's
  // toModelOutput, which keeps the isError flag visible to the model), with
  // oversized text capped in place.
  const hasBinaryContent = typed.content.some(
    (c) =>
      c.type === "image" ||
      c.type === "audio" ||
      (c.type === "resource" && typeof c.resource?.blob === "string")
  );
  if (!hasBinaryContent) {
    return capTextOnlyResult(typed);
  }

  // Debug: log what we received from MCP
  log.debug("[MCP] transformMCPResult input", {
    contentTypes: typed.content.map((c) => c.type),
  });

  // Transform to AI SDK content format
  const budget: TextBudget = { remaining: MCP_TOOL_RESULT_MAX_TEXT_BYTES };
  let omitted = 0;
  let truncated = false;
  const transformedContent: AISDKContentPart[] = [];
  const pushCappedText = (text: string): void => {
    const capped = capText(text, budget);
    if (capped === null) {
      omitted += 1;
      return;
    }
    truncated ||= capped.truncated;
    transformedContent.push({ type: "text", text: capped.text });
  };
  const mediaBudget: MediaBudget = { parts: 0, bytes: 0, omitted: 0 };
  for (const item of typed.content) {
    if (item.type === "text") {
      pushCappedText(item.text);
    } else if (item.type === "image") {
      // Ensure mediaType is present - default to image/png if missing
      transformedContent.push(
        ...admitMediaPart(mediaBudget, "Image", item.data, item.mimeType || "image/png")
      );
    } else if (item.type === "audio") {
      transformedContent.push(
        ...admitMediaPart(mediaBudget, "Audio", item.data, item.mimeType || "audio/wav")
      );
    } else if (item.type === "resource") {
      if (typeof item.resource.blob === "string") {
        transformedContent.push(
          ...admitMediaPart(
            mediaBudget,
            "Resource",
            item.resource.blob,
            item.resource.mimeType ?? "application/octet-stream"
          )
        );
      } else {
        // Text resources: surface the text (or the URI as a reference).
        pushCappedText(item.resource.text ?? item.resource.uri);
      }
    } else {
      // Fallback: stringify unknown content
      pushCappedText(JSON.stringify(item));
    }
  }
  if (omitted > 0) {
    transformedContent.push({ type: "text", text: omittedPartsNotice(omitted) });
  }
  if (truncated || omitted > 0) {
    log.warn("[MCP] tool result text exceeded cap, truncated", {
      cap: MCP_TOOL_RESULT_MAX_TEXT_BYTES,
      omittedParts: omitted,
    });
  }
  transformedContent.push(...mediaOmissionNotes(mediaBudget));

  // The model-output "content" shape has no error flag, so error results
  // carrying binary payloads get an explicit text marker instead of bypassing
  // the media conversion (and its size guard).
  if (typed.isError) {
    transformedContent.unshift({ type: "text", text: MCP_ERROR_CONTENT_MARKER });
  }

  return { type: "content", value: transformedContent };
}

/**
 * Whether a tool output is an MCP error result that transformMCPResult rewrote into the content
 * shape (it carried binary parts), where the leading marker text is the only sign of the error.
 */
export function isMCPErrorContentOutput(output: unknown): boolean {
  if (!isPlainObject(output) || output.type !== "content" || !Array.isArray(output.value)) {
    return false;
  }
  const first: unknown = output.value[0];
  return isPlainObject(first) && first.type === "text" && first.text === MCP_ERROR_CONTENT_MARKER;
}

/**
 * Cap the text surfaces of a text-only MCP result while preserving its wire
 * shape (content array + isError). Returns the original object when nothing
 * exceeds the cap.
 */
function capTextOnlyResult(typed: MCPCallToolResult): unknown {
  const budget: TextBudget = { remaining: MCP_TOOL_RESULT_MAX_TEXT_BYTES };
  let changed = false;
  let omitted = 0;
  const cappedContent: MCPContent[] = [];

  for (const item of typed.content ?? []) {
    if (item.type === "text") {
      const capped = capText(item.text, budget);
      if (capped === null) {
        omitted += 1;
        continue;
      }
      changed ||= capped.truncated;
      cappedContent.push(capped.truncated ? { ...item, text: capped.text } : item);
      continue;
    }
    if (item.type === "resource" && typeof item.resource?.text === "string") {
      const capped = capText(item.resource.text, budget);
      if (capped === null) {
        omitted += 1;
        continue;
      }
      changed ||= capped.truncated;
      cappedContent.push(
        capped.truncated ? { ...item, resource: { ...item.resource, text: capped.text } } : item
      );
      continue;
    }
    cappedContent.push(item);
  }

  if (omitted > 0) {
    changed = true;
    cappedContent.push({ type: "text", text: omittedPartsNotice(omitted) });
  }

  // structuredContent duplicates the content text as JSON and is invisible to
  // the model (toModelOutput only reads content), so drop it wholesale when
  // oversized instead of truncating JSON mid-structure.
  const structuredSize =
    typed.structuredContent !== undefined ? jsonByteLength(typed.structuredContent) : 0;
  const dropStructured = structuredSize > MCP_TOOL_RESULT_MAX_TEXT_BYTES;
  if (dropStructured) {
    changed = true;
    cappedContent.push({
      type: "text",
      text: omittedValueNotice("structuredContent", structuredSize),
    });
  }

  if (changed) {
    log.warn("[MCP] tool result text exceeded cap, truncated", {
      cap: MCP_TOOL_RESULT_MAX_TEXT_BYTES,
      omittedParts: omitted,
      structuredContentDropped: dropStructured,
    });
  }

  const candidate: MCPCallToolResult = changed ? { ...typed, content: cappedContent } : typed;
  if (changed && dropStructured) {
    delete candidate.structuredContent;
  }

  // The per-surface caps above cannot reach server-controlled metadata
  // (result- and part-level _meta, unknown fields, resource URIs), so a total
  // serialized budget backstops them: anything still oversized is flattened to
  // bounded text parts so no unbounded bytes reach history.
  const totalSize = jsonByteLength(candidate);
  if (totalSize <= MCP_TOOL_RESULT_MAX_TOTAL_BYTES) {
    return candidate;
  }

  log.warn("[MCP] tool result metadata exceeded total cap, flattening", {
    totalSize,
    cap: MCP_TOOL_RESULT_MAX_TOTAL_BYTES,
  });

  const rebuildBudget: TextBudget = { remaining: MCP_TOOL_RESULT_MAX_TEXT_BYTES };
  let dropped = 0;
  const boundedContent: MCPContent[] = [];
  for (const item of cappedContent) {
    let text: string;
    if (item.type === "text") {
      text = item.text;
    } else {
      try {
        text = JSON.stringify(item);
      } catch {
        text = "[unserializable content part omitted]";
      }
    }
    const capped = capText(text, rebuildBudget);
    if (capped === null) {
      dropped += 1;
      continue;
    }
    boundedContent.push({ type: "text", text: capped.text });
  }
  if (dropped > 0) {
    boundedContent.push({ type: "text", text: omittedPartsNotice(dropped) });
  }
  boundedContent.push({ type: "text", text: metadataOmittedNotice(totalSize) });

  const rebuilt: MCPCallToolResult = {
    // Strictly-true check: hostile servers can put unbounded junk in isError.
    ...(typed.isError === true ? { isError: true } : {}),
    content: boundedContent,
    // Kept structuredContent is already bounded by its own serialized cap above.
    ...(typed.structuredContent !== undefined && !dropStructured
      ? { structuredContent: typed.structuredContent }
      : {}),
  };

  // Remeasure the rebuilt output. Unreachable while every component above is
  // budgeted in serialized bytes, but a bounded collapse beats trusting that
  // invariant with history durability at stake.
  const rebuiltSize = jsonByteLength(rebuilt);
  if (rebuiltSize > MCP_TOOL_RESULT_MAX_TOTAL_BYTES) {
    log.error("[MCP] rebuilt tool result still exceeds total cap, collapsing", {
      rebuiltSize,
      cap: MCP_TOOL_RESULT_MAX_TOTAL_BYTES,
    });
    return {
      ...(typed.isError === true ? { isError: true } : {}),
      content: [{ type: "text", text: metadataOmittedNotice(totalSize) }],
    };
  }
  return rebuilt;
}
