import type { z } from "zod";
import type * as schemas from "./schemas";
import type {
  OnChatCursorSchema,
  OnChatHistoryCursorSchema,
  OnChatModeSchema,
} from "./schemas/stream";

import type {
  StreamStartEvent,
  StreamDeltaEvent,
  StreamEndEvent,
  StreamAbortEvent,
  StreamRewindEvent,
  ToolCallStartEvent,
  ToolCallExecutionStartEvent,
  ToolCallDeltaEvent,
  ToolCallEndEvent,
  BashOutputEvent,
  BashSandboxApprovalEvent,
  TaskCreatedEvent,
  WorkflowRunAttachedEvent,
  BridgeCallEvent,
  ReasoningDeltaEvent,
  ReasoningEndEvent,
  UsageDeltaEvent,
  RuntimeStatusEvent,
  StreamLifecycleEvent,
} from "@/common/types/stream";

export type BranchListResult = z.infer<typeof schemas.BranchListResultSchema>;
export type SendMessageOptions = z.infer<typeof schemas.SendMessageOptionsSchema>;
export type HistoryEditPrecondition = z.infer<typeof schemas.HistoryEditPreconditionSchema>;

// Provider types (single source of truth - derived from schemas)
export type ProviderModelEntry = z.infer<typeof schemas.ProviderModelEntrySchema>;
export type ProviderModelDiscoveryResult = z.infer<
  typeof schemas.ProviderModelDiscoveryResultSchema
>;
export type ModelCatalogEntry = z.infer<typeof schemas.ModelCatalogEntrySchema>;
export type ModelCatalogSearchInput = z.infer<typeof schemas.ModelCatalogSearchInputSchema>;
export type ModelCatalogSearchResult = z.infer<typeof schemas.ModelCatalogSearchResultSchema>;
export type ProviderConfigInfo = z.infer<typeof schemas.ProviderConfigInfoSchema>;
export type ProvidersConfigMap = z.infer<typeof schemas.ProvidersConfigMapSchema>;
export type CustomProviderMutationError = z.infer<typeof schemas.CustomProviderMutationErrorSchema>;
export type AddCustomProviderInput = z.infer<typeof schemas.providers.addCustomProvider.input>;
export type FilePart = z.infer<typeof schemas.FilePartSchema>;
export type WorkspaceChatMessage = z.infer<typeof schemas.WorkspaceChatMessageSchema>;
/** An onChat event: a WorkspaceChatMessage or an onChat-only `message-batch` (#5102). */
export type OnChatEvent = z.infer<typeof schemas.OnChatEventSchema>;
/** One held input's display data (see HeldInputsChangedEventSchema). */
export type HeldInput = Extract<
  WorkspaceChatMessage,
  { type: "held-inputs-changed" }
>["heldInputs"][number];
export type AcpPromptCorrelation = z.infer<typeof schemas.AcpPromptCorrelationSchema>;
export type CaughtUpMessage = z.infer<typeof schemas.CaughtUpMessageSchema>;
export type OnChatCursor = z.infer<typeof OnChatCursorSchema>;
export type OnChatHistoryCursor = z.infer<typeof OnChatHistoryCursorSchema>;
export type OnChatMode = z.infer<typeof OnChatModeSchema>;
export type OnChatDowngradeReason = z.infer<typeof schemas.OnChatDowngradeReasonSchema>;
export type StreamErrorMessage = z.infer<typeof schemas.StreamErrorMessageSchema>;
export type DeleteMessage = z.infer<typeof schemas.DeleteMessageSchema>;
export type GoalBudgetLimitedEvent = z.infer<typeof schemas.GoalBudgetLimitedEventSchema>;
export type PluginHookNoticeEvent = z.infer<typeof schemas.PluginHookNoticeEventSchema>;
export type WorkspaceInitEvent = z.infer<typeof schemas.WorkspaceInitEventSchema>;
export type UpdateStatus = z.infer<typeof schemas.UpdateStatusSchema>;
export type RestartBlocker = z.infer<typeof schemas.RestartBlockerSchema>;
export type DesktopPrereqStatus = z.infer<typeof schemas.desktop.getPrereqStatus.output>;
export type ChatMuxMessage = z.infer<typeof schemas.ChatMuxMessageSchema>;
export type WorkspaceStatsSnapshot = z.infer<typeof schemas.WorkspaceStatsSnapshotSchema>;
export type WorkspaceActivitySnapshot = z.infer<typeof schemas.WorkspaceActivitySnapshotSchema>;
export type FrontendWorkspaceMetadataSchemaType = z.infer<
  typeof schemas.FrontendWorkspaceMetadataSchema
>;

// Server types (single source of truth - derived from schemas)
export type ApiServerStatus = z.infer<typeof schemas.ApiServerStatusSchema>;
export type ServerAuthSession = z.infer<typeof schemas.ServerAuthSessionSchema>;
// Experiment types (single source of truth - derived from schemas)
// Type guards for common chat message variants
export function isCaughtUpMessage(msg: WorkspaceChatMessage): msg is CaughtUpMessage {
  return (msg as { type?: string }).type === "caught-up";
}

