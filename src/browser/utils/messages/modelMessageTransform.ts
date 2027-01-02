/**
 * Transform ModelMessages to ensure Anthropic API compliance.
 * This operates on already-converted ModelMessages from Vercel AI SDK.
 */

import type { ModelMessage, AssistantModelMessage, ToolModelMessage, UserModelMessage } from "ai";
import {
  isContextBudgetWarningMessage,
  type AgentTransitionRecord,
  type McpAppContextAfterBlock,
  type McpAppContextRecord,
  type MuxMessage,
  type MuxMetadata,
  type MuxReasoningPart,
} from "@/common/types/message";
import type { PostCompactionAttachment } from "@/common/types/attachment";
import { MAX_POST_COMPACTION_INJECTION_CHARS } from "@/common/constants/attachments";
import { isValidProvider, type ProviderName } from "@/common/constants/providers";
import { hasProviderReplayableContent } from "@/common/utils/messages/providerEligibility";
import { renderAttachmentsToContentWithBudget } from "./attachmentRenderer";

/**
 * Filter out assistant messages that are empty or only contain reasoning parts.
 * Empty messages (no parts or only empty text) and reasoning-only messages are
 * invalid for the API and provide no value to the model.
 *
 * Common scenarios:
 * 1. Placeholder messages with empty parts arrays (stream interrupted before any content)
 * 2. Messages interrupted during thinking phase before producing text
 *
 * EXCEPTION: When extended thinking is enabled, preserve reasoning-only messages.
 * The Extended Thinking API requires thinking blocks to be present in message history,
 * even if they were interrupted before producing text content.
 *
 * Note: This function filters out reasoning-only messages but does NOT strip reasoning
 * parts from messages that have other content. Reasoning parts are handled differently
 * per provider (see stripReasoningForOpenAI).
 *
 * A dropped row's agent switch notes (MuxMetadata.agentTransition) stay in the request: they
 * went out after that row, so they now follow the row before it, whose request-only copy records
 * them after its own (injectAgentTransition). The notes are fixed user rows, not the row's
 * content: a request with thinking off drops a row of thinking alone that a resume's note
 * followed, and every later request still sends that note. The MCP Apps context blocks the row
 * records after it (MuxMetadata.mcpAppContext) stay the same way, among the moved notes where
 * they went out (decision 10 of src/node/services/requestPrefixParity.tear.test.ts).
 *
 * @param messages - The messages to filter
 * @param preserveReasoningOnly - If true, keep reasoning-only messages (for Extended Thinking)
 */
export function filterEmptyAssistantMessages(
  messages: MuxMessage[],
  preserveReasoningOnly: boolean
): MuxMessage[] {
  const kept: MuxMessage[] = [];
  for (const msg of messages) {
    // Keep all non-assistant messages
    if (msg.role !== "assistant" || hasProviderReplayableContent(msg, { preserveReasoningOnly })) {
      kept.push(msg);
      continue;
    }
    // Copied even when the dropped row records no note or block: the copy is request-only, and
    // empty records read as none (recordedAgentTransitions, recordedRequestContext), so the
    // request is the same.
    const previous = kept.at(-1);
    if (previous !== undefined) {
      kept[kept.length - 1] = {
        ...previous,
        metadata: {
          ...previous.metadata,
          agentTransition: [
            ...recordedAgentTransitions(previous),
            ...recordedAgentTransitions(msg),
          ],
          mcpAppContext: withBlocksAfter(previous, msg),
        },
      };
    }
  }
  return kept;
}

/**
 * `previous`'s MCP Apps context record, then the blocks the dropped `row` records after it: they
 * went out after `row`'s notes, which now follow `previous`'s own, so each counts those too. A
 * block before `row` is not moved: a request writes one only before the user row it ends with.
 */
function withBlocksAfter(previous: MuxMessage, row: MuxMessage): McpAppContextRecord {
  const own = recordedRequestContext(previous);
  const notes = recordedAgentTransitions(previous).length;
  const moved = (recordedRequestContext(row).after ?? []).map((block) => ({
    text: block.text,
    notes: notes + block.notes,
  }));
  return { ...own, after: [...(own.after ?? []), ...moved] };
}

/**
 * The MCP Apps context blocks requests sent at `row` (MuxMetadata.mcpAppContext); a row without
 * one has an empty record. chat.jsonl is untrusted on read: a field of the wrong type records
 * nothing.
 */
export function recordedRequestContext(row: MuxMessage): McpAppContextRecord {
  const { before, after } = (row.metadata?.mcpAppContext ?? {}) as Record<string, unknown>;
  return {
    ...(typeof before === "string" ? { before } : {}),
    ...(Array.isArray(after) ? { after: after.filter(isAfterBlock) } : {}),
  };
}

function isAfterBlock(block: unknown): block is McpAppContextAfterBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    typeof (block as { text?: unknown }).text === "string" &&
    typeof (block as { notes?: unknown }).notes === "number"
  );
}

/**
 * An interrupted assistant row (`metadata.partial`): addInterruptedSentinel puts [CONTINUE] after
 * it in a request that ends with it, and recordSentContinue records that it did.
 */
export function isPartialAssistant(
  message: MuxMessage | undefined
): message is MuxMessage & { metadata: MuxMetadata } {
  return message?.role === "assistant" && message.metadata?.partial === true;
}

