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
 * are not strictly ascending integers starting at 0 (corrupted history), splits where a step must
 * have ended (see legacyStepStarts).
 *
 * No guard is needed for the boundaries convertToModelMessages ignores (ai's processBlock returns
 * on an empty block, and its user and system branches keep only text, file and data parts): a
 * step-start before part 0 opens an empty block, an index past the parts matches no part, and
 * a user or system row holds no step-start that reaches the request.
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
  return new Set(isTrustedStepStartList(indices) ? indices : legacyStepStarts(message.parts));
}

/**
 * A row persisted without trusted step boundaries: a step ends at its tool calls, since the
 * model waits for their results, so a part that follows an answered call opens the next step
 * (the split every rebuild made before boundaries were persisted). A step that opens with a call
 * cannot be told apart from a parallel call and stays in the step before it.
 */
function legacyStepStarts(parts: MuxMessage["parts"]): number[] {
  const starts: number[] = [];
  let answeredCall = false;
  parts.forEach((part, index) => {
    if (part.type === "dynamic-tool") {
      // An unanswered call (a Stop while it ran) ends no step: the model never saw its result, so
      // a part after it is the same step's (answerInterruptedToolCalls answers it afterwards).
      answeredCall ||= part.state === "output-available";
    } else if (answeredCall) {
      starts.push(index);
      answeredCall = false;
    }
  });
  return starts;
}
