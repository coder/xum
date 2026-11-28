import type { FilePart, ImagePart, ModelMessage, TextPart, ToolResultPart } from "ai";
import {
  MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST,
  MAX_TOOL_MEDIA_BYTES_PER_REQUEST,
} from "@/common/constants/imageAttachments";
import { isRasterAttachmentMediaType } from "@/node/utils/attachments/resizeRasterImageAttachment";
import { sanitizeAnthropicDocumentFilename } from "@/node/utils/messages/sanitizeAnthropicDocumentFilename";
import {
  coalesceAttachmentPlaceholders,
  createOmittedToolAttachmentText,
  createToolAttachmentSummaryText,
  extractAttachmentsFromToolOutput,
  isSyntheticToolMediaPart,
  prepareExtractedToolAttachmentForProvider,
  SYNTHETIC_TOOL_MEDIA_PART_METADATA,
  type ExtractedToolAttachment,
} from "@/node/utils/messages/toolResultAttachments";

// Extract the output type from ToolResultPart to ensure type compatibility with ai@6
type ToolResultOutput = ToolResultPart["output"];

/**
 * Request-only rewrite for *internal* streamText steps.
 *
 * streamText() can make multiple LLM calls (steps) when tools are enabled.
 * Tool results produced during the stream are included in subsequent step prompts.
 *
 * Some tools return attachments as base64 inside tool results (output.type === "content" with
 * media parts, or output.type === "json" containing a nested "content" container).
 * Providers can treat that as plain text/JSON and blow up context.
 *
 * This helper rewrites tool-result outputs to replace supported attachment payloads with small
 * text placeholders, and inserts a synthetic user message containing the extracted attachments.
 * After a deferred server tool call the attachments stay inside the tool result instead (see
 * holdsDeferredProviderToolCall).
 *
 * `maxMediaBytes` lowers the request-wide media byte cap (MAX_TOOL_MEDIA_BYTES_PER_REQUEST),
 * for the retry of a request the provider rejected as too large.
 */
export async function extractToolMediaAsUserMessagesFromModelMessages(
  input: ModelMessage[],
  options: { maxMediaBytes?: number } = {}
): Promise<ModelMessage[]> {
  const prepare = createAttachmentPreparer();
  const { messages, pools, evictedSyntheticParts, omittedByPart } = await planWithInlineMedia(
    input,
    prepare,
    options.maxMediaBytes
  );
  const { extractionsByPart } = pools;
  const nothingToRewrite = extractionsByPart.size === 0 && evictedSyntheticParts.size === 0;
  if (nothingToRewrite) return messages;

  const result: ModelMessage[] = [];

  for (const [messageIndex, message] of messages.entries()) {
    if (message.role === "user" && Array.isArray(message.content)) {
      result.push(evictSyntheticMediaParts(message, evictedSyntheticParts));
      continue;
    }
    if (message.role !== "assistant" && message.role !== "tool") {
      result.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      result.push(message);
      continue;
    }

    // A deferred server tool keeps the previous assistant turn open: the user
    // message after it may hold only tool_result blocks, so the media rides
    // inside the tool results instead of in a synthetic user message.
    const inlineMedia =
      message.role === "tool" && holdsDeferredProviderToolCall(messages[messageIndex - 1]);

    let keptAttachments: ExtractedToolAttachment[] = [];
    let totalExtracted = 0;
    let omittedForMessage = 0;
    let changedMessage = false;

    const newContent = await Promise.all(
      message.content.map(async (part) => {
        if (part.type !== "tool-result") {
          return part;
        }
        const extracted = extractionsByPart.get(part);
        if (extracted === undefined) {
          const evicted = evictToolResultMedia(part, evictedSyntheticParts);
          if (evicted !== part) changedMessage = true;
          return evicted;
        }

        changedMessage = true;
        totalExtracted += extracted.attachments.length;
        // Over the request-wide cap: chronologically OLDEST attachments are
        // omitted, and their per-item output placeholders are coalesced so a
        // flooded transcript cannot keep megabytes of placeholder JSON in
        // every request (r29 security).
        const omittedHere = omittedByPart.get(part) ?? 0;
        omittedForMessage += omittedHere;
        const keptHere = extracted.attachments.slice(omittedHere);
        // Excess per-item placeholders (cap omission OR same-payload dedup —
        // r31) are coalesced; unchanged when placeholders match emitted
        // attachments 1:1.
        const output = coalesceAttachmentPlaceholders(extracted.newOutput, keptHere.length);
        if (inlineMedia) {
          return {
            ...part,
            output: await createInlineMediaOutput(output, keptHere, omittedHere, prepare),
          };
        }
        keptAttachments = [...keptAttachments, ...keptHere];
        return { ...part, output: output as ToolResultOutput };
      })
    );

    // The content arrays are structurally identical for both roles, but the
    // union needs the role-specific rebuild.
    result.push(
      changedMessage
        ? message.role === "tool"
          ? {
              ...message,
              content: newContent as Extract<ModelMessage, { role: "tool" }>["content"],
            }
          : {
              ...message,
              content: newContent as Extract<ModelMessage, { role: "assistant" }>["content"],
            }
        : message
    );
    if (totalExtracted > 0 && !inlineMedia) {
      result.push(
        await createSyntheticUserMessage(
          keptAttachments,
          omittedForMessage,
          totalExtracted,
          prepare
        )
      );
    }
  }

  return result;
}

