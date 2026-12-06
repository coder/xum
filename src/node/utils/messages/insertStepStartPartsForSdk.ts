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
 * now matches what each provider already accepted. Indices outside the row's parts are skipped,
 * and 0 needs no boundary. A row without indices, or with indices that are not strictly
 * ascending integers starting at 0 (corrupted history), splits where a step must have ended
 * (see legacyStepStarts).
 */
export function insertStepStartPartsForSdk(messages: MuxMessage[]): MuxMessageWithStepStarts[] {
  return messages.map((message) => {
    if (message.role !== "assistant") return message;
    const starts = stepStarts(message);
    if (starts.size === 0) return message;
    return {
      ...message,
      parts: message.parts.flatMap((part, index) =>
        starts.has(index) ? [{ type: "step-start" as const }, part] : [part]
      ),
    };
  });
}

/** The indices of the parts that open a later step of an assistant row. */
function stepStarts(message: MuxMessage): ReadonlySet<number> {
  const indices: unknown = message.metadata?.stepStartPartIndices;
  if (!isTrustedStepStartList(indices)) return legacyStepStarts(message.parts);
  return new Set(indices.filter((index) => index > 0 && index < message.parts.length));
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
