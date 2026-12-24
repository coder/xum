import type { ReviewNoteDataForDisplay } from "@/common/types/message";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import type { SendMessageOptions, FilePart } from "@/common/orpc/types";
import {
  pickPreservedSendOptions,
  type CompactionFollowUpRequest,
  type MuxMessage,
  type MuxMessageMetadata,
  type PluginHookContextEntry,
} from "@/common/types/message";
import type { GoalSyntheticMessageKind, TaskTurnKind } from "@/constants/goals";
import type { AutoModelRoutingRecord } from "@/common/types/autoModelRouting";
import { launchesTurnFields } from "@/common/utils/launchesTurn";

export function buildAutoCompactionFollowUp(params: {
  messageText: string;
  options: SendMessageOptions;
  modelForStream: string;
  fileParts?: FilePart[];
  agentInitiated?: boolean;
  goalKind?: GoalSyntheticMessageKind;
  goalId?: string;
  taskTurnKind?: TaskTurnKind;
  /** The diverted send launches its turn; its follow-up then does too. */
  launchesTurn?: boolean;
  muxMetadata?: MuxMessageMetadata;
  workspaceTurnMetadata?: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;
  /** The interrupted stream ran with a routed consent gate (see CompactionFollowUpRequest). */
  routedProjectConsent?: boolean;
  autoModelRouting?: AutoModelRoutingRecord;
  /** The diverted send already ran the message.send prompt hooks (see the field doc). */
  pluginSendHooksApplied?: true;
  pluginHookContext?: PluginHookContextEntry[];
}): CompactionFollowUpRequest {
  const followUp: CompactionFollowUpRequest = {
    text: params.messageText,
    // A routing record names the model its turn should run on. The live send may have gated
    // it back to the composer model over attachments this compaction folds away; the
    // follow-up carries the decision and re-gates against the post-boundary context.
    model: params.autoModelRouting?.model ?? params.modelForStream,
    agentId: params.options.agentId,
    ...pickPreservedSendOptions(params.options),
    ...launchesTurnFields(params.launchesTurn),
  };

  if (params.agentInitiated === true) {
    followUp.agentInitiated = true;
  }

  if (params.goalKind != null) {
    followUp.goalKind = params.goalKind;
  }

  if (params.goalId != null) {
    followUp.goalId = params.goalId;
  }

  if (params.taskTurnKind != null) {
    followUp.taskTurnKind = params.taskTurnKind;
  }

  if (params.fileParts && params.fileParts.length > 0) {
    followUp.fileParts = params.fileParts;
  }

  if (params.muxMetadata) {
    followUp.muxMetadata = params.muxMetadata;
  }

  if (params.workspaceTurnMetadata) {
    followUp.workspaceTurnMetadata = params.workspaceTurnMetadata;
  }

  if (params.routedProjectConsent === true) {
    followUp.routedProjectConsent = true;
  }
  if (params.autoModelRouting) {
    followUp.autoModelRouting = params.autoModelRouting;
  }

  if (params.pluginSendHooksApplied === true) {
    followUp.pluginSendHooksApplied = true;
  }

  if (params.pluginHookContext != null && params.pluginHookContext.length > 0) {
    followUp.pluginHookContext = params.pluginHookContext;
  }

  return followUp;
}

export function inheritOpenWorkspaceTurnMetadata(
  messages: readonly MuxMessage[]
): Extract<MuxMessageMetadata, { type: "workspace-turn-task" }> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    // Model-hidden records (plan-review snapshot/resolve/reopen, workflow display rows) are
    // UI state that can land after the correlated assistant cut; they are not turn boundaries.
    if (isModelHiddenMessage(message)) continue;
    const muxMetadata = message.metadata?.muxMetadata;
    if (message.role === "assistant") {
      if (
        muxMetadata?.type === "workspace-turn-task" &&
        message.metadata?.partial !== true &&
        message.metadata?.finishReason === "tool-calls"
      ) {
        return muxMetadata;
      }
      // On-send compaction can consume a monitor-wake continuation mid-turn,
      // hiding the correlated queue-cut assistant behind the new boundary. The
      // pre-compaction correlation is stamped on the summary's pending
      // follow-up (see the on-send divert in sendMessage), so the wake
      // continuation re-inherits it from there.
      if (
        muxMetadata?.type === "compaction-summary" &&
        muxMetadata.pendingFollowUp?.workspaceTurnMetadata != null
      ) {
        return muxMetadata.pendingFollowUp.workspaceTurnMetadata;
      }
      return undefined;
    }
    if (message.role === "user") {
      if (muxMetadata?.type === "bash-monitor-wake") {
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

// Type guard for compaction request metadata
// Supports both new `followUpContent` and legacy `continueMessage` for backwards compatibility
export interface CompactionRequestMetadata {
  type: "compaction-request";
  source?: "idle-compaction" | "auto-compaction";
  parsed: {
    followUpContent?: CompactionFollowUpRequest;
    // Legacy field - older persisted requests may use this instead of followUpContent
    continueMessage?: {
      text?: string;
      imageParts?: FilePart[];
      reviews?: ReviewNoteDataForDisplay[];
      muxMetadata?: MuxMessageMetadata;
      model?: string;
      agentId?: string;
      mode?: "exec" | "plan"; // Legacy: older versions stored mode instead of agentId
    };
  };
}

export function isCompactionRequestMetadata(meta: unknown): meta is CompactionRequestMetadata {
  if (typeof meta !== "object" || meta === null) return false;
  const obj = meta as Record<string, unknown>;
  if (obj.type !== "compaction-request") return false;
  if (typeof obj.parsed !== "object" || obj.parsed === null) return false;
  return true;
}