/**
 * True when an assistant message holds a provider-executed tool call (an
 * Anthropic `server_tool_use`, e.g. web_search) whose result is not in the same
 * message. Claude can call a server tool alongside a client tool; the API then
 * returns before running the server tool and runs it once the client results
 * arrive. Until then the turn is open: the next user message must contain only
 * `tool_result` blocks, and anything after them (text, images) ends the turn and
 * fails with "`web_search` tool use with id ... was found without a
 * corresponding `web_search_tool_result` block". The result arrives at the
 * start of the NEXT assistant message, so this shape stays stable in every
 * later step of the turn.
 */
function holdsDeferredProviderToolCall(message: ModelMessage | undefined): boolean {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  const resolved = new Set(
    message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : []))
  );
  return message.content.some(
    (part) =>
      part.type === "tool-call" && part.providerExecuted === true && !resolved.has(part.toolCallId)
  );
}

type ContentOutputItem = Extract<ToolResultOutput, { type: "content" }>["value"][number];

/**
 * Provider-ready tool-result output that carries the extracted attachments
 * itself (Anthropic accepts images and documents inside `tool_result`). The
 * placeholder-rewritten output keeps the text the model would otherwise see.
 */
async function createInlineMediaOutput(
  output: unknown,
  keptAttachments: ExtractedToolAttachment[],
  omittedCount: number,
  prepare: AttachmentPreparer
): Promise<ToolResultOutput> {
  const record = output as { type?: unknown; value?: unknown };
  const value: ContentOutputItem[] =
    record.type === "content" && Array.isArray(record.value)
      ? [...(record.value as ContentOutputItem[])]
      : [
          {
            type: "text",
            text:
              (record.type === "text" || record.type === "error-text") &&
              typeof record.value === "string"
                ? record.value
                : JSON.stringify(record.type === "json" ? record.value : output),
          },
        ];
  if (omittedCount > 0) {
    value.push({ type: "text", text: createOmittedToolAttachmentText(omittedCount) });
  }
  for (const attachment of keptAttachments) {
    const providerReadyAttachment = await prepare(attachment);
    if (providerReadyAttachment.type === "text") {
      value.push({ type: "text", text: providerReadyAttachment.text });
      continue;
    }
    const prepared = providerReadyAttachment.attachment;
    value.push({
      type: "file",
      mediaType: prepared.mediaType,
      data: { type: "data", data: prepared.data },
      ...(prepared.filename
        ? { filename: sanitizeAnthropicDocumentFilename(prepared.filename) }
        : {}),
      // Counted as reserved media on later steps (see the pass-1 scan).
      providerOptions: SYNTHETIC_TOOL_MEDIA_PART_METADATA,
    });
  }
  return { type: "content", value };
}