export function isStreamError(msg: WorkspaceChatMessage): msg is StreamErrorMessage {
  return (msg as { type?: string }).type === "stream-error";
}

export function isDeleteMessage(msg: WorkspaceChatMessage): msg is DeleteMessage {
  return (msg as { type?: string }).type === "delete";
}

export function isStreamStart(msg: WorkspaceChatMessage): msg is StreamStartEvent {
  return (msg as { type?: string }).type === "stream-start";
}

export function isStreamDelta(msg: WorkspaceChatMessage): msg is StreamDeltaEvent {
  return (msg as { type?: string }).type === "stream-delta";
}

export function isStreamEnd(msg: WorkspaceChatMessage): msg is StreamEndEvent {
  return (msg as { type?: string }).type === "stream-end";
}

export function isStreamAbort(msg: WorkspaceChatMessage): msg is StreamAbortEvent {
  return (msg as { type?: string }).type === "stream-abort";
}

export function isStreamRewind(msg: WorkspaceChatMessage): msg is StreamRewindEvent {
  return (msg as { type?: string }).type === "stream-rewind";
}

export function isToolCallStart(msg: WorkspaceChatMessage): msg is ToolCallStartEvent {
  return (msg as { type?: string }).type === "tool-call-start";
}

export function isToolCallExecutionStart(
  msg: WorkspaceChatMessage
): msg is ToolCallExecutionStartEvent {
  return (msg as { type?: string }).type === "tool-call-execution-start";
}

export function isToolCallDelta(msg: WorkspaceChatMessage): msg is ToolCallDeltaEvent {
  return (msg as { type?: string }).type === "tool-call-delta";
}

export function isBashOutputEvent(msg: WorkspaceChatMessage): msg is BashOutputEvent {
  return (msg as { type?: string }).type === "bash-output";
}

// dry-duplicate-ok: one type guard per chat event type, the pattern of this file
export function isBashSandboxApprovalEvent(
  msg: WorkspaceChatMessage
): msg is BashSandboxApprovalEvent {
  return (msg as { type?: string }).type === "bash-sandbox-approval";
}

export function isTaskCreatedEvent(msg: WorkspaceChatMessage): msg is TaskCreatedEvent {
  return (msg as { type?: string }).type === "task-created";
}

export function isBridgeCallEvent(msg: WorkspaceChatMessage): msg is BridgeCallEvent {
  return (msg as { type?: string }).type === "bridge-call";
}

export function isWorkflowRunAttachedEvent(
  msg: WorkspaceChatMessage
): msg is WorkflowRunAttachedEvent {
  return (msg as { type?: string }).type === "workflow-run-attached";
}

export function isToolCallEnd(msg: WorkspaceChatMessage): msg is ToolCallEndEvent {
  return (msg as { type?: string }).type === "tool-call-end";
}

export function isReasoningDelta(msg: WorkspaceChatMessage): msg is ReasoningDeltaEvent {
  return (msg as { type?: string }).type === "reasoning-delta";
}

export function isReasoningEnd(msg: WorkspaceChatMessage): msg is ReasoningEndEvent {
  return (msg as { type?: string }).type === "reasoning-end";
}

export function isUsageDelta(msg: WorkspaceChatMessage): msg is UsageDeltaEvent {
  return (msg as { type?: string }).type === "usage-delta";
}

export function isMuxMessage(msg: WorkspaceChatMessage): msg is ChatMuxMessage {
  return (msg as { type?: string }).type === "message";
}

export function isInitStart(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceInitEvent, { type: "init-start" }> {
  return (msg as { type?: string }).type === "init-start";
}

export function isInitOutput(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceInitEvent, { type: "init-output" }> {
  return (msg as { type?: string }).type === "init-output";
}

export function isInitProgress(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceInitEvent, { type: "init-progress" }> {
  return msg.type === "init-progress";
}

export function isInitEnd(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceInitEvent, { type: "init-end" }> {
  return (msg as { type?: string }).type === "init-end";
}

export function isGoalBudgetLimitedEvent(msg: WorkspaceChatMessage): msg is GoalBudgetLimitedEvent {
  return (msg as { type?: string }).type === "goal-budget-limited";
}

export function isPluginHookNoticeEvent(msg: WorkspaceChatMessage): msg is PluginHookNoticeEvent {
  return (msg as { type?: string }).type === "plugin-hook-notice";
}

export function isQueuedMessageChanged(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceChatMessage, { type: "queued-message-changed" }> {
  return (msg as { type?: string }).type === "queued-message-changed";
}

export function isRestoreToInput(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceChatMessage, { type: "restore-to-input" }> {
  return (msg as { type?: string }).type === "restore-to-input";
}

export function isHeldInputsChanged(
  msg: WorkspaceChatMessage
): msg is Extract<WorkspaceChatMessage, { type: "held-inputs-changed" }> {
  return (msg as { type?: string }).type === "held-inputs-changed";
}

export function isStreamLifecycle(msg: WorkspaceChatMessage): msg is StreamLifecycleEvent {
  return (msg as { type?: string }).type === "stream-lifecycle";
}

export function isRuntimeStatus(msg: WorkspaceChatMessage): msg is RuntimeStatusEvent {
  return (msg as { type?: string }).type === "runtime-status";
}