/**
 * Add [CONTINUE] sentinel to partial messages by inserting a user message.
 * This helps the model understand that a message was interrupted and to continue.
 * The sentinel is ONLY for model context, not shown in UI.
 *
 * OPTIMIZATION: If a user message already follows the partial assistant message,
 * we skip the sentinel - the user message itself provides the continuation signal.
 * This saves tokens and creates more natural conversation flow. Unless a request already sent
 * the sentinel after it (MuxMetadata.continueSent: a resume whose turn left nothing): the next
 * request repeats that block, and the user message follows it.
 *
 * We insert a separate user message instead of modifying the assistant message
 * because if the assistant message only has reasoning (no text), it will be
 * filtered out, and we'd lose the interruption context. A user message always
 * survives filtering.
 */
export function addInterruptedSentinel(messages: MuxMessage[]): MuxMessage[] {
  const result: MuxMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    result.push(msg);

    // If this is a partial assistant message, conditionally insert [CONTINUE] sentinel
    if (isPartialAssistant(msg)) {
      const nextMsg = messages[i + 1];

      // Only add sentinel if there's NO user message following
      // If user message follows, it provides the continuation context itself
      if (!nextMsg || nextMsg.role !== "user" || msg.metadata.continueSent === true) {
        result.push({
          id: continueSentinelId(msg.id),
          role: "user",
          parts: [{ type: "text", text: "[CONTINUE]" }],
          metadata: {
            timestamp: msg.metadata.timestamp,
            // Mark as synthetic so it can be identified if needed
            synthetic: true,
          },
        });
      }
    }
  }

  return result;
}

/** The id of the [CONTINUE] sentinel addInterruptedSentinel adds after the partial row `rowId`. */
function continueSentinelId(rowId: string): string {
  return `interrupted-${rowId}`;
}

/**
 * The agent switch note a request under `currentAgentId` sends, or undefined: when the
 * conversation is in another agent (conversationAgent), a note that the agent switched, with the
 * tools the request has and, from plan to exec, the plan (the model need not call a tool to read
 * the plan file). It goes next to the row that records it (injectAgentTransition).
 *
 * @param messages The conversation history
 * @param currentAgentId The agent id for the upcoming assistant response
 * @param toolNames Optional list of available tool names to include in the note
 * @param planContent Optional plan content to include when transitioning plan → exec
 * @param planFilePath Optional plan file path to include when transitioning plan → exec
 */
export function agentTransitionNote(
  messages: MuxMessage[],
  currentAgentId?: string,
  toolNames?: string[],
  planContent?: string,
  planFilePath?: string
): string | undefined {
  const lastAgentId = conversationAgent(messages);
  // No agent specified, no previous agent, or the same agent: nothing switched.
  if (!currentAgentId || !lastAgentId || lastAgentId === currentAgentId) {
    return undefined;
  }
  const planHandoff = lastAgentId === "plan" && currentAgentId === "exec";
  return transitionText(
    lastAgentId,
    currentAgentId,
    toolNames,
    planHandoff ? planContent : undefined,
    planFilePath
  );
}

/**
 * The agent the conversation is in when a user row follows the newest reply: the one the newest
 * note sent at or after that reply switched to (a turn that left no reply row ran there), else
 * the one that wrote the reply. None before any reply: no reply of the model's came from another
 * agent. An assistant-last request stays one, so it gets no note.
 */
function conversationAgent(messages: MuxMessage[]): string | undefined {
  const newestReply = messages.findLastIndex((message) => message.role === "assistant");
  if (newestReply < 0) return undefined;
  const since = messages.slice(newestReply);
  if (!since.some((message) => message.role === "user")) return undefined;
  return (
    since.flatMap(recordedAgentTransitions).at(-1)?.agentId ??
    messages[newestReply].metadata?.agentId
  );
}

/**
 * The agent switch notes requests sent next to `row` (MuxMetadata.agentTransition). Self-healing:
 * chat.jsonl is untrusted on read, so a malformed record puts nothing back.
 */
export function recordedAgentTransitions(row: MuxMessage): AgentTransitionRecord[] {
  const records: unknown = row.metadata?.agentTransition;
  if (!Array.isArray(records)) return [];
  return records.filter(
    (record): record is AgentTransitionRecord =>
      typeof record === "object" &&
      record !== null &&
      typeof (record as { agentId?: unknown }).agentId === "string" &&
      typeof (record as { text?: unknown }).text === "string"
  );
}

/** The agent switch note's text; with `planContent`, the plan follows it. */
function transitionText(
  lastAgentId: string,
  currentAgentId: string,
  toolNames: string[] | undefined,
  planContent: string | undefined,
  planFilePath: string | undefined
): string {
  const tools =
    toolNames && toolNames.length > 0 ? ` Available tools: ${toolNames.join(", ")}.` : "";
  const note = `[Agent switched from ${lastAgentId} to ${currentAgentId}. Follow ${currentAgentId} agent instructions.${tools}]`;
  if (!planContent) {
    return note;
  }
  const planFilePathText = planFilePath ? `Plan file path: ${planFilePath}\n\n` : "";
  return `${note}

${planFilePathText}The following plan was developed in the plan agent. Based on the user's message, determine if they have accepted the plan. If accepted and relevant, implement it directly (do not re-plan).
Only do extra exploration or spawn sub-agents if the plan is missing critical details or conflicts with the repo:

<plan>
${planContent}
</plan>`;
}

/**
 * The note a request sends next to the row `rowId`, which records it: right before it when
 * `record.before` (the user row the switch turn's send wrote), else right after it (the newest row
 * a resume sends).
 */