/**
 * Rounds of inline-media preparation per request. Each round prepares only the inline images
 * the cap keeps; an unreadable one becomes a text note and frees its slot, so the next round
 * plans again and prepares the older image that now fits. The bound keeps a flood of corrupt
 * images to a few cap-sized batches of header reads. Past it, an inline image the cap keeps
 * but no round prepared is evicted instead: unprepared bytes (oversized or unreadable) would
 * fail every later request, while losing it only costs context.
 */
const MAX_INLINE_MEDIA_PREPARE_ROUNDS = 3;

/**
 * Plans the caps and prepares the inline media they keep (see MAX_INLINE_MEDIA_PREPARE_ROUNDS).
 * Media is prepared for everything the parts cap keeps before the byte cap measures it: a
 * resize can shrink a screenshot several times, and measuring the original would drop media
 * that fits once prepared.
 */
async function planWithInlineMedia(
  input: ModelMessage[],
  prepare: AttachmentPreparer,
  maxMediaBytes = MAX_TOOL_MEDIA_BYTES_PER_REQUEST
) {
  let messages = input;
  for (let round = 0; ; round++) {
    const pools = collectToolMedia(messages);
    const partsPlan = planMediaCap(pools.order, partsOverCap(pools), 0);
    await measurePreparedExtractions(pools, partsPlan.omittedByPart, prepare, maxMediaBytes);
    const plan = planRequestMediaCap(pools, maxMediaBytes);
    if (round === MAX_INLINE_MEDIA_PREPARE_ROUNDS) {
      const evicted = new Set(plan.evictedSyntheticParts);
      for (const item of unpreparedInlineMedia(messages)) evicted.add(item);
      return { messages, pools, ...plan, evictedSyntheticParts: evicted };
    }
    const prepared = await prepareInlineMediaForProvider(messages, partsPlan.evictedSyntheticParts);
    if (prepared === messages) return { messages, pools, ...plan };
    messages = prepared;
  }
}

/** Inline tool-result media that no preparation round has read (see preparedInlineMedia). */
function unpreparedInlineMedia(messages: ModelMessage[]): object[] {
  return messages.flatMap((message) =>
    (message.role === "assistant" || message.role === "tool") && Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "content"
            ? part.output.value.filter(
                (item) =>
                  isInlineMediaItem(item) &&
                  !isSyntheticToolMediaPart(item) &&
                  !preparedInlineMedia.has(item)
              )
            : []
        )
      : []
  );
}

/**
 * Request-wide cap (r28 security): capture bounds bytes and per-container parts, not distinct
 * records, so a looped bridged media tool could otherwise fan out tens of thousands of
 * synthetic provider parts. Chronologically OLDEST tool media is dropped first, across both
 * kinds: media already in the request (synthetic parts, MCP images inside tool results) is
 * evicted, and new extractions are omitted behind bounded placeholders. One order for both
 * keeps a rebuild (which extracts every step's media again) and an in-turn step (which sees
 * earlier steps' media as synthetic parts) dropping the same items. The byte cap drops in the
 * same order until the request's media (reserved uploads included) fits `maxMediaBytes`.
 */
function planRequestMediaCap(pools: ToolMediaPools, maxMediaBytes: number) {
  const evictableBytes = pools.order.reduce(
    (sum, entry) => sum + entry.sizes.reduce((a, b) => a + b, 0),
    0
  );
  const overBytes = pools.reservedMediaBytes + evictableBytes - maxMediaBytes;
  return planMediaCap(pools.order, partsOverCap(pools), overBytes);
}

/** Evictable media items over the request-wide parts cap (reserved uploads count first). */
function partsOverCap(pools: ToolMediaPools): number {
  const budget = Math.max(0, MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST - pools.reservedMediaParts);
  return Math.max(0, pools.syntheticMediaParts.length + pools.totalAttachments - budget);
}

type ProviderReadyToolAttachment = Awaited<
  ReturnType<typeof prepareExtractedToolAttachmentForProvider>
>;
type AttachmentPreparer = (
  attachment: ExtractedToolAttachment
) => Promise<ProviderReadyToolAttachment>;

/**
 * prepareExtractedToolAttachmentForProvider with each raster prepared once per request: the
 * byte cap measures the prepared size and the emission sends those bytes, and the planning
 * rounds extract the same payloads again.
 */
