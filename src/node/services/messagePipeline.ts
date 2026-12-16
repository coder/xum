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
import { redactToolOutputsForModel } from "@/browser/utils/messages/applyToolOutputRedaction";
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
import { answerInterruptedToolCalls } from "@/node/utils/messages/answerInterruptedToolCalls";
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
  agentTransitionNote,
  coalesceAssistantParts,
  transformModelMessages,
  validateAnthropicCompliance,
  injectAgentTransition,
  injectPostCompactionAttachments,
  type AnthropicThinkingReplay,
  type RequestAgentTransition,
  type RowAfter,
} from "@/browser/utils/messages/modelMessageTransform";
import { anthropicModelUsesAdaptiveThinking } from "@/common/utils/ai/providerOptions";
import {
  applyNativeToolSearchReplay,
  dedupeNativeToolReferences,
  normalizeLegacyToolSearchMessages,
} from "@/common/utils/tools/toolCatalog";
import { applyCacheControl, type AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import {
  anthropicServerToolsForClient,
  holdOpenServerToolCalls,
  placeDeferredServerToolResults,
  serverToolResultPlacement,
} from "@/node/utils/messages/anthropicServerToolReplay";
import { log } from "./log";

/** The rows of one provider request: never none, since a request sends at least one message. */
export type ProviderRows = [MuxMessage, ...MuxMessage[]];

/** What the user reads when a send has no row to send (SendMessageError `nothing_to_send`). */
export const NOTHING_TO_SEND_MESSAGE =
  "This chat has nothing to send: none of its messages reach the model. Send a message, or run /clear to start over.";

/** A request builder found no row to send, so no provider request is made. */
export class NoProviderRowsError extends Error {
  constructor(builder: string) {
    super(`${builder}: no message to send`);
    this.name = "NoProviderRowsError";
  }
}

/**
 * The rows a request builder sends, refused before any provider request when there are none.
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q11): no law; the pipeline's
 * input is typed non-empty at its callers.
 */
export function requireProviderRows(rows: MuxMessage[], builder: string): ProviderRows {
  if (rows.length === 0) throw new NoProviderRowsError(builder);
  return rows as ProviderRows;
}

/** Options for the full message preparation pipeline. */
export interface PrepareMessagesOptions {
  /** Pre-filtered messages (with interrupted-sentinel already added); requireProviderRows. */
  messagesWithSentinel: ProviderRows;
  /** Active agent ID for transition injection. */
  effectiveAgentId: string;
  /** Tool names for mode-transition sentinel detection. */
  toolNamesForSentinel: string[];
  /**
   * The history row that records the request's agent switch note (requestAgentTransition): the
   * newest row the request sends, which the note follows, or with agentTransitionBefore the user
   * row the turn's send wrote, which the note precedes. Unset: the note follows the last message.
   */
  agentTransitionRowId?: string;
  /** The note goes right before agentTransitionRowId's row (AgentTransitionRecord.before). */
  agentTransitionBefore?: boolean;
  /**
   * The request-only rows sent after a history row, by row id (the MCP Apps context blocks a
   * resume or retry added there, placeRequestContext): each goes among the row's agent switch
   * notes where it went out (injectAgentTransition).
   */
  afterRows?: ReadonlyMap<string, readonly RowAfter[]>;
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
 * 1. Putting in the agent switch notes: the one each earlier turn recorded, and this request's
 *    own (with the plan on a plan→exec handoff)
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
 * Steps 1-13 are convertMessagesForProvider and step 14 is reportProviderMessages, so a caller
 * that reports the messages itself (assemblePromptPayload) runs the pipeline without its logs.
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
  const messages = await convertMessagesForProvider(opts);
  reportProviderMessages(opts.workspaceId, opts.providerForMessages, messages);
  return messages;
}

/**
 * Debug output for a request's provider messages, which change nothing it sends: the final
 * messages as a debug file, and an Anthropic tool-call order the API would reject as an error
 * log (the request goes out anyway, as the API might be more lenient).
 */
export function reportProviderMessages(
  workspaceId: string,
  providerForMessages: string,
  messages: ModelMessage[]
): void {
  log.debug_obj(`${workspaceId}/3_final_messages.json`, messages);
  if (providerForMessages !== "anthropic") return;
  const validation = validateAnthropicCompliance(messages);
  if (!validation.valid) {
    log.error(`Anthropic compliance validation failed: ${validation.error ?? "unknown error"}`);
  }
}

/**
 * The agent switch note this request sends (agentTransitionNote) and the row it goes next to,
 * which records it (MuxMetadata.agentTransition).
 */
export function requestAgentTransition(
  opts: PrepareMessagesOptions
): RequestAgentTransition | undefined {
  const text = agentTransitionNote(
    opts.messagesWithSentinel,
    opts.effectiveAgentId,
    opts.toolNamesForSentinel,
    opts.planContentForTransition,
    opts.planContentForTransition ? opts.planFilePath : undefined
  );
  if (text === undefined) return undefined;
  const rows = opts.messagesWithSentinel;
  const rowId = opts.agentTransitionRowId ?? rows[rows.length - 1].id;
  const record = { agentId: opts.effectiveAgentId, text };
  return {
    rowId,
    record: opts.agentTransitionBefore === true ? { ...record, before: true } : record,
  };
}

/** The pipeline of prepareMessagesForProvider without its debug output (reportProviderMessages). */
export async function convertMessagesForProvider(
  opts: PrepareMessagesOptions
): Promise<ModelMessage[]> {
  const {
    messagesWithSentinel,
    postCompactionAttachments,
    providerForMessages,
    effectiveThinkingLevel,
    modelString,
    providersConfig,
    anthropicCacheTtl,
    deferLoadingToolNames,
    replayReceiptMessages,
    toolCallReplayNamespace,
    dropToolMedia,
  } = opts;

  // --- XumMessage-level transforms ---

  // Agent switch notes, with the plan on a plan→exec handoff, and the rows sent among them.
  const messagesWithAgentContext = injectAgentTransition(
    messagesWithSentinel,
    requestAgentTransition(opts),
    opts.afterRows
  );

  // Inject post-compaction attachments (plan file, loaded skills, edited files) after compaction summary
  const messagesWithPostCompaction = injectPostCompactionAttachments(
    messagesWithAgentContext,
    postCompactionAttachments
  );

  // Apply centralized tool-output redaction BEFORE converting to provider ModelMessages.
  // Keeps the persisted/UI history intact while trimming heavy fields for the request.
  const redactedForProvider = redactToolOutputsForModel(messagesWithPostCompaction);

  // Sanitize tool inputs to ensure they are valid objects (not strings or arrays).
  // Fixes cases where corrupted data in history has malformed tool inputs
  // that would cause API errors like "Input should be a valid dictionary".
  const sanitizedMessages = sanitizeToolInputs(redactedForProvider);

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

  // Native Anthropic web searches replay natively only to an Anthropic Messages client.
  const messagesForClient = anthropicServerToolsForClient(
    messagesWithSdkSafeFileParts,
    providerForMessages,
    toolCallReplayNamespace
  );

  // Mirror persisted reasoning replay data (signatures, encrypted reasoning) into
  // providerMetadata, the only field convertToModelMessages forwards to the request.
  // Tool calls get their thought signatures back the same way (callProviderMetadata).
  const messagesWithReasoningReplay = attachToolCallReplayMetadata(
    attachReasoningReplayMetadata(messagesForClient),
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
  // MCP results replay through the toModelOutput their in-turn step used, and a thrown tool's
  // result as the error text it sent (parts stay 1:1).
  // Every call a Stop (or an error, or a crash) left running gets an "interrupted" result, after
  // the step boundaries, which read each row as it was persisted.
  const mcpReplay = prepareMcpReplay(thinkingStrip.messages);
  // A native result away from its call (deferred, or never sent: open) rides beside it until
  // placeDeferredServerToolResults puts it where the turn sent it. An open call holds its
  // stand-in result before the interrupted calls are answered, so it is not one of them.
  const serverToolResults = serverToolResultPlacement(messagesForClient);
  const messagesForSdk = answerInterruptedToolCalls(
    insertStepStartPartsForSdk(holdOpenServerToolCalls(mcpReplay.messages, serverToolResults))
  );

  // --- Convert to ModelMessage format ---

  // No ignoreIncompleteToolCalls: every call left running was answered above, and the one part
  // with no result left (a top-level output-redacted part, which no writer writes) becomes a call
  // that transformModelMessages drops as not answered in place.
  // Type assertion needed because XumMessage has custom tool parts for interrupted tools
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
  const rawModelMessages = await convertToModelMessages(messagesForSdk as any, {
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
      droppedToolCallIds: droppedToolMediaCallIds(replayReceiptMessages ?? messagesWithSentinel),
      deferredServerToolResults: new Set(serverToolResults.keys()),
    }
  );

  const modelMessages = applyNativeToolSearchReplay(
    normalizeLegacyToolSearchMessages(
      sanitizeAssistantModelMessages(messagesWithToolMediaExtracted)
    ),
    deferLoadingToolNames ?? new Set()
  );

  // Apply ModelMessage transforms based on provider requirements
  const transformedMessages = transformModelMessages(modelMessages, providerForMessages, {
    anthropicThinking: anthropicThinkingReplay(
      effectiveThinkingLevel,
      resolveModelForMetadata(modelString, providersConfig ?? null)
    ),
  });

  // The receipt's strip, planned above (an old receipt strips the whole segment).
  const segmentMessages = thinkingStrip.strip(transformedMessages);

  // Dedupe after transformModelMessages: its orphan strip (self-healing for
  // interrupted/corrupted history) can remove a result whose reference would
  // otherwise consume a tool's single dedupe slot, unloading the tool from the
  // final request. Decide against the transcript the provider actually sees.
  const dedupedMessages = placeDeferredServerToolResults(
    dedupeNativeToolReferences(segmentMessages),
    // Last of the ModelMessage transforms: the ones above pair each provider-executed call
    // with its result inside one message.
    serverToolResults
  );

  // Apply cache control for Anthropic models AFTER transformation
  return applyCacheControl(dedupedMessages, modelString, anthropicCacheTtl, providersConfig);
}

/**
 * The tool calls whose media an earlier request sent as omission notes: the calls of every row
 * before the newest row that records a turn built with dropToolMedia (MuxMetadata.toolMediaDropped,
 * the retry after a 413). The request sends the same notes for them, so the prefix the retry sent
 * holds (prompt cache) and the media that drew the 413 does not go out again; the model no
 * longer sees it. `rows` holds every row of the context, empty replies included (the record is on
 * the turn's row even when the reply is empty). Self-healing: without a record, none.
 */
function droppedToolMediaCallIds(rows: readonly MuxMessage[]): ReadonlySet<string> {
  const recorded = rows.findLastIndex((row) => row.metadata?.toolMediaDropped === true);
  return new Set(
    rows
      .slice(0, Math.max(recorded, 0))
      .flatMap((row) =>
        row.role === "assistant"
          ? row.parts.flatMap((part) => (part.type === "dynamic-tool" ? [part.toolCallId] : []))
          : []
      )
  );
}

/**
 * How the request replays Anthropic thinking, from the level and the Claude capability model.
 * Thinking on: a budget model gets the manual rules (the open turn starts with thinking), an
 * adaptive one keeps every block where the model put it. Thinking off on a model that binds
 * thinking to its prefix strips history-side blocks: neither `between_tools` (Sonnet 5.5) nor
 * `disabled` (Haiku 5.5) carries blockBinding, and this replay is not append-only (see
 * buildProviderOptions), so a block with a changed prefix would 400 on enforced accounts. That
 * is #5086's "strip from the edited turn onward" applied to every turn, since a system prompt or
 * tools change edits every block's prefix. Blocks the current turn produces between steps still
 * replay.
 */
function anthropicThinkingReplay(
  level: ThinkingLevel,
  capabilityModel: string
): AnthropicThinkingReplay {
  if (level !== "off") {
    return anthropicModelUsesAdaptiveThinking(capabilityModel) ? "adaptive" : "manual";
  }
  return anthropicBindsThinkingToPrefix(capabilityModel) ? "strip" : "off";
}

/**
 * Self-healing: coalesce each assistant message's streamed parts per block, and drop empty and
 * whitespace-only text. An assistant message left with no part leaves the request in
 * transformModelMessages, which drops every empty message (keepSendableParts).
 *
 * A message whose only text is blank is left with an empty content array once that text
 * drops. The API rejects these with
 * "all messages must have non-empty content except for the optional final
 * assistant message".
 *
 * Anthropic also rejects text content blocks that contain only whitespace
 * (e.g. "\n\n"). This can happen after an interrupted stream where we
 * persisted a whitespace-only text delta (often the first text after thinking).
 * Deltas coalesce first, so a whitespace delta between two text deltas stays part
 * of its block (dropping a standalone "\n\n" delta would corrupt headings), and a
 * dropped text never joins the reasoning runs on either side of it.
 *
 * Kept provider-agnostic and request-only (returns new messages, never edits its input).
 */
export function sanitizeAssistantModelMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((msg): ModelMessage => {
    if (msg.role !== "assistant") {
      return msg;
    }
    if (typeof msg.content === "string") {
      return msg.content.trim().length > 0 ? msg : { ...msg, content: [] };
    }
    const content = coalesceAssistantParts(msg.content).filter(isSendableAssistantPart);
    return { ...msg, content };
  });
}

type AssistantPart = Exclude<AssistantModelMessage["content"], string>[number];

/** Every assistant part but a whitespace-only text, which Anthropic rejects. */
const isSendableAssistantPart = (part: AssistantPart) =>
  part.type !== "text" || part.text.trim().length > 0;

/**
 * The in-turn counterpart of sanitizeAssistantModelMessages' text drop: the steps a turn already
 * ran go back to the provider without their whitespace-only text (the "\n\n" a model streams
 * before a tool call), as every later rebuild sends them, so the turn's requests and the next
 * turn's rebuild share one prefix. Nothing is coalesced: the SDK's response parts are one per
 * block already. Returns the same array when nothing changed, as the other step transforms do:
 * prepareStep then adds no `messages` to its result.
 */
export function dropWhitespaceOnlyAssistantText(messages: ModelMessage[]): ModelMessage[] {
  const result = messages.map((message) => {
    if (message.role !== "assistant" || typeof message.content === "string") return message;
    const content = message.content.filter(isSendableAssistantPart);
    return content.length === message.content.length ? message : { ...message, content };
  });
  return result.some((message, index) => message !== messages[index]) ? result : messages;
}
