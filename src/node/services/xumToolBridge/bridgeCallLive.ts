import type { BridgeCallEvent, BridgeCallRecord } from "@/common/types/stream";

/**
 * The live delivery of the side log (design 6): the `bridge-call` chat event for one record the
 * side log appended (a bridged call's start, its spawned work or its end). Every append goes out
 * when it happens, whether or not the bash call that made it still runs in a stream: a call from
 * a background job, from a call that a queued message moved to the background, or from an `&`
 * job reaches the todo panel, the question dock and the bash card's attachments at once, as a flat
 * call does.
 * Consumers apply the events in append order. The event is UI only: chat.jsonl never holds it,
 * so no provider request sees it, and a replay rebuilds it from the side log.
 */
export function bridgeCallLiveEvent(workspaceId: string, call: BridgeCallRecord): BridgeCallEvent {
  return { type: "bridge-call", workspaceId, call };
}