function createAttachmentPreparer(): AttachmentPreparer {
  const rasters = new Map<string, Promise<ProviderReadyToolAttachment>>();
  return async (attachment) => {
    if (!isRasterAttachmentMediaType(attachment.mediaType)) {
      return prepareExtractedToolAttachmentForProvider(attachment);
    }
    const key = `${attachment.mediaType}\n${attachment.data}`;
    let prepared = rasters.get(key);
    if (prepared === undefined) {
      prepared = prepareExtractedToolAttachmentForProvider(attachment);
      rasters.set(key, prepared);
    }
    const result = await prepared;
    // The cache is keyed by bytes: keep this attachment's own filename.
    return result.type === "attachment"
      ? {
          type: "attachment",
          attachment: {
            ...attachment,
            data: result.attachment.data,
            mediaType: result.attachment.mediaType,
          },
        }
      : result;
  };
}

/**
 * Replaces the sizes of the extracted attachments the parts cap keeps with their prepared sizes,
 * newest first and one at a time, until the media fills `maxMediaBytes`: preparation decodes
 * (and may resize) each image, so a flood of large images is neither held at once nor prepared
 * past the point where the byte cap drops everything older anyway.
 */
async function measurePreparedExtractions(
  pools: ToolMediaPools,
  omittedByPart: ReadonlyMap<object, number>,
  prepare: AttachmentPreparer,
  maxMediaBytes: number
): Promise<void> {
  let remaining = maxMediaBytes - pools.reservedMediaBytes;
  for (const entry of [...pools.order].reverse()) {
    if (remaining < 0) return;
    const extraction = entry.extraction ? pools.extractionsByPart.get(entry.key) : undefined;
    remaining = await measureEntryNewestFirst(
      entry,
      extraction?.attachments ?? [],
      omittedByPart.get(entry.key) ?? 0,
      prepare,
      remaining
    );
  }
}

/** measurePreparedExtractions for one entry; returns the budget left after it. */
async function measureEntryNewestFirst(
  entry: ToolMediaPools["order"][number],
  attachments: ExtractedToolAttachment[],
  omitted: number,
  prepare: AttachmentPreparer,
  remaining: number
): Promise<number> {
  for (let index = entry.sizes.length - 1; index >= 0 && remaining >= 0; index--) {
    const attachment = index >= omitted ? attachments.at(index) : undefined;
    if (attachment !== undefined) {
      const result = await prepare(attachment);
      entry.sizes[index] = result.type === "text" ? 0 : result.attachment.data.length;
    }
    remaining -= entry.sizes[index];
  }
  return remaining;
}

/**
 * Pass 1 of extractToolMediaAsUserMessagesFromModelMessages: the tool-result parts to extract
 * and the media the request already carries, split into the cap's pools.
 */
function collectToolMedia(messages: ModelMessage[]) {
  // Pass 1 — extract once per tool-result part. The request-wide media cap
  // needs the TOTAL before any emission so the NEWEST attachments survive,
  // and the extraction walk must not run twice per part.
  const pools: ToolMediaPools = {
    extractionsByPart: new Map(),
    totalAttachments: 0,
    reservedMediaParts: 0,
    reservedMediaBytes: 0,
    syntheticMediaParts: [],
    order: [],
  };
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) collectMessageMedia(part, pools);
    if (message.role !== "assistant" && message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") collectToolResultMedia(part, pools);
    }
  }
  return pools;
}

/**
 * Existing media parts share the same per-request provider limits as new
 * extractions (r31), but they split into two pools:
 * - reserved: genuine user uploads (unmarked) — consume the allowance and
 *   are never evicted.
 * - synthetic tool media (marker from a prior history-level extraction) —
 *   evictable oldest-first so a fresh screenshot from the current tool call
 *   still reaches the model at saturation (r34).
 */
