/**
 * Transform ModelMessages to ensure Anthropic API compliance.
 * This operates on already-converted ModelMessages from Vercel AI SDK.
 */

import type {
  ModelMessage,
  AssistantModelMessage,
  ToolCallPart,
  ToolModelMessage,
  ToolResultPart,
  UserModelMessage,
} from "ai";
import {
  isContextBudgetWarningMessage,
  type MuxMessage,
  type MuxReasoningPart,
} from "@/common/types/message";
import type { PostCompactionAttachment } from "@/common/types/attachment";
import { MAX_POST_COMPACTION_INJECTION_CHARS } from "@/common/constants/attachments";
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
 * @param messages - The messages to filter
 * @param preserveReasoningOnly - If true, keep reasoning-only messages (for Extended Thinking)
 */
export function filterEmptyAssistantMessages(
  messages: MuxMessage[],
  preserveReasoningOnly = false
): MuxMessage[] {
  return messages.filter((msg) => {
    // Keep all non-assistant messages
    if (msg.role !== "assistant") {
      return true;
    }

    return hasProviderReplayableContent(msg, { preserveReasoningOnly });
  });
}

/**
 * Add [CONTINUE] sentinel to partial messages by inserting a user message.
 * This helps the model understand that a message was interrupted and to continue.
 * The sentinel is ONLY for model context, not shown in UI.
 *
 * OPTIMIZATION: If a user message already follows the partial assistant message,
 * we skip the sentinel - the user message itself provides the continuation signal.
 * This saves tokens and creates more natural conversation flow. A row an earlier request
 * already sent the sentinel after (metadata.interruptedSentinelSent) keeps it: that request's
 * bytes must repeat, or the prompt cache misses from the sentinel on (decision F16 A).
 *
 * We insert a separate user message instead of modifying the assistant message
 * because if the assistant message only has reasoning (no text), it will be
 * filtered out, and we'd lose the interruption context. A user message always
 * survives filtering.
 */
/** The id of the [CONTINUE] sentinel addInterruptedSentinel puts after partial row `messageId`. */
export const interruptedSentinelId = (messageId: string): string => `interrupted-${messageId}`;

export function addInterruptedSentinel(messages: MuxMessage[]): MuxMessage[] {
  const result: MuxMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    result.push(msg);

    // Only partial assistant rows carry `partial` (StreamManager's partial, and the compactor's
    // live copy of one), so the flag alone names the rows a sentinel may follow.
    const { partial, interruptedSentinelSent } = msg.metadata ?? {};
    // Only add sentinel if there's NO user message following
    // If user message follows, it provides the continuation context itself
    const nextRole = messages.at(i + 1)?.role;
    if (partial === true && (nextRole !== "user" || interruptedSentinelSent === true)) {
      // Request-only: the sentinel is never persisted, shown or counted (token counts read the
      // built model messages), and nothing on the request path reads row metadata from it, so
      // it carries none.
      result.push({
        id: interruptedSentinelId(msg.id),
        role: "user",
        parts: [{ type: "text", text: "[CONTINUE]" }],
      });
    }
  }

  return result;
}

/**
 * Inject agent transition context when the active agent changes mid-conversation.
 * Inserts a synthetic user message before the final user message to signal the agent switch.
 * This provides temporal context that helps models understand they should follow new agent instructions.
 *
 * When transitioning from plan → exec with plan content, includes the plan so the model
 * can evaluate its relevance to the current request.
 *
 * @param messages The conversation history
 * @param currentAgentId The agent id for the upcoming assistant response
 * @param toolNames Optional list of available tool names to include in transition message
 * @param planContent Optional plan content to include when transitioning plan → exec
 * @param planFilePath Optional plan file path to include when transitioning plan → exec
 * @returns Messages with agent transition context injected if needed
 */
