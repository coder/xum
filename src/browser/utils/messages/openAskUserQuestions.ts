import { useSyncExternalStore } from "react";

import type { DisplayedMessage } from "@/common/types/message";
import {
  getAskUserQuestionOccurrences,
  isAskUserQuestionOccurrenceOpen,
} from "@/common/utils/tools/askUserQuestionSummary";
// Not toolDefinitions.ts: this module is in the main chunk (via the aggregator), and that file
// would bring every tool schema with it (#7363).
import { AskUserQuestionToolArgsSchema } from "@/common/utils/tools/askUserQuestionSchemas";
import { getNestedToolStatus } from "@/browser/features/Tools/Shared/toolStatus";

// Which ask_user_question rows still take answers. One selector serves the dock above the chat
// input, the transcript stubs and transcript truncation (StreamingMessageAggregator keeps these
// rows past its display cap), so they can never disagree. Kept free of store and API imports,
// since WorkspaceStore imports the aggregator.

// Answers whose message the backend accepted, by question row. Like Codex, the question is then
// done; the message is ordinary input, so a queued one the user withdraws (Stop) comes back to the
// composer like any queued message. This also covers a message batched into an earlier queued
// one, whose metadata the queue does not keep, so no answer row may ever land. Held for the app
// session rather than per card: the dock above the chat input, the transcript row and a remounted
// card must all agree the question is answered, or the form would come back.
const acceptedAnswers = new Map<string, Record<string, string>>();
const acceptedAnswersListeners = new Set<() => void>();
let acceptedAnswersVersion = 0;

/** One question row: rows are told apart by display id, since providers may reuse tool call ids. */
export interface QuestionRowKey {
  workspaceId: string | undefined;
  toolCallId: string;
  rowId: string | undefined;
}

function getAcceptedAnswersKey(question: QuestionRowKey): string {
  return JSON.stringify([
    question.workspaceId ?? null,
    question.toolCallId,
    question.rowId ?? null,
  ]);
}

export function subscribeAcceptedAnswers(listener: () => void): () => void {
  acceptedAnswersListeners.add(listener);
  return () => acceptedAnswersListeners.delete(listener);
}

/** The answers this app accepted for a non-blocking question row, or null. */
export function getAcceptedAnswers(question: QuestionRowKey): Record<string, string> | null {
  return acceptedAnswers.get(getAcceptedAnswersKey(question)) ?? null;
}

export function setAcceptedAnswers(
  question: QuestionRowKey,
  answers: Record<string, string>
): void {
  acceptedAnswers.set(getAcceptedAnswersKey(question), answers);
  acceptedAnswersVersion += 1;
  for (const listener of acceptedAnswersListeners) {
    listener();
  }
}

/** Re-renders the caller whenever a non-blocking answer is accepted (see getAcceptedAnswers). */
export function useAcceptedAnswersVersion(): number {
  return useSyncExternalStore(subscribeAcceptedAnswers, () => acceptedAnswersVersion);
}

export type AskUserQuestionToolMessage = Extract<DisplayedMessage, { type: "tool" }>;

/**
 * Rows with malformed args render as the generic tool card, which neither takes answers nor
 * releases itself from the dock, so they stay in the transcript (checked last: it parses args).
 */
function hasValidAskUserQuestionArgs(message: AskUserQuestionToolMessage): boolean {
  return AskUserQuestionToolArgsSchema.safeParse(message.args).success;
}

function isToolRow(message: DisplayedMessage): message is AskUserQuestionToolMessage {
  return message.type === "tool";
}

/**
 * The bridged calls a bash row made, as tool rows right after it; the question selectors keep the
 * ask_user_question ones (isAskUserQuestionRow), as they do of the transcript's own rows. Only a
 * bash row's nested calls hold a question: other rows have no nested calls, and code_execution
 * cannot call the tool (it is ptcExcluded).
 */
function bridgedQuestionRows(message: DisplayedMessage): AskUserQuestionToolMessage[] {
  const tool = message as Extract<DisplayedMessage, { type: "tool" }>;
  return (tool.nestedCalls ?? []).map((call) => ({
    type: "tool",
    id: `${tool.id}/${call.toolCallId}`,
    historyId: tool.historyId,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    args: call.input,
    result: call.output,
    // The status its line on the bash card shows. A question answers at once (bash-only runs no
    // plan agent, toolMode.ts), so an interrupted bash call never cuts one off.
    status: getNestedToolStatus(call.state, call.output, false, call.failed),
    isPartial: tool.isPartial,
    historySequence: tool.historySequence,
    timestamp: call.timestamp,
  }));
}

/**
 * Bash-only: the transcript with each bash row's bridged questions (`xum tool ask_user_question`)
 * as question rows right after it. They have no transcript row (the bash card lists each as one
 * line), so only the dock and the selectors that serve it see them; their answers arrive as a
 * later answer row, as a flat question's do.
 */
export function withBridgedQuestionRows(
  messages: readonly DisplayedMessage[]
): readonly DisplayedMessage[] {
  const rows: DisplayedMessage[] = [];
  for (const message of messages) rows.push(message, ...bridgedQuestionRows(message));
  return rows;
}

/**
 * The transcript rows that hold an open question: its own row, or for a bridged question
 * (bash-only) the bash row it docks from.
 */
export function findOpenQuestionTranscriptRowIds(
  workspaceId: string | undefined,
  messages: readonly DisplayedMessage[]
): Set<string> {
  const open = new Set(findOpenAskUserQuestions(workspaceId, messages).map((row) => row.id));
  const rowIds = new Set(open);
  for (const message of messages) {
    if (bridgedQuestionRows(message).some((row) => open.has(row.id))) rowIds.add(message.id);
  }
  return rowIds;
}

/**
 * The ask_user_question rows that still take answers, in transcript order: a blocking question
 * while its tool call executes, and a non-blocking one until this app accepted its answers, an
 * answer row for it lands, a compaction boundary drops it from the agent's context, or a later
 * question reuses its tool call id. These are the card's own checks on the same row (see
 * getNonBlockingQuestionState): if the two disagreed, a docked card would release a row that
 * this keeps re-adding. One pass, since ChatPane runs it on every streamed delta.
 */
export function findOpenAskUserQuestions(
  workspaceId: string | undefined,
  messages: readonly DisplayedMessage[]
): AskUserQuestionToolMessage[] {
  return getAskUserQuestionOccurrences(withBridgedQuestionRows(messages))
    .filter(
      ({ row, state }) =>
        isToolRow(row) &&
        isAskUserQuestionOccurrenceOpen(row, state) &&
        getAcceptedAnswers({ workspaceId, toolCallId: row.toolCallId, rowId: row.id }) === null
    )
    .map(({ row }) => row)
    .filter(isToolRow)
    .filter(hasValidAskUserQuestionArgs);
}
