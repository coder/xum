import type { DynamicToolPartPending } from "@/common/types/toolParts";
import type { MuxMessageWithStepStarts } from "@/node/utils/messages/insertStepStartPartsForSdk";

/** The result a request sends for a call its row holds without one (answerInterruptedToolCalls). */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted before this tool call returned a result; it may have run in part.";

/** A call answered as failed, in the AI SDK's own state for a call whose tool threw. */
type InterruptedToolPart = Omit<DynamicToolPartPending, "state"> & {
  state: "output-error";
  errorText: string;
};

/** A row as convertToModelMessages reads it: step boundaries, and running calls answered. */
export type MuxMessageForSdk = Omit<MuxMessageWithStepStarts, "parts"> & {
  parts: Array<MuxMessageWithStepStarts["parts"][number] | InterruptedToolPart>;
};

/** Any part may come: only a tool part has a `state`, `input-available` for a call without result. */
const isRunningCall = (
  part: MuxMessageWithStepStarts["parts"][number]
): part is DynamicToolPartPending =>
  (part as Partial<DynamicToolPartPending>).state === "input-available";

/**
 * Request-only: answer each call a row holds without a result (`input-available`: a Stop, a
 * provider error or a crash came while it ran or waited to run) as a failed call whose error is
 * INTERRUPTED_TOOL_RESULT. The SDK sends that as the tool's error text (Anthropic: `is_error`;
 * OpenAI: `{"error": text}`), as it sends a thrown tool's.
 *
 * Why: the step's response went out whole in the request the Stop came after, its calls
 * included. Dropping the calls (convertToModelMessages' ignoreIncompleteToolCalls did) rewrote
 * that response, so the next request missed the prompt cache from there, and the model lost the
 * calls it made. A call without a result is no valid request on any provider, so each one gets
 * this one (decision Q3 by Thomas Kosiewski, 2026-12-09). The row keeps its running calls: the
 * transcript shows them as interrupted, and an ask_user_question answered later replaces its part.
 *
 * Runs after insertStepStartPartsForSdk, which reads the row as persisted: an unanswered call
 * ends no step, since the model never saw its result.
 */
export function answerInterruptedToolCalls(
  messages: readonly MuxMessageWithStepStarts[]
): MuxMessageForSdk[] {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) =>
      isRunningCall(part)
        ? { ...part, state: "output-error" as const, errorText: INTERRUPTED_TOOL_RESULT }
        : part
    ),
  }));
}