export function injectAgentTransition(
  messages: MuxMessage[],
  currentAgentId?: string,
  toolNames?: string[],
  planContent?: string,
  planFilePath?: string
): MuxMessage[] {
  // No agent specified, nothing to do
  if (!currentAgentId) {
    return messages;
  }

  // Need at least one message to have a conversation
  if (messages.length === 0) {
    return messages;
  }

  // Find the last assistant message to check its agent
  const lastAssistantMessage = [...messages].reverse().find((m) => m.role === "assistant");
  const lastAgentId = lastAssistantMessage?.metadata?.agentId;

  // No agent transition if no previous agent or same agent
  if (!lastAgentId || lastAgentId === currentAgentId) {
    return messages;
  }

  // Agent transition detected! Inject a synthetic user message before the last user message
  // This provides temporal context: user says "switch agents" before their actual request

  // Find the index of the last user message
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isContextBudgetWarningMessage(messages[i])) {
      lastUserIndex = i;
      break;
    }
  }

  // If there's no user message, can't inject transition (nothing to inject before)
  if (lastUserIndex === -1) {
    return messages;
  }

  const result: MuxMessage[] = [];

  // Add all messages up to (but not including) the last user message
  for (let i = 0; i < lastUserIndex; i++) {
    result.push(messages[i]);
  }

  // Inject agent transition message right before the last user message
  let transitionText = `[Agent switched from ${lastAgentId} to ${currentAgentId}. Follow ${currentAgentId} agent instructions.`;

  // Append tool availability if provided
  if (toolNames && toolNames.length > 0) {
    transitionText += ` Available tools: ${toolNames.join(", ")}.]`;
  } else {
    transitionText += "]";
  }

  // When transitioning from the plan agent to exec, include the plan for context.
  // This avoids wasting tokens on tool calls just to re-read the plan file.
  const transitioningFromPlan = lastAgentId === "plan";
  const transitioningToExec = currentAgentId === "exec";
  if (planContent && transitioningFromPlan && transitioningToExec) {
    const planFilePathText = planFilePath ? `Plan file path: ${planFilePath}\n\n` : "";
    transitionText += `

${planFilePathText}The following plan was developed in the plan agent. Based on the user's message, determine if they have accepted the plan. If accepted and relevant, implement it directly (do not re-plan).
Only do extra exploration or spawn sub-agents if the plan is missing critical details or conflicts with the repo:

<plan>
${planContent}
</plan>`;
  }

  const transitionMessage: MuxMessage = {
    id: `agent-transition-${Date.now()}`,
    role: "user",
    parts: [
      {
        type: "text",
        text: transitionText,
      },
    ],
    metadata: {
      timestamp: Date.now(),
      synthetic: true,
    },
  };
  result.push(transitionMessage);

  // Add the last user message and any remaining messages
  for (let i = lastUserIndex; i < messages.length; i++) {
    result.push(messages[i]);
  }

  return result;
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
 * excepted, as in injectAgentTransition), or last without one. It is request-only and comes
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

/** The task statuses of a task that has not reported yet. */
const WAITING_TASK_STATUSES: ReadonlySet<unknown> = new Set([
  "queued",
  "starting",
  "running",
  "awaiting_report",
]);

type ToolResultOutput = ToolResultPart["output"];

/**
 * Whether a `task_await` result shows no progress: every task still waits, with no output. A
 * waiting task carries no report (TaskAwaitToolActiveResultSchema has none). Anything else, an
 * error result or JSON without a list of tasks, is progress.
 */
function isNoProgressTaskAwaitOutput(output: ToolResultOutput): boolean {
  const results =
    output.type === "json" ? (output.value as { results?: unknown } | null)?.results : undefined;
  return Array.isArray(results) && results.every(isWaitingTask);
}

/** A `task_await` result entry of a task that still waits, with no output yet. */
function isWaitingTask(entry: unknown): boolean {
  const { status, output } = (entry ?? {}) as { status?: unknown; output?: unknown };
  return WAITING_TASK_STATUSES.has(status) && !output;
}

/**
 * The input fingerprint of the no-progress `task_await` poll at `index`: a message holding only
 * the call, answered by the tool message right after it. Undefined for anything else.
 *
 * After keepSendableParts a tool message answers the message right before it, one result per call
 * (convertToModelMessages), and Xum sends no tool approvals. So a one-part message followed by a
 * tool message is that call, and the tool message holds its result alone.
 */
function noProgressPollAt(messages: readonly ModelMessage[], index: number): string | undefined {
  const call = messages[index];
  const answer = messages[index + 1];
  if (answer?.role !== "tool" || call.content.length !== 1) return undefined;
  const [callPart] = call.content as ToolCallPart[];
  const [result] = answer.content as ToolResultPart[];
  return callPart.toolName === "task_await" && isNoProgressTaskAwaitOutput(result.output)
    ? JSON.stringify(callPart.input)
    : undefined;
}

