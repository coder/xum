import type { ReviewNoteDataForDisplay } from "@/common/types/message";
import assert from "@/common/utils/assert";
import { selectKeepRecentTailStartIndex } from "@/common/utils/messages/keepRecentTail";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import { isNonNegativeInteger } from "@/common/utils/numbers";
import { RLM_KEEP_RECENT_FLOOR_TOKENS } from "@/constants/rlmCompaction";
import type { HistoryService } from "../historyService";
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

export function buildAutoCompactionFollowUp(params: {
  messageText: string;
  options: SendMessageOptions;
  modelForStream: string;
  fileParts?: FilePart[];
  agentInitiated?: boolean;
  goalKind?: GoalSyntheticMessageKind;
  goalId?: string;
  taskTurnKind?: TaskTurnKind;
  muxMetadata?: MuxMessageMetadata;
  workspaceTurnMetadata?: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;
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

/**
 * Inputs that continue a still-open delegated workspace turn instead of superseding it: a
 * bash-monitor wake, and trusted guidance sent before the target's delegated turn was
 * resolvable ("task-guidance"). A queue cut by one carries the active stream's correlation,
 * and its dispatch inherits the open turn (inheritOpenWorkspaceTurnMetadata).
 */
export function inheritsOpenWorkspaceTurn(muxMetadata: unknown): boolean {
  if (typeof muxMetadata !== "object" || muxMetadata === null) return false;
  const type = (muxMetadata as Record<string, unknown>).type;
  return type === "bash-monitor-wake" || type === "task-guidance";
}

/** Refusal for "task-guidance" metadata on a send TaskService.sendTrustedGuidance did not make. */
export const TASK_GUIDANCE_METADATA_RESERVED_MESSAGE =
  "Task guidance metadata is reserved for messages from a parent or sibling agent.";

export function inheritOpenWorkspaceTurnMetadata(
  messages: readonly MuxMessage[]
): Extract<MuxMessageMetadata, { type: "workspace-turn-task" }> | undefined {
  // Set while walking past a guidance trigger's own pre-turn payload rows (see below).
  let inGuidancePayload = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    // Model-hidden records (plan-review snapshot/resolve/reopen, workflow display rows) are
    // UI state that can land after the correlated assistant cut; they are not turn boundaries.
    if (isModelHiddenMessage(message)) continue;
    const muxMetadata = message.metadata?.muxMetadata;
    if (message.role === "assistant") {
      // A sibling's guidance dispatches with its child-controlled payload as synthetic
      // assistant rows persisted right before its trigger (TaskService.dispatchFamilyMessage,
      // preTurnMessages). They belong to that trigger, so they are part of its continuation; a
      // payload no guidance trigger directly follows is not.
      if (
        inGuidancePayload &&
        muxMetadata?.type === "family-message" &&
        message.metadata?.synthetic === true
      ) {
        continue;
      }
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
      // Guidance rows are synthetic (TaskService sends them as such, and generic sends cannot
      // carry the type): a non-synthetic one is a forged row and supersedes like a prompt.
      if (
        inheritsOpenWorkspaceTurn(muxMetadata) &&
        (muxMetadata?.type !== "task-guidance" || message.metadata?.synthetic === true)
      ) {
        inGuidancePayload = muxMetadata?.type === "task-guidance";
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

export async function computeKeepRecentTailStamp(
  historyService: HistoryService,
  workspaceId: string,
  enabled: boolean
): Promise<{ startHistorySequence: number } | undefined> {
  if (!enabled) return undefined;
  const historyResult = await historyService.getHistoryFromLatestBoundary(workspaceId);
  if (!historyResult.success) {
    return undefined;
  }

  // Size the tail over the rows a provider request would actually contain. Model-hidden rows
  // (plan-review records, workflow display rows) are stripped from every request and from the
  // preserved tail copies, yet a single plan snapshot can exceed the whole floor — charging it
  // here would make the selector drop the entire visible tail. The selector's index points into
  // this filtered array; the stamp below is the row's durable historySequence, which is why no
  // index remapping is needed.
  const messages = historyResult.data.filter((message) => !isModelHiddenMessage(message));
  const startIndex = selectKeepRecentTailStartIndex(messages, RLM_KEEP_RECENT_FLOOR_TOKENS);
  if (startIndex === -1) {
    return undefined;
  }

  const startHistorySequence = messages[startIndex].metadata?.historySequence;
  assert(
    isNonNegativeInteger(startHistorySequence),
    "keep-recent tail selector must only pick rows with a valid historySequence"
  );
  return { startHistorySequence };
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
