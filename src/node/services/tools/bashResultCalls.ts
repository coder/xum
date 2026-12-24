/**
 * What a bash-only bash call's own tool result carries of the `xum tool` calls that ended while it
 * ran in the foreground (bash-only experiment). Everything else about a bridged call stays in the
 * side log, so a turn's provider request is the same bytes live and rebuilt from history:
 * - `attachments`: the media its calls returned (an attach_file's prepared file, an MCP tool's
 *   image), less a `--no-attach` call's, types no request attaches and what the result's budget
 *   left out (BashCallResultTake).
 *   The step's media extraction moves them into a user message after the tool result, live and on
 *   rebuild, as for a flat call's media; the model sees a placeholder in the result.
 * - `ui_only.new_context`: its new_context call asked for a new window, which starts once the
 *   step settles (StreamManager.settleStepBudget). ui_only never reaches a request.
 * - `ui_only.project_skill_content`: the stream's context held project skill content by then, so
 *   what bash printed can repeat it (toolOutputCarriesProjectSkillContent).
 */
import type { EndedBridgeCallRecord } from "@/common/types/stream";
import type {
  BashToolResult,
  NewContextUiOnlyPayload,
  ProjectSkillContentUiOnlyPayload,
  ToolOutputUiOnly,
} from "@/common/types/tools";
import { isMediaPart, type AISDKMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
import { isToolContentResult } from "@/common/utils/tools/toolContentResult";

/** A bridged call that its bash call's result takes, with the media that go with that result. */
export interface BashResultCall {
  readonly record: EndedBridgeCallRecord;
  readonly media: readonly AISDKMediaPart[];
}

/**
 * The media a bridged call returned, as flat mode finds them in its tool result: the media parts
 * of a content result. A file attach_file shows the user only is no media.
 */
export function bridgedCallMedia(call: EndedBridgeCallRecord): AISDKMediaPart[] {
  const output = call.result.output;
  return isToolContentResult(output) ? output.value.filter(isMediaPart) : [];
}

function requestsNewContext(call: EndedBridgeCallRecord): boolean {
  return call.toolName === "new_context" && call.result.ok;
}

const NEW_CONTEXT_REQUESTED: NewContextUiOnlyPayload = { requested: true };
const PROJECT_SKILL_CONTENT_CARRIED: ProjectSkillContentUiOnlyPayload = { carried: true };

/**
 * `result` with what the calls it took carry. `projectSkillContentInContext` is the stream's live
 * provenance (ToolConfiguration.projectSkillContentInContext) rather than a scan of `calls`: a
 * bridged read that ended after its own bash call moved to the background is in no call's take,
 * and the model sees it through a later bash call.
 */
export function withResultCalls(
  result: BashToolResult,
  calls: readonly BashResultCall[],
  options?: { projectSkillContentInContext: boolean }
): BashToolResult {
  const attachments = calls.flatMap((call) => call.media);
  const carriesProjectSkillContent = options?.projectSkillContentInContext === true;
  const newContext = calls.some((call) => requestsNewContext(call.record));
  // Neither field is in the bash result schema.
  const uiOnly: ToolOutputUiOnly = {
    ...result.ui_only,
    ...(newContext ? { new_context: NEW_CONTEXT_REQUESTED } : {}),
    ...(carriesProjectSkillContent ? { project_skill_content: PROJECT_SKILL_CONTENT_CARRIED } : {}),
  };
  return {
    ...result,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(newContext || carriesProjectSkillContent ? { ui_only: uiOnly } : {}),
  };
}
