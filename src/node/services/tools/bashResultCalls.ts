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
import type { BridgeCallRecord } from "@/common/types/stream";
import type {
  BashToolResult,
  NewContextUiOnlyPayload,
  ToolOutputUiOnly,
} from "@/common/types/tools";
import { isPlainObject } from "@/common/utils/isPlainObject";

interface MediaPart {
  type: "media";
  data: string;
  mediaType: string;
  filename?: string;
}

function isMediaPart(value: unknown): value is MediaPart {
  return (
    isPlainObject(value) &&
    value.type === "media" &&
    typeof value.data === "string" &&
    typeof value.mediaType === "string"
  );
}

/** The media a successful attach_file call prepared: its result is a content container. */
function attachedMedia(call: BridgeCallRecord): MediaPart[] {
  const output = call.result?.ok === true ? call.result.output : undefined;
  if (call.toolName !== "attach_file" || !isPlainObject(output) || output.type !== "content") {
    return [];
  }
  return Array.isArray(output.value) ? output.value.filter(isMediaPart) : [];
}

function requestsNewContext(call: BridgeCallRecord): boolean {
  const output = call.result?.ok === true ? call.result.output : undefined;
  return call.toolName === "new_context" && isPlainObject(output) && output.success === true;
}

const NEW_CONTEXT_REQUESTED: NewContextUiOnlyPayload = { requested: true };

/** `result` with what the calls it took carry; unchanged (the same object) when none does. */
export function withResultCalls(
  result: BashToolResult,
  calls: readonly BridgeCallRecord[]
): BashToolResult {
  const attachments = calls.flatMap(attachedMedia);
  const newContext = calls.some(requestsNewContext);
  if (attachments.length === 0 && !newContext) return result;
  // Neither field is in the bash result schema, which PTC turns into the types its code sees.
  const uiOnly: ToolOutputUiOnly = { ...result.ui_only, new_context: NEW_CONTEXT_REQUESTED };
  return {
    ...result,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(newContext ? { ui_only: uiOnly } : {}),
  };
}