/**
 * Coalesce consecutive no-progress `task_await` tool-call/tool-result message pairs.
 *
 * `task_await` is commonly polled in a loop while waiting on sub-agent tasks.
 * When there's no new output, those polls add near-duplicate tool messages to
 * provider context, increasing tokens without adding information.
 *
 * A poll pair leaves when the next pair is the same no-progress poll (same input), so each
 * run keeps only its last pair. Pairs leave whole, which keeps every call answered right
 * after it (Anthropic tool_use/tool_result adjacency). It runs once the request holds only
 * what it sends, so polls that meet there form one run.
 */
function coalesceConsecutiveNoProgressTaskAwaitPairs(messages: ModelMessage[]): ModelMessage[] {
  const leaving = new Set<number>();
  messages.forEach((_, index) => {
    const poll = noProgressPollAt(messages, index);
    if (poll !== undefined && poll === noProgressPollAt(messages, index + 2)) {
      leaving.add(index).add(index + 1);
    }
  });
  return messages.filter((_, index) => !leaving.has(index));
}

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

/**
 * Merge consecutive user messages with newline separators, for providers other than Anthropic
 * and OpenAI. When filtering removes assistant messages (an empty reply, an interrupted step
 * before [CONTINUE]), user messages meet. Those providers' SDKs send each user message on its
 * own, and their APIs are not known to accept two in a row, so they get one message. The joined
 * text still starts with the earlier message's text, so a text-prefix cache extends.
 *
 * Each message keeps its parts in their order (text, a PNG, then an SVG inlined as text stays in
 * that order). The separator goes only between the merged messages: where the earlier one ends
 * in text and the later one starts with text, the two join with a newline. Next to a file there
 * is nothing to join, so no separator is added.
 */
function mergeConsecutiveUserMessages(messages: ModelMessage[]): ModelMessage[] {
  const merged: ModelMessage[] = [];

  for (const msg of messages) {
    const prevMsg = merged.at(-1);
    if (msg.role !== "user" || prevMsg?.role !== "user") {
      merged.push(msg);
      continue;
    }
    const parts = [...userPartsOf(prevMsg.content)];
    const next = userPartsOf(msg.content);
    // Neither is empty: an empty user message left the request (keepSendableParts).
    const last = parts[parts.length - 1];
    const first = next[0];
    if (last.type === "text" && first.type === "text") {
      parts[parts.length - 1] = { ...last, text: `${last.text}\n${first.text}` };
      parts.push(...next.slice(1));
    } else {
      parts.push(...next);
    }
    merged[merged.length - 1] = { role: "user", content: parts };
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
  // passes after this one see the request the SDK sends (a poll whose message held an unsigned
  // run is a lone call there).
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
 * 3. Coalesce consecutive no-progress `task_await` polls - all providers
 * 4. Merge consecutive assistant messages - Anthropic; merge consecutive user messages - other
 *    providers than Anthropic and OpenAI
 *
 * User messages that meet stay apart for Anthropic and OpenAI: the Anthropic SDK sends them as
 * one message of separate blocks ("Consecutive `user` or `assistant` turns in your request will
 * be combined into a single turn", Messages API), and OpenAI takes them as separate input items.
 * So the earlier message keeps its bytes, and the cached prefix the requests before sent extends
 * (maintainer decision, 2026-12-06). Joining the texts would rewrite the earlier block, and the
 * cache would miss from there.
 *
 * Note: encryptedContent stripping happens earlier in streamManager when tool results
 * are first stored, not during message transformation.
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
  const sendable = coalesceConsecutiveNoProgressTaskAwaitPairs(
    replay.then(keepSendableParts(messages, replay.keep))
  );
  switch (provider) {
    // The assistant merge is Anthropic-only: other providers accept adjacent assistant rows, and
    // an unconditional merge would change provider-request bytes for histories that contain them
    // outside this path (recovery, imported history).
    case "anthropic":
      return mergeConsecutiveAssistantMessages(sendable);
    case "openai":
      return sendable;
    default:
      return mergeConsecutiveUserMessages(sendable);
  }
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
      for (const content of assistantMsg.content) {
        if (content.type === "tool-call") {
          pendingToolCalls.set(content.toolCallId, i);
        }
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