interface ToolMediaPools {
  extractionsByPart: Map<object, NonNullable<ReturnType<typeof extractAttachmentsFromToolOutput>>>;
  totalAttachments: number;
  reservedMediaParts: number;
  reservedMediaBytes: number;
  syntheticMediaParts: unknown[];
  /**
   * Evictable media and extractions in message order, oldest first (see planMediaCap), with the
   * payload size of each item (one for an existing part, one per attachment of an extraction).
   */
  order: Array<{ key: object; sizes: number[]; extraction: boolean }>;
}

/**
 * Drops the oldest media items of `order` until `overParts` items and `overBytes` bytes are
 * gone: evicts existing ones, omits extractions.
 */
function planMediaCap(order: ToolMediaPools["order"], overParts: number, overBytes: number) {
  const evictedSyntheticParts = new Set<unknown>();
  const omittedByPart = new Map<object, number>();
  let parts = overParts;
  let bytes = overBytes;
  for (const entry of order) {
    if (parts <= 0 && bytes <= 0) break;
    let dropped = 0;
    while (dropped < entry.sizes.length && (parts > 0 || bytes > 0)) {
      parts--;
      bytes -= entry.sizes[dropped];
      dropped++;
    }
    if (entry.extraction) omittedByPart.set(entry.key, dropped);
    else evictedSyntheticParts.add(entry.key);
  }
  return { evictedSyntheticParts, omittedByPart };
}

function addEvictableMedia(pools: ToolMediaPools, parts: object[]): void {
  pools.syntheticMediaParts.push(...parts);
  for (const key of parts) {
    pools.order.push({ key, sizes: [mediaPayloadLength(key)], extraction: false });
  }
}

/**
 * Wire size of a media part's payload: base64 characters, or the base64 length of raw bytes.
 * Reads `image` (ImagePart), `data` (FilePart, tool-result media items) and the nested
 * `{ type: "data", data }` shape of mcpToModelOutput.
 */
function mediaPayloadLength(part: unknown): number {
  const record = part as { image?: unknown; data?: unknown };
  return payloadLength(record.image ?? record.data);
}

function payloadLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value instanceof URL) return value.href.length;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return Math.ceil(value.byteLength / 3) * 4;
  }
  if (typeof value === "object" && value !== null && "data" in value) {
    return payloadLength((value as { data: unknown }).data);
  }
  return 0;
}

function collectMessageMedia(part: unknown, pools: ToolMediaPools): void {
  const partType = (part as { type?: unknown }).type;
  if (partType !== "image" && partType !== "file") return;
  if (isSyntheticToolMediaPart(part)) {
    addEvictableMedia(pools, [part as object]);
  } else {
    pools.reservedMediaParts++;
    pools.reservedMediaBytes += mediaPayloadLength(part);
  }
}

function collectToolResultMedia(part: ToolResultPart, pools: ToolMediaPools): void {
  const extracted = extractAttachmentsFromToolOutput(part.output as unknown);
  if (extracted == null) {
    // Media a tool result carries inline stays where it is: MCP images (mcpToModelOutput,
    // unmarked) and media an earlier extraction inlined after a deferred server tool (marked,
    // see holdsDeferredProviderToolCall). Both are evictable oldest-first like synthetic tool
    // media, or a screenshot loop could pass the provider's limit, and a rebuild (which
    // extracts that media again) and an in-turn step would drop different items.
    addEvictableMedia(pools, inlineToolResultMedia(part.output));
    return;
  }
  // This part is extracted again, which leaves its inline media in place: it reserves its share.
  if (part.output.type === "content") {
    const reserved = part.output.value.filter(isSyntheticToolMediaPart);
    pools.reservedMediaParts += reserved.length;
    for (const item of reserved) pools.reservedMediaBytes += mediaPayloadLength(item);
  }
  pools.extractionsByPart.set(part, extracted);
  pools.totalAttachments += extracted.attachments.length;
  pools.order.push({
    key: part,
    sizes: extracted.attachments.map((attachment) => attachment.data.length),
    extraction: true,
  });
}

/** Media items a tool result carries inline (see collectToolResultMedia). */
function inlineToolResultMedia(output: ToolResultOutput): object[] {
  if (output.type !== "content") return [];
  return output.value.filter(isInlineMediaItem);
}

