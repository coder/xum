/**
 * What a goal continuation turn that ended without a tool call does to the goal. The turn's
 * finish must be "stop": a truncated turn keeps the goal active for the next continuation.
 * - "complete": the text-only finish is an implicit complete_goal.
 * - "pause": a bash-only turn with a user to answer waits for them (design 13); a headless
 *   caller has no one to wait for and keeps the implicit completion.
 * - "none": the turn called a tool, or did not finish.
 */
import type { StreamEndEvent } from "@/common/types/stream";

export type SilentContinuationGoalAction = "complete" | "pause" | "none";

export function silentContinuationGoalAction(
  payload: Pick<StreamEndEvent, "parts" | "metadata">,
  noInteractiveUser: boolean
): SilentContinuationGoalAction {
  if (payload.metadata.finishReason !== "stop") return "none";
  if (payload.parts.some((part) => part.type === "dynamic-tool")) return "none";
  return payload.metadata.toolMode === "bashOnly" && !noInteractiveUser ? "pause" : "complete";
}
