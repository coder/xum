/**
 * What a bash-only bash call's own tool result carries of the `xum tool` calls that ended while it
 * ran in the foreground (bash-only experiment). Everything else about a bridged call stays in the
 * side log, so a turn's provider request is the same bytes live and rebuilt from history:
 * - `attachments`: the media its attach_file calls prepared. The step's media extraction moves
 *   them into a user message after the tool result, live and on rebuild, as for a flat
 *   attach_file; the model sees a placeholder in the result.
 * - `ui_only.new_context`: its new_context call asked for a new window, which starts once the
 *   step settles (StreamManager.settleStepBudget). ui_only never reaches a request.
 */
import type { EndedBridgeCallRecord } from "@/common/types/stream";
import type {
  AttachFileToolResult,
  BashToolResult,
  NewContextUiOnlyPayload,
  ToolOutputUiOnly,
} from "@/common/types/tools";

type AttachFileContent = Extract<AttachFileToolResult, { type: "content" }>;
type MediaPart = Extract<AttachFileContent["value"][1], { type: "media" }>;

/**
 * The media a successful attach_file call prepared. A call that ended without an error answered
 * with its content: a label, then the media (or, for a file only the user sees, no media).
 */
function attachedMedia(call: EndedBridgeCallRecord): MediaPart[] {
  if (call.toolName !== "attach_file" || !call.result.ok) return [];
  const prepared = (call.result.output as AttachFileContent).value[1];
  return prepared.type === "media" ? [prepared] : [];
}

function requestsNewContext(call: EndedBridgeCallRecord): boolean {
  return call.toolName === "new_context" && call.result.ok;
}

const NEW_CONTEXT_REQUESTED: NewContextUiOnlyPayload = { requested: true };

/** `result` with what the calls it took carry. */
export function withResultCalls(
  result: BashToolResult,
  calls: readonly EndedBridgeCallRecord[]
): BashToolResult {
  const attachments = calls.flatMap(attachedMedia);
  const newContext = calls.some(requestsNewContext);
  // Neither field is in the bash result schema, which PTC turns into the types its code sees.
  const uiOnly: ToolOutputUiOnly = { ...result.ui_only, new_context: NEW_CONTEXT_REQUESTED };
  return {
    ...result,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(newContext ? { ui_only: uiOnly } : {}),
  };
}