function isInlineMediaItem(item: ContentOutputItem): boolean {
  const type = (item as { type?: unknown }).type;
  return type === "file" || type === "file-data" || type === "image-data";
}

/** Replaces evicted inline media of one tool result with one cap note (same part if none). */
function evictToolResultMedia(part: ToolResultPart, evicted: ReadonlySet<unknown>): ToolResultPart {
  if (evicted.size === 0 || part.output.type !== "content") return part;
  const value = part.output.value;
  const kept = value.filter((item) => !evicted.has(item));
  const evictedHere = value.length - kept.length;
  if (evictedHere === 0) return part;
  const note = { type: "text" as const, text: createOmittedToolAttachmentText(evictedHere) };
  return { ...part, output: { type: "content", value: [...kept, note] } };
}

/**
 * Prepared inline media by item (original or rewritten). StreamManager runs this transform before every step
 * on the same growing message list, and the SDK keeps each step's tool-result items (and the
 * earlier step transforms keep media item identity), so a screenshot loop reads each image
 * header once instead of once per step. A rebuild creates new items: once per request.
 */
const preparedInlineMedia = new WeakMap<object, Promise<ContentOutputItem>>();

/**
 * Prepares the media tool results carry inline (see collectToolResultMedia) for the provider.
 * MCP images skip extraction, so this is their only self-healing: oversized images are resized
 * and unreadable ones become a text note, as the MuxMessage-level extraction once did on
 * replay. The in-turn step and the rebuild both run it, so a provider-ready image keeps the
 * same bytes in both. Returns the same array when nothing changes.
 */
async function prepareInlineMediaForProvider(
  messages: ModelMessage[],
  evicted: ReadonlySet<unknown>
): Promise<ModelMessage[]> {
  const result = await Promise.all(
    messages.map((message) => prepareMessageInlineMedia(message, evicted))
  );
  return result.every((message, index) => message === messages[index]) ? messages : result;
}

async function prepareMessageInlineMedia(
  message: ModelMessage,
  evicted: ReadonlySet<unknown>
): Promise<ModelMessage> {
  if (message.role !== "assistant" && message.role !== "tool") return message;
  if (!Array.isArray(message.content)) return message;
  const content: unknown[] = await Promise.all(
    message.content.map((part) =>
      part.type === "tool-result"
        ? prepareToolResultInlineMedia(part, evicted)
        : Promise.resolve(part)
    )
  );
  if (content.every((part, index) => part === message.content[index])) return message;
  // The content arrays are structurally identical for both roles (see the main loop).
  const rewritten: Record<string, unknown> = { ...message, content };
  return rewritten as ModelMessage;
}

async function prepareToolResultInlineMedia(
  part: ToolResultPart,
  evicted: ReadonlySet<unknown>
): Promise<ToolResultPart> {
  if (part.output.type !== "content") return part;
  const value = part.output.value;
  // Evicted items never reach the provider: leave them for evictToolResultMedia, unread.
  const prepared = await Promise.all(
    value.map((item) => (evicted.has(item) ? Promise.resolve(item) : prepareInlineMediaItem(item)))
  );
  if (prepared.every((item, index) => item === value[index])) return part;
  return { ...part, output: { type: "content", value: prepared } };
}

function prepareInlineMediaItem(item: ContentOutputItem): Promise<ContentOutputItem> {
  if (!isInlineMediaItem(item)) return Promise.resolve(item);
  let prepared = preparedInlineMedia.get(item);
  if (prepared === undefined) {
    prepared = prepareInlineRasterItem(item).then((result) => {
      // The SDK can carry the transformed step messages into the next step, so a resized
      // item comes back under its new identity: it is provider-ready too.
      if (result !== item) preparedInlineMedia.set(result, Promise.resolve(result));
      return result;
    });
    preparedInlineMedia.set(item, prepared);
  }
  return prepared;
}

/**
 * Resizes an oversized inline raster (prepareExtractedToolAttachmentForProvider) or replaces
 * unreadable bytes with its note. Returns the same item when it is provider-ready already.
 */