export interface RequestAgentTransition {
  rowId: string;
  record: AgentTransitionRecord;
}

/**
 * A request-only row a request sends after a history row (an MCP Apps context block), once the
 * first `notes` of the agent switch notes that row records went out.
 */
export interface RowAfter {
  message: MuxMessage;
  notes: number;
}

/**
 * Agent switch notes as synthetic user rows, next to the row that records them
 * (MuxMetadata.agentTransition), then this request's own (`note`). A switch turn's send sends its
 * note right before the user row it wrote, so the user's text comes last, as before the note was
 * recorded (decision F5, Option A); that row is new in the request, so the request still starts
 * with the last one. A resume writes no row: its note goes right after the row its request ended
 * with, after the [CONTINUE] sentinel added for that row. A note's tools and plan change later,
 * so writing it again at each rebuild would rewrite the cached request from the note on (prompt
 * cache). The row is written before the request goes out, so it holds the note even when the turn
 * leaves no reply row, and anything a later request adds comes after it, a resume's next note
 * included. `after` holds the other rows sent after a row, by row id: each goes among the row's
 * notes where it went out, so a rebuild repeats the order sent.
 *
 * @returns Messages with the agent switch notes put in
 */
export function injectAgentTransition(
  messages: MuxMessage[],
  note?: RequestAgentTransition,
  after?: ReadonlyMap<string, readonly RowAfter[]>
): MuxMessage[] {
  const result: MuxMessage[] = [];
  let pending: { sentinelId: string; rows: MuxMessage[] } | undefined;
  for (const message of messages) {
    if (pending !== undefined && message.id !== pending.sentinelId) {
      result.push(...pending.rows);
      pending = undefined;
    }
    const notes = recordedAgentTransitions(message);
    if (note?.rowId === message.id) notes.push(note.record);
    result.push(
      ...notes.flatMap((record, index) =>
        record.before === true ? [agentTransitionRow(message.id, index, record.text)] : []
      ),
      message
    );
    const rows = rowsSentAfter(message.id, notes, after?.get(message.id) ?? []);
    if (rows.length > 0) pending = { sentinelId: continueSentinelId(message.id), rows };
  }
  return pending === undefined ? result : [...result, ...pending.rows];
}

/**
 * What goes out after row `rowId`: its notes as rows (a note that goes before the row counts
 * among them but went out there), each of `after` once its notes went out.
 */
function rowsSentAfter(
  rowId: string,
  notes: readonly AgentTransitionRecord[],
  after: readonly RowAfter[]
): MuxMessage[] {
  const rows: MuxMessage[] = [];
  let sent = 0;
  // A row that counts more notes than the row holds (chat.jsonl is untrusted) follows them all.
  const sendNotes = (count: number) => {
    for (; sent < Math.min(count, notes.length); sent++) {
      if (notes[sent].before !== true) rows.push(agentTransitionRow(rowId, sent, notes[sent].text));
    }
  };
  for (const row of after) {
    sendNotes(row.notes);
    rows.push(row.message);
  }
  sendNotes(notes.length);
  return rows;
}

/**
 * A note as Xum writes it: synthetic, so a sub-agent report the quoted plan holds stays quoted,
 * not the user's (neutralizeAgentEnvelopeLookalikesForProvider).
 */
function agentTransitionRow(rowId: string, index: number, text: string): MuxMessage {
  return {
    id: `agent-transition-${rowId}-${index}`,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { synthetic: true },
  };
}

// NOTE: File-change notifications are no longer injected at request time.
// AgentSession appends the <system-file-update> row durably to chat.jsonl at
// turn start (see createFileChangeNotificationMessage in fileChangeTracker.ts),
// keeping the provider request a pure function of the session log.

/**
 * Inject post-compaction attachments as a synthetic user message.
 * When compaction occurs, this injects a message containing plan file content
 * and/or edited files to preserve context that would otherwise be lost.
 *
 * The message goes right before the newest user message (Token Budget warning rows
 * excepted), or last without one. It is request-only and comes
 * back every TURNS_BETWEEN_ATTACHMENTS turns for the whole segment, so it must not sit
 * early in the history: placed after the compaction summary, it rewrote the cached history
 * after the summary on the turn it appeared and again on the next turn, when it was gone.
 * Here every row before the current turn's request stays byte-identical, and every step of
 * the turn rebuilds the same position (the tool loop appends after the request). The model
 * sees the same shape as before: the attachments, then the user's request (provider
 * transforms merge the two user messages, attachments first).
 *
 * @param messages The conversation history
 * @param attachments Post-compaction attachments (plan file, loaded skills, edited files)
 * @returns Messages with the attachments injected before the newest user message
 */
export function injectPostCompactionAttachments(
  messages: MuxMessage[],
  attachments?: PostCompactionAttachment[] | null
): MuxMessage[] {
  if (!attachments || attachments.length === 0) {
    return messages;
  }

  const newestUserIndex = messages.findLastIndex(
    (message) => message.role === "user" && !isContextBudgetWarningMessage(message)
  );
  const index = newestUserIndex === -1 ? messages.length : newestUserIndex;
  const syntheticMessage: MuxMessage = {
    id: `post-compaction-${Date.now()}`,
    role: "user",
    parts: [
      {
        type: "text",
        text: renderAttachmentsToContentWithBudget(attachments, {
          maxChars: MAX_POST_COMPACTION_INJECTION_CHARS,
        }),
      },
    ],
    metadata: {
      timestamp: messages[index]?.metadata?.timestamp ?? Date.now(),
      synthetic: true,
    },
  };
  return [...messages.slice(0, index), syntheticMessage, ...messages.slice(index)];
}

