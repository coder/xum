import type { StepStartUIPart } from "ai";

import type { MuxMessage } from "@/common/types/message";
import { isTrustedStepStartList } from "@/common/utils/messages/stepStartPartIndices";

/** A MuxMessage whose assistant parts may carry the SDK's request-only step boundaries. */
export type MuxMessageWithStepStarts = Omit<MuxMessage, "parts"> & {
  parts: Array<MuxMessage["parts"][number] | StepStartUIPart>;
};

/**
 * Request-only: put a `step-start` part before every later step of an assistant row, at the
 * persisted `metadata.stepStartPartIndices`.
 *
 * Why: inside a turn, each streamText step sends the previous steps as one assistant message
 * per step (the response as the model sent it) plus one tool message per step. The next turn
 * rebuilds the same steps from chat.jsonl, and convertToModelMessages starts a new assistant
 * message only at a `step-start` part, which StreamManager does not persist. Without the
 * boundaries, two sequential calls replayed as one parallel call, so the rebuilt request stopped
 * repeating the bytes the previous turn sent and missed the prompt cache from there.
 *
 * Applied for every provider: every provider's in-turn steps used this split, so the rebuild
 * now matches what each provider already accepted. A row without indices, or with indices that
 * are not strictly ascending integers starting at 0 (corrupted history), splits where a step
 * must have ended (see legacyStepStarts).
 *
 * Every row goes through as is, with no filter: convertToModelMessages opens no message for a
 * step-start before a row's first part (an empty block) and drops a step-start in a user row,
 * and an index past the row's parts matches no part.
 */
export function insertStepStartPartsForSdk(messages: MuxMessage[]): MuxMessageWithStepStarts[] {
  return messages.map((message) => {
    const starts = stepStarts(message);
    return {
      ...message,
      parts: message.parts.flatMap((part, index) =>
        starts.has(index) ? [{ type: "step-start" as const }, part] : [part]
      ),
    };
  });
}

/** The indices of the parts that open a step of a row. */
function stepStarts(message: MuxMessage): ReadonlySet<number> {
  const indices: unknown = message.metadata?.stepStartPartIndices;
  return isTrustedStepStartList(indices) ? new Set(indices) : legacyStepStarts(message.parts);
}

/**
 * A row persisted without trusted step boundaries: a step ends at its tool calls, since the
 * model waits for their results, so a part that follows an answered call opens the next step
 * (the split every rebuild made before boundaries were persisted). A step that opens with a call
 * cannot be told apart from a parallel call and stays in the step before it.
 */
function legacyStepStarts(parts: MuxMessage["parts"]): ReadonlySet<number> {
  const starts = new Set<number>();
  let answeredCall = false;
  parts.forEach((part, index) => {
    if (part.type === "dynamic-tool") {
      // Only an answered call reaches the request (ignoreIncompleteToolCalls drops the rest).
      answeredCall ||= part.state === "output-available";
    } else if (answeredCall) {
      starts.add(index);
      answeredCall = false;
    }
  });
  return starts;
}