async function prepareInlineRasterItem(item: ContentOutputItem): Promise<ContentOutputItem> {
  const raster = inlineRaster(item);
  if (raster == null) return item;
  const prepared = await prepareExtractedToolAttachmentForProvider(raster);
  if (prepared.type === "text") return { type: "text", text: prepared.text };
  const { data, mediaType } = prepared.attachment;
  if (data === raster.data && mediaType === raster.mediaType) return item;
  // Same item shape (see inlineRaster), new bytes.
  const rewritten: Record<string, unknown> = {
    ...item,
    mediaType,
    data: raster.nested ? { type: "data", data } : data,
  };
  return rewritten as ContentOutputItem;
}

/** The base64 raster an unmarked inline media item carries, or null for anything else. */
function inlineRaster(
  item: ContentOutputItem
): { data: string; mediaType: string; nested: boolean } | null {
  if (isSyntheticToolMediaPart(item)) return null;
  const record = item as { mediaType?: unknown; data?: unknown };
  if (typeof record.mediaType !== "string" || !isRasterAttachmentMediaType(record.mediaType)) {
    return null;
  }
  // mcpToModelOutput emits `file` parts with `{ type: "data", data }`; older shapes hold the
  // base64 string directly.
  const nested = (record.data as { type?: unknown } | null)?.type === "data";
  const data = nested ? (record.data as { data?: unknown }).data : record.data;
  return typeof data === "string" ? { data, mediaType: record.mediaType, nested } : null;
}

/**
 * Replaces evicted synthetic tool-media parts in a user message with one
 * bounded omission note (r34). Only parts identified by the pass-1 scan are
 * touched; genuine user uploads never enter the evicted set.
 */
function evictSyntheticMediaParts(
  message: Extract<ModelMessage, { role: "user" }>,
  evictedSyntheticParts: ReadonlySet<unknown>
): ModelMessage {
  if (evictedSyntheticParts.size === 0 || !Array.isArray(message.content)) return message;
  let evictedHere = 0;
  for (const part of message.content) {
    if (evictedSyntheticParts.has(part)) evictedHere++;
  }
  if (evictedHere === 0) return message;

  const newContent: Array<TextPart | ImagePart | FilePart> = [];
  let noteInserted = false;
  for (const part of message.content) {
    if (!evictedSyntheticParts.has(part)) {
      newContent.push(part);
      continue;
    }
    if (!noteInserted) {
      noteInserted = true;
      newContent.push({
        type: "text",
        text: createOmittedToolAttachmentText(evictedHere),
      });
    }
  }
  return { ...message, content: newContent };
}

async function createSyntheticUserMessage(
  keptAttachments: ExtractedToolAttachment[],
  omittedCount: number,
  totalExtracted: number,
  prepare: AttachmentPreparer
): Promise<ModelMessage> {
  const content: Array<TextPart | ImagePart | FilePart> = [
    {
      type: "text",
      text: createToolAttachmentSummaryText(totalExtracted),
    },
  ];

  for (const attachment of keptAttachments) {
    const providerReadyAttachment = await prepare(attachment);
    if (providerReadyAttachment.type === "text") {
      content.push({
        type: "text",
        text: providerReadyAttachment.text,
      });
      continue;
    }

    const preparedAttachment = providerReadyAttachment.attachment;
    if (preparedAttachment.mediaType.startsWith("image/")) {
      content.push({
        type: "image",
        image: preparedAttachment.data,
        mediaType: preparedAttachment.mediaType,
        // Marks the part evictable under the request-wide media cap (r34) —
        // matters when these messages re-enter the transform (replay).
        providerOptions: SYNTHETIC_TOOL_MEDIA_PART_METADATA,
      });
      continue;
    }

    content.push({
      type: "file",
      data: preparedAttachment.data,
      mediaType: preparedAttachment.mediaType,
      providerOptions: SYNTHETIC_TOOL_MEDIA_PART_METADATA,
      ...(preparedAttachment.filename
        ? {
            filename: sanitizeAnthropicDocumentFilename(preparedAttachment.filename),
          }
        : {}),
    });
  }
  if (omittedCount > 0) {
    content.splice(1, 0, {
      type: "text",
      text: createOmittedToolAttachmentText(omittedCount),
    });
  }

  return {
    role: "user",
    content,
  };
}