/**
 * Filter out messages that hold only reasoning parts (no text or tool parts): an interrupted
 * stream persists one when it stops during thinking, and the request promises none for OpenAI
 * and for Anthropic with thinking off (decision P-DQ4 A). Only an assistant message holds
 * reasoning, so every other message stays: none is empty here (keepSendableParts dropped them),
 * and string content is text.
 */
function filterReasoningOnlyMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.filter(
    (msg) =>
      typeof msg.content === "string" || msg.content.some((part) => part.type !== "reasoning")
  );
}

/**
 * Drop every replayed reasoning part, and the assistant rows that held only
 * reasoning (Sonnet 5.5 `between_tools`, #5086).
 */
export function stripAnthropicReasoning(messages: ModelMessage[]): ModelMessage[] {
  return filterReasoningOnlyMessages(
    messages.map((msg) =>
      msg.role === "assistant" && typeof msg.content !== "string"
        ? { ...msg, content: msg.content.filter((part) => part.type !== "reasoning") }
        : msg
    )
  );
}

/** The toolCallIds of a message's parts of one type (none for a missing or string message). */
function toolPartIds(
  message: ModelMessage | undefined,
  type: "tool-call" | "tool-result"
): ReadonlySet<string> {
  // Read only parts of `type`, and every tool call and tool result part has a toolCallId.
  const parts = Array.isArray(message?.content)
    ? (message.content as ReadonlyArray<{ type: string; toolCallId: string }>)
    : [];
  return new Set(parts.flatMap((part) => (part.type === type ? [part.toolCallId] : [])));
}

/** `message` with only the parts `keep` accepts, or undefined when none is left. */
function keepParts<T extends AssistantModelMessage | ToolModelMessage | UserModelMessage>(
  message: T,
  content: Exclude<T["content"], string>,
  keep: (part: Exclude<T["content"], string>[number]) => boolean
): T | undefined {
  const kept = content.filter(keep);
  if (kept.length === 0) return undefined;
  return kept.length === content.length ? message : { ...message, content: kept };
}

/** Which reasoning parts a request replays. */
type KeepReasoning = (part: ReasoningModelPart) => boolean;

/**
 * Keep the parts a request can carry, and drop every message left with none (the API rejects
 * an empty message).
 *
 * Tool calls answered in place, and the results that answer them: a call is answered by a
 * result in its own message (a provider-executed tool) or in the tool message right after it,
 * and a result counts only there. Every provider pairs them by position ("Tool result blocks
 * must immediately follow their corresponding tool use blocks", Anthropic handle-tool-calls),
 * and the AI SDK throws on a call whose result comes later. Interrupted or corrupted history can
 * hold a call without its result, a result without its call, or a result after a later message;
 * drop them (both halves of a misplaced pair) to keep the request valid and self-healing.
 *
 * Reasoning: the parts `keepReasoning` accepts. A user message keeps every part; one with none
 * comes from a row with no text or file part (convertToModelMessages keeps only those).
 */
export function keepSendableParts(
  messages: ModelMessage[],
  keepReasoning: KeepReasoning
): ModelMessage[] {
  return messages.flatMap((msg, index): ModelMessage[] => {
    const kept = sendablePartsOf(msg, messages[index - 1], messages[index + 1], keepReasoning);
    return kept === undefined ? [] : [kept];
  });
}

