/**
 * Message pipeline: transforms XumMessages into provider-ready ModelMessages.
 *
 * This module extracts the message preparation pipeline from `streamMessage()`,
 * making the sequential transform steps explicit and testable.
 *
 * The pipeline is purely functional — it has no service dependencies (`this.*`).
 * All contextual data is passed via the options object.
 */

import { convertToModelMessages, type AssistantModelMessage, type ModelMessage } from "ai";
import { applyToolOutputRedaction } from "@/browser/utils/messages/applyToolOutputRedaction";
import { sanitizeToolInputs } from "@/browser/utils/messages/sanitizeToolInput";
import { inlineSvgAsTextForProvider } from "@/node/utils/messages/inlineSvgAsTextForProvider";
import { renderPluginHookContextForProvider } from "@/node/utils/messages/renderPluginHookContextForProvider";
import {
  neutralizeAgentEnvelopeLookalikesForProvider,
  replayAgentMessagePayloadsAsToolResults,
} from "@/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider";
import { extractToolMediaAsUserMessagesFromModelMessages } from "@/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages";
import { sanitizeAnthropicPdfFilenames } from "@/node/utils/messages/sanitizeAnthropicDocumentFilename";
import { convertDataUriFilePartsForSdk } from "@/node/utils/messages/convertDataUriFilePartsForSdk";
import { insertStepStartPartsForSdk } from "@/node/utils/messages/insertStepStartPartsForSdk";
import { prepareMcpReplay } from "@/node/services/mcpModelOutput";
import { planAnthropicThinkingStrip } from "@/node/utils/messages/anthropicThinkingReplay";
import { attachReasoningReplayMetadata } from "@/node/utils/messages/reasoningProviderOptions";
import { attachToolCallReplayMetadata } from "@/node/utils/messages/toolCallReplayMetadata";
import type { MuxMessage } from "@/common/types/message";
import type { PostCompactionAttachment } from "@/common/types/attachment";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { anthropicBindsThinkingToPrefix, type ThinkingLevel } from "@/common/types/thinking";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import {
  transformModelMessages,
  validateAnthropicCompliance,
  injectAgentTransition,
  injectPostCompactionAttachments,
} from "@/browser/utils/messages/modelMessageTransform";
import {
  applyNativeToolSearchReplay,
  dedupeNativeToolReferences,
  normalizeLegacyToolSearchMessages,
} from "@/common/utils/tools/toolCatalog";
import { applyCacheControl, type AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import { log } from "./log";

/** Options for the full message preparation pipeline. */
export interface PrepareMessagesOptions {
  /** Pre-filtered messages (with interrupted-sentinel already added). */
  messagesWithSentinel: MuxMessage[];
  /** Active agent ID for transition injection. */
  effectiveAgentId: string;
  /** Tool names for mode-transition sentinel detection. */
  toolNamesForSentinel: string[];
  /** Plan content for plan→exec handoff injection. */
  planContentForTransition?: string;
  /** Plan file path for transition context. */
  planFilePath?: string;
  /** Post-compaction attachments (plan file, loaded skills, edited files). */
  postCompactionAttachments?: PostCompactionAttachment[] | null;
  /** Canonical provider name for provider-specific transforms. */
  providerForMessages: string;
  /** Thinking level for provider-specific behavior. */
  effectiveThinkingLevel: ThinkingLevel;
  /** Full model string (used for cache control). */
  modelString: string;
  /**
   * Providers config for cache-control eligibility: gateway-scoped Coder
   * strings (coder:<instance>/<model>) resolve their wire protocol from
   * instance metadata, so Anthropic cache markers apply to custom-named
   * Anthropic instances too.
   */
  providersConfig?: ProvidersConfigMap | null;
  /** Optional Anthropic cache TTL override for prompt caching. */
  anthropicCacheTtl?: AnthropicCacheTtl | null;
  /** Workspace ID (used only for debug logging). */
  workspaceId: string;
  /** Drop every tool attachment (see AssemblePromptPayloadOptions.dropToolMedia). */
  dropToolMedia?: boolean;
  /**
   * Tools the request marks for native Anthropic deferred loading. Non-empty
   * only in native tool-search mode, where replayed tool_catalog_search results
   * become the same tool_reference output the live turn sent.
   */
  deferLoadingToolNames?: ReadonlySet<string>;
  /**
   * Rows searched for the Anthropic thinking-repair receipt; defaults to messagesWithSentinel.
   * The empty-row filter drops a repaired turn that produced no output, so callers that
   * filter pass the rows from before it (#5886).
   */
  replayReceiptMessages?: MuxMessage[];
  /**
   * providerOptions namespace the request's client reads tool-call thought
   * signatures from (resolveRequestProviderOptionsNamespaceKey). Unset sends
   * none, as before signatures were persisted.
   */
  toolCallReplayNamespace?: string;
}

/**
 * Run the full message preparation pipeline.
 *
 * Transforms pre-filtered `XumMessage[]` into provider-ready `ModelMessage[]` by:
 * 1. Injecting agent-transition context (plan→exec handoff)
 * 2. Injecting post-compaction attachments
 * 3. Redacting heavy tool outputs
 * 4. Sanitizing tool inputs
 * 5. Inlining SVG attachments as text
 * 6. Neutralizing <mux_agent_message> lookalikes by who wrote them (peer-envelope provenance),
 *    then replaying authentic agent-message payload rows as tool results
 * 7. Sanitizing PDF filenames for Anthropic
 * 8. Extracting tool-result media as user message attachments
 * 9. Rewriting data-URI file parts to SDK-safe inline base64
 * 10. Converting to Vercel AI SDK ModelMessage format, split at persisted step boundaries
 * 11. Self-healing: filtering empty/whitespace assistant messages
 * 12. Applying provider-specific message transforms
 * 13. Applying cache control headers
 * 14. Validating Anthropic compliance (logs warnings only)
 *
 * Log purity: this pipeline never reads live workspace state (disk, file
 * trackers). File-change notifications and @file mention snapshots are
 * materialized into chat.jsonl by AgentSession before the request is built,
 * so replaying the same history always produces the same provider messages.
 * Old histories that predate send-time @mention materialization simply keep
 * their @mentions as plain text — they still build, just without file content.
 */
export async function prepareMessagesForProvider(
  opts: PrepareMessagesOptions
): Promise<ModelMessage[]> {
  const {
    messagesWithSentinel,
    effectiveAgentId,
    toolNamesForSentinel,
    planContentForTransition,
    planFilePath,
    postCompactionAttachments,
    providerForMessages,
    effectiveThinkingLevel,
    modelString,
    providersConfig,
    anthropicCacheTtl,
    workspaceId,
    deferLoadingToolNames,
    replayReceiptMessages,
    toolCallReplayNamespace,
    dropToolMedia,
  } = opts;

  // --- XumMessage-level transforms ---

  // Inject agent transition context with plan content (for plan→exec handoff)
  const messagesWithAgentContext = injectAgentTransition(
    messagesWithSentinel,
    effectiveAgentId,
    toolNamesForSentinel,
    planContentForTransition,
    planContentForTransition ? planFilePath : undefined
  );

  // Inject post-compaction attachments (plan file, loaded skills, edited files) after compaction summary
  const messagesWithPostCompaction = injectPostCompactionAttachments(
    messagesWithAgentContext,
    postCompactionAttachments
  );

  // Apply centralized tool-output redaction BEFORE converting to provider ModelMessages.
  // Keeps the persisted/UI history intact while trimming heavy fields for the request.
  const redactedForProvider = applyToolOutputRedaction(messagesWithPostCompaction);
  log.debug_obj(`${workspaceId}/2a_redacted_messages.json`, redactedForProvider);

  // Sanitize tool inputs to ensure they are valid objects (not strings or arrays).
  // Fixes cases where corrupted data in history has malformed tool inputs
  // that would cause API errors like "Input should be a valid dictionary".
  const sanitizedMessages = sanitizeToolInputs(redactedForProvider);
  log.debug_obj(`${workspaceId}/2b_sanitized_messages.json`, sanitizedMessages);

  // Inline SVG user attachments as text (providers generally don't accept image/svg+xml).
  // Request-only — does not mutate persisted history.
  const messagesWithInlinedSvg = inlineSvgAsTextForProvider(sanitizedMessages);

  // Rename the agent-message wrapper and its labels by who wrote them (the user, the model, a
  // quoted source). Only an authentic payload row keeps its envelope, and the replay below turns
  // it into a tool result, so no exact wrapper reaches the provider.
  const messagesWithNeutralizedEnvelopes =
    neutralizeAgentEnvelopeLookalikesForProvider(messagesWithInlinedSvg);

  // Agent messages reach the model as tool results, never as its own assistant text (which
  // models imitate). Must follow the neutralizer, which decides authenticity.
  const messagesWithAgentMessageResults = replayAgentMessagePayloadsAsToolResults(
    messagesWithNeutralizedEnvelopes
  );

  // Render prompt-hook context into its user message (never the system prompt).
  const messagesWithHookContext = renderPluginHookContextForProvider(
    messagesWithAgentMessageResults
  );

  // Sanitize PDF filenames for Anthropic (request-only, preserves original in UI/history).
  // Anthropic rejects document names containing periods, underscores, etc.
  const messagesWithSanitizedPdf =
    providerForMessages === "anthropic"
      ? sanitizeAnthropicPdfFilenames(messagesWithHookContext)
      : messagesWithHookContext;

  // Rewrite user file-part data URIs to raw base64 payloads before SDK conversion.
  // convertToModelMessages maps FileUIPart.url -> FilePart.data; keeping data: URLs here
  // can trigger URL-download validation in downstream provider utilities.
  const messagesWithSdkSafeFileParts = convertDataUriFilePartsForSdk(messagesWithSanitizedPdf);

  // Mirror persisted reasoning replay data (signatures, encrypted reasoning) into
  // providerMetadata, the only field convertToModelMessages forwards to the request.
  // Tool calls get their thought signatures back the same way (callProviderMetadata).
  const messagesWithReasoningReplay = attachToolCallReplayMetadata(
    attachReasoningReplayMetadata(messagesWithSdkSafeFileParts),
    toolCallReplayNamespace
  );

  // Preserved thinking: a thinking-replay receipt (MuxMetadata.anthropicThinkingReplay) says a
  // request of that turn sent earlier Anthropic thinking without its blocks. Removed blocks
  // must never come back: putting them back invalidates every block produced while they were
  // gone, so the next turn would 400 and pay the repair again. Blocks the turn kept sending
  // after the strip stay (anthropicThinkingReplayFromStep), or every later turn would rewrite
  // the previous turn's tail (prompt-cache prefix). Mark here, while part indices still match
  // the persisted step boundaries; the strip runs after conversion and the provider transforms.
  const thinkingStrip = planAnthropicThinkingStrip(
    providerForMessages,
    messagesWithReasoningReplay,
    replayReceiptMessages ?? messagesWithSentinel
  );

  // Restore each assistant row's step boundaries, so the rebuild splits messages where the
  // in-turn steps did (prompt-cache prefix). Last: every transform above keeps assistant parts
  // 1:1, so the persisted stepStartPartIndices still point at the right parts.
  // MCP results replay through the toModelOutput their in-turn step used (parts stay 1:1).
  const mcpReplay = prepareMcpReplay(thinkingStrip.messages);
  const messagesWithStepStarts = insertStepStartPartsForSdk(mcpReplay.messages);

  // --- Convert to ModelMessage format ---

  // Type assertion needed because XumMessage has custom tool parts for interrupted tools
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
  const rawModelMessages = await convertToModelMessages(messagesWithStepStarts as any, {
    // Drop unfinished tool calls (input-streaming/input-available) so downstream
    // transforms only see tool calls that actually produced outputs.
    ignoreIncompleteToolCalls: true,
    tools: mcpReplay.tools,
  });

  // --- ModelMessage-level transforms ---

  // Rewrite supported tool-result attachments to small text placeholders + file parts, so
  // providers do not read large base64 payloads as text. Runs on ModelMessages, the same
  // transform StreamManager applies to every in-turn step (transformStepMessages): each image
  // lands right after its own step's tool result. The MuxMessage-level extraction this
  // replaces appended it after the whole assistant row instead. Every later thinking block of
  // that turn then lost part of its prefix, and Anthropic rejected it ("Content that preceded
  // this block when it was created is missing").
  const messagesWithToolMediaExtracted = await extractToolMediaAsUserMessagesFromModelMessages(
    rawModelMessages,
    {
      dropToolMedia,
    }
  );

  const modelMessages = applyNativeToolSearchReplay(
    normalizeLegacyToolSearchMessages(
      sanitizeAssistantModelMessages(messagesWithToolMediaExtracted, workspaceId)
    ),
    deferLoadingToolNames ?? new Set()
  );

  log.debug_obj(`${workspaceId}/2_model_messages.json`, modelMessages);

  // Apply ModelMessage transforms based on provider requirements
  const transformedMessages = transformModelMessages(modelMessages, providerForMessages, {
    anthropicThinkingEnabled:
      providerForMessages === "anthropic" && effectiveThinkingLevel !== "off",
    // At "off", neither `between_tools` (Sonnet 5.5) nor `disabled` (Haiku 5.5) carries
    // blockBinding, and this replay is not append-only (see buildProviderOptions), so a
    // history block with a changed prefix would 400 on enforced accounts. Strip
    // history-side blocks: #5086's "strip from the edited turn onward", applied to every
    // turn, since a system prompt or tools change edits every block's prefix. Blocks the
    // current turn produces between steps still replay.
    anthropicStripReasoning:
      providerForMessages === "anthropic" &&
      effectiveThinkingLevel === "off" &&
      anthropicBindsThinkingToPrefix(resolveModelForMetadata(modelString, providersConfig ?? null)),
  });

  // The receipt's strip, planned above (an old receipt strips the whole segment).
  const segmentMessages = thinkingStrip.strip(transformedMessages);

  // Dedupe after transformModelMessages: its orphan strip (self-healing for
  // interrupted/corrupted history) can remove a result whose reference would
  // otherwise consume a tool's single dedupe slot, unloading the tool from the
  // final request. Decide against the transcript the provider actually sees.
  const dedupedMessages = dedupeNativeToolReferences(segmentMessages);

  // Apply cache control for Anthropic models AFTER transformation
  const finalMessages = applyCacheControl(
    dedupedMessages,
    modelString,
    anthropicCacheTtl,
    providersConfig
  );

  log.debug_obj(`${workspaceId}/3_final_messages.json`, finalMessages);

  // Validate the messages meet Anthropic requirements (Anthropic only)
  if (providerForMessages === "anthropic") {
    const validation = validateAnthropicCompliance(finalMessages);
    if (!validation.valid) {
      log.error(`Anthropic compliance validation failed: ${validation.error ?? "unknown error"}`);
      // Continue anyway, as the API might be more lenient
    }
  }

  return finalMessages;
}

type AssistantContentArray = Exclude<AssistantModelMessage["content"], string>;
type AssistantContentPart = AssistantContentArray[number];

function isTextPart(
  part: AssistantContentPart
): part is Extract<AssistantContentPart, { type: "text" }> {
  return part.type === "text";
}

function normalizeAssistantContent(content: AssistantContentArray): AssistantContentArray {
  let changed = false;
  const coalesced: AssistantContentArray = [];

  for (const part of content) {
    const lastPart = coalesced.at(-1);
    if (isTextPart(part) && lastPart && isTextPart(lastPart)) {
      // Preserve provider-emitted whitespace separators before filtering whitespace-only
      // blocks; dropping a standalone "\n\n" delta can corrupt headings in future prompts.
      lastPart.text += part.text;
      changed = true;
      continue;
    }

    coalesced.push(isTextPart(part) ? { ...part } : part);
  }

  const filtered = coalesced.filter(
    (part): part is AssistantContentPart => !isTextPart(part) || part.text.trim().length > 0
  );

  return changed || filtered.length !== content.length ? filtered : content;
}

/**
 * Self-healing: filter empty or whitespace-only assistant model messages.
 *
 * The SDK's `ignoreIncompleteToolCalls` can drop all parts from a message,
 * leaving an assistant with an empty content array. The API rejects these with
 * "all messages must have non-empty content except for the optional final
 * assistant message".
 *
 * Anthropic also rejects text content blocks that contain only whitespace
 * (e.g. "\n\n"). This can happen after an interrupted stream where we
 * persisted a whitespace-only text delta (often the first text after thinking).
 *
 * Kept provider-agnostic and request-only (does not mutate persisted history).
 */
export function sanitizeAssistantModelMessages(
  messages: ModelMessage[],
  workspaceId?: string
): ModelMessage[] {
  const result = messages.flatMap<ModelMessage>((msg): ModelMessage[] => {
    if (msg.role !== "assistant") {
      return [msg];
    }

    if (typeof msg.content === "string") {
      return msg.content.trim().length > 0 ? [msg] : [];
    }

    if (!Array.isArray(msg.content)) {
      return [];
    }

    const normalizedContent = normalizeAssistantContent(msg.content);

    if (normalizedContent.length === 0) {
      return [];
    }

    // Avoid mutating the original message (which can be reused in debug logging).
    if (normalizedContent === msg.content) {
      return [msg];
    }

    return [{ ...msg, content: normalizedContent }];
  });

  if (result.length < messages.length) {
    log.debug(
      `Self-healing: Filtered ${messages.length - result.length} empty ModelMessage(s)${workspaceId ? ` [${workspaceId}]` : ""}`
    );
  }

  return result;
}