/** `msg` as keepSendableParts sends it, between the messages around it; undefined when empty. */
function sendablePartsOf(
  msg: ModelMessage,
  previous: ModelMessage | undefined,
  next: ModelMessage | undefined,
  keepReasoning: KeepReasoning
): ModelMessage | undefined {
  switch (msg.role) {
    case "assistant": {
      if (typeof msg.content === "string") return msg;
      const ownCalls = toolPartIds(msg, "tool-call");
      const ownResults = toolPartIds(msg, "tool-result");
      // Only a tool message answers; an assistant message's results answer its own calls.
      const nextResults = next?.role === "tool" ? toolPartIds(next, "tool-result") : NO_IDS;
      return keepParts(msg, msg.content, (part) => {
        switch (part.type) {
          case "tool-call":
            return ownResults.has(part.toolCallId) || nextResults.has(part.toolCallId);
          case "tool-result":
            return ownCalls.has(part.toolCallId);
          case "reasoning":
            return keepReasoning(part);
          default:
            return true;
        }
      });
    }
    case "tool": {
      // Only an assistant message calls tools, so the calls of any other message are none.
      const calls = toolPartIds(previous, "tool-call");
      return keepParts(
        msg,
        msg.content,
        (part) => part.type !== "tool-result" || calls.has(part.toolCallId)
      );
    }
    default:
      // A user message keeps every part. (System rows join the request after this stage.)
      return msg.role === "user" && typeof msg.content !== "string"
        ? keepParts(msg, msg.content, () => true)
        : msg;
  }
}

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * Reasoning the Anthropic SDK can replay: a signed `thinking` block or a `redacted_thinking`
 * block (redactedData, no signature). The SDK drops any other reasoning part, which could leave
 * an empty message ("all messages must have non-empty content except for the optional final
 * assistant message"), so the request drops it first. Dropping a replayable block instead would
 * move every later block off the prefix it was signed against.
 */
function isReplayableAnthropicReasoning(part: ReasoningModelPart): boolean {
  const anthropicMeta = anthropicReasoningMeta(part);
  return anthropicMeta?.signature != null || anthropicMeta?.redactedData != null;
}

type AnthropicReasoningMeta = NonNullable<MuxReasoningPart["providerOptions"]>["anthropic"];

function anthropicReasoningMeta(part: {
  providerOptions?: Record<string, unknown>;
}): AnthropicReasoningMeta | undefined {
  return part.providerOptions?.anthropic as AnthropicReasoningMeta | undefined;
}

/**
 * Whether `part` continues the reasoning block that `lastPart` belongs to.
 * Anthropic signs the LAST streamed part of each thinking block, so a signed
 * part closes its block: merging the next part into it would fuse two blocks
 * under one signature and invalidate every later block (preserved thinking).
 * A redacted_thinking block is one opaque part and never merges either way.
 * An OpenAI reasoning item's itemId arrives on its first part (later parts may
 * repeat it), so a part with another itemId opens the next item.
 */
function continuesReasoningBlock(
  lastPart: { providerOptions?: Record<string, unknown> },
  part: { providerOptions?: Record<string, unknown> }
): boolean {
  const lastMeta = anthropicReasoningMeta(lastPart);
  const itemId = openaiReasoningItemId(part);
  return (
    lastMeta?.signature == null &&
    lastMeta?.redactedData == null &&
    (itemId == null || itemId === openaiReasoningItemId(lastPart)) &&
    anthropicReasoningMeta(part)?.redactedData == null
  );
}

function openaiReasoningItemId(part: { providerOptions?: Record<string, unknown> }): unknown {
  return (part.providerOptions?.openai as { itemId?: unknown } | undefined)?.itemId;
}

type AssistantContentArray = Exclude<AssistantModelMessage["content"], string>;

type ReasoningModelPart = Extract<AssistantContentArray[number], { type: "reasoning" }>;

/**
 * One reasoning part from two streamed parts of one block. Streaming splits a reasoning block
 * across many parts and replay metadata can land on any of them: Anthropic signatures arrive on
 * the LAST part of a run, while OpenAI/xAI itemId/encrypted content attach to the FIRST (and
 * itemId may repeat on later deltas). Merge per provider namespace so a later partial object
 * cannot clobber fields accumulated earlier (e.g. reasoningEncryptedContent under ZDR).
 */
function mergeReasoningParts(
  first: ReasoningModelPart,
  next: ReasoningModelPart
): ReasoningModelPart {
  const merged: ReasoningModelPart = { ...first, text: first.text + next.text };
  if (next.providerOptions) {
    const existing = first.providerOptions ?? {};
    const providerOptions: NonNullable<ReasoningModelPart["providerOptions"]> = { ...existing };
    for (const [provider, fields] of Object.entries(next.providerOptions)) {
      providerOptions[provider] = { ...existing[provider], ...fields };
    }
    merged.providerOptions = providerOptions;
  }
  return merged;
}

/**
 * Coalesce consecutive parts of one block: streamed text deltas, and the reasoning
 * parts of one provider block (see continuesReasoningBlock). Tool calls stay atomic.
 * Merged parts are new objects, so the caller's content stays as given. Runs before
 * any part is removed (sanitizeAssistantModelMessages): a removed whitespace-only
 * text between two reasoning runs must not join them into one block.
 */
export function coalesceAssistantParts(content: AssistantContentArray): AssistantContentArray {
  const coalesced: AssistantContentArray = [];
  for (const part of content) {
    const lastPart = coalesced.pop();
    coalesced.push(...(lastPart === undefined ? [part] : joinParts(lastPart, part)));
  }
  return coalesced;
}

/** Two neighboring parts as one part when they belong to one block, else both. */
function joinParts(
  lastPart: AssistantContentArray[number],
  part: AssistantContentArray[number]
): AssistantContentArray {
  if (lastPart.type === "text" && part.type === "text") {
    return [{ ...lastPart, text: lastPart.text + part.text }];
  }
  if (
    lastPart.type === "reasoning" &&
    part.type === "reasoning" &&
    continuesReasoningBlock(lastPart, part)
  ) {
    return [mergeReasoningParts(lastPart, part)];
  }
  return [lastPart, part];
}

type UserContentParts = Exclude<UserModelMessage["content"], string>;

/** A user message's parts; a string is one text part. */
function userPartsOf(content: UserModelMessage["content"]): UserContentParts {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** The parts of two user messages that meet, as one message's parts. */
type JoinUserParts = (earlier: UserContentParts, later: UserContentParts) => UserContentParts;

/**
 * Each part stays its own block: the request that sent the earlier message alone sent its parts
 * as blocks, and joining its last text with the next one would rewrite that block, so the prompt
 * cache would miss from there. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08: user
 * rows that meet become separate text blocks of one user message.
 */
const appendUserParts: JoinUserParts = (earlier, later) => [...earlier, ...later];

/**
 * The earlier message's last text and the later one's first text join with a newline; next to a
 * file there is nothing to join. The joined text keeps the earlier one a prefix (see
 * USER_MESSAGES_THAT_MEET for the wires that need it).
 */
const joinUserTexts: JoinUserParts = (earlier, later) => {
  // Neither is empty: an empty user message left the request (keepSendableParts).
  const last = earlier[earlier.length - 1];
  const first = later[0];
  if (last.type !== "text" || first.type !== "text") return [...earlier, ...later];
  return [
    ...earlier.slice(0, -1),
    { ...last, text: `${last.text}\n${first.text}` },
    ...later.slice(1),
  ];
};

/**
 * How user messages that meet go out on a wire. When filtering removes assistant messages (an
 * empty reply, a provider error before any output, an OpenAI reply of reasoning alone), user
 * messages meet; each way keeps the bytes the earlier one went out as.
 * - "items": each stays its own user input item. Decision by Thomas Kosiewski (GitHub
 *   ThomasK33), 2026-12-09: on OpenAI Responses, a user row that meets an earlier one goes out as
 *   its own user input item (the prefix holds; two rows stay two). Live, the later row as a second
 *   content part of the earlier one's input message read no cached tokens; as its own item, the
 *   prefix.
 * - "blocks": separate blocks of one message (appendUserParts), for a wire whose SDK sends each
 *   part of a user message as its own block. Decision by Thomas Kosiewski (GitHub ThomasK33),
 *   2026-12-08: user rows that meet become separate text blocks of one user message.
 * - "joined": one message whose texts join with "\n" (joinUserTexts), for a wire whose SDK runs
 *   a user message's text parts together, or sends a lone text part as a string: separate blocks
 *   would run the texts together there, or turn string content into an array, which a server that
 *   takes only strings rejects. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (F3):
 *   user rows that meet join with "\n" only on wires that flatten user text or send a string
 *   (DeepSeek, Ollama, Copilot, custom providers); separate blocks everywhere else (class 5).
 */
type UserMessagesThatMeet = "items" | "blocks" | "joined";

/**
 * How user messages that meet go out, per wire name (the name messagePipeline.ts passes: a
 * gateway route's origin, such as "anthropic" for bedrock:anthropic.*, and a custom provider's own
 * name unless its type selects the OpenAI or Anthropic wire). Each entry is observed unless
 * marked: the request body the wire's AI SDK provider builds for one text part, two text parts,
 * a text and an image, and two user messages, captured through a fake fetch (2026-12-09).
 *
 * Known limits (keyed on the wire name, not on the SDK that sends it):
 * - xAI: Grok 4.5 to 4.7 use xAI Responses, which sends a block per part; other Grok models use
 *   xAI chat, which sends a lone text part as a string, so they send an array where main sent a
 *   string. The xAI API accepts arrays (observed: an image prompt goes out as one).
 * - Gateway routes take their origin's entry: openrouter:google/* and openrouter:anthropic/* send
 *   an array through the OpenRouter SDK where main sent a string. OpenRouter accepts arrays
 *   (documented: user content is `string | ContentPart[]`,
 *   https://openrouter.ai/docs/api_reference/overview).
 */
const USER_MESSAGES_THAT_MEET: Record<ProviderName, UserMessagesThatMeet> = {
  // The decision above; @ai-sdk/openai Responses sends each user message as its own item.
  // Assumed, not observed: the other wires named "openai" take it too, a custom openai-responses
  // provider (customProviderWireOrigin) and an OpenAI or Coder instance on Chat Completions
  // (openaiWireFormat "chatCompletions"), so they send two user items or messages where main sent
  // one; only OpenAI's own Responses API was checked live (the prefix read from the cache).
  openai: "items",
  // A text block per part.
  anthropic: "blocks",
  // A part per part (@ai-sdk/google, @ai-sdk/google-vertex).
  google: "blocks",
  "google-vertex": "blocks",
  // xAI Responses: an input_text per part (the chat path: limits above).
  xai: "blocks",
  // Meta's endpoint through @ai-sdk/openai Responses: an input_text per part.
  meta: "blocks",
  // A content block per part; Bedrock also sends consecutive user messages as one.
  bedrock: "blocks",
  // Text parts as one string with nothing between them.
  deepseek: "joined",
  ollama: "joined",
  // A lone text part as a string, more parts as an array (OpenAI-compatible chat SDKs).
  moonshotai: "joined",
  zai: "joined",
  openrouter: "joined",
  trustedrouter: "joined",
  "github-copilot": "joined",
  // Assumed: a Coder instance whose wire is not resolved here is OpenAI chat or Responses
  // (createCoderModel); the join is what main sent.
  coder: "joined",
};

/**
 * User messages that meet, as `provider`'s wire sends them (USER_MESSAGES_THAT_MEET). A custom
 * OpenAI-compatible provider's wire is its own name, and its SDK (@ai-sdk/openai-compatible)
 * sends a lone text part as a string: the texts join.
 */
function userMessagesThatMeet(messages: ModelMessage[], provider: string): ModelMessage[] {
  const meet = isValidProvider(provider) ? USER_MESSAGES_THAT_MEET[provider] : "joined";
  switch (meet) {
    case "items":
      return messages;
    case "blocks":
      return mergeConsecutiveUserMessages(messages, appendUserParts);
    case "joined":
      return mergeConsecutiveUserMessages(messages, joinUserTexts);
  }
}

/** Merge consecutive user messages into one message, each message's parts in order. */
function mergeConsecutiveUserMessages(
  messages: ModelMessage[],
  join: JoinUserParts
): ModelMessage[] {
  const merged: ModelMessage[] = [];

  for (const msg of messages) {
    const prevMsg = merged.at(-1);
    if (msg.role !== "user" || prevMsg?.role !== "user") {
      merged.push(msg);
      continue;
    }
    merged[merged.length - 1] = {
      role: "user",
      content: join(userPartsOf(prevMsg.content), userPartsOf(msg.content)),
    };
  }

  return merged;
}

/**
 * Merge each assistant message into an assistant message directly before it (Anthropic).
 * Synthetic assistant rows (branch summaries; potentially other generated notices) can land
 * right after a streamed assistant turn, and a row the request drops can leave two steps next to
 * each other. Anthropic combines consecutive assistant turns into one (Messages API), and the SDK
 * sends consecutive assistant messages as one wire message, so the merge changes no request byte:
 * it gives the stage's output the message boundaries the request has. A merge never parts a call
 * from its result: a call in the message before is answered by the tool message right after it
 * (keepSendableParts) or inside its own message (a provider-executed tool). Reasoning parts
 * already in the previous message are preserved ahead of the appended parts.
 */
function mergeConsecutiveAssistantMessages(messages: ModelMessage[]): ModelMessage[] {
  const merged: ModelMessage[] = [];

  for (const msg of messages) {
    const prev = merged.at(-1);
    if (msg.role === "assistant" && prev?.role === "assistant") {
      // Keep the parts verbatim: rebuilding them would discard part-level providerOptions (e.g.
      // cacheControl). Only the message envelope of the merged-away row is dropped.
      merged[merged.length - 1] = {
        ...prev,
        content: [...assistantPartsOf(prev.content), ...assistantPartsOf(msg.content)],
      };
      continue;
    }
    merged.push(msg);
  }

  return merged;
}

/** An assistant message's parts; a string is one text part. */
function assistantPartsOf(content: AssistantModelMessage["content"]): AssistantContentArray {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/**
 * The index of the open turn's first message: the turn a request continues. It starts after the
 * last user message that no tool result joins to its turn: a tool result continues its turn ("A
 * tool-use loop is one assistant turn"), and so do the user messages right after one (extracted
 * media), while any other user message starts the next turn. The messages' length when the
 * request ends with such a user message. A tool message here always follows the assistant
 * message whose calls it answers (keepSendableParts dropped every other result).
 */
function openTurnStart(messages: readonly ModelMessage[]): number {
  let start = 0;
  let afterToolResult = false;
  messages.forEach((message, index) => {
    if (message.role === "tool") afterToolResult = true;
    else if (message.role === "assistant") afterToolResult = false;
    else if (!afterToolResult) start = index + 1;
  });
  return start;
}

/**
 * Manual (budget) thinking: "the final assistant turn of a thinking-enabled request must start
 * with a thinking block", so the open turn's first message gets its thinking blocks moved to its
 * front, their order kept. Only there: thinking may be toggled between turns, adaptive thinking
 * has no such rule, and moving a block of any other message edits the prefix that every later
 * block is bound to (preserved thinking: send it back "unchanged ... in the order received",
 * #5887). A message without thinking stays as it is: an unsigned placeholder never reaches the
 * wire (the SDK drops reasoning without a signature).
 */
function startOpenTurnWithThinking(messages: ModelMessage[]): ModelMessage[] {
  const start = openTurnStart(messages);
  const first = messages[start];
  if (first?.role !== "assistant" || typeof first.content === "string") return messages;
  // Nothing moves when the message holds no thinking or already starts with it.
  if (first.content.findIndex((part) => part.type === "reasoning") <= 0) return messages;
  const thinking = first.content.filter((part) => part.type === "reasoning");
  const others = first.content.filter((part) => part.type !== "reasoning");
  return messages.with(start, { ...first, content: [...thinking, ...others] });
}

/**
 * How a request replays Anthropic thinking; messagePipeline.ts resolves it from the thinking
 * level and the model.
 */
export type AnthropicThinkingReplay =
  /** Thinking off: reasoning the SDK cannot replay leaves, then every reasoning-only message. */
  | "off"
  /** Thinking off on a model that binds thinking to its prefix: every reasoning part leaves. */
  | "strip"
  /** Manual (budget) thinking: replayable blocks stay, and the open turn starts with thinking. */
  | "manual"
  /** Adaptive thinking: replayable blocks stay where the model put them. */
  | "adaptive";

/** How a request replays reasoning: the parts it keeps, then a pass over the kept messages. */
interface ReasoningReplay {
  keep: KeepReasoning;
  then: (messages: ModelMessage[]) => ModelMessage[];
}

const everyReasoning: KeepReasoning = () => true;
const unchanged = (messages: ModelMessage[]): ModelMessage[] => messages;

const ANTHROPIC_REASONING_REPLAY: Record<AnthropicThinkingReplay, ReasoningReplay> = {
  // The SDK sends signed and redacted blocks and would drop the rest: drop it here, so the
  // passes after this one see the request the SDK sends.
  off: { keep: isReplayableAnthropicReasoning, then: filterReasoningOnlyMessages },
  // #5086: at "off", neither `between_tools` (Sonnet 5.5) nor `disabled` (Haiku 5.5) carries
  // blockBinding, so a history block whose prefix changed would 400.
  strip: { keep: () => false, then: unchanged },
  // Reasoning-only messages with replayable blocks stay.
  manual: { keep: isReplayableAnthropicReasoning, then: startOpenTurnWithThinking },
  adaptive: { keep: isReplayableAnthropicReasoning, then: unchanged },
};

// OpenAI keeps reasoning in explicit history, so later turns preserve reasoning context
// without chaining previous_response_id; reasoning-only messages leave.
const OPENAI_REASONING_REPLAY: ReasoningReplay = {
  keep: everyReasoning,
  then: filterReasoningOnlyMessages,
};

// Other providers: no reasoning handling (decision P-DQ4: a stated limit).
const OTHER_REASONING_REPLAY: ReasoningReplay = { keep: everyReasoning, then: unchanged };

/**
 * Transform messages to ensure provider API compliance. Every response (step) arrives as one
 * assistant message followed by its tool message, and stays that way: the in-turn request
 * repeated it so, and the next turn must repeat the same bytes (prompt cache, preserved thinking).
 * Expects assistant parts coalesced per block (sanitizeAssistantModelMessages). Passes, in order:
 * 1. Keep the parts the request can carry, and drop the messages left empty (keepSendableParts):
 *    tool calls and results answered in place (self-healing), and the reasoning the provider
 *    replays (OpenAI: all of it; Anthropic: per AnthropicThinkingReplay)
 * 2. Reasoning-only messages leave (OpenAI, Anthropic at "off"); manual thinking starts the open
 *    turn with thinking
 * 3. User messages that meet: separate input items on OpenAI, separate blocks of one message on
 *    wires that send a block per part, texts joined with a newline on the others
 *    (USER_MESSAGES_THAT_MEET)
 * 4. Merge consecutive assistant messages - Anthropic
 *
 * Note: encryptedContent stripping happens earlier in streamManager when tool results
 * are first stored (except for native Anthropic web searches, which replay with it), not
 * during message transformation.
 *
 * @param messages The messages to transform (left as given)
 * @param provider The provider name (e.g., "anthropic", "openai")
 */
export function transformModelMessages(
  messages: ModelMessage[],
  provider: string,
  options?: {
    /** Anthropic only; defaults to "off". */
    anthropicThinking?: AnthropicThinkingReplay;
  }
): ModelMessage[] {
  const replay =
    provider === "openai"
      ? OPENAI_REASONING_REPLAY
      : provider === "anthropic"
        ? ANTHROPIC_REASONING_REPLAY[options?.anthropicThinking ?? "off"]
        : OTHER_REASONING_REPLAY;
  const sendable = replay.then(keepSendableParts(messages, replay.keep));
  // Every task_await poll stays, no-progress ones included: the turn's steps sent each one, so
  // the next request repeats them (prompt-cache prefix). Decision by Thomas Kosiewski (GitHub
  // ThomasK33), 2026-12-08.
  const merged = userMessagesThatMeet(sendable, provider);

  // Anthropic-only: other providers accept adjacent assistant rows, and an unconditional merge
  // would change provider-request bytes for histories that contain them outside this path
  // (recovery, imported history).
  return provider === "anthropic" ? mergeConsecutiveAssistantMessages(merged) : merged;
}

/**
 * The tool calls of `message` that the next tool message must answer. A provider-executed call
 * (an Anthropic server tool) is answered by the provider: in its own message, or at the start of
 * the next step's when the API deferred it (placeDeferredServerToolResults).
 */
function callsAwaitingResults(message: ModelMessage): string[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((part) =>
    part.type === "tool-call" && part.providerExecuted !== true ? [part.toolCallId] : []
  );
}

/**
 * Validate that the transformed messages follow Anthropic's requirements:
 * - Every tool-call must be immediately followed by its tool-result message
 */
export function validateAnthropicCompliance(messages: ModelMessage[]): {
  valid: boolean;
  error?: string;
} {
  const pendingToolCalls = new Map<string, number>(); // toolCallId -> message index

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === "assistant") {
      const assistantMsg = msg;

      // Skip if content is just a string
      if (typeof assistantMsg.content === "string") {
        continue;
      }

      // Track any tool calls in this message
      for (const toolCallId of callsAwaitingResults(assistantMsg)) {
        pendingToolCalls.set(toolCallId, i);
      }

      // If we have pending tool calls and encounter text or more tool calls,
      // check if the next message has the results
      if (pendingToolCalls.size > 0) {
        const nextMsg = messages[i + 1];

        // The next message MUST be a tool result message if we have pending calls
        if (nextMsg?.role !== "tool") {
          const pendingIds = Array.from(pendingToolCalls.keys()).join(", ");
          return {
            valid: false,
            error: `Message ${i}: tool_use blocks found without tool_result blocks immediately after: ${pendingIds}`,
          };
        }
      }
    } else if (msg.role === "tool") {
      const toolMsg = msg;

      // Process tool results and clear pending calls
      for (const content of toolMsg.content) {
        if (content.type === "tool-result") {
          const toolCallId = content.toolCallId;

          // Check if this result corresponds to a pending call
          if (!pendingToolCalls.has(toolCallId)) {
            return {
              valid: false,
              error: `Message ${i}: tool_result for ${toolCallId} has no corresponding tool_use`,
            };
          }

          // Check if the tool call was in the immediately previous assistant message
          const callIndex = pendingToolCalls.get(toolCallId);
          if (callIndex !== i - 1) {
            return {
              valid: false,
              error: `Message ${i}: tool_result for ${toolCallId} is not immediately after its tool_use (was in message ${callIndex ?? "unknown"})`,
            };
          }

          pendingToolCalls.delete(toolCallId);
        }
      }
    }
  }

  // Check for any remaining pending tool calls
  if (pendingToolCalls.size > 0) {
    const pendingIds = Array.from(pendingToolCalls.keys()).join(", ");
    return {
      valid: false,
      error: `Unresolved tool_use blocks without corresponding tool_result: ${pendingIds}`,
    };
  }

  return { valid: true };
}
