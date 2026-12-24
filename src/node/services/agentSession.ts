import { estimatePdfAttachmentTokens } from "@/node/utils/pdfTokenEstimate";
import { launchesTurnFields, launchesTurnOf, launchIdFields } from "@/common/utils/launchesTurn";
import type { CompactionHistoryDeletion } from "./compactionCancellation";
import type { BridgedCallsByBashCall, TurnBridgedCalls } from "@/common/utils/tools/bridgeCalls";
import { getSendProviderOptions } from "@/common/utils/ai/chatServiceTier";
import { resolvePlanFileLocation } from "@/node/utils/runtime/planLocation";
import type { ContinuousCompactionPublication } from "./continuousCompactionJournal";
import type { QueuedInputStopCause } from "@/common/types/streamStopCause";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { EventLoopYielder } from "@/node/utils/concurrency/eventLoopYielder";
import { computePriorHistoryFingerprintAsync } from "./priorHistoryFingerprintAsync";
import {
  STARTUP_RECOVERY_PROBE_TIMEOUT_MS,
  STARTUP_RECOVERY_READ_BASE_DELAY_MS,
  STARTUP_RECOVERY_READ_MAX_DELAY_MS,
} from "@/constants/startupRecovery";
import {
  ONCHAT_REPLAY_BATCH_MAX_ROWS,
  ONCHAT_REPLAY_BATCH_MAX_TEXT_BYTES,
  ONCHAT_REPLAY_BATCH_ROW_TEXT_LIMIT,
  ONCHAT_REPLAY_WINDOW_MAX_BYTES,
  ONCHAT_REPLAY_WINDOW_MAX_ROWS,
} from "@/constants/orpcSubscriptions";
import type { AIService } from "./aiService";
import { AsyncLocalStorage } from "node:async_hooks";
import type { GoalRecordV1 } from "@/common/types/goal";
import type { PreparedStreamMessage } from "./turnRequestBuilder";
import type { MessageSendOrigin, RequestAssemblySnapshot } from "./events/eventSpine";
import {
  lastAssistantText,
  type MessageSendHookInput,
  type MessageSendHookOutcome,
  type TurnStopHookInput,
  type TurnStopHookOutcome,
} from "./agentPlugins/promptHooks";
import { createContextBudgetRejectedMessage } from "@/common/utils/messages/contextBudgetRejection";
import {
  isProviderEligibleMessage,
  leavesCompactionFollowUpPending,
  sliceMessagesForProviderFromLatestContextBoundary,
} from "@/common/utils/messages/compactionBoundary";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import { isNonNegativeInteger } from "@/common/utils/numbers";
import { randomUUID } from "crypto";
import { discardDerivedContextState } from "./contextDiscard";
import {
  getValidAgentPeerTriggerMeta,
  type AgentMessageRelationship,
} from "@/common/utils/agentMessageEnvelope";
import { prepareFreshRequestTokenCount } from "@/common/utils/compaction/contextBudget";
import { getEffectiveContextLimit } from "@/common/utils/compaction/contextLimit";
import type { TurnStreamHandle } from "./streamManager";
import type { StreamManager } from "./streamManager";
import type { PreDispatchConsentGateContext } from "./streamManager";
import * as path from "path";
import assert from "@/common/utils/assert";
import { EventEmitter } from "events";
import { Effect, Fiber } from "effect";
import {
  StartupRecovery,
  retryStartupRead,
  type StartupRecoveryOutcome,
  type StartupRecoveryState,
} from "./startupRecovery";
import { hasErrorCode } from "./tools/skillFileUtils";
import type { Dirent } from "fs";
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import { PlatformPaths } from "@/common/utils/paths";
import { log } from "@/node/services/log";
import { lazyFileToolSandboxGate } from "@/node/services/agentSandbox/fileToolSandbox";
import { sandboxApprovalManager } from "@/node/services/agentSandbox/sandboxApprovalManager";
import { eventSpine } from "@/node/services/events/eventSpine";
import type { Config } from "@/node/config";
import {
  TurnCoordinator,
  type TurnPhase,
  type TurnId,
  type QueueDrainTrigger,
  type OperationId,
  type StreamErrorRecoveryOutcome,
} from "./turnCoordinator";
export type { StreamErrorRecoveryOutcome } from "./turnCoordinator";
import type { StreamMessageOptions, StreamTurnOrigin } from "@/node/services/turnRequestBuilder";
import { processWakeAnswer, streamContinuationMuxMetadata } from "@/node/config/delegatedWork";
import type { HistoryService } from "@/node/services/historyService";
import type {
  CliSendReceipt,
  QueueCutReceipt,
  TurnAcceptanceOrigin,
  TurnAdmissionToken,
} from "./taskWorkspaceSeam";
import {
  SEND_ADMISSION_STALE_MESSAGE,
  TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE,
  WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE,
} from "@/constants/agentMessaging";
import {
  CompactionCancellation,
  matchesCompactionCancellation,
  type CompactionCancellationReplacementWitness,
  type CompactionCancellationMutationOutcome,
  type CompactionCancellationSummary,
  type CompactionReplacementCapture,
} from "./compactionCancellation";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type { InitStateManager } from "@/node/services/initStateManager";
import { UnsanitizedTaskCheckoutError } from "@/node/services/unsanitizedTaskCheckout";
import type { MCPServerManager } from "@/node/services/mcpServerManager";

import type { FrontendWorkspaceMetadata, WorkspaceMetadata } from "@/common/types/workspace";
import type { RuntimeConfig } from "@/common/types/runtime";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { DEFAULT_MODEL } from "@/common/constants/knownModels";
import { createOnChatReplayTimer, logOnChatReplayTiming } from "@/node/services/onChatReplayTiming";
import type {
  ChatMuxMessage,
  HeldInput,
  WorkspaceChatMessage,
  OnChatEvent,
  SendMessageOptions,
  FilePart,
  OnChatMode,
  OnChatCursor,
  OnChatDowngradeReason,
  CaughtUpMessage,
  ProvidersConfigMap,
  StreamErrorMessage,
  AcpPromptCorrelation,
} from "@/common/orpc/types";
import { WORKSPACE_DEFAULTS } from "@/constants/workspaceDefaults";
import { COMPACTION_RETRY_INPUT_BUDGET_SCALE } from "@/constants/continuousCompaction";
import { coerceTodoItems, readTodosForSessionDir } from "@/node/services/todos/todoStorage";
import { readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";
import {
  mergeTurnStopContinuation,
  needsTodoTurnEndNudge,
  resumedStreamStartedByUserMessage,
  BASH_ONLY_TODO_TURN_END_NUDGE,
  TODO_TURN_END_NUDGE,
  streamStartedByUserMessage,
  type TurnStopContinuation,
} from "@/node/services/agentNotifications/todoTurnEndNudge";
import { resolveLegacyTodoNudgeToolPolicy, type ToolPolicy } from "@/common/utils/tools/toolPolicy";
import { hasNoInteractiveUser } from "@/node/services/toolMode";
import { readAssistedReviewForSessionDir } from "@/node/services/reviewPane/assistedReviewStorage";
import { PLAN_REVIEW_SNAPSHOT_CAPTURE_TIMEOUT_MS } from "@/constants/planReview";
import { MAX_PLUGIN_CONTINUATIONS_PER_USER_TURN } from "@/constants/pluginHooks";
import {
  GOAL_BUDGET_LIMIT_KIND,
  GOAL_CONTINUATION_KIND,
  coerceTaskTurnKind,
  type GoalSyntheticMessageKind,
  type TaskTurnKind,
} from "@/constants/goals";
import { synthesizeSilentContinuationSummary } from "@/constants/goalPrompts";
import { silentContinuationGoalAction } from "@/node/services/goalSilentContinuation";
import type { SendMessageAccepted, SendMessageError, StreamErrorType } from "@/common/types/errors";
import { ChatMuxMessageSchema, SendMessageOptionsSchema } from "@/common/orpc/schemas";
import { AutoModelRoutingRecordSchema } from "@/common/orpc/schemas/message";
import { readPersistedPluginHookContext } from "@/common/utils/messages/pluginHookContext";
import { ToolPolicySchema } from "@/common/orpc/schemas/stream";
import { isWorkspaceProjectTrusted } from "@/node/utils/projectTrust";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { roundToBase2 } from "@/common/telemetry/utils";
import {
  normalizePersistedAgentCandidate,
  resolvePersistedAgentIdCandidates,
} from "@/common/utils/agentIds";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import type { AutoModelRouter } from "@/node/services/autoModelRouter";
import {
  normalizeAutoModelRoutingConfig,
  type AutoModelRoutingDecision,
  type AutoModelRoutingDimensions,
  type AutoModelRoutingRecord,
  type AutoModelRoutingTier,
} from "@/common/types/autoModelRouting";
import {
  attachmentsCarryProjectSkillContent,
  excludeProjectSkillContentFromAttachments,
} from "@/node/services/postCompactionAttachmentProvenance";
import {
  buildStreamErrorEventData,
  createStreamErrorMessage,
  createUnknownSendMessageError,
  REJECTED_TURN_RECORD_UNRECORDED_MESSAGE,
  REJECTED_TURN_REPAIR_PENDING_MESSAGE,
  rejectedTurnRecordCorruptMessage,
  ROUTED_SKILL_TRUST_REVOKED_MESSAGE,
  type StreamErrorPayload,
} from "@/node/services/utils/sendMessageError";
import {
  createUserMessageId,
  createFileSnapshotMessageId,
  createAgentSkillSnapshotMessageId,
  createMcpPromptSnapshotMessageId,
} from "@/node/services/utils/messageIds";
import { fitCarriedSkillSnapshots } from "@/node/services/contextWindowRollover";
import {
  FileChangeTracker,
  createFileChangeNotificationMessage,
  type FileState,
} from "@/node/services/utils/fileChangeTracker";
import type { Result } from "@/common/types/result";
import { Ok, Err } from "@/common/types/result";
import { WorkspaceMutationInProgressError } from "@/node/services/sessionLocks/sessionLocks";
import type { WorkspaceUseLease } from "@/node/services/workspaceUseLeases";
import {
  coerceOpenAIReasoningMode,
  coerceThinkingLevel,
  type ThinkingLevel,
} from "@/common/types/thinking";
import {
  targetWorkspaceBucketToLayer,
  type AgentAiSettingsLayerValues,
} from "@/common/types/agentAiSettings";
import type { AgentAiDefaults } from "@/common/types/agentAiDefaults";
import { resolveAgentAiSettings } from "@/common/utils/ai/resolveAgentAiSettings";
import {
  enforceThinkingPolicy,
  lookupMinThinkingLevelOverride,
  resolveMinimumThinkingLevel,
  resolveThinkingInput,
} from "@/common/utils/thinking/policy";
import { ServiceTierSchema, type ServiceTier } from "@/common/config/schemas/providersConfig";
import type { ActiveTurnThinkingOverride } from "@/node/services/thinkingOverride";
import {
  collectRejectedTurnRowIds,
  filterPreStreamRejectedRows,
  isCommittedAssistantReply,
  createMuxMessage,
  STARTUP_RETRY_DURABLE_SEND_OPTION_KEYS,
  extractAgentSkillRefs,
  getCompactionFollowUpContent,
  dedupeMcpPromptRefs,
  filterOrphanedMcpPromptSnapshots,
  sanitizeMcpPromptRefs,
  isCompactionSummaryMetadata,
  parseWorkspaceTurnTaskCorrelation,
  pickStartupRetrySendOptions,
  prepareUserMessageForSend,
  isContextBudgetWarningMessage,
  isSyntheticSnapshotUserMessage,
  isTurnStartingUserRow,
  type CompactionFollowUpRequest,
  type MuxMessageMetadata,
  type MuxFilePart,
  type MuxMessage,
  type MuxMetadata,
  type PluginHookContextEntry,
  type StartupRetrySendOptions,
  type WorkspaceTurnTaskCorrelation,
} from "@/common/types/message";
import { toValidGoalId } from "@/common/types/goal";
import type { RuntimeFactory } from "@/node/services/runtimeFactory/runtimeFactoryService";
import {
  carriedPlanReviewFeedback,
  carriesPlanReviewMetadata,
  createPlanReviewFeedbackPrecondition,
  ensurePlanSnapshot,
} from "./planReviewService";
import { MessageQueue, cancelReasonBeforeAcceptance } from "./messageQueue";
import type { QueueCutCutter, QueuedInput, RefusedManualSend } from "./messageQueue";
import {
  ACP_DELEGATED_TOOLS_METADATA_KEY,
  ACP_PROMPT_ID_METADATA_KEY,
} from "@/constants/acpMetadata";
import { sendIdRefusalMessage, type SendIdDecision, type SendIdentity } from "./sendIds";

/** A held input (see AgentSession.heldInputs): the refused send and why it was refused. */
interface HeldInputEntry {
  id: string;
  send: RefusedManualSend;
  reason: HeldInput["reason"];
}
import {
  copyStreamLifecycleSnapshot,
  type BridgeCallEvent,
  type CompletedMessagePart,
  type ParallelSlotWaitEvent,
  type RuntimeStatusEvent,
  type StreamAbortReason,
  type StreamEndEvent,
  type StreamAbortEvent,
  type StreamStartEvent,
  type StreamLifecycleSnapshot,
} from "@/common/types/stream";
import type {
  GoalAdvancementFence,
  GoalStreamOriginKind,
  WorkspaceGoalService,
} from "./workspaceGoalService";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import { getTotalCost } from "@/common/utils/tokens/usageAggregator";
import type { CompactionCompletionMetadata } from "@/common/types/compaction";
import type { CompactionHandler } from "./compactionHandler";
import type { ContextManagementService } from "./contextManagement/contextManagementService";
import type { SessionContextController } from "./contextManagement/sessionContextController";
import type { SessionContextHost } from "./contextManagement/sessionContextHost";
import type { ContextDispatchRequest, CompactionContinuation } from "./contextManagement/types";
import {
  findLastRetryUserMessage,
  isSyntheticGoalPauseBoundaryMessage,
  retriedWorkspaceTurn,
  isVisibleCompletedSubagentReportMessage,
  shouldUseUserMessageForRetry,
} from "./retryUserMessage";
import {
  inheritOpenWorkspaceTurnMetadata,
  isCompactionRequestMetadata,
  type CompactionRequestMetadata,
} from "./contextManagement/compactionRequests";
import {
  RetryManager,
  type AutoRetryAbandonedEvent,
  type RetryFailureError,
  type RetryStatusEvent,
} from "./retryManager";
import type { EffectRunner } from "./di/effectRunner";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import type { Scope } from "effect";
import type { TelemetryService } from "./telemetryService";
import type { BackgroundProcessManager } from "./backgroundProcessManager";

import { AttachmentService } from "./attachmentService";
import { generateArtifactsIndexAttachment } from "./artifactPublishOperations";
import type {
  LoadedSkillSnapshot,
  PostCompactionAttachment,
  PostCompactionExclusions,
} from "@/common/types/attachment";
import { TURNS_BETWEEN_ATTACHMENTS } from "@/common/constants/attachments";

import {
  extractEditedFileDiffs,
  type FileEditDiff,
} from "@/common/utils/messages/extractEditedFiles";
import { buildCompactionMessageText } from "@/common/utils/compaction/compactionPrompt";
import type { AutoCompactionUsageState } from "@/common/utils/compaction/autoCompactionCheck";
import { MAX_AGENT_SKILL_SNAPSHOT_CHARS } from "@/common/constants/attachments";
import { MCP_PROMPT_MAX_TEXT_BYTES } from "@/common/constants/toolLimits";
import type { AgentSkillScope } from "@/common/types/agentSkill";
import { APPROX_CHARS_PER_TOKEN } from "@/constants/streaming";
import type { OpenAIWireFormat } from "@/common/types/providerOptions";
import { getModelCapabilitiesResolved } from "@/common/utils/ai/modelCapabilities";
import {
  getExplicitGatewayPrefix,
  modelSelectionEqualityKey,
  normalizeToCanonical,
  normalizeSelectedModel,
  isValidModelFormat,
  supports1MContext,
} from "@/common/utils/ai/models";
import {
  isAnthropic1MEffectivelyEnabled,
  withAnthropic1MContextIntent,
} from "@/common/utils/ai/providerOptions";
import {
  isNonRetryableSendError,
  isNonRetryableStreamError,
  isProviderConfigFixableError,
  isStartupAbandonReason,
} from "@/common/utils/messages/retryEligibility";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import {
  discoverAgentSkills,
  readAgentSkill,
  type ResolvedAgentSkill,
} from "@/node/services/agentSkills/agentSkillsService";
import {
  pluginSiblingNoteFor,
  prependPluginSiblingNote,
} from "@/node/services/agentSkills/pluginSiblingNote";
import { resolveSkillStorageContext } from "@/node/services/agentSkills/skillStorageContext";
import {
  describeSkillModelClassRoutingProblem,
  resolveSkillModelClassBinding,
} from "@/common/utils/ai/skillModelClasses";
import { isModelServableWithProvidersConfig } from "@/common/utils/ai/modelAvailability";
import {
  createLoadedSkillSnapshot,
  extractLoadedSkillSnapshotsFromMessages,
  mergeLoadedSkillSnapshots,
  messagesCarryProjectSkillContent,
  withholdProjectSkillContentFromRequest,
  stepMessagesCarryProjectSkillContent,
  stringifyAgentSkillFrontmatter,
} from "@/node/services/agentSkills/loadedSkillSnapshots";
import {
  createSkillArgumentSubstituter,
  substituteSkillArguments,
} from "@/node/services/agentSkills/skillArguments";
import {
  assertSkillDirectoryPlaceholdersResolved,
  prependSkillDirectoryNote,
  resolveSkillDirectory,
  skillDirectoryEnv,
  substituteSkillDirectoryPlaceholders,
} from "@/node/services/agentSkills/skillDirectory";
import {
  injectSkillDynamicContext,
  SKILL_DYNAMIC_COMMAND_TIMEOUT_MS,
  SKILL_DYNAMIC_OUTPUT_CAP_BYTES,
  skillDynamicDirectiveCommands,
  substituteSkillBodyForDirectives,
} from "@/node/services/agentSkills/skillDynamicContext";
import {
  EXPERIMENT_IDS,
  effectiveWindowExperiments,
  enabledExperimentSet,
  type ExperimentId,
} from "@/common/constants/experiments";
import { isRuntimeReadFailure, type Runtime } from "@/node/runtime/Runtime";
import type { XumToolScope } from "@/common/types/toolScope";
import { execBuffered } from "@/node/utils/runtime/helpers";
import { isErrnoWithCode } from "@/node/utils/fs";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { renderAgentSkillSnapshotText } from "@/common/utils/agentSkills/skillSnapshot";
import {
  listInvocableSkills,
  parseSkillLookupName,
} from "@/common/utils/agentSkills/skillLookupName";
import type { InvocableSkill } from "@/common/types/agentSkill";
import type { MemorySessionContext } from "@/node/services/memoryService";
import {
  type CachedMemoryContext,
  MemoryContextStore,
} from "@/node/services/memoryContextPersistence";
import { materializeFileAtMentions } from "@/node/services/fileAtMentions";
import { getErrorMessage } from "@/common/utils/errors";
import {
  AUTO_RETRY_PREFERENCE_FILE,
  parseStrictPendingRejectedTurnRepairKeys,
} from "@/node/services/rejectedTurnRepairRecord";
import { getEditTruncateTargetFromMessages } from "@/common/utils/history/editTruncation";
import { isHistoryEditPreconditionMismatch, isStreamFinalizedPartial } from "./historyService";

/** See AgentSession.createRoutedMemoryConsent. Mutable: the resolver records what it included. */
interface RoutedMemoryConsent {
  excludeProjectSkillContent: boolean;
  carriesProjectSkillContent: boolean;
}

/**
 * Result shape for turn-starting session methods. failureHandled marks errors
 * whose retry/abandon bookkeeping already ran inside streamWithHistory, so
 * callers must not re-handle them (would double-increment backoff attempts).
 */
type AgentSessionResult<T> =
  | { success: true; data: T }
  | { success: false; error: SendMessageError; failureHandled?: true };

// Durability failure must not hide a successful abort from the service's hard-stop cleanup.
type AgentSessionInterruptResult = Result<void> & { streamStopped?: true };

/**
 * Tracked file state for detecting external edits.
 * Uses timestamp-based polling and a content-free notice (see createFileChangeNotificationMessage).
 */
// Re-export types from FileChangeTracker for backward compatibility
export type { FileState } from "@/node/services/utils/fileChangeTracker";

type GoalInterventionPolicy = NonNullable<SendMessageOptions["goalInterventionPolicy"]>;

/** The skill-storage context a snapshot's readAgentSkill call used. */
interface SkillLookupContext {
  runtime: Runtime;
  workspacePath: string;
  options: Parameters<typeof readAgentSkill>[3];
}

/**
 * The plugin sibling note for skill snapshots. Discovery runs at most once per
 * materialization, with the first plugin skill's lookup context (the same
 * precedence its readAgentSkill call used), and never for non-plugin skills.
 */
function createPluginSiblingNoteResolver(
  workspaceId: string
): (resolved: ResolvedAgentSkill, context: SkillLookupContext) => Promise<string | null> {
  let invocableSkills: Promise<readonly InvocableSkill[]> | undefined;
  return async (resolved, context) => {
    if (resolved.pluginName == null) return null;
    invocableSkills ??= discoverAgentSkills(context.runtime, context.workspacePath, context.options)
      .then(listInvocableSkills)
      .catch((error: unknown) => {
        // The note is advisory: never fail the send because of it.
        log.warn("Failed to discover agent skills for the plugin sibling note", {
          workspaceId,
          error: getErrorMessage(error),
        });
        return [];
      });
    return pluginSiblingNoteFor(resolved, await invocableSkills);
  };
}

// Wake continuations must retain their delegated turn correlation through candidate preparation.
// An explicit correlation (a workspace-turn-task row, or a wake row that reactivated an inactive
// sub-agent under a fresh continuation) wins; a plain wake inherits the still-open turn from history.
function resolveStreamMuxMetadata(
  options: MuxMessageMetadata | undefined,
  retry: MuxMessageMetadata | undefined,
  messages: MuxMessage[]
): ReturnType<typeof inheritOpenWorkspaceTurnMetadata> {
  const explicit =
    parseWorkspaceTurnTaskCorrelation(options) ?? parseWorkspaceTurnTaskCorrelation(retry);
  if (explicit != null) {
    return { type: "workspace-turn-task", ...explicit };
  }
  return retry?.type === "bash-monitor-wake"
    ? inheritOpenWorkspaceTurnMetadata(messages)
    : undefined;
}

/**
 * StreamTurnOrigin of a stream: a process wake or a continuation of one (the send's own
 * metadata, or the user row it replays) with the answer it carries (processWakeAnswer), or the
 * user's own message, one that is neither synthetic nor agent-initiated. Any other send has none.
 */
function resolveTurnOrigin(
  options: MuxMessageMetadata | undefined,
  lastUserMessage: MuxMessage | undefined,
  agentInitiated: boolean | undefined
): StreamTurnOrigin | undefined {
  const wake = processWakeAnswer(options ?? lastUserMessage?.metadata?.muxMetadata);
  if (wake != null) return { kind: "process-wake", ...wake };
  return isUserOwnSend(lastUserMessage, agentInitiated) ? { kind: "user" } : undefined;
}

/** A send the user typed: neither synthetic (a row Xum wrote) nor agent-initiated. */
function isUserOwnSend(
  lastUserMessage: MuxMessage | undefined,
  agentInitiated: boolean | undefined
): boolean {
  return (
    agentInitiated !== true &&
    lastUserMessage != null &&
    lastUserMessage.metadata?.synthetic !== true
  );
}

function manualSendPreservesGoalActivation(
  goal: Pick<GoalRecordV1, "lastUserActivationAtMs"> | null,
  enqueuedAtMs?: number
): boolean {
  return (
    enqueuedAtMs != null &&
    goal?.lastUserActivationAtMs != null &&
    goal.lastUserActivationAtMs > enqueuedAtMs
  );
}

interface AutoRetryResumeRequest {
  // Same-session auto-retry must preserve the full normalized request because
  // ACP correlation/delegation lives in transient send options that are
  // intentionally omitted from durable startup-recovery snapshots.
  options: SendMessageOptions;
  requestAssemblySnapshot?: RequestAssemblySnapshot;
  /**
   * The request already is an admitted context reset, so a budget failure on retry must not
   * reset again.
   */
  contextBudgetRetried?: boolean;
  agentInitiated?: boolean;
  goalKind?: GoalSyntheticMessageKind;
  /** Goal identity matching goalKind; keeps retried streams goal-scoped. */
  goalId?: string;
  /** Routed project-skill turn: retries re-verify Project Trust (see resumeStream). */
  routedProjectConsent?: boolean;
  /**
   * Pre-skill-routing options for a routed turn (see
   * activeStreamContext.compactionBaseOptions). A same-session retry must keep
   * the routed compaction policy — without this, the retried stream would
   * force-compact at the workspace threshold against the routed window and
   * summarize on the wrong model.
   */
  compactionBaseOptions?: SendMessageOptions;
  /**
   * Retry-eligible row of the turn this request replays (the user row, or the
   * on-send compaction request that stands in for it). A consent refusal on
   * resume stamps THIS row and its snapshot prefix (rejectResumedRoutedTurn):
   * the resume path holds no other key to the rows it replays, and the
   * refusal must not depend on re-reading history to find one.
   */
  userMessageId?: string;
  /** Automatic sub-agent turn provenance; a retried task turn stays set_goal-gated. */
  taskTurnKind?: TaskTurnKind;
}

/**
 * Send options after auto-model-routing resolution. The record is session-internal
 * (never sourced from IPC) and rides to the request builder as stream provenance.
 */
/**
 * The ended turn's options for a goal advancement. A heartbeat turn's options are the
 * heartbeat's, not the goal's: drop them so the goal loop uses the goal's own options.
 */
function goalAdvancementSendOptions(
  options: SendMessageOptions | undefined
): SendMessageOptions | undefined {
  const metadata: unknown = options?.muxMetadata;
  const isHeartbeat =
    typeof metadata === "object" &&
    metadata != null &&
    "type" in metadata &&
    metadata.type === "heartbeat-request";
  return isHeartbeat ? undefined : options;
}

type ResolvedSendMessageOptions = SendMessageOptions & {
  autoModelRoutingRecord?: AutoModelRoutingRecord;
};

/** Auto-retry abandon reason when the retried turn's goal no longer runs. */
const GOAL_INACTIVE_RETRY_REASON = "goal_inactive";

/**
 * Whether a scheduled retry of a goal turn may still resend it: its goal is the current one and
 * is in the status that turn kind runs in (a continuation needs an active goal, a budget wrap-up
 * a budget-limited one). A retry without a goal id fails closed: it cannot prove which goal it
 * belongs to, so a replacement goal could run the old goal's prompt.
 */
function isRetriedGoalStillRunning(
  goal: Pick<GoalRecordV1, "goalId" | "status"> | null,
  goalKind: GoalSyntheticMessageKind,
  goalId: string | undefined
): boolean {
  if (goal == null || goalId == null || goal.goalId !== goalId) return false;
  return goal.status === (goalKind === GOAL_BUDGET_LIMIT_KIND ? "budget_limited" : "active");
}

/** The auto-retry failure for a terminal stream error. */
function streamErrorRetryFailure(failureType: string, data: StreamErrorPayload): RetryFailureError {
  return {
    type: failureType,
    message: data.error,
    // Only for the final rate_limit class: the rollover/budget rewrites in handleStreamError
    // spread `data` and can replace the error type while an older retryAfterMs survives.
    ...(failureType === "rate_limit" && data.retryAfterMs != null
      ? { retryAfterMs: data.retryAfterMs }
      : {}),
  };
}

/** A heartbeat's own row: its turn, or the compaction that a compact heartbeat runs first. */
function isHeartbeatTriggerMetadata(muxMetadata: MuxMessageMetadata | undefined): boolean {
  return (
    muxMetadata?.type === "heartbeat-request" ||
    getCompactionFollowUpContent(muxMetadata)?.muxMetadata?.type === "heartbeat-request"
  );
}

/**
 * A pending follow-up dispatch failed on a config or history read. The handoff stays on its
 * summary, and the session retries the dispatch (#5548).
 */
class FollowUpReadError extends Error {}

/**
 * A user row the chat model itself would replay. Context-budget-rejected prompts and model-hidden
 * records stay in history for the UI but never reach a provider, so routing (evaluator context,
 * attachment gating) must use the same hidden-record filter as the chat request.
 */
/**
 * The model a compaction request overflowed on: the one its failed stream ran on (a refusal
 * fallback after a swap), or the requested model when the error does not say (a pre-start
 * failure). The retry plan depends on the model whose window was too small.
 */
function overflowedModel(request: { modelString: string }, failedModel: string | undefined) {
  return failedModel ?? request.modelString;
}

/** Sequences an edit truncated, until the renderer is told to drop them (flushEditTailDelete). */
interface EditTailDelete {
  sequences: number[] | null;
}

/** The rows' persisted historySequence values, skipping malformed ones. */
function historySequencesOf(messages: readonly MuxMessage[]): number[] {
  return messages.flatMap((message) => {
    const sequence = message.metadata?.historySequence;
    return isNonNegativeInteger(sequence) ? [sequence] : [];
  });
}

function isProviderVisibleUserRow(message: MuxMessage): boolean {
  return (
    message.role === "user" && isProviderEligibleMessage(message) && !isModelHiddenMessage(message)
  );
}

function stripGoalInterventionPolicy(options: SendMessageOptions): SendMessageOptions {
  const streamOptions: SendMessageOptions = { ...options };
  delete streamOptions.goalInterventionPolicy;
  return streamOptions;
}

/**
 * retrySendOptions comes from unchecked chat.jsonl JSON: a malformed
 * compactionBaseOptions (boolean, string, partial object) must neither mark a
 * row as routed — which would flip child-workspace model precedence toward the
 * persisted outer model — nor be forwarded as a compaction base. A usable
 * durable context needs at least the model that owns the larger window; every
 * other field is re-coerced downstream like the outer persisted options. The
 * nested field is stripped to uphold pickStartupRetrySendOptions' one-level
 * invariant.
 */
function sanitizePersistedCompactionBaseOptions(
  value: unknown
): Omit<StartupRetrySendOptions, "compactionBaseOptions"> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.model !== "string" || record.model.trim().length === 0) {
    return undefined;
  }
  // Same bar as the startup model path (normalizeStartupModel): a durable
  // model must normalize to a valid provider:model id, or the row must not
  // count as routed at all.
  const normalizedModel = normalizeSelectedModel(record.model.trim());
  if (!isValidModelFormat(normalizedModel)) {
    return undefined;
  }
  // Whitelist-then-schema-parse the durable subset: these values are spread
  // into an internal send (buildAutoCompactionRequest), so a malformed
  // sibling (providerOptions: false) must not ride into provider request
  // construction, and a schema-VALID but non-durable field must not flip
  // behavioral switches there — a smuggled editMessageId would send the
  // restored compaction request down the edit/truncation path and delete
  // history. The whitelist is the same key set pickStartupRetrySendOptions
  // persists; retry-state extras (goalKind, agentInitiated) are dropped since
  // the base feeds a fresh internal send, and muxMetadata mirrors the durable
  // pick's narrowing (workspace-turn correlation only).
  const candidate: Record<string, unknown> = {};
  for (const key of STARTUP_RETRY_DURABLE_SEND_OPTION_KEYS) {
    if (key in record) {
      candidate[key] = record[key];
    }
  }
  const parsed = SendMessageOptionsSchema.safeParse(candidate);
  if (!parsed.success) {
    return undefined;
  }
  const typedMuxMetadata = parsed.data.muxMetadata as MuxMessageMetadata | undefined;
  const durable = {
    ...parsed.data,
    ...(typedMuxMetadata?.type === "workspace-turn-task"
      ? { muxMetadata: typedMuxMetadata }
      : { muxMetadata: undefined }),
    model: normalizedModel,
  };
  return durable as Omit<StartupRetrySendOptions, "compactionBaseOptions">;
}

/**
 * Origin a message.send prompt hook sees, derived from the send's own provenance (first match
 * wins):
 * - plan-review: plan-review feedback metadata.
 * - goal: goal-loop turns (goalKind / goalContinuation, sub-agent goal task turns).
 * - task: TaskService task turns (taskTurnKind), delegated workspace turns, and automatic
 *   agent-attributed rows that are not synthetic (sub-agent briefs).
 * - system: every other synthetic or automatic send (auto-resume, compaction follow-ups,
 *   bash-monitor wakes, workflow continuations, parent wakes with child reports, heartbeats).
 * - user: everything else (typed messages, edits, queued user messages).
 */
function resolveMessageSendOrigin(
  muxMetadata: unknown,
  internal: SendMessageInternalOptions | undefined,
  acceptanceOrigin: TurnAcceptanceOrigin
): MessageSendOrigin {
  if (carriesPlanReviewMetadata(muxMetadata)) return "plan-review";
  const taskTurnKind = internal?.taskTurnKind;
  if (
    internal?.goalKind != null ||
    internal?.goalContinuation === true ||
    taskTurnKind === "goal_continuation" ||
    taskTurnKind === "goal_budget_limit"
  )
    return "goal";
  const metadataType =
    typeof muxMetadata === "object" && muxMetadata !== null && "type" in muxMetadata
      ? muxMetadata.type
      : undefined;
  if (taskTurnKind != null || metadataType === "workspace-turn-task") return "task";
  if (
    acceptanceOrigin === "automatic" &&
    internal?.agentInitiated === true &&
    internal.synthetic !== true
  )
    return "task";
  if (internal?.synthetic === true || acceptanceOrigin === "automatic") return "system";
  return "user";
}

/** Raw JSON boundary for a persisted follow-up's hook context: malformed entries are dropped. */
function coercePluginHookContext(value: unknown): PluginHookContextEntry[] | undefined {
  // The same read as every persisted row: valid entries only, cut at the per-message cap
  // (Codex PRRT_kwDOPxxmWM6rPrJe).
  const entries = readPersistedPluginHookContext(value);
  return entries.length > 0 ? entries : undefined;
}

/** Key of a compaction request's follow-up: same precedence as getCompactionFollowUpContent. */
function compactionFollowUpKey(
  muxMetadata: CompactionRequestMetadata
): "followUpContent" | "continueMessage" {
  return muxMetadata.parsed.followUpContent != null ? "followUpContent" : "continueMessage";
}

/**
 * A compaction request's follow-up as the redispatch will send it (dispatchPendingFollowUpOnce):
 * review notes are formatted into the prompt, so a review-only follow-up is a real prompt and
 * the hooks see every review. Undefined when it is empty.
 */
function compactionFollowUpText(muxMetadata: CompactionRequestMetadata): string | undefined {
  const followUp = muxMetadata.parsed[compactionFollowUpKey(muxMetadata)];
  if (followUp == null) return undefined;
  const text: unknown = followUp.text;
  const hasText = typeof text === "string" && text.trim().length > 0;
  const hasReviews = (followUp.reviews?.length ?? 0) > 0;
  // Legacy continueMessage follow-ups carried attachments as imageParts.
  const files: unknown =
    "fileParts" in followUp
      ? followUp.fileParts
      : "imageParts" in followUp
        ? followUp.imageParts
        : undefined;
  const hasFiles = Array.isArray(files) && files.length > 0;
  // A follow-up with no text, reviews or files sends nothing the hooks could check. An
  // attachment-only one reaches them with empty text, like a direct attachment-only send.
  if (!hasText && !hasReviews && !hasFiles) return undefined;
  const prompt = prepareUserMessageForSend({
    text: typeof text === "string" ? text : "",
    reviews: followUp.reviews,
  }).finalText;
  return prompt.trim().length > 0 || hasFiles ? prompt : undefined;
}

/**
 * Mark a manual /compact follow-up that the message.send hooks already checked at admission: the
 * post-compaction redispatch reuses this outcome (pluginSendHooksApplied) instead of running the
 * hooks a second time as a system send, and its row gets the admission context. Built here from
 * the hook outcome, never from client input (stripClientPluginSendHookFields drops a client's).
 */
/**
 * A compaction request with its follow-up's launchesTurn set to `launches`, never taken from the
 * metadata it arrived with. Other metadata passes through.
 */
function withCompactionFollowUpLaunch<T extends MuxMessageMetadata | undefined>(
  metadata: T,
  launches: boolean
): T {
  if (metadata?.type !== "compaction-request") return metadata;
  const followUp = metadata.parsed.followUpContent;
  if (followUp == null || (followUp.launchesTurn === true) === launches) return metadata;
  const { launchesTurn: _dropped, ...rest } = followUp;
  return {
    ...metadata,
    parsed: { ...metadata.parsed, followUpContent: { ...rest, ...launchesTurnFields(launches) } },
  };
}

function withHookedCompactionFollowUp(
  muxMetadata: Extract<MuxMessageMetadata, { type: "compaction-request" }>,
  context: PluginHookContextEntry[] | undefined
): Extract<MuxMessageMetadata, { type: "compaction-request" }> {
  const parsed: CompactionRequestMetadata["parsed"] = muxMetadata.parsed;
  const key = compactionFollowUpKey({ type: "compaction-request", parsed });
  const followUp = parsed[key];
  assert(followUp != null, "a hooked compaction follow-up exists");
  return {
    ...muxMetadata,
    parsed: {
      ...muxMetadata.parsed,
      [key]: {
        ...followUp,
        pluginSendHooksApplied: true,
        ...(context != null && context.length > 0 ? { pluginHookContext: context } : {}),
      },
    },
  };
}

function getGoalStreamOriginKind(input: {
  isCompaction?: boolean;
  goalKind?: GoalSyntheticMessageKind;
  agentInitiated?: boolean;
}): GoalStreamOriginKind {
  if (input.isCompaction === true) return "other";
  if (input.goalKind === GOAL_CONTINUATION_KIND) return "goal_continuation";
  if (input.goalKind === GOAL_BUDGET_LIMIT_KIND) return "goal_budget_limit";
  if (input.agentInitiated === true) return "other";
  return "user";
}

function coerceGoalSyntheticMessageKind(value: unknown): GoalSyntheticMessageKind | undefined {
  if (value === GOAL_CONTINUATION_KIND || value === GOAL_BUDGET_LIMIT_KIND) {
    return value;
  }
  return undefined;
}

// Durable goal IDs are UUIDs — see toValidGoalId for the corruption contract
// (Codex P2 PRRT_kwDOPxxmWM6cRJEC extends it to every recovery-path reader).
function coerceGoalId(value: unknown): string | undefined {
  return toValidGoalId(value) ?? undefined;
}

const PDF_MEDIA_TYPE = "application/pdf";
const STOP_HOOK_CONTINUATION_DEDUPE_KEY = "stop-hook-continuation";

/** The ended stream's provenance that its turn.stop continuation keeps. */
interface StopContinuationProvenance {
  goalKind?: GoalSyntheticMessageKind;
  goalId?: string;
  agentInitiated?: boolean;
  /** The model the stream ran with (after any routing fallback). */
  streamModel?: string;
  /** The routing record the stream ran with. */
  autoModelRouting?: AutoModelRoutingRecord;
  /** The stream was a delegated workspace turn: WorkspaceTurnManager owns its end. */
  delegatedWorkspaceTurn: boolean;
  /** Who sent the stream's turn: a process wake's continuation runs as the wake did. */
  turnOrigin?: StreamTurnOrigin;
  /**
   * A client outside this session owns the turn's end: an ACP prompt (its `prompt()` resolves on
   * this stream-end) or a caller with `callerOwnsTurnEnd` (`xum run`, which stops waiting and can
   * exit). A continuation queued after stream-end would run after that owner saw the turn end.
   */
  externallyOwnedTurn: boolean;
  /** See activeStreamContext.admissionStopEpoch (the current epoch when it had no context). */
  admissionStopEpoch: number;
  /** A message the user sent started the turn (see AgentSession.turnStartedByUserMessage). */
  startedByUserMessage: boolean;
}

function normalizeMediaType(mediaType: string): string {
  return mediaType.toLowerCase().trim().split(";")[0];
}

/**
 * Character count of an attachment's content as the provider will see it: a
 * data URL's decoded payload (base64 inflates by 4/3), otherwise the URL text.
 */
function decodedAttachmentChars(url: string): number {
  return estimateBase64DataUrlBytes(url) ?? url.length;
}

function estimateBase64DataUrlBytes(dataUrl: string): number | null {
  if (!dataUrl.startsWith("data:")) return null;

  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) return null;

  const header = dataUrl.slice("data:".length, commaIndex);
  if (!header.includes(";base64")) return null;

  const base64 = dataUrl.slice(commaIndex + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function normalizeAcpPromptId(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") {
    return undefined;
  }

  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeDelegatedToolNames(candidate: unknown): string[] | undefined {
  if (!Array.isArray(candidate)) {
    return undefined;
  }

  const normalizedTools = candidate
    .filter((toolName): toolName is string => typeof toolName === "string")
    .map((toolName) => toolName.trim())
    .filter((toolName) => toolName.length > 0);

  if (normalizedTools.length === 0) {
    return undefined;
  }

  return [...new Set(normalizedTools)];
}

/** Completion/routing tools report `{ success: true }`; anything else is not a completed proposal. */
function isSuccessfulToolResult(result: unknown): boolean {
  return (
    typeof result === "object" && result !== null && "success" in result && result.success === true
  );
}

function extractAcpPromptId(muxMetadata: unknown): string | undefined {
  if (typeof muxMetadata !== "object" || muxMetadata == null || Array.isArray(muxMetadata)) {
    return undefined;
  }

  return normalizeAcpPromptId((muxMetadata as Record<string, unknown>)[ACP_PROMPT_ID_METADATA_KEY]);
}

function extractAcpDelegatedTools(muxMetadata: unknown): string[] | undefined {
  if (typeof muxMetadata !== "object" || muxMetadata == null || Array.isArray(muxMetadata)) {
    return undefined;
  }

  return normalizeDelegatedToolNames(
    (muxMetadata as Record<string, unknown>)[ACP_DELEGATED_TOOLS_METADATA_KEY]
  );
}
type WorkspaceTurnMuxMetadata = Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;

function getWorkspaceTurnMuxMetadata(muxMetadata: unknown): WorkspaceTurnMuxMetadata | undefined {
  const metadata = muxMetadata as MuxMessageMetadata | undefined;
  return metadata?.type === "workspace-turn-task" ? metadata : undefined;
}

function hasSameWorkspaceTurnCorrelation(
  first: WorkspaceTurnMuxMetadata | undefined,
  second: WorkspaceTurnMuxMetadata | undefined
): boolean {
  return (
    first != null &&
    second != null &&
    first.taskHandleId === second.taskHandleId &&
    first.ownerWorkspaceId === second.ownerWorkspaceId &&
    first.turnId === second.turnId
  );
}

/**
 * Find the still-open workspace-turn correlation for a bash-monitor-wake
 * continuation stream.
 *
 * A queued monitor wake dispatched at a tool boundary cuts the in-flight
 * stream (finishReason "tool-calls") and immediately continues the same
 * delegated work in a new stream. That continuation must inherit the cut
 * stream's workspace-turn metadata — otherwise the delegating parent sees the
 * cut as a premature turn failure ("Workspace turn ended before completion")
 * and the turn's real outcome can never settle the task handle (see
 * TaskService.finalizeWorkspaceTurnFromStreamEnd).
 *
 * Scans newest→oldest: interleaved monitor wakes keep the chain open; any
 * other user input (manual prompt, new workspace-turn prompt) supersedes the
 * turn, and only a correlated assistant message that ended with "tool-calls"
 * (a queue-dispatch cut) leaves the turn open. The inherited metadata is
 * persisted on each continuation's assistant message, so chains survive
 * restarts.
 */
export { inheritOpenWorkspaceTurnMetadata } from "./contextManagement/compactionRequests";

/**
 * Replace the auto-retry preference file atomically (temp file + rename): a
 * crash mid-write must not leave a torn document, which reads as an UNKNOWN
 * rejected-turn quarantine and refuses sends until removed by hand. Built on
 * the session files' primitives (not write-file-atomic) so the temp write stays
 * orderable and failable through the same seams as the plain write it replaces.
 */
async function replacePreferenceFile(
  files: SessionFiles,
  preferencePath: string,
  payload: string
): Promise<void> {
  const tempPath = `${preferencePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await files.promises.writeFile(tempPath, payload, "utf-8");
    await files.promises.rename(tempPath, preferencePath);
  } catch (error) {
    await files.promises.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Per-file serialization of auto-retry preference updates within this
 * process. A live session's persistAutoRetryState and the closed-workspace
 * marker sweep (clearProviderConfigFixableAbandonMarkers) target the same
 * file when a workspace opens after the sweep began; each update's read,
 * decision and write run as one unit, in order, so a sweep that scanned a
 * stale marker cannot erase the repair key or rejection marker the session
 * persisted meanwhile.
 */
const preferenceFileUpdates = new Map<string, Promise<void>>();
/**
 * Cross-process guard for the same read-decide-write cycles: two backends
 * over one sessions directory (a closed-workspace sweep in one, a live
 * session's persist in the other) must not interleave either. Lockfiles live
 * in a sibling directory of the session directories, keyed by workspace: not
 * under the preference path (its write seams stay distinguishable) and not
 * inside the session directory (taking the lock must never recreate a removed
 * workspace's directory).
 */
const AUTO_RETRY_PREFERENCE_LOCK_TIMEOUT_MS = 5_000;
const AUTO_RETRY_PREFERENCE_LOCK_DIR = ".auto-retry-preference-locks";
function preferenceFileLockPath(preferencePath: string): string {
  const sessionDir = path.dirname(preferencePath);
  return path.join(
    path.dirname(sessionDir),
    AUTO_RETRY_PREFERENCE_LOCK_DIR,
    `${path.basename(sessionDir)}.lock`
  );
}
async function serializePreferenceFileUpdate<T>(
  locks: Pick<SessionLocks, "acquireProcessFileLock">,
  preferencePath: string,
  update: () => Promise<T>
): Promise<T> {
  const locked = async (): Promise<T> => {
    await using _lock = await locks.acquireProcessFileLock({
      lockPath: preferenceFileLockPath(preferencePath),
      timeoutMs: AUTO_RETRY_PREFERENCE_LOCK_TIMEOUT_MS,
      label: "auto-retry preference lock",
    });
    // Awaited INSIDE the held lock: a bare `return update()` would release the
    // lock before the update settles and detach its failure from the caller.
    return await update();
  };
  const previous = preferenceFileUpdates.get(preferencePath) ?? Promise.resolve();
  const run = previous.then(locked, locked);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  preferenceFileUpdates.set(preferencePath, settled);
  try {
    return await run;
  } finally {
    if (preferenceFileUpdates.get(preferencePath) === settled) {
      preferenceFileUpdates.delete(preferencePath);
    }
  }
}

/**
 * Clear provider-config-fixable startup abandon markers persisted by workspaces
 * WITHOUT a live AgentSession (closed chats). Live sessions clear their own
 * marker via handleProviderConfigChanged(); this sweep covers the rest so that
 * reopening a chat after a credential fix does not resurrect the stale
 * "auto-retry stopped" state. Like the live path, it only unlocks retry and
 * never schedules or resumes a stream (PR #2317 was rejected).
 */
export async function clearProviderConfigFixableAbandonMarkers(
  sessionsDir: string,
  skipWorkspaceIds: ReadonlySet<string>,
  // The session dirs' files. The default is the host, for the caller outside the loop
  // (WorkspaceService). Tests pass the memory layer.
  files: SessionFiles = nodeSessionFiles,
  // The cross-process lock the live sessions take for the same files (historyService.locks).
  locks: Pick<SessionLocks, "acquireProcessFileLock"> = nodeSessionLocks
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await files.promises.readdir(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }

  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory() || skipWorkspaceIds.has(entry.name)) {
        return;
      }

      const preferencePath = path.join(sessionsDir, entry.name, AUTO_RETRY_PREFERENCE_FILE);
      // Read, decide and write as ONE serialized unit: the workspace may have
      // opened since this sweep began (the skip set is a snapshot), and its
      // session's writes queue behind — or ahead of — this one, never
      // interleave with it. A marker the session already replaced (a
      // rejection marker with its repair key) is therefore seen, not erased.
      await serializePreferenceFileUpdate(locks, preferencePath, async () => {
        let parsed: {
          enabled?: unknown;
          startupAutoRetryAbandon?: unknown;
          pendingRejectedTurnRepair?: unknown;
        };
        try {
          parsed = JSON.parse(
            await files.promises.readFile(preferencePath, "utf-8")
          ) as typeof parsed;
        } catch {
          // Missing file is the default; a malformed file is the session's
          // unknown-quarantine state (readAutoRetryState) and not this sweep's
          // to touch.
          return;
        }

        const abandon = parsed.startupAutoRetryAbandon;
        const reason =
          typeof abandon === "object" && abandon !== null && "reason" in abandon
            ? (abandon as { reason?: unknown }).reason
            : undefined;
        if (typeof reason !== "string" || !isProviderConfigFixableError(reason)) {
          return;
        }

        // Mirror persistAutoRetryState(): the file carries an opt-out, an abandon
        // marker or the rejected-turn repair record, so dropping the last field
        // deletes it. This sweep retires only the marker; the record (keys of
        // refused turns whose stamp is outstanding) is carried over verbatim.
        const repairRecord = parsed.pendingRejectedTurnRepair;
        if (parsed.enabled === false || repairRecord != null) {
          await replacePreferenceFile(
            files,
            preferencePath,
            JSON.stringify({
              ...(parsed.enabled === false ? { enabled: false } : {}),
              ...(repairRecord != null ? { pendingRejectedTurnRepair: repairRecord } : {}),
            }) + "\n"
          );
        } else {
          await files.promises.unlink(preferencePath);
        }
      });
    })
  );
}

/**
 * Rejection surfaced to sends refused because a context-discarding history
 * mutation (reset, full clear, destructive replace) is in flight (r40).
 * Shared with WorkspaceService's entry-point rejection so the user sees one
 * message regardless of where the send was refused.
 */
export const CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE =
  "Workspace history is being cleared or reset. Please wait and try again.";
const SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE = "Xum is shutting down; the message was not sent.";
/** Refusal for a direct edit of authentic plan-review feedback (see isPlanReviewFeedbackEditTarget). */
export const PLAN_REVIEW_FEEDBACK_EDIT_BLOCKED_MESSAGE =
  "Plan-review feedback cannot be edited as a message. Send new review comments instead.";
/** Refusal when plan-review feedback's snapshot or threads left history before its append. */
export const PLAN_REVIEW_FEEDBACK_STALE_MESSAGE =
  "Plan review feedback was not sent: the plan snapshot or review threads it refers to were removed from the conversation. Review the current plan and send again.";
/** Refusal when a compaction follow-up's handoff was consumed before its row could land. */
const COMPACTION_FOLLOW_UP_CONSUMED_MESSAGE =
  "Compaction follow-up was not sent: its handoff was already consumed.";
/** Refusal when the follow-up's summary identity (id and sequence) appears more than once. */
const COMPACTION_FOLLOW_UP_DUPLICATE_SUMMARY_MESSAGE =
  "Compaction follow-up was not sent: its compaction summary appears more than once in history.";
const EMPTY_RESUME_HISTORY_ERROR =
  "Cannot resume stream: workspace history is empty. Send a new message instead.";

/**
 * Accepted-send payload for a turn whose rows are durable but that never
 * reached a provider (a late consent refusal, a canceled startup): the visible
 * stream error is the record, and the renderer must not attribute send
 * telemetry to it — no request occurred.
 */
const ACCEPTED_WITHOUT_STREAM: SendMessageAccepted = { acceptedWithoutStream: true };

/**
 * Late consent gate of a routed project-skill turn. `requestCarriesProjectContent`
 * is set by the provider-boundary caller when the assembled request carries
 * project-scope content from EARLIER turns; `midStream` marks a per-step
 * (prepareStep) invocation, whose refusal surfaces through the stream's own
 * error path — the gate then leaves the visible error emission to it.
 */
export type RoutedConsentRejection = (
  requestCarriesProjectContent?: boolean,
  midStream?: boolean
) => Promise<SendMessageError | null>;

/** Result of a rejected-turn repair pass (see repairUnstampedRejectedTurn). */
interface RejectedTurnRepairOutcome {
  /** Every key verified stamped and no surviving partial: the record is retired. */
  durable: boolean;
  /**
   * The rejected turn's surviving in-flight assistant is gone (or there was
   * none) and history could be read to vouch for it. False means a
   * commitPartial would promote that output into an unmarked history row.
   */
  partialSecured: boolean;
}

// ROUTED_SKILL_TRUST_REVOKED_MESSAGE moved to utils/sendMessageError.ts so
// StreamManager's per-step consent gate can share it without an import cycle.

/**
 * Project skill content a per-step consent gate context carries BEYOND the
 * assembly-time request scan: tool results appended by earlier steps of the
 * same stream, and a continuous-compaction prefix swapped in under trust —
 * its rows are ModelMessages by then, so the step scan cannot classify them
 * and the swap carries its own verdict — and project-scope skill descriptors
 * advertised in the request's tool descriptions (repository-controlled text
 * no row carries), and the stream's live tool provenance, which also covers a
 * skill that bash-only mode read through `xum tool`.
 */
function gateContextCarriesProjectSkillContent(
  context: PreDispatchConsentGateContext | undefined
): boolean {
  if (context == null) return false;
  return (
    (context.stepMessages != null && stepMessagesCarryProjectSkillContent(context.stepMessages)) ||
    context.swappedPrefixCarriesProjectSkillContent === true ||
    context.toolDescriptionsCarryProjectSkillContent === true ||
    context.toolOutputsCarryProjectSkillContent === true
  );
}

/**
 * Client-stamped skill scopes replaced by the AUTHORITATIVE scopes of the
 * packages the backend resolved (slash invocation and inline refs alike).
 * rowInvokesProjectSkill reads these durably for request withholding, so a
 * stale or forged non-project scope on a project skill must not survive
 * persistence. Returns the input when nothing changes.
 */
function withAuthoritativeSkillScopes(
  muxMetadata: MuxMessageMetadata | undefined,
  scopes: ReadonlyMap<string, AgentSkillScope>
): MuxMessageMetadata | undefined {
  if (muxMetadata == null || scopes.size === 0) return muxMetadata;
  let next = muxMetadata;
  if (next.type === "agent-skill") {
    const scope = scopes.get(next.skillName);
    if (scope != null && scope !== next.scope) next = { ...next, scope };
  }
  const refs = next.agentSkillRefs;
  if (Array.isArray(refs)) {
    let changed = false;
    const rewritten = refs.map((ref) => {
      const scope = scopes.get(ref.skillName);
      if (scope == null || scope === ref.scope) return ref;
      changed = true;
      return { ...ref, scope };
    });
    if (changed) next = { ...next, agentSkillRefs: rewritten };
  }
  return next;
}

/**
 * Summed text length of a replay row that may join an onChat replay batch (#4868): every part is
 * text or reasoning with string text, within the per-row limit. Undefined for any other row, which
 * is sent alone.
 */
function getBatchableRowTextLength(row: ChatMuxMessage): number | undefined {
  let textLength = 0;
  for (const part of row.parts) {
    if (part.type !== "text" && part.type !== "reasoning") return undefined;
    if (typeof part.text !== "string") return undefined;
    textLength += part.text.length;
    if (textLength > ONCHAT_REPLAY_BATCH_ROW_TEXT_LIMIT) return undefined;
  }
  return textLength;
}

export interface AgentSessionChatEvent {
  workspaceId: string;
  message: WorkspaceChatMessage;
  /**
   * Set only by history replay for rows that passed the wire-schema self-healing check: the
   * schema's parse output for `message`, which onChat sends as-is instead of validating the row a
   * second time (#4868). `message` stays the persisted row for every other listener.
   *
   * With replayHistory's `batchReplay`, consecutive rows may instead arrive as one
   * `message-batch` event; batch mode is only requested by the self-validating onChat path, so
   * there `message` and `wireMessage` are both parse output.
   */
  wireMessage?: WorkspaceChatMessage;
}

/**
 * A replay event for onChat's batch-capable path (#5102): `message` and `wireMessage` may be a
 * `message-batch`. Only replayHistory with `batchReplay: true` emits one; every other chat-event
 * listener gets AgentSessionChatEvent.
 */
export type AgentSessionReplayEvent = Omit<AgentSessionChatEvent, "message" | "wireMessage"> & {
  message: OnChatEvent;
  wireMessage?: OnChatEvent;
};

export interface AgentSessionMetadataEvent {
  workspaceId: string;
  metadata: FrontendWorkspaceMetadata | null;
}

interface AgentSessionActiveStreamInfo {
  messageId: string;
  startTime?: number;
  parts: Array<
    MuxMessage["parts"][number] & { timestamp?: number; workflowRun?: { timestamp?: number } }
  >;
  stepStartIndices?: readonly number[];
  currentStepStartIndex?: number;
  initialMetadata?: Pick<
    MuxMetadata,
    "systemMessageTokens" | "anthropicThinkingReplay" | "anthropicThinkingReplayFromStep"
  >;
  toolCompletionTimestamps: Map<string, number>;
}

export interface AgentSessionStreamManager {
  setPrefixSwap?: StreamManager["setPrefixSwap"];
  clearPrefixSwap?: StreamManager["clearPrefixSwap"];
  getPrefixSwapState?: StreamManager["getPrefixSwapState"];
  getPrefixSwapPreparation?: StreamManager["getPrefixSwapPreparation"];
  stopStream(
    workspaceId: string,
    options?: {
      soft?: boolean;
      abandonPartial?: boolean;
      abortReason?: StreamAbortReason;
      emitIfMissing?: boolean;
    }
  ): Promise<Result<void>>;
  isStreaming(workspaceId: string): boolean;
  getStreamInfo(
    workspaceId: string,
    includeFinalizing?: boolean
  ): AgentSessionActiveStreamInfo | undefined;
  replayStream(workspaceId: string, options?: { afterTimestamp?: number }): Promise<void>;
  /**
   * The runner the stream manager's clock-driven fibers use; the session's
   * `RetryManager` schedules its backoff on the same clock.
   */
  readonly effectRunner: EffectRunner;
  /** The stream's HostClock (StreamManager.hostClock). */
  readonly hostClock: HostClock;
}

/** Keeps AgentSession coupled only to the AI operations and events it consumes. */
export interface AgentSessionAIService {
  getWorkspaceMetadata: AIService["getWorkspaceMetadata"];
  sendResolutionConfig: AIService["sendResolutionConfig"];
  recordSendLaunch: AIService["recordSendLaunch"];
  /** Builds the session's runtimes. Test doubles of AIService pass one too (nodeRuntimeFactory). */
  readonly runtimeFactory: RuntimeFactory;
  createModelWithPinnedOptions: AIService["createModelWithPinnedOptions"];
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  streamMessage(options: StreamMessageOptions): Promise<Result<TurnStreamHandle, SendMessageError>>;
  prepareStreamMessage?(
    options: StreamMessageOptions
  ): Promise<Result<PreparedStreamMessage, SendMessageError>>;
  getProvidersConfig(): ProvidersConfigMap | null;
  /** AIService.getWorkspaceSandboxEnv. */
  getWorkspaceSandboxEnv(metadata: WorkspaceMetadata): Promise<Record<string, string>>;
  isExperimentEnabled(experimentId: ExperimentId): boolean;
  buildMemorySessionContext?(
    workspaceId: string,
    modelString: string,
    options?: { excludeProjectSkillContent?: boolean }
  ): Promise<MemorySessionContext | null>;
  captureRequestAssemblySnapshot?(
    workspaceId: string
  ): Promise<Result<RequestAssemblySnapshot, SendMessageError>>;
  /**
   * Load the workspace's lazy hooks and report whether a message.send hook applies to it (lets a
   * send skip work done only for hooks).
   */
  prepareMessageSendHooks?(workspaceId: string): Promise<boolean>;
  /** The message.send prompt-hook chain (see agentPlugins/promptHooks.ts). Absent: no hooks. */
  runMessageSendHooks?(
    workspaceId: string,
    input: MessageSendHookInput,
    cancelSignal?: AbortSignal,
    /** prepareMessageSendHooks already loaded the lazy hooks for this send: skip the reload. */
    hooksLoaded?: boolean
  ): Promise<MessageSendHookOutcome>;
  /** The turn.stop prompt-hook chain (see agentPlugins/promptHooks.ts). Absent: no hooks. */
  runTurnStopHooks?(workspaceId: string, input: TurnStopHookInput): Promise<TurnStopHookOutcome>;
  /** The Agent interface view's status page nudge the turn earns, or null. Absent: never. */
  statusPageTurnEndNudge?(
    workspaceId: string,
    input: {
      messageId: string;
      parts: readonly CompletedMessagePart[];
      /** The turn ran bash-only: the nudge names `xum tool` commands. */
      bashOnly?: boolean;
      /** A bash-only turn's: its `xum tool status_update` call has no part. */
      bridgedCalls?: TurnBridgedCalls;
    }
  ): Promise<string | null>;
  /** The layout nudge for HTML artifacts that are due for an audit, or null. Absent: never. */
  layoutTurnEndNudge?(
    workspaceId: string,
    input: {
      /** The ended turn's assistant message: a turn that cannot publish gets no nudge. */
      messageId: string;
      /** A user Stop (or a shutdown) ends the audit: no nudge is returned. */
      abortSignal: AbortSignal;
      /** The turn ran bash-only: the nudge names `xum tool` commands. */
      bashOnly?: boolean;
    }
  ): Promise<string | null>;
  resolveXumToolScopeForWorkspace?(
    metadata: WorkspaceMetadata,
    runtime: Runtime,
    workspacePath: string
  ): XumToolScope;
}

interface AgentSessionOptions {
  contextManagement: ContextManagementService;
  effectRunner?: EffectRunner;
  /** WorkspaceService passes the HostClock service. Default: the stream manager's clock. */
  hostClock?: HostClock;
  appFiberScope?: Scope.Scope;
  workspaceId: string;
  config: Config;
  historyService: HistoryService;
  aiService: AgentSessionAIService;
  streamManager: AgentSessionStreamManager;
  mcpServerManager?: MCPServerManager;
  initStateManager: InitStateManager;
  telemetryService?: TelemetryService;
  backgroundProcessManager: BackgroundProcessManager;
  workspaceGoalService?: WorkspaceGoalService;
  /** Cost telemetry sink for headless side-channel calls (branch summaries). */
  sessionUsageService?: Pick<SessionUsageService, "recordHeadlessUsage">;
  /** Difficulty classifier for composer Auto sends; absent means Auto falls back to the composer model. */
  autoModelRouter?: Pick<AutoModelRouter, "classify">;
  /** When true, skip terminating background processes on dispose/compaction (for bench/CI) */
  keepBackgroundProcesses?: boolean;
  /**
   * Registration-time Agent Plugin override sanitization for workspaces this
   * session registers itself (ensureMetadata: CLI `xum run`/`xum workflow` in
   * a directory with no existing metadata). Wired to
   * WorkspaceService.sanitizeCliRegisteredWorkspace, which rolls the config
   * write back on failure; ensureMetadata must then abort without announcing
   * the workspace. Returns an error string or undefined on success.
   */
  sanitizeCliWorkspaceRegistration?: (args: {
    workspaceId: string;
    workspacePath: string;
    runtimeConfig: RuntimeConfig | undefined;
  }) => Promise<string | undefined>;
  /** Called when compaction completes (e.g., to clear idle compaction pending state) */
  onCompactionComplete?: (metadata: CompactionCompletionMetadata) => void;
  /** Called with the terminal outcome of an idle compaction (persisted success / post-stream failure) */
  onIdleCompactionOutcome?: (success: boolean) => void;
  /** Called when post-compaction context state may have changed (plan/file edits) */
  onPostCompactionStateChange?: () => void;
  /**
   * Called when a send whose delivery was deferred (an on-send compaction
   * answered `{ queued: true }`) actually streams, with the delivered text.
   * The service defers the fork auto-title to this moment: the deferred text
   * may still be refused by the follow-up's consent gate, and it must not
   * reach the title model before the primary request was allowed to leave.
   */
  onDeferredSendDelivered?: (text: string) => void;
  /**
   * Codex P1 (PRRT_kwDOPxxmWM6cRJD-): true while a service-level send is in
   * its preflight (counted in SendPreflight.sends but not
   * yet queued or holding the turn phase). Session queue/phase state cannot
   * see that window, so redispatched idle-rule follow-ups consult this probe
   * to yield to a manual send that is still awaiting pricing/settings.
   */
  hasExternalSendPreflight?: () => boolean;
  /** A user send in WorkspaceService preflight, not yet visible to the session (auto-retry defers). */
  hasExternalManualSendPreflight?: () => boolean;
  onContextWindowRollover?: () => void;
  /** Await durable response bookkeeping before compaction, queued input, or idle. */
  onBeforeTurnCompletion?: () => Promise<void>;
  /**
   * Queues input that waits for a settled step of the streaming turn (WorkspaceService: an owed
   * bash-monitor wake), so the queued-input stop continues the turn with it.
   */
  onSettledStep?: () => Promise<void>;
  /**
   * Stop-cascade admission barrier and generation for this workspace (TaskService via
   * WorkspaceService). Consulted at every turn admission and by the provider-start fence; an
   * accepted turn captures the epoch at admission and must not start once it moved.
   */
  isStopInProgress?: () => boolean;
  getStopEpoch?: () => number;
  /**
   * Whether an explicit Stop ended the workspace turn that a history row correlates to: its
   * handle is `interrupted` on disk (WorkspaceTurnManager.isWorkspaceTurnStopped).
   */
  isWorkspaceTurnStopped?: (correlation: WorkspaceTurnTaskCorrelation) => Promise<boolean>;
  /** Authoritative turn settlement for stop cascades: the admitted generation ended for good. */
  onTurnSettled?: (turnGeneration: symbol) => void;
  /**
   * The coordinator replaced a live generation with a successor without the predecessor going
   * idle (queued dispatch at a step boundary, retry/rollover handoff); the predecessor never
   * settles on its own, so waits bound to it move to the successor.
   */
  onTurnSuperseded?: (previous: symbol, next: symbol) => void;
  /** Test seam for PLAN_REVIEW_SNAPSHOT_CAPTURE_TIMEOUT_MS (see completion policy). */
  planSnapshotCaptureTimeoutMs?: number;
  /**
   * The caller waits for each stream-end and treats it as the end of the turn (`xum run`). The
   * turn.stop hooks still run for its turns, but cannot continue them: a continuation queued
   * after stream-end would run after the caller stopped waiting.
   */
  callerOwnsTurnEnd?: boolean;
}

/**
 * Identity of a context window for the saved memory context: its first history row. Every
 * window boundary (compaction, reset, rollover, history clear) starts a window with a new row.
 */
function contextWindowKey(rows: readonly MuxMessage[]): string | undefined {
  return rows[0]?.id;
}

/** A Memory gate change must not reuse a context built under the old gate. */
function canReuseMemoryContext(
  cached: CachedMemoryContext | undefined,
  wanted: { memoryEnabled: boolean; excludeProjectSkillContent: boolean }
): cached is CachedMemoryContext {
  return (
    cached?.memoryEnabled === wanted.memoryEnabled &&
    // A context built with project skill provenance withheld must not serve a
    // trusted turn, nor the other way round.
    (cached.excludesProjectSkillContent === true) === wanted.excludeProjectSkillContent
  );
}

interface SendMessageInternalOptions {
  cliReceipt?: CliSendReceipt;
  /**
   * Idempotent sends: the ids this send carries (WorkspaceService assigns one per manual send at
   * entry; a queued batch or a held Retry carries every add's; an automatic send carries only
   * ids its caller supplies, e.g. a task launch's brief). The trigger publication stamps them on
   * its row; a manual-origin row is never rolled back, and an automatic row's rollback deletes
   * its ids with it.
   */
  sendIdentities?: SendIdentity[];
  readCompactionAdmission?: () => Promise<Result<CompactionReplacementCapture>>;
  /** Recovery retains its original durable Stop frontier through final trigger publication. */
  recoveryReplacement?: CompactionReplacementCapture;
  acceptanceOrigin?: TurnAcceptanceOrigin;
  preparation?: PreparationAttempt;
  /**
   * Queue-dispatched entry (see the seam's SendMessageInternalOptions.dequeued):
   * pre-stream gate rejections preserve the user row only then. sendQueuedMessages
   * marks its dispatches through the preparation attempt; this flag lets other
   * callers (and tests) assert the same provenance.
   */
  dequeued?: boolean;
  /**
   * Preserve a pre-stream gate rejection as a durable, visible user row the way
   * a queue-dispatched manual send does, and report it: a redispatched
   * user-authored follow-up (dispatchPendingFollowUp) has no composer draft to
   * restore and the summary's marker is its prompt's only other copy. Refusals
   * outside the gates (a Stop that landed during publication, a publication
   * failure) preserve nothing, so the marker stays for a later attempt.
   */
  preserveGateRejections?: { onPreserved: () => void };
  /** A dequeued send keeps its admission owner through acceptance and startup failure. */
  turnReservation?: TurnId;
  synthetic?: boolean;
  agentInitiated?: boolean;
  goalContinuation?: boolean;
  goalKind?: GoalSyntheticMessageKind;
  /** Goal identity persisted alongside goalKind so chat-tail reconciliation can scope the row. */
  goalId?: string;
  /** Automatic sub-agent turn provenance persisted on the user row (see TaskTurnKind). */
  taskTurnKind?: TaskTurnKind;
  /**
   * This send launches its turn (a user's send, a task's start or a delegated turn's start): its
   * user row carries `launchesTurn`, so its agent's tools become the workspace's launch tool
   * policy (launchToolPolicy.ts). Unset on every other send, which runs within that policy.
   */
  launchesTurn?: boolean;
  startStreamInBackground?: boolean;
  onAccepted?: () => Promise<void> | void;
  onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
  onCanceled?: (reason: string) => Promise<void> | void;
  cancelState?: { canceledBeforeAcceptance: boolean };
  cancelSignal?: AbortSignal;
  /**
   * Withdraw the send when `cancelSignal` aborts after its rows are durable but before PREPARING:
   * resolve Ok without a stream and record the startup abandon marker for the row. By default a
   * late abort cannot revoke an accepted send (r54). Bash-monitor wakes set this so a Stop that
   * lands during acceptance or goal sync is not followed by the wake's stream.
   */
  withdrawAcceptedOnCancel?: boolean;
  /**
   * For queue-dispatched sends: when the user last added to the queued
   * entry. Goal safety compares it against the goal's explicit
   * user-activation consent stamp — a message the user visibly left
   * pending while activating the goal must not auto-pause it (Codex
   * security P2 PRRT_kwDOPxxmWM6cSGrq: creation time alone is not
   * consent).
   */
  enqueuedAtMs?: number;
  /**
   * Codex P2 (PRRT_kwDOPxxmWM6cSRkH): fired synchronously the moment this
   * turn claims PREPARING (isBusy() becomes true). WorkspaceService keeps
   * its session-invisible preflight reservation armed until this fires so
   * follow-up recovery cannot observe the idle gap between the service
   * handoff and the busy claim (cancelBeforeAcceptance and the other
   * admission awaits yield) and admit a synthetic turn ahead of the
   * accepted manual send. Refusal paths never fire it — the service's
   * scoped disposal releases the reservation when the call returns.
   */
  onTurnAdmissionCommitted?: () => void;
  /**
   * Consent gate of the routed stream this send replaces (mid-stream
   * compaction, see interruptForCompaction). The replacement reads that
   * stream's project snapshot — possibly on the class model — so it must
   * keep verifying Project Trust at startup, at dispatch and per step,
   * and its retries must inherit the obligation.
   */
  inheritedConsentRejection?: RoutedConsentRejection;
  /**
   * Synthetic assistant rows persisted immediately before this turn's user
   * row (agent message payloads). Persisting them inside turn admission —
   * instead of a direct history append from the sender — keeps them out of
   * another turn's PREPARING window, where they could land between that
   * turn's user row and its assistant response (consecutive assistant
   * messages a tool-using response makes unmergeable) or silently enter an
   * in-flight request without their trigger (r30).
   */
  preTurnMessages?: MuxMessage[];
  /**
   * Stamp the turn's user row as carrying project skill content: a child
   * task's opening prompt from a parent whose context carried it (see
   * TaskCreateArgs.carriesProjectSkillContent).
   */
  userRowCarriesProjectSkillContent?: boolean;
  /**
   * r41: staleness probe for this send's admission epoch, captured
   * synchronously with WorkspaceService's entry checks. Returns true when
   * a context-discarding mutation COMPLETED after the send entered — the
   * level-triggered admission block check cannot catch a mutation
   * that started and finished while the send sat in pre-admission
   * awaits. Not threaded through queued entries: those dispatch into the
   * post-mutation context by design.
   */
  admissionEpochStale?: () => boolean;
  /** Advance other sends' epochs while keeping this rollover send admitted. */
  onContextWindowRollover?: () => void;
  /**
   * Caller-supplied staleness probe that, unlike the epoch probe above, IS threaded
   * through queued entries (MessageQueue stores it per entry and re-emits it at
   * dispatch). Peer agent sends use it so a Stop/task_stop landing after dequeue —
   * where queue clearing can no longer see the entry — still refuses the turn at
   * these admission gates instead of starting a privileged turn on a stopped target.
   */
  admissionStale?: () => boolean;
  /**
   * Skip on-send compaction for this send (#4721). A durable compaction follow-up keeps only
   * text + send options, so a synthetic wake's caller restrictions and in-memory guards would be
   * replayed after the compaction turn even if manual input tightened the policy meanwhile. Such
   * wakes run as their own turn instead; mid-stream forcing still protects the context limit.
   */
  skipOnSendCompaction?: boolean;
  /**
   * Skip the message.send prompt hooks (Codex UserPromptSubmit). Set only for a turn.stop
   * continuation: Codex records a Stop continuation directly as a conversation item and runs
   * UserPromptSubmit only for submitted user input (codex-rs session/turn.rs and
   * hook_runtime.rs inspect_pending_input), so a continuation never reaches those hooks.
   */
  skipPromptHooks?: boolean;
  /**
   * Task-attempt obligation for this send (see TurnAdmissionToken): notified of the coordinator's
   * admission inside the synchronous prepare callback. Its staleness is already composed into
   * `admissionStale` by WorkspaceService.
   */
  turnAdmission?: TurnAdmissionToken;
  /**
   * The compaction summary whose pendingFollowUp this send dispatches. Its handoff is re-checked
   * under the history write lock at the trigger append (see checkCompactionFollowUpStillPending).
   */
  compactionFollowUpSummary?: MuxMessage;
  /**
   * This send's text already went through the message.send prompt hooks (an on-send compaction
   * follow-up re-sending the diverted message): the hooks run once per message, so the session
   * skips them and keeps the context they added.
   */
  pluginSendHooksApplied?: { context?: PluginHookContextEntry[] };
}

/**
 * Re-verifies a follow-up's handoff on full history under the write lock, right before its row
 * lands: the same summary (id and sequence) must still carry pendingFollowUp and be followed only
 * by rows that leave it pending. dispatchPendingFollowUp reads the handoff without the lock, so a
 * sibling backend's dispatch (or any other row) can consume it in between; appending anyway would
 * run the follow-up twice.
 */
function checkCompactionFollowUpStillPending(
  summary: MuxMessage,
  history: readonly MuxMessage[]
): "pending" | "consumed" | "duplicate-summary" {
  const sequence = summary.metadata?.historySequence;
  const matches = history.flatMap((message, index) =>
    message.id === summary.id && message.metadata?.historySequence === sequence ? [index] : []
  );
  // Duplicate identities cannot prove which row owns the handoff. Reported apart from
  // "consumed" so logs tell corrupted history from a sibling's dispatch (#5333).
  if (matches.length > 1) return "duplicate-summary";
  if (matches.length === 0) return "consumed";
  const index = matches[0];
  return pendingCompactionSummary(history[index]) !== undefined &&
    history.slice(index + 1).every(leavesCompactionFollowUpPending)
    ? "pending"
    : "consumed";
}

/** Messages the startup recovery probe reads from the end of history. */
const STARTUP_TAIL_MESSAGE_COUNT = 20;

/**
 * Whether the startup follow-up dispatch (dispatchPendingFollowUpOnce without a targeted summary)
 * can still act on this history tail. Conservative: it answers true whenever the tail cannot
 * decide (only hidden rows, or a preserved tail copy whose epoch boundary may be further back).
 */
function mayEndInPendingCompactionFollowUp(tail: readonly MuxMessage[]): boolean {
  const last = tail.findLast((message) => !isModelHiddenMessage(message));
  if (last === undefined) return tail.length >= STARTUP_TAIL_MESSAGE_COUNT;
  if (last.metadata?.rlmPreservedTailCopy === true) return true;
  const metadata = last.metadata?.muxMetadata;
  return isCompactionSummaryMetadata(metadata) && metadata.pendingFollowUp != null;
}

function pendingCompactionSummary(message: MuxMessage): CompactionCancellationSummary | undefined {
  const metadata = message.metadata?.muxMetadata;
  return message.role === "assistant" &&
    isCompactionSummaryMetadata(metadata) &&
    metadata.pendingFollowUp
    ? {
        id: message.id,
        sequence: message.metadata?.historySequence,
        pendingFollowUp: { ...metadata.pendingFollowUp },
      }
    : undefined;
}

export interface CompactionStopAdmission {
  isStale: () => boolean;
  readCapture: () => CompactionReplacementCapture | undefined;
}

// Enqueueing creates no preparation attempt. Once dispatched, Promise success alone cannot
// distinguish cancellation, a background transfer, and delivery to terminal policy.
interface PreparationAttempt {
  cliReceipt?: CliSendReceipt;
  intent: "send" | "resume";
  acceptanceOrigin: TurnAcceptanceOrigin;
  compactionAdmissionStale: () => boolean;
  admissionCapture?: CompactionReplacementCapture;
  resumeReplacement?: CompactionReplacementCapture;
  queuedStopAdmission?: CompactionStopAdmission;
  preparedRequest?: PreparedStreamMessage;
  owner?: TurnId;
  expectedTurn: TurnId;
  /** Ends this user send's automatic-admission fence once it claims PREPARING (sendMessage). */
  releaseManualPreflight?: () => void;
  editReservation?: ReturnType<TurnCoordinator["reserve"]>;
  outcome: "preparing" | "background" | "delivered" | "canceled";
  durability: "rollback-eligible" | "durable" | "accepted";
  /** HistoryService copies the assigned sequence here at visible publication, before durability. */
  inputPublication?: MuxMessage;
  queued: boolean;
  failureNotified: boolean;
  failureAttempts?: number;
  failure?: SendMessageError;
  onFailure?: (error: SendMessageError) => Promise<void> | void;
  /** Queue entry this attempt dispatched when a cut receipt names it (see QueueCutReceipt). */
  queueCutEntryId?: string;
  /**
   * Workspace stop epoch captured when the coordinator admitted this turn. The provider-start
   * fence refuses to start once a stop bumped it (a stop's single stopStream cannot capture a
   * turn that had no registered start yet); prepared candidates never refresh it at startup.
   */
  admissionStopEpoch?: number;
  /** Evaluator spend this turn owes its goal (deferEvaluatorGoalCharge); settled if it never streams. */
  evaluatorGoalCostUsd?: number;
  /** The send ids this attempt carries: pending (getPendingSendIds) until the attempt settles. */
  sendIdentities?: readonly SendIdentity[];
}

/**
 * The user row a send wrote, which its agent switch note goes right before (decision F5). A resume
 * or retry wrote none, and the row its request ends with already went out without the note.
 */
function sendUserRowOptions(
  preparation: PreparationAttempt | undefined
): Pick<StreamMessageOptions, "turnUserRowId" | "sentRowAtMs"> {
  const row = preparation?.intent === "send" ? preparation.inputPublication : undefined;
  return { turnUserRowId: row?.id, sentRowAtMs: rowTimestampMs(row) };
}

function rowTimestampMs(row: MuxMessage | undefined): number | undefined {
  return row?.metadata?.timestamp;
}

/**
 * StreamMessageOptions.resumesTurn: only a send's own preparation starts a new message. A resume,
 * and each retry of a request (they pass no preparation), sends rows that already went out.
 */
function resumesTurn(preparation: PreparationAttempt | undefined): boolean {
  return preparation?.intent !== "send";
}

/**
 * The model the Stop hooks see, in the form tool events use: the raw provider-qualified string
 * the turn streamed with (gateway prefixes kept), so one guard matches both events. After a
 * refusal fallback only the stream-end payload names the model that answered (Codex
 * PRRT_kwDOPxxmWM6sbewj); it carries the metadata identity, which drops a non-Coder gateway
 * prefix. Direct and Coder models read the same in both forms.
 */
function stopHookModel(
  payload: StreamEndEvent,
  provenance: StopContinuationProvenance
): string | undefined {
  return payload.metadata.modelFallback == null
    ? (provenance.streamModel ?? payload.metadata.model)
    : payload.metadata.model;
}

/** The newest historySequence among `rows`, or -1 when none has one. */
/**
 * The retried row's tool policy. Only that row and older tail rows can prove that Xum added a
 * legacy TODO-nudge rule (see resolveLegacyTodoNudgeToolPolicy).
 */
function resolveStartupRetryToolPolicy(
  retryRow: MuxMessage | undefined,
  historyTail: readonly MuxMessage[],
  retrySnapshotPolicy: ToolPolicy | undefined
): ToolPolicy | undefined {
  const policy = retryRow?.metadata?.toolPolicy ?? retrySnapshotPolicy;
  const retryRowIndex = retryRow != null ? historyTail.indexOf(retryRow) : -1;
  return resolveLegacyTodoNudgeToolPolicy(
    policy,
    historyTail.slice(0, retryRowIndex + 1).reverse()
  );
}

function newestHistorySequence(rows: readonly MuxMessage[]): number {
  return rows.reduce((newest, row) => Math.max(newest, row.metadata?.historySequence ?? -1), -1);
}

interface CliWorkspaceIdentity {
  projectPath: string;
  workspaceName: string;
}

/**
 * The project path and workspace name a directly registered (CLI) workspace is keyed by: the
 * runtime's own identity when a runtime created it, a worktree under srcBaseDir
 * (srcBaseDir/project/branch), or else the workspace directory itself as both (in place, e.g.
 * benchmarks).
 */
function cliWorkspaceIdentity(
  workspacePath: string,
  srcBaseDir: string,
  runtimeIdentity: CliWorkspaceIdentity | null | undefined
): CliWorkspaceIdentity {
  if (runtimeIdentity) {
    return {
      projectPath: runtimeIdentity.projectPath,
      workspaceName: runtimeIdentity.workspaceName,
    };
  }
  if (workspacePath.startsWith(path.resolve(srcBaseDir) + path.sep)) {
    return {
      projectPath: path.dirname(workspacePath),
      workspaceName: PlatformPaths.basename(workspacePath),
    };
  }
  return { projectPath: workspacePath, workspaceName: workspacePath };
}

/**
 * Senders in the recipient's own task tree (its creator, a sub-agent of it, a sibling): their
 * messages need no user consent, so a startup retry may replay one.
 */
const SAME_TREE_RELATIONSHIPS: ReadonlySet<AgentMessageRelationship> = new Set([
  "sibling",
  "descendant",
  "ancestor",
]);

export class AgentSession {
  private readonly replayPublication = new AsyncLocalStorage<{
    listener: (event: AgentSessionReplayEvent) => void;
    emittedStreamEvents: boolean;
  }>();
  private readonly workspaceId: string;
  private readonly config: Config;
  private readonly historyService: HistoryService;
  private readonly aiService: AgentSessionAIService;
  private readonly streamManager: AgentSessionStreamManager;
  /** Record timestamps and deadlines; the same clock as the runner's sleeps. */
  private readonly hostClock: HostClock;
  private readonly mcpServerManager?: MCPServerManager;
  private readonly initStateManager: InitStateManager;
  private readonly backgroundProcessManager: BackgroundProcessManager;
  private readonly workspaceGoalService?: WorkspaceGoalService;
  private readonly sessionUsageService?: Pick<SessionUsageService, "recordHeadlessUsage">;
  private readonly autoModelRouter?: Pick<AutoModelRouter, "classify">;
  private readonly keepBackgroundProcesses: boolean;
  private readonly sanitizeCliWorkspaceRegistration?: AgentSessionOptions["sanitizeCliWorkspaceRegistration"];
  private readonly callerOwnsTurnEnd: boolean;
  private readonly onPostCompactionStateChange?: () => void;
  private readonly onDeferredSendDelivered?: (text: string) => void;
  private readonly hasExternalSendPreflight?: () => boolean;
  private readonly hasExternalManualSendPreflight?: () => boolean;
  private readonly isStopInProgress: () => boolean;
  private readonly isWorkspaceTurnStopped?: (
    correlation: WorkspaceTurnTaskCorrelation
  ) => Promise<boolean>;
  private readonly getStopEpoch: () => number;
  private readonly onTurnSettled?: (turnGeneration: symbol) => void;
  /**
   * Cross-process evidence that this session's turn uses the workspace (#4476): another backend
   * on the same Xum root must not rename or remove the checkout meanwhile. Held from the start of
   * a preparation until the turn is idle with no preparation running, so it spans streaming,
   * handoff retries and background attempts; released on idle (phaseChanged), after a
   * preparation that never left idle, and by dispose.
   */
  private turnUseLease: Promise<WorkspaceUseLease | Error> | undefined;
  /** In-flight releases, awaited by dispose (a Set, so settled ones are not retained). */
  private readonly turnUseLeaseReleases = new Set<Promise<void>>();
  private activePreparations = 0;
  /**
   * User sends between sendMessage entry and their own PREPARING claim (or exit). The turn
   * coordinator stays idle through that preflight, so isBusy() cannot see these sends; an
   * auto-retry admitted then would move the turn and the send would be refused as a context
   * mutation. Automatic resumes defer while this is set.
   */
  private manualSendsInPreflight = 0;
  private readonly onTurnSuperseded?: (previous: symbol, next: symbol) => void;
  /** Last generation observed by phaseChanged and whether it was seen settling to idle. */
  private observedTurn: { id: symbol; idle: boolean } | undefined;
  private readonly planSnapshotCaptureTimeoutMs: number;
  private readonly onBeforeTurnCompletion?: AgentSessionOptions["onBeforeTurnCompletion"];
  private readonly onSettledStep?: AgentSessionOptions["onSettledStep"];
  // No listener cap: chat-event gets one listener from WorkspaceService, one per open onChat
  // subscription (each client showing this workspace) and one per waitForIdleAndNoQueuedMessages
  // caller (each sub-agent report deferred while this owner has queued or retrying work). Their
  // number is not bounded by a constant, so Node's default cap of 10 gives a false
  // MaxListenersExceededWarning. agentSession.chatListeners.test.ts checks that each subscriber
  // releases its listener instead.
  private readonly emitter = (() => {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    return emitter;
  })();
  private readonly aiListeners: Array<{ event: string; handler: (...args: unknown[]) => void }> =
    [];
  private readonly initListeners: Array<{ event: string; handler: (...args: unknown[]) => void }> =
    [];
  /** Unsubscribes the plugin-hook notice relay (see the constructor). */
  private readonly unsubscribePluginHookNotices: () => void;
  private readonly stopEmptyErroredReplyDeletes: () => void;
  private readonly coordinator = new TurnCoordinator({
    streamStarted: (payload) => {
      // The admitted successor now owns completion through its own stream end.
      this.settleAdmittedQueueCutReceipts(this.coordinator.turnId, "streaming");
      this.dispatchingQueuedEntry = false;
      this.dispatchingQueuedEntryMuxMetadata = undefined;
      this.preparingWorkspaceTurnMetadata = undefined;
      this.activeStreamStartedAtMs = payload.startTime;
      // Codex P1 (PRRT_kwDOPxxmWM6cClKS): a new live stream makes mid-stream
      // setGoal deferral meaningful again — clear the goal service's settled
      // fast-path synchronously so a model set_goal in THIS stream queues
      // for its stream-end drain instead of writing goal.json mid-stream.
      this.workspaceGoalService?.recordStreamStarted(this.workspaceId);
      // A started stream owns goal advancement through its own end or error.
      this.pendingGoalAdvancement = null;
      this.queuedProviderToolEndAbortInFlight = false;
      this.activeToolCallIds.clear();
    },
    phaseChanged: (phase, isCurrent) => {
      // First, before any listener below can throw: the coordinator has already committed idle.
      if (phase === "idle") this.releaseTurnUseLeaseIfIdle();
      // Lifecycle listeners can synchronously admit or settle a successor. Capture this transition
      // and publish its ownership first, so nested callbacks cannot overwrite or settle that turn.
      const turnId = this.coordinator.turnId;
      const previous = this.observedTurn;
      this.observedTurn = { id: turnId, idle: phase === "idle" };
      // A fresh admission while a generation is still live (queue dispatch at a step boundary,
      // handoff) replaces the id without an idle transition: report the supersession so waits
      // bound to the predecessor are not stranded (it will never settle on its own).
      if (previous != null && previous.id !== turnId && !previous.idle) {
        this.onTurnSuperseded?.(previous.id, turnId);
      }
      if (this.coordinator.turnId === turnId && this.coordinator.phase === phase) {
        this.publishTurnPhase(phase, isCurrent);
      }
      // The coordinator transitions a generation to idle only from its owner's completion paths
      // (finished turn, failed/withdrawn preparation, preemption), so this is that turn's
      // settlement — a stop cascade waiting on the captured generation may release its latch.
      if (phase === "idle") this.onTurnSettled?.(turnId);
      if (phase === "idle") this.reevaluateGoalAdvancement();
    },
    drainQueue: () => {
      if (!this.messageQueue.isEmpty()) this.sendQueuedMessages("idle");
    },
    policy: async (operation, messageId, outcome, started, notifyStartup) => {
      // A completed stream's receipt settles only at handleTurnSuccess's explicit settlement
      // (after goal accounting and the pending-mutation drain). Any other exit from its handling
      // (a throw, a superseded operation) leaves the goal state unaccounted, so the receipt is
      // released as such and TaskService takes no goal turn from that stale state.
      const settledByTurnSuccess = outcome.status === "completed";
      try {
        if (!this.coordinator.isCurrentOperation(operation)) return;
        // Native plan review: a propose_plan snapshot capture started by this turn's tool-call-end
        // listener runs detached from the engine. A completed turn settles it before completion
        // policy so the turn cannot go idle (and a queued/next turn cannot revise the mutable plan
        // file) while the snapshot keyed to this proposal is still being read — but only within a
        // deadline, and never for a stopped/failed turn: a stalled remote plan read must not hold
        // the workspace busy. Abandoned captures are refused at append admission (ensurePlanSnapshot).
        await this.settlePendingPlanSnapshots(outcome.status === "completed");
        switch (outcome.status) {
          case "completed":
            await this.handleTurnSuccess({ ...outcome.streamEnd, messageId }, operation);
            break;
          case "failed":
            await this.handleStreamError({ ...outcome.streamError, messageId }, operation);
            break;
          case "aborted":
            if (outcome.streamAbort) {
              const payload = {
                ...outcome.streamAbort,
                messageId,
                abortReason: outcome.abortReason,
              };
              if (started)
                await this.handleTurnAbort(payload, outcome.systemMessageTokens, operation);
              else if (notifyStartup) await this.handleStartupAbort(payload, operation);
            }
            break;
        }
      } finally {
        // The stream's accounting receipt (see beginStreamAccountingReceipt) closes on every exit.
        if (settledByTurnSuccess) {
          this.workspaceGoalService?.releaseUnaccountedStreamAccountingReceipt(
            this.workspaceId,
            messageId
          );
        } else {
          this.workspaceGoalService?.settleStreamAccountingReceipt(this.workspaceId, messageId);
        }
      }
    },
    policyError: (error) =>
      log.error("Failed to consume turn completion", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      }),
  });
  // Provider-executed tools (for example native web_search/web_fetch) complete inside one
  // provider response, so the SDK's between-step stopWhen hook cannot preempt after them.
  // Track known siblings and reserve soft interruption for that native-only boundary.
  private queuedProviderToolEndAbortInFlight = false;
  private readonly activeToolCallIds = new Set<string>();
  /** Task calls that wait for a parallel slot, by toolCallId: the latest place each was told. */
  private readonly parallelSlotWaits = new Map<string, ParallelSlotWaitEvent>();
  /**
   * Plan bytes each successful propose_plan read and validated, by tool call (see
   * ToolConfiguration.recordProposedPlan); consumed by that proposal's snapshot capture.
   */
  private readonly proposedPlanContents = new Map<string, string>();
  private readonly recordProposedPlan = (toolCallId: string, content: string): void => {
    this.proposedPlanContents.set(toolCallId, content);
  };
  /** In-flight propose_plan snapshot captures; completion policy settles them (see policy). */
  private readonly pendingPlanSnapshots = new Set<{
    promise: Promise<void>;
    controller: AbortController;
  }>();

  private readonly messageQueue = new MessageQueue();
  /**
   * Receipts for queue entries this session selected to cut a live turn (queued-input stop or
   * context-budget hand-over), keyed by entry id. See QueueCutReceipt for the lifecycle; only
   * cuts register, so entries that never cut a turn retain nothing here.
   */
  private readonly queueCutReceipts = new Map<string, QueueCutReceipt>();
  private readonly contextController: SessionContextController;
  private readonly compactionCancellation: CompactionCancellation;
  private compactionStopGeneration = 0;
  /**
   * Stops that ended this session's retry loop through abandonAutoRetry (a task Stop, a
   * workspace-turn interrupt, a hard timeout). Unlike the workspace stop epoch, an interrupt of a
   * queued workspace turn leaves it alone, so the turn that keeps running still retries.
   */
  private autoRetryStops = 0;
  /**
   * turn.stop continuations queued since the last manual send or the last turn Stop did not
   * continue: the hooks see `stopHookActive`, and the ceiling ends the loop.
   */
  private stopHookContinuations = 0;
  /** The same continuations per hook (runTurnStopHooks' hookKeys), for each hook's own limit. */
  private readonly stopHookCountsByKey = new Map<string, number>();
  /** The running turn.stop chain's abort: a hard interruptStream (a user Stop) kills its hooks. */
  private turnStopHooksAbort?: AbortController;
  private pendingResumeIntent?: AbortController;

  private readonly retryManager: RetryManager;
  private lastAutoRetryResumeRequest?: AutoRetryResumeRequest;
  /** The latest follow-up dispatch that failed on a read, and its retry loop (#5548). */
  private followUpRetryAttempt?: () => Promise<boolean>;
  private followUpRetryLoop?: Promise<void>;
  private readonly startupRecovery = new StartupRecovery({
    signal: this.coordinator.closingSignal,
    // Persisted compaction follow-ups precede goal continuation recovery. Each successful
    // step is checkpointed, so retrying a later read cannot replay an earlier side effect.
    steps: [
      () => this.runStartupRecoveryStep(() => this.settleFinishedStartupPartial()),
      () =>
        this.runStartupRecoveryStep(() => this.requireGoalAcknowledgmentForCrashRecoveredPartial()),
      () =>
        this.runStartupRecoveryStep(async () => {
          await this.adoptSavedExperiments();
          return await this.contextController.recover();
        }),
      () => this.runStartupRecoveryStep(() => this.dispatchPendingFollowUp()),
      () =>
        this.runStartupRecoveryStep(() =>
          this.workspaceGoalService?.recoverPendingDispatchAfterRestart(this.workspaceId)
        ),
    ],
    check: () => this.scheduleStartupAutoRetryIfNeeded(),
    wait: (delayMs) => this.waitForStartupAutoRetryRerunWindow(delayMs),
    report: (error) =>
      log.warn("Failed to run startup recovery", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      }),
  });
  private autoRetryEnabledPreference: boolean | null = null;
  private legacyAutoRetryEnabledHint: boolean | null = null;
  private startupAutoRetryAbandon: { reason: string; userMessageId?: string } | null = null;
  // The live abandoned event is one-shot; replay keeps the stop reason for later subscribers.
  private autoRetryAbandonedStatus: AutoRetryAbandonedEvent | null = null;
  // The preference file may not reflect memory after a failed write (see persistAutoRetryState).
  private autoRetryStateUnrecorded = false;
  /**
   * The one goal advancement this session still owes, whatever its origin:
   * - `abandoned`: a turn left the goal continuation to queued automatic work
   *   (oweGoalAdvancementToQueuedWork), which may never stream.
   * - `stream_error`: a terminal stream error that RetryManager does not retry
   *   (recordGoalAdvancementAfterStreamError). The goal service applies the error rules at
   *   hand-over (auto-retry opt-out, backoff, attempt bound); an abandoned advancement neither
   *   inherits nor bypasses them.
   * Tied to its originating turn: any stream start clears it (that turn owns its own end). Tied to
   * the goal by its fence: a user Stop, pause, completion, limit or replacement since it was
   * recorded (and, for an error, an auto-retry opt-out) makes the hand-over arm nothing.
   * reevaluateGoalAdvancement hands it over once nothing blocks it.
   */
  private pendingGoalAdvancement: {
    origin: "stream_error" | "abandoned";
    fence: GoalAdvancementFence;
    sendOptions: SendMessageOptions | undefined;
  } | null = null;
  /** setAutoRetryEnabled(false) calls still applying; a goal resume after an error waits them out. */
  private autoRetryOptOutsInFlight = 0;
  /**
   * Bumped by each terminal-error record that gets past its early returns
   * (recordGoalAdvancementAfterStreamError). A record that a later such record overtook during its
   * preference read is dropped, so one failure hands over one
   * resume and the predecessor's send options cannot replace the successor's (#5546).
   */
  private goalAdvancementRecordGeneration = 0;
  private autoRetryStateVersion = 0;
  private autoRetryStateLoad: Promise<void> | null = null;
  private readonly telemetryService?: TelemetryService;
  /**
   * Rows whose durable preStreamRejected stamp FAILED (transient history
   * rewrite error): request assembly filters these for the rest of the
   * session so the rejected turn cannot reach a provider unstamped. Startup
   * recovery re-attempts the durable stamp via the abandon marker.
   */
  private readonly unstampedRejectedRowIds = new Set<string>();
  /**
   * Durable keys of rejected turns whose provider-ineligibility stamp is still
   * outstanding (the stamp and/or the turn's partial delete failed, so the
   * rows are only quarantined in memory). Kept apart from the abandon marker —
   * which every accepted send and stream-end legitimately clears — so a crash
   * between the failure and the next successful repair still leaves startup
   * recovery keys to restamp with. A set, not a slot: a second refusal before
   * the first repair completes must not evict the older key, and each key
   * retires only once ITS rows verified.
   */
  private pendingRejectedTurnRepair: { userMessageIds: string[] } | null = null;

  /** Latest context-usage snapshot used for on-send compaction checks. */
  private lastUsageState?: AutoCompactionUsageState;
  private readonly onContextWindowRollover?: () => void;
  private lastSystemMessageTokens?: number;

  /** Prevent duplicate mid-stream compaction interrupts while we are already transitioning. */
  private get midStreamCompactionPending(): boolean {
    return this.coordinator.midStreamCompactionPending;
  }

  /** Tracks file state for detecting external edits. */
  private readonly fileChangeTracker = new FileChangeTracker();
  private acceptedFileSnapshotBaseline?: {
    messageId: string;
    tracking: ReturnType<FileChangeTracker["captureSnapshotBaseline"]>;
  };

  /**
   * Track turns since last post-compaction attachment injection.
   * Start at max to trigger immediate injection on first turn after compaction.
   */
  private turnsSinceLastAttachment = TURNS_BETWEEN_ATTACHMENTS;

  /**
   * Flag indicating compaction has occurred in this session.
   * Used to enable the cooldown-based attachment injection.
   */
  private compactionOccurred = false;

  /**
   * Retain the exact injected snapshot so a late completion cannot consume a replacement.
   *
   * This is intentionally delayed until stream-end so a crash mid-stream doesn't lose the diffs.
   */
  private pendingPostCompactionStateToAcknowledge: Awaited<
    ReturnType<CompactionHandler["peekPendingState"]>
  > = null;

  /**
   * Cached memory session context (memory experiment): index snapshot for
   * the memory tool description, keyed by model.
   *
   * Frozen per context window (#5248, user-requested prompt-cache stability):
   * only a new window (compaction, rollover, reset) clears it. Memory writes do
   * not, neither this session's nor other sessions' or Dream's. Rebuilding
   * after every write rewrote the memory tool description and system prompt,
   * so the next turn missed the provider cache for the whole transcript; 37%
   * of measured turns carry a write. Freshness trade-off: the agent sees its
   * own writes through the memory tool results and live `memory view`; other
   * writers' notes appear at the next window.
   *
   * memoryContextStore saves it in the session dir, so a server restart keeps
   * the window's bytes too (see MEMORY_CONTEXT_FILE_NAME for the live failure).
   */
  private memoryContextByModelString = new Map<string, CachedMemoryContext>();
  private readonly memoryContextStore: MemoryContextStore;
  /** Restores the saved window context once per session; resolved after a window boundary. */
  private memoryContextRestore: Promise<void> | undefined;
  /** The window key of the last save or restore; undefined when the file holds no window. */
  private savedMemoryContextWindowKey: string | undefined;
  private windowExperiments: ReadonlySet<ExperimentId> | undefined;
  /** See adoptSavedExperiments. */
  private savedExperimentsAdoption: Promise<void> | undefined;
  /** The window key of a set adopted before its key was checked (adoptSavedExperiments). */
  private unverifiedExperimentsWindowKey: string | undefined;

  /**
   * Cache the last-known experiment state so we don't spam metadata refresh
   * when post-compaction context is disabled.
   */
  /** Track compaction requests that already retried with truncation. */
  private readonly compactionRetryAttempts = new Set<string>();
  /**
   * Compaction request id -> the input budget scale its one retry trims to. Set only while the
   * automatic retry starts its stream (see maybeRetryCompactionOnContextExceeded).
   */
  private readonly compactionRetryBudgetScales = new Map<string, number>();
  /** Terminal stream failure types since the last successful turn (see toolMediaRetryInput). */
  private readonly failureTypesSinceSuccess = new Set<StreamErrorType>();
  /**
   * Active compaction request metadata for retry decisions (cleared on stream end/abort).
   */

  /** Tracks the user message id that initiated the currently active stream (for retry guards). */
  private activeStreamUserMessageId?: string;

  /**
   * Whether a message the user sent started the current turn (streamStartedByUserMessage). Set
   * when a sent message or a resume starts its stream (an automatic resume that is not a retry is
   * a machine wake; retries and manual resumes keep it). Only those turns earn the todo turn-end
   * nudge. Starts false, so a turn whose origin is unknown gets no nudge.
   */
  private turnStartedByUserMessage = false;

  /** Track user message ids that already retried without post-compaction injection. */
  private readonly postCompactionRetryAttempts = new Set<string>();

  /** Backend start time for the current stream, used to avoid charging goals created mid-stream. */
  private activeStreamStartedAtMs?: number;

  /**
   * Evaluator spend a delivered turn owes its goal, carried by the next non-compaction stream's
   * accounting (deferEvaluatorGoalCharge). Settled by itself when a compaction aborts before its
   * follow-up; discarded with the stream's own cost on a terminal error.
   */
  private pendingEvaluatorGoalCostUsd?: number;

  /** True once we see any model/tool output for the current stream (retry guard). */
  private activeStreamHadAnyDelta = false;

  /**
   * Backend-owned terminal lifecycle for the most recent turn.
   *
   * We retain interrupted/failed state after turnPhase returns to IDLE so reconnects and the
   * browser can distinguish a real stop/failure from a slow PREPARING turn that is still alive.
   */
  private terminalStreamLifecycle: StreamLifecycleSnapshot | null = null;

  /**
   * Most recent terminal stream-error event, retained so reconnect replay can restore specific
   * failure UI instead of degrading terminal failures to a generic interruption.
   */
  private terminalStreamError: StreamErrorMessage | null = null;

  /**
   * Latest pre-stream runtime-status breadcrumb for the in-flight PREPARING turn.
   *
   * This used to live only in the renderer, which meant switching away from and back to an
   * SSH/Coder workspace could drop the startup detail text until a brand-new event arrived.
   * Keeping the latest breadcrumb in the session lets replay restore the same status UI that
   * live subscribers saw.
   */
  private preparingRuntimeStatus: RuntimeStatusEvent | null = null;

  /** Last lifecycle snapshot emitted to live subscribers (used for change detection only). */
  private lastEmittedStreamLifecycle: StreamLifecycleSnapshot | null = null;

  /** Tracks whether the current stream included post-compaction attachments. */
  private activeStreamHadPostCompactionInjection = false;

  /**
   * muxMetadata of the queued entry currently being dispatched, held from
   * dequeue until its sendMessage settles (the stream has started or failed).
   * Lets hasPendingBashMonitorWakeContinuation see a wake continuation during
   * the dequeue→stream-start window without consulting stale stream context.
   */
  private dispatchingQueuedEntry = false;
  private dispatchingQueuedEntryMuxMetadata?: unknown;
  private preparingQueuedInput?: {
    attempt: PreparationAttempt;
    read: () => QueuedInput | undefined;
    /** The send behind `read`, kept as held input when Stop restores it (#4448). */
    readSend: () => RefusedManualSend | undefined;
  };

  /**
   * Held input: the user's manual queued sends that the dequeue gate refused (the task reported
   * before they ran), or that a restore returned to the composer (`interrupted`: held until a
   * composer takes the restore and discards them, #4448), oldest first. The session keeps the full
   * original send, so it is never handed to the renderer to own: the user explicitly re-sends it
   * (sendHeldInput, an ordinary new manual send) or discards it. Held inputs are NOT queue
   * entries — never batched with new sends, drained, force-sent or counted as dispatchable work,
   * and never removed by Stop or clearQueue. Published as `held-inputs-changed` on every change and every onChat replay (the
   * renderer only subscribes to the workspace it shows). In memory only: like a queued message, a
   * held input does not survive a backend restart.
   */
  private heldInputs: HeldInputEntry[] = [];
  /** Held inputs whose re-send is in flight (a second Send must not send them twice). */
  private readonly sendingHeldInputIds = new Set<string>();
  /** Preparations that may carry send ids (see getPendingSendIds), from entry until settled. */
  private readonly activeSendAttempts = new Set<PreparationAttempt>();

  /** Correlation of the direct send currently in the PREPARING phase, if any. */
  private preparingWorkspaceTurnMetadata?: WorkspaceTurnMuxMetadata;

  /** Context needed to retry the current stream (cleared on stream end/abort/error). */
  private activeStreamContext?: {
    admissionCapture?: CompactionReplacementCapture;
    modelString: string;
    contextBudgetRetried?: boolean;
    requestAssemblySnapshot?: RequestAssemblySnapshot;
    /**
     * The options the automatic recoveries (context-window rollover, compaction retry) replay
     * through streamWithHistory; their routing record follows the stream's mid-turn changes
     * like `autoModelRouting` below.
     */
    options?: ResolvedSendMessageOptions;
    /**
     * Auto routing decision of the streaming request. Starts as the session's pre-stream
     * decision, is replaced by the prepared record on stream-start (request preparation
     * may fall back to the composer's model when the tier model cannot be built), and then
     * follows the stream's mid-turn changes (ActiveTurnThinkingOverride.onLiveRoutingChanged):
     * live pricing, compaction thresholds and mid-stream follow-ups must follow each swap.
     */
    autoModelRouting?: AutoModelRoutingRecord;
    agentInitiated?: boolean;
    openaiTruncationModeOverride?: "auto" | "disabled";
    providersConfig: ProvidersConfigMap | null;
    goalKind?: GoalSyntheticMessageKind;
    /** Goal identity matching goalKind, so mid-stream compaction follow-ups stay goal-scoped. */
    goalId?: string;
    /** Automatic sub-agent turn provenance, so retries and follow-ups keep it. */
    taskTurnKind?: TaskTurnKind;
    workspaceTurnMetadata?: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;
    /**
     * Pre-skill-routing options for compaction requests spawned off this
     * stream. A turn routed to a small class model must never compact on that
     * model — the compaction model has to fit the full uncompacted history —
     * so both the on-send and mid-stream compaction sites build their request
     * from these options when present.
     */
    compactionBaseOptions?: SendMessageOptions;
    /**
     * The turn's late consent gate, so AgentSession-internal recreations of
     * this stream (the post-compaction context_exceeded retry) keep verifying
     * trust the way StreamManager's own fallback/retry recreations do.
     */
    routedConsentRejection?: RoutedConsentRejection;
    /**
     * The send's options before skill routing replaced the model (routed
     * streams only). The class model is one send only: an autonomous follow-up
     * spawned off this stream — the goal continuation — carries neither the
     * skill invocation nor its consent obligation, so it runs on these.
     */
    preRoutingOptions?: SendMessageOptions;
    /** Who sent this stream's turn; its continuations run as it did (streamContinuationMuxMetadata). */
    turnOrigin?: StreamTurnOrigin;
    /** The Stop epoch at this turn's admission: a Stop since then fences its turn.stop continuation. */
    admissionStopEpoch: number;
    /** autoRetryStops when this turn's stream started: a Stop since then arms no retry for it. */
    admissionAutoRetryStops: number;
  };

  private activeCompactionRequest?: {
    admissionCapture?: CompactionReplacementCapture;
    publication?: ContinuousCompactionPublication;
    id: string;
    modelString: string;
    options?: SendMessageOptions;
    source?: "idle-compaction" | "auto-compaction";
  };

  /**
   * Summary ID of the just-completed compaction whose preserved-tail copies
   * (continuous compaction) were appended after the boundary. With copies, the
   * summary is no longer the last history row, so the stream-end follow-up
   * dispatch must target it by ID; null for compactions without copies so
   * their "last message is the summary" staleness guard stays byte-identical.
   */
  private get pendingCompactionFollowUpSummaryId(): string | null {
    return this.coordinator.compactionIntent.summaryId;
  }

  constructor(options: AgentSessionOptions) {
    assert(options, "AgentSession requires options");
    this.onContextWindowRollover = options.onContextWindowRollover;
    const {
      workspaceId,
      config,
      historyService,
      aiService,
      streamManager,
      mcpServerManager,
      initStateManager,
      backgroundProcessManager,
      workspaceGoalService,
      sessionUsageService,
      telemetryService,
      autoModelRouter,
      keepBackgroundProcesses,
      sanitizeCliWorkspaceRegistration,
      callerOwnsTurnEnd,
      onCompactionComplete,
      onIdleCompactionOutcome,
      onPostCompactionStateChange,
      onDeferredSendDelivered,
      hasExternalSendPreflight,
      hasExternalManualSendPreflight,
      isStopInProgress,
      isWorkspaceTurnStopped,
      getStopEpoch,
      onTurnSettled,
      onTurnSuperseded,
      onBeforeTurnCompletion,
      onSettledStep,
      planSnapshotCaptureTimeoutMs,
    } = options;

    assert(typeof workspaceId === "string", "workspaceId must be a string");
    const trimmedWorkspaceId = workspaceId.trim();
    assert(trimmedWorkspaceId.length > 0, "workspaceId must not be empty");

    this.workspaceId = trimmedWorkspaceId;
    this.config = config;
    // The memory-context file is a session file: it follows the history's SessionFiles (phase 5).
    this.memoryContextStore = new MemoryContextStore(
      config,
      trimmedWorkspaceId,
      historyService.files
    );
    this.historyService = historyService;
    this.compactionCancellation = new CompactionCancellation(
      historyService.getCompactionCancellationStorage(trimmedWorkspaceId)
    );
    this.aiService = aiService;
    this.streamManager = streamManager;
    // One clock with the runner that supervises the session and runs RetryManager's sleeps:
    // the explicit clock (WorkspaceService passes the HostClock service), else the stream's.
    this.hostClock = options.hostClock ?? streamManager.hostClock;
    this.mcpServerManager = mcpServerManager;
    this.initStateManager = initStateManager;
    this.backgroundProcessManager = backgroundProcessManager;
    this.workspaceGoalService = workspaceGoalService;
    this.telemetryService = telemetryService;
    this.sessionUsageService = sessionUsageService;
    this.autoModelRouter = autoModelRouter;
    this.keepBackgroundProcesses = keepBackgroundProcesses ?? false;
    this.sanitizeCliWorkspaceRegistration = sanitizeCliWorkspaceRegistration;
    this.callerOwnsTurnEnd = callerOwnsTurnEnd ?? false;
    this.onPostCompactionStateChange = onPostCompactionStateChange;
    this.onDeferredSendDelivered = onDeferredSendDelivered;
    this.hasExternalSendPreflight = hasExternalSendPreflight;
    this.hasExternalManualSendPreflight = hasExternalManualSendPreflight;
    this.isStopInProgress = isStopInProgress ?? (() => false);
    this.isWorkspaceTurnStopped = isWorkspaceTurnStopped;
    this.getStopEpoch = getStopEpoch ?? (() => 0);
    this.onTurnSettled = onTurnSettled;
    this.onTurnSuperseded = onTurnSuperseded;
    this.onBeforeTurnCompletion = onBeforeTurnCompletion;
    this.onSettledStep = onSettledStep;
    this.planSnapshotCaptureTimeoutMs =
      planSnapshotCaptureTimeoutMs ?? PLAN_REVIEW_SNAPSHOT_CAPTURE_TIMEOUT_MS;
    assert(
      Number.isFinite(this.planSnapshotCaptureTimeoutMs) && this.planSnapshotCaptureTimeoutMs > 0,
      "planSnapshotCaptureTimeoutMs must be a positive number"
    );

    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Accessors must read live session state, not the host object's receiver.
    const session = this;
    const contextHost: SessionContextHost = {
      workspaceId: this.workspaceId,
      sessionDir: path.join(this.config.sessionsDir, this.workspaceId),
      emitter: this.emitter,
      coordinator: this.coordinator,
      // The in-memory quarantine plus every outstanding repair key: a heartbeat
      // reset or compaction that runs before startup recovery stamped the keyed
      // rows must still keep them out of the carried-over pending state.
      getQuarantinedRowIds: () =>
        new Set([...this.unstampedRejectedRowIds, ...this.outstandingRejectedTurnKeys()]),
      streams: {
        isStreaming: (id) => this.streamManager.isStreaming(id),
        getStreamInfo: (id) => this.streamManager.getStreamInfo(id),
        setPrefixSwap: (id, swap) => this.streamManager.setPrefixSwap?.(id, swap) ?? false,
        clearPrefixSwap: (id) => this.streamManager.clearPrefixSwap?.(id),
        getPrefixSwapState: (id) => this.streamManager.getPrefixSwapState?.(id) ?? "none",
        getPrefixSwapPreparation: (id) => this.streamManager.getPrefixSwapPreparation?.(id) ?? null,
        stopStream: (id, options) => this.streamManager.stopStream(id, options),
      },
      continuations: {
        isEmpty: () => this.messageQueue.isEmpty(),
        hasDedupeKey: (key) => this.messageQueue.hasDedupeKey(key),
        enqueue: (entries, designateFirst) => {
          const ids = entries.map((entry) => this.enqueueContextContinuation(entry));
          if (designateFirst) this.registerQueueCutReceipt(ids[0]);
          this.emitQueuedMessageChanged();
          return ids[0];
        },
        designateSuccessor: (key) => {
          const id = this.messageQueue.getEntryIdByDedupeKey(key);
          this.registerQueueCutReceipt(id);
          return id;
        },
        withdraw: (prefixes, notify) => {
          let removed = 0;
          for (const prefix of prefixes)
            removed += this.messageQueue.removeByDedupeKeyPrefix(prefix).removedCount;
          if (notify === "removed" ? removed > 0 : this.settleWithdrawnQueueCutReceipts())
            this.emitQueuedMessageChanged();
        },
      },
      state: {
        get stream() {
          return session.activeStreamContext;
        },
        get userMessageId() {
          return session.activeStreamUserMessageId;
        },
        get usage() {
          return session.getUsageState();
        },
        get systemMessageTokens() {
          return session.lastSystemMessageTokens;
        },
        get providersConfig() {
          return session.getProvidersConfigSafe();
        },
      },
      transitionContextState: (transition) => {
        if (transition === "invalidate") this.clearUsageState();
        else this.lastUsageState = undefined;
      },
      onCompactionObservationSettled: () => this.drainQueuedMessagesIfIdle(),
      isCompactionRecoveryBlocked: () => this.compactionRecoveryBlocked(),
      captureCompactionAdmission: (origin) => this.captureCompactionAdmission(origin),
      waitForIdle: () => this.waitForIdle(),
      isWorkspaceArchivedOnDisk: () => this.isWorkspaceArchivedOnDisk(),
      buildAutoCompactionRequest: (input) => this.buildAutoCompactionRequest(input),
      sendCompactionRequest: (request, continuation) =>
        this.sendCompactionRequest(request, continuation),
      dispatchPendingFollowUp: async (summaryId, admissionStale, inheritedConsentRejection) => {
        await this.dispatchPendingFollowUp(
          summaryId ?? undefined,
          admissionStale,
          false,
          inheritedConsentRejection
        );
      },
      // Provider-facing copies of continuous-compaction rows follow the routed
      // request's own consent rules (see prepareContinuousCompactionRows).
      prepareContinuousCompactionRows: (rows, routedTurn) =>
        this.prepareContinuousCompactionRows(rows, routedTurn),
      continuousCompactionRowsStillEligible: (prepared) =>
        this.continuousCompactionRowsStillEligible(prepared),
      excludeRejectedRows: (rows) => this.excludeRejectedRows(rows),
      buildAttachments: (input) => this.buildAttachmentsFromContext(input),
      emitChatEvent: (event) => this.emitChatEvent(event),
      onCompactionComplete: (metadata) => onCompactionComplete?.(metadata),
      onIdleCompactionOutcome: (success) => onIdleCompactionOutcome?.(success),
      isWindowExperimentEnabled: (id) => this.windowExperimentSet().has(id),
    };
    this.contextController = options.contextManagement.openSession(contextHost);

    this.retryManager = new RetryManager(
      this.workspaceId,
      (isCurrent, signal) => this.retryActiveStream(isCurrent, signal),
      (event) => this.emitRetryEvent(event),
      this.streamManager.effectRunner,
      () => {
        const retry = this.coordinator.beginRetry();
        return { [Symbol.dispose]: () => this.coordinator.finishRetry(retry) };
      }
    );

    // App close can interrupt the guardian synchronously. Attach only after retry/compaction
    // collaborators exist, so a session created during shutdown can safely latch admission.
    this.coordinator.supervise(
      options.effectRunner ?? this.streamManager.effectRunner,
      options.appFiberScope,
      () => this.beginShutdown()
    );

    this.attachAiListeners();
    this.attachInitListeners();
    // A plugin hook's systemMessage reaches the user as a live chat event only: it is never
    // written to history, so no request (and no replay) can carry it to the model.
    this.unsubscribePluginHookNotices = eventSpine.subscribe("plugin.hook.notice", (notice) => {
      if (notice.workspaceId !== this.workspaceId) return;
      this.emitChatEvent({
        type: "plugin-hook-notice",
        workspaceId: notice.workspaceId,
        plugin: notice.pluginName,
        message: notice.message,
        severity: notice.severity,
      });
    });
    // A subscription is lazy: protect an existing engine before any caller can
    // send through this new session, even before replay is first pulled.
    const existingStream = this.streamManager.getStreamInfo(this.workspaceId);
    if (existingStream) this.coordinator.observeStreamReplay(existingStream.messageId);
    eventSpine.emit("session.start", { workspaceId: this.workspaceId });
    // #6116: the client still holds an empty failed reply that commitPartial deleted. Its next
    // edit would send that row as evidence and be refused; drop it as a truncation does.
    // Last statement: no later constructor step can throw and leak this process-wide listener.
    this.stopEmptyErroredReplyDeletes = this.historyService.onEmptyErroredReplyDeleted(
      (workspaceId, historySequences) => {
        if (workspaceId === this.workspaceId)
          this.emitChatEvent({ type: "delete", historySequences });
      }
    );
  }

  /**
   * Process shutdown for a session that stays alive through teardown (a live stream's partial must
   * survive for the next startup's recovery, so dispose() and its abandonPartial are wrong here).
   * Stops the retry timer and makes every internal dispatch boundary below bail like `disposed`.
   */
  beginShutdown(): void {
    this.coordinator.beginShutdown();
    this.contextController.beginShutdown();
    this.retryManager.cancel();
  }

  get closingSignal(): AbortSignal {
    return this.coordinator.closingSignal;
  }

  /** Service guardian owns the whole shutdown inside the app's existing bounded budget. */
  async finishShutdown(): Promise<void> {
    this.beginShutdown();
    // Retain/commit the captured partial before destructive disposal. The engine supervisor
    // joins this same cancellation; no session policy or scope joins itself here.
    try {
      try {
        await this.streamManager.stopStream(this.workspaceId, {
          abortReason: "system",
          emitIfMissing: false,
        });
      } catch (error) {
        log.warn("Session shutdown stop failed", { workspaceId: this.workspaceId, error });
      }
      await this.coordinator.drain();
    } finally {
      // A failed drain/adapter cannot skip background cleanup or listener teardown.
      await this.dispose();
    }
  }

  private disposePromise?: Promise<void>;
  private disposalMessageId?: string;

  /** Initiation is safe inside a leased callback; its caller must join at an outer boundary. */
  beginDispose(): void {
    this.dispose().catch((error: unknown) => log.warn("Session disposal failed", { error }));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    // First, before any step that can throw: the listener lives in the process-wide
    // HistoryService. A delete during disposal is not published anyway (emitChatEvent).
    this.stopEmptyErroredReplyDeletes();
    const disposed = Promise.withResolvers<void>();
    this.disposePromise = disposed.promise;
    // Register before closing the guardian so app teardown also joins stop/background cleanup.
    const cleanupExecution = this.coordinator.enterExecution();
    this.disposalMessageId =
      this.streamManager.getStreamInfo(this.workspaceId, true)?.messageId ??
      this.coordinator.terminalMessageId;
    const cleanup = async (label: string, run: () => unknown): Promise<void> => {
      try {
        const result = await run();
        if (result && typeof result === "object" && "success" in result && !result.success) {
          log.debug(`dispose: ${label} failed`, { result });
        }
      } catch (error) {
        log.debug(`dispose: ${label} failed: ${getErrorMessage(error)}`);
      }
    };
    // Latch admission without publishing idle before stopStream captures the old attempt.
    this.coordinator.beginShutdown();
    this.queueCutReceipts.clear();
    const stopped = cleanup("stopStream", () =>
      this.streamManager.stopStream(this.workspaceId, {
        abandonPartial: true,
        emitIfMissing: false,
      })
    );
    const invalidated = cleanup("invalidate", () => {
      try {
        this.coordinator.dispose();
      } finally {
        // disable() hides the replay store from code that runs after it. A replay
        // continuation that was already waiting still sees its store on Node 24 (Electron 44)
        // and Bun 1.4.2+, so emitChatEvent's early return after dispose is what drops late
        // replay events. Disable only after that latch: disabling while merely closing
        // could broadcast them live.
        if (this.coordinator.disposed) this.replayPublication.disable();
      }
    });
    const compactionStopped = cleanup("compaction", () => this.contextController.dispose());
    const retryStopped = cleanup("retry", () => this.retryManager.dispose());
    const backgroundStopped = this.keepBackgroundProcesses
      ? undefined
      : cleanup("background processes", () =>
          this.backgroundProcessManager.cleanup(this.workspaceId, { keepWatcherRuns: true })
        );
    Promise.all([stopped, invalidated, compactionStopped, retryStopped, backgroundStopped])
      .then(async () => {
        cleanupExecution[Symbol.dispose]();
        await cleanup("drain", () => this.coordinator.drain());
        this.releaseTurnUseLeaseIfIdle();
        await cleanup("turn use lease", () => Promise.all(this.turnUseLeaseReleases));
        await cleanup("compaction cancellation", () => this.compactionCancellation.flush());
        // Raw bridges stay attached through the attempt fence. Destructive disposal suppresses
        // recovery policy, but still presents its captured terminal exactly once below.
        for (const { event, handler } of this.aiListeners) this.aiService.off(event, handler);
        this.aiListeners.length = 0;
        this.unsubscribePluginHookNotices();
        for (const { event, handler } of this.initListeners)
          this.initStateManager.off(event, handler as never);
        this.initListeners.length = 0;
        this.emitter.removeAllListeners();
        eventSpine.emit("session.end", { workspaceId: this.workspaceId });
      })
      .catch((error: unknown) => log.debug("dispose: final cleanup failed", { error }))
      .finally(() => disposed.resolve());
    return disposed.promise;
  }

  onChatEvent(listener: (event: AgentSessionChatEvent) => void): () => void {
    assert(typeof listener === "function", "listener must be a function");
    this.emitter.on("chat-event", listener);
    return () => {
      this.emitter.off("chat-event", listener);
    };
  }

  onMetadataEvent(listener: (event: AgentSessionMetadataEvent) => void): () => void {
    assert(typeof listener === "function", "listener must be a function");
    this.emitter.on("metadata-event", listener);
    return () => {
      this.emitter.off("metadata-event", listener);
    };
  }

  async subscribeChat(listener: (event: AgentSessionChatEvent) => void): Promise<() => void> {
    this.assertNotDisposed("subscribeChat");
    assert(typeof listener === "function", "listener must be a function");

    const unsubscribe = this.onChatEvent(listener);
    // The caller never gets `unsubscribe` when the replay rejects, so release the listener here.
    await this.replayHistory(listener).catch((error: unknown) => {
      unsubscribe();
      throw error;
    });

    this.scheduleStartupRecovery();

    return unsubscribe;
  }

  /**
   * `batchReplay` groups consecutive text-only history rows into `message-batch` events holding
   * their parse output (#4868). Only the self-validating onChat path requests it, for clients that
   * unpack batches; every other caller gets one `message` event per row. `replayWindow` limits
   * a full replay to the newest rows (#4961); see emitHistoricalEvents.
   */
  async replayHistory(
    listener: (event: AgentSessionChatEvent) => void,
    mode?: OnChatMode,
    beforeReplayCompletion?: () => void,
    options?: { batchReplay?: false; replayWindow?: boolean }
  ): Promise<void>;
  async replayHistory(
    listener: (event: AgentSessionReplayEvent) => void,
    mode: OnChatMode | undefined,
    beforeReplayCompletion: (() => void) | undefined,
    options: { batchReplay: boolean; replayWindow?: boolean }
  ): Promise<void>;
  async replayHistory(
    listener: ((event: AgentSessionChatEvent) => void) | ((event: AgentSessionReplayEvent) => void),
    mode?: OnChatMode,
    beforeReplayCompletion?: () => void,
    options?: { batchReplay?: boolean; replayWindow?: boolean }
  ): Promise<void> {
    this.assertNotDisposed("replayHistory");
    assert(typeof listener === "function", "listener must be a function");
    // The overloads pair an AgentSessionChatEvent listener with no batchReplay, and only
    // batchReplay emits a `message-batch`, so every event this listener gets fits its type.
    const replayListener = listener as (event: AgentSessionReplayEvent) => void;
    await this.replayPublication.run({ listener: replayListener, emittedStreamEvents: false }, () =>
      this.emitHistoricalEvents(
        replayListener,
        mode,
        beforeReplayCompletion,
        options?.batchReplay,
        options?.replayWindow
      )
    );
  }

  emitMetadata(metadata: FrontendWorkspaceMetadata | null): void {
    this.assertNotDisposed("emitMetadata");
    this.emitter.emit("metadata-event", {
      workspaceId: this.workspaceId,
      metadata,
    } satisfies AgentSessionMetadataEvent);
  }

  private getStreamLastTimestamp(streamInfo: {
    startTime?: number;
    parts: Array<{ timestamp?: number; workflowRun?: { timestamp?: number } }>;
    toolCompletionTimestamps: Map<string, number>;
  }): number {
    // Use a nonzero floor so live-mode replay never sends afterTimestamp=0 when a
    // stream has started but no parts/completions are recorded yet.
    let streamLastTimestamp = streamInfo.startTime ?? 1;
    for (let index = streamInfo.parts.length - 1; index >= 0; index -= 1) {
      const timestamp = streamInfo.parts[index]?.timestamp;
      if (timestamp === undefined) {
        continue;
      }
      streamLastTimestamp = timestamp;
      break;
    }

    for (const part of streamInfo.parts) {
      const workflowRunTimestamp = part.workflowRun?.timestamp;
      if (workflowRunTimestamp !== undefined && workflowRunTimestamp > streamLastTimestamp) {
        streamLastTimestamp = workflowRunTimestamp;
      }
    }

    for (const completionTimestamp of streamInfo.toolCompletionTimestamps.values()) {
      if (completionTimestamp > streamLastTimestamp) {
        streamLastTimestamp = completionTimestamp;
      }
    }

    return streamLastTimestamp;
  }

  private getCurrentStreamLifecycleSnapshot(): StreamLifecycleSnapshot {
    if (this.coordinator.phase === "preparing") {
      return { phase: "preparing", hadAnyOutput: false };
    }

    if (this.coordinator.phase === "streaming") {
      return {
        phase: "streaming",
        hadAnyOutput: this.activeStreamHadAnyDelta,
      };
    }

    if (this.coordinator.phase === "completing") {
      return {
        phase: "completing",
        hadAnyOutput: this.activeStreamHadAnyDelta,
      };
    }

    return this.terminalStreamLifecycle ?? { phase: "idle", hadAnyOutput: false };
  }

  private hasSameStreamLifecycle(
    left: StreamLifecycleSnapshot | null,
    right: StreamLifecycleSnapshot
  ): boolean {
    return (
      left !== null &&
      left.phase === right.phase &&
      left.hadAnyOutput === right.hadAnyOutput &&
      (left.abortReason ?? null) === (right.abortReason ?? null)
    );
  }

  private hasSameRuntimeStatus(
    left: RuntimeStatusEvent | null,
    right: RuntimeStatusEvent
  ): boolean {
    return (
      left !== null &&
      left.phase === right.phase &&
      left.runtimeType === right.runtimeType &&
      (left.source ?? null) === (right.source ?? null) &&
      (left.detail ?? null) === (right.detail ?? null)
    );
  }

  private emitStreamLifecycleIfChanged(): void {
    if (this.coordinator.disposed) {
      return;
    }

    const snapshot = this.getCurrentStreamLifecycleSnapshot();
    if (this.hasSameStreamLifecycle(this.lastEmittedStreamLifecycle, snapshot)) {
      return;
    }

    this.lastEmittedStreamLifecycle = copyStreamLifecycleSnapshot(snapshot);
    this.emitChatEvent({
      type: "stream-lifecycle",
      workspaceId: this.workspaceId,
      ...snapshot,
    });
  }

  private markActiveStreamHadAnyOutput(): void {
    if (this.activeStreamHadAnyDelta) {
      return;
    }

    this.activeStreamHadAnyDelta = true;
    this.emitStreamLifecycleIfChanged();
  }

  private setTerminalStreamLifecycle(
    phase: Extract<StreamLifecycleSnapshot["phase"], "interrupted" | "failed">,
    options?: { abortReason?: StreamAbortReason; hadAnyOutput?: boolean }
  ): void {
    this.terminalStreamLifecycle = copyStreamLifecycleSnapshot({
      phase,
      hadAnyOutput: options?.hadAnyOutput ?? this.activeStreamHadAnyDelta,
      abortReason: options?.abortReason,
    });
  }

  private updatePreparingRuntimeStatus(status: RuntimeStatusEvent): void {
    if (status.phase === "ready" || status.phase === "error") {
      this.clearPreparingRuntimeStatus();
      return;
    }

    this.preparingRuntimeStatus = status;
  }

  private clearPreparingRuntimeStatus(): void {
    this.preparingRuntimeStatus = null;
  }

  private emitRetryEvent(event: RetryStatusEvent): void {
    if (this.coordinator.disposed) {
      return;
    }
    this.autoRetryAbandonedStatus = event.type === "auto-retry-abandoned" ? { ...event } : null;
    this.emitChatEvent(event);
  }

  private async handleStreamFailureForAutoRetry(
    error: RetryFailureError,
    isCurrent = this.retryManager.captureGeneration(),
    autoRetryStops = this.autoRetryStops
  ): Promise<void> {
    assert(
      typeof error.type === "string" && error.type.length > 0,
      "handleStreamFailureForAutoRetry requires a non-empty error.type"
    );
    if (this.coordinator.closing || !isCurrent()) {
      return;
    }
    if (await this.compactionRecoveryBlocked()) return;

    // Consent refusals are non-retryable regardless of their generic
    // "unknown" classification (see retryActiveStream): the verdict cannot
    // change without user action, so never arm the retry manager for them.
    if (error.message?.includes(ROUTED_SKILL_TRUST_REVOKED_MESSAGE)) {
      this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "pre_stream_rejected" });
      return;
    }

    // Load persisted preference before scheduling retries so an on-disk opt-out is
    // honored even when the first failure happens before startup recovery runs.
    const turn = this.coordinator.turnId;
    await this.loadAutoRetryEnabledPreference(isCurrent);
    if (this.coordinator.closing || !isCurrent() || !this.coordinator.isCurrentTurn(turn)) return;
    // Every Stop abandons a pending retry, but a workspace-turn interrupt drops its latch without
    // waiting for this handler, and a hard timeout of an idle task takes none: a retry armed now
    // would restart the stopped workspace. A Stop since the failed turn's stream started
    // (autoRetryStops) ends the retry loop. The stop latch is no signal here: an interrupt of a
    // queued workspace turn latches too, and must leave the running turn's retry alone.
    if (this.autoRetryStops !== autoRetryStops) return;
    this.retryManager.handleStreamFailure(error);
  }

  private setAutoRetryResumeState(
    options: SendMessageOptions | undefined,
    agentInitiated?: boolean,
    goalKind?: GoalSyntheticMessageKind,
    goalId?: string,
    taskTurnKind?: TaskTurnKind,
    requestAssemblySnapshot?: RequestAssemblySnapshot,
    contextBudgetRetried?: boolean,
    compactionBaseOptions?: SendMessageOptions,
    routedProjectConsent?: boolean,
    userMessageId?: string
  ): void {
    if (!options) {
      this.lastAutoRetryResumeRequest = undefined;
      return;
    }

    const serviceTier = this.coordinator.thinkingOverride?.serviceTier;
    this.lastAutoRetryResumeRequest = {
      options: serviceTier != null ? { ...options, serviceTier } : options,
      ...(requestAssemblySnapshot ? { requestAssemblySnapshot } : {}),
      ...(contextBudgetRetried === true ? { contextBudgetRetried: true } : {}),
      ...(agentInitiated === true ? { agentInitiated: true } : {}),
      ...(goalKind != null ? { goalKind } : {}),
      ...(goalId != null ? { goalId } : {}),
      ...(compactionBaseOptions != null ? { compactionBaseOptions } : {}),
      ...(routedProjectConsent === true ? { routedProjectConsent: true } : {}),
      ...(userMessageId != null ? { userMessageId } : {}),
      ...(taskTurnKind != null ? { taskTurnKind } : {}),
    };
  }

  private extractRetryFailureMessage(error: SendMessageError): string | undefined {
    if ("message" in error && typeof error.message === "string") {
      return error.message;
    }

    if ("raw" in error && typeof error.raw === "string") {
      return error.raw;
    }

    return undefined;
  }

  /**
   * Cancel a scheduled auto-retry of this goal's automatic turn, so pausing or completing the
   * goal clears the retry countdown at once instead of at the next backoff fire. A retry whose
   * resend already started is left to finish, like any live goal turn.
   */
  abandonGoalAutoRetry(goalId: string): void {
    assert(goalId.length > 0, "abandonGoalAutoRetry requires goalId");
    if (!this.retryManager.isRetryPending) return;
    const request = this.lastAutoRetryResumeRequest;
    if (request?.goalKind == null || request.goalId !== goalId) return;
    this.retryManager.abandon(GOAL_INACTIVE_RETRY_REASON);
  }

  /** End the auto-retry loop for a Stop that does not run interruptStream (a task Stop). */
  abandonAutoRetry(reason: string): void {
    this.autoRetryStops += 1;
    this.retryManager.abandon(reason);
  }

  private async retryActiveStream(
    isCurrent = this.retryManager.captureGeneration(),
    signal?: AbortSignal
  ): Promise<void> {
    if (this.coordinator.closing || !isCurrent()) return;
    using _execution = this.coordinator.enterExecution();
    const request = this.lastAutoRetryResumeRequest;
    if (!request) {
      this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "missing_retry_options" });
      return;
    }

    // Archive only interrupts a live stream; a backoff timer armed before it keeps ticking.
    if (this.isWorkspaceArchivedOnDisk()) {
      this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "workspace_archived" });
      return;
    }

    // A retried goal turn resends that goal's prompt. Drop it once the goal stopped running
    // (paused, completed, cleared or replaced during the backoff): the retry would otherwise
    // keep the goal's loop going after the user ended it.
    // Without a goal service the goal's state is unknown: keep retrying as before.
    const goalService = this.workspaceGoalService;
    if (request.goalKind != null && goalService != null) {
      let goal: GoalRecordV1 | null;
      try {
        goal = await goalService.getGoal(this.workspaceId);
      } catch (error) {
        // A local read failure says nothing about the goal: keep the retry, checked again next time.
        if (this.coordinator.closing || !isCurrent()) return;
        await this.handleStreamFailureForAutoRetry(
          { type: "unknown", message: `goal_read_failed: ${getErrorMessage(error)}` },
          isCurrent
        );
        return;
      }
      if (this.coordinator.closing || !isCurrent()) return;
      if (!isRetriedGoalStillRunning(goal, request.goalKind, request.goalId)) {
        // Retire through the manager: it also resets the attempt count, so the next goal's
        // first failure does not inherit this goal's backoff.
        this.retryManager.abandon(GOAL_INACTIVE_RETRY_REASON);
        return;
      }
    }

    const result = await this.resumeStream(request.options, {
      acceptanceOrigin: "automatic",
      agentInitiated: request.agentInitiated === true ? true : undefined,
      goalKind: request.goalKind,
      goalId: request.goalId,
      taskTurnKind: request.taskTurnKind,
      retrySignal: signal,
      deferToManualSend: true,
      requestAssemblySnapshot: request.requestAssemblySnapshot,
      contextBudgetRetried: request.contextBudgetRetried,
      compactionBaseOptions: request.compactionBaseOptions,
      routedProjectConsent: request.routedProjectConsent,
      userMessageId: request.userMessageId,
    });
    // Interrupting the scheduling fiber cannot cancel resumeStream's original Promise.
    // Its late settlement must not mutate a replacement retry or accepted manual turn.
    if (this.coordinator.closing || !isCurrent()) return;
    if (
      !result.success &&
      result.error.type === "unknown" &&
      "raw" in result.error &&
      result.error.raw === ROUTED_SKILL_TRUST_REVOKED_MESSAGE
    ) {
      // Consent refusals are non-retryable: the verdict cannot change
      // without user action (re-granting trust or sending a new turn), and
      // RetryManager treats "unknown" as retryable with no attempt limit —
      // it would recheck the same revoked trust forever. resumeStream's
      // refusal already persisted the abandon marker WITH the refused
      // turn's row key and stamped its rows (rejectResumedRoutedTurn);
      // re-persisting here without the key would erase what the repair
      // needs to finish a failed stamp after a restart.
      this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "pre_stream_rejected" });
      return;
    }
    if (result.success) {
      if (!result.data.started) {
        // resumeStream can defer when a turn is still PREPARING/COMPLETING.
        // Treat this as retriable so auto-retry keeps progressing instead of
        // stalling after the "auto-retry-starting" status event.
        await this.handleStreamFailureForAutoRetry(
          {
            type: "unknown",
            message: "retry_deferred_busy",
            deferred: true,
          },
          isCurrent
        );
        return;
      }

      // Retry resumed the stream successfully. Clear stale startup-abandon markers now
      // (not only on stream-end) so a crash/restart mid-stream doesn't suppress recovery.
      await this.clearStartupAutoRetryAbandon(() => !this.coordinator.closing && isCurrent());
      return;
    }

    if (result.failureHandled === true) {
      return;
    }

    // Fallback: resumeStream() can fail before stream error handlers run
    // (for example commitPartial/history read failures). Handle those here so
    // auto-retry continues instead of stalling after auto-retry-starting.
    // Persist this generation's result before publishing a successor's scheduled event.
    await this.updateStartupAutoRetryAbandonFromFailure(
      result.error.type,
      this.activeStreamUserMessageId,
      this.extractRetryFailureMessage(result.error),
      () => !this.coordinator.closing && isCurrent()
    );
    if (this.coordinator.closing || !isCurrent()) return;
    await this.handleStreamFailureForAutoRetry(
      {
        type: result.error.type,
        message: this.extractRetryFailureMessage(result.error),
      },
      isCurrent
    );
  }

  private getAutoRetryPreferencePath(): string {
    return path.join(this.config.sessionsDir, this.workspaceId, AUTO_RETRY_PREFERENCE_FILE);
  }

  setLegacyAutoRetryEnabledHint(enabled: boolean): void {
    this.assertNotDisposed("setLegacyAutoRetryEnabledHint");
    assert(typeof enabled === "boolean", "setLegacyAutoRetryEnabledHint requires a boolean");

    if (this.autoRetryEnabledPreference !== null) {
      return;
    }

    this.legacyAutoRetryEnabledHint = enabled;
  }

  private parseStartupAutoRetryAbandon(
    value: unknown
  ): { reason: string; userMessageId?: string } | null {
    if (typeof value !== "object" || value === null) {
      return null;
    }

    const parsed = value as { reason?: unknown; userMessageId?: unknown };
    if (typeof parsed.reason !== "string" || parsed.reason.trim().length === 0) {
      return null;
    }

    const userMessageId =
      typeof parsed.userMessageId === "string" && parsed.userMessageId.trim().length > 0
        ? parsed.userMessageId
        : undefined;

    return { reason: parsed.reason, userMessageId };
  }

  /**
   * Successful preference reads are cached per session, and every reader and writer of in-memory
   * auto-retry state waits for that read: a load that lands late cannot overwrite a newer change,
   * and a write never rebuilds the file from unloaded defaults.
   */
  private loadAutoRetryState(): Promise<void> {
    this.autoRetryStateLoad ??= this.runStartupRecoveryStep(() => this.readAutoRetryState()).catch(
      (error: unknown) => {
        this.autoRetryStateLoad = null;
        throw error;
      }
    );
    return this.autoRetryStateLoad;
  }

  private async loadAutoRetryEnabledPreference(isCurrent = () => true): Promise<boolean> {
    await this.loadAutoRetryState();
    if (this.coordinator.closing || !isCurrent()) return false;
    return this.autoRetryEnabledPreference !== false;
  }

  private async readAutoRetryState(): Promise<void> {
    const raw = await this.historyService.files.promises
      .readFile(this.getAutoRetryPreferencePath(), "utf-8")
      .catch((error: unknown) => {
        // An unreadable preference is not consent to restart; let bounded admission retry the I/O.
        if (!hasErrorCode(error, "ENOENT")) throw error;
        return null;
      });
    if (this.coordinator.closing) return;
    let parsed: {
      enabled?: unknown;
      startupAutoRetryAbandon?: unknown;
      pendingRejectedTurnRepair?: unknown;
    } = {};
    try {
      const document: unknown = JSON.parse(raw ?? "{}");
      if (document !== null && (typeof document !== "object" || Array.isArray(document))) {
        throw new Error("preference document is not a JSON object");
      }
      parsed = (document as typeof parsed | null) ?? {};
    } catch (error) {
      // FAIL CLOSED: the document may have carried the rejected-turn repair
      // record, whose keys nothing else knows (see corruptRejectedTurnRecord).
      this.corruptRejectedTurnRecord = { kind: "document", raw: raw ?? "" };
      log.error("Auto-retry preference is malformed; refusing sends until it is removed", {
        workspaceId: this.workspaceId,
        preferencePath: this.getAutoRetryPreferencePath(),
        error: getErrorMessage(error),
      });
    }
    // Missing preference file is the default path. Use any legacy frontend hint
    // (captured at onChat subscribe time) before falling back to enabled.
    const enabled =
      raw == null ? this.legacyAutoRetryEnabledHint !== false : parsed.enabled !== false;
    this.autoRetryEnabledPreference = enabled;
    this.legacyAutoRetryEnabledHint = null;
    this.startupAutoRetryAbandon ??= this.parseStartupAutoRetryAbandon(
      parsed.startupAutoRetryAbandon
    );
    // The durable repair record rides in the same file. Union, not replace: a
    // key recorded in memory before this load settled must survive it, and so
    // must every key on disk.
    const persistedRepairRecord = parsed.pendingRejectedTurnRepair;
    if (persistedRepairRecord != null) {
      const persistedKeys = parseStrictPendingRejectedTurnRepairKeys(persistedRepairRecord);
      if (persistedKeys === null) {
        // FAIL CLOSED: a present record that cannot be parsed hides the keys
        // of refused turns whose row stamp failed, and nothing else knows
        // them; read as "no keys", the next request build would include
        // those rows. The value is held as an unknown quarantine instead.
        this.corruptRejectedTurnRecord = { kind: "record", value: persistedRepairRecord };
        log.error("Rejected-turn repair record is malformed; refusing sends until it is removed", {
          workspaceId: this.workspaceId,
          preferencePath: this.getAutoRetryPreferencePath(),
        });
      } else if (persistedKeys.length > 0) {
        const keys = new Set([
          ...(this.pendingRejectedTurnRepair?.userMessageIds ?? []),
          ...persistedKeys,
        ]);
        this.pendingRejectedTurnRepair = { userMessageIds: [...keys] };
      }
    }
    this.retryManager.setEnabled(enabled);
    if (raw == null && !enabled) {
      // Persist migrated legacy opt-out so restart behavior no longer depends
      // on renderer localStorage keys. This write runs inside the load, so
      // persistAutoRetryState must not wait for loadAutoRetryState.
      await this.persistAutoRetryState();
    }
  }

  /**
   * The rejected-turn repair record — or the whole preference document that
   * carries it — as found on disk when it could not be parsed. Non-null means
   * the quarantine is UNKNOWN: the keys of refused turns whose stamp failed
   * are recorded nowhere else, so request builds are refused and the
   * malformed content is written back verbatim (side channels keep failing
   * closed across restarts) until the file is removed by hand. The file is
   * written atomically, so reaching this state takes external corruption.
   */
  private corruptRejectedTurnRecord:
    | { kind: "document"; raw: string }
    | { kind: "record"; value: unknown }
    | null = null;

  private autoRetryPersistence: Promise<void> = Promise.resolve();

  // Best-effort: a failed write only sets autoRetryStateUnrecorded, which the one caller that must
  // not acknowledge an unrecorded write (a user Stop) checks via recordPendingAutoRetryState. Only
  // the latest state change's write marks it recorded. Callers change the state only after
  // loadAutoRetryState settled, so the file is never rebuilt from unloaded defaults.
  private persistAutoRetryState(): Promise<void> {
    const version = ++this.autoRetryStateVersion;
    this.autoRetryStateUnrecorded = true;
    const preferencePath = this.getAutoRetryPreferencePath();
    const enabled = this.autoRetryEnabledPreference !== false;
    const abandon = this.startupAutoRetryAbandon;
    // The durable repair record rides in the same file: it outlives the marker
    // (accepted sends clear the marker, never the record), so the file is the
    // default state only when BOTH are absent.
    const pendingRepair = this.pendingRejectedTurnRepair;
    const corrupt = this.corruptRejectedTurnRecord;
    // Capture the admitted update, then serialize every writer (including success policy
    // and public opt-out). Generation checks cannot cancel an already-issued unlink: it
    // must settle before a newer preference commits, or it can erase the user's opt-out.
    // Once memory reflects this admitted snapshot it must commit even if its generation
    // retires while queued; a later clear may already see null and have nothing to enqueue.
    // Callers admit against the retry generation synchronously, before the load await.
    //
    // A malformed record (or document) is written back VERBATIM: it must keep
    // reading as an unknown quarantine, never as "no keys", until removed by
    // hand. Sends are refused meanwhile, so no new key can need the slot; a
    // key recorded in memory before the load settled stays in memory.
    const payload =
      corrupt?.kind === "document"
        ? corrupt.raw
        : enabled && !abandon && !pendingRepair && corrupt === null
          ? undefined
          : JSON.stringify({
              ...(!enabled ? { enabled: false } : {}),
              ...(abandon ? { startupAutoRetryAbandon: abandon } : {}),
              ...(corrupt !== null
                ? { pendingRejectedTurnRepair: corrupt.value }
                : pendingRepair
                  ? { pendingRejectedTurnRepair: pendingRepair }
                  : {}),
            }) + "\n";
    const execution = this.coordinator.enterExecution();
    const persisted = this.autoRetryPersistence
      .then(async () => {
        try {
          // Serialized per file with the closed-workspace marker sweep, which
          // may still be in flight for this workspace from before it opened.
          await serializePreferenceFileUpdate(
            this.historyService.locks,
            preferencePath,
            async () => {
              const files = this.historyService.files;
              if (payload === undefined) {
                await files.promises.unlink(preferencePath);
              } else {
                await files.promises.mkdir(path.dirname(preferencePath), { recursive: true });
                await replacePreferenceFile(files, preferencePath, payload);
              }
            }
          );
        } catch (error) {
          if (payload !== undefined || !isErrnoWithCode(error, "ENOENT")) {
            log.warn("Failed to persist auto-retry preference", {
              workspaceId: this.workspaceId,
              error: getErrorMessage(error),
            });
            return;
          }
        }
        this.markAutoRetryStateRecorded(version);
      })
      .finally(() => execution[Symbol.dispose]());
    this.autoRetryPersistence = persisted;
    return persisted;
  }

  private markAutoRetryStateRecorded(version: number): void {
    // A state change made while this write ran has its own queued write; disk still lags memory.
    if (version === this.autoRetryStateVersion) this.autoRetryStateUnrecorded = false;
  }

  /**
   * A user Stop is acknowledged only once the auto-retry state its stopped turn relies on is on
   * disk: the startup abandon marker, or the opt-out a RetryBarrier Stop records while no stream is
   * active. Otherwise the trailing row stays eligible for startup replay. A write that failed earlier
   * (a withdrawn monitor wake, an aborted stream, that opt-out) is retried here, so the obligation
   * survives the Stop that first reported it. The default state owes disk nothing: a file that
   * outlived a failed unlink can only disable retries or suppress a replay.
   */
  async recordPendingAutoRetryState(): Promise<boolean> {
    await this.loadAutoRetryState().catch(() => undefined);
    if (this.autoRetryEnabledPreference === null) return false;
    if (
      this.autoRetryEnabledPreference !== false &&
      this.startupAutoRetryAbandon === null &&
      this.pendingRejectedTurnRepair === null
    ) {
      return true;
    }
    if (this.autoRetryStateUnrecorded) await this.persistAutoRetryState();
    return !this.autoRetryStateUnrecorded;
  }

  private async persistAutoRetryEnabledPreference(enabled: boolean): Promise<void> {
    await this.loadAutoRetryState();
    this.autoRetryEnabledPreference = enabled;
    await this.persistAutoRetryState();
  }

  private async persistStartupAutoRetryAbandon(
    reason: string,
    userMessageId?: string,
    isCurrent = () => true
  ): Promise<void> {
    if (!isCurrent()) return;
    await this.loadAutoRetryState().catch(() => undefined);
    this.startupAutoRetryAbandon = {
      reason,
      ...(userMessageId ? { userMessageId } : {}),
    };
    // Keep new Stop intent owed on a failed initial read, without overwriting an unknown opt-out.
    if (this.autoRetryEnabledPreference === null) this.autoRetryStateUnrecorded = true;
    else await this.persistAutoRetryState();
  }

  private async clearStartupAutoRetryAbandon(isCurrent = () => true): Promise<void> {
    if (!isCurrent()) return;
    await this.loadAutoRetryState();
    if (this.startupAutoRetryAbandon === null) {
      return;
    }

    this.startupAutoRetryAbandon = null;
    await this.persistAutoRetryState();
  }

  /** Persist (or retire) the durable repair record; best-effort like the abandon marker. */
  private async setPendingRejectedTurnRepair(
    record: { userMessageIds: string[] } | null
  ): Promise<void> {
    if (JSON.stringify(record) === JSON.stringify(this.pendingRejectedTurnRepair)) {
      return;
    }
    this.pendingRejectedTurnRepair = record;
    await this.persistAutoRetryState();
  }

  /** Add one outstanding key to the durable repair record; never evicts an older one. */
  private async addPendingRejectedTurnRepairKey(userMessageId: string): Promise<void> {
    const existing = this.pendingRejectedTurnRepair?.userMessageIds ?? [];
    if (existing.includes(userMessageId)) {
      return;
    }
    await this.setPendingRejectedTurnRepair({ userMessageIds: [...existing, userMessageId] });
  }

  async handleProviderConfigChanged(): Promise<void> {
    if (isProviderConfigFixableError(this.autoRetryAbandonedStatus?.reason ?? "")) {
      this.autoRetryAbandonedStatus = null;
    }
    await this.loadAutoRetryEnabledPreference();
    if (!isProviderConfigFixableError(this.startupAutoRetryAbandon?.reason ?? "")) {
      return;
    }

    // Config changes only unlock retry. They must not resume the live stream (PR #2317 was
    // rejected); after a later restart, normal startup recovery may resume the interrupted tail.
    await this.clearStartupAutoRetryAbandon();
  }

  private async updateStartupAutoRetryAbandonFromFailure(
    errorType: string,
    userMessageId?: string,
    errorMessage?: string,
    isCurrent = () => true
  ): Promise<void> {
    // A consent refusal that surfaced through the generic stream error
    // pipeline (per-step prepareStep rejection is a plain Error there):
    // preserve the recognizable non-retryable classification — the generic
    // clear below would erase the repair marker the rejection callback just
    // persisted, and a restart would lose the quarantine key with it.
    if (errorMessage?.includes(ROUTED_SKILL_TRUST_REVOKED_MESSAGE)) {
      await this.persistStartupAutoRetryAbandon("pre_stream_rejected", userMessageId, isCurrent);
      return;
    }
    // A type past its consecutive retry limit would only fail the same way after a restart.
    if (
      isNonRetryableSendError({ type: errorType }) ||
      isNonRetryableStreamError({ type: errorType }) ||
      this.retryManager.hasExhaustedRetryLimit(errorType)
    ) {
      await this.persistStartupAutoRetryAbandon(errorType, userMessageId, isCurrent);
      return;
    }

    await this.clearStartupAutoRetryAbandon(isCurrent);
  }

  private async updateStartupAutoRetryAbandonFromAbort(
    abortReason: StreamAbortReason | undefined,
    userMessageId?: string
  ): Promise<void> {
    // "system" and "startup" aborts come from backend-orchestrated flows
    // (for example, mid-stream auto-compaction or canceling a pending startup).
    // They are not user intent and must not poison startup recovery with a
    // persisted non-retryable "aborted" marker.
    if (abortReason === "system" || abortReason === "startup") {
      return;
    }

    await this.updateStartupAutoRetryAbandonFromFailure("aborted", userMessageId);
  }

  private isAiStreaming(): boolean {
    return this.streamManager.isStreaming(this.workspaceId);
  }

  private normalizeStartupModel(model: unknown): string | undefined {
    if (typeof model !== "string") {
      return undefined;
    }

    // Preserve explicit gateway identities (coder:, openrouter:, ...) just
    // like normal send-option normalization: normalizeToCanonical would
    // rewrite a cross-typed canonical-name instance such as
    // coder:openai/<claude> (type anthropic) to openai:<claude>, sending the
    // recovered turn through direct OpenAI instead of the selected gateway.
    const normalized = normalizeSelectedModel(model);
    return isValidModelFormat(normalized) ? normalized : undefined;
  }

  private isPendingAskUserQuestion(message: MuxMessage | null | undefined): boolean {
    return (
      message?.role === "assistant" &&
      message.parts.some(
        (part) =>
          part.type === "dynamic-tool" &&
          part.toolName === "ask_user_question" &&
          part.state === "input-available"
      )
    );
  }

  /**
   * Whether an edit targets authentic plan-review feedback, judged from the persisted row (never
   * from client flags or envelope-looking text), in getEditTruncateTargetId's lookup order. An
   * ordinary edit resends only the envelope text, which is neutralized as an untrusted lookalike,
   * so the threads that feedback opened would silently vanish from review state.
   *
   * Fails closed: an Err means the target could not be classified, and the caller must refuse
   * the edit. Treating a failed read as "not feedback" let the edit proceed, and a later
   * successful read could then truncate archived feedback and delete its threads.
   */
  private async isPlanReviewFeedbackEditTarget(
    editMessageId: string
  ): Promise<Result<boolean, string>> {
    // An on-send compaction request that deferred feedback carries it as its follow-up, which
    // dispatches as the feedback row later; editing the request would drop it just the same.
    const isFeedback = (message: MuxMessage | undefined) =>
      message !== undefined && carriedPlanReviewFeedback(message) !== null;
    // A failed latest-boundary read falls through to the full scan, which also covers it.
    const latest = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    const inLatest = latest.success
      ? latest.data.find((message) => message.id === editMessageId)
      : undefined;
    if (inLatest) return Ok(isFeedback(inLatest));
    let target: MuxMessage | undefined;
    const scanned = await this.historyService.iterateFullHistory(
      this.workspaceId,
      "forward",
      (messages) => {
        target ??= messages.find((message) => message.id === editMessageId);
      }
    );
    if (!scanned.success) return Err(scanned.error);
    return Ok(isFeedback(target));
  }

  /**
   * historySequence values are never reused, so an edit's rows land above the rows it removed,
   * and the renderer cannot drop those by seeing a new row at their sequence (handleMuxMessage's
   * edit replacement). Remove them explicitly, right before the first row this edit emits: the
   * old tail stays on screen until its replacement arrives, as it did when sequences were
   * reused. Emitting at the truncation instead opened a window in which the old tail was gone
   * but the edited row and its pending stream start had not arrived yet.
   */
  private flushEditTailDelete(tail: EditTailDelete): void {
    if (tail.sequences === null) return;
    this.emitChatEvent({ type: "delete", historySequences: tail.sequences });
    tail.sequences = null;
  }

  private async getEditTruncateTargetId(editMessageId: string): Promise<string> {
    const historyResult = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    if (historyResult.success) {
      const truncateTargetId = getEditTruncateTargetFromMessages(historyResult.data, editMessageId);
      if (truncateTargetId !== undefined) {
        return truncateTargetId;
      }
    }

    const fullHistory: MuxMessage[] = [];
    const fullHistoryResult = await this.historyService.iterateFullHistory(
      this.workspaceId,
      "forward",
      (messages) => {
        fullHistory.push(...messages);
      }
    );
    if (!fullHistoryResult.success) {
      return editMessageId;
    }

    return getEditTruncateTargetFromMessages(fullHistory, editMessageId) ?? editMessageId;
  }

  private getLastNonSystemHistoryMessage(historyTail: MuxMessage[]): MuxMessage | undefined {
    return historyTail.findLast(
      (candidate) =>
        candidate.role !== "system" &&
        !isSyntheticGoalPauseBoundaryMessage(candidate) &&
        !isSyntheticSnapshotUserMessage(candidate)
    );
  }

  /**
   * Whether partial.json belongs to a turn the provider already finished (#5322), so startup must
   * not treat it as interrupted:
   * - finalized: the final history write failed and the completion path marked the kept partial;
   * - stale: the crash came after the final row was written but before partial.json was deleted.
   *   Its own row (same id and sequence) is then a completed row (no `partial: true`) holding at
   *   least its parts. An interrupted stream's own row is the empty placeholder, so it never
   *   qualifies.
   */
  private isFinishedStartupPartial(partial: MuxMessage | null, history: MuxMessage[]): boolean {
    if (partial?.role !== "assistant") return false;
    if (isStreamFinalizedPartial(partial)) return true;
    const sequence = partial.metadata?.historySequence;
    if (sequence === undefined) return false;
    const row = history.find(
      (message) => message.id === partial.id && message.metadata?.historySequence === sequence
    );
    return (
      row?.metadata?.partial !== true &&
      (row?.parts.length ?? 0) > 0 &&
      (row?.parts.length ?? 0) >= partial.parts.length
    );
  }

  /**
   * Commit a finalized partial (without `partial: true`) or retire a stale one before the other
   * startup steps read it, so the transcript shows the completed reply (#5322). Best effort: on
   * failure the partial stays, the startup classifier still does not retry it, and the next
   * commitPartial settles it the same way.
   */
  private async settleFinishedStartupPartial(): Promise<void> {
    if (this.coordinator.closing || this.isBusy() || this.isAiStreaming()) return;
    // A failed read just skips settling; the startup classifier reads again. History is read only
    // for an unmarked assistant partial, so a workspace without one pays one partial read.
    const partial = await this.historyService.readPartial(this.workspaceId).catch(() => null);
    if (this.coordinator.closing || partial?.role !== "assistant") return;
    if (!isStreamFinalizedPartial(partial)) {
      const history = await this.historyService.getLastMessages(this.workspaceId, 20);
      if (this.coordinator.closing || !history.success) return;
      if (!this.isFinishedStartupPartial(partial, history.data)) return;
    }
    const settled = await this.historyService.commitPartial(this.workspaceId, partial.id);
    if (!settled.success) {
      log.warn("Failed to settle the partial of a finished turn at startup", {
        workspaceId: this.workspaceId,
        error: settled.error,
      });
    }
  }

  private async requireGoalAcknowledgmentForCrashRecoveredPartial(): Promise<void> {
    const goalService = this.workspaceGoalService;
    if (!goalService || this.coordinator.closing) {
      return;
    }
    if (this.isBusy() || this.isAiStreaming()) {
      return;
    }

    // Crash recovery restores abandoned assistant partials without knowing whether
    // the model's last action was safe to continue, so goal loops must wait for user acknowledgment.
    const partial = await this.historyService.readPartial(this.workspaceId);
    if (this.coordinator.closing) return;
    const historyResult = await this.historyService.getLastMessages(this.workspaceId, 20);
    if (this.coordinator.closing) return;
    // A partial of a finished turn is still here only if settling it failed (#5322); it is a
    // completed reply, not crash-recovered work, so it does not gate the goal.
    if (
      partial?.role === "assistant" &&
      !this.isPendingAskUserQuestion(partial) &&
      !this.isFinishedStartupPartial(partial, historyResult.success ? historyResult.data : [])
    ) {
      await goalService.requireUserAcknowledgmentForCrashRecovery(this.workspaceId);
      return;
    }
    if (!historyResult.success) return;

    const lastHistoryMessage = this.getLastNonSystemHistoryMessage(historyResult.data);
    if (
      lastHistoryMessage?.role === "assistant" &&
      lastHistoryMessage.metadata?.partial === true &&
      !this.isPendingAskUserQuestion(lastHistoryMessage)
    ) {
      await goalService.requireUserAcknowledgmentForCrashRecovery(this.workspaceId);
    }
  }

  private async applyManualUserMessageGoalSafety(input: {
    policy: GoalInterventionPolicy;
    enqueuedAtMs?: number;
  }): Promise<void> {
    const goalService = this.workspaceGoalService;
    if (!goalService) {
      return;
    }

    assert(
      input.policy === "steer" || input.policy === "pause",
      `invalid goal intervention policy: ${input.policy}`
    );

    // Accepted manual user turns acknowledge / clear crash-recovery gates, but
    // they are no longer goal-continuation turns. The goal mode is locked to the
    // chat tail: a real `goal_continuation` user message means running;
    // anything manually typed by the user pauses until Resume appends a fresh
    // continuation. Legacy clients may still send the old "steer" policy; treat
    // it as pause so the invariant holds at this backend boundary.
    //
    // Codex P1 (PRRT_kwDOPxxmWM6cClKd): the manual row is already durable, but
    // a direct send has not marked the session busy yet — an eligibility check
    // during the acknowledgment await below would see the workspace idle and
    // consume a still-armed kickoff candidate, dispatching a continuation
    // against the user's intervention. Take the candidate synchronously BEFORE
    // any await; the pre-goal queue-race branch restores it.
    const suspendedCandidate = goalService.takePendingContinuationCandidateForManualUserMessage(
      this.workspaceId
    );
    // Codex P2 (PRRT_kwDOPxxmWM6b-Uln): on acknowledgment failure we cannot
    // read the goal to prove the pre-goal queue race below, so leave the
    // candidate cleared conservatively (it was taken above): once the failed
    // send returns the workspace to idle, a stale candidate could otherwise
    // dispatch a continuation despite the user's persisted intervention.
    //
    // The authoring time keeps a delayed pre-stop send from clearing a NEWER
    // stop's acknowledgment gate (Codex P1 PRRT_kwDOPxxmWM6cECpj).
    const goal = await goalService.acknowledgeUser(this.workspaceId, {
      authoredAtMs: input.enqueuedAtMs,
    });

    // Queue race: a message the user typed while the goal-creating turn was
    // still streaming predates the goal itself — the model's queued set_goal
    // applies at that turn's stream end, and only then does the queued message
    // dispatch (user report: goals "paused by heartbeats" were actually killed
    // here, then heartbeat turns kept the workspace moving while the goal sat
    // paused).
    //
    // Codex security P2 (PRRT_kwDOPxxmWM6cSGrq): timestamp order alone is NOT
    // consent — a model can publish a goal AFTER the user queued a
    // stop/correction, and a "predates the goal" bypass would shield the new
    // goal's autonomy from the any-manual-turn-pauses boundary even if the
    // model ignores the corrective turn. The bypass therefore requires an
    // EXPLICIT user activation (direct create, Resume, board promote — never
    // model set_goal or auto-promotion; see stampUserActivation) that
    // postdates the message's authoring: the user acted with the message
    // already pending, a genuine opt-in. Model-created goals carry no consent
    // stamp and fail closed into the visible, resumable pause below.
    // Strict ordering (Codex P2 PRRT_kwDOPxxmWM6cS8Bu): millisecond timestamps
    // cannot order same-millisecond events, so equality cannot prove the
    // message was already pending at activation — it fails closed to pause.
    if (manualSendPreservesGoalActivation(goal, input.enqueuedAtMs)) {
      if (suspendedCandidate != null) {
        // The restore re-verifies goal identity + active status under the
        // goal file lock (Codex P2 PRRT_kwDOPxxmWM6cErQ7): a pause landing
        // during classification must win over the suspended kickoff.
        await goalService.restorePendingContinuationCandidate(this.workspaceId, suspendedCandidate);
      }
      return;
    }

    // Also clears any candidate armed during the acknowledgment await — a
    // post-goal intervention must not leave a consumable continuation behind.
    goalService.clearPendingContinuationForManualUserMessage(this.workspaceId);
    // Codex P2 (PRRT_kwDOPxxmWM6cJ6NM): the candidate delete above is
    // in-memory only — persist the suppression so a restart cannot
    // re-synthesize the autonomous wrap-up over the user's intervention.
    //
    // Scoped to the acknowledged goal's identity: a replacement goal that
    // persisted during the acknowledgment await must not be suppressed by a
    // message that predates it (Codex P2 PRRT_kwDOPxxmWM6cLpID). The service
    // re-verifies goalId + budget_limited status under its lock, so callers
    // may invoke this on a stale snapshot and it no-ops unless suppression is
    // actually owed.
    const suppressWrapupForGoal = async (goalId: string): Promise<void> => {
      try {
        await goalService.suppressBudgetWrapupForManualUserMessage(this.workspaceId, goalId);
      } catch (error) {
        // A transient write failure must not break the user's manual send;
        // suppression fails closed (durable-first, so no in-memory state was
        // published) and the next manual message retries it.
        log.warn("Failed to persist budget wrap-up suppression", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      }
    };
    if (goal?.status === "budget_limited") {
      await suppressWrapupForGoal(goal.goalId);
    }
    if (goal?.status !== "active") {
      return;
    }

    try {
      const result = await goalService.setGoal({
        workspaceId: this.workspaceId,
        status: "paused",
        initiator: "auto",
      });
      if (!result.success) {
        log.warn("Failed to auto-pause goal for manual user message", {
          workspaceId: this.workspaceId,
          error: result.error,
        });
        // Codex P2 (PRRT_kwDOPxxmWM6cNQvL): the acknowledged snapshot said
        // "active", but a queued child-attribution or budget edit can move
        // the SAME goal to budget_limited during the awaits above — the pause
        // is then rejected (budget-limited goals cannot pause) and the
        // suppression branch above was skipped on the stale status. Suppress
        // against the same goal identity; the locked recheck no-ops unless
        // the goal really became budget-limited.
        await suppressWrapupForGoal(goal.goalId);
      }
    } catch (error) {
      log.warn("Failed to auto-pause goal for manual user message", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
      await suppressWrapupForGoal(goal.goalId);
    }
  }

  private async getWorkspaceMetadataForRetry(): Promise<WorkspaceMetadata | undefined> {
    const metadata = await this.aiService.getWorkspaceMetadata(this.workspaceId);
    return metadata?.success ? metadata.data : undefined;
  }

  /**
   * Consent context for a resume that arrived without internal arguments (the
   * renderer's manual Retry): the persisted retry options of the row being
   * replayed — routedProjectConsent seeded at acceptance, the routed compaction
   * policy — and that row's key for the refusal stamp. Mirrors what startup
   * recovery derives. An unreadable tail yields nothing; the request build's
   * own history read then fails the resume.
   */
  private async deriveResumeConsentFromTail(): Promise<
    Result<
      {
        routedProjectConsent?: boolean;
        compactionBaseOptions?: SendMessageOptions;
        userMessageId?: string;
      },
      SendMessageError
    >
  > {
    const history = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    // FAIL CLOSED: the persisted row is the only record of a routed turn's
    // consent obligation, so an unreadable tail refuses the resume instead of
    // replaying the row as an unrouted send.
    if (!history.success) {
      return Err(
        createUnknownSendMessageError(
          `Cannot resume: the workspace history could not be read (${history.error}). Retry.`
        )
      );
    }
    const row = findLastRetryUserMessage(history.data);
    const retry = row?.metadata?.retrySendOptions;
    return Ok({
      routedProjectConsent: retry?.routedProjectConsent === true ? true : undefined,
      compactionBaseOptions: sanitizePersistedCompactionBaseOptions(retry?.compactionBaseOptions),
      userMessageId: row?.id,
    });
  }

  /**
   * Startup crash recovery replays the ORIGINAL interrupted request from
   * persisted retry options / history metadata / workspace buckets. This is
   * request replay, not preference resolution, so it intentionally does not go
   * through resolveAgentAiSettings: these layers reconstruct a specific prior
   * request rather than deriving a fresh choice or promoting new defaults.
   */
  private async deriveStartupAutoRetryRequest(params: {
    partial: MuxMessage | null;
    historyTail: MuxMessage[];
    workspaceMetadata?: WorkspaceMetadata;
  }): Promise<StartupRetrySendOptions | undefined> {
    const lastUserMessage = findLastRetryUserMessage(params.historyTail);
    if (lastUserMessage?.metadata?.contextBudgetRejected) return undefined;

    const lastAssistantMessage =
      params.partial?.role === "assistant"
        ? params.partial
        : params.historyTail.findLast(
            (message): message is MuxMessage & { role: "assistant" } => message.role === "assistant"
          );

    const workspaceMetadata =
      params.workspaceMetadata ?? (await this.getWorkspaceMetadataForRetry());
    if (!workspaceMetadata || workspaceMetadata.parentWorkspaceId != null) return undefined;

    const persistedRetrySendOptions = lastUserMessage?.metadata?.retrySendOptions;
    // The user row's own metadata.goalId is the durable copy (stamped next to
    // `kind`); recover it so resumed streams keep goal-scoped compaction
    // follow-ups (Codex P2 PRRT_kwDOPxxmWM6cIv2E). Chat metadata is unchecked
    // JSON (Codex P2 PRRT_kwDOPxxmWM6cQt3o): a PRESENT-but-invalid goalId must
    // not resume the turn as goal-driven with untrustworthy identity — a later
    // compaction would persist a missing-ID follow-up that bypasses
    // buildGoalRedispatchAdmission. Absent IDs keep legacy unscoped semantics;
    // present-invalid values discard the row's goal attribution entirely.
    const rawPersistedGoalId: unknown = lastUserMessage?.metadata?.goalId;
    const goalAttributionCorrupt =
      rawPersistedGoalId !== undefined && coerceGoalId(rawPersistedGoalId) == null;
    const rowGoalKind =
      coerceGoalSyntheticMessageKind(persistedRetrySendOptions?.goalKind) ??
      coerceGoalSyntheticMessageKind(lastUserMessage?.metadata?.kind);
    // The goal kind also authorizes tools: set_goal is refused on automatic goal
    // turns. Resuming a corrupt-attribution goal row as an ordinary turn would
    // drop that refusal, so fail closed and leave the resume to the user.
    if (goalAttributionCorrupt && rowGoalKind != null) return undefined;
    const persistedGoalKind = goalAttributionCorrupt ? undefined : rowGoalKind;
    const persistedGoalId =
      persistedGoalKind != null ? coerceGoalId(rawPersistedGoalId) : undefined;
    // Unchecked JSON too: an unknown value is dropped rather than replayed.
    const persistedTaskTurnKind =
      coerceTaskTurnKind(persistedRetrySendOptions?.taskTurnKind) ??
      coerceTaskTurnKind(lastUserMessage?.metadata?.taskTurnKind);

    const workspaceAgentIdCandidates = resolvePersistedAgentIdCandidates(workspaceMetadata);
    const workspaceAgentId = workspaceAgentIdCandidates[0] ?? WORKSPACE_DEFAULTS.agentId;
    const persistedAgentId = normalizePersistedAgentCandidate(persistedRetrySendOptions?.agentId);
    const assistantAgentId = normalizePersistedAgentCandidate(
      lastAssistantMessage?.metadata?.agentId
    );
    const baseAgentId = persistedAgentId ?? assistantAgentId ?? workspaceAgentId;
    const agentSettings =
      [baseAgentId, ...workspaceAgentIdCandidates]
        .map((agentId) => workspaceMetadata?.aiSettingsByAgent?.[agentId])
        .find((settings) => settings != null) ?? workspaceMetadata?.aiSettings;
    const compactSettings = workspaceMetadata?.aiSettingsByAgent?.compact;

    const persistedModel = this.normalizeStartupModel(persistedRetrySendOptions?.model);
    const assistantModel = this.normalizeStartupModel(lastAssistantMessage?.metadata?.model);
    const agentSettingsModel = this.normalizeStartupModel(agentSettings?.model);
    // A retry row carrying routed compaction context recorded the CLASS model
    // the turn streamed on, which persistedModel already restores; the
    // sanitized compaction options ride the resume request below.
    const persistedCompactionBaseOptions = sanitizePersistedCompactionBaseOptions(
      persistedRetrySendOptions?.compactionBaseOptions
    );
    const baseModel = persistedModel ?? assistantModel ?? agentSettingsModel ?? DEFAULT_MODEL;

    const persistedThinkingLevel = coerceThinkingLevel(persistedRetrySendOptions?.thinkingLevel);
    const assistantThinkingLevel = coerceThinkingLevel(
      lastAssistantMessage?.metadata?.thinkingLevel
    );
    const agentSettingsThinkingLevel = coerceThinkingLevel(agentSettings?.thinkingLevel);
    const baseThinkingLevel =
      persistedThinkingLevel ?? assistantThinkingLevel ?? agentSettingsThinkingLevel;

    // Pro reasoning mode threads alongside thinkingLevel from the same sources
    // (assistant message metadata does not carry it), so startup retries do not
    // silently downgrade a pro-mode turn to standard.
    const persistedReasoningMode = coerceOpenAIReasoningMode(
      persistedRetrySendOptions?.reasoningMode
    );
    const agentSettingsReasoningMode = coerceOpenAIReasoningMode(agentSettings?.reasoningMode);
    const baseReasoningMode = persistedReasoningMode ?? agentSettingsReasoningMode;
    const baseServiceTier = ServiceTierSchema.safeParse(
      persistedRetrySendOptions?.serviceTier ?? agentSettings?.serviceTier
    ).data;

    const persistedToolPolicy = resolveStartupRetryToolPolicy(
      lastUserMessage,
      params.historyTail,
      persistedRetrySendOptions?.toolPolicy
    );
    const persistedDisableWorkspaceAgents =
      lastUserMessage?.metadata?.disableWorkspaceAgents ??
      persistedRetrySendOptions?.disableWorkspaceAgents;
    const persistedAdditionalSystemInstructions =
      persistedRetrySendOptions?.additionalSystemInstructions;
    const persistedMaxOutputTokens =
      typeof persistedRetrySendOptions?.maxOutputTokens === "number"
        ? persistedRetrySendOptions.maxOutputTokens
        : undefined;
    const persistedProviderOptions = persistedRetrySendOptions?.providerOptions;

    const lastUserMuxMetadata = lastUserMessage?.metadata?.muxMetadata;
    if (isCompactionRequestMetadata(lastUserMuxMetadata)) {
      const compactionModel =
        this.normalizeStartupModel(lastUserMuxMetadata.parsed.model) ?? baseModel;
      const requestedThinkingLevel =
        baseThinkingLevel ?? coerceThinkingLevel(compactSettings?.thinkingLevel) ?? "off";

      const requestedReasoningMode =
        baseReasoningMode ?? coerceOpenAIReasoningMode(compactSettings?.reasoningMode);

      const compactionRequest: StartupRetrySendOptions = {
        model: compactionModel,
        agentId: "compact",
        // No clamp here: the stream setup enforces the thinking policy (with
        // the per-model floor) at request time.
        thinkingLevel: requestedThinkingLevel,
        ...(requestedReasoningMode != null ? { reasoningMode: requestedReasoningMode } : {}),
        serviceTier:
          baseServiceTier ?? ServiceTierSchema.safeParse(compactSettings?.serviceTier).data,
        maxOutputTokens:
          typeof lastUserMuxMetadata.parsed.maxOutputTokens === "number"
            ? lastUserMuxMetadata.parsed.maxOutputTokens
            : persistedMaxOutputTokens,
        toolPolicy: [{ regex_match: ".*", action: "disable" }],
        disableWorkspaceAgents: persistedDisableWorkspaceAgents,
        // Carry the original compaction metadata so the resumed stream still
        // identifies as a compaction request. Without it, resolveCompactionRequest
        // aborts its backward scan at any trailing synthetic row (file-change
        // notice, [CONTINUE] sentinel), activeCompactionRequest stays undefined,
        // and the summary is recorded as a plain assistant response instead of
        // collapsing history at a compaction boundary.
        muxMetadata: lastUserMuxMetadata,
      };

      if (persistedAdditionalSystemInstructions !== undefined) {
        compactionRequest.additionalSystemInstructions = persistedAdditionalSystemInstructions;
      }
      if (persistedProviderOptions) {
        compactionRequest.providerOptions = persistedProviderOptions;
      }
      if (persistedRetrySendOptions?.agentInitiated === true) {
        compactionRequest.agentInitiated = true;
      }
      if (persistedGoalKind != null) {
        compactionRequest.goalKind = persistedGoalKind;
      }
      if (persistedGoalId != null) {
        compactionRequest.goalId = persistedGoalId;
      }
      // A routed turn's on-send compaction request persisted the consent
      // obligation (its retry options seed routedProjectConsent): the resumed
      // compaction reads that turn's project snapshot, possibly on the class
      // model, so recovery re-verifies Project Trust like the turn itself —
      // this branch returns before the shared restoration below.
      if (persistedRetrySendOptions?.routedProjectConsent === true) {
        compactionRequest.routedProjectConsent = true;
      }
      if (persistedCompactionBaseOptions != null) {
        compactionRequest.compactionBaseOptions = persistedCompactionBaseOptions;
      }
      if (persistedTaskTurnKind != null) {
        compactionRequest.taskTurnKind = persistedTaskTurnKind;
      }

      return compactionRequest;
    }

    const workspaceTurnMuxMetadata =
      lastUserMuxMetadata?.type === "workspace-turn-task"
        ? lastUserMuxMetadata
        : persistedRetrySendOptions?.muxMetadata;

    const retryRequest: StartupRetrySendOptions = {
      model: baseModel,
      agentId: baseAgentId,
    };
    if (workspaceTurnMuxMetadata != null) {
      retryRequest.muxMetadata = workspaceTurnMuxMetadata;
    }
    if (baseThinkingLevel) {
      retryRequest.thinkingLevel = baseThinkingLevel;
    }
    if (baseReasoningMode) {
      retryRequest.reasoningMode = baseReasoningMode;
    }
    if (baseServiceTier != null) retryRequest.serviceTier = baseServiceTier;
    if (persistedToolPolicy) {
      retryRequest.toolPolicy = persistedToolPolicy;
    }
    if (persistedAdditionalSystemInstructions !== undefined) {
      retryRequest.additionalSystemInstructions = persistedAdditionalSystemInstructions;
    }
    if (persistedMaxOutputTokens !== undefined) {
      retryRequest.maxOutputTokens = persistedMaxOutputTokens;
    }
    if (persistedProviderOptions) {
      retryRequest.providerOptions = persistedProviderOptions;
    }
    if (persistedGoalKind != null) {
      retryRequest.goalKind = persistedGoalKind;
    }
    if (persistedGoalId != null) {
      retryRequest.goalId = persistedGoalId;
    }
    if (persistedTaskTurnKind != null) {
      retryRequest.taskTurnKind = persistedTaskTurnKind;
    }
    if (typeof persistedDisableWorkspaceAgents === "boolean") {
      retryRequest.disableWorkspaceAgents = persistedDisableWorkspaceAgents;
    }
    // Explicit-agent delegated turns must stay loud across restart recovery: without
    // this, a replay after the agent was removed/disabled would silently run exec.
    // History stores retrySendOptions as an untyped blob, so the persisted value is
    // re-validated against the canonical schema first — a malformed provenance pin
    // must be discarded (lenient replay) rather than failing every recovered attempt
    // with a false mismatch. A valid pin is copied verbatim (keeps expectedScope/
    // expectedSource).
    const persistedStrictAgentResolution =
      SendMessageOptionsSchema.shape.strictAgentResolution.safeParse(
        persistedRetrySendOptions?.strictAgentResolution
      );
    if (
      persistedStrictAgentResolution.success &&
      persistedStrictAgentResolution.data != null &&
      persistedStrictAgentResolution.data !== false
    ) {
      retryRequest.strictAgentResolution = persistedStrictAgentResolution.data;
    }

    if (persistedRetrySendOptions?.agentInitiated === true) {
      retryRequest.agentInitiated = true;
    }

    // Routed turns persist their pre-routing compaction context; restore it so
    // the post-relaunch retry keeps the routed compaction policy instead of
    // force-compacting at the workspace threshold against the routed window.
    if (persistedCompactionBaseOptions != null) {
      retryRequest.compactionBaseOptions = persistedCompactionBaseOptions;
    }

    // Routed project-skill turns re-verify Project Trust on every resumed
    // dispatch (the resume path bypasses the send gates).
    if (persistedRetrySendOptions?.routedProjectConsent === true) {
      retryRequest.routedProjectConsent = true;
    }

    return retryRequest;
  }

  private classifyStartupTail(
    partial: MuxMessage | null,
    history: MuxMessage[]
  ): "interrupted" | "follow-up" | "idle" {
    if (this.hasInterruptedStartupTail(partial, history)) return "interrupted";
    return mayEndInPendingCompactionFollowUp(history) ? "follow-up" : "idle";
  }

  private hasInterruptedStartupTail(partial: MuxMessage | null, history: MuxMessage[]): boolean {
    if (this.isPendingAskUserQuestion(partial)) return false;
    if (partial?.role === "assistant" && !this.isFinishedStartupPartial(partial, history)) {
      return true;
    }
    const last = this.getLastNonSystemHistoryMessage(history);
    return last?.role === "user"
      ? !isVisibleCompletedSubagentReportMessage(last)
      : last?.role === "assistant" &&
          last.metadata?.partial === true &&
          !this.isPendingAskUserQuestion(last);
  }

  private async runStartupRecoveryStep<T>(step: () => T | Promise<T>): Promise<T | undefined> {
    if (this.coordinator.closing) return;
    using _execution = this.coordinator.enterExecution();
    return await step();
  }

  /** A heartbeat turn resumes only while the heartbeat is on (#5610). */
  private startupHeartbeatOutcome(
    retryMetadata: MuxMessageMetadata | undefined
  ): StartupRecoveryOutcome | undefined {
    if (!isHeartbeatTriggerMetadata(retryMetadata)) return undefined;
    // An unreadable config retries the read and never resumes the turn.
    let heartbeatOn: boolean;
    try {
      heartbeatOn = this.isHeartbeatOnOnDisk();
    } catch {
      return "retryable";
    }
    if (heartbeatOn) return undefined;
    this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "heartbeat_disabled" });
    return "completed";
  }

  /**
   * A workspace-turn interrupt writes the turn's handle `interrupted` before it abandons the
   * retry loop or stops the stream: that handle is the Stop's trace on disk. A Stop that lands
   * after this read bumps the retry generation, so the arm refuses.
   */
  private async startupWorkspaceTurnOutcome(
    workspaceTurn: WorkspaceTurnTaskCorrelation | null,
    isCurrent: () => boolean
  ): Promise<StartupRecoveryOutcome | undefined> {
    if (workspaceTurn == null) return undefined;
    let stopped: boolean;
    try {
      stopped = (await this.isWorkspaceTurnStopped?.(workspaceTurn)) === true;
    } catch {
      return "retryable";
    }
    if (!isCurrent()) return "completed";
    if (!stopped) return undefined;
    this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "task_stopped" });
    return "completed";
  }

  private async scheduleStartupAutoRetryIfNeeded(
    workspaceMetadata?: WorkspaceMetadata
  ): Promise<StartupRecoveryOutcome> {
    if (this.coordinator.closing) return "completed";
    using _execution = this.coordinator.enterExecution();
    if (await this.compactionRecoveryBlocked()) return "completed";
    const turn = this.coordinator.turnId;
    const generation = this.retryManager.captureGeneration();
    const isCurrent = () =>
      !this.coordinator.closing && generation() && this.coordinator.isCurrentTurn(turn);
    if (this.coordinator.disposed || this.isBusy() || this.isAiStreaming()) {
      return "deferred";
    }

    const autoRetryEnabled = await this.loadAutoRetryEnabledPreference(isCurrent).catch(
      () => undefined
    );
    if (autoRetryEnabled == null) return "retryable";
    if (!isCurrent()) return "completed";
    // Quarantine repair runs regardless of the auto-retry preference (which
    // loadAutoRetryEnabledPreference just hydrated): the hazard is the next
    // MANUAL send's request including unstamped rejected rows, not automatic
    // replay.
    // Nothing has streamed since a still-present refusal marker, so a key-less
    // marker's turn is the newest retry-eligible row — the identification
    // abandonMatchesCurrentTail below relies on as well.
    await this.repairUnstampedRejectedTurn({ recoverKeylessMarker: {} });
    if (!isCurrent() || !autoRetryEnabled) return "completed";

    const [partial, historyResult] = (await this.readStartupTail()) ?? [];
    if (!isCurrent()) return "completed";
    if (partial === undefined || !historyResult?.success) {
      log.warn("Failed to inspect history for startup auto-retry", {
        workspaceId: this.workspaceId,
        error: historyResult?.success ? undefined : historyResult?.error,
      });
      return "retryable";
    }

    const startupRetryUserMessage = findLastRetryUserMessage(historyResult.data);
    if (startupRetryUserMessage?.metadata?.contextBudgetRejected) return "completed";
    if (!this.hasInterruptedStartupTail(partial, historyResult.data)) return "completed";

    // Pre-stream gate rejections never streamed and must never be replayed:
    // the row-level stamp is atomic with the row itself, so it holds even
    // when the crash landed between the row append and the preference-file
    // abandon write below.
    if (startupRetryUserMessage?.metadata?.preStreamRejected === true) {
      this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "pre_stream_rejected" });
      return "completed";
    }

    // Unrelated peer triggers can be durable before final admission. Their in-memory consent,
    // runtime and lifecycle guards do not survive restart, so require user action rather than
    // replaying an ambiguously admitted request. Keep the selected row (never retry an older one).
    const retryMetadata = startupRetryUserMessage?.metadata?.muxMetadata;
    const isPeerTrigger =
      retryMetadata?.type === "agent-peer-message" ||
      (retryMetadata?.type === "workspace-turn-task" && "agentPeerMessageTrigger" in retryMetadata);
    const peerMetadata = getValidAgentPeerTriggerMeta(
      retryMetadata?.type === "workspace-turn-task"
        ? retryMetadata.agentPeerMessageTrigger
        : retryMetadata
    );
    if (
      isPeerTrigger &&
      (peerMetadata == null || !SAME_TREE_RELATIONSHIPS.has(peerMetadata.relationship))
    ) {
      this.emitRetryEvent({
        type: "auto-retry-abandoned",
        reason: "unrelated_message_requires_user",
      });
      return "completed";
    }

    const triggerOutcome =
      this.startupHeartbeatOutcome(retryMetadata) ??
      (await this.startupWorkspaceTurnOutcome(
        retriedWorkspaceTurn(startupRetryUserMessage),
        isCurrent
      ));
    if (triggerOutcome != null) return triggerOutcome;

    if (this.startupAutoRetryAbandon) {
      const abandonReason = this.startupAutoRetryAbandon.reason;
      const abandonMatchesCurrentTail =
        this.startupAutoRetryAbandon.userMessageId === undefined ||
        this.startupAutoRetryAbandon.userMessageId === startupRetryUserMessage?.id;

      if (
        abandonMatchesCurrentTail &&
        (abandonReason === "pre_stream_rejected" || isStartupAbandonReason(abandonReason))
      ) {
        this.emitRetryEvent({ type: "auto-retry-abandoned", reason: abandonReason });
        return "completed";
      }
    }

    if (!this.lastAutoRetryResumeRequest) {
      const retryRequest = await this.deriveStartupAutoRetryRequest({
        partial,
        historyTail: historyResult.data,
        workspaceMetadata,
      });

      // Derivation reads metadata. A manual successor may have installed its own retry
      // envelope during that await; never overwrite it with this stale disk snapshot.
      if (!isCurrent()) return "completed";
      if (!retryRequest) {
        this.emitRetryEvent({ type: "auto-retry-abandoned", reason: "missing_retry_options" });
        return "completed";
      }

      // compactionBaseOptions is retry-state metadata, not a send option: it
      // must feed the resume state's routed-compaction context, never ride
      // inside the replayed SendMessageOptions themselves.
      const {
        agentInitiated,
        goalKind,
        goalId,
        taskTurnKind,
        compactionBaseOptions,
        routedProjectConsent,
        ...resumeOptions
      } = retryRequest;
      this.setAutoRetryResumeState(
        resumeOptions,
        agentInitiated,
        goalKind,
        goalId,
        taskTurnKind,
        undefined,
        undefined,
        compactionBaseOptions,
        routedProjectConsent,
        // The row this recovery replays — a refused resume stamps it without
        // re-reading the tail.
        startupRetryUserMessage?.id
      );
    }

    // Disk reads above may race with user actions; retry once the current work settles
    // instead of permanently suppressing startup auto-retry for this session.
    if (this.coordinator.disposed || this.isBusy() || this.isAiStreaming()) {
      return "deferred";
    }
    if (this.isWorkspaceArchivedOnDisk()) {
      log.debug("Startup auto-retry skipped: workspace is archived", {
        workspaceId: this.workspaceId,
      });
      return "completed";
    }
    await this.handleStreamFailureForAutoRetry(
      {
        type: "unknown",
        message: "startup_interrupted_stream",
      },
      isCurrent
    );
    return "completed";
  }

  private async waitForStartupReadRetry(
    retryDelayMs: number,
    signal = this.closingSignal
  ): Promise<void> {
    const delayMs = Math.max(0, Math.trunc(retryDelayMs));
    if (delayMs > 0) {
      const runner = this.streamManager.effectRunner;
      const sleeper = runner.runFork(Effect.sleep(delayMs));
      try {
        await raceWithAbortAndTimeout(runner.runPromise(Fiber.await(sleeper)), { signal });
      } finally {
        sleeper.interruptUnsafe();
      }
    }
  }

  private async waitForStartupAutoRetryRerunWindow(retryDelayMs = 0): Promise<void> {
    await this.waitForStartupReadRetry(retryDelayMs);
    while (!this.coordinator.closing) {
      await this.coordinator.waitForUnbusy(this.closingSignal);
      if (this.coordinator.closing || !this.isAiStreaming()) {
        return;
      }

      await new Promise<void>((resolve) => {
        const maybeResolve = (...args: unknown[]) => {
          const [payload] = args;
          if (
            typeof payload === "object" &&
            payload !== null &&
            "workspaceId" in payload &&
            (payload as { workspaceId: unknown }).workspaceId !== this.workspaceId
          ) {
            return;
          }

          if (this.coordinator.closing || !this.isAiStreaming()) {
            cleanup();
            resolve();
          }
        };

        const close = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          this.closingSignal.removeEventListener("abort", close);
          this.aiService.off("stream-end", maybeResolve);
          this.aiService.off("stream-abort", maybeResolve);
          this.aiService.off("error", maybeResolve);
        };

        this.closingSignal.addEventListener("abort", close, { once: true });
        this.aiService.on("stream-end", maybeResolve);
        this.aiService.on("stream-abort", maybeResolve);
        this.aiService.on("error", maybeResolve);

        // Defensive: stream state may have changed between waitForIdle() and listener setup.
        maybeResolve({ workspaceId: this.workspaceId });
      });
    }
  }

  async getStartupRecoveryState(
    timeoutMs = STARTUP_RECOVERY_PROBE_TIMEOUT_MS
  ): Promise<StartupRecoveryState> {
    if (this.closingSignal.aborted) return "blocked";
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.closingSignal, deadline.signal]);
    try {
      // Release admission on timeout, not the original read's physical I/O lease.
      const probe = retryStartupRead(
        () => this.readStartupRecoveryState(signal).catch(() => "blocked" as const),
        (state) => state === "blocked",
        { signal, wait: (delay) => this.waitForStartupReadRetry(delay, signal) }
      );
      const result = await raceWithAbortAndTimeout(probe, {
        signal,
        timeoutMs,
        clock: this.hostClock,
      });
      return result.kind === "ok" ? (result.value ?? "blocked") : "blocked";
    } catch {
      return "blocked";
    } finally {
      deadline.abort();
    }
  }

  private readStartupTail(strictPartial = false) {
    // A rejected read does not cancel its sibling. Keep their lease until both physically settle.
    return this.runStartupRecoveryStep(() =>
      Promise.all([
        this.historyService
          .readPartial(this.workspaceId, { throwOnError: strictPartial })
          .catch(() => undefined),
        this.historyService
          .getLastMessages(this.workspaceId, STARTUP_TAIL_MESSAGE_COUNT)
          .catch(() => null),
      ])
    );
  }

  private async readStartupRecoveryState(signal: AbortSignal): Promise<StartupRecoveryState> {
    // Child startup now uses this probe instead of the root recovery scheduler. A durable
    // Stop remains authoritative here too; uncertain publication must stay retryable.
    const generation = this.compactionStopGeneration;
    const canceled = () =>
      signal.aborted ||
      generation !== this.compactionStopGeneration ||
      this.compactionCancellation.blocksRecovery;
    const cancellation = await this.readCompactionCancellation();
    if (canceled()) return "blocked";
    if (cancellation) return "stopped";
    await this.loadAutoRetryState();
    if (canceled()) return "blocked";
    if (this.autoRetryEnabledPreference === false) return "stopped";
    const [partial, history] = (await this.readStartupTail(true)) ?? [];
    if (canceled() || !history?.success || partial === undefined) return "blocked";
    const abandon = this.startupAutoRetryAbandon;
    if (abandon?.reason === "aborted") {
      // Accepted synthetic guidance is new intent too; snapshots/notices are not.
      const latest = history.data.findLast(
        (message) =>
          shouldUseUserMessageForRetry(message) ||
          (message.role === "user" && message.metadata?.retrySendOptions != null)
      );
      if (!abandon.userMessageId || !latest || latest.id === abandon.userMessageId)
        return "stopped";
    }
    // A question may regain its lost queue, but must never override an applicable Stop.
    if (
      this.isPendingAskUserQuestion(partial) ||
      this.isPendingAskUserQuestion(this.getLastNonSystemHistoryMessage(history.data))
    )
      return "question";
    return this.classifyStartupTail(partial, history.data);
  }

  ensureStartupAutoRetryCheck(): Promise<void> {
    return this.runStartupRecovery();
  }

  async runStartupRecovery(metadata?: WorkspaceMetadata): Promise<void> {
    // TaskService owns child recovery; replaying a stopped child must never restart it.
    metadata ??= await this.getWorkspaceMetadataForRetry();
    if (!metadata || metadata.parentWorkspaceId != null) return;
    // Opening/replaying a side chat must never continue inherited work, including old side chats
    // with resumable partials or compaction follow-ups. Only explicit user send/retry starts it.
    if (metadata.sideChatParentWorkspaceId != null) return;
    // Reuse the bulk startup snapshot throughout retry derivation instead of rescanning all workspaces.
    return this.startupRecovery.run(() => this.scheduleStartupAutoRetryIfNeeded(metadata));
  }

  shouldRetainAfterStartupRecovery(): boolean {
    if (this.coordinator.closing) return false;
    return (
      this.startupRecovery.pending ||
      // A follow-up kept after a read failure waits in this session's retry loop (#5548).
      this.followUpRetryLoop != null ||
      this.isBusy() ||
      this.streamManager.isStreaming(this.workspaceId) ||
      this.hasPendingAutoRetry()
    );
  }

  scheduleStartupRecovery(metadata?: WorkspaceMetadata): void {
    this.runStartupRecovery(metadata).catch((error: unknown) => {
      log.warn("Failed to schedule startup recovery", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    });
  }

  /**
   * A bash call waiting for a sandbox approval: its live event went out before this
   * subscription, so without a replay the reloaded chat shows no card to answer.
   */
  private replayPendingSandboxApprovals(listener: (event: AgentSessionReplayEvent) => void): void {
    for (const event of sandboxApprovalManager.pendingEvents(this.workspaceId)) {
      listener({ workspaceId: this.workspaceId, message: event });
    }
  }

  /** Keeps a waiting task call's latest place for replayParallelSlotWaits, until it stops waiting. */
  private keepParallelSlotWait(event: ParallelSlotWaitEvent): void {
    if (event.wait !== null) this.parallelSlotWaits.set(event.toolCallId, event);
    else this.parallelSlotWaits.delete(event.toolCallId);
  }

  /**
   * Task calls still waiting for a parallel slot: their places changed while no subscription
   * listened (another workspace was open, or a reload), so the card would show a stale place.
   */
  private replayParallelSlotWaits(listener: (event: AgentSessionReplayEvent) => void): void {
    for (const event of this.parallelSlotWaits.values()) {
      listener({ workspaceId: this.workspaceId, message: event });
    }
  }

  /**
   * Bash-only: the side-log records of the replayed messages, as `bridge-call` events marked
   * `replay`. A bridged call has no transcript row, so without them a reloaded chat would lose
   * the todo list those calls wrote, the questions they asked and the files they attached. Never
   * throws: an unreadable side log replays no records.
   */
  private async replayBridgeCalls(
    listener: (event: AgentSessionReplayEvent) => void,
    messageIds: ReadonlySet<string>
  ): Promise<void> {
    if (messageIds.size === 0) return;
    let records: Awaited<ReturnType<typeof readBridgeCalls>>;
    try {
      records = await readBridgeCalls(path.join(this.config.sessionsDir, this.workspaceId));
    } catch (error) {
      log.warn("onChat replay: could not read the bridge call log", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
      return;
    }
    for (const call of records) {
      if (!messageIds.has(call.messageId)) continue;
      const event: BridgeCallEvent = {
        type: "bridge-call",
        workspaceId: this.workspaceId,
        call,
        replay: true,
      };
      listener({ workspaceId: this.workspaceId, message: event });
    }
  }

  private async emitHistoricalEvents(
    listener: (event: AgentSessionReplayEvent) => void,
    mode?: OnChatMode,
    beforeReplayCompletion?: () => void,
    batchReplay = false,
    replayWindow = false
  ): Promise<void> {
    let replayMode: "full" | "since" | "live" = "full";
    let hasOlderHistory: boolean | undefined;
    // Set when a windowed full replay (#4961) was accepted after its older-history check.
    let windowHasOlderHistory = false;
    let serverCursor: OnChatCursor | undefined;
    // Silent since→full downgrades caused full-history re-transfers on nearly every
    // workspace switch-back for months. Keep every downgrade observable: classified
    // reason on the caught-up payload plus a log line with row counts.
    let downgradeReason: OnChatDowngradeReason | undefined;
    let epochRowCount: number | undefined;
    let windowSeed: CaughtUpMessage["windowSeed"];
    let sentRowCount = 0;
    let emittedReplayMessages = false;
    // caught-up is emitted from `finally` so the client never hangs; this flag makes it say
    // whether the history it closes is trustworthy (see CaughtUpMessageSchema).
    let historyReplayFailed = false;
    // Phase timing for the one replay log line (#4504). caught-up goes out only when this method
    // returns, so totalMs is the server's share of the switch-back skeleton window.
    const replayTimer = createOnChatReplayTimer();
    let historyBytesRead = 0;
    let streamReplayed = false;

    // Self-healing: persisted rows can fail the current wire schema (older
    // writers, schema drift, corruption). onChat validates every event it yields
    // and a single invalid row terminates the iterator, which would permanently
    // brick workspace fetch. Skip such rows instead of letting one bad line take
    // down the whole transcript.
    //
    // Also hand over the parse OUTPUT as `wireMessage` so onChat can send it
    // without parsing every replayed row a second time (#4868). The bytes on the
    // wire stay identical: this schema is the wire union's `message` member, and
    // the union's parse output is exactly what oRPC used to send. Other listeners
    // (getFullReplay, subscribeChat) keep receiving the persisted row.
    //
    // Batch mode (#4868): one event per row costs a frame, serialization and dispatch on both
    // ends, so consecutive batchable rows are grouped. Only text-only rows are batched: their size
    // is the text length (free), while tool/file rows are large and sizing them would need a
    // stringify per row. Turned off after the history loop so the partial and every later
    // emission stay single and in order.
    let batchingRows = batchReplay;
    // The rows this replay sent: their side-log records follow them (replayBridgeCalls).
    const replayedMessageIds = new Set<string>();
    let pendingBatch: ChatMuxMessage[] = [];
    let pendingBatchTextLength = 0;
    const flushReplayBatch = (): void => {
      if (pendingBatch.length === 0) return;
      // Detach before emitting: if the listener throws, the finally-block flush must not resend.
      const messages = pendingBatch;
      pendingBatch = [];
      pendingBatchTextLength = 0;
      if (messages.length === 1) {
        // A 1-row batch saves nothing; send the plain row every client already understands.
        listener({ workspaceId: this.workspaceId, message: messages[0], wireMessage: messages[0] });
        return;
      }
      const batch: OnChatEvent = { type: "message-batch", messages };
      listener({ workspaceId: this.workspaceId, message: batch, wireMessage: batch });
    };
    const emitReplayMessage = (message: WorkspaceChatMessage): boolean => {
      const validation = ChatMuxMessageSchema.safeParse(message);
      if (!validation.success) {
        const row = message as { id?: string; metadata?: { historySequence?: number } };
        log.warn("onChat replay: skipping persisted row that fails the wire schema", {
          workspaceId: this.workspaceId,
          messageId: row.id,
          historySequence: row.metadata?.historySequence,
          issue: validation.error.issues[0],
        });
        return false;
      }
      emittedReplayMessages = true;
      replayedMessageIds.add(validation.data.id);
      if (batchingRows) {
        const textLength = getBatchableRowTextLength(validation.data);
        if (textLength !== undefined) {
          if (pendingBatchTextLength + textLength > ONCHAT_REPLAY_BATCH_MAX_TEXT_BYTES) {
            flushReplayBatch();
          }
          pendingBatch.push(validation.data);
          pendingBatchTextLength += textLength;
          if (pendingBatch.length >= ONCHAT_REPLAY_BATCH_MAX_ROWS) flushReplayBatch();
          return true;
        }
        // Keep row order: everything batched before this row goes out first.
        flushReplayBatch();
      }
      listener({ workspaceId: this.workspaceId, message, wireMessage: validation.data });
      return true;
    };

    let replayedTerminalStreamError = false;
    let replayedStreamLifecycle: StreamLifecycleSnapshot | null = null;
    let replayedRuntimeStatus: RuntimeStatusEvent | null = null;
    const emitReplayStatusMessage = (message: WorkspaceChatMessage): void => {
      listener({ workspaceId: this.workspaceId, message });
    };
    const emitCurrentReplayTerminalState = (): void => {
      if (!replayedTerminalStreamError && this.terminalStreamError) {
        replayedTerminalStreamError = true;
        emitReplayStatusMessage({
          ...this.terminalStreamError,
          replay: true,
        });
      }

      const lifecycle = this.getCurrentStreamLifecycleSnapshot();
      if (!this.hasSameStreamLifecycle(replayedStreamLifecycle, lifecycle)) {
        replayedStreamLifecycle = copyStreamLifecycleSnapshot(lifecycle);
        emitReplayStatusMessage({
          type: "stream-lifecycle",
          workspaceId: this.workspaceId,
          ...lifecycle,
        });
      }

      const runtimeStatus = this.preparingRuntimeStatus;
      if (runtimeStatus && !this.hasSameRuntimeStatus(replayedRuntimeStatus, runtimeStatus)) {
        replayedRuntimeStatus = { ...runtimeStatus };
        emitReplayStatusMessage(runtimeStatus);
      }
    };

    const shouldReplayTerminalState = mode?.type !== "live";

    // try/catch/finally guarantees caught-up is always sent, even if replay fails.
    // Without caught-up, the frontend stays in "Loading workspace..." forever.
    try {
      // Reserve the observed engine before history/tokenization awaits or the first
      // lifecycle publication can reenter a manual send. The envelope arrives later.
      const initialStreamInfo = this.streamManager.getStreamInfo(this.workspaceId);
      if (initialStreamInfo) this.coordinator.observeStreamReplay(initialStreamInfo.messageId);
      if (shouldReplayTerminalState) {
        // Rehydrate the current terminal/preparing state immediately so reconnect clients do not
        // regress to transcript heuristics while the rest of replay is still streaming in.
        emitCurrentReplayTerminalState();
      }

      if (mode?.type === "live") {
        replayMode = "live";

        // Live mode still needs stream context when a response is currently active.
        // Replay only stream-start (no historical deltas/tool updates) so clients can
        // attach future live events to the correct message.
        const liveStreamInfo = initialStreamInfo;
        if (liveStreamInfo) {
          const streamLastTimestamp = this.getStreamLastTimestamp(liveStreamInfo);
          await replayTimer.time("streamReplay", () =>
            this.streamManager.replayStream(this.workspaceId, {
              afterTimestamp: streamLastTimestamp,
            })
          );
          streamReplayed = true;

          // Stream can end while replayStream runs; only expose cursor when still active.
          const liveStreamInfoAfterReplay = this.streamManager.getStreamInfo(this.workspaceId);
          if (liveStreamInfoAfterReplay) {
            serverCursor = {
              ...serverCursor,
              stream: {
                messageId: liveStreamInfoAfterReplay.messageId,
                lastTimestamp: this.getStreamLastTimestamp(liveStreamInfoAfterReplay),
              },
            };
          }
        }

        // Re-emit current init state in live mode too. If init finished while the
        // client was disconnected, replaying init-end clears stale "running" UI.
        await replayTimer.time("initReplay", () =>
          this.initStateManager.replayInit(this.workspaceId)
        );

        return;
      }

      // Read partial BEFORE iterating history so we can skip the corresponding
      // placeholder message (which has empty parts). The partial has the real content.
      const streamInfo = initialStreamInfo;
      const partial = await replayTimer.time("partialRead", () =>
        this.historyService.readPartial(this.workspaceId)
      );
      const partialHistorySequence = partial?.metadata?.historySequence;

      // Windowed replay (#4961). What a subscriber that sent `replayWindow: true` receives:
      // - A full replay sends only the newest rows of the active epoch: at most
      //   ONCHAT_REPLAY_WINDOW_MAX_ROWS rows and _MAX_BYTES bytes, a suffix of the full read that
      //   starts at a clean turn start (readProviderHistoryWindow). Everything after the read is
      //   unchanged: the cursor covers the window (oldest = its floor W), and `hasOlderHistory`
      //   is the existing check below W, so it is true whenever older rows exist.
      // - A full replay falls back to today's full replay when the window read fails, is
      //   "not-windowable", or stops short of the epoch start without older rows found by the
      //   check below its floor (legacy rows without a sequence cannot be paged).
      // - A since replay reads only the client's range: the rows from the cursor's floor row
      //   (oldestHistorySequence) to EOF, bounded by readProviderHistorySince (two windows, the
      //   delta after the anchor row one). The since checks below run on that range only: the
      //   anchor row (id + sequence) is in it, its oldest sequence equals the cursor's, and the
      //   fingerprint of its rows before the anchor matches. So an edit or delete in the range
      //   fails a check; rows older than the floor are never read or checked.
      // - Every doubt in since mode downgrades to a fresh windowed full replay (as above), never
      //   to today's full-epoch since read: a range read that fails or is "not-in-range" (a
      //   compaction or reset since, a floor row gone or too far back, a delta over one window, a
      //   duplicated anchor sequence), and every failed since check.
      // Subscribers without the flag take exactly today's path.
      // Persisted rows can predate writer validation. Never coerce malformed
      // sequences into pagination arguments or reconnect cursor anchors.
      const oldestSequenceOf = (rows: readonly MuxMessage[]): number | undefined => {
        let oldest: number | undefined;
        for (const message of rows) {
          const historySequence = message.metadata?.historySequence;
          if (!isNonNegativeInteger(historySequence)) {
            continue;
          }

          if (oldest === undefined || historySequence < oldest) {
            oldest = historySequence;
          }
        }
        return oldest;
      };
      const windowCaps = {
        maxRows: ONCHAT_REPLAY_WINDOW_MAX_ROWS,
        maxBytes: ONCHAT_REPLAY_WINDOW_MAX_BYTES,
      };
      const readReplayWindow = async (): Promise<Result<MuxMessage[]> | undefined> => {
        const window = await replayTimer.time("historyRead", () =>
          this.historyService.getHistoryWindowFromLatestBoundary(this.workspaceId, windowCaps)
        );
        if (!window.success || window.data.kind !== "window") return undefined;
        if (window.data.reachedEpochStart) return Ok(window.data.messages);
        const floor = oldestSequenceOf(window.data.messages);
        if (
          floor === undefined ||
          !(await replayTimer.time("olderHistoryCheck", () =>
            this.historyService.hasHistoryBeforeSequence(this.workspaceId, floor)
          ))
        ) {
          return undefined;
        }
        windowHasOlderHistory = true;
        return Ok(window.data.messages);
      };
      // Load chat history from the latest compaction boundary onward.
      // Older compaction epochs are fetched on demand through workspace.history.loadMore.
      const readFullHistory = () =>
        replayTimer.timeLocked("historyLockWait", "historyRead", (onLockAcquired) =>
          this.historyService.getHistoryFromLatestBoundary(this.workspaceId, {
            onLockAcquired,
            onBytesRead: (bytes) => {
              historyBytesRead += bytes;
            },
          })
        );
      let historyResult: Result<MuxMessage[]> | undefined;
      // True when history is a windowed client's since range, not the active epoch.
      let sinceRange = false;
      if (replayWindow && mode?.type === "since") {
        const floor = mode.cursor.history.oldestHistorySequence;
        const anchor = mode.cursor.history.historySequence;
        const range =
          isNonNegativeInteger(floor) && isNonNegativeInteger(anchor)
            ? await replayTimer.time("historyRead", () =>
                this.historyService.getHistorySinceFromLatestBoundary(
                  this.workspaceId,
                  windowCaps,
                  {
                    floor,
                    anchor,
                  }
                )
              )
            : undefined;
        if (range?.success && range.data.kind === "range") {
          historyResult = Ok(range.data.messages);
          sinceRange = true;
        } else
          downgradeReason = range?.success === false ? "history-read-failed" : "outside-window";
      }
      if (replayWindow && !sinceRange) historyResult = await readReplayWindow();
      historyResult ??= await readFullHistory();

      let sinceHistorySequence: number | undefined;
      let afterTimestamp: number | undefined;

      if (!historyResult.success) {
        historyReplayFailed = true;
        if (mode?.type === "since") downgradeReason = "history-read-failed";
      }

      if (historyResult.success) {
        let history = historyResult.data;
        epochRowCount = history.length;

        // Cursor-based replay: only use incremental mode when all provided cursor segments are valid.
        // A windowed client whose range was not read has already downgraded (downgradeReason).
        const historyCursor =
          mode?.type === "since" && (!replayWindow || sinceRange) ? mode.cursor.history : undefined;
        const streamCursor = mode?.type === "since" ? mode.cursor.stream : undefined;

        let oldestHistorySequence = oldestSequenceOf(history);
        // The fingerprint is a pure function of (history, anchor) and serializes every prior
        // row's parts, so it dominates the since-replay cost on large transcripts. Remember the
        // client-anchor computation: on an unchanged revisit the server cursor anchors at the
        // same newest row and can reuse it instead of hashing the whole epoch twice.
        let anchorFingerprint: { historySequence: number; value: string | undefined } | undefined;

        if (historyCursor) {
          const matchedHistoryCursor = history.find(
            (message) =>
              message.id === historyCursor.messageId &&
              message.metadata?.historySequence === historyCursor.historySequence
          );

          // Incremental history replay is safe only when we can prove no older
          // rows were truncated while disconnected. Require oldestHistorySequence
          // from the client cursor and match it against current server history.
          const oldestHistoryMatches =
            historyCursor.oldestHistorySequence !== undefined &&
            oldestHistorySequence !== undefined &&
            historyCursor.oldestHistorySequence === oldestHistorySequence;

          const hasRowsBeforeCursor =
            oldestHistorySequence !== undefined &&
            historyCursor.historySequence > oldestHistorySequence;

          // Defensively verify rows below the cursor are unchanged. Without this,
          // deleting or rewriting an older row while disconnected could leave stale
          // client state when since-mode append replay skips those older sequences.
          // Async so hashing a large epoch yields instead of blocking the event loop (#4655).
          const priorHistoryFingerprint = await replayTimer.time("fingerprint", () =>
            computePriorHistoryFingerprintAsync(history, historyCursor.historySequence)
          );
          anchorFingerprint = {
            historySequence: historyCursor.historySequence,
            value: priorHistoryFingerprint,
          };
          const priorHistoryMatches =
            !hasRowsBeforeCursor ||
            (historyCursor.priorHistoryFingerprint !== undefined &&
              priorHistoryFingerprint !== undefined &&
              historyCursor.priorHistoryFingerprint === priorHistoryFingerprint);

          if (matchedHistoryCursor && oldestHistoryMatches && priorHistoryMatches) {
            sinceHistorySequence = historyCursor.historySequence;
          } else {
            // Classify by the first failing predicate so downgrades are diagnosable.
            downgradeReason = !matchedHistoryCursor
              ? "cursor-row-missing"
              : !oldestHistoryMatches
                ? "oldest-mismatch"
                : "fingerprint-mismatch";
          }
        }

        if (streamCursor && streamInfo && streamCursor.messageId === streamInfo.messageId) {
          // Stream cursor is advisory: only apply it when the same stream is still active.
          // If the stream ended or rotated while offline, keep since-mode history replay
          // and skip stream filtering by leaving afterTimestamp undefined.
          const streamLastTimestamp = this.getStreamLastTimestamp(streamInfo);

          // Reconnect cursors can be ahead of server stream timestamps (e.g. replay events
          // stamped on the client clock). Clamp to server state so we never skip unseen
          // buffered deltas/tool completions on the next reconnect.
          afterTimestamp = Math.min(streamCursor.lastTimestamp, streamLastTimestamp);
        }

        // Since replay safety is anchored by a valid persisted-history cursor.
        // Stream cursor mismatches must not force a full replay when history is continuous.
        const canReplaySince = mode?.type === "since" && sinceHistorySequence !== undefined;

        if (canReplaySince) {
          replayMode = "since";
        } else {
          sinceHistorySequence = undefined;
          afterTimestamp = undefined;
          if (sinceRange) {
            // A since check failed on the client's range: a fresh windowed full replay.
            const downgrade = (await readReplayWindow()) ?? (await readFullHistory());
            if (!downgrade.success) throw new Error(downgrade.error);
            history = downgrade.data;
            epochRowCount = history.length;
            oldestHistorySequence = oldestSequenceOf(history);
            anchorFingerprint = undefined;
          }
        }

        if (replayMode === "full" && windowHasOlderHistory) {
          // Checked when the window was accepted.
          hasOlderHistory = true;
        } else if (replayMode === "full") {
          if (oldestHistorySequence === undefined) {
            // Empty full replay means there is no older page to request.
            hasOlderHistory = false;
          } else {
            const oldestSequence = oldestHistorySequence;
            hasOlderHistory = await replayTimer.time("olderHistoryCheck", () =>
              this.historyService.hasHistoryBeforeSequence(this.workspaceId, oldestSequence)
            );
          }
        }

        const stopEmitRows = replayTimer.start("emitRows");
        // Yield on large epochs so heartbeats keep firing and pushed rows reach the client
        // while the rest are still being validated (#4506).
        const emitYielder = new EventLoopYielder();
        for (const message of history) {
          if (emitYielder.isDue()) {
            // A batch never waits longer than one emit slice for more rows.
            flushReplayBatch();
            await emitYielder.yield();
          }
          // Skip the placeholder message if we have a partial with the same historySequence.
          // The placeholder has empty parts; the partial has the actual content.
          // Without this, both get loaded and the empty placeholder may be shown as "last message".
          if (
            partialHistorySequence !== undefined &&
            message.metadata?.historySequence === partialHistorySequence
          ) {
            continue;
          }

          // Incremental replay skips strictly older persisted messages.
          // We intentionally keep the cursor-boundary sequence (==) so reconnects can
          // replace an in-flight placeholder with the finalized turn when the stream
          // completed while the client was offline.
          if (sinceHistorySequence !== undefined) {
            const messageHistorySequence = message.metadata?.historySequence;
            if (
              isNonNegativeInteger(messageHistorySequence) &&
              messageHistorySequence < sinceHistorySequence
            ) {
              continue;
            }
          }

          // Add type: "message" for discriminated union (messages from chat.jsonl don't have it)
          if (emitReplayMessage({ ...message, type: "message" })) {
            sentRowCount += 1;
          }
        }
        flushReplayBatch();
        batchingRows = false;
        stopEmitRows();

        for (let index = history.length - 1; index >= 0; index -= 1) {
          const message = history[index];
          const historySequence = message.metadata?.historySequence;
          if (!isNonNegativeInteger(historySequence)) {
            continue;
          }

          const priorHistoryFingerprint =
            anchorFingerprint?.historySequence === historySequence
              ? anchorFingerprint.value
              : await replayTimer.time("fingerprint", () =>
                  computePriorHistoryFingerprintAsync(history, historySequence)
                );

          serverCursor = {
            ...serverCursor,
            history: {
              messageId: message.id,
              historySequence,
              ...(oldestHistorySequence !== undefined ? { oldestHistorySequence } : {}),
              ...(priorHistoryFingerprint !== undefined ? { priorHistoryFingerprint } : {}),
            },
          };
          break;
        }

        if (replayMode === "full" && windowHasOlderHistory) {
          // The window missed the epoch start, so it may miss the last todo_write or
          // review_pane_update too. Send the files the agent reads (both readers return [] on
          // any read error) as the client's baseline (#4961).
          const sessionDir = path.join(this.config.sessionsDir, this.workspaceId);
          const [todos, assistedReview] = await Promise.all([
            readTodosForSessionDir(sessionDir, this.historyService.files),
            readAssistedReviewForSessionDir(sessionDir, this.historyService.files),
          ]);
          windowSeed = { todos, assistedReview };
        }
      }

      const attemptedStreamReplay = streamInfo !== undefined;
      if (streamInfo) {
        await replayTimer.time("streamReplay", () =>
          this.streamManager.replayStream(this.workspaceId, { afterTimestamp })
        );
        streamReplayed = true;
        replayedMessageIds.add(streamInfo.messageId);
      }

      // Re-read stream state after replay. The stream can end while we are
      // replaying history, and caught-up cursor metadata must reflect that
      // latest backend state to avoid phantom active streams in the client.
      const streamInfoAfterReplay = this.streamManager.getStreamInfo(this.workspaceId);
      if (streamInfoAfterReplay) {
        serverCursor = {
          ...serverCursor,
          stream: {
            messageId: streamInfoAfterReplay.messageId,
            lastTimestamp: this.getStreamLastTimestamp(streamInfoAfterReplay),
          },
        };
      } else if (!attemptedStreamReplay && partial) {
        // Only emit disk partial when we did not replay an active stream.
        // If a stream was replayed and then ended, this stale pre-replay partial can
        // duplicate text/tool output when combined with replayed stream events.
        emitReplayMessage({ ...partial, type: "message" });
      }
      await this.replayBridgeCalls(listener, replayedMessageIds);

      // Re-emit current init state for all replay modes. Incremental reconnects can
      // otherwise miss init-end while disconnected and remain stuck in running state.
      await replayTimer.time("initReplay", () =>
        this.initStateManager.replayInit(this.workspaceId)
      );
    } catch (error) {
      log.error("Failed to replay history for workspace", {
        workspaceId: this.workspaceId,
        error,
      });
      historyReplayFailed = true;

      // Keep append/live semantics when we've already emitted incremental payload.
      // Downgrading to full at that point would make the frontend apply replace-mode to
      // a partial replay buffer and temporarily hide older transcript rows.
      if (
        replayMode !== "full" &&
        !emittedReplayMessages &&
        !this.replayPublication.getStore()?.emittedStreamEvents
      ) {
        replayMode = "full";
      }
      if (mode?.type === "since" && replayMode === "full") {
        downgradeReason ??= "history-read-failed";
      }

      // Replay failed, so do not advertise a trustworthy reconnect cursor.
      serverCursor = undefined;
    } finally {
      // A failure mid-loop must not lose or reorder rows already batched: deliver them before
      // the live-event flush, final snapshots and caught-up.
      flushReplayBatch();
      batchingRows = false;
      // Flush overlapping live events before authoritative final snapshots, including on replay failure.
      beforeReplayCompletion?.();
      if (shouldReplayTerminalState) {
        // Replay the latest terminal/preparing state one last time before caught-up in case the
        // stream changed while history was replaying (for example PREPARING -> failed/idle).
        emitCurrentReplayTerminalState();
      }

      // Replay queued-message snapshot before caught-up so reconnect clients can
      // rebuild queue UI state even when history replay errored mid-flight.
      listener({
        workspaceId: this.workspaceId,
        message: this.queuedMessageChangedEvent(),
      });

      // Held input snapshot (see heldInputs): this subscription may be the first one since the
      // refusal, e.g. the user switched back to this workspace or reloaded. Replayed only when
      // non-empty: the renderer resets its held list with the rest of the replayed chat state.
      if (this.heldInputs.length > 0) {
        listener({ workspaceId: this.workspaceId, message: this.heldInputsChangedEvent() });
      }

      this.replayPendingSandboxApprovals(listener);
      this.replayParallelSlotWaits(listener);

      // Rehydrate auto-retry state on reconnect/reload so RetryBarrier keeps showing "Stop"
      // while a backend timer is armed, or the stop reason after auto-retry gave up.
      const retryStatusSnapshot =
        this.retryManager.getScheduledStatusSnapshot() ??
        (this.autoRetryAbandonedStatus ? { ...this.autoRetryAbandonedStatus } : null);
      if (retryStatusSnapshot) {
        listener({
          workspaceId: this.workspaceId,
          message: retryStatusSnapshot,
        });
      }

      // Surface since→full downgrades (and replay shape in general) in logs. Row counts and
      // raw bytes read only — no JSON.stringify byte accounting on this hot path. Logged
      // before caught-up so totalMs is the server's time-to-caught-up for this replay.
      const wasDowngraded = mode?.type === "since" && replayMode === "full";
      logOnChatReplayTiming({
        workspaceId: this.workspaceId,
        requestedMode: mode?.type ?? "full",
        replayMode,
        ...(wasDowngraded && downgradeReason !== undefined ? { downgradeReason } : {}),
        epochRowCount,
        sentRowCount,
        historyBytesRead,
        streamReplayed,
        historyReplayStatus: historyReplayFailed ? "failed" : "complete",
        ...replayTimer.finish(),
      });

      // Send caught-up after ALL historical data (including init events)
      // This signals frontend that replay is complete and future events are real-time
      listener({
        workspaceId: this.workspaceId,
        message: {
          type: "caught-up",
          replay: replayMode,
          historyReplayStatus: historyReplayFailed ? "failed" : "complete",
          ...(wasDowngraded && downgradeReason !== undefined ? { downgradeReason } : {}),
          ...(hasOlderHistory !== undefined ? { hasOlderHistory } : {}),
          ...(windowSeed && !historyReplayFailed ? { windowSeed } : {}),
          cursor: serverCursor,
        },
      });
    }
  }

  async ensureMetadata(args: {
    workspacePath: string;
    projectName?: string;
    runtimeConfig?: RuntimeConfig;
    /**
     * The project path and workspace name a runtime created the workspace under (a Docker
     * container is named after them). Without it, the workspace is a host directory.
     */
    runtimeIdentity?: CliWorkspaceIdentity | null;
    /**
     * `xum run --output-schema`: the run's workspace owes this structured result, so it gets
     * agent_report the way a workflow step does, and its sub-agents do not.
     */
    taskOutputSchema?: Record<string, unknown>;
  }): Promise<void> {
    this.assertNotDisposed("ensureMetadata");
    assert(args, "ensureMetadata requires arguments");
    const { workspacePath, projectName, runtimeConfig, runtimeIdentity, taskOutputSchema } = args;

    assert(typeof workspacePath === "string", "workspacePath must be a string");
    const trimmedWorkspacePath = workspacePath.trim();
    assert(trimmedWorkspacePath.length > 0, "workspacePath must not be empty");

    const normalizedWorkspacePath = path.resolve(trimmedWorkspacePath);
    const existing = await this.aiService.getWorkspaceMetadata(this.workspaceId);

    if (existing.success) {
      // Metadata already exists; use the persisted config entry as the source of truth instead of
      // reconstructing a canonical path, because upgraded SSH workspaces may still live under a
      // legacy remote layout until an operation explicitly seeds that layout back into the runtime.
      const workspace = this.config.findWorkspace(this.workspaceId);
      assert(workspace, `Workspace ${this.workspaceId} is missing its persisted config entry`);
      const expectedPath = path.resolve(workspace.workspacePath);
      assert(
        expectedPath === normalizedWorkspacePath,
        `Existing metadata workspace path mismatch for ${this.workspaceId}: expected ${expectedPath}, got ${normalizedWorkspacePath}`
      );
      return;
    }

    const { projectPath: derivedProjectPath, workspaceName } = cliWorkspaceIdentity(
      normalizedWorkspacePath,
      this.config.srcDir,
      runtimeIdentity
    );
    const derivedProjectName =
      projectName && projectName.trim().length > 0
        ? projectName.trim()
        : PlatformPaths.basename(derivedProjectPath) || "unknown";

    const metadata: FrontendWorkspaceMetadata = {
      id: this.workspaceId,
      name: workspaceName,
      projectName: derivedProjectName,
      projectPath: derivedProjectPath,
      namedWorkspacePath: normalizedWorkspacePath,
      runtimeConfig: runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
      // Undefined without --output-schema: the config entry then has no such field.
      taskOutputSchema,
    };

    // Write metadata directly to config.json (single source of truth)
    await this.config.addWorkspace(derivedProjectPath, metadata);
    // This registration path bypasses WorkspaceService.create/fork and the
    // task-materialization flows, so it must run the same pre-announcement
    // Agent Plugin override sanitization: a preserved checkout can carry a
    // stale canonical `plugin:` enable from a since-removed workspace, which
    // would start a same-name reinstall's default-disabled server on the
    // first CLI send. The callback rolls back the config write on failure.
    const sanitizeError = await this.sanitizeCliWorkspaceRegistration?.({
      workspaceId: this.workspaceId,
      workspacePath: normalizedWorkspacePath,
      runtimeConfig: metadata.runtimeConfig,
    });
    if (sanitizeError !== undefined) {
      throw new Error(`Failed to register workspace: ${sanitizeError}`);
    }
    this.emitMetadata(metadata);
  }

  async sendMessage(
    message: string,
    options?: SendMessageOptions & { fileParts?: FilePart[] },
    internal?: SendMessageInternalOptions
  ): Promise<AgentSessionResult<SendMessageAccepted | undefined>> {
    this.assertNotDisposed("sendMessage");
    if (this.coordinator.closing)
      return Err(createUnknownSendMessageError(SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE));
    if (internal?.preparation)
      return this.prepareMessage(message, options, internal, internal.preparation);
    const acceptanceOrigin = internal?.acceptanceOrigin ?? "manual";
    if (!internal?.readCompactionAdmission) {
      const admission = internal?.recoveryReplacement
        ? Promise.resolve(Ok(internal.recoveryReplacement))
        : this.historyService.captureCompactionReplacement(this.workspaceId, {
            onRepaired: () => this.clearUsageState(),
            replaceUnreadable: acceptanceOrigin === "manual",
          });
      internal = { ...internal, readCompactionAdmission: () => admission };
    }
    // Taken before the first await (prepareMessage's preflight) and held until this send claims
    // PREPARING or exits: an auto-retry whose backoff ends meanwhile defers instead of moving the
    // turn under the send. Only user sends: their acceptance cancels the pending retry anyway.
    const releaseManualPreflight =
      internal?.synthetic !== true && acceptanceOrigin === "manual"
        ? this.beginManualSendPreflight()
        : undefined;
    const attempt: PreparationAttempt = {
      intent: "send",
      acceptanceOrigin,
      compactionAdmissionStale: this.captureCompactionAdmission(acceptanceOrigin),
      owner: internal?.turnReservation,
      expectedTurn: this.coordinator.turnId,
      outcome: "preparing",
      durability: "rollback-eligible",
      queued: internal?.turnReservation != null || internal?.dequeued === true,
      failureNotified: false,
      onFailure: internal?.onAcceptedPreStreamFailure,
      cliReceipt: internal?.cliReceipt,
      releaseManualPreflight,
      sendIdentities: internal?.sendIdentities,
    };
    try {
      return await this.completePreparation(attempt, () =>
        this.prepareMessage(message, options, internal, attempt)
      );
    } finally {
      // Every exit (refusal, throw, Stop, withdrawal, or after the stream) releases it.
      releaseManualPreflight?.();
    }
  }

  /** Mark a user send in preflight (see manualSendsInPreflight). The release is idempotent. */
  private beginManualSendPreflight(): () => void {
    this.manualSendsInPreflight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.manualSendsInPreflight--;
      assert(this.manualSendsInPreflight >= 0, "manual send preflights released more than entered");
    };
  }

  /**
   * A user send this session cannot see as busy yet: in its own preflight, or in WorkspaceService's
   * preflight before it reaches the session.
   */
  private hasManualSendInPreflight(): boolean {
    return this.manualSendsInPreflight > 0 || this.hasExternalManualSendPreflight?.() === true;
  }

  /**
   * A send that a redispatched follow-up's idle rule yields to: a user send in this session's own
   * preflight (a direct sendMessage, e.g. `xum run`, arms no WorkspaceService ticket, #5506), or
   * any send WorkspaceService holds in its preflight.
   */
  private hasFollowUpBlockingSendPreflight(): boolean {
    return this.manualSendsInPreflight > 0 || this.hasExternalSendPreflight?.() === true;
  }

  /** Correlated callbacks settle before publishing idle; teardown joins this whole physical lease. */
  private async completePreparation<T>(
    attempt: PreparationAttempt,
    run: () => Promise<AgentSessionResult<T>>
  ): Promise<AgentSessionResult<T>> {
    using _execution = this.coordinator.enterExecution();
    this.activePreparations++;
    this.activeSendAttempts.add(attempt);
    // Start (not await) the turn's use lease: preparation keeps its synchronous startup, and
    // prepareMessage / streamWithHistory confirm it before they touch the checkout.
    this.beginTurnUseLease();
    try {
      const result = await run();
      if (!result.success) await this.settlePreparationFailure(attempt, result.error);
      else if (attempt.outcome === "preparing" && attempt.durability === "accepted") {
        await this.settlePreparationFailure(
          attempt,
          createUnknownSendMessageError("Accepted stream startup was canceled before streaming.")
        );
      }
      return result;
    } catch (error) {
      await this.settlePreparationFailure(
        attempt,
        createUnknownSendMessageError(getErrorMessage(error))
      );
      throw error;
    } finally {
      // A dispatched cut entry whose attempt resolved without a stream or a failure settlement
      // (withdrawn send, pre-admission early return) also never runs; settle it before idle.
      if (attempt.outcome !== "delivered" && attempt.outcome !== "background") {
        this.recordQueueCutSuccessorPreStreamFailure(attempt);
        await this.settleEvaluatorGoalCharge(attempt);
      }
      try {
        if (this.preparingQueuedInput?.attempt === attempt) {
          // A dequeued manual send can fail even after Send Now refreshes its Stop admission.
          // Restore unpublished input before IDLE lets its successor overwrite the draft.
          if (
            !this.coordinator.closing &&
            attempt.durability === "rollback-eligible" &&
            (attempt.compactionAdmissionStale() ||
              (attempt.failure != null &&
                attempt.inputPublication?.metadata?.historySequence === undefined &&
                this.preparingQueuedInput.read() != null))
          )
            this.restoreQueueToInput();
          if (this.preparingQueuedInput?.attempt === attempt) this.preparingQueuedInput = undefined;
        }
        if (attempt.outcome !== "background" && attempt.owner != null)
          this.coordinator.finishPreparation(attempt.owner);
      } finally {
        // Failed admission may be idle. The resource follows a background transfer and
        // releases only after correlated cleanup or a valid handoff to terminal policy.
        this.releasePreparationEdit(attempt);
        if (attempt.outcome !== "background")
          await attempt.preparedRequest?.[Symbol.asyncDispose]();
        if (
          attempt.outcome !== "background" &&
          attempt.outcome !== "delivered" &&
          attempt.owner != null &&
          this.coordinator.isCurrentTurn(attempt.owner)
        )
          this.drainQueuedMessagesIfIdle();
        this.activePreparations--;
        // Last: a failed attempt's ids moved to held input above, so they stay pending.
        this.activeSendAttempts.delete(attempt);
        // Every pre-stream failure settlement for this attempt ran inside `run` or above, so
        // the callback has no later reader. The attempt itself can outlive the turn: a started
        // stream's request closures capture it, and a finished background command can keep
        // those alive. Dropping the callback cuts that chain to the caller's whole send scope
        // (WorkspaceService's onAcceptedPreStreamFailure, F29 heap snapshot).
        attempt.onFailure = undefined;
        assert(this.activePreparations >= 0, "turn preparations released more than entered");
        // A preparation that failed before the turn left idle never publishes idle again.
        this.releaseTurnUseLeaseIfIdle();
      }
    }
  }

  /** Start taking this session's turn use lease (idempotent while one is held or pending). */
  private beginTurnUseLease(): void {
    // A refusal (or an unexpected lock error) resolves to the error, so a preparation that ends
    // before streamWithHistory confirms the lease leaves no unhandled rejection.
    // The lease comes from the history service's SessionLocks (phase 4), so a test layer can
    // play another backend's mutation gate.
    this.turnUseLease ??= this.historyService.locks
      .useLeasesFor(this.config)
      .hold(this.workspaceId, "turn")
      .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  }

  /**
   * Confirm the turn use lease before the provider may run tools in the checkout. Returns the
   * refusal message when a structural mutation (rename, remove) holds the workspace, or when the
   * lease could not be taken (fail closed).
   */
  private async confirmTurnUseLease(): Promise<string | undefined> {
    this.beginTurnUseLease();
    const holding = this.turnUseLease;
    assert(holding != null, "beginTurnUseLease always leaves a pending or held lease");
    const lease = await holding;
    if (!(lease instanceof Error)) return undefined;
    if (this.turnUseLease === holding) this.turnUseLease = undefined;
    return lease instanceof WorkspaceMutationInProgressError
      ? lease.message
      : `Could not record this turn's use of the workspace: ${lease.message}`;
  }

  /**
   * Release the turn use lease once nothing of the turn remains. Synchronous callers (the idle
   * transition) start the release here: its transition lock is FIFO, so a hold by the next turn
   * queued after it can never be overtaken, and dispose awaits it.
   */
  private releaseTurnUseLeaseIfIdle(): void {
    const lease = this.turnUseLease;
    if (lease == null || this.activePreparations > 0 || this.coordinator.phase !== "idle") return;
    this.turnUseLease = undefined;
    const releasing: Promise<void> = lease
      .then((held) => (held instanceof Error ? undefined : held.release()))
      .catch((error: unknown) => {
        log.warn("Failed to release the workspace turn use lease", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      })
      .finally(() => this.turnUseLeaseReleases.delete(releasing));
    this.turnUseLeaseReleases.add(releasing);
  }

  private releasePreparationEdit(attempt: PreparationAttempt): void {
    const reservation = attempt.editReservation;
    attempt.editReservation = undefined;
    reservation?.[Symbol.dispose]();
  }

  private async settlePreparationFailure(
    attempt: PreparationAttempt,
    error: SendMessageError
  ): Promise<void> {
    if (attempt.failureNotified || (!attempt.queued && attempt.durability !== "accepted")) return;
    attempt.failure ??= error;
    // Evidence for the cut stream's owner precedes the enqueuer's own callback and the idle
    // publication that follows in completePreparation.
    this.recordQueueCutSuccessorPreStreamFailure(attempt);
    while ((attempt.failureAttempts ?? 0) < 2) {
      attempt.failureAttempts = (attempt.failureAttempts ?? 0) + 1;
      try {
        await attempt.onFailure?.(attempt.failure);
        attempt.failureNotified = true;
        return;
      } catch (callbackError) {
        // Retry cleanup without rerunning persistence or terminal policy. Even persistent
        // callback failure must not replace the original error or suppress its retry decision.
        if (attempt.failureAttempts === 2)
          log.error("Preparation failure callback failed", {
            workspaceId: this.workspaceId,
            error: getErrorMessage(callbackError),
          });
      }
    }
  }

  /**
   * Whether a message.send hook applies to this workspace, after loading its lazy hooks.
   * Undefined when the send has no send IDs: only the accepted-send check needs it early, and the
   * hook run loads the hooks itself.
   */
  private async readSendHooksPresent(sendIdentities: SendIdentity[]): Promise<boolean | undefined> {
    if (sendIdentities.length === 0) return undefined;
    return this.aiService.prepareMessageSendHooks?.(this.workspaceId);
  }

  /** The message.send runner, or undefined when the session has none or a load found no hook. */
  private sendHookRunner(
    hooksPresent: boolean | undefined
  ): AgentSessionAIService["runMessageSendHooks"] {
    return hooksPresent === false
      ? undefined
      : this.aiService.runMessageSendHooks?.bind(this.aiService);
  }

  /**
   * Run the message.send prompt hooks once for this message. A compaction request's own text
   * never reaches them, only the user text it carries (see the compaction branch below). A send
   * that already ran them (an on-send compaction follow-up) skips them.
   *
   * Only a send a person made (typed, edited, queued, plan-review feedback) can be blocked.
   * Automatic senders (goals, tasks, wakes, follow-ups) retry a refused send, so a block would
   * loop: their sends run the whole chain, keep the hooks' context and ignore every block.
   */
  private async runPluginSendHooks(
    message: string,
    muxMetadata: unknown,
    internal: SendMessageInternalOptions | undefined,
    acceptanceOrigin: TurnAcceptanceOrigin,
    /**
     * readSendHooksPresent's result: false skips the chain, true skips its reload (Codex
     * PRRT_kwDOPxxmWM6sVlZG: a broken hooks.js must not cost its evaluation timeout twice).
     */
    hooksPresent?: boolean
  ): Promise<
    MessageSendHookOutcome & {
      /** The hooks checked the request's follow-up; its outcome travels with the follow-up. */
      followUpHook?: { context?: PluginHookContextEntry[] };
    }
  > {
    const applied = internal?.pluginSendHooksApplied;
    if (applied != null) {
      return applied.context != null && applied.context.length > 0
        ? { kind: "context", entries: applied.context }
        : { kind: "none" };
    }
    const runMessageSendHooks = this.sendHookRunner(hooksPresent);
    if (runMessageSendHooks == null) return { kind: "none" };
    const canBlock = internal?.synthetic !== true && acceptanceOrigin === "manual";
    // A turn.stop continuation never reaches the hooks (see skipPromptHooks).
    if (internal?.skipPromptHooks === true) return { kind: "none" };
    const run = (text: string) =>
      runMessageSendHooks(
        this.workspaceId,
        {
          text,
          origin: resolveMessageSendOrigin(muxMetadata, internal, acceptanceOrigin),
          canBlock,
        },
        internal?.cancelSignal,
        hooksPresent === true
      );
    if (!isCompactionRequestMetadata(muxMetadata))
      return this.assertSendHookOutcome(await run(message), canBlock);
    // A compaction request's own prompt never reaches the hooks; only its follow-up does, and
    // that run's context travels with the follow-up (withHookedCompactionFollowUp). A send typed
    // behind a queued /compact is its own queued turn, so it runs the hooks itself. A manual
    // request's follow-up is checked here, where a block can still stop the whole send: it later
    // dispatches as an automatic send, which no plugin may block. Automatic requests (mid-stream,
    // idle, heartbeat) carry no user text in their follow-up.
    const followUpText = canBlock ? compactionFollowUpText(muxMetadata) : undefined;
    if (followUpText == null) return { kind: "none" };
    const followUp = this.assertSendHookOutcome(await run(followUpText), canBlock);
    if (followUp.kind === "blocked") return followUp;
    return {
      kind: "none",
      followUpHook: followUp.kind === "context" ? { context: followUp.entries } : {},
    };
  }

  private assertSendHookOutcome(
    outcome: MessageSendHookOutcome,
    canBlock: boolean
  ): MessageSendHookOutcome {
    assert(canBlock || outcome.kind !== "blocked", "a send no plugin may refuse was blocked");
    return outcome;
  }

  private async prepareMessage(
    message: string,
    options: (SendMessageOptions & { fileParts?: FilePart[] }) | undefined,
    internal: SendMessageInternalOptions | undefined,
    attempt: PreparationAttempt
  ): Promise<AgentSessionResult<SendMessageAccepted | undefined>> {
    assert(typeof message === "string", "sendMessage requires a string message");

    const isManualUserMessage = internal?.synthetic !== true;
    const manualReplacement = attempt.acceptanceOrigin === "manual";
    // Queue-dispatched manual sends preserve a gate-rejected prompt as a durable
    // row (the composer already cleared); a redispatched user-authored follow-up
    // opts in the same way (SendMessageInternalOptions.preserveGateRejections).
    const preserveGateRejections =
      (isManualUserMessage && options?.editMessageId == null && attempt.queued) ||
      internal?.preserveGateRejections != null ||
      // Plan-review feedback: the client keeps its drafts, so preserveRejectedManualSend
      // persists nothing for it, but the refusal must still reach the transcript.
      (isManualUserMessage && carriesPlanReviewMetadata(options?.muxMetadata));

    // Idempotent sends: a manual-origin publication stamps its send ids, and its row is
    // irrevocable once written (replacementCommitted below). An automatic send carries only ids
    // its caller supplies (a task launch's brief, see TaskService TaskLaunchStart): its row stays
    // rollback-eligible, and a rollback deletes the id with the row, so a row on disk is still
    // the only acceptance evidence.
    const sendIdentities = internal?.sendIdentities ?? [];
    // A rejected input's record row (preserveRejectedManualSend) is stamped for manual sends only:
    // an automatic caller keeps its rejected input (the launch keeps taskPrompt) and sends it again.
    const rejectedSendIdentities = manualReplacement ? sendIdentities : [];
    // The in-lock decision of the trigger publication (see publishPreparedHistory).
    let sendIdDecision: SendIdDecision | undefined;
    // The trigger publication found every id already on a row: this send has nothing to add.
    let sendAlreadyAccepted = false;
    // The in-lock decision of a rejected input's record row (preserveRejectedManualSend).
    let rejectedSendIdDecision: SendIdDecision | undefined;

    // Single admission-staleness predicate for all three turn-admission gates below.
    const isAdmissionStale = () =>
      attempt.compactionAdmissionStale() ||
      internal?.admissionEpochStale?.() === true ||
      internal?.admissionStale?.() === true ||
      !this.coordinator.isCurrentTurn(attempt.owner ?? attempt.expectedTurn) ||
      this.coordinator.editBlocked(attempt.editReservation?.id);
    // An edit's truncation is irreversible: past it, only the replacement row records the user's
    // input, so shutdown must let that row land (the PREPARING gate then refuses with rows
    // retained and startup recovery resumes the edit) rather than lose both versions.
    let editTailTruncated = false;
    const editTailDelete: EditTailDelete = { sequences: null };
    const shutdownRefusesBeforePersist = (): boolean =>
      this.coordinator.closing && !editTailTruncated;

    const cancelSignal = internal?.cancelSignal;
    const persistedCancelableMessageIds: string[] = [];
    const stagedPrefixes: MuxMessage[] = [];
    let replacementCapture: CompactionReplacementCapture | undefined;
    let automaticReplacement = false;
    let replacementCommitted = false;
    // Prefixes and their trigger publish together against the original Stop frontier. Optional
    // context alone cannot replace Stop; only replacement receipts close the rollback horizon.
    const publishPreparedHistory = async (
      publication:
        | { kind: "prefix"; message: MuxMessage }
        | { kind: "trigger"; messages: MuxMessage[] }
    ): Promise<Result<void>> => {
      const messages = publication.kind === "prefix" ? [publication.message] : publication.messages;
      sendIdDecision = undefined;
      if (publication.kind === "prefix") {
        stagedPrefixes.push(...messages);
        return Ok(undefined);
      }
      const replacesCancellation = manualReplacement || automaticReplacement;
      const batch = [...stagedPrefixes, ...messages];
      attempt.inputPublication = messages.at(-1);
      assert(replacementCapture, "Publication requires its admission capture");
      // Plan-review feedback (direct, or nested in an on-send compaction request) is admitted
      // only while its snapshot and threads are still in history, checked under the history
      // write lock at this append (see createPlanReviewFeedbackPrecondition). The flag is set
      // only by that check, so a refusal is told apart from any other skipped publication.
      const feedbackPrecondition = createPlanReviewFeedbackPrecondition(batch);
      let feedbackDependenciesMissing = false;
      const followUpSummary = internal?.compactionFollowUpSummary;
      let followUpRefusal: "consumed" | "duplicate-summary" | undefined;
      const publishing = this.historyService.acceptCompactionReplacement(
        this.workspaceId,
        replacementCapture,
        {
          kind: "append",
          messages: batch,
          ...(!replacesCancellation ? { preserveCancellation: true as const } : {}),
        },
        {
          isCurrent: () =>
            !isAdmissionStale() && !shutdownRefusesBeforePersist() && !cancelSignal?.aborted,
          ...(feedbackPrecondition !== undefined || followUpSummary !== undefined
            ? {
                admitsFullHistory: (history: MuxMessage[]) => {
                  const followUpState =
                    followUpSummary !== undefined
                      ? checkCompactionFollowUpStillPending(followUpSummary, history)
                      : "pending";
                  followUpRefusal = followUpState === "pending" ? undefined : followUpState;
                  if (followUpRefusal !== undefined) return false;
                  feedbackDependenciesMissing =
                    feedbackPrecondition !== undefined && !feedbackPrecondition(history);
                  return !feedbackDependenciesMissing;
                },
              }
            : {}),
          ...(sendIdentities.length > 0
            ? {
                sendIds: {
                  identities: sendIdentities,
                  onDecision: (decision: SendIdDecision) => {
                    sendIdDecision = decision;
                  },
                },
              }
            : {}),
          onContextResetCommitted: (predecessor, successor) => {
            this.advanceOwnedCompactionAdmission(predecessor, successor, attempt.admissionCapture);
          },
          onCommitted: () => {
            if (replacesCancellation) {
              replacementCommitted = true;
              attempt.durability = manualReplacement ? "durable" : "accepted";
            } else {
              // Ordinary automatic publication only fences the Stop frontier; cancellation still
              // owns rollback until the existing acceptance path closes that horizon.
              persistedCancelableMessageIds.push(...batch.map((row) => row.id));
            }
            return undefined;
          },
        }
      );
      // Unexpected rejection follows Result Err's rollback path; the synchronous receipt
      // still decides whether input is irrevocable. Retirement and observers remain outside.
      const accepted = await publishing.catch((error: unknown) => Err(getErrorMessage(error)));
      if (!accepted.success) return accepted;
      if (accepted.data.kind !== "accepted") {
        // A known send id refuses the append under the publication lock: a row already holds it.
        if (this.settleKnownSendIds(sendIdDecision, attempt)?.success === true) {
          sendAlreadyAccepted = true;
          return Ok(undefined);
        }
        const sendIdRefusal = sendIdRefusalMessage(sendIdDecision);
        if (sendIdRefusal !== undefined) return Err(sendIdRefusal);
        // A canceled ordinary append can now refuse under the publication lock before writing.
        // Its caller still owns cancellation notification and reservation release.
        if (await cancelBeforeAcceptance()) return Ok(undefined);
        return Err(
          followUpRefusal === "consumed"
            ? COMPACTION_FOLLOW_UP_CONSUMED_MESSAGE
            : followUpRefusal === "duplicate-summary"
              ? COMPACTION_FOLLOW_UP_DUPLICATE_SUMMARY_MESSAGE
              : feedbackDependenciesMissing
                ? PLAN_REVIEW_FEEDBACK_STALE_MESSAGE
                : CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE
        );
      }
      if (replacesCancellation) {
        // Retirement takes the same lock; join it only after publication releases that lock.
        const retired = await this.retireCompactionReplacement(
          accepted.data.witness,
          attempt.admissionCapture
        );
        if (automaticReplacement && retired === "superseded")
          return Err(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE);
        if (!manualReplacement) await internal?.onAccepted?.();
      }
      return Ok(undefined);
    };
    // Roll back synthetic snapshots if the invoking user row fails to persist, or
    // later provider requests could consume orphaned context.
    /**
     * Returns whether the rows are verifiably gone. deleteMessages can fail AFTER its atomic
     * rewrite committed, so a reported failure re-reads the durable history before concluding —
     * callers must only treat the send as canceled when deletion actually committed.
     */
    const rollbackPersistedTurnRows = async (): Promise<boolean> => {
      if (replacementCommitted) return false;
      if (persistedCancelableMessageIds.length === 0) return true;
      this.contextController.reset("delete-messages");
      const rollbackResult = await this.historyService.deleteMessages(
        this.workspaceId,
        persistedCancelableMessageIds
      );
      if (rollbackResult.success) return true;
      log.error("Failed to roll back partially persisted turn rows", {
        workspaceId: this.workspaceId,
        error: rollbackResult.error,
      });
      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      return (
        historyResult.success &&
        persistedCancelableMessageIds.every(
          (messageId) => !historyResult.data.some((message) => message.id === messageId)
        )
      );
    };
    const markRowsDurable = (): void => {
      if (attempt.durability !== "rollback-eligible") return;
      attempt.durability = "durable";
    };
    const accept = async (): Promise<void> => {
      if (attempt.durability === "accepted") return;
      await internal?.onAccepted?.();
      attempt.durability = "accepted";
    };
    const refuseBeforeAcceptance = async (
      error: SendMessageError
    ): Promise<AgentSessionResult<SendMessageAccepted | undefined>> => {
      if (attempt.durability === "rollback-eligible" && !(await rollbackPersistedTurnRows()))
        markRowsDurable();
      return Err(error);
    };
    let cancellationHandled = false;
    let cancellationDisabled = false;
    const cancelBeforeAcceptance = async (): Promise<boolean> => {
      if (cancelSignal?.aborted !== true || cancellationDisabled) return false;
      if (cancellationHandled) return true;

      // Delete only this attempt's rows; concurrent non-session history writers survive.
      if (!(await rollbackPersistedTurnRows())) {
        // The wake remains provider-visible, so cancellation must not refund or supersede it.
        cancellationDisabled = true;
        return false;
      }

      cancellationHandled = true;
      attempt.outcome = "canceled";
      await internal?.onCanceled?.(cancelReasonBeforeAcceptance(cancelSignal));
      if (internal?.cancelState != null) {
        internal.cancelState.canceledBeforeAcceptance = true;
      }
      return true;
    };

    const frontier = await (internal?.readCompactionAdmission?.() ??
      Promise.resolve(
        attempt.admissionCapture
          ? Ok(attempt.admissionCapture)
          : Err("Preparation has no original admission frontier.")
      ));
    if (!frontier.success) return Err(createUnknownSendMessageError(frontier.error));
    attempt.admissionCapture = frontier.data;

    // Confirm the turn's use lease before anything below can touch the checkout (@file reads, skill
    // dynamic-context commands, rollover's runtime readiness and workspace path).
    // completePreparation only starts the hold so that its synchronous startup is kept; this await
    // follows the frontier read. A send refused by another backend's rename, removal or archive
    // fails here, before the edit truncation or any publication, like
    // WorkspaceService.sendMessage's in-process refusal. A send the caller already canceled keeps
    // its canceled outcome instead of the refusal.
    const leaseRefusal = await this.confirmTurnUseLease();
    if (await cancelBeforeAcceptance()) {
      return Ok(undefined);
    }
    if (leaseRefusal != null) return Err(createUnknownSendMessageError(leaseRefusal));
    await this.adoptSavedExperiments();

    // Capture before the first automatic gate: a foreign Stop discovered during preparation
    // belongs to a later admission and cannot grant this attempt replacement authority.
    const automaticCapture = manualReplacement
      ? undefined
      : internal?.recoveryReplacement
        ? Ok(internal.recoveryReplacement)
        : frontier;
    if (manualReplacement) {
      await this.readCompactionCancellation("manual");
      const stopAdmission = attempt.queuedStopAdmission;
      const captured = stopAdmission
        ? (() => {
            const capture = stopAdmission.readCapture();
            return capture ? Ok(capture) : Err("The initiating Stop has no publication receipt.");
          })()
        : frontier;
      if (!captured.success) return Err(createUnknownSendMessageError(captured.error));
      replacementCapture = captured.data;
      attempt.admissionCapture = replacementCapture;
    } else if (await this.isAutomaticSendBlocked()) {
      return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
    }
    if (!manualReplacement) {
      const record = await this.readCompactionCancellation();
      if (!automaticCapture?.success)
        return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
      replacementCapture = automaticCapture.data;
      if (record?.version === 2) {
        if (
          replacementCapture.cancellationVersion !== 2 ||
          replacementCapture.nonce !== record.nonce ||
          replacementCapture.generation !== record.settledGeneration
        )
          return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
        automaticReplacement = true;
      }
    }
    if (isAdmissionStale())
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
      );

    // A new prompt starts a new turn for Stop: a person's send, or any other send that runs the
    // message.send hooks (Codex runs UserPromptSubmit for every input but a Stop continuation).
    // An on-send compaction follow-up continues its own send. A continuation that never started
    // (refused before streaming) so leaves no stopHookActive behind for the next turn.
    if (
      attempt.acceptanceOrigin === "manual" ||
      (internal?.skipPromptHooks !== true &&
        internal?.pluginSendHooksApplied == null &&
        !isCompactionRequestMetadata(options?.muxMetadata))
    )
      this.resetStopHookCounts();

    // A client retry of an accepted send (same send ids after a lost response) adds nothing:
    // the accepted row wins over anything the hooks decide.
    const sendIdsAlreadyAccepted = async (): Promise<boolean> => {
      if (sendIdentities.length === 0) return false;
      const known = await this.historyService.decideSendIds(this.workspaceId, sendIdentities);
      return known.success && this.settleKnownSendIds(known.data, attempt)?.success === true;
    };
    // Checked before the hooks run, so their side effects (logs, notifications) do not repeat
    // for such a retry. History is read only when hooks exist, after the lazy hooks loaded.
    const sendHooksPresent = await this.readSendHooksPresent(sendIdentities);
    if (sendHooksPresent === true && (await sendIdsAlreadyAccepted())) {
      return Ok(undefined);
    }

    // Prompt hooks (message.send): before the pricing gate (its rejected-input row), routing,
    // @file snapshots, edit truncation and every history write, so a block leaves history
    // unchanged.
    const pluginSend = await this.runPluginSendHooks(
      message,
      options?.muxMetadata,
      internal,
      attempt.acceptanceOrigin,
      // The load above ran once for this send: the chain does not repeat it.
      sendHooksPresent
    );
    if (await cancelBeforeAcceptance()) {
      return Ok(undefined);
    }
    // The hooks can take seconds: recheck admission before acting on their outcome. A send whose
    // admission went stale meanwhile must get the stale refusal, not a permanent plugin block.
    if (isAdmissionStale())
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
      );
    if (pluginSend.kind === "blocked") {
      // The original send can be accepted while the hooks ran (a retry racing it): its block
      // must not report failure for a message history now holds.
      if (await sendIdsAlreadyAccepted()) return Ok(undefined);
      const blockedError: SendMessageError = {
        type: "plugin_blocked",
        plugin: pluginSend.pluginName,
        reason: pluginSend.reason,
      };
      // A direct send shows the reason in its composer toast and keeps the draft. A queued send
      // has no caller UI, so the reason goes into the transcript (completePreparation restores
      // the queued input to the composer).
      if (attempt.queued) {
        this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(blockedError)));
      }
      return refuseBeforeAcceptance(blockedError);
    }

    // Last-line-of-defence pricing gate: every dispatch path (initial sends,
    // sendQueuedMessages, dispatchPendingFollowUp,
    // post-compaction follow-ups) lands here, so a budgeted goal that became
    // resumable while a queued unpriced-model message waited cannot bypass
    // enforcement. The WorkspaceService-level gate already runs first for
    // initial calls (and prevents persisting bad AI settings), but it cannot
    // catch goal-state changes that happen between queueing and dispatch.
    //
    // When rejecting a manual (user-typed) send, we MUST persist the user's
    // message and surface a stream-error chat event before returning. The
    // queue-dispatch flow in `sendQueuedMessages()` removes the message from
    // the queue before calling us, so a silent `Err` here would drop the
    // user's input without any visible feedback (Codex P1
    // PRRT_kwDOPxxmWM5_s-jo). For synthetic sends (compaction, goal
    // continuation, etc.) the user did not type the message, so we just
    // return Err and let the synthetic caller log/handle it.
    // Resolve per-skill model routing before any gate or mutation below: the
    // pricing gate and PDF preflight must judge the model that will actually
    // stream, and a broken class binding must reject the send BEFORE the edit
    // path truncates history (see the invariant comment on the edit branch).
    // Mirroring the pricing gate: a manual send rejected here is persisted and
    // surfaced as a stream-error — a bare Err would let sendQueuedMessages()
    // drop the user's queued input with no visible feedback.
    const typedMuxMetadata = options?.muxMetadata as MuxMessageMetadata | undefined;
    const inspectedSkill: { package?: ResolvedAgentSkill } = {};
    const skillModelOverride = options
      ? await this.resolveSkillModelClassOverride(typedMuxMetadata, options, inspectedSkill)
      : null;
    // Package reuse for materialization: a routed turn's consent-anchoring
    // package, or the package the resolver already read to inspect an UNBOUND
    // skill's frontmatter — one (possibly remote) SKILL.md read per
    // invocation, not two.
    const preResolvedSkillPackage =
      (skillModelOverride?.kind === "override" ? skillModelOverride.resolvedPackage : undefined) ??
      inspectedSkill.package;
    // Keyed by the invocation's lookup name (bare or `<plugin>:<skill>`): the
    // snapshot refs carry the same string, and a display-named or plugin
    // skill's directory name would not match it.
    const preResolvedSkills =
      preResolvedSkillPackage != null && typedMuxMetadata?.type === "agent-skill"
        ? new Map([[typedMuxMetadata.skillName, preResolvedSkillPackage]])
        : undefined;
    if (await cancelBeforeAcceptance()) {
      return Ok(undefined);
    }
    if (skillModelOverride?.kind === "config-error") {
      const routingError = createUnknownSendMessageError(skillModelOverride.message);
      // Preservation exists for dequeued sends whose composer already cleared —
      // a rejected EDIT must not append the edited text as a new tail turn
      // (the original message is untouched and the browser restores the draft).
      if (preserveGateRejections) {
        // Queue authoring time rides along like the pricing rejection below:
        // without it, a skill queued before a later goal activation reads as
        // post-goal and wrongly pauses the fresh goal (and the unstamped row
        // is misclassified again after restart).
        const persisted = await this.preserveRejectedManualSend(
          message,
          options,
          routingError,
          attempt,
          replacementCapture,
          isAdmissionStale,
          internal?.enqueuedAtMs,
          rejectedSendIdentities,
          (decision) => {
            rejectedSendIdDecision = decision;
          }
        );
        // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
        const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
        if (knownRejected !== undefined) return knownRejected;
        if (persisted) {
          internal?.preserveGateRejections?.onPreserved();
          await this.applyManualUserMessageGoalSafety({
            policy: "pause",
            enqueuedAtMs: internal?.enqueuedAtMs,
          });
        }
      }
      return Err(routingError);
    }
    // The model every downstream gate must validate: the routed class model
    // when routing applies, else the caller's model.
    const effectiveModelForGates = skillModelOverride?.model ?? options?.model;

    if (this.workspaceGoalService) {
      const pricingGate = await this.workspaceGoalService.assertPricedModelForBudgetedGoal(
        this.workspaceId,
        effectiveModelForGates
      );
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }
      if (isAdmissionStale())
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
        );
      if (!pricingGate.success) {
        // Like the class-routing and PDF gates: preservation is for dequeued
        // sends whose composer already cleared — a rejected EDIT (now
        // reachable here via routed skill edits) must not append the edited
        // text as a new tail turn.
        if (preserveGateRejections) {
          const persisted = await this.preserveRejectedManualSend(
            message,
            options,
            pricingGate.error,
            attempt,
            replacementCapture,
            isAdmissionStale,
            internal?.enqueuedAtMs,
            rejectedSendIdentities,
            (decision) => {
              rejectedSendIdDecision = decision;
            }
          );
          // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
          const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
          if (knownRejected !== undefined) return knownRejected;
          // The user has explicitly intervened, so the goal-safety contract
          // for manual sends must still apply on the rejection path: clear any
          // pending acknowledgment gate AND auto-pause an active goal so a
          // pending post-stream-end continuation does not fire as if the user
          // had not interrupted (Codex P1 PRRT_kwDOPxxmWM5_tOFt). Only run the
          // hook when an actionable manual turn was actually present — empty
          // payloads (Codex P2 PRRT_kwDOPxxmWM5_tUsx) would otherwise silently
          // disable goal continuation after a blank submit / invalid payload.
          if (persisted) {
            internal?.preserveGateRejections?.onPreserved();
            await this.applyManualUserMessageGoalSafety({
              policy: "pause",
              enqueuedAtMs: internal?.enqueuedAtMs,
            });
          }
        }
        return Err(pricingGate.error);
      }
    }

    const goalKind =
      internal?.goalKind ??
      (internal?.goalContinuation === true ? GOAL_CONTINUATION_KIND : undefined);
    const taskTurnKind = internal?.taskTurnKind;

    const trimmedMessage = message.trim();
    const fileParts = options?.fileParts;
    const editMessageId = options?.editMessageId;

    const manualGoalInterventionPolicy: GoalInterventionPolicy | undefined = isManualUserMessage
      ? (options?.goalInterventionPolicy ?? "pause")
      : undefined;

    // Edits are implemented as truncate+replace. If the frontend omits fileParts,
    // preserve the original message's attachments.
    // Only search the current compaction epoch — edits of pre-boundary messages are
    // blocked (the frontend only shows post-boundary messages).
    let preservedEditFileParts: MuxFilePart[] | undefined;
    if (editMessageId && fileParts === undefined) {
      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      if (historyResult.success) {
        const targetMessage: MuxMessage | undefined = historyResult.data.find(
          (msg) => msg.id === editMessageId
        );
        const fileParts = targetMessage?.parts.filter(
          (part): part is MuxFilePart => part.type === "file"
        );
        if (fileParts && fileParts.length > 0) {
          preservedEditFileParts = fileParts;
        }
      }
    }

    const hasFiles = (fileParts?.length ?? 0) > 0 || (preservedEditFileParts?.length ?? 0) > 0;

    if (trimmedMessage.length === 0 && !hasFiles) {
      return Err(
        createUnknownSendMessageError(
          "Empty message not allowed. Use interruptStream() to interrupt active streams."
        )
      );
    }

    // Validate model and attachment compatibility before any edit path mutates history.
    // User rationale: an edit send used to truncate first, then fail validation and leave
    // the existing chat visibly cut off at the edit target.
    if (!options?.model || options.model.trim().length === 0) {
      return Err(
        createUnknownSendMessageError("No model specified. Please select a model using /model.")
      );
    }

    options = this.normalizeGatewaySendOptions(options);

    // Validate model string format (must be "provider:model-id")
    if (!isValidModelFormat(options.model)) {
      return Err({
        type: "invalid_model_string",
        message: `Invalid model string format: "${options.model}". Expected "provider:model-id"`,
      });
    }

    const effectiveFileParts =
      preservedEditFileParts && preservedEditFileParts.length > 0
        ? preservedEditFileParts.map((part) => ({
            url: part.url,
            mediaType: part.mediaType,
            filename: part.filename,
          }))
        : fileParts;

    // Defense-in-depth: reject PDFs for models we know don't support them.
    // (Frontend should also block this, but it's easy to bypass via IPC / older clients.)
    // Judge the routed class model when skill routing applies — the
    // workspace model's PDF support is irrelevant to what will stream.
    const pdfIssue = this.findPdfAttachmentIssue(
      skillModelOverride?.model ?? options.model,
      effectiveFileParts
    );
    if (pdfIssue) {
      // Rejections persist + surface like the pricing/routing gates: routable
      // skill sends skip the browser PDF preflight and can arrive here from
      // the queue drain, where a bare Err would silently discard the user's
      // text and attachment (the composer already cleared on queue accept).
      const pdfError = createUnknownSendMessageError(pdfIssue);
      // See the class-routing gate above: preservation is for dequeued
      // sends, never for rejected edits (which would duplicate the turn).
      if (preserveGateRejections) {
        // Same queue-timestamp threading as the routing and pricing gates.
        const persisted = await this.preserveRejectedManualSend(
          message,
          options,
          pdfError,
          attempt,
          replacementCapture,
          isAdmissionStale,
          internal?.enqueuedAtMs,
          rejectedSendIdentities,
          (decision) => {
            rejectedSendIdDecision = decision;
          }
        );
        // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
        const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
        if (knownRejected !== undefined) return knownRejected;
        if (persisted) {
          internal?.preserveGateRejections?.onPreserved();
          await this.applyManualUserMessageGoalSafety({
            policy: "pause",
            enqueuedAtMs: internal?.enqueuedAtMs,
          });
        }
      }
      return Err(pdfError);
    }

    // Validate the actual payload before truncate+replace, including non-PDF attachment shape.
    const additionalParts =
      preservedEditFileParts && preservedEditFileParts.length > 0
        ? preservedEditFileParts
        : fileParts && fileParts.length > 0
          ? fileParts.map((part, index) => {
              assert(
                typeof part.url === "string",
                `file part [${index}] must include url string content (got ${typeof part.url}): ${JSON.stringify(part).slice(0, 200)}`
              );
              assert(
                part.url.startsWith("data:"),
                `file part [${index}] url must be a data URL (got: ${part.url.slice(0, 50)}...)`
              );
              assert(
                typeof part.mediaType === "string" && part.mediaType.trim().length > 0,
                `file part [${index}] must include a mediaType (got ${typeof part.mediaType}): ${JSON.stringify(part).slice(0, 200)}`
              );
              if (part.filename !== undefined) {
                assert(
                  typeof part.filename === "string",
                  `file part [${index}] filename must be a string if present (got ${typeof part.filename}): ${JSON.stringify(part).slice(0, 200)}`
                );
              }
              return {
                type: "file" as const,
                url: part.url,
                mediaType: part.mediaType,
                filename: part.filename,
              };
            })
          : undefined;

    // The shared completion owns the edit reservation: a reentrant PREPARING observer
    // may retire admission back to idle, but queued work must still wait for failure cleanup.

    // Edit turns materialize skill snapshots BEFORE truncation (see below);
    // the persistence section reuses this instead of materializing again.
    let preTruncationSkillSnapshots: {
      messages: MuxMessage[];
      carriesProjectSkillContent: boolean;
      resolvedScopes: Map<string, AgentSkillScope>;
    } | null = null;
    // Whether project-scope skill content rides this routed turn: seeded
    // from the invoked package's scope, widened by materialization (an
    // inline $project-skill ref travels on a globally-invoked routed turn
    // too). The late consent gates key on this.
    let routedTurnCarriesProjectContent =
      skillModelOverride?.kind === "override" &&
      skillModelOverride.resolvedPackage?.package.scope === "project";

    if (editMessageId) {
      if (this.coordinator.editBlocked())
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
        );
      // The UI hides Edit for feedback rows; refuse direct API edits too, before the context
      // reset, the interruption and the truncation can touch anything.
      const feedbackTarget = await this.isPlanReviewFeedbackEditTarget(editMessageId);
      if (!feedbackTarget.success)
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(
            `Cannot edit: history could not be read to check the message (${feedbackTarget.error}). Try again.`
          )
        );
      if (feedbackTarget.data)
        return refuseBeforeAcceptance({
          type: "plan_review_feedback_edit_blocked",
          message: PLAN_REVIEW_FEEDBACK_EDIT_BLOCKED_MESSAGE,
        });
      // Reserve before interrupting: terminal policy can otherwise start queued work
      // while stopStream settles, leaving this edit waiting on the wrong turn.
      attempt.editReservation = this.coordinator.reserve("edit");

      // Fence preflight BEFORE the context reset and the interruption: a turn that started
      // after the client captured its evidence (queued follow-up, goal continuation,
      // background report) has already added rows inside the fenced range, so the atomic
      // check below would refuse the edit — but only after the reset aborted that turn's
      // compactor and prefix-swap state and the interruption discarded the very response the
      // fence protects. The preflight is advisory (read lock only); the truncation
      // re-verifies atomically.
      if (options.historyEditPrecondition) {
        const preflightTarget = await this.getEditTruncateTargetId(editMessageId);
        const preflight = await this.historyService.checkHistoryEditPrecondition(
          this.workspaceId,
          preflightTarget,
          options.historyEditPrecondition
        );
        if (!preflight.success) {
          if (isHistoryEditPreconditionMismatch(preflight.error)) {
            log.info("Edit refused before interruption: history changed since the capture", {
              workspaceId: this.workspaceId,
              editMessageId,
              error: preflight.error,
            });
            return refuseBeforeAcceptance({ type: "history-changed" });
          }
          return Err(createUnknownSendMessageError(preflight.error));
        }
      }
      this.contextController.reset("edit");

      // Ignore our own reservation when deciding whether a turn needs to settle.
      if (this.coordinator.phase !== "idle") {
        // If a turn is still PREPARING/STREAMING, interrupt aggressively — history is about to be
        // truncated.
        //
        // If we're already COMPLETING, do NOT call stopStream(): StreamManager will emit a
        // synthetic stream-abort when no stream is active, which can incorrectly transition us to
        // IDLE while completion cleanup is still in-flight.
        if (this.coordinator.phase !== "completing") {
          // MUST use abandonPartial=true to prevent handleAbort from performing partial compaction
          // with mismatched history (since we're about to truncate it).
          const stopResult = await this.interruptStream({
            abandonPartial: true,
            preserveCompactionIntent: true,
          });
          if (!stopResult.success) {
            log.warn("Failed to interrupt stream before edit", {
              workspaceId: this.workspaceId,
              editMessageId,
              error: stopResult.error,
            });
            return Err(createUnknownSendMessageError(stopResult.error));
          }
        }

        // Editing owns history before its replacement reaches PREPARING. The coordinator
        // invalidates startup synchronously so late completion cannot write across truncation.
        if (!this.coordinator.preemptPreparation()) {
          await this.waitForIdle();
        }

        // Teardown may have started while completion cleanup was settling.
        if (this.coordinator.disposed) {
          return Ok(undefined);
        }
      }

      // Recheck admission after settlement: a context mutation may have already
      // claimed admission or discarded the target before we reserved the edit.
      if (this.coordinator.admissionBlocked || isAdmissionStale()) {
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
        );
      }
      if (this.isStopInProgress()) {
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE)
        );
      }
      if (this.coordinator.closing) {
        return refuseBeforeAcceptance(
          createUnknownSendMessageError(SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE)
        );
      }

      attempt.expectedTurn = this.coordinator.turnId;

      // A fenced edit is verified against persisted rows as they are: the client's view of an
      // unfinished turn (placeholder overlaid with partial.json) is fenced by identity only
      // (see computeHistoryRangeFingerprint), so partial.json is NOT committed here. Committing
      // would delete an errored empty placeholder the client still displays and turn the
      // fence's "newest row" check into a spurious conflict.

      // Provider-selection consent can be revoked while the edit waited for
      // idle above: recheck BEFORE the destructive truncation — rejecting
      // after it would leave a partial edit (deleted tail, no replacement
      // turn) with only the renderer draft restored.
      if (
        skillModelOverride?.kind === "override" &&
        skillModelOverride.resolvedPackage?.package.scope === "project" &&
        !(await this.isRoutedProjectSkillTurnStillTrusted())
      ) {
        return Err(createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE));
      }

      // Materialize skill snapshots BEFORE the destructive truncation: the
      // materialization awaits (skill reads, dynamic context injection) are
      // where mid-send trust revocation and unresolvable-skill errors
      // surface, and any rejection there must land while the edited row and
      // tail still exist. Recent-snapshot dedupe is skipped — it would
      // compare against rows the truncation below is about to delete and
      // wrongly suppress a snapshot the rewritten history needs. The rows
      // are APPENDED later, in the same persistence order as a plain send.
      try {
        preTruncationSkillSnapshots = await this.materializeAgentSkillSnapshots(
          typedMuxMetadata,
          options?.disableWorkspaceAgents,
          // Not a fresh context window: the dedupe is skipped below anyway.
          false,
          preResolvedSkills,
          skillModelOverride?.kind === "override",
          true
        );
      } catch (error) {
        return Err(createUnknownSendMessageError(getErrorMessage(error)));
      }
      if (preTruncationSkillSnapshots?.carriesProjectSkillContent) {
        routedTurnCarriesProjectContent = true;
      }

      // A rejected turn whose durable stamp failed can still be unstamped
      // here: after a restart, startup recovery runs asynchronously and the
      // in-memory quarantine is empty. The truncation below removes rows for
      // good, so the marker/record-gated repair must land first.
      await this.loadAutoRetryEnabledPreference();
      await this.repairUnstampedRejectedTurn();

      // Find the truncation target: the edited message or any immediately-preceding snapshots.
      // (snapshots are persisted immediately before their corresponding user message)
      // Pre-boundary edits are user-confirmed by the composer, so fall back to full-history lookup
      // when the edit target is outside the active context window.
      const truncateTargetId = await this.getEditTruncateTargetId(editMessageId);

      // Last recheck immediately before the destructive truncation: the
      // materialization and truncate-target reads above are awaits, and a
      // rejection AFTER truncation cannot restore the discarded tail. Uses
      // the widened flag (inline project refs discovered by the
      // materialization above included).
      if (
        skillModelOverride?.kind === "override" &&
        routedTurnCarriesProjectContent &&
        !(await this.isRoutedProjectSkillTurnStillTrusted())
      ) {
        return Err(createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE));
      }
      const editCapture = replacementCapture;
      const truncateResult = await this.historyService.truncateAfterMessage(
        this.workspaceId,
        truncateTargetId,
        {
          ...(editCapture
            ? {
                replacement: {
                  capture: editCapture,
                  isCurrent: () => !isAdmissionStale(),
                  // Only this edit's held-lock fence can refresh its original capture.
                  onGenerationAdvanced: (generation) => {
                    replacementCapture = { ...editCapture, generation };
                    attempt.admissionCapture = replacementCapture;
                  },
                },
              }
            : {}),
          // UI edits fence the range they delete with the evidence captured when editing
          // began; the service verifies it atomically with the truncation.
          ...(options.historyEditPrecondition
            ? { precondition: options.historyEditPrecondition }
            : {}),
        }
      );
      if (!truncateResult.success) {
        // A stale fence is a typed, expected refusal: the composer keeps the draft and asks
        // for an explicit review + re-send. Checked before the missing-target leniency so a
        // conflict can never be downgraded to a no-op truncation.
        if (isHistoryEditPreconditionMismatch(truncateResult.error)) {
          log.info("Edit refused: history changed since the client captured its evidence", {
            workspaceId: this.workspaceId,
            editMessageId,
            error: truncateResult.error,
          });
          return refuseBeforeAcceptance({ type: "history-changed" });
        }
        const isMissingEditTarget =
          truncateResult.error.includes("Message with ID") &&
          truncateResult.error.includes("not found in history");
        if (isMissingEditTarget) {
          // This can happen if the frontend is briefly out-of-sync with persisted history
          // (e.g., compaction/truncation completed and removed the message while the UI still
          // shows it as editable). Treat as a no-op truncation so the user can recover.
          log.warn("editMessageId not found in history; proceeding without truncation", {
            workspaceId: this.workspaceId,
            editMessageId,
            error: truncateResult.error,
          });
        } else {
          return Err(createUnknownSendMessageError(truncateResult.error));
        }
      }

      // The edit has rewritten history (or confirmed there was nothing to cut). The cached
      // usage / context-budget state described the old context; any queued content from the
      // previous turn was written in it too — return it to the input so the user can
      // re-evaluate, and start the edit stream with an empty queue. Both deliberately after the
      // fence: a `history-changed` refusal above must leave usage state and the queue exactly
      // as they were (the composer keeps its edit draft and would otherwise drop, or overwrite
      // with the pre-send draft, the restored text, files and reviews).
      this.clearUsageState();
      this.restoreQueueToInput();

      if (truncateResult.success) {
        editTailTruncated = true;
        editTailDelete.sequences = historySequencesOf(truncateResult.data.removedMessages);
      }
    }

    const messageId = createUserMessageId();

    // toolPolicy is properly typed via Zod schema inference
    const typedToolPolicy = options?.toolPolicy;
    // typedMuxMetadata was hoisted above the routing/pricing gates.
    // Plan-review feedback text quotes plan content (repository- or model-written), so nothing
    // may interpret it as a user command: an `@path` token in a quote would otherwise read that
    // workspace file into the request, and the auto-model router would classify quoted text.
    // Only the feedback endpoint (and its deferred compaction follow-up) can carry this metadata;
    // generic sends with it are refused by WorkspaceService.sendMessage.
    const isPlanReviewFeedbackSend = carriesPlanReviewMetadata(typedMuxMetadata);
    const acpPromptId =
      normalizeAcpPromptId(options?.acpPromptId) ?? extractAcpPromptId(typedMuxMetadata);
    const delegatedToolNames =
      normalizeDelegatedToolNames(options?.delegatedToolNames) ??
      extractAcpDelegatedTools(typedMuxMetadata);
    const isCompactionRequest = isCompactionRequestMetadata(typedMuxMetadata);
    if (isCompactionRequest) {
      this.contextController.reset("compaction-request");
    }

    // Internal callers can force Copilot billing attribution for non-user turns
    // (task orchestration, compaction, auto-resume, etc.).
    let agentInitiated = internal?.agentInitiated === true;

    let optionsForStream: ResolvedSendMessageOptions = stripGoalInterventionPolicy({
      ...options,
      ...(acpPromptId != null ? { acpPromptId } : {}),
      ...(delegatedToolNames != null ? { delegatedToolNames } : {}),
    });
    // Strip before anything snapshots these options: retry rows, compaction follow-ups,
    // and resumes must carry the concrete model and never re-classify (or re-bill).
    //
    // A skill class binding (skillModelOverride, resolved at the top of
    // sendMessage) is the user's explicit per-turn choice for the routed
    // dimensions — the class model and the class's own thinking suffix — the
    // same way a model one-shot is (prepareMessagePayload sets
    // autoModelRouting:false for those). Auto must neither re-route nor bill an
    // evaluation for a turn whose model the binding already pinned, and no
    // record is written: a tier badge on a turn that streams on the class
    // model would misattribute the routing.
    const routingDimensions: AutoModelRoutingDimensions =
      skillModelOverride != null
        ? { model: false, thinkingLevel: false }
        : {
            model: optionsForStream.autoModelRouting === true,
            thinkingLevel: optionsForStream.autoThinkingLevel === true,
          };
    delete optionsForStream.autoModelRouting;
    delete optionsForStream.autoThinkingLevel;
    const classifyUserTurn =
      (routingDimensions.model || routingDimensions.thinkingLevel) &&
      !agentInitiated &&
      internal?.synthetic !== true &&
      !isPlanReviewFeedbackSend;
    if (classifyUserTurn && !isCompactionRequest) {
      optionsForStream = await this.resolveAutoModelRouting(
        trimmedMessage,
        optionsForStream,
        routingDimensions,
        cancelSignal,
        attempt
      );
    }
    // A routed record reaches here freshly classified or carried by a compaction follow-up;
    // either way the attachment gate sees the context this request actually runs in. The
    // ungated decision survives for an on-send compaction follow-up, which runs after the
    // boundary and gates itself on dispatch.
    const routedOptions = optionsForStream;
    if (!isCompactionRequest) {
      optionsForStream = await this.gateRoutedModelAgainstAttachments(
        optionsForStream,
        effectiveFileParts
      );
    }
    let modelForStream = optionsForStream.model;

    // Apply the per-skill routing override resolved at the top of sendMessage
    // (before the gates and the edit branch). Applied before the user message
    // is created so startup retries (retrySendOptions) replay the routed
    // model, and before the compaction threshold check so context-limit math
    // uses the model that will actually stream. preRoutingOptions feeds the
    // compaction REQUEST below: a turn routed to a small model must never
    // compact on that small model — the compaction model has to fit the full
    // uncompacted history.
    const preRoutingOptions = optionsForStream;
    let muxMetadataForMessage = typedMuxMetadata;
    // The invocation row's `scope` is CLIENT-stamped, yet the withholding
    // tracker (rowInvokesProjectSkill) reads it durably — a repeated project
    // invocation whose snapshot deduplicated leaves no snapshot row. Persist
    // the AUTHORITATIVE scope of the package the resolver read: a stale or
    // forged non-project scope on a project skill must not let the turn's
    // reply escape withholding after a trust revocation. Inline refs get the
    // same treatment after materialization (withAuthoritativeSkillScopes).
    if (preResolvedSkillPackage != null) {
      muxMetadataForMessage = withAuthoritativeSkillScopes(
        muxMetadataForMessage,
        new Map([
          [preResolvedSkillPackage.package.directoryName, preResolvedSkillPackage.package.scope],
        ])
      );
    }
    let routedThinkingLevel: ThinkingLevel | undefined;
    if (skillModelOverride != null) {
      modelForStream = skillModelOverride.model;
      // Numeric one-shot thinking is model-relative: the frontend resolved
      // options.thinkingLevel against the workspace model before routing was
      // known, so "/+0 /skill" must be re-resolved here to mean the ROUTED
      // model's lowest level, not the workspace model's.
      const reroutedOneShotThinking =
        options.oneShotThinkingIndex != null
          ? resolveThinkingInput(
              options.oneShotThinkingIndex,
              skillModelOverride.model,
              this.getProvidersConfigSafe()
            )
          : undefined;
      // Precedence: explicit numeric one-shot (re-resolved above) > class
      // thinking > ambient options. skipAiSettingsPersistence marks one-shot
      // sends, so a named "/+high /skill" keeps the user's level rather than
      // the class default.
      routedThinkingLevel =
        reroutedOneShotThinking ??
        (skillModelOverride.thinkingLevel != null && options.skipAiSettingsPersistence !== true
          ? skillModelOverride.thinkingLevel
          : undefined);
      optionsForStream = {
        ...optionsForStream,
        model: skillModelOverride.model,
        ...(routedThinkingLevel != null ? { thinkingLevel: routedThinkingLevel } : {}),
      };
      // A compaction follow-up or a resume can carry an Auto routing record
      // decided before the binding re-applied here (the /compact request
      // classifies its follow-up without knowing the follow-up's skill routes;
      // that one evaluation is accepted waste). The binding wins, so the
      // record — whose model is a tier's — would misattribute the streaming
      // model on the badge and the resume path. Drop it.
      delete optionsForStream.autoModelRoutingRecord;
      // The persisted request metadata must advertise the model that will
      // actually stream: the pending-turn label and downstream consumers read
      // requestedModel from the user message.
      if (muxMetadataForMessage != null) {
        muxMetadataForMessage = {
          ...muxMetadataForMessage,
          requestedModel: skillModelOverride.model,
        };
      }
    } else if (options.oneShotThinkingIndex != null) {
      // Unrouted (or no longer routable) send carrying a numeric one-shot: the
      // frontend resolved the index against the model it believed would
      // stream — after a compact-and-retry of a "/+N /skill" turn whose class
      // binding is gone, that can be the previous class model rather than
      // the selected one. The index is model-relative, so it is resolved here
      // against the model that actually streams, routed or not.
      const oneShotThinking = resolveThinkingInput(
        options.oneShotThinkingIndex,
        modelForStream,
        this.getProvidersConfigSafe()
      );
      if (oneShotThinking != null) {
        optionsForStream = { ...optionsForStream, thinkingLevel: oneShotThinking };
      }
    }

    // Takes the routing-aware metadata, so a routed re-stamp (requestedModel) survives.
    const routedMuxMetadata =
      isCompactionRequest &&
      muxMetadataForMessage?.type === "compaction-request" &&
      classifyUserTurn
        ? await this.withAutoRoutedFollowUp(
            muxMetadataForMessage,
            optionsForStream,
            routingDimensions,
            cancelSignal,
            attempt
          )
        : muxMetadataForMessage;
    // A manual /compact whose follow-up the hooks checked: that run's context belongs to the
    // follow-up (the message the model acts on), so it travels there instead of onto this
    // summarization request. Context from texts batched behind the request stays on this row.
    const hookedMuxMetadata =
      pluginSend.followUpHook != null && routedMuxMetadata?.type === "compaction-request"
        ? withHookedCompactionFollowUp(routedMuxMetadata, pluginSend.followUpHook.context)
        : routedMuxMetadata;
    // A /compact follow-up launches its turn exactly when this send does; a flag that arrived in
    // the metadata is dropped.
    const persistedMuxMetadata = withCompactionFollowUpLaunch(
      hookedMuxMetadata,
      launchesTurnOf(internal)
    );

    // Routed sends report the class model and the effective thinking level
    // back to the caller so successful-send telemetry attributes the
    // invocation to what actually streams. The level is whatever the stream
    // will receive (class suffix, re-resolved numeric one-shot, or a named
    // one-shot / ambient level riding through), clamped by the same per-model
    // floor enforcement the stream applies — "/+off /skill" routed onto a
    // floor-medium model reports medium, not off.
    const sendAccepted: SendMessageAccepted | undefined =
      skillModelOverride != null
        ? {
            routedModel: skillModelOverride.model,
            ...(optionsForStream.thinkingLevel != null
              ? {
                  routedThinkingLevel: this.enforceThinkingFloorsForModel(
                    skillModelOverride.model,
                    optionsForStream.thinkingLevel,
                    this.getProvidersConfigSafe()
                  ),
                }
              : {}),
          }
        : undefined;

    // A compaction replacing a routed stream (interruptForCompaction) inherits
    // that stream's consent gate: it reads the same project snapshot, possibly
    // on the class model (routed UP), so it re-verifies trust like the turn
    // and seeds the same obligation into its own retry state and row.
    const inheritedConsentRejection = internal?.inheritedConsentRejection;
    const inheritsRoutedConsent = inheritedConsentRejection != null;

    // Which options a routed turn's compaction (on-send or mid-stream forced)
    // must run with: the compaction request has to read the FULL uncompacted
    // history, so it needs whichever model has the larger usable window.
    // Routing usually shrinks the window (the user's model wins), but a class
    // can also route UP — repeated routed turns can then grow the history past
    // the user's model, and summarizing on it would just context-error again.
    const compactionBaseOptionsForRoutedTurn = ((): SendMessageOptions | undefined => {
      if (skillModelOverride == null) {
        return undefined;
      }
      const providersConfigForWindows = this.getProvidersConfigSafe();
      const userModel = preRoutingOptions.model;
      if (userModel == null) {
        return optionsForStream;
      }
      // Each option set's own OpenAI wire format decides whether the Codex
      // OAuth cap applies to its window: a Chat Completions send with an API
      // key has the full public window, and inferring the OAuth cap here would
      // misjudge which model can compact the history.
      const userLimit = getEffectiveContextLimit(
        userModel,
        this.is1MContextEnabledForModel(userModel, preRoutingOptions, providersConfigForWindows),
        providersConfigForWindows,
        { openaiWireFormat: preRoutingOptions.providerOptions?.openai?.wireFormat }
      );
      const routedLimit = getEffectiveContextLimit(
        skillModelOverride.model,
        this.is1MContextEnabledForModel(
          skillModelOverride.model,
          optionsForStream,
          providersConfigForWindows
        ),
        providersConfigForWindows,
        { openaiWireFormat: optionsForStream.providerOptions?.openai?.wireFormat }
      );
      return (routedLimit ?? 0) > (userLimit ?? 0) ? optionsForStream : preRoutingOptions;
    })();

    const userMessage = createMuxMessage(
      messageId,
      "user",
      message,
      {
        // Record time: wall clock until #7282 moves its consumers to HostClock.
        timestamp: nodeClock.nowMs(),
        toolPolicy: typedToolPolicy,
        disableWorkspaceAgents: options?.disableWorkspaceAgents,
        retrySendOptions: pickStartupRetrySendOptions(
          optionsForStream,
          agentInitiated,
          goalKind,
          taskTurnKind,
          compactionBaseOptionsForRoutedTurn,
          // Durable consent seed (invoked package's scope). Materialization
          // below can widen it for inline project references; it rewrites
          // this row's retry options before the row persists. A compaction
          // replacing a routed stream inherits the obligation.
          routedTurnCarriesProjectContent || inheritsRoutedConsent
        ),
        // Resumes of this turn re-attach the routing record from here (the whitelist above
        // deliberately keeps it out of retrySendOptions).
        ...(optionsForStream.autoModelRoutingRecord != null
          ? { autoModelRouting: optionsForStream.autoModelRoutingRecord }
          : {}),
        muxMetadata: persistedMuxMetadata, // Frontend metadata; requestedModel re-stamped when routing applied
        // A child task's opening prompt from a parent whose context carried
        // project skill content: the child's provenance tracking (routed
        // request scan, memory writes, its report) starts tainted.
        ...(internal?.userRowCarriesProjectSkillContent === true
          ? { carriesProjectSkillContent: true }
          : {}),
        ...(acpPromptId != null ? { acpPromptId } : {}),
        ...(goalKind != null ? { kind: goalKind } : {}),
        // Scope goal-loop rows to their goal so a replaced goal's continuation
        // cannot reactivate its successor during chat-tail reconciliation.
        ...(goalKind != null && internal?.goalId != null ? { goalId: internal.goalId } : {}),
        ...(taskTurnKind != null ? { taskTurnKind } : {}),
        ...launchIdFields(launchesTurnOf(internal), messageId),
        // Persist the queue-entry authoring time so goal-safety reconciliation
        // can re-derive the pre-goal/post-goal distinction after a restart.
        ...(internal?.enqueuedAtMs != null ? { enqueuedAtMs: internal.enqueuedAtMs } : {}),
        // Hook context belongs to this message (Codex adds it to the conversation here), not to
        // the system prompt: a per-send system change would miss the whole cached prefix.
        ...(pluginSend.kind === "context" ? { pluginHookContext: pluginSend.entries } : {}),
        // Auto-resume and other system-generated messages are synthetic + UI-visible
        ...(internal?.synthetic && {
          synthetic: true,
          uiVisible: !typedMuxMetadata?.contextBudgetContinuation,
        }),
      },
      additionalParts
    );

    // Materialize @file mentions from the user message into a snapshot.
    // This ensures prompt-cache stability: we read files once and persist the content,
    // so subsequent turns don't re-read (which would change the prompt prefix if files changed).
    // File changes after this point are surfaced via <system-file-update> notices instead.
    const snapshotResult = await this.materializeFileAtMentionsSnapshot(trimmedMessage, {
      isPlanReviewFeedbackSend,
      agentInitiated,
    });

    if (await cancelBeforeAcceptance()) {
      return Ok(undefined);
    }

    // Check compaction threshold BEFORE persisting the user message.
    // Skill snapshots are materialized AFTER this decision (below): when on-send
    // compaction defers the turn, the follow-up re-enters sendMessage with the same
    // skill metadata and materializes then. Materializing before the decision would
    // run twice — executing dynamic context directives (side effects!) once for a
    // snapshot that is immediately discarded.
    // Persisting snapshots too early can also bloat the compaction request context
    // and make compaction itself fail near the context limit.
    // If on-send compaction is needed, we skip persisting the user's message now — it becomes
    // the follow-up content sent after compaction completes. This avoids duplicating the user
    // turn in model context (the compaction would otherwise summarize a transcript that already
    // contains the new prompt, then replay it again post-compaction).
    let autoCompactionMessage: MuxMessage | null = null;
    const tokenBudgetActive = this.contextController.isTokenBudgetActive(optionsForStream);
    if (!tokenBudgetActive) this.contextController.dropPendingRollover();
    // Await rejection at each return so the execution lease owns persistence and goal safety.
    const rejectBudgetSend = async (error: SendMessageError) => {
      if (isManualUserMessage) {
        const actionable = await this.preserveRejectedManualSend(
          message,
          options,
          error,
          attempt,
          replacementCapture,
          isAdmissionStale,
          internal?.enqueuedAtMs,
          rejectedSendIdentities,
          (decision) => {
            rejectedSendIdDecision = decision;
          }
        );
        const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
        if (knownRejected !== undefined) return knownRejected;
        // Rejection does not cancel the user's intervention; match the pricing gate's safety.
        if (actionable) {
          await this.applyManualUserMessageGoalSafety({
            policy: "pause",
            enqueuedAtMs: internal?.enqueuedAtMs,
          });
        }
      } else {
        this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(error)));
      }
      return Err(error);
    };
    let contextBudgetPrefix: MuxMessage[] = [];
    let carriedSkills: MuxMessage[] = [];
    let requestAssemblySnapshot: RequestAssemblySnapshot | undefined;
    if (tokenBudgetActive && !editMessageId) {
      // A stopped turn's partial belongs to the old window, never after its reset.
      const committed = await this.historyService.commitPartial(this.workspaceId);
      if (!committed.success) return Err(createUnknownSendMessageError(committed.error));
      await this.seedUsageStateFromHistory();
      const prepared = await this.contextController.prepareContextBudgetSend(
        userMessage,
        optionsForStream
      );
      if (!prepared.success) return await rejectBudgetSend(prepared.error);
      contextBudgetPrefix = prepared.data.prefix;
      carriedSkills = prepared.data.carriedSkills;
      requestAssemblySnapshot = prepared.data.requestAssemblySnapshot;
    }
    const contextRollover =
      contextBudgetPrefix[0]?.metadata?.muxMetadata?.type === "context-window-rollover";
    // Pre-turn rows cannot ride the on-send compaction follow-up (its durable
    // metadata carries only text + send options), and compacting a payload row
    // away would dangle the trigger's message-ID reference. Agent messages are
    // small and bounded, so skip on-send compaction for them; mid-stream
    // forcing still protects the context limit.
    // Consent recheck before the on-send compaction request and the turn's
    // snapshots are published: the queue wait and preflights sit between the
    // routing gate and this point. Nothing of this turn is persisted yet —
    // prefixes publish with their trigger — so a refusal is a plain
    // pre-acceptance Err; published later, a routed compaction request would
    // commit irrevocably and startup recovery would resume it, dispatching a
    // prompt whose send was reported failed. Runs the same dequeued-send
    // preservation as the routing/pricing/PDF gates: the
    // materialization-internal throw below surfaces as a bare Err, which would
    // silently drop a queued prompt whose composer already cleared. Edit turns
    // are exempt: their consent was checked (and their snapshots materialized)
    // BEFORE the destructive truncation, and a rejection here would land after
    // it.
    if (
      options?.editMessageId == null &&
      skillModelOverride?.kind === "override" &&
      routedTurnCarriesProjectContent &&
      !(await this.isRoutedProjectSkillTurnStillTrusted())
    ) {
      const trustError = createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
      if (preserveGateRejections) {
        const persisted = await this.preserveRejectedManualSend(
          message,
          options,
          trustError,
          attempt,
          replacementCapture,
          isAdmissionStale,
          internal?.enqueuedAtMs,
          rejectedSendIdentities,
          (decision) => {
            rejectedSendIdDecision = decision;
          }
        );
        // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
        const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
        if (knownRejected !== undefined) return knownRejected;
        if (persisted) {
          internal?.preserveGateRejections?.onPreserved();
          await this.applyManualUserMessageGoalSafety({
            policy: "pause",
            enqueuedAtMs: internal?.enqueuedAtMs,
          });
        }
      }
      return refuseBeforeAcceptance(trustError);
    }

    const hasPreTurnMessages = (internal?.preTurnMessages?.length ?? 0) > 0;
    // Any real user turn, edits included, re-arms auto-compaction after one that brought no
    // relief (#4421). Compaction follow-ups, guidance and wakes are synthetic or agent-initiated.
    if (!agentInitiated && internal?.synthetic !== true && !isCompactionRequest) {
      this.contextController.noteUserTurn();
    }
    if (
      !tokenBudgetActive &&
      !isCompactionRequest &&
      !editMessageId &&
      !hasPreTurnMessages &&
      internal?.skipOnSendCompaction !== true
    ) {
      // Seed usage state from persisted history on the first send after restart
      // so the compaction monitor can detect context limits even before any live
      // stream events have populated lastUsageState.
      await this.seedUsageStateFromHistory();
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }

      // The recorded usage excludes the pending turn, and a routed window can
      // be far smaller than the workspace model's: size what this send adds
      // — the prompt, the invoked skill's body (bounded like its snapshot)
      // and text attachments — against the routed window before deciding
      // compaction is unnecessary, or the routed invocation fails with a
      // context error instead of taking the compaction path. Inline skill
      // references materialize after this decision and media attachments are
      // priced per image/page, not by bytes; both stay under the headroom.
      const routedPendingPercent =
        skillModelOverride?.kind === "override"
          ? this.estimateRoutedPendingSendPercent({
              message,
              skillBody: skillModelOverride.resolvedPackage?.package.body,
              // Inline $skill references materialize a snapshot each (bodies
              // unknown until then); count every one at the snapshot cap.
              inlineSkillRefCount: extractAgentSkillRefs(typedMuxMetadata).filter(
                (ref) => ref.source !== "slash"
              ).length,
              fileParts: effectiveFileParts,
              // The @file snapshot is already built (exact size); MCP prompt
              // snapshots materialize after this decision and their reference
              // list is uncapped, so each is priced at the prompt text cap.
              fileSnapshotChars:
                snapshotResult?.snapshotMessage.parts.reduce(
                  (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
                  0
                ) ?? 0,
              mcpPromptRefCount: dedupeMcpPromptRefs(
                sanitizeMcpPromptRefs(typedMuxMetadata?.mcpPromptRefs)
              ).length,
              model: modelForStream,
              use1MContext: this.is1MContextEnabledForModel(
                modelForStream,
                optionsForStream,
                this.getProvidersConfigSafe()
              ),
              providersConfig: this.getProvidersConfigSafe(),
              openaiWireFormat: optionsForStream.providerOptions?.openai?.wireFormat,
            })
          : 0;
      const preparation = await this.contextController.beforeSend({
        messageText: message,
        options: optionsForStream,
        modelForStream,
        fileParts: effectiveFileParts,
        agentInitiated,
        goalKind,
        goalId: internal?.goalId,
        taskTurnKind,
        launchesTurn: launchesTurnOf(internal),
        muxMetadata: typedMuxMetadata,
        // Pre-routing options/model: the deferred follow-up re-enters
        // sendMessage with the same skill metadata and re-resolves routing at
        // dispatch time. Persisting the routed model here would pin a stale
        // decision — if the binding is gone by dispatch, the user's prompt
        // would stream on the routed model with no routing decision behind it.
        followUpOptions: preRoutingOptions,
        ...(skillModelOverride != null
          ? {
              routed: {
                pendingPercent: routedPendingPercent,
                // The compaction request must run on the model able to read the
                // full history — usually the user's pre-routing model, or the
                // routed model when the class routes UP to a larger window. The
                // deferred follow-up re-enters sendMessage with the same skill
                // metadata and re-routes itself either way.
                compactionBaseOptions: compactionBaseOptionsForRoutedTurn ?? preRoutingOptions,
              },
            }
          : {}),
        // Pre-gate decision: the follow-up re-gates against the post-compaction context.
        autoModelRouting: routedOptions.autoModelRoutingRecord,
        // `message` already ran the prompt hooks: the follow-up must not run them again.
        pluginSendHooksApplied: true,
        pluginHookContext: pluginSend.kind === "context" ? pluginSend.entries : undefined,
        replacement: manualReplacement || automaticReplacement,
        cancelBeforeAcceptance,
      });
      if (preparation.kind === "cancelled") return Ok(undefined);
      if (preparation.kind === "compact-first") {
        // The compaction row below would carry this send's ids, but its input is only a follow-up
        // dispatched later without them. For a manual send the row stands for that input. An
        // automatic caller that supplies ids (a task launch's brief) reads the row as "my input
        // reached history", so it must skip on-send compaction instead (skipOnSendCompaction).
        assert(
          manualReplacement || sendIdentities.length === 0,
          "an automatic send with send ids must skip on-send compaction"
        );
        const autoCompactionRequest = preparation.request;
        // The pricing gate above validated the ROUTED model, but the
        // compaction request may inherit the pre-routing ambient model (the
        // larger-window pick): for a budgeted goal that model must be priced
        // too, or the compaction stream's cost cannot be enforced against
        // the budget.
        if (this.workspaceGoalService) {
          const compactionPricingGate =
            await this.workspaceGoalService.assertPricedModelForBudgetedGoal(
              this.workspaceId,
              autoCompactionRequest.sendOptions.model
            );
          if (!compactionPricingGate.success) {
            if (preserveGateRejections) {
              const persisted = await this.preserveRejectedManualSend(
                message,
                options,
                compactionPricingGate.error,
                attempt,
                replacementCapture,
                isAdmissionStale,
                internal?.enqueuedAtMs,
                rejectedSendIdentities,
                (decision) => {
                  rejectedSendIdDecision = decision;
                }
              );
              // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
              const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
              if (knownRejected !== undefined) return knownRejected;
              if (persisted) {
                internal?.preserveGateRejections?.onPreserved();
                await this.applyManualUserMessageGoalSafety({
                  policy: "pause",
                  enqueuedAtMs: internal?.enqueuedAtMs,
                });
              }
            }
            return Err(compactionPricingGate.error);
          }
        }
        autoCompactionMessage = createMuxMessage(
          createUserMessageId(),
          "user",
          autoCompactionRequest.messageText,
          {
            // Record time: wall clock until #7282 moves its consumers to HostClock.
            timestamp: nodeClock.nowMs(),
            toolPolicy: autoCompactionRequest.sendOptions.toolPolicy,
            disableWorkspaceAgents: optionsForStream.disableWorkspaceAgents,
            retrySendOptions: pickStartupRetrySendOptions(
              autoCompactionRequest.sendOptions,
              autoCompactionRequest.agentInitiated,
              undefined,
              undefined,
              // Routed-origin marker: a resume of this row (startup, manual
              // Retry) reconstructs the compaction from the row alone, and
              // arms its consent gate only for rows marked routed — the flag
              // below, OR this compaction context. A routed GLOBAL skill's
              // compaction has no obligation of its own, yet the history it
              // summarizes can carry earlier project-skill content that only
              // the request scan detects, so every routed compaction row
              // carries the context.
              skillModelOverride?.kind === "override"
                ? compactionBaseOptionsForRoutedTurn
                : undefined,
              // A routed turn's compaction may run on the class model (routed
              // UP) with the project snapshot in its history: startup recovery
              // of this row re-verifies Project Trust like the turn itself.
              (skillModelOverride?.kind === "override" && routedTurnCarriesProjectContent) ||
                inheritsRoutedConsent
            ),
            muxMetadata: autoCompactionRequest.metadata,
            synthetic: true,
            uiVisible: true,
          }
        );

        if (this.coordinator.admissionBlocked || isAdmissionStale())
          return refuseBeforeAcceptance(
            createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
          );
        if (this.coordinator.closing)
          return refuseBeforeAcceptance(
            createUnknownSendMessageError(SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE)
          );

        // Persist compaction request (NOT the user message — it's the follow-up)
        const appendCompactionResult = await publishPreparedHistory({
          kind: "trigger",
          messages: [autoCompactionMessage],
        });
        if (!appendCompactionResult.success) {
          return Err(createUnknownSendMessageError(appendCompactionResult.error));
        }
        if (sendAlreadyAccepted) return Ok(undefined);
        if (await cancelBeforeAcceptance()) {
          return Ok(undefined);
        }

        this.emitChatEvent({
          type: "auto-compaction-triggered",
          reason: "on-send",
          usagePercent: preparation.usagePercent,
        });

        modelForStream = autoCompactionRequest.sendOptions.model;
        optionsForStream = stripGoalInterventionPolicy({
          ...autoCompactionRequest.sendOptions,
          muxMetadata: autoCompactionRequest.metadata,
        });
        agentInitiated = autoCompactionRequest.agentInitiated;
      }
    }

    // r41: reject before persisting the turn's rows when a context-discarding
    // mutation is in flight or completed after this send entered — otherwise
    // rows composed against the discarded context (snapshots, agent message
    // payloads, the user row) land in the fresh transcript even though the
    // PREPARING gate below refuses the turn. Still pre-acceptance here, so a
    // plain Err keeps cancellation/rollback contracts clean. Mutations also
    // refuse while sends are in preflight (r42), so rows can no longer land
    // after a mutation commits; this check and the PREPARING gate remain
    // backstops for entry-accounting bypasses.
    if (this.coordinator.admissionBlocked || isAdmissionStale()) {
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
      );
    }
    // Stop-cascade barrier: a send that passed WorkspaceService's entry check during preflight
    // must still not become an admitted turn while the workspace's stop latch is held.
    if (this.isStopInProgress()) {
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE)
      );
    }
    // Still pre-persist: a row appended now would read as a dispatched turn on the next startup
    // while streamWithHistory's own latch check keeps its stream from ever running.
    if (shutdownRefusesBeforePersist()) {
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE)
      );
    }

    // Persist snapshots only when this turn will be sent immediately.
    // On on-send compaction paths, snapshots are deferred with the follow-up turn.
    const shouldPersistTurnSnapshots = autoCompactionMessage === null;

    // On-send compaction DEFERS the skill: the invocation has not dispatched
    // (its persisted follow-up re-enters sendMessage and re-resolves routing
    // after compaction — mapping, trust, and availability may all differ by
    // then), so reporting a model now would attribute a dispatch that never
    // happened, on a model that may not be the one that streams. Report the
    // deferral like a queued send — for EVERY skill send, routed or not — and
    // let dispatchPendingFollowUp attribute the turn when it actually
    // streams (the renderer suppresses its own capture on { queued: true }).
    const sendAcceptedFinal: SendMessageAccepted | undefined =
      autoCompactionMessage !== null && typedMuxMetadata?.type === "agent-skill"
        ? { queued: true }
        : sendAccepted;

    let skillSnapshotMessages: MuxMessage[] = [];
    let mcpPromptSnapshotMessages: MuxMessage[] = [];
    if (shouldPersistTurnSnapshots) {
      try {
        const skillMaterialization =
          preTruncationSkillSnapshots ??
          (await this.materializeAgentSkillSnapshots(
            typedMuxMetadata,
            options?.disableWorkspaceAgents,
            contextRollover,
            preResolvedSkills,
            skillModelOverride?.kind === "override"
          ));
        skillSnapshotMessages = skillMaterialization.messages;
        if (userMessage.metadata != null) {
          userMessage.metadata.muxMetadata = withAuthoritativeSkillScopes(
            userMessage.metadata.muxMetadata,
            skillMaterialization.resolvedScopes
          );
        }
        if (skillMaterialization.carriesProjectSkillContent) {
          routedTurnCarriesProjectContent = true;
          // The user row's durable consent seed was computed from the invoked
          // package's scope. The row persists below, and startup recovery and
          // manual Retry read the obligation FROM it (the in-memory resume
          // state dies with the process), so it must carry the widened value:
          // otherwise a crash after acceptance and a later trust revocation
          // would replay the persisted project snapshot on the class model
          // with no consent gate armed.
          if (userMessage.metadata != null) {
            userMessage.metadata.retrySendOptions = pickStartupRetrySendOptions(
              optionsForStream,
              agentInitiated,
              goalKind,
              taskTurnKind,
              compactionBaseOptionsForRoutedTurn,
              true
            );
          }
        }
        mcpPromptSnapshotMessages = await this.materializeMcpPromptSnapshots(
          typedMuxMetadata,
          userMessage.id,
          cancelSignal
        );
      } catch (error) {
        const materializationError: SendMessageError =
          error instanceof UnsanitizedTaskCheckoutError
            ? { type: error.code, message: error.message }
            : createUnknownSendMessageError(getErrorMessage(error));
        // A queued prompt's composer already cleared: like the other
        // pre-stream gates, a materialization failure (including the
        // mid-materialization trust revocation throw) must leave a durable
        // transcript row + visible error instead of silently dropping the
        // send while sendQueuedMessages moves on.
        if (preserveGateRejections) {
          const persisted = await this.preserveRejectedManualSend(
            message,
            options,
            materializationError,
            attempt,
            replacementCapture,
            isAdmissionStale,
            internal?.enqueuedAtMs,
            rejectedSendIdentities,
            (decision) => {
              rejectedSendIdDecision = decision;
            }
          );
          // A known send id (e.g. a sibling backend's race) decides instead of the gate's rejection.
          const knownRejected = this.settleKnownSendIds(rejectedSendIdDecision, attempt);
          if (knownRejected !== undefined) return knownRejected;
          if (persisted) {
            internal?.preserveGateRejections?.onPreserved();
            await this.applyManualUserMessageGoalSafety({
              policy: "pause",
              enqueuedAtMs: internal?.enqueuedAtMs,
            });
          }
        }
        return Err(materializationError);
      }
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }
    }

    if (shouldPersistTurnSnapshots && !tokenBudgetActive && snapshotResult?.snapshotMessage) {
      const snapshotAppendResult = await publishPreparedHistory({
        kind: "prefix",
        message: snapshotResult.snapshotMessage,
      });
      if (!snapshotAppendResult.success) {
        return Err(createUnknownSendMessageError(snapshotAppendResult.error));
      }
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }
    }

    if (shouldPersistTurnSnapshots && !tokenBudgetActive && skillSnapshotMessages.length > 0) {
      for (const snapshotMessage of skillSnapshotMessages) {
        const skillSnapshotAppendResult = await publishPreparedHistory({
          kind: "prefix",
          message: snapshotMessage,
        });
        if (!skillSnapshotAppendResult.success) {
          await rollbackPersistedTurnRows();
          return Err(createUnknownSendMessageError(skillSnapshotAppendResult.error));
        }
        if (await cancelBeforeAcceptance()) {
          return Ok(undefined);
        }
      }
    }

    if (shouldPersistTurnSnapshots && !tokenBudgetActive && mcpPromptSnapshotMessages.length > 0) {
      for (const snapshotMessage of mcpPromptSnapshotMessages) {
        const appendResult = await publishPreparedHistory({
          kind: "prefix",
          message: snapshotMessage,
        });
        if (!appendResult.success) {
          await rollbackPersistedTurnRows();
          return Err(createUnknownSendMessageError(appendResult.error));
        }
        if (await cancelBeforeAcceptance()) {
          return Ok(undefined);
        }
      }
    }

    // Pre-turn rows persist immediately before the user row so the payload and
    // its trigger land as one uninterrupted transcript unit (see the internal
    // option's doc comment). ONE durable write for payload(s) + user row (r32):
    // separate appends left a crash window where the payload persisted without
    // the turn that delivers it — in-process rollback cannot repair a process
    // exit. They still join the rollback set for in-process failures.
    // hasPreTurnMessages implies autoCompactionMessage === null (exempted above).
    for (const preTurnMessage of internal?.preTurnMessages ?? []) {
      // Agent message payloads are the only producer today: synthetic assistant
      // rows only, so a future caller cannot smuggle user-role content past the
      // provenance rules or non-synthetic rows past queue/restore projections.
      assert(
        preTurnMessage.role === "assistant" && preTurnMessage.metadata?.synthetic === true,
        "sendMessage: preTurnMessages must be synthetic assistant rows"
      );
    }
    // The late consent gates are defined BEFORE the token-budget block: a
    // proactive rollover prepares its provider request in there, with the turn
    // options baked in at preparation, and that request must carry the gate.
    //
    // Durable, request-visible rejection bookkeeping shared by the late
    // consent gates: stamp the accepted turn's PERSISTED rows
    // (filterPreStreamRejectedRows keys on ROW metadata — the sidecar abandon
    // marker alone would leave this turn provider-eligible for the NEXT
    // ordinary send), then belt with the abandon marker for startup recovery.
    // The rows are durable by the time a gate fires, so rejection is
    // non-destructive. On-send compaction persisted ONLY the compaction
    // request (the user row was never written; the prompt rides the request's
    // deferred follow-up), so that row — not the phantom user row, whose
    // missing id a stamp skips as success — is what goes provider-ineligible
    // and keys the marker. Otherwise startup recovery would resume the real
    // row, prompt included, without routed consent.
    const stampAcceptedTurnRejected = async (): Promise<void> => {
      const acceptedRowId = (autoCompactionMessage ?? userMessage).id;
      const rejectedRowIds =
        autoCompactionMessage !== null
          ? [autoCompactionMessage.id]
          : [
              userMessage.id,
              ...skillSnapshotMessages.map((msg) => msg.id),
              ...mcpPromptSnapshotMessages.map((msg) => msg.id),
              // The @file-mention snapshot persisted with this turn carries
              // repository contents too — an unstamped copy would stay
              // provider-eligible after the turn's rejection.
              ...(snapshotResult?.snapshotMessage != null
                ? [snapshotResult.snapshotMessage.id]
                : []),
            ];
      let stampResult = await this.historyService.markMessagesPreStreamRejected(
        this.workspaceId,
        rejectedRowIds
      );
      if (!stampResult.success) {
        // Fail CLOSED: without the row marker the rejected turn stays
        // provider-eligible for the next ordinary send (the sidecar abandon
        // is invisible to request construction, and a later manual send
        // clears it). Retry once; if the rewrite still fails, quarantine the
        // ids in memory — request assembly filters them for the rest of the
        // session, and startup recovery re-attempts the durable stamp when
        // it sees the abandon reason.
        stampResult = await this.historyService.markMessagesPreStreamRejected(
          this.workspaceId,
          rejectedRowIds
        );
      }
      if (!stampResult.success) {
        for (const id of rejectedRowIds) {
          this.unstampedRejectedRowIds.add(id);
        }
        log.warn("Failed to stamp rejected rows after consent revocation; quarantined in memory", {
          workspaceId: this.workspaceId,
          error: stampResult.error,
        });
        // The quarantine dies with the process; the repair record does not.
        await this.addPendingRejectedTurnRepairKey(acceptedRowId);
      }
      await this.persistStartupAutoRetryAbandon("pre_stream_rejected", acceptedRowId);
      if (!stampResult.success) {
        // Neither the row stamp nor (possibly) the record reached disk:
        // persistAutoRetryState is best-effort, so verify. Unrecorded, the
        // refusal is protected by process memory alone — a crash would leave
        // the rows provider-eligible. The visible error says so, and the next
        // request build refuses until the record (or stamp) is durable.
        const recorded = await this.recordPendingAutoRetryState();
        if (!recorded && !this.coordinator.disposed) {
          log.error("Refused turn's repair record could not be written; sends stay refused", {
            workspaceId: this.workspaceId,
            acceptedRowId,
          });
          this.emitChatEvent(
            createStreamErrorMessage(
              buildStreamErrorEventData(
                createUnknownSendMessageError(REJECTED_TURN_RECORD_UNRECORDED_MESSAGE)
              )
            )
          );
        }
      }
    };
    // Shared rejection for the late consent gates (pre-stream below and the
    // provider-dispatch boundary inside streamWithHistory): performs the
    // durable bookkeeping and returns the error to surface. The accepted row
    // must not be startup-resumable onto its persisted routed retry options
    // (recovery honors this abandon reason without rerunning the gates), and
    // the failure must be VISIBLE (these gates bypass streamWithHistory's own
    // error emission).
    const ownConsentRejection: RoutedConsentRejection = async (
      // Set by the provider-boundary caller when the assembled REQUEST
      // carries project-scope snapshot rows from EARLIER turns: an untrusted
      // workspace's history can hold a project snapshot even when the
      // current routed invocation is global with no project refs.
      requestCarriesProjectContent?: boolean,
      midStream?: boolean
    ): Promise<SendMessageError | null> => {
      if (
        skillModelOverride?.kind !== "override" ||
        !(routedTurnCarriesProjectContent || requestCarriesProjectContent === true)
      ) {
        return null;
      }
      if (await this.isRoutedProjectSkillTurnStillTrusted()) {
        return null;
      }
      const trustError = createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
      await stampAcceptedTurnRejected();
      // Pre-start refusals bypass every stream error path, so this emission is
      // the only visible record. A per-step (mid-stream) refusal is thrown
      // through StreamManager's standard failure pipeline, whose
      // handleStreamError emits the row — emitting here too would leave two
      // error rows for one refusal.
      if (!this.coordinator.disposed && midStream !== true) {
        this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(trustError)));
      }
      return trustError;
    };
    // A compaction replacing a routed stream checks its own (empty) routing
    // first, then the inherited gate. An inherited refusal has already stamped
    // the original turn's rows and emitted the visible error; this request row
    // must not stay startup-resumable either.
    const routedConsentRejection: RoutedConsentRejection =
      inheritedConsentRejection == null
        ? ownConsentRejection
        : async (requestCarriesProjectContent?: boolean, midStream?: boolean) => {
            const ownError = await ownConsentRejection(requestCarriesProjectContent, midStream);
            if (ownError) {
              return ownError;
            }
            const inheritedError = await inheritedConsentRejection(
              requestCarriesProjectContent,
              midStream
            );
            if (inheritedError) {
              await stampAcceptedTurnRejected();
            }
            return inheritedError;
          };
    // Only a ROUTED turn (or the compaction replacing one) carries the gate
    // downstream: the provider-boundary assembly excludes historical project
    // content from UNTRUSTED workspaces whenever a gate is present, which an
    // unrouted turn on the user's own model must never do.
    const streamConsentRejection =
      skillModelOverride?.kind === "override" || inheritsRoutedConsent
        ? routedConsentRejection
        : undefined;

    if (tokenBudgetActive) {
      const turnPrelude = [
        ...(snapshotResult?.snapshotMessage ? [snapshotResult.snapshotMessage] : []),
        ...skillSnapshotMessages,
        ...mcpPromptSnapshotMessages,
        ...(internal?.preTurnMessages ?? []),
      ];
      let requestPrelude = turnPrelude;
      // Admit the exact materialized snapshots, not their short invocation text,
      // before clearing context state or publishing a reset. Reuse these rows below:
      // skill directives and MCP prompt expansion must not execute a second time.
      const estimatesPrelude = carriedSkills.length + turnPrelude.length > 0;
      if (estimatesPrelude || contextRollover) {
        const receipt = this.contextController.capturePreparation();
        // A rollover prepares each candidate's complete request too: system instructions and
        // tool schemas can leave less room for carried skills than the estimate assumes.
        const fitted = await fitCarriedSkillSnapshots(carriedSkills, async (carried) => {
          const prelude = [...carried, ...turnPrelude];
          if (estimatesPrelude) {
            // Carried skills join the prelude, so a terminal rejection quarantines them too.
            // The search stops at the admitted candidate, so these IDs end as its rows.
            userMessage.metadata = {
              ...userMessage.metadata,
              requestPreludeMessageIds: prelude.map((row) => row.id),
            };
            const fits = await this.contextController.checkFreshRequest(
              userMessage,
              optionsForStream.model,
              optionsForStream,
              [...contextBudgetPrefix, ...prelude]
            );
            if (!fits.success) return fits;
          }
          if (!contextRollover) return Ok(undefined);
          assert(requestAssemblySnapshot != null, "Rollover must pin request assembly");
          const rows = [...contextBudgetPrefix, ...prelude, userMessage];
          // Per candidate: the resolver records what this preparation's memory context included.
          const rolloverMemoryConsent =
            await this.createRoutedMemoryConsent(streamConsentRejection);
          return await this.prepareRolloverRequest(
            rows,
            optionsForStream.model,
            optionsForStream,
            requestAssemblySnapshot,
            agentInitiated,
            goalKind,
            internal?.goalId,
            taskTurnKind,
            cancelSignal,
            rowTimestampMs(userMessage),
            // A prepared request bakes its turn options in NOW, not at start():
            // the gate streamWithHistory passes later cannot be added to it, so
            // the routed turn's consent gate rides the preparation itself.
            this.bindRolloverConsentGate(streamConsentRejection, rows, rolloverMemoryConsent),
            rolloverMemoryConsent
          );
        });
        // Only the admitted candidate was left alive; the attempt owns it from here.
        if (fitted.success) attempt.preparedRequest = fitted.data.value;
        if (await cancelBeforeAcceptance()) return Ok(undefined);
        if (
          isAdmissionStale() ||
          this.coordinator.admissionBlocked ||
          shutdownRefusesBeforePersist() ||
          (contextRollover && !this.contextController.validatePreparation(receipt))
        ) {
          return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
        }
        if (!fitted.success) return await rejectBudgetSend(fitted.error);
        requestPrelude = [...fitted.data.carried, ...turnPrelude];
      }
      const batch = [...contextBudgetPrefix, ...requestPrelude, userMessage];
      try {
        if (contextRollover) {
          if (await cancelBeforeAcceptance()) return Ok(undefined);
          if (isAdmissionStale() || this.coordinator.admissionBlocked || this.coordinator.closing) {
            return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
          }
          // Invalidate disposable state before publication. Pending carryover must
          // wait for the writer's generation fence or it still qualifies as current.
          await this.applyContextResetSideEffects({ deferCarryoverDiscard: true });
        }
        if (await cancelBeforeAcceptance()) return Ok(undefined);
        if (
          isAdmissionStale() ||
          this.coordinator.admissionBlocked ||
          shutdownRefusesBeforePersist()
        ) {
          return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
        }
        // Ordinary sends stay append-only; only coupled snapshots/boundaries need an atomic batch.
        const publish = () => publishPreparedHistory({ kind: "trigger", messages: batch });
        const appended = contextRollover
          ? await this.appendContextRolloverRows(batch, publish)
          : await publish();
        if (!appended.success) return Err(createUnknownSendMessageError(appended.error));
        if (sendAlreadyAccepted) return Ok(undefined);
      } catch (error) {
        return Err(createUnknownSendMessageError(getErrorMessage(error)));
      }
      if (await cancelBeforeAcceptance()) return Ok(undefined);
      if (contextRollover) {
        const sequences = [batch[0], batch[1], userMessage].map(
          (row) => row.metadata?.historySequence
        );
        assert(
          sequences.every((seq) => seq != null),
          "rollover rows must be sequenced"
        );
        assert(
          sequences[0] < sequences[1] && sequences[1] < sequences[2],
          "rollover rows must be ordered"
        );
      }
      if (await cancelBeforeAcceptance()) return Ok(undefined);
    } else if (internal?.preTurnMessages != null && internal.preTurnMessages.length > 0) {
      const batchAppendResult = await publishPreparedHistory({
        kind: "trigger",
        messages: [...internal.preTurnMessages, userMessage],
      });
      if (!batchAppendResult.success) {
        await rollbackPersistedTurnRows();
        return Err(createUnknownSendMessageError(batchAppendResult.error));
      }
      if (sendAlreadyAccepted) return Ok(undefined);
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }
    } else if (!autoCompactionMessage) {
      // When on-send compaction triggers, the user message is NOT persisted to
      // history (it's sent as follow-up after compaction). Otherwise, persist
      // normally.
      const appendResult = await publishPreparedHistory({
        kind: "trigger",
        messages: [userMessage],
      });
      if (!appendResult.success) {
        await rollbackPersistedTurnRows();
        return Err(createUnknownSendMessageError(appendResult.error));
      }
      if (sendAlreadyAccepted) return Ok(undefined);
      if (await cancelBeforeAcceptance()) {
        return Ok(undefined);
      }
    }

    // Caller-probe staleness (peer sends racing a Stop) must resolve BEFORE the pre-turn batch
    // becomes irrevocable below: the rows persisted by the appends above are still inside the
    // rollback horizon here, so a Stop that landed during that history IO refuses the send and
    // leaves no trace for a later human resume to replay into provider context. Past this point
    // rollback is forbidden by design (goal sync observes the durable row), so a Stop landing in
    // the remaining pre-stream awaits refuses the turn at the PREPARING gate with rows retained.
    if (isAdmissionStale()) {
      const rolledBack = await rollbackPersistedTurnRows();
      // Probe-carrying sends may have returned success to their caller when the entry was
      // queued — the cancellation hook is the caller's only way to observe this refusal. Fire it
      // ONLY when the rollback verifiably committed: rows that remain durable can enter provider
      // context after a resume, so the caller must not treat them as canceled.
      if (rolledBack) {
        await internal?.onCanceled?.(
          "Send refused: the caller's admission became stale before the turn was accepted."
        );
      } else {
        // Failed rollback leaves the rows durable; record that before the Err below.
        markRowsDurable();
      }
      return Err(
        createUnknownSendMessageError(
          "Send refused: the caller's admission became stale before the turn was accepted."
        )
      );
    }
    // The shutdown latch was checked before the snapshot materialization and history I/O above,
    // and isCurrentTurn stays true while merely closing. Refuse while the rows are still
    // rollback-eligible: retained, they read as a dispatched turn to the next startup.
    if (shutdownRefusesBeforePersist()) {
      return refuseBeforeAcceptance(
        createUnknownSendMessageError(SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE)
      );
    }

    if (contextRollover) {
      this.contextController.clearBudgetState();
      (internal?.onContextWindowRollover ?? this.onContextWindowRollover)?.();
    } else if (tokenBudgetActive) {
      this.contextController.onSendAccepted(userMessage, contextBudgetPrefix);
    }

    // Rollover clears old tracking before append; register only the snapshot that
    // actually survived into the accepted window, using the bytes already read.
    for (const file of snapshotResult?.fileStates ?? []) {
      await this.recordFileState(file.path, file.state);
    }
    if (shouldPersistTurnSnapshots && snapshotResult && !isAdmissionStale()) {
      this.acceptedFileSnapshotBaseline = {
        messageId: snapshotResult.snapshotMessage.id,
        tracking: this.fileChangeTracker.captureSnapshotBaseline(
          snapshotResult.fileStates.map((file) => file.state)
        ),
      };
    }

    // Goal synchronization can mutate goal.json based on this durable user row. Once it begins, the
    // turn has crossed the cancellation point-of-no-return: a concurrent monitor stop must let this
    // wake finish acceptance rather than delete the row after goal state has already observed it.
    if (cancelSignal != null) {
      cancellationDisabled = true;
    }
    // A send that opted into withdrawal and is withdrawn past the point of no return (a hard Stop
    // retiring owed attention during goal sync or acceptance) keeps its durable, accepted rows but
    // never streams: the Stop saw no turn to abort. The trailing UI-visible row would read as an
    // interrupted turn to startup recovery, so every exit below that skips PREPARING records the
    // same abandon marker a user-aborted stream leaves, before the send resolves (Stop joins the
    // send for this). The withdrawal can land during any await on the way out, including
    // acceptance I/O, so each exit runs this check after its last other await.
    const withdrawn = () =>
      internal?.withdrawAcceptedOnCancel === true && cancelSignal?.aborted === true;
    const abandonWithdrawnSend = async (): Promise<void> => {
      if (withdrawn()) {
        // Startup recovery matches the marker against the trailing durable row, which under on-send
        // compaction is the compaction request, not the never-persisted user message.
        await this.updateStartupAutoRetryAbandonFromAbort(
          "user",
          (autoCompactionMessage ?? userMessage).id
        );
      }
    };
    // A stale refusal past this point keeps the durable, already accepted row, which the manual
    // turn that made the admission stale consumes as context.
    const refuseStaleDurableSend = async (): Promise<
      AgentSessionResult<SendMessageAccepted | undefined>
    > => {
      await abandonWithdrawnSend();
      return Err(createUnknownSendMessageError(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE));
    };
    // r54: the pre-turn batch is now irrevocable — rollbackPersistedTurnRows
    // is never invoked past this point, so even a failure in goal sync or
    // acceptance leaves the payload + trigger rows durable in the transcript.
    markRowsDurable();
    // A cancelable wake is accepted the moment its row is durable, before goal sync: its
    // dispatcher treats the transcript row as proof of acceptance (a restart consumes a signal
    // whose row is already there), so no later await may leave a durable, unaccepted row behind
    // a crash. Startup recovery resumes the row without redelivering it, unless a Stop withdrew
    // the wake.
    if (cancelSignal != null) {
      try {
        await accept();
      } catch (error) {
        await abandonWithdrawnSend();
        return Err(createUnknownSendMessageError(getErrorMessage(error)));
      }
    }
    try {
      await this.workspaceGoalService?.syncGoalModeWithChatTail(this.workspaceId);
    } catch (error) {
      await abandonWithdrawnSend();
      throw error;
    }

    if (manualGoalInterventionPolicy != null) {
      await this.applyManualUserMessageGoalSafety({
        policy: manualGoalInterventionPolicy,
        enqueuedAtMs: internal?.enqueuedAtMs,
      });
    }

    // Workspace may be tearing down while we await filesystem IO.
    // If so, skip event emission + streaming to avoid races with dispose().
    if (this.coordinator.disposed) {
      await abandonWithdrawnSend();
      return Ok(undefined);
    }

    // Turn durably accepted + options finalized: open the mid-turn thinking
    // override window BEFORE the user-message emit / onAccepted / any further
    // await, so a slider change during PREPARING (runtime warmup, model
    // creation) lands in the holder the stream's prepareStep will read.
    const turnThinkingOverride: ActiveTurnThinkingOverride = {};
    if (isAdmissionStale()) return refuseStaleDurableSend();
    this.coordinator.acceptThinkingOverride(
      turnThinkingOverride,
      attempt.owner ?? attempt.expectedTurn
    );

    this.flushEditTailDelete(editTailDelete);
    for (const row of contextBudgetPrefix) this.emitChatEvent({ ...row, type: "message" });

    // Emit snapshots only for immediately-sent turns. On on-send compaction paths,
    // snapshots are deferred with the follow-up message to avoid duplicate ephemeral
    // snapshot rows that were never persisted.
    if (shouldPersistTurnSnapshots && snapshotResult?.snapshotMessage) {
      this.emitChatEvent({ ...snapshotResult.snapshotMessage, type: "message" });
    }

    if (shouldPersistTurnSnapshots && skillSnapshotMessages.length > 0) {
      for (const snapshotMessage of skillSnapshotMessages) {
        this.emitChatEvent({ ...snapshotMessage, type: "message" });
      }
    }

    if (shouldPersistTurnSnapshots && mcpPromptSnapshotMessages.length > 0) {
      for (const snapshotMessage of mcpPromptSnapshotMessages) {
        this.emitChatEvent({ ...snapshotMessage, type: "message" });
      }
    }

    // Pre-turn rows emit ahead of the user row, matching their persisted order.
    if (internal?.preTurnMessages != null) {
      for (const preTurnMessage of internal.preTurnMessages) {
        this.emitChatEvent({ ...preTurnMessage, type: "message" });
      }
    }

    // When on-send compaction triggers, the original user message is NOT emitted now —
    // it was not persisted and will be dispatched (persisted + emitted) as a follow-up
    // after compaction completes. Emitting it here would cause a duplicate in the
    // live transcript once the follow-up path re-sends the same text.
    if (autoCompactionMessage) {
      this.emitChatEvent({ ...autoCompactionMessage, type: "message" });
    } else {
      this.emitChatEvent({ ...userMessage, type: "message" });
    }

    // Only explicit user sends should reset auto-retry intent, and only after the
    // send has passed validation + been accepted into history.
    // Synthetic/system sends (mid-stream compaction, task recovery prompts, etc.)
    // must not silently opt users back into auto-retry after they've disabled it.
    if (isManualUserMessage) {
      // The abandon marker gates the rejected-turn repair. A manual send
      // accepted while startup recovery is still pending would clear it
      // first, so the request build's marker-gated pass would find nothing
      // and the unstamped rejected rows (plus a surviving partial) would ride
      // this very request. Repair BEFORE the marker goes. Nothing has streamed
      // since a still-present refusal marker, so a key-less marker's turn is
      // the newest retry-eligible row other than the one this send just
      // persisted.
      await this.repairUnstampedRejectedTurn({
        recoverKeylessMarker: { excludeRowId: (autoCompactionMessage ?? userMessage).id },
      });
      // A fresh accepted user send supersedes any persisted startup-abandon
      // classification from previous turns.
      if (isAdmissionStale()) return refuseStaleDurableSend();
      await this.clearStartupAutoRetryAbandon();
      if (isAdmissionStale()) return refuseStaleDurableSend();
      this.retryManager.cancel();
      this.retryManager.setEnabled(true);
      await this.persistAutoRetryEnabledPreference(true);
    }

    // Same-session retry should resume the exact accepted request we just finalized
    // in history, even if runtime warmup fails before streamWithHistory() starts.
    if (isAdmissionStale()) return refuseStaleDurableSend();
    this.setAutoRetryResumeState(
      optionsForStream,
      agentInitiated,
      goalKind,
      internal?.goalId,
      taskTurnKind,
      requestAssemblySnapshot,
      contextRollover,
      compactionBaseOptionsForRoutedTurn,
      // FINAL consent flag (post-materialization, inline refs included) —
      // retries of this accepted request re-verify Project Trust; a
      // compaction replacing a routed stream inherits the obligation.
      (skillModelOverride?.kind === "override" && routedTurnCarriesProjectContent) ||
        inheritsRoutedConsent,
      // The row a refused resume stamps. On-send compaction persisted ONLY the
      // compaction request (the prompt rides its deferred follow-up).
      (autoCompactionMessage ?? userMessage).id
    );
    try {
      await accept();
    } catch (error) {
      // Pre-stream failure: identity-guarded so a replacement turn's holder
      // (created while this one unwound) is never cleared by mistake.
      if (this.coordinator.thinkingOverride === turnThinkingOverride) {
        this.coordinator.releaseThinkingOverride(turnThinkingOverride);
      }
      await abandonWithdrawnSend();
      return Err(createUnknownSendMessageError(getErrorMessage(error)));
    }

    // r40: a context-discarding mutation (reset, full clear, destructive
    // replace) may have started while this send was validating and persisting
    // rows — its busy checks saw an idle session. Refuse admission in the
    // same synchronous block that would set PREPARING: streaming would
    // snapshot the transcript the mutation is about to discard and repopulate
    // the cleared context. The turn rows persisted above land pre-mutation,
    // so the mutation itself discards them. The epoch probe (r41) is a
    // backstop for a mutation that COMPLETED during the awaits above —
    // normally impossible since mutations refuse while sends are in
    // preflight (r42), but kept for paths that bypass WorkspaceService
    // entry accounting.
    if (this.coordinator.admissionBlocked || isAdmissionStale() || this.isStopInProgress()) {
      const error = createUnknownSendMessageError(
        this.isStopInProgress()
          ? WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE
          : CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE
      );
      // The turn was already accepted (rows durable, onAccepted ran):
      // internal callers like the terminal-attention outbox mark state
      // delivered in onAccepted and rely on the accepted pre-stream failure
      // callback to revert it — returning without notifying would strand
      // that bookkeeping (r41).
      await this.settlePreparationFailure(attempt, error);
      await abandonWithdrawnSend();
      return Err(error);
    }
    // A withdrawn send must not claim PREPARING (see abandonWithdrawnSend); it resolves Ok without
    // a stream, like cancelBeforeAcceptance and the disposed path above.
    if (withdrawn()) {
      if (this.coordinator.thinkingOverride === turnThinkingOverride) {
        this.coordinator.releaseThinkingOverride(turnThinkingOverride);
      }
      await abandonWithdrawnSend();
      return Ok(undefined);
    }

    const preparedTurnAbortController = new AbortController();
    const admission = this.coordinator.prepare(
      attempt.owner != null
        ? { kind: "adopt", turnId: attempt.owner }
        : {
            kind: "fresh",
            intent: "direct",
            expectedTurnId: attempt.expectedTurn,
            editReservation: attempt.editReservation?.id,
          },
      preparedTurnAbortController,
      (turnId) => {
        attempt.owner = turnId;
        // isBusy() covers the send from here, and its own failed stream may schedule a retry.
        attempt.releaseManualPreflight?.();
        // Admission evidence for the task-attempt obligation: fired here, in the same
        // synchronous block that claims PREPARING (idempotent for the adopted queued turn).
        internal?.turnAdmission?.onAdmitted(turnId);
        this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(
          optionsForStream.muxMetadata
        );
      }
    );
    if (admission.status !== "admitted") {
      return Err(
        createUnknownSendMessageError(
          admission.status === "rejected" && admission.reason === "closing"
            ? SESSION_SHUTDOWN_SEND_BLOCKED_MESSAGE
            : CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE
        )
      );
    }
    const preparedTurn = admission.turnId;
    attempt.admissionStopEpoch ??= this.getStopEpoch();

    internal?.onTurnAdmissionCommitted?.();

    const startPreparedStream = async (
      startup: PreparationAttempt
    ): Promise<AgentSessionResult<SendMessageAccepted | undefined>> => {
      const { signal } = preparedTurnAbortController;
      const beforeStart = startup.cliReceipt?.beforeStart;
      if (beforeStart) await this.awaitCliStart(startup, preparedTurnAbortController, beforeStart);
      if (!this.coordinator.isCurrentTurn(preparedTurn) || signal.aborted) {
        await this.settlePreparationFailure(
          startup,
          createUnknownSendMessageError("Accepted stream startup was canceled before streaming.")
        );
        return Ok(ACCEPTED_WITHOUT_STREAM);
      }

      // Consent check before streamWithHistory's startup work: every await
      // since the last gate (file snapshot, MCP snapshots,
      // history writes) is a revocation window — on edits those all run
      // AFTER truncation. Post-acceptance, so the rejection settles as an
      // accepted pre-stream failure (the emitted stream error is the visible
      // record); an Err here would make the renderer restore the draft of a
      // prompt that is already a durable transcript row.
      {
        const consentError = streamConsentRejection ? await streamConsentRejection() : null;
        if (consentError) {
          await this.settlePreparationFailure(startup, consentError);
          return Ok(ACCEPTED_WITHOUT_STREAM);
        }
      }

      this.noteStreamStartOrigin(internal);
      // Raw terminals reserve COMPLETING; delivered completion runs terminal policy.
      const streamResult = await this.streamWithHistory(
        preparedTurn,
        modelForStream,
        optionsForStream,
        undefined,
        undefined,
        agentInitiated,
        signal,
        goalKind,
        internal?.goalId,
        taskTurnKind,
        turnThinkingOverride,
        startup,
        contextRollover,
        requestAssemblySnapshot,
        undefined,
        undefined,
        compactionBaseOptionsForRoutedTurn,
        streamConsentRejection,
        skillModelOverride != null ? preRoutingOptions : undefined
      );
      // The provider-boundary consent gate inside streamWithHistory surfaces
      // here: same accepted-pre-stream conversion as above.
      if (
        !streamResult.success &&
        streamResult.error.type === "unknown" &&
        streamResult.error.raw === ROUTED_SKILL_TRUST_REVOKED_MESSAGE
      ) {
        await this.settlePreparationFailure(startup, streamResult.error);
        return Ok(ACCEPTED_WITHOUT_STREAM);
      }
      if (streamResult.success && signal.aborted) {
        await this.settlePreparationFailure(
          startup,
          createUnknownSendMessageError("Accepted stream startup was canceled during preparation.")
        );
      }
      // Only a startup that reached the provider is a dispatch: an Ok from a
      // pre-provider abort check (or the canceled controller above) streamed
      // nothing, and reporting the routed model for it would attribute a
      // request that never happened.
      return streamResult.success
        ? Ok(startup.outcome === "delivered" ? sendAcceptedFinal : ACCEPTED_WITHOUT_STREAM)
        : streamResult;
    };

    if (editMessageId || internal?.startStreamInBackground === true) {
      // Transfer physical work before the foreground lease releases. The child has its own
      // completion outcome so a resolved foreground Ok cannot finish a still-starting turn.
      attempt.outcome = "background";
      const backgroundAttempt: PreparationAttempt = { ...attempt, outcome: "preparing" };
      attempt.preparedRequest = undefined;
      attempt.evaluatorGoalCostUsd = undefined;
      // Handoff callbacks may already have preempted back to idle. Transfer the edit
      // exclusion too, so only the child's settled startup can release queued work.
      attempt.editReservation = undefined;
      // This response leaves BEFORE the late consent gate runs, so the
      // renderer cannot settle a SKILL send's dispatch attribution: report it
      // deferred ({ queued: true } — the renderer skips its capture, as for a
      // busy-queued skill send) and attribute here once startup resolves, or
      // never, when the gate refused and nothing streamed.
      const deferredSkillAttribution = typedMuxMetadata?.type === "agent-skill";
      this.completePreparation(backgroundAttempt, () => startPreparedStream(backgroundAttempt))
        .then(async (result) => {
          // Same rule as the queue-dispatch path: a compaction-DEFERRED skill
          // ({ queued: true }) has not streamed — what started here is the
          // compaction request, and dispatchPendingFollowUp attributes the
          // skill when it actually streams; capturing here would double-count
          // it against the compaction model.
          if (
            result.success &&
            deferredSkillAttribution &&
            result.data?.queued !== true &&
            result.data?.acceptedWithoutStream !== true
          ) {
            await this.captureBackendMessageSent({
              model: result.data?.routedModel ?? modelForStream,
              agentId: optionsForStream.agentId,
              messageLength: message.length,
              thinkingLevel: result.data?.routedThinkingLevel ?? optionsForStream.thinkingLevel,
            });
            // The original answer was deferred ({ queued: true }): the
            // service's fork auto-title waited for this delivery too.
            this.onDeferredSendDelivered?.(message);
          }
        })
        .catch((error: unknown) => {
          log.error("Accepted background stream failed before startup completed", {
            workspaceId: this.workspaceId,
            error: getErrorMessage(error),
          });
        });
      return Ok(
        deferredSkillAttribution ? { ...sendAcceptedFinal, queued: true } : sendAcceptedFinal
      );
    }

    return await startPreparedStream(attempt);
  }

  async resumeStream(
    options: SendMessageOptions,
    internal?: {
      acceptanceOrigin?: TurnAcceptanceOrigin;
      readCompactionAdmission?: () => Promise<Result<CompactionReplacementCapture>>;
      agentInitiated?: boolean;
      goalKind?: GoalSyntheticMessageKind;
      goalId?: string;
      taskTurnKind?: TaskTurnKind;
      retrySignal?: AbortSignal;
      /** Auto-retry only: defer while a user send is in preflight (see manualSendsInPreflight). */
      deferToManualSend?: boolean;
      preparationSignal?: AbortSignal;
      requestAssemblySnapshot?: RequestAssemblySnapshot;
      contextBudgetRetried?: boolean;
      /** Routed-turn compaction context carried across same-session retries. */
      compactionBaseOptions?: SendMessageOptions;
      /** Routed project-skill turn: re-verify Project Trust before dispatch. */
      routedProjectConsent?: boolean;
      /** Retry-eligible row the resumed turn replays (see AutoRetryResumeRequest.userMessageId). */
      userMessageId?: string;
      /** See SendMessageInternalOptions.turnAdmission. */
      turnAdmission?: TurnAdmissionToken;
    }
  ): Promise<AgentSessionResult<{ started: boolean }>> {
    this.assertNotDisposed("resumeStream");
    if (this.coordinator.closing || internal?.retrySignal?.aborted) return Ok({ started: false });
    using _execution = this.coordinator.enterExecution();
    const expectedTurnId = this.coordinator.turnId;
    const manualReplacement = (internal?.acceptanceOrigin ?? "manual") === "manual";
    using resumeIntent =
      manualReplacement && !internal?.preparationSignal ? this.beginResumeIntent() : undefined;
    const preparationSignal = internal?.preparationSignal ?? resumeIntent?.signal;
    const stopGeneration = this.compactionStopGeneration;
    // Cancel retry startup through pricing/history/provider preparation, then detach the link.
    // Disabling backoff after delivery must not abort the already-running stream.
    const startupController = new AbortController();
    const cancelStartup = () => startupController.abort();
    internal?.retrySignal?.addEventListener("abort", cancelStartup, { once: true });
    preparationSignal?.addEventListener("abort", cancelStartup, { once: true });
    if (preparationSignal?.aborted) cancelStartup();
    using _retryCancellation = {
      [Symbol.dispose]: () => {
        internal?.retrySignal?.removeEventListener("abort", cancelStartup);
        preparationSignal?.removeEventListener("abort", cancelStartup);
      },
    };

    assert(options, "resumeStream requires options");
    const resumeOptions = await this.applyAutoRoutedResume(options);
    const { model } = resumeOptions;
    assert(typeof model === "string" && model.trim().length > 0, "resumeStream requires a model");

    const normalizedOptions = this.normalizeGatewaySendOptions(resumeOptions);
    const modelForStream = normalizedOptions.model;
    const optionsForStream = normalizedOptions;

    // Guard against auto-retry starting a second stream while the initial send is
    // still waiting for init hooks to complete (or while completion cleanup is running).
    if (this.isBusy()) {
      return Ok({ started: false });
    }

    const admission = await (internal?.readCompactionAdmission?.() ??
      this.historyService.captureCompactionReplacement(this.workspaceId, {
        onRepaired: () => this.clearUsageState(),
        replaceUnreadable: (internal?.acceptanceOrigin ?? "manual") === "manual",
      }));
    if (!admission.success) return Err(createUnknownSendMessageError(admission.error));
    let replacementCapture: CompactionReplacementCapture | undefined;
    if (manualReplacement) {
      await this.readCompactionCancellation("manual");
      replacementCapture = admission.data;
    } else if (await this.compactionRecoveryBlocked()) return Ok({ started: false });
    // The public (manual Retry) resume carries no internal consent arguments,
    // yet replays the persisted row — possibly a routed turn's compaction
    // request on the class model. Derive the obligation, the routed compaction
    // policy and the row key from the durable tail then, as startup recovery
    // does; internal callers (auto-retry, recovery) pass their own.
    const routedResumeResult =
      internal?.routedProjectConsent != null ||
      internal?.compactionBaseOptions != null ||
      internal?.userMessageId != null
        ? Ok({
            routedProjectConsent: internal?.routedProjectConsent,
            compactionBaseOptions: internal?.compactionBaseOptions,
            userMessageId: internal?.userMessageId,
          })
        : await this.deriveResumeConsentFromTail();
    if (!routedResumeResult.success) return Err(routedResumeResult.error);
    const routedResume = routedResumeResult.data;
    if (this.coordinator.closing || startupController?.signal.aborted) {
      return Ok({ started: false });
    }
    // Routing consent is re-verified on EVERY resumed dispatch: trust can be
    // revoked between the original acceptance and a same-session retry or a
    // startup recovery, and this path bypasses the send gates. The Err is
    // bounded by the retry machinery's attempt caps — and re-granting trust
    // lets a later attempt proceed legitimately.
    if (
      routedResume.routedProjectConsent === true &&
      !(await this.isRoutedProjectSkillTurnStillTrusted())
    ) {
      return Err(await this.rejectResumedRoutedTurn(routedResume.userMessageId));
    }
    // The same verdict rides to the provider-dispatch boundary (pricing,
    // history reconstruction, request building, and stream startup below are
    // all revocation windows). Fires on the persisted acceptance-time seed
    // OR on the request scan — the replayed request carries the original
    // turn's persisted snapshot rows, so history-carried and
    // materialization-discovered project content is covered even when the
    // pre-crash seed missed it. A refusal stamps the replayed turn's rows
    // (rejectResumedRoutedTurn) by the row key the resume request carries:
    // they belong to the ORIGINAL accepted send, and nothing downstream
    // knows them otherwise.
    const isRoutedResume =
      routedResume.routedProjectConsent === true || routedResume.compactionBaseOptions != null;
    const resumedConsentRejection: RoutedConsentRejection | undefined = isRoutedResume
      ? async (requestCarriesProjectContent?: boolean): Promise<SendMessageError | null> => {
          if (routedResume.routedProjectConsent !== true && requestCarriesProjectContent !== true) {
            return null;
          }
          if (await this.isRoutedProjectSkillTurnStillTrusted()) {
            return null;
          }
          return await this.rejectResumedRoutedTurn(routedResume.userMessageId);
        }
      : undefined;

    if (this.workspaceGoalService) {
      const pricingGate = await this.workspaceGoalService.assertPricedModelForBudgetedGoal(
        this.workspaceId,
        modelForStream
      );
      if (!pricingGate.success) {
        return Err(pricingGate.error);
      }
    }

    // r40: refuse resume admission while a context-discarding mutation is
    // mid-flight (see holdTurnAdmission) — checked in the same synchronous
    // block that sets PREPARING. A non-started resume reads as retriable to
    // retryActiveStream, but the mutation itself cancels pending retries and
    // clears the resume request (discardAutoRetryForContextMutation, r41),
    // so a straggler reschedule self-abandons instead of replaying the
    // discarded context.
    // An auto-retry (deferToManualSend) also defers to a user send still in its preflight, where
    // the coordinator is idle: admitting now would move the turn and the send would be refused.
    // retryActiveStream reschedules a deferred retry; the send's acceptance cancels it, and a
    // refused send leaves it scheduled.
    if (
      this.coordinator.admissionBlocked ||
      this.coordinator.closing ||
      stopGeneration !== this.compactionStopGeneration ||
      startupController?.signal.aborted ||
      (internal?.deferToManualSend === true && this.hasManualSendInPreflight())
    ) {
      return Ok({ started: false });
    }
    // Stop-cascade barrier: a resume is a stream-starting entry point like a send.
    if (this.isStopInProgress()) {
      return Err(createUnknownSendMessageError(WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE));
    }
    // Task-attempt fence (the PREPARING gate prepareMessage applies through isAdmissionStale):
    // the host checked the obligation before calling, but the attempt can be rotated, retired or
    // stopped during the preflight awaits above. Same synchronous block as the prepare below, so
    // a stale token never reports admission for work its attempt no longer authorizes; the host
    // disposes a refused resume's token.
    if (internal?.turnAdmission?.admissionStale() === true) {
      return Err(createUnknownSendMessageError(SEND_ADMISSION_STALE_MESSAGE));
    }

    const attempt: PreparationAttempt = {
      intent: "resume",
      acceptanceOrigin: internal?.acceptanceOrigin ?? "manual",
      admissionCapture: admission.data,
      resumeReplacement: replacementCapture,
      compactionAdmissionStale: () => stopGeneration !== this.compactionStopGeneration,
      expectedTurn: expectedTurnId,
      outcome: "preparing",
      durability: manualReplacement ? "rollback-eligible" : "accepted",
      queued: false,
      failureNotified: false,
    };
    return await this.completePreparation(attempt, async () => {
      const admission = this.coordinator.prepare(
        { kind: "fresh", intent: "resume", expectedTurnId },
        startupController,
        (turnId) => {
          attempt.owner = turnId;
          internal?.turnAdmission?.onAdmitted(turnId);
          this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(
            optionsForStream.muxMetadata
          );
        }
      );
      if (admission.status !== "admitted") return Ok({ started: false });
      const preparedTurn = admission.turnId;
      // A resumed attempt becomes the latest live resume request as soon as we
      // accept its options, even if startup fails before the stream fully begins.
      attempt.admissionStopEpoch = this.getStopEpoch();
      this.setAutoRetryResumeState(
        optionsForStream,
        internal?.agentInitiated,
        internal?.goalKind,
        internal?.goalId,
        internal?.taskTurnKind,
        internal?.requestAssemblySnapshot,
        internal?.contextBudgetRetried,
        routedResume.compactionBaseOptions,
        routedResume.routedProjectConsent,
        routedResume.userMessageId
      );
      // Open the mid-turn thinking override window for the resumed turn (after
      // preparation publication; the coordinator expires the holder when the turn becomes idle).
      const turnThinkingOverride: ActiveTurnThinkingOverride = {};
      this.coordinator.acceptThinkingOverride(turnThinkingOverride, preparedTurn);
      this.noteResumeOrigin(internal);
      // Must await here so the finally block runs after streaming completes,
      // not immediately when the Promise is returned.
      const result = await this.streamWithHistory(
        preparedTurn,
        modelForStream,
        optionsForStream,
        undefined,
        undefined,
        internal?.agentInitiated,
        startupController?.signal,
        internal?.goalKind,
        internal?.goalId,
        internal?.taskTurnKind,
        turnThinkingOverride,
        attempt,
        internal?.contextBudgetRetried === true,
        internal?.requestAssemblySnapshot,
        undefined,
        undefined,
        routedResume.compactionBaseOptions,
        resumedConsentRejection
      );
      if (!result.success) {
        return result;
      }

      return Ok({ started: attempt.outcome === "delivered" });
    });
  }

  async setAutoRetryEnabled(
    enabled: boolean,
    options?: { persist?: boolean }
  ): Promise<{ previousEnabled: boolean; enabled: boolean }> {
    this.assertNotDisposed("setAutoRetryEnabled");
    assert(typeof enabled === "boolean", "setAutoRetryEnabled requires a boolean");

    if (enabled) {
      return this.applyAutoRetryEnabled(enabled, options);
    }
    // An opt-out also cancels a goal resume after a terminal error: synchronously, before
    // the awaits below, so a resume armed meanwhile sees its fence move.
    this.workspaceGoalService?.cancelStreamErrorResume(this.workspaceId);
    this.autoRetryOptOutsInFlight += 1;
    try {
      return await this.applyAutoRetryEnabled(enabled, options);
    } finally {
      this.autoRetryOptOutsInFlight -= 1;
    }
  }

  private async applyAutoRetryEnabled(
    enabled: boolean,
    options?: { persist?: boolean }
  ): Promise<{ previousEnabled: boolean; enabled: boolean }> {
    const previousEnabled = await this.loadAutoRetryEnabledPreference();

    this.retryManager.setEnabled(enabled);
    if (!enabled) {
      this.retryManager.cancel();
      // A cancelled retry was a blocker of the pending goal advancement.
      this.reevaluateGoalAdvancement();
    }

    if (options?.persist ?? true) {
      await this.persistAutoRetryEnabledPreference(enabled);
    }

    return { previousEnabled, enabled };
  }

  private getUsageState(): AutoCompactionUsageState | undefined {
    return this.lastUsageState;
  }

  /**
   * Per-model thinking floor: the configured minThinkingLevelByModel override
   * resolved against the model's policy. Tests may provide partial config
   * mocks, so read overrides only when available. providersConfig lets mapped
   * aliases (mappedToModel) resolve against the target model's policy.
   */
  private resolveThinkingFloorForModel(
    modelString: string,
    providersConfig: ProvidersConfigMap | null
  ): ThinkingLevel {
    // Gateway-preserving key first (an explicit coder:<instance>/<model>
    // floor stays distinct from a direct model with the same ID), with a
    // legacy name-canonical fallback for floors persisted by older versions.
    const minThinkingOverride = lookupMinThinkingLevelOverride(
      this.config.loadConfigOrDefault().minThinkingLevelByModel,
      modelString
    );
    return resolveMinimumThinkingLevel(modelString, minThinkingOverride, providersConfig);
  }

  /**
   * Apply per-model thinking floors + policy clamping — the single definition
   * used by streamWithHistory's request build AND the accepted-send payload,
   * so telemetry can never report a level the stream doesn't run at.
   */
  private enforceThinkingFloorsForModel(
    modelString: string,
    thinkingLevel: ThinkingLevel,
    providersConfig: ProvidersConfigMap | null
  ): ThinkingLevel {
    return enforceThinkingPolicy(
      modelString,
      thinkingLevel,
      this.resolveThinkingFloorForModel(modelString, providersConfig),
      providersConfig
    );
  }

  private getProvidersConfigSafe(): ProvidersConfigMap | null {
    try {
      // Prefer ProviderService's safe config view: it includes env/file API-key source
      // metadata plus the Codex OAuth presence bit, which context-limit resolution needs
      // to distinguish GPT-5.5 API-key requests from lower-cap OAuth-routed requests.
      return this.aiService.getProvidersConfig();
    } catch {
      // Best-effort read: if config cannot be loaded, keep null and rely on
      // built-in model limits. This matches prior behavior without crashing.
      return null;
    }
  }

  /**
   * Share of the routed model's window the pending send itself will occupy,
   * by the budget code's chars-per-token heuristic: the prompt, the invoked
   * skill's body bounded to what its snapshot row will hold, every inline
   * skill reference at that same cap (their bodies are resolved only at
   * materialization, and neither the reference count nor their total size is
   * bounded), and text attachments by size. 0 when the window is unknown (no
   * compaction signal, as the monitor treats it).
   */
  private estimateRoutedPendingSendPercent(args: {
    message: string;
    skillBody: string | undefined;
    inlineSkillRefCount: number;
    fileParts: ReadonlyArray<{ url: string; mediaType: string }> | undefined;
    /** Text size of the already-materialized @file mention snapshot (0 without one). */
    fileSnapshotChars: number;
    /** MCP prompt references, each priced at MCP_PROMPT_MAX_TEXT_BYTES (materialized later). */
    mcpPromptRefCount: number;
    model: string;
    use1MContext: boolean;
    providersConfig: ProvidersConfigMap | null;
    openaiWireFormat: OpenAIWireFormat | null | undefined;
  }): number {
    const limit = getEffectiveContextLimit(args.model, args.use1MContext, args.providersConfig, {
      openaiWireFormat: args.openaiWireFormat,
    });
    if (limit == null || limit <= 0) return 0;
    // Composer attachments are images (SVG included) or PDFs. Text-like media
    // (SVG is inlined as text) counts by decoded size; the rest is priced the
    // way the budget code prices a fresh request's attachments (per part).
    const textLike = (part: { mediaType: string }) =>
      part.mediaType.startsWith("text/") || part.mediaType === "image/svg+xml";
    const textLikeChars = (args.fileParts ?? [])
      .filter(textLike)
      .reduce((sum, part) => sum + decodedAttachmentChars(part.url), 0);
    // PDFs are billed per page, never as one media unit (estimatePdfAttachmentTokens).
    const isPdf = (part: { mediaType: string }) =>
      normalizeMediaType(part.mediaType) === "application/pdf";
    const pdfTokens = (args.fileParts ?? [])
      .filter(isPdf)
      .reduce((sum, part) => sum + estimatePdfAttachmentTokens(part.url), 0);
    // Heuristic (model-free) media estimate: the pending share is a routing-time
    // approximation, not the per-step budget count.
    const mediaTokens = prepareFreshRequestTokenCount({
      userText: "",
      attachments: (args.fileParts ?? []).filter((part) => !textLike(part) && !isPdf(part)),
      // The recorded usage already includes the system prompt.
      systemFloorTokens: 0,
    }).heuristicTokens;
    // Materialization substitutes $ARGUMENTS/$N and expands whole-line
    // dynamic-context directives, either of which can grow the body up to the
    // snapshot cap; a raw body that can expand is priced at the cap.
    const skillBody = args.skillBody;
    const skillChars =
      skillBody == null
        ? 0
        : substituteSkillArguments(skillBody, "").substituted ||
            skillDynamicDirectiveCommands(skillBody).length > 0
          ? MAX_AGENT_SKILL_SNAPSHOT_CHARS
          : Math.min(skillBody.length, MAX_AGENT_SKILL_SNAPSHOT_CHARS);
    const chars =
      args.message.length +
      skillChars +
      args.inlineSkillRefCount * MAX_AGENT_SKILL_SNAPSHOT_CHARS +
      args.fileSnapshotChars +
      args.mcpPromptRefCount * MCP_PROMPT_MAX_TEXT_BYTES +
      textLikeChars;
    return ((Math.ceil(chars / APPROX_CHARS_PER_TOKEN) + mediaTokens + pdfTokens) / limit) * 100;
  }

  private is1MContextEnabledForModel(
    modelString: string,
    options?: SendMessageOptions,
    providersConfig?: ProvidersConfigMap | null
  ): boolean {
    return isAnthropic1MEffectivelyEnabled(modelString, options?.providerOptions, providersConfig);
  }

  private updateUsageStateFromModelUsage(params: {
    model: string;
    usage: LanguageModelV2Usage | undefined;
    providerMetadata?: Record<string, unknown>;
    live: boolean;
  }): void {
    if (!params.usage) {
      return;
    }

    const usageForDisplay = createDisplayUsage(params.usage, params.model, params.providerMetadata);
    if (!usageForDisplay) {
      return;
    }

    const totalTokens = params.usage.totalTokens ?? this.lastUsageState?.totalTokens;
    if (params.live) {
      this.lastUsageState = {
        ...this.lastUsageState,
        liveUsage: usageForDisplay,
        totalTokens,
      };
      return;
    }

    this.lastUsageState = {
      ...this.lastUsageState,
      lastContextUsage: usageForDisplay,
      liveUsage: undefined,
      totalTokens,
    };
  }

  private clearLiveUsageState(): void {
    if (!this.lastUsageState?.liveUsage) {
      return;
    }

    this.lastUsageState = {
      ...this.lastUsageState,
      liveUsage: undefined,
    };
  }

  /** Prevent cached usage from auto-compacting a rewritten context. */
  clearUsageState(): void {
    this.contextController.reset("context-changed");
    this.lastUsageState = undefined;
  }

  /** Shared with manual reset, but only context-scoped state: tasks, costs and goal consent survive. */
  async applyContextResetSideEffects(options?: { deferCarryoverDiscard?: boolean }): Promise<void> {
    assert(
      !this.streamManager.isStreaming(this.workspaceId),
      "context reset requires a settled stream"
    );
    // Abandon (not a silent cancel) so a retry countdown shown for a kept tail ends in the UI.
    this.retryManager.abandon("context_changed");
    // A cancelled retry was a blocker of the pending goal advancement.
    this.reevaluateGoalAdvancement();
    this.setAutoRetryResumeState(undefined);
    this.lastUsageState = undefined;
    this.contextController.reset("settings-changed");
    this.clearFileState();
    await this.discardWindowState();
    if (!options?.deferCarryoverDiscard) await this.discardContextResetCarryover();
    try {
      await discardDerivedContextState(path.join(this.config.sessionsDir, this.workspaceId));
    } catch (error) {
      throw new Error(
        `The saved bash outputs could not be deleted (${getErrorMessage(error)}). Later commands may still read output from the cleared context.`,
        { cause: error }
      );
    }
  }

  private async discardContextResetCarryover(): Promise<void> {
    try {
      await this.clearPostCompactionState();
    } catch (error) {
      throw new Error(
        `The persisted post-compaction carryover could not be durably discarded (${getErrorMessage(error)}). Pre-reset read/skill context may be re-injected after a restart.`,
        { cause: error }
      );
    }
  }

  private advanceOwnedCompactionAdmission(
    predecessor: CompactionReplacementCapture,
    successor: CompactionReplacementCapture,
    preparing?: CompactionReplacementCapture
  ): void {
    this.messageQueue.advanceCompactionAdmission(predecessor, successor);
    for (const capture of [
      preparing,
      this.activeStreamContext?.admissionCapture,
      this.activeCompactionRequest?.admissionCapture,
    ]) {
      if (
        capture?.nonce === predecessor.nonce &&
        capture.generation === predecessor.generation &&
        capture.cancellationVersion === predecessor.cancellationVersion
      ) {
        delete capture.cancellationVersion;
        Object.assign(capture, successor);
      }
    }
  }

  /**
   * Publishes a turn-start stage warning (#5286) after the turn's user row, under the send's
   * admission like the user row itself, unless the start was superseded or stopped first.
   */
  private async publishTurnStartStage(
    row: MuxMessage,
    readSequence: number,
    admissionCapture: CompactionReplacementCapture | undefined,
    isStreamStartAborted: () => boolean,
    stopFence: () => boolean
  ): Promise<boolean> {
    if (!admissionCapture) return false;
    const accepted = await this.historyService
      .acceptCompactionReplacement(
        this.workspaceId,
        admissionCapture,
        { kind: "append", messages: [row], preserveCancellation: true },
        {
          isCurrent: () => !isStreamStartAborted() && stopFence(),
          onCommitted: () => undefined,
          // A row appended after the turn's history read (a sub-agent report, a queued send) is
          // not in the request: the warning's later sequence would mark it as seen.
          maxHistorySequence: readSequence,
        }
      )
      .catch((error: unknown) => Err(getErrorMessage(error)));
    if (!accepted.success || accepted.data.kind !== "accepted") return false;
    this.emitChatEvent({ ...row, type: "message" });
    this.contextController.onSendAccepted(row, []);
    return true;
  }

  private async appendContextRolloverRows(
    rows: MuxMessage[],
    publish: () => Promise<Result<void>> = async () => {
      const context = this.activeStreamContext;
      const capture = context?.admissionCapture;
      const turn = this.coordinator.turnId;
      const operation = this.coordinator.operationId;
      if (!capture) return Err("Rollover has no original admission frontier.");
      const accepted = await this.historyService.acceptCompactionReplacement(
        this.workspaceId,
        capture,
        { kind: "append", messages: rows, preserveCancellation: true },
        {
          isCurrent: () =>
            this.activeStreamContext === context &&
            this.coordinator.isCurrentTurn(turn) &&
            this.coordinator.isCurrentOperation(operation) &&
            !this.coordinator.closing &&
            !this.coordinator.admissionBlocked,
          onCommitted: () => undefined,
          onContextResetCommitted: (predecessor, successor) => {
            this.advanceOwnedCompactionAdmission(predecessor, successor);
          },
        }
      );
      return !accepted.success
        ? accepted
        : accepted.data.kind === "accepted"
          ? Ok(undefined)
          : Err(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE);
    }
  ): Promise<Result<void>> {
    let appended: Result<void>;
    try {
      appended = await publish();
    } catch (error) {
      appended = Err(getErrorMessage(error));
    }
    // The writer may commit its boundary/fence before reporting an error. Always reconcile
    // afterward: unchanged generations and newer successors remain protected by the store.
    try {
      await this.discardContextResetCarryover();
    } catch (error) {
      // Cleanup cannot undo accepted rows. Preserve the writer's result so success completes
      // rollover bookkeeping instead of inviting a duplicate send; generation checks still
      // exclude stale carryover in this version. Keep the downgrade cleanup failure visible.
      log.error("Carryover cleanup failed after rollover history append", error);
    }
    return appended;
  }

  private async rejectActiveContextBudgetRequest(): Promise<Result<void, SendMessageError>> {
    const turn = this.coordinator.turnId;
    const operation = this.coordinator.operationId;
    const userMessageId = this.activeStreamUserMessageId;
    const history = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return Ok(undefined);
    if (!history.success) return Err(createUnknownSendMessageError(history.error));
    const trigger = history.data.findLast((row) => row.id === userMessageId);
    if (!trigger) return Ok(undefined);
    const updated = await this.historyService.rejectContextBudgetRequest(this.workspaceId, trigger);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return Ok(undefined);
    if (!updated.success) return Err(createUnknownSendMessageError(updated.error));
    const baseline = this.acceptedFileSnapshotBaseline;
    if (baseline && updated.data.some((row) => row.id === baseline.messageId)) {
      baseline.tracking.forget();
      this.acceptedFileSnapshotBaseline = undefined;
    }
    for (const row of updated.data) this.emitChatEvent({ ...row, type: "message" });
    return Ok(undefined);
  }

  /** Emergency retries reuse the accepted user row; never rerun a completed tool to recover context. */
  private async prepareContextRecovery(
    model: string,
    estimate?: number,
    // An edited startup may recover its own request without admitting competing turns.
    editReservation?: PreparationAttempt["editReservation"]
  ): Promise<
    Result<
      | {
          snapshot: RequestAssemblySnapshot;
          request: PreparedStreamMessage;
          /** Send options for the retry. */
          options: SendMessageOptions | undefined;
        }
      | undefined,
      SendMessageError
    >
  > {
    const turn = this.coordinator.turnId;
    const operation = this.coordinator.operationId;
    const userMessageId = this.activeStreamUserMessageId;
    const context = this.activeStreamContext;
    const receipt = this.contextController.capturePreparation();
    if (
      !context ||
      !this.contextController.canRecover(context, model) ||
      this.coordinator.admissionBlocked ||
      this.coordinator.editBlocked(editReservation?.id) ||
      this.coordinator.disposed ||
      this.coordinator.closing
    )
      return Ok(undefined);
    try {
      // StreamManager's completion settles after teardown. Commit its error partial,
      // including any settled fallback tool outputs, before sealing the old window.
      const committed = await this.historyService.commitPartial(this.workspaceId);
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return Ok(undefined);
      if (!committed.success) return Err(createUnknownSendMessageError(committed.error));
      const history = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return Ok(undefined);
      if (!history.success) return Err(createUnknownSendMessageError(history.error));
      const user = history.data.findLast((row) => row.id === userMessageId);
      if (!user) return Ok(undefined);
      const recovery = await this.contextController.prepareRecovery({
        userMessage: user,
        context,
        model,
        estimate,
        history: history.data,
        isCurrent: () =>
          this.coordinator.isCurrentTurn(turn) && this.coordinator.isCurrentOperation(operation),
      });
      if (!recovery.success) return recovery;
      if (!recovery.data) return Ok(undefined);
      const {
        prefixRows,
        dedupedSkills,
        carriedSkills,
        continuation,
        options: retryOptions,
        preludeIds,
        assemblySnapshot,
      } = recovery.data;
      // Snapshot/payload rows are part of the accepted request, not just its
      // fixed trigger. Preserve their roles and rebind server-owned ID references.
      let copiedFileBaseline: AgentSession["acceptedFileSnapshotBaseline"];
      const requestPrelude = [...preludeIds].flatMap((id) => {
        const row = history.data.findLast((message) => message.id === id);
        // Tolerant history parsing can drop a damaged snapshot or payload while
        // retaining its trigger. Don't let stale references prevent recovery.
        if (
          !id ||
          !row ||
          !(
            isSyntheticSnapshotUserMessage(row) ||
            (row.role === "assistant" && row.metadata?.synthetic === true)
          )
        ) {
          log.warn("Skipping damaged context-budget request prelude", {
            workspaceId: this.workspaceId,
          });
          return [];
        }
        const newId = randomUUID();
        if (this.acceptedFileSnapshotBaseline?.messageId === id) {
          copiedFileBaseline = { ...this.acceptedFileSnapshotBaseline, messageId: newId };
        }
        continuation.parts = continuation.parts.map((part) =>
          part.type === "text" ? { ...part, text: part.text.replaceAll(id, newId) } : part
        );
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        const { historySequence: _preludeSequence, ...rowMetadata } = row.metadata!;
        return {
          ...row,
          id: newId,
          metadata: {
            ...rowMetadata,
            uiVisible: false,
            ...(rowMetadata.mcpPromptSnapshot
              ? {
                  mcpPromptSnapshot: {
                    ...rowMetadata.mcpPromptSnapshot,
                    invokingMessageId: continuation.id,
                  },
                }
              : {}),
          },
        };
      });
      // Retry the accepted skill instructions, not their dynamic commands.
      const acceptedPrelude = [...dedupedSkills, ...requestPrelude];
      // A smaller fallback can reject snapshots that fit the primary. Admit the
      // complete copied payload before clearing state or sealing the old window;
      // neither dynamic skill commands nor other accepted inputs may be rerun.
      const fitted = await fitCarriedSkillSnapshots(carriedSkills, async (carried) => {
        const prelude = [...prefixRows, ...carried, ...acceptedPrelude];
        const fits = await this.contextController.checkFreshRequest(
          continuation,
          model,
          retryOptions,
          prelude,
          context.providersConfig
        );
        if (!fits.success) return fits;
        const rows = [...prelude, continuation];
        const retryMemoryConsent = await this.createRoutedMemoryConsent(
          context.routedConsentRejection
        );
        return await this.prepareRolloverRequest(
          rows,
          model,
          retryOptions,
          assemblySnapshot,
          context.agentInitiated,
          context.goalKind,
          context.goalId,
          context.taskTurnKind,
          undefined,
          undefined,
          // The fresh window copies the routed turn's snapshot rows: the class
          // provider must not receive them without the turn's consent verdict.
          this.bindRolloverConsentGate(context.routedConsentRejection, rows, retryMemoryConsent),
          retryMemoryConsent
        );
      });
      // Only the admitted candidate was left alive: dispose it unless it is handed off.
      let transferred = false;
      await using _candidateOwner = {
        [Symbol.asyncDispose]: async () => {
          if (fitted.success && !transferred) await fitted.data.value[Symbol.asyncDispose]();
        },
      };
      if (
        !this.coordinator.isCurrentTurn(turn) ||
        !this.coordinator.isCurrentOperation(operation) ||
        this.activeStreamContext !== context ||
        !this.contextController.validatePreparation(receipt) ||
        this.coordinator.admissionBlocked ||
        this.coordinator.editBlocked(editReservation?.id) ||
        this.coordinator.disposed ||
        this.coordinator.closing
      )
        return Ok(undefined);
      if (!fitted.success) return fitted;
      const retryRequestPrelude = [...fitted.data.carried, ...acceptedPrelude];
      // The retry owns its skill copies too: a terminal rejection must quarantine them.
      continuation.metadata = {
        ...continuation.metadata,
        requestPreludeMessageIds: retryRequestPrelude.map((row) => row.id),
      };
      const rows = [...prefixRows, ...retryRequestPrelude, continuation];
      await this.applyContextResetSideEffects({ deferCarryoverDiscard: true });
      if (
        !this.coordinator.isCurrentTurn(turn) ||
        !this.coordinator.isCurrentOperation(operation) ||
        this.activeStreamContext !== context ||
        !this.contextController.validatePreparation(receipt) ||
        this.coordinator.admissionBlocked ||
        this.coordinator.disposed ||
        this.coordinator.closing
      )
        return Ok(undefined);
      const appended = await this.appendContextRolloverRows(rows);
      if (
        !this.coordinator.isCurrentTurn(turn) ||
        !this.coordinator.isCurrentOperation(operation) ||
        this.coordinator.closing ||
        !this.contextController.validatePreparation(receipt)
      )
        return Ok(undefined);
      if (!appended.success) return Err(createUnknownSendMessageError(appended.error));
      // Only the copied snapshot belongs in the new window. Its accepted bytes—not a newer
      // disk read or tool-tracked hash—must drive subsequent external-edit notifications.
      copiedFileBaseline?.tracking.restore();
      this.acceptedFileSnapshotBaseline = copiedFileBaseline;
      this.contextController.clearBudgetState();
      this.onContextWindowRollover?.();
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return Ok(undefined);
      for (const row of rows) this.emitChatEvent({ ...row, type: "message" });
      transferred = true;
      return Ok({ snapshot: assemblySnapshot, request: fitted.data.value, options: retryOptions });
    } catch (error) {
      return Err(createUnknownSendMessageError(getErrorMessage(error)));
    }
  }

  /**
   * Consent gate for a token-budget rollover request. Prepared requests bake
   * their turn options in at preparation (`PreparedStreamMessage.start()`
   * reuses them), so the routed turn's gate has to be bound HERE — at both
   * rollover sites, the proactive on-send one and the budget-failure retry —
   * armed when the fresh window's rows carry project-scope snapshot content,
   * the same arming rule as streamWithHistory's request scan. Unrouted turns
   * (no gate) bind nothing.
   */
  private bindRolloverConsentGate(
    routedConsentRejection: RoutedConsentRejection | undefined,
    rows: MuxMessage[],
    memoryConsent?: RoutedMemoryConsent
  ): StreamMessageOptions["preDispatchConsentGate"] {
    if (routedConsentRejection == null) return undefined;
    const carriesProjectContent = messagesCarryProjectSkillContent(rows);
    return (context) =>
      routedConsentRejection(
        carriesProjectContent ||
          memoryConsent?.carriesProjectSkillContent === true ||
          gateContextCarriesProjectSkillContent(context),
        context?.midStream === true
      );
  }

  private async prepareRolloverRequest(
    messages: MuxMessage[],
    modelString: string,
    options: SendMessageOptions | undefined,
    snapshot: RequestAssemblySnapshot,
    agentInitiated: boolean | undefined,
    goalKind: GoalSyntheticMessageKind | undefined,
    goalId: string | undefined,
    taskTurnKind: TaskTurnKind | undefined,
    signal?: AbortSignal,
    /** StreamMessageOptions.sentRowAtMs; context recovery retries a request and passes none. */
    sentRowAtMs?: number,
    // The request is built NOW (turn options included), not at start(): a
    // routed turn's consent gate must be part of the preparation.
    preDispatchConsentGate?: StreamMessageOptions["preDispatchConsentGate"],
    // Same routed turn's memory channel (createRoutedMemoryConsent).
    memoryConsent?: RoutedMemoryConsent
  ): Promise<Result<PreparedStreamMessage, SendMessageError>> {
    if (!this.aiService.prepareStreamMessage)
      return Err({
        type: "context_budget_blocked",
        message: "Full request preparation is unavailable; use /compact or restart.",
      });
    const cache = new Map<string, CachedMemoryContext>();
    // The rows open the new window, so its first row keys the saved context.
    const windowKey = contextWindowKey(messages);
    const experiments = this.liveExperimentSet();

    const providersConfig = this.getProvidersConfigSafe();
    const minThinkingLevel = resolveMinimumThinkingLevel(
      modelString,
      lookupMinThinkingLevelOverride(
        this.config.loadConfigOrDefault().minThinkingLevelByModel,
        modelString
      ),
      providersConfig
    );
    // Abort unfinished assembly, not a ready request: failed rollback can force its delivery.
    // Ready candidates use explicit cancellation guards/disposal; shutdown remains permanent.
    const admissionController = new AbortController();
    const cancelAdmission = () => admissionController.abort(signal?.reason);
    const detachAdmissionCancellation = () => signal?.removeEventListener("abort", cancelAdmission);
    if (signal?.aborted) cancelAdmission();
    else signal?.addEventListener("abort", cancelAdmission, { once: true });
    const optionsMuxMetadata = options?.muxMetadata as MuxMessageMetadata | undefined;
    const lastUserMessage = findLastRetryUserMessage(messages);
    let prepared: Result<PreparedStreamMessage, SendMessageError>;
    try {
      prepared = await this.aiService.prepareStreamMessage({
        workspaceId: this.workspaceId,
        messages,
        preDispatchConsentGate,
        modelString,
        abortSignal: signal
          ? AbortSignal.any([this.closingSignal, admissionController.signal])
          : this.closingSignal,
        thinkingLevel: options?.thinkingLevel
          ? enforceThinkingPolicy(
              modelString,
              options.thinkingLevel,
              minThinkingLevel,
              providersConfig
            )
          : undefined,
        minThinkingLevel,
        reasoningMode: options?.reasoningMode,
        toolPolicy: options?.toolPolicy,
        additionalSystemContext: options?.additionalSystemContext,
        additionalSystemInstructions: options?.additionalSystemInstructions,
        maxOutputTokens: options?.maxOutputTokens,
        muxProviderOptions: getSendProviderOptions(options),
        agentInitiated,
        agentId: options?.agentId,
        acpPromptId:
          normalizeAcpPromptId(options?.acpPromptId) ?? extractAcpPromptId(optionsMuxMetadata),
        delegatedToolNames:
          normalizeDelegatedToolNames(options?.delegatedToolNames) ??
          extractAcpDelegatedTools(optionsMuxMetadata),
        muxMetadata: resolveStreamMuxMetadata(
          optionsMuxMetadata,
          lastUserMessage?.metadata?.muxMetadata,
          messages
        ),
        // The prepared request builds its tools now, so it needs the origin streamWithHistory
        // resolves for the same turn: a process wake's window runs as the wake did.
        turnOrigin: resolveTurnOrigin(optionsMuxMetadata, lastUserMessage, agentInitiated),
        sentRowAtMs,
        recordFileState: this.fileChangeTracker.record.bind(this.fileChangeTracker),
        recordProposedPlan: this.recordProposedPlan,
        postCompactionAttachments: null,
        resolveMemoryContext: async (model) => {
          const memoryContext = await this.resolveMemoryContext(
            model,
            {
              excludeProjectSkillContent: memoryConsent?.excludeProjectSkillContent === true,
            },
            cache,
            { windowKey },
            experiments
          );
          if (memoryConsent && memoryContext?.carriesProjectSkillContent === true) {
            memoryConsent.carriesProjectSkillContent = true;
          }
          return memoryContext;
        },
        memoryWritesCarryProjectSkillContent: messagesCarryProjectSkillContent(messages),
        excludeProjectSkillContent: memoryConsent?.excludeProjectSkillContent === true,
        projectSkillContentStillReadable:
          memoryConsent !== undefined
            ? () => this.isRoutedProjectSkillTurnStillTrusted()
            : undefined,
        workspaceGoalService: this.workspaceGoalService,
        goalTurnKind: goalKind,
        goalTurnGoalId: goalId,
        taskTurnKind,
        disableWorkspaceAgents: options?.disableWorkspaceAgents,
        strictAgentResolution: options?.strictAgentResolution,
        hasQueuedMessages: this.hasQueuedMessages.bind(this),
        getQueuedInputStopCause: this.getQueuedInputStopCause.bind(this),
        queueSettledStepInput: this.queueSettledStepInput.bind(this),
        contextBudgetRolloverAvailable:
          this.contextController.isTokenBudgetActive(options, (id) => experiments.has(id)) &&
          this.contextController.autoCompactionThreshold(modelString) < 1,
        enabledExperiments: experiments,
        onStepSettled: this.contextController.stepSettlement({ kind: "prepared" }),
        requestAssemblySnapshot: snapshot,
      });
    } finally {
      detachAdmissionCancellation();
    }
    if (prepared.success && admissionController.signal.aborted) {
      await prepared.data[Symbol.asyncDispose]();
      return Err(
        createUnknownSendMessageError("Request preparation was canceled before admission.")
      );
    }
    if (!prepared.success)
      return prepared.error.type === "context_budget_exceeded"
        ? Err({
            type: "context_budget_blocked",
            message: `The complete request does not fit in a fresh context window for ${prepared.error.model}. Shorten system instructions or tool schemas, or choose a larger model.`,
          })
        : prepared;
    return Ok({
      start: async (startOptions) => {
        // The candidate's snapshot is the new window's frozen memory context and experiment
        // set. Save them before the stream: a restart during this turn must not rebuild the
        // window's bytes.
        this.memoryContextByModelString = cache;
        this.windowExperiments = experiments;
        this.unverifiedExperimentsWindowKey = undefined;
        await this.persistWindowState(cache, windowKey, { force: true });
        return prepared.data.start(startOptions);
      },
      [Symbol.asyncDispose]: () => prepared.data[Symbol.asyncDispose](),
    });
  }

  /** Sealed tool-end continuation shared by the mid-stream and resume-hydration paths. */
  private enqueueContextContinuation(args: {
    admissionCapture?: CompactionReplacementCapture;
    text: string;
    dedupeKey: string;
    options: SendMessageOptions;
    model: string;
    muxMetadata: MuxMessageMetadata;
    autoModelRouting?: AutoModelRoutingRecord;
    goalKind?: GoalSyntheticMessageKind;
    goalId?: string;
    taskTurnKind?: TaskTurnKind;
  }): string | undefined {
    const options: ResolvedSendMessageOptions = {
      // A continuation is a fresh send: it keeps the turn's configuration, never the
      // triggering message's payload. A replayed editMessageId made sendMessage refuse the
      // Continue as a stale edit and drop it silently; attachments would be re-sent. ACP
      // fields stay dropped: the ACP prompt resolves at the first stream-end, so nothing
      // correlates the continuation or answers its delegated tool calls (they would hang).
      ...pickStartupRetrySendOptions(args.options),
      // The live Chat Instructions snapshot ("" = disabled) is turn configuration: without it
      // the request builder reloads a disk copy whose opt-out save may still be pending.
      ...(args.options.additionalSystemContext !== undefined
        ? { additionalSystemContext: args.options.additionalSystemContext }
        : {}),
      ...(args.autoModelRouting != null ? { autoModelRoutingRecord: args.autoModelRouting } : {}),
      model: args.model,
      queueDispatchMode: "tool-end",
      muxMetadata: args.muxMetadata,
    };
    const queued = this.messageQueue.addOnce(args.text, options, args.dedupeKey, {
      acceptanceOrigin: "automatic",
      // This is continuation of the admitted stream, not newly authored input.
      readCompactionAdmission: () =>
        Promise.resolve(
          args.admissionCapture
            ? Ok(args.admissionCapture)
            : Err("Continuation has no original admission frontier.")
        ),
      synthetic: true,
      agentInitiated: true,
      sealed: true,
      goalKind: args.goalKind,
      goalId: args.goalId,
      taskTurnKind: args.taskTurnKind,
    });
    // addOnce keys are unique in the queue, so this resolves the exact entry just added.
    return queued ? this.messageQueue.getEntryIdByDedupeKey(args.dedupeKey) : undefined;
  }

  /**
   * Persist a manual user message + emit a stream-error chat event when a
   * pre-stream gate (e.g. the unpriced-model budget gate) rejects a send.
   *
   * Without this, queue-dispatched manual sends silently disappear: the
   * caller (`sendQueuedMessages`) has already removed the message from the
   * queue before invoking `sendMessage`, so a bare `Err` return drops the
   * user's typed input with no visible feedback. Persisting + emitting both
   * the user message and the stream error gives the user a chat-history
   * record of what they sent and a clear explanation of why it was blocked.
   *
   * Best-effort: failures to persist/emit are logged and swallowed so the
   * caller still gets the original gate error back, which preserves the
   * existing turn-phase / IDLE bookkeeping in `sendQueuedMessages`.
   *
   * Returns `true` if an actionable user message was actually present (text
   * and/or attachments) — the caller uses this to decide whether to run the
   * goal-safety hook. An empty payload (blank submit / invalid options) is
   * not a real intervention and must not pause an active goal (Codex P2
   * PRRT_kwDOPxxmWM5_tUsx).
   */
  private async preserveRejectedManualSend(
    message: string,
    options: (SendMessageOptions & { fileParts?: FilePart[] }) | undefined,
    rejection: SendMessageError,
    // Only the row's publication and durability are recorded here, so a
    // caller without a prepared turn (a refused follow-up redispatch) can
    // pass a bookkeeping record instead of a full attempt.
    attempt: Pick<PreparationAttempt, "inputPublication" | "durability">,
    capture: CompactionReplacementCapture | undefined,
    isAdmissionStale: () => boolean,
    enqueuedAtMs: number | undefined,
    sendIdentities: readonly SendIdentity[],
    /** Receives the in-lock send id decision of the rejected input's row. */
    onSendIdDecision: (decision: SendIdDecision) => void
  ): Promise<boolean> {
    if (this.coordinator.disposed) {
      return false;
    }
    // Plan-review feedback is refused as a whole: planReviewSubmitFeedback reports send_failed
    // and the client keeps its drafts to resend. The copy below keeps no metadata, so it would
    // become an ordinary editable message that duplicates the visible turn on that retry and
    // puts conflicting review context in front of the model. Surface the refusal only.
    if (carriesPlanReviewMetadata(options?.muxMetadata)) {
      this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(rejection)));
      return false;
    }
    const trimmed = message.trim();
    const fileParts = options?.fileParts ?? [];
    const additionalParts = fileParts.map((part) => ({
      type: "file" as const,
      url: part.url,
      mediaType: part.mediaType,
      filename: part.filename,
    }));
    if (trimmed.length === 0 && additionalParts.length === 0) {
      // Empty payload — nothing to preserve and no actionable intervention to
      // attribute to the user. The empty-message rejection further down in
      // sendMessage would normally catch this, but if the gate fires first we
      // still need to stay defensive.
      return false;
    }
    // True only once the row is durably in history: callers gate marker
    // cleanup (dispatchPendingFollowUp's pendingFollowUp is the ONLY other
    // durable copy of the prompt) and goal-safety pauses on it, so a failed
    // append must report false — logging alone would let the caller delete
    // the prompt's last copy.
    let persisted = false;
    try {
      const typedMuxMetadata = options?.muxMetadata as MuxMessageMetadata | undefined;
      const userMessage = createMuxMessage(
        createUserMessageId(),
        "user",
        trimmed,
        {
          // Stamp authoring metadata like accepted turns do: goal-safety
          // reconciliation reads it after a restart to classify this row as
          // pre-goal (queued before the goal existed) vs a real intervention.
          // Without it a rejected queued send would pause a never-driven goal
          // on the next getGoal.
          // Record time on the wall clock: goal reconciliation compares it with goal times (#7282).
          timestamp: nodeClock.nowMs(),
          // A rejected skill invocation keeps its invocation metadata: this
          // preserved row is the ONLY transcript record of the send, and for
          // queued skills `message` is the rewritten model-facing prompt —
          // without rawCommand the user's typed "/skill args" and its badge
          // are lost. Other metadata types stay off (a compaction-request
          // stamp on a plain rejected row would confuse compaction detection).
          ...(typedMuxMetadata?.type === "agent-skill" ? { muxMetadata: typedMuxMetadata } : {}),
          // Atomic with the row (unlike the preference-file abandon marker
          // below, which a crash between the two writes can lose): startup
          // recovery must never replay a send its gate rejected.
          preStreamRejected: true,
          ...(enqueuedAtMs != null ? { enqueuedAtMs } : {}),
        },
        additionalParts.length > 0 ? additionalParts : undefined
      );
      const persistedMessage =
        rejection.type === "context_budget_blocked" || rejection.type === "context_budget_exceeded"
          ? createContextBudgetRejectedMessage(userMessage)
          : userMessage;
      // A sequence is allocated before append opens the file. Only the publication receipt
      // distinguishes a visible rejected input from a draft that still needs restoration.
      attempt.inputPublication = persistedMessage;
      let appendResult: Result<void>;
      if (capture) {
        const accepted = await this.historyService.acceptCompactionReplacement(
          this.workspaceId,
          capture,
          { kind: "append", messages: [persistedMessage], preserveCancellation: true },
          {
            isCurrent: () => !isAdmissionStale() && !this.coordinator.closing,
            onCommitted: () => {
              attempt.durability = "durable";
              return undefined;
            },
            // The rejected input's row records the send like an accepted one: a retry of it
            // finds the row instead of adding a second copy.
            ...(sendIdentities.length > 0
              ? { sendIds: { identities: sendIdentities, onDecision: onSendIdDecision } }
              : {}),
          }
        );
        appendResult = accepted.success
          ? accepted.data.kind === "accepted"
            ? Ok(undefined)
            : Err(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE)
          : accepted;
      } else {
        // prepareMessage always captures its admission frontier before any gate can reject, so
        // a send carrying ids never reaches this unchecked append.
        assert(sendIdentities.length === 0, "a rejected send with ids needs the in-lock append");
        appendResult = await this.historyService.appendToHistory(
          this.workspaceId,
          persistedMessage
        );
      }
      if (appendResult.success) attempt.durability = "durable";
      if (!appendResult.success) {
        log.warn("Failed to persist user message after pre-stream gate rejection", {
          workspaceId: this.workspaceId,
          error: appendResult.error,
        });
      } else {
        // Durable from this point even if the marker write below throws: the
        // row-atomic preStreamRejected stamp already gates startup recovery.
        persisted = true;
        // The preserved row is a REJECTED send, not an interrupted one:
        // without a durable abandon marker, startup recovery would treat this
        // tail user row as an interrupted request and resumeStream() it on
        // the ambient model — bypassing the very gate (class routing,
        // pricing, PDF) that rejected it.
        await this.persistStartupAutoRetryAbandon("pre_stream_rejected", persistedMessage.id);
        if (!this.coordinator.disposed) {
          this.emitChatEvent({ ...persistedMessage, type: "message" });
        }
      }
    } catch (error) {
      log.warn("Unexpected error persisting user message after pre-stream gate rejection", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
    if (!this.coordinator.disposed) {
      const streamError = buildStreamErrorEventData(rejection);
      this.emitChatEvent(createStreamErrorMessage(streamError));
    }
    return persisted;
  }

  /**
   * Seed `lastUsageState` from persisted history so the compaction monitor
   * can trigger on-send compaction even when no live stream has occurred yet
   * (e.g., after an app restart). Walks the last N messages backwards to find
   * the most recent assistant message carrying `contextUsage` metadata.
   *
   * This is a lazy one-shot: called from `sendMessage` only when
   * `lastUsageState` is still undefined.
   */
  private async seedUsageStateFromHistory(): Promise<void> {
    if (this.lastUsageState !== undefined) {
      return;
    }

    try {
      // Seed from the active compaction epoch only. Using a generic tail read can
      // accidentally pull context usage from pre-boundary assistant rows after
      // compaction, which makes post-compaction turns immediately re-compact.
      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      if (!historyResult.success) {
        return;
      }

      // Walk backwards to find the most recent message with contextUsage.
      for (let i = historyResult.data.length - 1; i >= 0; i--) {
        const msg = historyResult.data[i];
        const meta = msg.metadata;
        if (!meta?.contextUsage || !meta.model) {
          continue;
        }

        this.lastSystemMessageTokens = meta.systemMessageTokens;
        this.updateUsageStateFromModelUsage({
          model: meta.model,
          usage: meta.contextUsage,
          providerMetadata: meta.contextProviderMetadata ?? meta.providerMetadata,
          live: false,
        });
        return;
      }
    } catch {
      // Best-effort: seeding is an optimization so the compaction monitor
      // works after restart. If it fails, the first live stream-end will
      // populate lastUsageState and compaction kicks in from then on.
    }
  }

  /**
   * Whether this workspace's heartbeat is still set and enabled.
   * Resolves legacy id-less rows by path, as WorkspaceService does. Strict: throws when config
   * cannot be read, so no caller treats a read failure as "turned off".
   */
  private isHeartbeatOnOnDisk(): boolean {
    const found = this.config.findWorkspace(this.workspaceId, { throwOnError: true });
    if (!found) return false;
    const workspaces = this.config
      .loadConfigOrDefault({ throwOnError: true })
      .projects.get(found.projectPath)?.workspaces;
    const workspace =
      workspaces?.find((entry) => entry.id === this.workspaceId) ??
      // Path fallback for legacy entries without a stable ID only: an entry at this path with
      // another ID is a replacement workspace (paths are reusable after deletion).
      workspaces?.find((entry) => entry.path === found.workspacePath && !entry.id);
    return workspace?.heartbeat?.enabled === true;
  }

  /**
   * Startup recovery dispatches through this session's internal send path, which bypasses
   * WorkspaceService.sendMessage's archived guard, so an archive that lands while a recovery
   * step awaits disk I/O would otherwise start a hidden stream. Re-read the durable state right
   * before dispatching: dispose() reaches only transient recovery sessions, not a session a
   * client had already created when housekeeping scheduled the recovery on it.
   */
  private isWorkspaceArchivedOnDisk(): boolean {
    const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), this.workspaceId);
    return (
      entry != null && isWorkspaceArchived(entry.workspace.archivedAt, entry.workspace.unarchivedAt)
    );
  }

  /** Layers for auto-compaction resolution. */
  private getCompactionResolverInputs(): {
    agentAiDefaults?: AgentAiDefaults;
    minThinkingLevelByModel?: Record<string, ThinkingLevel>;
    compactBucket?: AgentAiSettingsLayerValues;
  } {
    const cfg = this.config.loadConfigOrDefault();
    const workspaceMatch = this.config.findWorkspace(this.workspaceId);
    const project = workspaceMatch ? cfg.projects.get(workspaceMatch.projectPath) : undefined;
    const workspaceEntry = project?.workspaces.find(
      (workspace) => workspace.id === this.workspaceId
    );
    const compactBucket = workspaceEntry?.aiSettingsByAgent?.compact;
    return {
      agentAiDefaults: cfg.agentAiDefaults,
      minThinkingLevelByModel: cfg.minThinkingLevelByModel,
      compactBucket: compactBucket ? targetWorkspaceBucketToLayer(compactBucket) : undefined,
    };
  }

  /**
   * A user-built compaction request (`/compact` plus a follow-up, or compact-and-retry after
   * a context overflow) is never routed itself, but the follow-up it carries is the user's
   * real prompt and would otherwise redispatch on the composer model without a badge.
   * Classify it once here; the redispatch reuses the stored decision.
   */
  private async withAutoRoutedFollowUp(
    metadata: Extract<MuxMessageMetadata, { type: "compaction-request" }>,
    options: ResolvedSendMessageOptions,
    dimensions: AutoModelRoutingDimensions,
    signal: AbortSignal | undefined,
    attempt: PreparationAttempt
  ): Promise<Extract<MuxMessageMetadata, { type: "compaction-request" }>> {
    const followUp = metadata.parsed.followUpContent;
    if (followUp == null || followUp.autoModelRouting != null) return metadata;
    // Classify the text the redispatch will actually send: review notes are formatted into
    // the prompt there (prepareUserMessageForSend), so a review-only follow-up is a real
    // prompt, not an empty one.
    const prompt = prepareUserMessageForSend({
      // Persisted follow-ups are untyped on disk; a missing text must not throw here.
      text: followUp.text ?? "",
      reviews: followUp.reviews,
    }).finalText.trim();
    // An attachment-only follow-up still goes through routing so its fallback record
    // (and badge) survive the redispatch, exactly like an attachment-only send.
    if (!prompt && !(followUp.fileParts?.length ?? 0)) return metadata;
    // The flags are the /compact send's, from the composer. A one-shot send rebuilt as this
    // follow-up opted its own explicit choices out, as prepareMessagePayload does for a live one.
    const followUpDimensions: AutoModelRoutingDimensions = {
      model: dimensions.model && followUp.skipSkillModelRouting !== true,
      thinkingLevel: dimensions.thinkingLevel && followUp.explicitThinkingLevel !== true,
    };
    if (!followUpDimensions.model && !followUpDimensions.thinkingLevel) return metadata;
    const routed = await this.resolveAutoModelRouting(
      prompt,
      { ...options, model: followUp.model, thinkingLevel: followUp.thinkingLevel },
      followUpDimensions,
      signal,
      attempt
    );
    if (routed.autoModelRoutingRecord == null) return metadata;
    return {
      ...metadata,
      parsed: {
        ...metadata.parsed,
        followUpContent: {
          ...followUp,
          model: routed.model,
          ...(routed.thinkingLevel !== undefined ? { thinkingLevel: routed.thinkingLevel } : {}),
          autoModelRouting: routed.autoModelRoutingRecord,
        },
      },
    };
  }

  // Request construction stays session-owned: it resolves live workspace compact settings
  // through the provider/auth-aware configuration view shared with ordinary session sends.
  private buildAutoCompactionRequest(params: {
    followUpContent: CompactionFollowUpRequest;
    baseOptions: SendMessageOptions;
    reason: "on-send" | "mid-stream";
  }): {
    messageText: string;
    metadata: MuxMessageMetadata;
    sendOptions: SendMessageOptions;
    agentInitiated: boolean;
  } {
    // Unified resolution for agent "compact": the workspace's compact bucket
    // and configured compact defaults win over the active stream's settings
    // (parent runtime) — the stream's level was chosen for its model, not the
    // compaction model. Callers pass the stream settings in baseOptions; avoid
    // ambient session state here because the current stream is cleared before
    // compaction and could go stale.
    const inputs = this.getCompactionResolverInputs();
    const resolved = resolveAgentAiSettings({
      targetAgentId: "compact",
      profile: "interactive",
      agentAiDefaults: inputs.agentAiDefaults,
      targetWorkspaceSettings: inputs.compactBucket,
      parentRuntime: {
        model: params.baseOptions.model,
        thinkingLevel: coerceThinkingLevel(params.baseOptions.thinkingLevel),
        reasoningMode: coerceOpenAIReasoningMode(params.baseOptions.reasoningMode),
        serviceTier: params.baseOptions.serviceTier,
      },
      providersConfig: this.getProvidersConfigSafe(),
      minThinkingLevelByModel: inputs.minThinkingLevelByModel,
    });

    const sendOptions: SendMessageOptions = {
      ...params.baseOptions,
      agentId: "compact",
      // This internal request intentionally runs the hidden compact agent, so the
      // caller's strict explicit-agent gate must not apply to it. The post-compaction
      // follow-up re-arms strictness via pickPreservedSendOptions.
      strictAgentResolution: undefined,
      skipAiSettingsPersistence: true,
      model: resolved.selected.model,
      // Effective (clamped) thinking: this internal request skips persistence,
      // so there is no user preference to preserve.
      thinkingLevel: resolved.effective.thinkingLevel,
      ...(resolved.selected.serviceTier != null
        ? { serviceTier: resolved.selected.serviceTier }
        : {}),
      // Selected reasoning; the send path re-gates per model/route.
      ...(resolved.selected.reasoningMode != null
        ? { reasoningMode: resolved.selected.reasoningMode }
        : {}),
      maxOutputTokens: undefined,
      toolPolicy: [{ regex_match: ".*", action: "disable" }],
    };

    const followUpContent: CompactionFollowUpRequest =
      params.reason === "mid-stream"
        ? {
            ...params.followUpContent,
            dispatchOptions: {
              ...params.followUpContent.dispatchOptions,
              // Mid-stream compaction resumes with a generated "Continue" sentinel; unlike
              // on-send compaction, it is not the user's original prompt completing.
              source: "internal-resume",
            },
          }
        : params.followUpContent;

    const messageText = buildCompactionMessageText({ followUpContent });

    const metadata: MuxMessageMetadata = {
      type: "compaction-request",
      rawCommand: "/compact",
      commandPrefix: "/compact",
      parsed: {
        model: sendOptions.model,
        followUpContent,
      },
      requestedModel: sendOptions.model,
      source: "auto-compaction",
      displayStatus: {
        emoji: "🔄",
        message:
          params.reason === "on-send"
            ? "Auto-compacting before sending..."
            : "Auto-compacting to continue...",
      },
    };

    return {
      messageText,
      metadata,
      sendOptions,
      agentInitiated: true,
    };
  }

  private async sendCompactionRequest(
    request: ContextDispatchRequest,
    continuation: CompactionContinuation
  ): Promise<void> {
    const streamContext = continuation.stream;
    const sendResult = await this.sendMessage(request.messageText, request.sendOptions, {
      acceptanceOrigin: "automatic",
      // Continue the captured turn, never acquire a newer Stop frontier.
      readCompactionAdmission: () =>
        Promise.resolve(
          streamContext.admissionCapture
            ? Ok(streamContext.admissionCapture)
            : Err("Continuation has no original admission frontier.")
        ),
      admissionStale: continuation.admissionStale,
      synthetic: true,
      agentInitiated: request.agentInitiated,
      goalKind: request.goalKind,
      goalId: request.goalId,
      // Whether it compacts or simply continues, the replacement reads the
      // routed stream's project content (possibly on the class model): it
      // keeps verifying that stream's consent at startup, at dispatch and per
      // step, like the legacy mid-stream compaction request does.
      inheritedConsentRejection: streamContext.routedConsentRejection,
      taskTurnKind: request.taskTurnKind,
    });
    if (continuation.admissionStale()) return;
    if (continuation.failureDisposition === "continuous-fallback") {
      if (!sendResult.success && !sendResult.failureHandled)
        this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(sendResult.error)));
      return;
    }
    if (!sendResult.success) {
      log.warn("Failed to dispatch mid-stream compaction request", {
        workspaceId: this.workspaceId,
        error: sendResult.error,
      });

      const failureType = sendResult.error.type;
      const handledByNestedSend = sendResult.failureHandled === true;

      if (!handledByNestedSend) {
        // A workspace-turn interrupt or a hard timeout stops without cancelCompaction, so
        // admissionStale stays false and the dispatch fails as a retryable refusal: only the
        // interrupted stream's Stop count shows that the turn was stopped.
        await this.handleStreamFailureForAutoRetry(
          {
            type: failureType,
            message: this.extractRetryFailureMessage(sendResult.error),
          },
          undefined,
          streamContext.admissionAutoRetryStops
        );
        await this.updateStartupAutoRetryAbandonFromFailure(
          failureType,
          continuation.interruptedUserMessageId,
          this.extractRetryFailureMessage(sendResult.error)
        );
      }

      if (
        !handledByNestedSend ||
        failureType === "runtime_not_ready" ||
        failureType === "runtime_start_failed"
      ) {
        // Mid-stream compaction already interrupted the original turn. Surface the
        // nested dispatch failure so the user gets an explicit retry/error affordance.
        const streamError = buildStreamErrorEventData(sendResult.error);
        this.emitChatEvent(createStreamErrorMessage(streamError));
      }
    }
  }

  /**
   * Composer Auto: classify the prompt's difficulty and swap in the chosen tier's
   * model and/or thinking level, each only when the composer opted that dimension
   * into Auto. Every failure keeps the composer's concrete choices, so the returned
   * options are always streamable; the record explains what happened.
   */
  private async resolveAutoModelRouting(
    prompt: string,
    options: ResolvedSendMessageOptions,
    dimensions: AutoModelRoutingDimensions,
    signal: AbortSignal | undefined,
    attempt: PreparationAttempt
  ): Promise<ResolvedSendMessageOptions> {
    const experimentEnabled = this.windowExperimentSet().has(EXPERIMENT_IDS.AUTO_MODEL_ROUTING);
    if (!experimentEnabled) return options;

    const fallback = (
      record: Omit<AutoModelRoutingRecord, "requestedFallbackModel" | "model">
    ) => ({
      ...options,
      autoModelRoutingRecord: {
        requestedFallbackModel: options.model,
        model: options.model,
        ...record,
      },
    });
    if (!this.autoModelRouter) {
      return fallback({ status: "fallback", reason: "Evaluator unavailable in this session" });
    }
    // An attachment-only send gives the evaluator nothing to judge; skip the paid round-trip.
    if (prompt.length === 0) {
      return fallback({
        status: "fallback",
        reason: "Attachment-only send has no prompt text to classify",
      });
    }

    const { tiers, evaluationModel } = normalizeAutoModelRoutingConfig(
      this.config.loadConfigOrDefault().autoModelRouting
    );
    // Only the opted-in dimensions can change the turn; without a mapped tier in one
    // of them no answer matters, so skip the paid round-trip.
    const routable = (tier: AutoModelRoutingTier) => ({
      model: dimensions.model && tier.model != null,
      thinkingLevel: dimensions.thinkingLevel && tier.thinkingLevel != null,
    });
    if (tiers.every((tier) => !routable(tier).model && !routable(tier).thinkingLevel)) {
      return fallback({
        status: "fallback",
        reason: dimensions.model
          ? "No difficulty tier has a model mapped"
          : "No difficulty tier has a thinking level mapped",
      });
    }
    // The evaluation itself is paid: a budgeted goal must not spend on an evaluator it
    // cannot price, the same rule the tier model meets below.
    const evaluatorPricingGate = await this.workspaceGoalService?.assertPricedModelForBudgetedGoal(
      this.workspaceId,
      evaluationModel
    );
    if (evaluatorPricingGate && !evaluatorPricingGate.success) {
      return fallback({
        status: "fallback",
        reason: `${evaluationModel} has no pricing data for the budgeted goal`,
      });
    }
    const decision = await this.autoModelRouter.classify({
      prompt,
      recentUserMessages: await this.collectRecentUserPrompts(),
      tiers,
      evaluationModel,
      signal,
    });
    // The evaluation is a paid request outside StreamManager; bill it to the workspace
    // before any fallback, since the tokens were spent either way.
    const billEvaluator = async (
      usage: AutoModelRoutingDecision["usage"],
      providerMetadata: Record<string, unknown> | undefined
    ) => {
      const billed = await this.sessionUsageService?.recordHeadlessUsage(
        this.workspaceId,
        evaluationModel,
        usage,
        providerMetadata,
        { analyticsSource: "auto_model_routing" }
      );
      this.deferEvaluatorGoalCharge(attempt, billed ? getTotalCost(billed.usage) : undefined);
    };
    if (!decision.success) {
      // A rejected answer still cost a provider response (#4774).
      if (decision.error.usage != null) {
        await billEvaluator(decision.error.usage, decision.error.providerMetadata);
      }
      return fallback({ status: "fallback", reason: decision.error.reason });
    }
    await billEvaluator(decision.data.usage, decision.data.providerMetadata);
    const chosen = tiers.find((tier) => tier.id === decision.data.tierId);
    const provenance = {
      tierId: decision.data.tierId,
      tierLabel: chosen?.label ?? decision.data.tierId,
      ...(decision.data.confidence != null ? { confidence: decision.data.confidence } : {}),
      ...(decision.data.probabilities != null
        ? { probabilities: decision.data.probabilities }
        : {}),
    };
    const applies = chosen ? routable(chosen) : { model: false, thinkingLevel: false };
    if (!chosen || (!applies.model && !applies.thinkingLevel)) {
      return fallback({ ...provenance, status: "unmapped-tier" });
    }
    // A dimension the composer kept concrete (or the tier left unmapped) stays as sent. The
    // two dimensions stay independent from here on: every later model-only gate (pricing,
    // attachments, request preparation) reverts the model and keeps the tier's thinking level.
    const routedThinking: Pick<AutoModelRoutingRecord, "thinkingLevel"> =
      applies.thinkingLevel && chosen.thinkingLevel != null
        ? { thinkingLevel: chosen.thinkingLevel }
        : {};
    const thinkingLevel = routedThinking.thinkingLevel ?? options.thinkingLevel;
    if (applies.model && chosen.model != null) {
      // Attachments are gated later (gateRoutedModelAgainstAttachments): they depend on the
      // context the turn finally runs in, which compaction can still change. Whether the tier
      // model can be built at all (credentials, catalog) is decided by the request
      // preparation itself, which falls back to the composer's model when it cannot
      // (TurnRequestBuilder). A budgeted goal must not spend on a model it cannot price.
      const pricingGate = await this.workspaceGoalService?.assertPricedModelForBudgetedGoal(
        this.workspaceId,
        chosen.model
      );
      if (pricingGate && !pricingGate.success) {
        return {
          ...options,
          thinkingLevel,
          autoModelRoutingRecord: {
            ...provenance,
            requestedFallbackModel: options.model,
            model: options.model,
            ...routedThinking,
            status: "fallback",
            reason: `${chosen.model} has no pricing data for the budgeted goal`,
          },
        };
      }
    }
    const model = applies.model && chosen.model != null ? chosen.model : options.model;
    return {
      ...options,
      model,
      thinkingLevel,
      autoModelRoutingRecord: {
        ...provenance,
        requestedFallbackModel: options.model,
        model,
        ...routedThinking,
        status: "routed",
      },
    };
  }

  /**
   * Revert a routed model to the composer's when an attachment the request carries (this
   * turn's, or an earlier turn's still in the window) cannot be sent to it. Runs on the
   * request that actually streams, never at classification time: an on-send compaction or a
   * /compact follow-up defers the turn behind a new boundary, and attachments the summary
   * folds away must not cost the tier model. Only the model reverts; the tier's thinking
   * level does not depend on attachments.
   */
  private async gateRoutedModelAgainstAttachments(
    options: ResolvedSendMessageOptions,
    fileParts: FilePart[] | undefined
  ): Promise<ResolvedSendMessageOptions> {
    const record = options.autoModelRoutingRecord;
    if (record?.status !== "routed" || record.model === record.requestedFallbackModel) {
      return options;
    }
    const contextParts = [...(fileParts ?? []), ...(await this.collectContextFileParts())];
    const attachmentIssue =
      this.findImageAttachmentIssue(record.model, contextParts) ??
      this.findPdfAttachmentIssue(record.model, contextParts);
    if (attachmentIssue == null) return options;
    return {
      ...options,
      model: record.requestedFallbackModel,
      autoModelRoutingRecord: {
        ...record,
        model: record.requestedFallbackModel,
        status: "fallback",
        reason: attachmentIssue,
      },
    };
  }

  /**
   * A budgeted goal caps every dollar the turn spends, and goal cost otherwise only advances
   * from stream usage, so the evaluator's priced spend is charged with the turn it routed, in
   * that turn's own stream accounting (recordGoalAccountingFromUsage). Charged by itself it
   * could tip the goal into budget_limited before the response starts, and a user-origin
   * stream on a non-active goal is not charged at all, so the far larger response cost would
   * escape the cap. The charge rides the preparation attempt until its stream is delivered
   * (adoptEvaluatorGoalCharge); an attempt that never streams settles it by itself
   * (settleEvaluatorGoalCharge), as does a delivered stream that ends in a terminal error, so
   * nothing owed leaks into a later, unrelated turn.
   * Compaction streams never charge the goal and leave it for the turn that follows their
   * boundary (an on-send compaction or a /compact follow-up).
   */
  private deferEvaluatorGoalCharge(attempt: PreparationAttempt, costUsd: number | undefined): void {
    if (!this.workspaceGoalService || costUsd == null || costUsd <= 0) return;
    attempt.evaluatorGoalCostUsd = (attempt.evaluatorGoalCostUsd ?? 0) + costUsd;
  }

  /** The delivered stream's accounting now owns the attempt's evaluator charge. */
  private adoptEvaluatorGoalCharge(attempt: PreparationAttempt): void {
    if (attempt.evaluatorGoalCostUsd == null) return;
    this.pendingEvaluatorGoalCostUsd =
      (this.pendingEvaluatorGoalCostUsd ?? 0) + attempt.evaluatorGoalCostUsd;
    attempt.evaluatorGoalCostUsd = undefined;
  }

  /**
   * No stream follows this attempt, so its evaluator spend is charged as a zero-turn
   * user-origin stream: the cap sees it without a goal turn being consumed.
   */
  private async settleEvaluatorGoalCharge(attempt: PreparationAttempt): Promise<void> {
    const costUsd = attempt.evaluatorGoalCostUsd;
    attempt.evaluatorGoalCostUsd = undefined;
    await this.chargeEvaluatorSpendToGoal(costUsd);
  }

  /**
   * A compaction that ends without handing off to its follow-up (the user stopped it) owes
   * the goal the spend it was carrying for that follow-up; charge it now rather than let the
   * next unrelated turn, possibly under a replacement goal, pick it up.
   */
  private async settlePendingEvaluatorGoalCharge(): Promise<void> {
    const costUsd = this.pendingEvaluatorGoalCostUsd;
    this.pendingEvaluatorGoalCostUsd = undefined;
    await this.chargeEvaluatorSpendToGoal(costUsd);
  }

  private async chargeEvaluatorSpendToGoal(costUsd: number | undefined): Promise<void> {
    if (!this.workspaceGoalService || costUsd == null) return;
    try {
      await this.workspaceGoalService.recordStreamAccounting({
        workspaceId: this.workspaceId,
        costUsd,
        streamOriginKind: "user",
      });
    } catch (error) {
      log.warn("Failed to charge evaluator usage to the goal", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Adopt the routing record the prepared request actually streams with. Request preparation
   * owns the last fallback (a tier model the factory cannot build reverts to the composer's,
   * see TurnRequestBuilder), which the session's pre-stream decision cannot know about. Live
   * usage pricing, goal accounting, compaction thresholds and mid-stream follow-ups read this
   * context, so a swapped model must land here before the first usage delta.
   */
  private adoptPreparedRouting(payload: StreamStartEvent): void {
    const context = this.activeStreamContext;
    const record = payload.autoModelRouting;
    if (context?.autoModelRouting == null || record == null) return;
    if (record.model !== context.autoModelRouting.model) {
      context.modelString = record.model;
    }
    context.autoModelRouting = record;
  }

  /**
   * Error text when an image attachment cannot be sent to `model`, else null. Routing only:
   * the composer picked its model with the images in view, a tier model did not.
   */
  private findImageAttachmentIssue(model: string, fileParts: FilePart[]): string | null {
    if (!fileParts.some((part) => normalizeMediaType(part.mediaType).startsWith("image/"))) {
      return null;
    }
    const caps = getModelCapabilitiesResolved(model, this.aiService.getProvidersConfig());
    return caps && !caps.supportsVision ? `Model ${model} does not support image input.` : null;
  }

  /** Error text when a PDF attachment cannot be sent to `model`, else null. */
  private findPdfAttachmentIssue(model: string, fileParts: FilePart[] | undefined): string | null {
    const pdfParts = (fileParts ?? []).filter(
      (part) => normalizeMediaType(part.mediaType) === PDF_MEDIA_TYPE
    );
    if (pdfParts.length === 0) return null;
    const caps = getModelCapabilitiesResolved(model, this.aiService.getProvidersConfig());
    if (caps && !caps.supportsPdfInput) {
      return `Model ${model} does not support PDF input.`;
    }
    if (caps?.maxPdfSizeMb !== undefined) {
      const maxBytes = caps.maxPdfSizeMb * 1024 * 1024;
      for (const part of pdfParts) {
        const bytes = estimateBase64DataUrlBytes(part.url);
        if (bytes !== null && bytes > maxBytes) {
          const actualMb = (bytes / (1024 * 1024)).toFixed(1);
          const label = part.filename ?? "PDF";
          return `${label} is ${actualMb}MB, but ${model} allows up to ${caps.maxPdfSizeMb}MB per PDF.`;
        }
      }
    }
    return null;
  }

  /**
   * Attachments of earlier user turns the provider request will actually carry; a read
   * failure reads as none. A file on a display-only row never reaches the model, so it
   * must not cost the tier model either.
   */
  private async collectContextFileParts(): Promise<FilePart[]> {
    return (await this.loadActiveRoutingRows()).flatMap((message) =>
      isProviderVisibleUserRow(message)
        ? message.parts
            .filter((part): part is MuxFilePart => part.type === "file")
            .map((part) => ({ url: part.url, mediaType: part.mediaType, filename: part.filename }))
        : []
    );
  }

  /**
   * The active context for routing decisions; a read failure reads as empty. Scoped to the
   * latest durable boundary, the same privacy floor provider requests use, so a /clear or
   * compaction also hides earlier prompts (and attachments) from routing.
   */
  private async loadActiveRoutingRows(): Promise<MuxMessage[]> {
    const history = await this.historyService
      .getHistoryFromLatestBoundary(this.workspaceId)
      .catch(() => null);
    return history?.success ? history.data : [];
  }

  /**
   * Prior user prompts (oldest first) so the classifier sees conversational context. Only
   * rows the chat model itself would replay reach the evaluator, and only the user's own
   * words: synthetic rows are the app's, not a prompt to judge.
   */
  private async collectRecentUserPrompts(): Promise<string[]> {
    return (
      (await this.loadActiveRoutingRows())
        .filter(
          (message) => isProviderVisibleUserRow(message) && message.metadata?.synthetic !== true
        )
        // Bounded tail of the user's prompts, counted after filtering: the classifier only
        // needs conversational context, but a prompt behind many report rows still counts.
        .slice(-20)
        .map((message) =>
          message.parts
            .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
            .map((part) => part.text)
            .join("\n")
            .trim()
        )
        .filter((text) => text.length > 0)
    );
  }

  /**
   * A manual resume sends the composer's current options, but a dimension still on Auto
   * only names the routing fallback: continue on what this turn actually ran with (the
   * retry snapshot). A concrete dimension keeps the caller's choice. The badge names the
   * routed model, so it survives only a resume that still runs on that model (startup
   * retries, or a caller picking it by hand).
   */
  private async applyAutoRoutedResume(
    options: SendMessageOptions
  ): Promise<ResolvedSendMessageOptions> {
    const { autoModelRouting, autoThinkingLevel, ...resumeOptions } = options;
    // The same row a resume retries, searched across the whole active window: completed report
    // cards and other non-retry rows are skipped, however many follow the interrupted turn.
    const rows = await this.loadActiveRoutingRows();
    const lastUserRow = findLastRetryUserMessage(rows);
    // History is untyped on disk; a hand-edited or damaged record must not brick Continue.
    const parsedRecord = AutoModelRoutingRecordSchema.safeParse(
      lastUserRow?.metadata?.autoModelRouting
    );
    if (!parsedRecord.success) return resumeOptions;
    const retry = lastUserRow?.metadata?.retrySendOptions;
    // The user row only knows the pre-stream decision. What the turn actually ran on is on the
    // assistant row it left behind: a refusal fallback corrected the model there, and the
    // raises of an Auto-set thinking level accumulated there. Under Auto the resume continues
    // on that (the fallback model rather than the one that refused, the raised level with its
    // raises), so the badge and the per-turn cap describe the run.
    const interruptedRow = lastUserRow
      ? rows.slice(rows.indexOf(lastUserRow) + 1).findLast((row) => row.role === "assistant")
      : undefined;
    const interruptedRecord = AutoModelRoutingRecordSchema.safeParse(
      interruptedRow?.metadata?.autoModelRouting
    );
    const record = interruptedRecord.success ? interruptedRecord.data : parsedRecord.data;
    const model =
      autoModelRouting === true
        ? interruptedRecord.success
          ? record.model
          : typeof retry?.model === "string"
            ? retry.model
            : record.model
        : resumeOptions.model;
    const thinkingLevel =
      autoThinkingLevel === true
        ? (record.escalations?.at(-1)?.to ??
          coerceThinkingLevel(retry?.thinkingLevel) ??
          record.thinkingLevel ??
          resumeOptions.thinkingLevel)
        : resumeOptions.thinkingLevel;
    // The record survives a resume that still runs on the routed model (route-aware: a
    // Coder-gateway tier model and its direct twin are different runs) while a dimension is
    // still on Auto. With both dimensions concrete it survives only when the picks match what
    // ran (startup retries): a thinking-only routing resumed at a hand-picked level routed
    // nothing, and the badge must not claim its tier. A different hand-picked model under
    // thinking Auto still runs at Auto's level (with its raises), so a record that claims one
    // survives as a thinking-only routing on the picked model: the escalation state seeds
    // from it and the badge keeps the tier, while nothing about the model is Auto's any more.
    const modelMatches =
      modelSelectionEqualityKey(model) === modelSelectionEqualityKey(record.model);
    const keepRecord = modelMatches
      ? autoModelRouting === true ||
        autoThinkingLevel === true ||
        record.thinkingLevel == null ||
        thinkingLevel === record.thinkingLevel
      : autoThinkingLevel === true && record.thinkingLevel != null;
    // The record's thinkingLevel (and the raises that followed it) means "Auto set it"; a
    // concrete pick on resume replaces it.
    const {
      thinkingLevel: _routedThinkingLevel,
      escalations: _raises,
      ...recordWithoutThinking
    } = record;
    const { reason: _modelFallbackReason, ...recordWithoutModelProvenance } = record;
    const resumedRecord =
      autoThinkingLevel !== true
        ? recordWithoutThinking
        : modelMatches
          ? record
          : {
              ...recordWithoutModelProvenance,
              requestedFallbackModel: model,
              model,
              status: "routed" as const,
            };
    return {
      ...resumeOptions,
      model,
      thinkingLevel,
      ...(keepRecord ? { autoModelRoutingRecord: resumedRecord } : {}),
    };
  }

  private normalizeGatewaySendOptions<T extends SendMessageOptions>(options: T): T {
    const normalizeModelSelection = (modelString: string): string => {
      const trimmedModelString = modelString.trim();
      // Preserve explicit gateway prefixes as user intent; otherwise keep persisted IDs canonical.
      return getExplicitGatewayPrefix(trimmedModelString)
        ? trimmedModelString
        : normalizeToCanonical(trimmedModelString);
    };

    return {
      ...options,
      model: normalizeModelSelection(options.model),
    };
  }

  /** Capture before service pricing awaits; a Stop must refuse that older request. */
  captureCompactionAdmission(origin: TurnAcceptanceOrigin): () => boolean {
    if (origin === "manual") this.pendingResumeIntent?.abort();
    const generation = this.compactionStopGeneration;
    return () => generation !== this.compactionStopGeneration;
  }

  beginResumeIntent(): { signal: AbortSignal; [Symbol.dispose](): void } {
    this.pendingResumeIntent?.abort();
    const controller = (this.pendingResumeIntent = new AbortController());
    return {
      signal: controller.signal,
      [Symbol.dispose]: () => {
        if (this.pendingResumeIntent === controller) this.pendingResumeIntent = undefined;
      },
    };
  }

  // Before there is a stream for Stop to interrupt, a CLI turn may be awaiting capacity.
  private pendingCliStart?: AbortController;

  private async awaitCliStart(
    attempt: PreparationAttempt,
    controller: AbortController,
    start: NonNullable<CliSendReceipt["beforeStart"]>
  ) {
    if (attempt.compactionAdmissionStale()) {
      controller.abort();
      return;
    }
    this.pendingCliStart = controller;
    try {
      await start(AbortSignal.any([controller.signal, this.closingSignal]));
    } finally {
      if (this.pendingCliStart === controller) this.pendingCliStart = undefined;
    }
  }

  private pendingStopCompletion?: AbortController;

  async cancelCompaction(
    retainUntilReplacement = false,
    settled?: Promise<boolean>,
    options?: {
      fullHistoryDeletion?: CompactionHistoryDeletion;
      onCaptured?: (capture: CompactionReplacementCapture) => void;
      onInitialSettlement?: () => void;
      onSettled?: (capture: CompactionReplacementCapture) => void;
    }
  ): Promise<Result<void>> {
    this.pendingStopCompletion?.abort();
    this.compactionStopGeneration++;
    this.pendingCliStart?.abort();
    this.pendingResumeIntent?.abort();
    this.coordinator.abandonCompaction();
    this.contextController.reset("user-interrupt");
    // cancel installs the blocking debt synchronously, before interruption or storage awaits.
    try {
      await this.compactionCancellation.cancel({
        retainUntilReplacement,
        settled,
        fullHistoryDeletion: options?.fullHistoryDeletion,
        onCaptured: options?.onCaptured,
        onInitialSettlement: options?.onInitialSettlement,
        onSettled: options?.onSettled,
      });
      return Ok(undefined);
    } catch (error) {
      return Err(getErrorMessage(error));
    }
  }

  private async retireCompactionReplacement(
    witness: CompactionCancellationReplacementWitness | null,
    preparing?: CompactionReplacementCapture
  ): Promise<CompactionCancellationMutationOutcome | undefined> {
    if (!witness) return;
    return await this.compactionCancellation
      .retireReplacement(
        witness,
        (predecessor, successor) => {
          this.advanceOwnedCompactionAdmission(predecessor, successor, preparing);
        },
        preparing
      )
      .catch((error: unknown) => {
        log.warn("Accepted replacement retains compaction cancellation cleanup debt", { error });
        return undefined;
      });
  }

  private async readCompactionCancellation(origin: TurnAcceptanceOrigin = "automatic") {
    // A witnessed unlink failure is ancillary, but later admissions still retry its cleanup.
    if (this.compactionCancellation.needsPersistence && !this.compactionCancellation.blocksRecovery)
      await this.compactionCancellation.retry().catch((error: unknown) => {
        log.warn("Compaction cancellation cleanup retry failed", { error });
      });
    const revision = this.compactionCancellation.repairRevision;
    const record = await (origin === "manual"
      ? this.compactionCancellation.readForReplacement()
      : this.compactionCancellation.read());
    if (revision !== this.compactionCancellation.repairRevision) this.clearUsageState();
    if (origin === "manual") return record;
    if (!record || this.compactionCancellation.blocksRecovery) return record;
    const witness = await this.historyService.findCompactionReplacementWitness(
      this.workspaceId,
      record.nonce
    );
    if (!witness.success) throw new Error(witness.error);
    if (!witness.data) return record;
    await this.retireCompactionReplacement(witness.data);
    // A newer Stop during verification/cleanup still owns recovery admission.
    return this.compactionCancellation.read();
  }

  async isAutomaticSendBlocked(): Promise<boolean> {
    const record = await this.readCompactionCancellation();
    if (this.compactionCancellation.blocksRecovery || record?.retainUntilReplacement) return true;
    if (record?.version === 2) {
      const captured = await this.historyService.captureCompactionReplacement(this.workspaceId);
      // A reset can advance the journal before its replacement commits. Keep monitor attention
      // deferred in that state instead of repeatedly retrying an admission that must refuse.
      return (
        !captured.success ||
        captured.data.nonce !== record.nonce ||
        captured.data.generation !== record.settledGeneration ||
        this.compactionCancellation.blocksRecovery
      );
    }
    // New monitor/family input remains automatic after ordinary Stop. Keep the canceled
    // handoff identifiable when this fresh input hides its summary from tail-only recovery.
    if (record?.version === 1 && record.scope.kind === "unresolved") {
      const history = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
      if (!history.success) throw new Error(history.error);
      // A Stop admitted during the read can be waiting for this caller's terminal policy.
      if (this.compactionCancellation.blocksRecovery) return true;
      const summary = history.data.map(pendingCompactionSummary).findLast((entry) => entry != null);
      if (summary) await this.compactionCancellation.narrow(record.nonce, summary);
      else return true;
    }
    return this.compactionCancellation.blocksRecovery;
  }

  private async compactionRecoveryBlocked(): Promise<boolean> {
    const record = await this.readCompactionCancellation();
    return this.compactionCancellation.blocksRecovery || record !== null;
  }

  async interruptStream(options?: {
    soft?: boolean;
    abandonPartial?: boolean;
    preserveCompactionIntent?: boolean;
    sendQueuedImmediately?: boolean;
    onCompactionCanceled?: (capture: CompactionReplacementCapture) => void;
    onCompactionSettled?: () => void;
    deferCompactionSettlement?: (
      finalize: (cleanupSucceeded: boolean | Promise<boolean>) => Promise<Result<void>>
    ) => void;
  }): Promise<AgentSessionInterruptResult> {
    this.assertNotDisposed("interruptStream");
    this.abortTurnStopHooksOnHardStop(options);
    const { soft, abandonPartial, sendQueuedImmediately, preserveCompactionIntent } = options ?? {};
    const settled = Promise.withResolvers<boolean>();
    const initiallySettled = Promise.withResolvers<Result<void>>();
    let physicallyStopped = false;
    let settledCapture: CompactionReplacementCapture | undefined;
    const preserveQueue = sendQueuedImmediately
      ? this.messageQueue.captureReceiptedQueue()
      : undefined;
    const cancellation =
      soft || preserveCompactionIntent
        ? undefined
        : this.cancelCompaction(false, settled.promise, {
            onCaptured: (capture) => {
              preserveQueue?.(() => generation !== this.compactionStopGeneration, capture);
              options?.onCompactionCanceled?.(capture);
            },
            onInitialSettlement: () => initiallySettled.resolve(Ok(undefined)),
            onSettled: (capture) => {
              settledCapture = capture;
            },
          });
    const completionController = new AbortController();
    if (cancellation) {
      this.pendingStopCompletion = completionController;
      const abandon = () => {
        completionController.abort();
        settled.resolve(false);
      };
      completionController.signal.addEventListener("abort", () => settled.resolve(false), {
        once: true,
      });
      this.closingSignal.addEventListener("abort", abandon, { once: true });
      if (this.coordinator.closing) abandon();
      const releaseCompletion = () => {
        this.closingSignal.removeEventListener("abort", abandon);
        if (this.pendingStopCompletion === completionController)
          this.pendingStopCompletion = undefined;
      };
      cancellation.then(releaseCompletion, releaseCompletion);
    }
    const deferred = cancellation && options?.deferCompactionSettlement;
    const generation = this.compactionStopGeneration;
    // Physical Stop can acknowledge startup abort delivery before that original producer exits.
    const producerCompletion = this.coordinator.captureInterruptSettlement(soft, true);
    let producerSettled = producerCompletion === undefined;
    producerCompletion?.then(
      () => {
        producerSettled = true;
      },
      () => undefined
    );
    const isCurrent = () =>
      !completionController.signal.aborted &&
      !this.coordinator.closing &&
      generation === this.compactionStopGeneration;
    const notifySettlement = async (result: Result<void>, completed: boolean) => {
      if (!completed || !result.success || !settledCapture || !isCurrent()) return;
      try {
        const current = await this.historyService.captureCompactionReplacement(this.workspaceId);
        if (
          current.success &&
          current.data.nonce === settledCapture.nonce &&
          current.data.generation === settledCapture.generation &&
          isCurrent()
        )
          options?.onCompactionSettled?.();
      } catch (error) {
        // Notification is ancillary; observers cannot change the original physical Stop result.
        log.warn("Stop settlement observer failed", { error });
      }
    };
    let finalized: Promise<Result<void>> | undefined;
    const finalize = (cleanupSucceeded: boolean | Promise<boolean>): Promise<Result<void>> => {
      if (finalized) return finalized;
      if (!cancellation) return Promise.resolve(Ok(undefined));
      if (
        (physicallyStopped && producerSettled && cleanupSucceeded === true) ||
        cleanupSucceeded === false
      ) {
        const completed = physicallyStopped && producerSettled && cleanupSucceeded === true;
        settled.resolve(completed);
        return (finalized = cancellation.then(async (result) => {
          await notifySettlement(result, completed);
          return result;
        }));
      }
      // Physical Stop can return before startup unwinds, or fail while its producer is live.
      // Preserve that result promptly, but qualify only the captured producer's completion.
      // The guardian joins this lease, and close/supersession abort it.
      const controller = completionController;
      const execution = this.coordinator.enterExecution();
      const abandoned = Promise.withResolvers<boolean>();
      const abandon = () => abandoned.resolve(false);
      controller.signal.addEventListener("abort", abandon, { once: true });
      this.closingSignal.addEventListener("abort", abandon, { once: true });
      if (
        controller.signal.aborted ||
        this.coordinator.closing ||
        generation !== this.compactionStopGeneration
      )
        abandon();
      Promise.race([
        Promise.all([producerCompletion, cleanupSucceeded]).then(([, complete]) => complete),
        abandoned.promise,
      ])
        .then(async (completed) => {
          const current =
            completed && !this.coordinator.closing && generation === this.compactionStopGeneration;
          settled.resolve(current);
          const result = await cancellation;
          await notifySettlement(result, current);
        })
        .catch((error: unknown) => {
          settled.resolve(false);
          log.warn("Deferred Stop completion failed", { error });
        })
        .finally(() => {
          controller.signal.removeEventListener("abort", abandon);
          this.closingSignal.removeEventListener("abort", abandon);
          if (this.pendingStopCompletion === controller) this.pendingStopCompletion = undefined;
          execution[Symbol.dispose]();
        });
      return (finalized = Promise.resolve(Ok(undefined)));
    };
    deferred?.(finalize);
    cancellation?.then(initiallySettled.resolve, (error: unknown) =>
      initiallySettled.resolve(Err(getErrorMessage(error)))
    );
    // Send-now callers may replace the turn immediately after this returns. Capture
    // its settlement before any await so the old abort reaches accounting and the
    // renderer before replacement PREPARING invalidates its operation identity.
    // Startup edits must still preempt a blocked envelope; soft stop only requests
    // a future boundary, so neither joins policy here.
    const interruptedPolicy = this.coordinator.captureInterruptSettlement(soft);
    this.contextController.onUserInterrupt({ abandonPartial: abandonPartial === true });

    // Explicit user interruption should immediately stop any pending auto-retry loop. Abandon,
    // not a bare cancel: a Stop that also disables auto-retry starts its opt-out before this
    // call, but the opt-out awaits a preference read, so by the time it runs setEnabled(false)
    // finds no retry left and stays silent. The renderer must still leave its countdown.
    this.retryManager.abandon("user_interrupt");

    if (soft !== true) {
      this.queuedProviderToolEndAbortInFlight = false;
      this.activeToolCallIds.clear();
    }

    const stopResult = await this.streamManager
      .stopStream(this.workspaceId, {
        ...options,
        abortReason: "user",
      })
      .then(async (result) => {
        if (result.success) await interruptedPolicy;
        physicallyStopped = result.success;
        return result;
      })
      .catch((error: unknown) => {
        settled.resolve(false);
        throw error;
      });
    let canceled = cancellation ? await initiallySettled.promise : undefined;
    if (!deferred) {
      // Cancellation I/O debt owns its retry; it does not undo physical completion.
      const finalResult = await finalize(true);
      if (!finalResult.success) canceled = finalResult;
    }
    if (!stopResult.success) {
      return Err(stopResult.error);
    }

    if (canceled && !canceled.success) return { ...canceled, streamStopped: true };
    return Ok(undefined);
  }

  private async handleStreamWithHistoryFailure(
    turn: TurnId,
    operation: OperationId,
    error: SendMessageError,
    acpPromptId?: string,
    preStartErrors?: StreamErrorPayload[] | null,
    preparation?: PreparationAttempt
  ): Promise<AgentSessionResult<void>> {
    if (preparation) {
      await this.settlePreparationFailure(preparation, error);
      // Recovery may synchronously claim a follow-up. Its predecessor's callback has
      // settled, and PREPARING still owns the queue until policy decides the outcome.
      this.releasePreparationEdit(preparation);
    }
    // A disposed session must not persist retry/goal state or error rows
    // post-teardown (mirrors delivered completion). Settle collected recovery
    // decisions in memory so waiters cannot hang, then skip all recovery
    // bookkeeping; failureHandled keeps callers from running theirs.
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation)) {
      for (const payload of preStartErrors ?? []) {
        this.coordinator.resolveErrorDecision(payload.messageId, "terminal");
      }
      return { success: false, error, failureHandled: true };
    }

    // Collected pre-start error events own this failure; the branches below
    // only cover failures that produced no error event.
    if (preStartErrors != null && preStartErrors.length > 0) {
      for (const payload of preStartErrors) {
        try {
          await this.handleStreamError(
            {
              ...payload,
              acpPromptId: payload.acpPromptId ?? acpPromptId,
            },
            operation
          );
        } finally {
          this.coordinator.resolveErrorDecision(payload.messageId, "terminal");
        }
      }
      return { success: false, error, failureHandled: true };
    }

    const failureType = error.type;

    if (failureType === "runtime_not_ready" || failureType === "runtime_start_failed") {
      await this.settleRuntimeFailureWithoutErrorEvent(turn, operation, failureType, error);
    } else {
      await this.handleStreamError(buildStreamErrorEventData(error, { acpPromptId }), operation);
    }

    return { success: false, error, failureHandled: true };
  }

  /**
   * A runtime failure without a pre-start error event, such as an emergency rollover's request
   * preparation reports: no handleStreamError runs for it, so its retry decision, startup
   * abandon marker and goal settlement happen here.
   */
  private async settleRuntimeFailureWithoutErrorEvent(
    turn: TurnId,
    operation: OperationId,
    failureType: "runtime_not_ready" | "runtime_start_failed",
    error: SendMessageError
  ): Promise<void> {
    const failedUserMessageId = this.activeStreamUserMessageId;
    const failedContext = this.activeStreamContext;
    this.activeCompactionRequest = undefined;
    this.resetActiveStreamState();
    // The failure comes after the turn's stream started (a remote runtime reports a Stop-aborted
    // start as runtime_start_failed): a Stop since then arms no retry.
    await this.handleStreamFailureForAutoRetry(
      {
        type: failureType,
        message: this.extractRetryFailureMessage(error),
      },
      undefined,
      failedContext?.admissionAutoRetryStops
    );
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    await this.updateStartupAutoRetryAbandonFromFailure(
      failureType,
      failedUserMessageId,
      this.extractRetryFailureMessage(error)
    );
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    // This failure has no stream error event, so handleStreamError's goal settlement never runs:
    // settle here, or a non-retryable runtime_not_ready leaves an active goal stranded and its
    // failed kickoff installed (#5546). The hand-over waits for this preparation's idle.
    await this.recordGoalAdvancementAfterStreamError(failureType, failedContext);
  }

  private async streamWithHistory(
    turn: TurnId,
    modelString: string,
    options?: ResolvedSendMessageOptions,
    openaiTruncationModeOverride?: "auto" | "disabled",
    disablePostCompactionAttachments?: boolean,
    agentInitiated?: boolean,
    abortSignal?: AbortSignal,
    goalKind?: GoalSyntheticMessageKind,
    goalId?: string,
    taskTurnKind?: TaskTurnKind,
    // Session-owned per-turn holder for mid-turn thinking changes. Passed
    // explicitly (not read from the field) so a preempted turn can never pick
    // up its replacement's holder. Absent for internal retry paths.
    activeTurnThinkingOverride?: ActiveTurnThinkingOverride,
    preparation?: PreparationAttempt,
    contextBudgetRetried = false,
    requestAssemblySnapshot?: RequestAssemblySnapshot,
    admittedRequest?: PreparedStreamMessage,
    admissionCapture = preparation?.admissionCapture ?? this.activeStreamContext?.admissionCapture,
    // Pre-skill-routing options for compaction requests spawned off this
    // stream (see activeStreamContext.compactionBaseOptions). Passed
    // explicitly like the thinking holder so retry paths stay unaffected.
    compactionBaseOptions?: SendMessageOptions,
    // Late consent gate for routed project-skill turns, threaded to the
    // provider-dispatch boundary inside AIService (invoked immediately
    // before the stream manager starts the provider operation, and again
    // per step). Receives whether the assembled request carries historical
    // project content. Performs rejection bookkeeping and returns the error
    // to surface; absent on unrouted internal paths (resumeStream supplies
    // its own for resumed routed turns).
    routedConsentRejection?: RoutedConsentRejection,
    // The options the send carried before skill routing (routed turns only);
    // see activeStreamContext.preRoutingOptions.
    preRoutingOptions?: SendMessageOptions
  ): Promise<AgentSessionResult<void>> {
    const preparedRequest = admittedRequest ?? preparation?.preparedRequest;
    const previousCompactionRequest = this.activeCompactionRequest;
    const fail = (
      error: SendMessageError,
      acpPromptId?: string,
      preStartErrors?: StreamErrorPayload[]
    ) =>
      this.handleStreamWithHistoryFailure(
        turn,
        operation,
        error,
        acpPromptId,
        preStartErrors,
        preparation
      );
    const refuseRejectedResume = (message: MuxMessage) => {
      this.activeStreamUserMessageId = message.id;
      return fail({
        type: "context_budget_blocked",
        message: "Cannot retry a rejected request. Edit it or send a new message instead.",
      });
    };
    // Re-read at every pre-stream checkpoint below: dispose or shutdown can land while a
    // recovery-initiated stream (which carries no abortSignal) awaits commitPartial, file-change
    // detection, or history reads, and must not reach the provider afterwards.
    const isTurnLive = () =>
      this.coordinator.isCurrentTurn(turn) && !this.coordinator.closing && !abortSignal?.aborted;
    const isStreamStartAborted = (): boolean =>
      preparation?.compactionAdmissionStale() === true || !isTurnLive();

    if (isStreamStartAborted()) {
      return Ok(undefined);
    }

    // Delayed retries belong to this admitted turn; do not lose its pinned chain on teardown.
    if (requestAssemblySnapshot) {
      // Refresh, never replace: the accepted send (or resume) seeded this
      // turn's routed consent obligation, compaction policy and refused-row
      // key into the resume state moments ago. The setter swaps the whole
      // object, so a retry after a transient failure would otherwise rebuild
      // the project-skill request with no trust gate and no row to stamp.
      // Same options object = the same turn's seed.
      const seeded =
        this.lastAutoRetryResumeRequest?.options === options
          ? this.lastAutoRetryResumeRequest
          : undefined;
      this.setAutoRetryResumeState(
        options,
        agentInitiated,
        goalKind,
        goalId,
        taskTurnKind,
        requestAssemblySnapshot,
        contextBudgetRetried,
        seeded?.compactionBaseOptions ?? compactionBaseOptions,
        seeded?.routedProjectConsent,
        seeded?.userMessageId
      );
    }

    const operation = this.coordinator.registerOperation(turn);
    let completionTransferred = false;
    try {
      // Reset per-stream flags (used for retries / crash-safe bookkeeping).
      this.contextController.onStreamStarting();
      this.clearLiveUsageState();
      this.pendingPostCompactionStateToAcknowledge = null;
      this.activeStreamHadAnyDelta = false;
      this.activeStreamHadPostCompactionInjection = false;
      const providersConfig = this.getProvidersConfigSafe();
      // Provider-start fence closes over the epoch captured at this turn's admission (never
      // refreshed here, so a prepared candidate cannot launder a stop that happened meanwhile).
      const admissionStopEpoch = preparation?.admissionStopEpoch ?? this.getStopEpoch();
      const streamContext: NonNullable<typeof this.activeStreamContext> = {
        admissionCapture,
        modelString,
        contextBudgetRetried,
        requestAssemblySnapshot,
        options:
          options && activeTurnThinkingOverride?.serviceTier != null
            ? { ...options, serviceTier: activeTurnThinkingOverride.serviceTier }
            : options,
        ...(options?.autoModelRoutingRecord != null
          ? { autoModelRouting: options.autoModelRoutingRecord }
          : {}),
        agentInitiated,
        openaiTruncationModeOverride,
        ...(goalKind != null ? { goalKind } : {}),
        ...(goalId != null ? { goalId } : {}),
        ...(taskTurnKind != null ? { taskTurnKind } : {}),
        providersConfig,
        ...(compactionBaseOptions != null ? { compactionBaseOptions } : {}),
        ...(routedConsentRejection != null ? { routedConsentRejection } : {}),
        ...(preRoutingOptions != null ? { preRoutingOptions } : {}),
        admissionStopEpoch,
        admissionAutoRetryStops: this.autoRetryStops,
      };
      this.activeStreamContext = streamContext;
      if (activeTurnThinkingOverride != null) {
        // Mid-stream compaction follow-ups are built from this context after the stream is
        // stopped, and the automatic recoveries (context-window rollover, compaction retry)
        // replay its options through streamWithHistory: what the Auto-routed stream runs on (a
        // raise, a slider move, a refusal fallback) must land on both, or the resumed turn
        // drops back to the tier's model and level and re-arms the pre-change provenance.
        activeTurnThinkingOverride.onLiveRoutingChanged = (live) => {
          if (this.activeStreamContext !== streamContext) return;
          streamContext.modelString = live.model;
          streamContext.autoModelRouting = live.autoModelRouting;
          if (streamContext.options != null) {
            streamContext.options = {
              ...streamContext.options,
              model: live.model,
              thinkingLevel: live.thinkingLevel ?? streamContext.options.thinkingLevel,
              autoModelRoutingRecord: live.autoModelRouting,
            };
          }
        };
      }
      this.activeStreamUserMessageId = undefined;

      // Request-time quarantine repair: a send can race the asynchronous
      // startup recovery (getOrCreateSession exposes the session without
      // awaiting it, and a PREPARING turn makes the recovery defer), so the
      // rejected turn's row stamps and surviving partial must be repaired
      // BEFORE this request commits partials or reads history: commitPartial
      // below would otherwise promote the rejected turn's surviving in-flight
      // assistant into an unmarked history row the repair no longer finds.
      // Marker-gated — a no-op in the common case.
      await this.loadAutoRetryEnabledPreference();
      if (
        this.corruptRejectedTurnRecord !== null &&
        !(await this.recoverFromCorruptRejectedTurnRecord())
      ) {
        // FAIL CLOSED: which earlier turns a refusal still protects is unknown
        // (see corruptRejectedTurnRecord) and the reconstruction could not be
        // made durable, so no request leaves.
        return await fail(
          createUnknownSendMessageError(
            rejectedTurnRecordCorruptMessage(this.getAutoRetryPreferencePath())
          )
        );
      }
      const repair = await this.repairUnstampedRejectedTurn();
      if (isStreamStartAborted()) {
        return Ok(undefined);
      }
      if (!repair.partialSecured) {
        // A rejected partial that could not be deleted (or a pass that could not
        // read history to tell whose partial survives): committing below would
        // promote it into an unmarked assistant row a later repair no longer
        // finds, leaving it protected only by process memory. Refuse this
        // request instead; the record keeps every key, and the next attempt
        // re-runs the repair. Outstanding ROW stamps alone do not refuse: the
        // in-memory quarantine filters those rows from this request.
        return await fail(createUnknownSendMessageError(REJECTED_TURN_REPAIR_PENDING_MESSAGE));
      }
      if (
        this.outstandingRejectedTurnKeys().length > 0 &&
        this.autoRetryStateUnrecorded &&
        !(await this.recordPendingAutoRetryState())
      ) {
        // Outstanding keys that exist only in memory: the repair record write
        // failed (again). Until it lands, a crash would leave the refused rows
        // provider-eligible, so no request leaves either.
        return await fail(createUnknownSendMessageError(REJECTED_TURN_REPAIR_PENDING_MESSAGE));
      }

      const commitResult = await this.historyService.commitPartial(this.workspaceId);
      if (!commitResult.success) {
        return await fail(createUnknownSendMessageError(commitResult.error));
      }

      if (isStreamStartAborted()) {
        return Ok(undefined);
      }

      // Confirm the turn use lease before anything below writes history or reads the checkout
      // (resumes and retries reach here without prepareMessage): a refused lease skips the resume's
      // replacement acceptance (#5434), file-change detection, post-compaction attachments and the
      // [CONTINUE] sentinel append (#4476, #5400), and fails below, where the request's user row
      // and compaction request are known, so the refusal keeps its retry correlation.
      const leaseRefusal = await this.confirmTurnUseLease();
      if (isStreamStartAborted()) {
        return Ok(undefined);
      }

      if (preparation?.resumeReplacement) {
        // Stamp the actual committed tail before notices or a CONTINUE sentinel can invent
        // something resumable. Never search backward past an ineligible final row.
        const tail = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
        if (!tail.success) return await fail(createUnknownSendMessageError(tail.error));
        const retryRequest = findLastRetryUserMessage(tail.data);
        if (retryRequest?.metadata?.contextBudgetRejected)
          return await refuseRejectedResume(retryRequest);
        // Model-hidden records (plan-review snapshot/resolve/reopen rows) are UI state that can
        // land after the resumable row without changing provider-visible history; resume from
        // the newest visible row so such a record cannot silently cancel the request.
        const target = tail.data.findLast(
          (message) => !isModelHiddenMessage(message) && !isContextBudgetWarningMessage(message)
        );
        if (!target) return await fail(createUnknownSendMessageError(EMPTY_RESUME_HISTORY_ERROR));
        if (target.metadata?.contextBudgetRejected) return await refuseRejectedResume(target);
        if (target.role !== "assistant" && !shouldUseUserMessageForRetry(target))
          return Ok(undefined);
        // Accepting stamps the resumed row (a history rewrite) and retires the Stop: a resume
        // refused by the lease leaves both as they were (#5434).
        if (leaseRefusal == null) {
          const accepted = await this.historyService.acceptCompactionReplacement(
            this.workspaceId,
            preparation.resumeReplacement,
            { kind: "resume", message: target },
            {
              isCurrent: () => !isStreamStartAborted(),
              onCommitted: () => {
                preparation.durability = "accepted";
                return undefined;
              },
            }
          );
          if (!accepted.success) return await fail(createUnknownSendMessageError(accepted.error));
          if (accepted.data.kind !== "accepted") return Ok(undefined);
          await this.retireCompactionReplacement(
            accepted.data.witness,
            preparation.admissionCapture
          );
        }
      } else if (
        preparation?.acceptanceOrigin === "automatic" &&
        (await (preparation.intent === "resume"
          ? this.compactionRecoveryBlocked()
          : this.isAutomaticSendBlocked()))
      )
        return Ok(undefined);

      // Detect external file edits (timestamp-based polling) BEFORE reading history
      // and append the <system-file-update> notification as a durable row. The
      // provider request is built purely from chat.jsonl, so anything the model
      // sees must be logged first — there is no request-time injection path.
      // Detection is side-effect-free; tracker state advances via commit() only
      // AFTER the notification row is durably appended. A retry after a startup
      // abort or append failure therefore re-detects the same change (nothing is
      // dropped), while a successful append cannot produce a duplicate row.
      // Fresh candidates already fix the admitted rows; detect later edits on the next request.
      // #4476: file-change detection and post-compaction attachments read the checkout; the turn
      // use lease was confirmed above, and a refused lease skips those reads too.
      const fileChangeDetection =
        preparedRequest || leaseRefusal != null
          ? { attachments: [], commit: () => undefined }
          : await this.fileChangeTracker.getChangedAttachments();
      if (isStreamStartAborted()) {
        return Ok(undefined);
      }
      if (fileChangeDetection.attachments.length > 0) {
        const notificationMessage = createFileChangeNotificationMessage(
          fileChangeDetection.attachments
        );
        const notificationAppendResult = await this.historyService.appendToHistory(
          this.workspaceId,
          notificationMessage
        );
        if (!notificationAppendResult.success) {
          return await fail(createUnknownSendMessageError(notificationAppendResult.error));
        }
        fileChangeDetection.commit();
        // Publish every persisted row, hidden ones included (the renderer filters synthetic rows
        // from display): an edit fences its range with the rows the client holds, so a row only
        // a reconnect replay would deliver makes the next edit fail with "History changed".
        this.emitChatEvent({ ...notificationMessage, type: "message" });
      }

      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      if (isStreamStartAborted()) {
        return Ok(undefined);
      }

      if (!historyResult.success) {
        return await fail(createUnknownSendMessageError(historyResult.error));
      }
      // The stream's first experiment read comes below: a restarted session takes its window's
      // saved set here, keyed by the history this stream already read.
      await this.restoreWindowState(contextWindowKey(historyResult.data));

      const lastUserMessage = findLastRetryUserMessage(historyResult.data);
      if (lastUserMessage?.metadata?.contextBudgetRejected) {
        return await refuseRejectedResume(lastUserMessage);
      }

      this.contextController.restoreStream({ history: historyResult.data, options });

      // A crash between snapshot and user-row appends can leave orphaned prompt
      // expansions on disk; exclude them from every provider request.
      // Rows preserved by pre-stream gate rejections stay visible in the
      // transcript but never reach the provider — replaying them would
      // duplicate the prompt after a retry (or re-fail on an incompatible PDF
      // forever).
      let requestMessages = this.excludeRejectedRows(
        filterOrphanedMcpPromptSnapshots(historyResult.data)
      );
      // The newest sequence this turn's history read saw, before any filter: a stage warning is
      // refused after a row above it (#5286). Rows the filters drop are never delivered, so
      // counting them as seen is right.
      let historyReadSequence = newestHistorySequence(historyResult.data);

      if (requestMessages.length === 0) {
        return await fail(createUnknownSendMessageError(EMPTY_RESUME_HISTORY_ERROR));
      }

      // Structural invariant: API requests must not end with a non-partial assistant message.
      // Partial assistants are handled by addInterruptedSentinel at transform time.
      // Non-partial trailing assistants indicate a missing user message upstream — inject a
      // [CONTINUE] sentinel so the model has a valid conversation to respond to. This is
      // defense-in-depth; callers should prefer sendMessage() which persists a real user message.
      // Judge the model-visible tail (same projection as the resume target above): request
      // assembly drops model-hidden records, so a plan-review row after a completed assistant
      // would otherwise suppress the sentinel and the request would end with the assistant.
      const lastMsg = requestMessages.findLast((message) => !isModelHiddenMessage(message));
      if (lastMsg?.role === "assistant" && !lastMsg.metadata?.partial) {
        log.warn(
          "streamWithHistory: trailing non-partial assistant detected, injecting [CONTINUE]",
          {
            workspaceId: this.workspaceId,
            messageId: lastMsg.id,
          }
        );
        const sentinelMessage = createMuxMessage(createUserMessageId(), "user", "[CONTINUE]", {
          // Record time: wall clock until #7282 moves its consumers to HostClock.
          timestamp: nodeClock.nowMs(),
          synthetic: true,
        });
        if (leaseRefusal != null) {
          // #5400: persist the sentinel only once the turn lease is confirmed, as #5381 did for
          // sends. A refused resume or retry leaves history untouched; the in-memory row keeps
          // the request projection (compaction-request resolution below) identical to an
          // accepted resume, so the refusal's retry bookkeeping does not change.
          requestMessages = [...requestMessages, sentinelMessage];
        } else {
          const sentinelAppend = await this.historyService.appendToHistory(
            this.workspaceId,
            sentinelMessage
          );
          // Publish the persisted sentinel like the file-change row above, so a later edit's
          // fence counts the same rows on the client and the server.
          if (sentinelAppend.success) this.emitChatEvent({ ...sentinelMessage, type: "message" });
          const refreshed = await this.historyService.getHistoryFromLatestBoundary(
            this.workspaceId
          );
          if (refreshed.success) {
            requestMessages = this.excludeRejectedRows(
              filterOrphanedMcpPromptSnapshots(refreshed.data)
            );
            historyReadSequence = newestHistorySequence(refreshed.data);
          }
        }
      }

      // Capture the current user message id so retries are stable across assistant message ids.
      // Retry-eligible rows only: startup recovery matches this persisted ID
      // against shouldUseUserMessageForRetry candidates, so selecting an
      // invisible synthetic row (file-update notification, [CONTINUE] sentinel,
      // snapshot) would persist non-retryable failures against a row recovery
      // never selects and break the tail match after restart.
      this.activeStreamUserMessageId = lastUserMessage?.id;

      this.activeCompactionRequest = this.resolveCompactionRequest(
        requestMessages,
        modelString,
        options
      );
      if (this.activeCompactionRequest) {
        this.activeCompactionRequest.admissionCapture = admissionCapture;
        // Completion must retain the request's original publication generation, including
        // captured absence. Retrying the same request cannot adopt a later Stop's frontier.
        this.activeCompactionRequest.publication = admissionCapture
          ? { generation: admissionCapture.generation }
          : previousCompactionRequest?.id === this.activeCompactionRequest.id
            ? previousCompactionRequest.publication
            : undefined;
      }

      if (isStreamStartAborted()) {
        return Ok(undefined);
      }

      // Check if post-compaction attachments should be injected.
      let postCompactionAttachments =
        disablePostCompactionAttachments === true || preparedRequest != null || leaseRefusal != null
          ? null
          : await this.getPostCompactionAttachmentsIfNeeded();
      if (isStreamStartAborted()) {
        return Ok(undefined);
      }

      // #4476: from here the provider can run tools in the checkout, so another backend's rename
      // or removal must have seen this turn's lease (confirmed above; a running one refused it).
      if (leaseRefusal != null) return fail(createUnknownSendMessageError(leaseRefusal));

      this.activeStreamHadPostCompactionInjection =
        postCompactionAttachments !== null && postCompactionAttachments.length > 0;

      // Apply per-model thinking floors once so desktop, mobile, and ACP requests match.
      // Gateway-preserving key first (an explicit coder:<instance>/<model>
      // floor stays distinct from a direct model with the same ID), with a
      // legacy name-canonical fallback for floors persisted by older versions.
      const minThinkingOverride = lookupMinThinkingLevelOverride(
        this.config.loadConfigOrDefault().minThinkingLevelByModel,
        modelString
      );
      // Pass providersConfig so mapped aliases (mappedToModel -> e.g. GPT-5.6)
      // clamp against the target model's policy — otherwise a capability level
      // like native max would be stripped here before buildProviderOptions can
      // resolve the alias.
      const minThinkingLevel = resolveMinimumThinkingLevel(
        modelString,
        minThinkingOverride,
        providersConfig
      );
      const effectiveThinkingLevel = options?.thinkingLevel
        ? enforceThinkingPolicy(
            modelString,
            options.thinkingLevel,
            minThinkingLevel,
            providersConfig
          )
        : undefined;

      // Bind recordFileState to this session for the propose_plan tool
      const recordFileState = this.fileChangeTracker.record.bind(this.fileChangeTracker);

      const optionsMuxMetadata = options?.muxMetadata as MuxMessageMetadata | undefined;
      const streamMuxMetadata = resolveStreamMuxMetadata(
        optionsMuxMetadata,
        lastUserMessage?.metadata?.muxMetadata,
        requestMessages
      );
      const turnOrigin = resolveTurnOrigin(optionsMuxMetadata, lastUserMessage, agentInitiated);
      // Mid-stream compaction runs after the original send options have already been resolved against
      // history (notably bash-monitor wakes). Persist the actual correlation and turn origin used by
      // this stream so the post-compaction continuation remains the same delegated workspace turn,
      // and a process wake's continuation runs as the wake did.
      if (this.activeStreamContext != null) {
        this.activeStreamContext.workspaceTurnMetadata = streamMuxMetadata;
        this.activeStreamContext.turnOrigin = turnOrigin;
      }
      const acpPromptId =
        normalizeAcpPromptId(options?.acpPromptId) ?? extractAcpPromptId(optionsMuxMetadata);
      const delegatedToolNames =
        normalizeDelegatedToolNames(options?.delegatedToolNames) ??
        extractAcpDelegatedTools(optionsMuxMetadata);

      // Provider-boundary consent gate, deferred INTO AIService (invoked
      // immediately before streamManager.startStream — runtime init, model
      // creation, and request building are all revocation windows). Bound here
      // because only this scope can scan the assembled request for
      // project-scope snapshots persisted by EARLIER turns: an untrusted
      // workspace's history can carry one even when the current routed
      // invocation is global. The gate performs the rejection bookkeeping; the
      // caller converts the Err into an accepted pre-stream failure.
      let preDispatchConsentGate: StreamMessageOptions["preDispatchConsentGate"];
      // Third channel, resolved later inside AIService: the memory context
      // (index + preloaded files). Excluded without trust, gate-arming with it.
      const memoryConsent = await this.createRoutedMemoryConsent(routedConsentRejection);
      if (routedConsentRejection) {
        // Every channel repository-controlled project skill content takes into
        // a request: synthetic snapshot rows AND agent_skill_read results — a
        // project skill the model read through the tool in an earlier turn
        // persists inside an assistant tool-result row, not in row metadata.
        let requestCarriesProjectContent = messagesCarryProjectSkillContent(requestMessages);
        // Post-compaction attachments carry the same repository-controlled
        // content by a different channel: once the original snapshot row sits
        // behind the boundary, the history scan above no longer sees it, but
        // a loaded-skills attachment still ships the project skill's body and
        // the completed-reports index the title of a report distilled from it.
        let attachmentsCarryProjectSkills =
          attachmentsCarryProjectSkillContent(postCompactionAttachments);
        if (
          (requestCarriesProjectContent || attachmentsCarryProjectSkills) &&
          memoryConsent?.excludeProjectSkillContent === true
        ) {
          // Historical project content in an UNTRUSTED workspace: exclude it
          // from the routed request (least privilege, mirroring the
          // fresh-snapshot omission) instead of rejecting the turn — global
          // and built-in skills are allowed to route in untrusted projects,
          // and rejecting on rows the rejection cannot remove would fail every
          // later routed send deterministically. Snapshot rows drop out; tool
          // results are redacted in place so the call/result pairing survives.
          requestMessages = withholdProjectSkillContentFromRequest(requestMessages);
          postCompactionAttachments =
            excludeProjectSkillContentFromAttachments(postCompactionAttachments);
          log.warn("Excluding historical project skill content from routed request", {
            workspaceId: this.workspaceId,
          });
          requestCarriesProjectContent = false;
          attachmentsCarryProjectSkills = false;
        }
        // Bound at assembly: content kept under trust arms the gate so a
        // revocation BETWEEN this assembly and any step's provider call still
        // rejects. Re-scanned per step: a project skill the model reads
        // through agent_skill_read DURING this stream enters the next step's
        // messages without ever passing the scan above.
        const carriesForGate = requestCarriesProjectContent || attachmentsCarryProjectSkills;
        preDispatchConsentGate = (context) =>
          routedConsentRejection(
            carriesForGate ||
              memoryConsent?.carriesProjectSkillContent === true ||
              gateContextCarriesProjectSkillContent(context),
            context?.midStream === true
          );
      }
      // Memory files this turn writes inherit the request's provenance (the
      // model can copy project content into them); an untrusted routed
      // request already withheld it above, so this scans the FINAL rows.
      const memoryWritesCarryProjectSkillContent =
        messagesCarryProjectSkillContent(requestMessages) ||
        attachmentsCarryProjectSkillContent(postCompactionAttachments);

      this.activeStreamHadPostCompactionInjection =
        postCompactionAttachments !== null && postCompactionAttachments.length > 0;

      // Fatal pre-start failures (runtime readiness, strict agent resolution)
      // emit an error event for fire-and-forget senders and then return Err;
      // collect them so the Err path resolves each exactly once.
      const preStartErrors: StreamErrorPayload[] = [];
      this.coordinator.configureOperation(operation, this.activeCompactionRequest != null);
      const startRequest = preparedRequest
        ? preparedRequest.start.bind(preparedRequest)
        : this.aiService.streamMessage.bind(this.aiService);
      // Revalidate the recorded admission; this read never grants a newer Stop's authority.
      // The same check travels past runtime preparation to the engine's provider-start gate.
      const assertAdmissionCurrent = admissionCapture
        ? async () => {
            const current = await this.historyService.captureCompactionReplacement(
              this.workspaceId
            );
            if (isStreamStartAborted()) return;
            if (!current.success) throw new Error(current.error);
            if (
              current.data.nonce !== admissionCapture.nonce ||
              current.data.generation !== admissionCapture.generation
            )
              throw new Error(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE);
          }
        : undefined;
      const withAdmissionCurrent: StreamMessageOptions["withAdmissionCurrent"] = admissionCapture
        ? async (construct) => {
            const result = await this.historyService.runWithCompactionAdmission(
              this.workspaceId,
              admissionCapture,
              () => {
                if (!isStreamStartAborted()) construct();
              }
            );
            if (!result.success && !isStreamStartAborted()) throw new Error(result.error);
          }
        : undefined;
      try {
        await assertAdmissionCurrent?.();
      } catch (error) {
        return await fail(createUnknownSendMessageError(getErrorMessage(error)));
      }
      await this.persistWindowState(
        this.memoryContextByModelString,
        contextWindowKey(historyResult.data),
        { force: false }
      );
      if (isStreamStartAborted()) return Ok(undefined);
      const stopFence = () => !this.stoppedSince(admissionStopEpoch);
      const streamResult = await startRequest({
        assertAdmissionCurrent,
        withAdmissionCurrent,
        stopFence,
        messages: requestMessages,
        preDispatchConsentGate,
        resumesTurn: resumesTurn(preparation),
        workspaceId: this.workspaceId,
        modelString,
        abortSignal,
        thinkingLevel: effectiveThinkingLevel,
        // Orthogonal to thinking level; buildRequestHeaders gates it per model.
        reasoningMode: options?.reasoningMode,
        toolPolicy: options?.toolPolicy,
        additionalSystemContext: options?.additionalSystemContext,
        additionalSystemInstructions: options?.additionalSystemInstructions,
        maxOutputTokens: options?.maxOutputTokens,
        muxProviderOptions: getSendProviderOptions(options),
        agentInitiated,
        agentId: options?.agentId,
        acpPromptId,
        delegatedToolNames,
        autoModelRouting: options?.autoModelRoutingRecord,
        muxMetadata: streamMuxMetadata,
        turnOrigin,
        recordFileState,
        recordProposedPlan: this.recordProposedPlan,
        postCompactionAttachments,
        // Invoked by AIService after runtime.ensureReady() (project-scope
        // listing needs a running runtime). Still ordered after the
        // post-compaction check above: a just-consumed compaction boundary has
        // already reset the segment cache, so this stream recomputes the context.
        resolveMemoryContext: async (forModelString) => {
          // The window's first row keys the saved context (see resolveMemoryContext).
          const memoryContext = await this.resolveMemoryContext(
            forModelString,
            {
              excludeProjectSkillContent: memoryConsent?.excludeProjectSkillContent === true,
            },
            undefined,
            { windowKey: contextWindowKey(historyResult.data) }
          );
          if (memoryConsent && memoryContext?.carriesProjectSkillContent === true) {
            memoryConsent.carriesProjectSkillContent = true;
          }
          return memoryContext;
        },
        memoryWritesCarryProjectSkillContent,
        excludeProjectSkillContent: memoryConsent?.excludeProjectSkillContent === true,
        // Routed turn: tools that read memories/history or dispatch to another
        // provider re-read trust at the call (a revocation cannot wait for the
        // next step's gate).
        projectSkillContentStillReadable:
          memoryConsent !== undefined
            ? () => this.isRoutedProjectSkillTurnStillTrusted()
            : undefined,
        workspaceGoalService: this.workspaceGoalService,
        goalTurnKind: goalKind,
        goalTurnGoalId: goalId,
        taskTurnKind,
        disableWorkspaceAgents: options?.disableWorkspaceAgents,
        strictAgentResolution: options?.strictAgentResolution,
        hasQueuedMessages: this.hasQueuedMessages.bind(this),
        getQueuedInputStopCause: this.getQueuedInputStopCause.bind(this),
        queueSettledStepInput: this.queueSettledStepInput.bind(this),
        contextBudgetRolloverAvailable:
          this.contextController.isTokenBudgetActive(options) &&
          this.contextController.autoCompactionThreshold(modelString) < 1,
        enabledExperiments: this.windowExperimentSet(),
        requestAssemblySnapshot,
        onStepSettled: this.contextController.stepSettlement({
          kind: "starting",
          stream: { options },
        }),
        // The stage warning follows the user row (#5286). It is published under this send's
        // admission, like the user row itself, unless the start was superseded or stopped.
        onTurnStartStage: this.contextController.turnStartStage(options, (row) =>
          this.publishTurnStartStage(
            row,
            historyReadSequence,
            admissionCapture,
            isStreamStartAborted,
            stopFence
          )
        ),
        openaiTruncationModeOverride,
        ...this.compactionRetryInputBudget(),
        ...this.toolMediaRetryInput(),
        ...sendUserRowOptions(preparation),
        compactionContextRetryAvailable: this.hasCompactionContextRetry(),
        // Mid-turn thinking overrides clamp against the same floor as the
        // send-time level above (single source of truth for the floor).
        minThinkingLevel,
        activeTurnThinkingOverride,
        onPreStartError: ({ workspaceId: _workspaceId, ...payload }) =>
          preStartErrors.push(payload),
        onStreamStarting: (messageId) => {
          this.coordinator.streamStarting(operation, messageId);
        },
      });

      if (!streamResult.success) {
        if (!this.coordinator.isCurrentOperation(operation)) {
          for (const payload of preStartErrors) {
            this.coordinator.resolveErrorDecision(payload.messageId, "terminal");
          }
          return { success: false, error: streamResult.error, failureHandled: true };
        }
        const recovery = this.contextController.onSendFailure({
          phase: "preflight",
          error: streamResult.error,
          options,
        });
        if (recovery) {
          const rolled = await this.prepareContextRecovery(
            recovery.model,
            recovery.estimate,
            preparation?.editReservation
          );
          await using _rolloverRequest = rolled.success ? rolled.data?.request : undefined;
          if (
            !this.coordinator.isCurrentTurn(turn) ||
            !this.coordinator.isCurrentOperation(operation)
          ) {
            for (const payload of preStartErrors) {
              this.coordinator.resolveErrorDecision(payload.messageId, "terminal");
            }
            return { success: false, error: streamResult.error, failureHandled: true };
          }
          if (rolled.success && rolled.data) {
            return await this.streamWithHistory(
              turn,
              recovery.model,
              rolled.data.options ?? options,
              openaiTruncationModeOverride,
              true,
              agentInitiated,
              abortSignal,
              goalKind,
              goalId,
              taskTurnKind,
              activeTurnThinkingOverride,
              preparation,
              true,
              rolled.data.snapshot,
              rolled.data.request,
              undefined,
              compactionBaseOptions,
              routedConsentRejection,
              preRoutingOptions
            );
          }
          // This row passed send-time admission but never fit the final request.
          // Keep it visible without poisoning subsequent sends (including after restart).
          const rejected = await this.rejectActiveContextBudgetRequest();
          if (
            !this.coordinator.isCurrentTurn(turn) ||
            !this.coordinator.isCurrentOperation(operation)
          ) {
            for (const payload of preStartErrors) {
              this.coordinator.resolveErrorDecision(payload.messageId, "terminal");
            }
            return { success: false, error: streamResult.error, failureHandled: true };
          }
          if (!rejected.success) return await fail(rejected.error, acpPromptId);
          if (!rolled.success) return await fail(rolled.error, acpPromptId);
          return await fail(
            {
              type: "context_budget_blocked",
              message: `The assembled request exceeds the safe context budget for ${recovery.model}. Shorten the message, remove attachments, use /compact, or choose a larger model.`,
            },
            acpPromptId
          );
        }
        return await fail(streamResult.error, acpPromptId, preStartErrors);
      }

      if (preparation) {
        preparation.outcome = "delivered";
        this.adoptEvaluatorGoalCharge(preparation);
        // An already-resolved handle can launch recovery synchronously. Release the
        // valid edit's history exclusion first; canceled startup keeps it through its callback.
        if (isTurnLive()) this.releasePreparationEdit(preparation);
      }
      const handle = this.joinSendReceipt(streamResult.data, preparation?.cliReceipt);
      this.coordinator.consumeCompletion(operation, handle).catch((error: unknown) => {
        log.error("Failed to consume turn completion", { error: getErrorMessage(error) });
      });
      completionTransferred = true;
      return Ok(undefined);
    } finally {
      // Every pre-handle return/throw retires physical startup, including history and attachment
      // failures. A delivered handle keeps ownership through independent engine + policy completion.
      if (!completionTransferred) this.coordinator.finishStartup(operation);
    }
  }

  // A workspace event can be late or belong to a retry. Hand the sender only this preparation's
  // engine promise, and join its bookkeeping before terminal policy.
  private joinSendReceipt(handle: TurnStreamHandle, receipt?: CliSendReceipt): TurnStreamHandle {
    const dispatched = receipt?.onDispatch?.(handle).catch((error: unknown) => {
      log.error("Send receipt failed", {
        requestId: receipt.requestId,
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    });
    if (dispatched == null) return handle;
    return {
      messageId: handle.messageId,
      completion: Promise.all([handle.completion, dispatched]).then(([result]) => result),
    };
  }

  private resolveCompactionRequest(
    history: MuxMessage[],
    modelString: string,
    options?: SendMessageOptions
  ):
    | {
        id: string;
        modelString: string;
        options?: SendMessageOptions;
        source?: "idle-compaction" | "auto-compaction";
      }
    | undefined {
    const streamIsCompaction = isCompactionRequestMetadata(options?.muxMetadata);

    for (let index = history.length - 1; index >= 0; index -= 1) {
      const message = history[index];
      if (message.role !== "user") {
        continue;
      }
      const muxMetadata = message.metadata?.muxMetadata;
      if (isCompactionRequestMetadata(muxMetadata)) {
        return {
          id: message.id,
          modelString,
          options,
          source: muxMetadata.source,
        };
      }

      // Snapshot rows can follow a synthetic compaction request before stream startup.
      // Skip only those rows when the current send options identify this stream as compaction.
      if (!streamIsCompaction || message.metadata?.synthetic !== true) {
        return undefined;
      }
    }
    return undefined;
  }

  private async clearFailedAssistantMessage(messageId: string, reason: string): Promise<void> {
    this.contextController.reset("delete-message");
    const [partialResult, deleteMessageResult] = await Promise.all([
      this.historyService.deletePartial(this.workspaceId),
      this.historyService.deleteMessage(this.workspaceId, messageId),
    ]);

    if (!partialResult.success) {
      log.warn("Failed to clear partial before retry", {
        workspaceId: this.workspaceId,
        reason,
        error: partialResult.error,
      });
    }

    if (
      !deleteMessageResult.success &&
      !(
        typeof deleteMessageResult.error === "string" &&
        deleteMessageResult.error.includes("not found in history")
      )
    ) {
      log.warn("Failed to delete failed assistant placeholder", {
        workspaceId: this.workspaceId,
        reason,
        error: deleteMessageResult.error,
      });
    }
  }

  private async finalizeCompactionRetry(messageId: string): Promise<void> {
    this.activeCompactionRequest = undefined;
    this.resetActiveStreamState();
    this.emitChatEvent({
      type: "stream-abort",
      workspaceId: this.workspaceId,
      messageId,
    });
    await this.clearFailedAssistantMessage(messageId, "compaction-retry");
  }

  private supports1MContextRetry(modelString: string): boolean {
    return supports1MContext(modelString, this.getProvidersConfigSafe());
  }

  /** `options` with 1M context on for `modelString`; the request still runs on `requestModel`. */
  private withAnthropic1MContext(
    modelString: string,
    options: SendMessageOptions | undefined,
    requestModel: string
  ): SendMessageOptions | null {
    const providerOptions = withAnthropic1MContextIntent(modelString, options?.providerOptions);
    // Providers config resolves Coder gateway instances (the raw
    // coder:<instance>/<model> prefix is opaque without instance metadata).
    if (
      !isAnthropic1MEffectivelyEnabled(modelString, providerOptions, this.getProvidersConfigSafe())
    ) {
      return null;
    }
    return options
      ? { ...options, providerOptions }
      : { model: requestModel, agentId: WORKSPACE_DEFAULTS.agentId, providerOptions };
  }

  private isGptClassModel(modelString: string): boolean {
    const normalized = normalizeToCanonical(modelString);
    const [provider, modelName] = normalized.split(":", 2);
    return provider === "openai" && modelName?.toLowerCase().startsWith("gpt-");
  }

  /**
   * How the one compaction retry gets more room. GPT-class: OpenAI truncation plus half the
   * input budget. Anthropic models that can switch to 1M: 1M context, whose larger window sets
   * the trim budget (their first attempt is not trimmed, see resolveCompactionInputBudgetTokens).
   * Every other model: half the input budget, so trimCompactionInput drops more old history.
   * `model` is the model that overflowed: a refusal fallback when the stream swapped to one.
   * The retry still starts on the requested model, and its fallback rebuild gets the same
   * options and budget scale.
   */
  private resolveCompactionRetryPlan(
    context: {
      modelString: string;
      options?: SendMessageOptions;
    },
    model: string
  ): {
    options?: SendMessageOptions;
    label: string;
    openaiTruncation?: "auto";
    budgetScale?: number;
  } {
    const halfBudget = COMPACTION_RETRY_INPUT_BUDGET_SCALE;
    if (this.isGptClassModel(model)) {
      const label = "OpenAI truncation";
      return { options: context.options, label, openaiTruncation: "auto", budgetScale: halfBudget };
    }
    const providersConfig = this.activeStreamContext?.providersConfig ?? null;
    if (
      this.supports1MContextRetry(model) &&
      !this.is1MContextEnabledForModel(model, context.options, providersConfig)
    ) {
      const with1M = this.withAnthropic1MContext(model, context.options, context.modelString);
      if (with1M) return { options: with1M, label: "Anthropic 1M context" };
    }
    const label = "half the compaction input budget";
    return { options: context.options, label, budgetScale: halfBudget };
  }

  /** The input budget scale of a compaction request's retry, if its plan set one. */
  private compactionRetryInputBudget(): { compactionInputBudgetScale?: number } {
    const request = this.activeCompactionRequest;
    const scale = request != null ? this.compactionRetryBudgetScales.get(request.id) : undefined;
    return scale != null ? { compactionInputBudgetScale: scale } : {};
  }

  /**
   * After the provider rejected a request as too large (request_too_large), and until a turn
   * succeeds, requests (RetryManager's one retry, a manual retry, the next send) carry no older
   * tool media: the history only grows, so the same request would be rejected again.
   */
  private toolMediaRetryInput(): { dropToolMedia?: boolean } {
    return this.failureTypesSinceSuccess.has("request_too_large") ? { dropToolMedia: true } : {};
  }

  /**
   * Whether this stream's compaction request still has its one context_exceeded retry. A
   * compact-agent stream without compaction-request metadata has none (no
   * activeCompactionRequest), so TurnRequestBuilder trims its first attempt even on a model
   * that could retry at 1M.
   */
  private hasCompactionContextRetry(): boolean {
    const request = this.activeCompactionRequest;
    return request != null && !this.compactionRetryAttempts.has(request.id);
  }

  private async maybeRetryCompactionOnContextExceeded(data: {
    messageId: string;
    errorType?: string;
    /** The model whose request failed (StreamErrorPayload.model), when the engine knows it. */
    model?: string;
  }): Promise<boolean> {
    const expectedTurnId = this.coordinator.turnId;
    const expectedOperationId = this.coordinator.operationId;
    if (data.errorType !== "context_exceeded") {
      return false;
    }

    const context = this.activeCompactionRequest;
    if (!context) {
      return false;
    }

    if (this.compactionRetryAttempts.has(context.id)) {
      return false;
    }

    // Every model gets one retry (see resolveCompactionRetryPlan for how it gets more room).
    this.compactionRetryAttempts.add(context.id);
    const {
      options: retryOptions,
      label: retryLabel,
      openaiTruncation,
      budgetScale,
    } = this.resolveCompactionRetryPlan(context, overflowedModel(context, data.model));
    log.info(`Compaction hit context limit; retrying once with ${retryLabel}`, {
      workspaceId: this.workspaceId,
      model: context.modelString,
      failedModel: data.model,
      compactionRequestId: context.id,
    });

    // Capture attribution before finalizeCompactionRetry() clears active stream state.
    const retryAgentInitiated = this.activeStreamContext?.agentInitiated;
    const retryGoalKind = this.activeStreamContext?.goalKind;
    const retryGoalId = this.activeStreamContext?.goalId;
    // The routed turn's consent gate and row key too: this retry recreates the
    // stream outside StreamManager's gate-preserving recreations, and a later
    // auto-retry of the retry resumes through resumeStream.
    const retryConsentRejection = this.activeStreamContext?.routedConsentRejection;
    const retryUserMessageId = this.activeStreamUserMessageId;
    const retryTaskTurnKind = this.activeStreamContext?.taskTurnKind;
    const retryOptionsForResume = retryOptions ?? {
      model: context.modelString,
      agentId: WORKSPACE_DEFAULTS.agentId,
    };

    await this.finalizeCompactionRetry(data.messageId);

    // r40: the completion path passes through a transient idle gap here — a
    // context-discarding mutation admitted during that gap must not race the
    // retry stream (it would snapshot the transcript the mutation discards).
    // Skipping leaves the recovery decision to the terminal path, exactly
    // like a retry that failed to start.
    if (this.coordinator.admissionBlocked) {
      log.info("Skipping compaction retry: a context-discarding history mutation is in progress", {
        workspaceId: this.workspaceId,
      });
      return false;
    }

    if (!this.coordinator.isCurrentOperation(expectedOperationId)) return false;
    let claimedTurn: TurnId | undefined;
    using _preparation = {
      [Symbol.dispose]: () => {
        if (claimedTurn != null) this.coordinator.finishPreparation(claimedTurn);
      },
    };
    const admission = this.coordinator.prepare(
      {
        kind: "fresh",
        intent: "handoff",
        expectedTurnId,
      },
      undefined,
      (turnId) => {
        claimedTurn = turnId;
        this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(
          retryOptionsForResume.muxMetadata
        );
      }
    );
    if (admission.status !== "admitted") return false;
    const preparedTurn = admission.turnId;
    this.setAutoRetryResumeState(
      retryOptionsForResume,
      retryAgentInitiated,
      retryGoalKind,
      retryGoalId,
      retryTaskTurnKind,
      undefined,
      undefined,
      undefined,
      retryConsentRejection != null,
      retryUserMessageId
    );

    let retryResult: Result<void, SendMessageError>;
    // The half budget belongs to this automatic retry only. A later user resume of the same
    // compaction row reuses its request ID, and can run on a larger model or a changed history,
    // so it must trim to the normal budget. streamWithHistory reads the scale when it builds the
    // request, and the builder keeps it for its refusal-fallback rebuilds, so the entry can go
    // once the stream started, failed to start, or was skipped.
    if (budgetScale != null) this.compactionRetryBudgetScales.set(context.id, budgetScale);
    try {
      retryResult = await this.streamWithHistory(
        preparedTurn,
        context.modelString,
        retryOptions,
        openaiTruncation,
        undefined,
        retryAgentInitiated,
        undefined,
        retryGoalKind,
        retryGoalId,
        retryTaskTurnKind,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        context.admissionCapture,
        undefined,
        retryConsentRejection
      );
    } finally {
      this.compactionRetryBudgetScales.delete(context.id);
      if (this.coordinator.isCurrentTurn(preparedTurn)) {
        this.coordinator.finishPreparation(preparedTurn);
      }
    }
    if (!retryResult.success) {
      // Leave the recovery decision pending: the terminal path in
      // handleStreamError resolves it once settlement state is final, so
      // waiters (task/workspace-turn settlement) never observe a transient
      // "retry preparing" that already failed before stream startup.
      log.error("Compaction retry failed to start", {
        workspaceId: this.workspaceId,
        error: retryResult.error,
      });
      return false;
    }

    // streamWithHistory resolves once stream startup completed (the stream is
    // registered, so isStreaming is true); resolve the recovery decision only
    // now so waiters observe the actual retry outcome, not a pre-stream state.
    this.coordinator.resolveErrorDecision(data.messageId, "retry-started");
    return true;
  }

  private async maybeRetryWithoutPostCompactionOnContextExceeded(
    data: { messageId: string; errorType?: string },
    pendingState = this.pendingPostCompactionStateToAcknowledge
  ): Promise<boolean> {
    const expectedTurnId = this.coordinator.turnId;
    const expectedOperationId = this.coordinator.operationId;
    if (data.errorType !== "context_exceeded") {
      return false;
    }

    // Only retry if we actually injected post-compaction context.
    if (!this.activeStreamHadPostCompactionInjection) {
      return false;
    }

    // Guardrail: don't retry if we've already emitted any meaningful output.
    if (this.activeStreamHadAnyDelta) {
      return false;
    }

    const requestId = this.activeStreamUserMessageId;
    const context = this.activeStreamContext;
    if (!requestId || !context) {
      return false;
    }

    if (this.postCompactionRetryAttempts.has(requestId)) {
      return false;
    }

    this.postCompactionRetryAttempts.add(requestId);

    log.info("Post-compaction context hit context limit; retrying once without it", {
      workspaceId: this.workspaceId,
      requestId,
      model: context.modelString,
    });

    // The post-compaction context is likely the culprit; discard it so we don't loop.
    try {
      await this.contextController.discardFailedCarryover(pendingState);
      this.onPostCompactionStateChange?.();
    } catch (error) {
      log.warn("Failed to discard pending post-compaction state", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }

    // Abort the failed assistant placeholder and clean up persisted partial/history state.
    this.resetActiveStreamState();
    this.emitChatEvent({
      type: "stream-abort",
      workspaceId: this.workspaceId,
      messageId: data.messageId,
    });
    await this.clearFailedAssistantMessage(data.messageId, "post-compaction-retry");

    // r40: same admission gate as the compaction retry above — this path also
    // crosses a transient idle gap before re-entering PREPARING.
    if (this.coordinator.admissionBlocked) {
      log.info(
        "Skipping post-compaction retry: a context-discarding history mutation is in progress",
        { workspaceId: this.workspaceId }
      );
      return false;
    }

    // Retry the same request, but without post-compaction injection.
    if (!this.coordinator.isCurrentOperation(expectedOperationId)) return false;
    let claimedTurn: TurnId | undefined;
    using _preparation = {
      [Symbol.dispose]: () => {
        if (claimedTurn != null) this.coordinator.finishPreparation(claimedTurn);
      },
    };
    const admission = this.coordinator.prepare(
      {
        kind: "fresh",
        intent: "handoff",
        expectedTurnId,
      },
      undefined,
      (turnId) => {
        claimedTurn = turnId;
        this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(
          context.options?.muxMetadata
        );
      }
    );
    if (admission.status !== "admitted") return false;
    const preparedTurn = admission.turnId;

    let retryResult: Result<void, SendMessageError>;
    try {
      retryResult = await this.streamWithHistory(
        preparedTurn,
        context.modelString,
        context.options,
        context.openaiTruncationModeOverride,
        true,
        context.agentInitiated,
        undefined,
        context.goalKind,
        context.goalId,
        context.taskTurnKind,
        undefined,
        undefined,
        context.contextBudgetRetried,
        context.requestAssemblySnapshot,
        undefined,
        context.admissionCapture,
        // A routed turn's retry keeps its routed compaction policy AND its
        // consent gate: the rebuilt history still carries the project-skill
        // snapshot, and trust may have been revoked since the failed attempt.
        context.compactionBaseOptions,
        context.routedConsentRejection,
        context.preRoutingOptions
      );
    } finally {
      if (this.coordinator.isCurrentTurn(preparedTurn)) {
        this.coordinator.finishPreparation(preparedTurn);
      }
    }

    if (!retryResult.success) {
      // Leave the recovery decision pending: the terminal path in
      // handleStreamError resolves it once settlement state is final (see
      // maybeRetryCompactionOnContextExceeded).
      log.error("Post-compaction retry failed to start", {
        workspaceId: this.workspaceId,
        error: retryResult.error,
      });
      return false;
    }

    // Resolve only after startup completed so waiters observe the actual
    // retry outcome (see maybeRetryCompactionOnContextExceeded).
    this.coordinator.resolveErrorDecision(data.messageId, "retry-started");
    return true;
  }

  private async previewGoalAccountingFromUsage(input: {
    model: string;
    usage: LanguageModelV2Usage | undefined;
    providerMetadata?: Record<string, unknown>;
    metadataModel?: string;
    isCompaction?: boolean;
    goalKind?: GoalSyntheticMessageKind;
    agentInitiated?: boolean;
  }): Promise<void> {
    if (!this.workspaceGoalService) {
      return;
    }
    const displayUsage = createDisplayUsage(
      input.usage,
      input.model,
      input.providerMetadata,
      input.metadataModel
    );
    // Classify like final accounting so previews and stream-end agree on
    // whether this stream may charge a non-active goal — otherwise the Goal UI
    // shows growing maintenance cost mid-stream that snaps back at stream end.
    const streamOriginKind = getGoalStreamOriginKind(input);
    const evaluatorCostUsd =
      input.isCompaction === true ? 0 : (this.pendingEvaluatorGoalCostUsd ?? 0);
    const costUsd = (getTotalCost(displayUsage) ?? 0) + evaluatorCostUsd;
    try {
      await this.workspaceGoalService.previewStreamAccounting({
        workspaceId: this.workspaceId,
        costUsd,
        isCompaction: input.isCompaction === true,
        streamOriginKind,
        streamStartedAtMs: this.activeStreamStartedAtMs ?? null,
      });
    } catch (error) {
      log.warn("Failed to preview goal stream accounting", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async restoreGoalAccountingSnapshot(): Promise<void> {
    if (!this.workspaceGoalService) {
      return;
    }

    try {
      // Terminal stream errors do not run final goal accounting, so any
      // live cost preview from the failed stream must be discarded before
      // re-emitting the durable goal snapshot. Pass the stream start time so
      // any queued usage-delta preview from the same failed stream is ignored
      // under the goal service's workspace lock instead of repopulating stale
      // "budget used" after this restore.
      await this.workspaceGoalService.restoreGoalAccountingSnapshot(
        this.workspaceId,
        this.activeStreamStartedAtMs ?? null
      );
    } catch (error) {
      log.warn("Failed to restore goal accounting snapshot", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async recordGoalAccountingFromUsage(input: {
    model: string;
    usage: StreamEndEvent["metadata"]["usage"];
    providerMetadata?: Record<string, unknown>;
    metadataModel?: string;
    isCompaction?: boolean;
    goalKind?: GoalSyntheticMessageKind;
    agentInitiated?: boolean;
  }): Promise<void> {
    if (!this.workspaceGoalService) {
      return;
    }
    const displayUsage = createDisplayUsage(
      input.usage,
      input.model,
      input.providerMetadata,
      input.metadataModel
    );
    const streamOriginKind = getGoalStreamOriginKind(input);
    // The turn's accounting carries the evaluator spend that routed it (deferEvaluatorGoalCharge).
    let evaluatorCostUsd = 0;
    if (input.isCompaction !== true && this.pendingEvaluatorGoalCostUsd != null) {
      evaluatorCostUsd = this.pendingEvaluatorGoalCostUsd;
      this.pendingEvaluatorGoalCostUsd = undefined;
    }
    const costUsd = (getTotalCost(displayUsage) ?? 0) + evaluatorCostUsd;
    try {
      await this.workspaceGoalService.recordStreamAccounting({
        workspaceId: this.workspaceId,
        costUsd,
        isCompaction: input.isCompaction === true,
        streamOriginKind,
        streamStartedAtMs: this.activeStreamStartedAtMs ?? null,
      });
    } catch (error) {
      log.warn("Failed to record goal stream accounting", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private resetActiveStreamState(): void {
    this.activeToolCallIds.clear();
    this.activeStreamContext = undefined;
    this.activeStreamUserMessageId = undefined;
    this.activeStreamStartedAtMs = undefined;
    this.activeStreamHadPostCompactionInjection = false;
    this.activeStreamHadAnyDelta = false;
    this.pendingPostCompactionStateToAcknowledge = null;
  }

  private async handleStreamError(
    data: StreamErrorPayload,
    operation = this.coordinator.operationId
  ): Promise<void> {
    const turn = this.coordinator.turnId;
    const pendingStateToDiscard = this.pendingPostCompactionStateToAcknowledge;
    this.coordinator.beginPolicy(turn);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;

    this.queuedProviderToolEndAbortInFlight = false;
    this.clearLiveUsageState();
    const hadCompactionRequest = this.activeCompactionRequest !== undefined;
    const context = this.activeStreamContext;
    const recovery = this.contextController.onSendFailure({
      phase: "stream",
      stream: context,
      isCompactionRequest: hadCompactionRequest,
      hadOutput: this.activeStreamHadAnyDelta,
      errorType: data.errorType,
      exceeded: data.contextBudgetExceeded,
    });
    const rejectBudgetRequest = recovery?.rejectRequest === true;
    if (recovery && context) {
      const model = recovery.model;
      const rolled = await this.prepareContextRecovery(model, recovery.estimate);
      await using _rolloverRequest = rolled.success ? rolled.data?.request : undefined;
      if (
        !this.coordinator.isCurrentTurn(turn) ||
        !this.coordinator.isCurrentOperation(operation)
      ) {
        this.coordinator.resolveErrorDecision(data.messageId, "terminal");
        return;
      }
      if (rolled.success && rolled.data) {
        let claimedTurn: TurnId | undefined;
        using _preparation = {
          [Symbol.dispose]: () => {
            if (claimedTurn != null) this.coordinator.finishPreparation(claimedTurn);
          },
        };
        const admission = this.coordinator.prepare(
          { kind: "fresh", intent: "handoff", expectedTurnId: turn },
          undefined,
          (turnId) => {
            claimedTurn = turnId;
            this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(
              context.options?.muxMetadata
            );
          }
        );
        if (admission.status !== "admitted") {
          this.coordinator.resolveErrorDecision(data.messageId, "terminal");
          return;
        }
        const preparedTurn = admission.turnId;
        let retry: Result<void, SendMessageError>;
        try {
          retry = await this.streamWithHistory(
            preparedTurn,
            model,
            rolled.data.options ?? context.options,
            context.openaiTruncationModeOverride,
            true,
            context.agentInitiated,
            undefined,
            context.goalKind,
            context.goalId,
            context.taskTurnKind,
            undefined,
            undefined,
            true,
            rolled.data.snapshot,
            rolled.data.request,
            context.admissionCapture,
            context.compactionBaseOptions,
            context.routedConsentRejection,
            context.preRoutingOptions
          );
        } finally {
          if (this.coordinator.isCurrentTurn(preparedTurn)) {
            this.coordinator.finishPreparation(preparedTurn);
          }
        }
        this.coordinator.resolveErrorDecision(
          data.messageId,
          retry.success ? "retry-started" : "terminal"
        );
        return;
      }
      if (!rolled.success)
        data = { ...data, ...buildStreamErrorEventData(rolled.error), messageId: data.messageId };
    }
    if (
      await this.maybeRetryCompactionOnContextExceeded({
        messageId: data.messageId,
        errorType: data.errorType,
        model: data.model,
      })
    ) {
      return; // retry set PREPARING
    }

    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;

    if (
      await this.maybeRetryWithoutPostCompactionOnContextExceeded(
        { messageId: data.messageId, errorType: data.errorType },
        pendingStateToDiscard
      )
    ) {
      return; // retry set PREPARING
    }

    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;

    // Provider overflow arrives asynchronously, but must exclude the same
    // undelivered request payloads as preflight rejection. Preserve started turns.
    if (rejectBudgetRequest) {
      const rejected = await this.rejectActiveContextBudgetRequest();
      if (
        !this.coordinator.isCurrentTurn(turn) ||
        !this.coordinator.isCurrentOperation(operation)
      ) {
        this.coordinator.resolveErrorDecision(data.messageId, "terminal");
        return;
      }
      if (!rejected.success)
        data = { ...data, ...buildStreamErrorEventData(rejected.error), messageId: data.messageId };
    }

    // Terminal error — no retry succeeded
    const failedUserMessageId = this.activeStreamUserMessageId;
    const failureType = data.errorType ?? "unknown";
    this.failureTypesSinceSuccess.add(failureType);
    const streamErrorMessage = createStreamErrorMessage(data);
    this.setTerminalStreamLifecycle("failed");
    this.terminalStreamError = streamErrorMessage;
    // The failed stream's cost is discarded below, but the evaluator that routed it was
    // billed: charge that spend by itself (captured before the await, so a superseding turn's
    // charge is not swept up) rather than let it land on whichever unrelated turn streams next.
    const evaluatorCostUsd = this.pendingEvaluatorGoalCostUsd;
    this.pendingEvaluatorGoalCostUsd = undefined;
    await this.restoreGoalAccountingSnapshot();
    await this.chargeEvaluatorSpendToGoal(evaluatorCostUsd);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    this.activeCompactionRequest = undefined;
    this.resetActiveStreamState();

    if (hadCompactionRequest && !this.coordinator.disposed) {
      this.clearQueue();
    }

    // A mid-turn consent rejection (per-step gate) leaves the turn's
    // in-flight assistant parts in partial.json — persisted by the stream
    // error path BEFORE this handler runs. The next send would commit them
    // as an orphaned assistant row that the user-row rejection filter cannot
    // remove (and that can break tool/message ordering). Delete them with
    // the rejected turn; if the delete fails, quarantine the would-be
    // committed row id.
    if (typeof data.error === "string" && data.error.includes(ROUTED_SKILL_TRUST_REVOKED_MESSAGE)) {
      try {
        const rejectedPartial = await this.historyService.readPartial(this.workspaceId);
        const deleteResult = await this.historyService.deletePartial(this.workspaceId);
        if (!deleteResult.success && rejectedPartial?.id != null) {
          this.unstampedRejectedRowIds.add(rejectedPartial.id);
          // Durable record for the repair the next request build (or
          // startup) must finish; the in-memory quarantine alone dies with
          // the process. Keyed by the turn's row: the repair ties a
          // surviving partial to its turn through that key.
          if (failedUserMessageId != null) {
            await this.addPendingRejectedTurnRepairKey(failedUserMessageId);
          }
        }
      } catch (error) {
        log.warn("Failed to remove in-flight assistant after consent rejection", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      }
    }

    try {
      await this.handleStreamFailureForAutoRetry(
        streamErrorRetryFailure(failureType, data),
        undefined,
        context?.admissionAutoRetryStops
      );
    } catch (error) {
      // Uncertain cancellation forbids this retry, but terminal error cleanup must still finish.
      // Startup callers keep the rejection so their recovery checkpoint remains retryable.
      log.warn("Terminal auto-retry unavailable", { workspaceId: this.workspaceId, error });
    }
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    await this.updateStartupAutoRetryAbandonFromFailure(
      failureType,
      failedUserMessageId,
      data.error
    );
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    this.coordinator.resolveErrorDecision(data.messageId, "terminal");

    this.emitChatEvent(streamErrorMessage);
    this.coordinator.finishTurn(turn);
    await this.recordGoalAdvancementAfterStreamError(failureType, context);
  }

  /**
   * The user's own manual input is queued or dispatching. Only automatic queued work owes the
   * goal advancement: a manual entry runs as the user's turn, and one refused at its dispatch
   * becomes held input the user must resend or discard, which the goal must not advance over.
   */
  private queuedWorkHasUserInput(): boolean {
    return this.messageQueue.hasManualUserInput() || this.coordinator.manualFollowUpPending;
  }

  /**
   * User input the goal never advances over: queued or held input, or the user's dequeued
   * manual send still preparing (it leaves the queue before it publishes, and a failed
   * preparation restores it to the composer).
   */
  private userInputBlocksGoalAdvancement(): boolean {
    return (
      this.hasPendingUserInput() || this.preparingQueuedInput?.attempt.acceptanceOrigin === "manual"
    );
  }

  /**
   * Record that the goal continuation this turn would request at its end is owed by queued work
   * instead. The fence is sampled now, so a Stop, pause, completion or replacement before
   * the queued work settles wins over the owed advancement.
   */
  private oweGoalAdvancementToQueuedWork(turnOptions: SendMessageOptions | undefined): void {
    const goalService = this.workspaceGoalService;
    if (goalService == null || this.coordinator.closing) return;
    if (turnOptions?.agentId === "plan" || turnOptions?.agentId === "compact") return;
    if (this.config.findWorkspace(this.workspaceId)?.parentWorkspaceId != null) return;
    this.pendingGoalAdvancement = {
      origin: "abandoned",
      fence: goalService.captureGoalAdvancementFence(this.workspaceId),
      sendOptions: goalAdvancementSendOptions(turnOptions),
    };
  }

  /**
   * The one wake-up path for goal advancement, whatever its origin. Every blocker re-runs it
   * when it clears: the idle transition (a turn, preparation or retried send ended), a queue
   * mutation (entry dequeued, refused, withdrawn or removed, including TaskService withdrawals),
   * held-input removal, and an auto-retry cancellation. While anything blocks, it does nothing.
   * Once nothing does, it hands the pending advancement to the goal service exactly once
   * (the record is cleared before the hand-over), and wakes a continuation whose dispatch
   * stopped on queued user input (the goal service keeps that flag until it is consumed, so the
   * wake is also once per block).
   */
  private reevaluateGoalAdvancement(): void {
    // Blockers: a turn or preparation (its end re-evaluates), queued work or a manual follow-up
    // (the queue mutation that removes it re-evaluates), a scheduled auto-retry (it fires through
    // a turn, or its cancellation re-evaluates), and user input the goal never advances over.
    if (this.coordinator.phase !== "idle" || this.hasPendingManualFollowUp()) return;
    if (this.hasPendingAutoRetry() || this.userInputBlocksGoalAdvancement()) return;
    const goalService = this.workspaceGoalService;
    if (goalService == null || this.coordinator.closing || this.isStopInProgress()) return;
    const pending = this.pendingGoalAdvancement;
    this.pendingGoalAdvancement = null;
    if (pending != null) {
      const request = {
        workspaceId: this.workspaceId,
        fence: pending.fence,
        ...(pending.sendOptions != null ? { sendOptions: pending.sendOptions } : {}),
      };
      (pending.origin === "stream_error"
        ? goalService.requestContinuationAfterStreamError(request)
        : goalService.requestAdvancementAfterAbandonedAutomaticWork(request)
      ).catch((error: unknown) => {
        log.warn("Failed to request goal advancement", {
          workspaceId: this.workspaceId,
          origin: pending.origin,
          error: getErrorMessage(error),
        });
      });
    }
    // Also after a hand-over: one whose fence moved arms nothing and must not strand a
    // continuation that the cleared blocker had stopped.
    goalService.wakeContinuationBlockedByUserInput(this.workspaceId);
  }

  /**
   * Terminal-error settlement (#5461). Unconditional first step: a goal turn that failed
   * retires the kickoff candidate it fired, before any early return below, so no later stream end
   * can re-dispatch failed work (an auto-retry opt-out must not be revived by an unrelated turn).
   * Then, after an error that RetryManager does not retry (non-retryable, such as authentication
   * or quota) and without an auto-retry opt-out, record a `stream_error` advancement: the goal
   * service resumes the active goal with bounded backoff once nothing blocks it (see
   * WorkspaceGoalService.requestContinuationAfterStreamError). Retryable errors are already
   * resumed by RetryManager, whose successful stream end continues the goal. The fence is
   * captured before the preference read and setAutoRetryEnabled(false) moves it synchronously, so
   * an opt-out racing this hook, or landing while the advancement waits, always wins.
   */
  private async recordGoalAdvancementAfterStreamError(
    failureType: string,
    failed: { options?: SendMessageOptions; goalKind?: string; goalId?: string } | undefined
  ): Promise<void> {
    const goalService = this.workspaceGoalService;
    if (goalService == null) return;
    if (failed?.goalKind != null && failed.goalId != null) {
      goalService.retireKickoffFiredByFailedTurn(this.workspaceId, failed.goalId);
    }
    if (failureType === "aborted" || this.coordinator.closing) return;
    if (this.retryManager.isRetryPending) return;
    const failedOptions = failed?.options;
    if (failedOptions?.agentId === "plan" || failedOptions?.agentId === "compact") return;
    if (this.config.findWorkspace(this.workspaceId)?.parentWorkspaceId != null) return;
    // Bumped only by a record that will record: a failure that settles nothing (aborted, retried,
    // plan or compact) must not make an earlier record stale.
    const generation = ++this.goalAdvancementRecordGeneration;
    try {
      const fence = goalService.captureGoalAdvancementFence(this.workspaceId);
      const autoRetryEnabled = await this.loadAutoRetryEnabledPreference();
      if (
        generation !== this.goalAdvancementRecordGeneration ||
        !autoRetryEnabled ||
        this.autoRetryOptOutsInFlight > 0 ||
        this.coordinator.closing ||
        this.retryManager.isRetryPending
      ) {
        return;
      }
      // A turn that started during the preference read and ends normally moves the fence's success
      // generation, so this record then arms nothing; one that fails records its own.
      this.pendingGoalAdvancement = {
        origin: "stream_error",
        fence,
        sendOptions: goalAdvancementSendOptions(failedOptions),
      };
      this.reevaluateGoalAdvancement();
    } catch (error) {
      log.warn("Failed to record goal advancement after a terminal stream error", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async handleStartupAbort(
    payload: StreamAbortEvent,
    operation = this.coordinator.operationId
  ): Promise<void> {
    const turn = this.coordinator.turnId;
    // A delivered handle that aborted before its stream registered never streams either.
    this.settleAdmittedQueueCutReceipts(turn, "prestream-failed");
    log.debug("Forwarding stream-abort without phase transition (not in STREAMING)", {
      workspaceId: this.workspaceId,
      turnPhase: this.coordinator.phase,
    });

    const preStreamAbortReason = "abortReason" in payload ? payload.abortReason : undefined;
    if (this.coordinator.phase === "preparing") {
      this.clearPreparingRuntimeStatus();
      this.setTerminalStreamLifecycle("interrupted", {
        abortReason: preStreamAbortReason,
        hadAnyOutput: false,
      });
    }
    if (preStreamAbortReason === "user") {
      await this.workspaceGoalService?.recordUserStoppedStream(this.workspaceId);
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;
    }
    await this.updateStartupAutoRetryAbandonFromAbort(
      preStreamAbortReason,
      this.activeStreamUserMessageId
    );
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;

    this.queuedProviderToolEndAbortInFlight = false;
    this.activeToolCallIds.clear();
    this.emitChatEvent(payload);
  }

  private async handleTurnAbort(
    payload: StreamAbortEvent,
    systemMessageTokens?: number,
    operation = this.coordinator.operationId
  ): Promise<void> {
    const turn = this.coordinator.turnId;
    this.coordinator.beginPolicy(turn);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    const hadAnyOutput = this.activeStreamHadAnyDelta;
    let emittedAbort = false;
    try {
      // A configured fallback can bill a different model than the requested one.
      const activeModelForAbort = payload.metadata?.model ?? this.activeStreamContext?.modelString;
      const activeOptionsForAbort = this.activeStreamContext?.options;
      const activeRoutedForAbort = this.activeStreamContext?.compactionBaseOptions != null;
      this.lastSystemMessageTokens = systemMessageTokens ?? this.lastSystemMessageTokens;
      if (activeModelForAbort) {
        this.updateUsageStateFromModelUsage({
          model: activeModelForAbort,
          usage: payload.metadata?.contextUsage,
          providerMetadata:
            payload.metadata?.contextProviderMetadata ?? payload.metadata?.providerMetadata,
          live: false,
        });
      }
      this.clearLiveUsageState();

      const failedUserMessageId = this.activeStreamUserMessageId;
      const hadCompactionRequest = this.activeCompactionRequest !== undefined;
      const abortReason = "abortReason" in payload ? payload.abortReason : undefined;
      const isQueuedProviderToolEndAbort =
        this.queuedProviderToolEndAbortInFlight && abortReason !== "user";
      if (abortReason === "user") {
        this.contextController.clearBudgetState();
        await this.workspaceGoalService?.recordUserStoppedStream(this.workspaceId);
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      if (activeModelForAbort) {
        // Forward goalKind / agentInitiated from the active stream context so
        // an interrupted continuation/wrap stream is correctly classified
        // as `goal_continuation` / `goal_budget_limit` and counts toward
        // the turn cap. Without this, getGoalStreamOriginKind falls back to
        // `"user"` and the interrupted synthetic turn would not consume a
        // turn, under-enforcing limits (Codex P2 PRRT_kwDOPxxmWM5_t9Bu).
        await this.recordGoalAccountingFromUsage({
          model: activeModelForAbort,
          usage: payload.metadata?.usage,
          providerMetadata: payload.metadata?.providerMetadata,
          metadataModel: payload.metadata?.metadataModel,
          goalKind: this.activeStreamContext?.goalKind,
          agentInitiated: this.activeStreamContext?.agentInitiated,
          isCompaction: hadCompactionRequest,
        });
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      // An aborted compaction never reaches its follow-up (the queue is cleared below), so the
      // evaluator spend it carried for that follow-up cannot ride the follow-up's accounting.
      if (hadCompactionRequest && this.pendingEvaluatorGoalCostUsd != null) {
        await this.settlePendingEvaluatorGoalCharge();
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      if (abortReason !== "user") {
        await this.workspaceGoalService?.applyPendingAfterStreamEnd(this.workspaceId);
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      this.setTerminalStreamLifecycle("interrupted", { abortReason });
      this.activeCompactionRequest = undefined;
      this.resetActiveStreamState();
      if (
        !hadCompactionRequest &&
        activeModelForAbort &&
        !this.coordinator.compactionIntent.abandoned
      ) {
        await this.contextController.onStreamSettled({
          model: activeModelForAbort,
          options: activeOptionsForAbort,
          routedTurn: activeRoutedForAbort,
        });
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      if (hadCompactionRequest && !this.coordinator.disposed) {
        this.clearQueue();
      }
      if (!isQueuedProviderToolEndAbort) {
        await this.handleStreamFailureForAutoRetry({
          type: "aborted",
          message: abortReason,
        });
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }
      await this.updateStartupAutoRetryAbandonFromAbort(abortReason, failedUserMessageId);
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;
      emittedAbort = true;
      this.emitChatEvent(payload);
      // A tool-end soft stop ends this turn for its queued successor, which continues the goal at
      // its own end; if the successor never streams (withdrawn, refused), the advancement is owed.
      if (isQueuedProviderToolEndAbort && !this.queuedWorkHasUserInput()) {
        this.oweGoalAdvancementToQueuedWork(activeOptionsForAbort);
      }
      const dispatchedQueuedMessage =
        !this.midStreamCompactionPending &&
        !this.contextController.isApplying() &&
        this.dispatchQueuedProviderToolEndMessageAfterAbort(abortReason);
      if (!dispatchedQueuedMessage) {
        this.coordinator.finishTurn(turn);
      }
    } finally {
      // Accounting failure must not strand COMPLETING: an edit may be waiting for idle while
      // app shutdown joins its physical lease. Keep the failure visible to the policy reporter,
      // deliver the terminal once, and never finalize a replacement admitted by a callback.
      if (
        this.coordinator.isCurrentOperation(operation) &&
        this.coordinator.isCurrentTurn(turn) &&
        this.coordinator.phase === "completing"
      ) {
        this.setTerminalStreamLifecycle("interrupted", {
          abortReason: payload.abortReason,
          hadAnyOutput,
        });
        this.activeCompactionRequest = undefined;
        this.resetActiveStreamState();
        try {
          if (!emittedAbort) this.emitChatEvent(payload);
        } finally {
          if (this.coordinator.isCurrentOperation(operation)) this.coordinator.finishTurn(turn);
        }
      }
    }
  }

  /**
   * Options for an autonomous follow-up of a routed stream: the pre-routing
   * options when the stream still knows them, else — a resumed routed turn,
   * whose durable row keeps only the routed options — the workspace's own
   * persisted AI settings for the turn's agent. The routed options stay the
   * last resort when neither is available.
   */
  private async continuationOptionsAfterRoutedStream(
    routed: SendMessageOptions,
    preRouting: SendMessageOptions | undefined
  ): Promise<SendMessageOptions> {
    if (preRouting != null) return preRouting;
    const metadata = await this.aiService.getWorkspaceMetadata(this.workspaceId);
    if (!metadata.success) return routed;
    const agentId = routed.agentId ?? WORKSPACE_DEFAULTS.agentId;
    const settings = metadata.data.aiSettingsByAgent?.[agentId] ?? metadata.data.aiSettings;
    if (settings?.model == null) return routed;
    return {
      ...routed,
      model: settings.model,
      ...(settings.thinkingLevel != null ? { thinkingLevel: settings.thinkingLevel } : {}),
    };
  }

  private async handleTurnSuccess(
    payload: StreamEndEvent,
    operation = this.coordinator.operationId
  ): Promise<void> {
    const turn = this.coordinator.turnId;
    const pendingStateToAcknowledge = this.pendingPostCompactionStateToAcknowledge;
    this.coordinator.beginPolicy(turn);
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;
    this.retryManager.handleStreamSuccess();
    this.failureTypesSinceSuccess.clear();
    // A stream that ended normally proves the provider recovered: the next terminal error starts a
    // new goal resume episode, whatever path (queued successor or stream-end hook) follows.
    this.workspaceGoalService?.resetStreamErrorResumeEpisode(this.workspaceId);
    await this.clearStartupAutoRetryAbandon();
    if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
      return;

    const streamEndPayload = payload;
    const activeStreamGoalKind = this.activeStreamContext?.goalKind;
    const activeStreamOptions = this.activeStreamContext?.options;
    const activeStreamRouted = this.activeStreamContext?.compactionBaseOptions != null;
    const activeStreamPreRoutingOptions = this.activeStreamContext?.preRoutingOptions;
    // A turn.stop continuation keeps this stream's goal provenance (read before the reset below).
    const activeStreamProvenance = this.readStopContinuationProvenance(payload);

    let goalContinuationRequest: {
      sendOptions: SendMessageOptions;
      streamEndedAtMs: number;
    } | null = null;
    let emittedStreamEnd = false;
    const completedCompactionRequest = this.activeCompactionRequest;
    let continuedAfterCompaction = false;

    try {
      this.activeCompactionRequest = undefined;
      this.lastSystemMessageTokens =
        streamEndPayload.metadata.systemMessageTokens ?? this.lastSystemMessageTokens;
      this.updateUsageStateFromModelUsage({
        model: streamEndPayload.metadata.model,
        usage: streamEndPayload.metadata.contextUsage,
        providerMetadata:
          streamEndPayload.metadata.contextProviderMetadata ??
          streamEndPayload.metadata.providerMetadata,
        live: false,
      });
      this.clearLiveUsageState();

      // Await report bookkeeping before compaction can remove its receipts. A storage
      // failure must not discard successful-turn accounting or strand queued input; the
      // pending wake remains retryable, even if recovery must conservatively deliver it.
      try {
        await this.onBeforeTurnCompletion?.();
      } catch (error) {
        log.warn("Response bookkeeping failed", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      }
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;

      const handled = await this.contextController.compaction.handleCompletion(
        streamEndPayload,
        completedCompactionRequest?.id,
        () =>
          this.coordinator.isCurrentTurn(turn) && this.coordinator.isCurrentOperation(operation),
        completedCompactionRequest?.publication
      );
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;

      await this.recordGoalAccountingFromUsage({
        model: streamEndPayload.metadata.model,
        usage: streamEndPayload.metadata.usage,
        providerMetadata: streamEndPayload.metadata.providerMetadata,
        metadataModel: streamEndPayload.metadata.metadataModel,
        goalKind: this.activeStreamContext?.goalKind,
        agentInitiated: this.activeStreamContext?.agentInitiated,
        isCompaction: handled,
      });
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;
      await this.workspaceGoalService?.applyPendingAfterStreamEnd(this.workspaceId);
      this.workspaceGoalService?.settleStreamAccountingReceipt(
        this.workspaceId,
        streamEndPayload.messageId
      );
      if (!this.coordinator.isCurrentTurn(turn) || !this.coordinator.isCurrentOperation(operation))
        return;

      if (!handled) {
        this.emitChatEvent(payload);
        emittedStreamEnd = true;

        if (pendingStateToAcknowledge) {
          if (this.pendingPostCompactionStateToAcknowledge === pendingStateToAcknowledge)
            this.pendingPostCompactionStateToAcknowledge = null;
          try {
            await this.contextController.compaction.ackPendingStateConsumed(
              pendingStateToAcknowledge
            );
            if (
              !this.coordinator.isCurrentTurn(turn) ||
              !this.coordinator.isCurrentOperation(operation)
            )
              return;
          } catch (error) {
            log.warn("Failed to ack pending post-compaction state", {
              workspaceId: this.workspaceId,
              error: getErrorMessage(error),
            });
          }
          this.onPostCompactionStateChange?.();
        }
      } else {
        // CompactionHandler emits its own sanitized stream-end; mark as handled
        // so the catch block doesn't re-emit the unsanitized original payload.
        emittedStreamEnd = true;

        // Compaction collapses history to a boundary summary, so prior context-usage snapshots
        // are stale. Clear them to prevent immediate re-trigger loops on the follow-up turn.
        this.clearUsageState();

        if (completedCompactionRequest?.source === "auto-compaction") {
          this.contextController.noteAutoCompactionCompleted();
          this.emitChatEvent({
            type: "auto-compaction-completed",
            newUsagePercent: 0,
          });
        }
      }

      // IMPORTANT: reset BEFORE anything that can start a new stream,
      // so the next turn doesn't get its state clobbered by our cleanup.
      this.resetActiveStreamState();
      if (!handled && !completedCompactionRequest) {
        await this.contextController.onStreamSettled({
          model: streamEndPayload.metadata.model,
          options: activeStreamOptions,
          routedTurn: activeStreamRouted,
        });
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }

      if (handled) {
        // Dispatch follow-up AFTER reset so it can set its own stream state. Child lifecycle
        // settlement defers only when this durable continuation was actually accepted.
        // When tail copies were appended the summary is not the last row, so
        // target it by ID (stashed in onCompactionComplete).
        const tailCopySummaryId = this.pendingCompactionFollowUpSummaryId;
        this.coordinator.recordCompactionSummary(null);
        continuedAfterCompaction = await this.dispatchPendingFollowUp(
          tailCopySummaryId ?? undefined
        );
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }

      // A compaction turn whose summary the handler rejected is not a turn end either: its
      // continuation would run as an extra turn with the compaction options (Codex
      // PRRT_kwDOPxxmWM6reqlp).
      if (!handled && completedCompactionRequest == null && !this.coordinator.editBlocked()) {
        // Before the queue flush: a continuation is queued work, so the flush dispatches it and
        // the goal loop waits for it, and input the user queued meanwhile wins over it.
        await this.runTurnStopHooks(streamEndPayload, activeStreamOptions, activeStreamProvenance);
        if (
          !this.coordinator.isCurrentTurn(turn) ||
          !this.coordinator.isCurrentOperation(operation)
        )
          return;
      }

      // Stream end: auto-send queued messages (for user messages typed during streaming)
      // and suppress goal continuations for external slash workflow follow-ups waiting on idle.
      // P2: if an edit is waiting, skip the queue flush so the edit truncates first.
      const hadQueuedMessages = this.hasPendingManualFollowUp();
      // Read before the queue drains: a refused manual entry leaves the queue as held input.
      const queuedWorkIsAutomatic = hadQueuedMessages && !this.queuedWorkHasUserInput();
      const continuousApplyPending =
        this.midStreamCompactionPending || this.contextController.isApplying();
      if (this.coordinator.editBlocked() || continuousApplyPending) {
        this.queuedProviderToolEndAbortInFlight = false;
        // Do not dispatch stream-end follow-ups while the edit flow is waiting
        // for IDLE; truncation must run before any synthetic turn resumes.
      } else {
        this.sendQueuedMessages("terminal");
      }

      if (
        !handled &&
        !this.coordinator.editBlocked() &&
        !continuousApplyPending &&
        queuedWorkIsAutomatic
      ) {
        // The queued turn continues the goal at its own stream end; if it never streams, the
        // continuation is still owed (abandoned automatic work).
        this.oweGoalAdvancementToQueuedWork(activeStreamOptions);
      }
      if (
        !handled &&
        !this.coordinator.editBlocked() &&
        !continuousApplyPending &&
        !hadQueuedMessages
      ) {
        // A routed stream's class model is one send only: the goal
        // continuation is a fresh synthetic send with neither the skill
        // invocation nor its consent obligation, so it runs on the
        // workspace's own model — on the class provider it would keep
        // receiving history that withholding protects after a revocation.
        const sendOptions =
          activeStreamRouted && activeStreamOptions != null
            ? await this.continuationOptionsAfterRoutedStream(
                activeStreamOptions,
                activeStreamPreRoutingOptions
              )
            : (activeStreamOptions ?? {
                model: streamEndPayload.metadata.model,
                agentId: WORKSPACE_DEFAULTS.agentId,
              });
        // TaskService owns every turn of a sub-agent: it arbitrates the child's goal at stream end
        // (silent completion, wrap-up, continuation, report) instead of this session's goal loop.
        const isChildWorkspace =
          this.config.findWorkspace(this.workspaceId)?.parentWorkspaceId != null;
        if (
          sendOptions.agentId !== "plan" &&
          sendOptions.agentId !== "compact" &&
          !isChildWorkspace
        ) {
          // If a `goal_continuation` turn ended without any tool calls,
          // interpret the text-only finish as an implicit `complete_goal`.
          // The continuation prompt asks the agent to call `complete_goal`
          // explicitly, but real models sometimes finish with a plain
          // "looks done" reply instead — without this fallback the
          // continuation loop would re-fire on the same idle output until
          // budget/cooldown gates intervene. We restrict to continuation
          // turns (not user messages, not budget-limit wrap-ups) so a
          // user's first manual turn answered with text is never
          // mistaken for completion. `requestContinuationAfterStreamEnd`
          // below safely no-ops once the goal flips to `complete`.
          if (activeStreamGoalKind === GOAL_CONTINUATION_KIND) {
            await this.maybeAutoCompleteGoalFromSilentContinuation(
              streamEndPayload,
              sendOptions.toolPolicy
            );
            if (
              !this.coordinator.isCurrentTurn(turn) ||
              !this.coordinator.isCurrentOperation(operation)
            )
              return;
          }

          goalContinuationRequest = {
            sendOptions,
            // Wall clock: WorkspaceGoalService compares it with its own Date.now() times (#7282).
            streamEndedAtMs: nodeClock.nowMs(),
          };
        }
      }
    } catch (error) {
      const streamEndCleanupError = getErrorMessage(error);
      log.error("stream-end cleanup failed", {
        workspaceId: this.workspaceId,
        error: streamEndCleanupError,
      });

      // Defense-in-depth: unblock renderer if compaction handler threw before we emitted.
      if (this.coordinator.isCurrentOperation(operation) && !emittedStreamEnd) {
        try {
          this.emitChatEvent(payload);
        } catch {
          // Best-effort; don't mask the original error.
        }
      }
    } finally {
      if (completedCompactionRequest != null) {
        this.coordinator.resolveCompactionDecision(
          streamEndPayload.messageId,
          continuedAfterCompaction
        );
      }

      // Only clean up if we're still in COMPLETING — a new turn started by
      // dispatchPendingFollowUp() or sendQueuedMessages()
      // owns the stream state now.
      if (
        this.coordinator.isCurrentOperation(operation) &&
        this.coordinator.phase === "completing"
      ) {
        this.resetActiveStreamState();
        this.coordinator.finishTurn(turn);
        if (goalContinuationRequest != null) {
          await this.workspaceGoalService?.requestContinuationAfterStreamEnd({
            workspaceId: this.workspaceId,
            sendOptions: goalContinuationRequest.sendOptions,
            streamEndedAtMs: goalContinuationRequest.streamEndedAtMs,
          });
        }
      }
    }
  }

  /**
   * Run the turn.stop prompt hooks (Codex Stop) for a turn that ended normally. A continuation
   * (Codex `decision: "block"`) queues its prompt as a new synthetic user row. Each hook continues
   * a user turn up to its own limit (runTurnStopHooks), and all of them together at most
   * MAX_PLUGIN_CONTINUATIONS_PER_USER_TURN times. Xum's own nudges (needsTodoTurnEndNudge,
   * statusPageTurnEndNudge, layoutTurnEndNudge) ride the same continuation and gates. Sub-agent
   * turns skip the hooks: TaskService owns their stream end (Codex has SubagentStop for them). A
   * delegated workspace turn (`workspace-turn-task`) skips them for the same reason:
   * WorkspaceTurnManager settles its handle from this stream end, and can remove a disposable
   * workspace, while a slow hook still runs, so a continuation would arrive after the caller
   * already got the turn as finished.
   */
  private async runTurnStopHooks(
    payload: StreamEndEvent,
    options: SendMessageOptions | undefined,
    provenance: StopContinuationProvenance
  ): Promise<void> {
    if (this.config.findWorkspace(this.workspaceId)?.parentWorkspaceId != null) return;
    if (provenance.delegatedWorkspaceTurn) return;
    // Input queued during the turn is its next turn: the turn has not stopped, so Stop does
    // not run (Codex PRRT_kwDOPxxmWM6rPrjz). The flush below dispatches it. A turn whose end an
    // outside client already received ran to its end for that client: its hooks still run
    // (they only lose the continuation, below). Only committed queue entries count here: a manual
    // reservation or a send in preflight can still fail without starting a turn, and this turn's
    // Stop notices would then be lost (Codex PRRT_kwDOPxxmWM6sT80F). Those still cancel the
    // continuation below.
    if (!provenance.externallyOwnedTurn && this.messageQueue.hasDispatchableEntries()) {
      this.resetStopHookCounts();
      return;
    }
    // A hard Stop can land while a slow hook runs, after the stream ended: it then finds no live
    // stream to supersede and clears the queue before the hook returns. Its epoch fences the
    // continuation instead (rechecked below, after the last await, and at the continuation's
    // admission). The baseline is the turn's admission, not the hook's start: a Stop pressed as
    // the final text arrives can finish before the stream-end work reaches the hooks, and must
    // still end the turn rather than let a nudge start a turn the user then sees interrupted.
    const stopEpochAtTurn = provenance.admissionStopEpoch;
    const continuation = await this.readTurnStopContinuation(payload, options, provenance);
    if (continuation == null || options == null) {
      this.resetStopHookCounts();
      return;
    }
    // The hook ran (its notices are shown), but it cannot continue a turn whose end an outside
    // client already received (Codex PRRT_kwDOPxxmWM6rxPMC).
    if (provenance.externallyOwnedTurn) {
      log.info("Prompt hooks: an ACP or xum run turn cannot be continued by turn.stop", {
        workspaceId: this.workspaceId,
      });
      this.resetStopHookCounts();
      return;
    }
    // A goal turn's continuation stays a goal turn: the goal counts its turns and cost against
    // its caps. Like a redispatched goal follow-up, it runs only while the goal still admits a
    // continuation (still active, same goal, no Pause or Stop since): a goal that just reached
    // its turn or cost limit, or a budget wrap-up, ends here.
    let goalAdmissionStale = () => false;
    if (provenance.goalKind != null && this.workspaceGoalService != null) {
      const admission = await this.readStopContinuationGoalAdmission(provenance.goalId);
      if (!admission.admissible) {
        log.info("Prompt hooks: the goal no longer admits a turn.stop continuation", {
          workspaceId: this.workspaceId,
          goalKind: provenance.goalKind,
        });
        this.resetStopHookCounts();
        return;
      }
      goalAdmissionStale = admission.admissionStale;
    }
    // Queued work (typed input, wakes) is the next turn instead; the user turn ends here. A user
    // send still in its preflight (this session's or WorkspaceService's) is not queued yet, but
    // it wins too: the continuation must not run another model turn ahead of newer input.
    if (this.hasDispatchableFollowUp()) {
      this.resetStopHookCounts();
      return;
    }
    // A Stop since the turn started ends it: no continuation runs after it.
    if (this.stoppedSince(stopEpochAtTurn)) {
      this.resetStopHookCounts();
      return;
    }
    if (this.stopHookContinuations >= MAX_PLUGIN_CONTINUATIONS_PER_USER_TURN) {
      log.warn("Prompt hooks: turn.stop continuation ceiling reached; ending the turn", {
        workspaceId: this.workspaceId,
      });
      this.resetStopHookCounts();
      return;
    }
    this.countAndAnnounceStopHookContinuation(continuation);
    this.queueMessage(continuation.prompt, this.stopContinuationOptions(options, provenance), {
      acceptanceOrigin: "automatic",
      synthetic: true,
      ...(provenance.agentInitiated === true ? { agentInitiated: true } : {}),
      ...(provenance.goalKind != null
        ? { goalKind: GOAL_CONTINUATION_KIND, goalId: provenance.goalId }
        : {}),
      // A Stop after dequeue, where queue clearing no longer sees the entry, still refuses the
      // continuation at admission, rolling back its row instead of leaving it without a reply.
      admissionStale: () => this.stoppedSince(stopEpochAtTurn) || goalAdmissionStale(),
      dedupeKey: STOP_HOOK_CONTINUATION_DEDUPE_KEY,
      // Codex runs no UserPromptSubmit hook for a Stop continuation (see skipPromptHooks).
      skipPromptHooks: true,
    });
  }

  /** A user Stop (a hard interrupt) ends the turn.stop hooks: their processes must not outlive it. */
  private abortTurnStopHooksOnHardStop(options: { soft?: boolean } | undefined): void {
    if (options?.soft === true) return;
    this.turnStopHooksAbort?.abort();
  }

  // dry-duplicate-ok: field resets of unrelated state (stream, file tracking) only share a shape
  private resetStopHookCounts(): void {
    this.stopHookContinuations = 0;
    this.stopHookCountsByKey.clear();
  }

  private countAndAnnounceStopHookContinuation(continuation: TurnStopContinuation): void {
    this.stopHookContinuations++;
    for (const key of continuation.hookKeys) {
      this.stopHookCountsByKey.set(key, (this.stopHookCountsByKey.get(key) ?? 0) + 1);
    }
    // A continuation of Xum's nudges alone names no plugin, so it shows no notice.
    if (continuation.pluginNames.length === 0) return;
    eventSpine.emit("plugin.hook.notice", {
      workspaceId: this.workspaceId,
      pluginName: continuation.pluginNames.join(", "),
      message: `plugin continued turn ${this.stopHookContinuations} of ${MAX_PLUGIN_CONTINUATIONS_PER_USER_TURN}`,
      severity: "info",
    });
  }

  /** Whether a hard Stop is in progress or ran since `stopEpoch` was read. */
  private stoppedSince(stopEpoch: number): boolean {
    return this.isStopInProgress() || this.getStopEpoch() !== stopEpoch;
  }

  /**
   * The turn.stop continuation: the plugin hooks' reasons plus Xum's nudges, or null when nothing
   * continues. Each nudge fires at most once per user turn: only before any continuation (so
   * never after a nudge itself), never against a plugin's halt, and never in Plan mode (where the
   * todo list is the plan). The TODO nudge also fires only for a turn that a message the user sent
   * started, never a machine wake. The nudged turn keeps the turn's tools, so it can also finish
   * open items.
   */
  private async readTurnStopContinuation(
    payload: StreamEndEvent,
    options: SendMessageOptions | undefined,
    provenance: StopContinuationProvenance
  ): Promise<TurnStopContinuation | null> {
    const hooksAbort = new AbortController();
    this.turnStopHooksAbort = hooksAbort;
    // A Stop that landed after the stream ended and before this point had nothing to abort. No
    // await sits between storing the controller and this check, so no Stop falls between them.
    if (this.stoppedSince(provenance.admissionStopEpoch)) hooksAbort.abort();
    // A shutdown or dispose ends the hooks too: their processes must not delay teardown.
    const abortSignal = AbortSignal.any([hooksAbort.signal, this.closingSignal]);
    let hookOutcome: TurnStopHookOutcome;
    let nudges: string[];
    try {
      hookOutcome = (await this.aiService.runTurnStopHooks?.(this.workspaceId, {
        messageId: payload.messageId,
        lastAssistantMessage: lastAssistantText(payload.parts),
        model: stopHookModel(payload, provenance),
        turnContinuations: this.stopHookContinuations,
        hookContinuations: this.stopHookCountsByKey,
        abortSignal,
      })) ?? { kind: "none" };
      // Still under the Stop abort: the layout audit of the nudges runs a browser for seconds.
      nudges = await this.readTurnEndNudges(hookOutcome, options, payload, provenance, abortSignal);
    } finally {
      if (this.turnStopHooksAbort === hooksAbort) this.turnStopHooksAbort = undefined;
    }
    return mergeTurnStopContinuation({
      hookReasons: hookOutcome.kind === "continue" ? hookOutcome.reasons : [],
      nudges,
    });
  }

  /** A bash-only turn's todo_write calls are in the side log, as its bash calls' bridged calls. */
  private async readTodoTurnEndNudge(
    payload: StreamEndEvent,
    bridgedCalls: TurnBridgedCalls | undefined
  ): Promise<string | null> {
    const needed = await needsTodoTurnEndNudge({
      sessionDir: path.join(this.config.sessionsDir, this.workspaceId),
      messageId: payload.messageId,
      parts: payload.parts,
      files: this.historyService.files,
      readBridgedCalls: bridgedCalls?.read,
    });
    if (!needed) return null;
    return bridgedCalls == null ? TODO_TURN_END_NUDGE : BASH_ONLY_TODO_TURN_END_NUDGE;
  }

  /**
   * A bash-only turn's `xum tool` calls, which only the side log holds: read at most once per
   * turn end, and only by a check that needs them. Undefined for any other turn.
   */
  private turnBridgedCalls(payload: StreamEndEvent): TurnBridgedCalls | undefined {
    if (payload.metadata.toolMode !== "bashOnly") return undefined;
    let read: Promise<BridgedCallsByBashCall> | undefined;
    return {
      messageId: payload.messageId,
      read: () => (read ??= this.historyService.readBridgedCalls(this.workspaceId)),
    };
  }

  /**
   * Xum's turn-end nudges for the continuation: TODO, then the status page, then layout (see
   * readTurnStopContinuation). `abortSignal` is the turn.stop hooks' (a user Stop or a shutdown).
   */
  private async readTurnEndNudges(
    hookOutcome: TurnStopHookOutcome,
    options: SendMessageOptions | undefined,
    payload: StreamEndEvent,
    provenance: StopContinuationProvenance,
    abortSignal: AbortSignal
  ): Promise<string[]> {
    if (
      hookOutcome.kind === "halted" ||
      this.stopHookContinuations > 0 ||
      options == null ||
      options.agentId === "plan"
    ) {
      return [];
    }
    const nudges: string[] = [];
    // A bash-only turn calls Xum's tools as `xum tool` commands: the nudges name those.
    const bashOnly = payload.metadata.toolMode === "bashOnly";
    const bridgedCalls = this.turnBridgedCalls(payload);
    const todoNudge = provenance.startedByUserMessage
      ? await this.readTodoTurnEndNudge(payload, bridgedCalls)
      : null;
    if (todoNudge != null) nudges.push(todoNudge);
    const statusPageNudge = await this.aiService.statusPageTurnEndNudge?.(this.workspaceId, {
      messageId: payload.messageId,
      parts: payload.parts,
      bashOnly,
      bridgedCalls,
    });
    if (statusPageNudge != null) nudges.push(statusPageNudge);
    const layoutNudge = await this.readLayoutNudge(provenance, payload.messageId, {
      abortSignal,
      bashOnly,
    });
    if (layoutNudge != null) nudges.push(layoutNudge);
    return nudges;
  }

  /**
   * The layout nudge (see AgentSessionAIService.layoutTurnEndNudge). A machine turn can change a
   * page as well as a user turn, so it is not limited to user-started turns. The audit runs a
   * browser for seconds, so it is skipped when the turn's continuation would be dropped anyway
   * (runTurnStopHooks).
   */
  private async readLayoutNudge(
    provenance: StopContinuationProvenance,
    messageId: string,
    turn: { abortSignal: AbortSignal; bashOnly: boolean }
  ): Promise<string | null> {
    if (provenance.externallyOwnedTurn) return null;
    const nudge = await this.aiService.layoutTurnEndNudge?.(this.workspaceId, {
      messageId,
      ...turn,
    });
    return nudge ?? null;
  }

  /** Records whether the sent message whose stream starts now began a user turn. */
  private noteStreamStartOrigin(internal: SendMessageInternalOptions | undefined): void {
    this.turnStartedByUserMessage = streamStartedByUserMessage({
      automatic: (internal?.acceptanceOrigin ?? "manual") === "automatic",
      synthetic: internal?.synthetic === true,
    });
  }

  /** Records whether the resumed stream that starts now continues a user turn. */
  private noteResumeOrigin(
    internal: { acceptanceOrigin?: TurnAcceptanceOrigin; retrySignal?: AbortSignal } | undefined
  ): void {
    this.turnStartedByUserMessage = resumedStreamStartedByUserMessage({
      previous: this.turnStartedByUserMessage,
      automatic: internal?.acceptanceOrigin === "automatic",
      retry: internal?.retrySignal != null,
    });
  }

  /** The ending stream's provenance for a turn.stop continuation (read before its reset). */
  private readStopContinuationProvenance(payload: StreamEndEvent): StopContinuationProvenance {
    const context: Partial<NonNullable<AgentSession["activeStreamContext"]>> =
      this.activeStreamContext ?? {};
    return {
      goalKind: context.goalKind,
      goalId: context.goalId,
      agentInitiated: context.agentInitiated,
      // The model and routing the stream ran with: request preparation can fall back from a
      // tier model it cannot build, after `options.model` was chosen (PRRT_kwDOPxxmWM6r2jHK).
      streamModel: context.modelString,
      autoModelRouting: context.autoModelRouting,
      delegatedWorkspaceTurn: context.workspaceTurnMetadata != null,
      turnOrigin: context.turnOrigin,
      externallyOwnedTurn: this.isExternallyOwnedTurn(payload, context.options),
      admissionStopEpoch: context.admissionStopEpoch ?? this.getStopEpoch(),
      startedByUserMessage: this.turnStartedByUserMessage,
    };
  }

  /** See StopContinuationProvenance.externallyOwnedTurn. */
  private isExternallyOwnedTurn(
    payload: StreamEndEvent,
    options: SendMessageOptions | undefined
  ): boolean {
    return (
      this.callerOwnsTurnEnd ||
      payload.acpPromptId != null ||
      (normalizeAcpPromptId(options?.acpPromptId) ?? extractAcpPromptId(options?.muxMetadata)) !=
        null
    );
  }

  /**
   * The send options of a turn.stop continuation: the turn's configuration, never its payload.
   * It streams with the model and routing the turn ran with: request preparation can fall back
   * from a tier model it cannot build after `options.model` was chosen (Codex
   * PRRT_kwDOPxxmWM6r2jHK). The live Chat Instructions snapshot is turn configuration too, as for
   * enqueueContextContinuation (Codex PRRT_kwDOPxxmWM6rQfGi).
   */
  private stopContinuationOptions(
    options: SendMessageOptions,
    provenance: StopContinuationProvenance
  ): SendMessageOptions & { autoModelRoutingRecord?: AutoModelRoutingRecord } {
    // A delegated workspace turn queues no continuation (runTurnStopHooks), so only the turn
    // origin can apply here.
    const muxMetadata = streamContinuationMuxMetadata({ turnOrigin: provenance.turnOrigin });
    return {
      ...pickStartupRetrySendOptions(options),
      ...(muxMetadata != null ? { muxMetadata } : {}),
      ...(options.additionalSystemContext !== undefined
        ? { additionalSystemContext: options.additionalSystemContext }
        : {}),
      ...(provenance.autoModelRouting != null
        ? { autoModelRoutingRecord: provenance.autoModelRouting }
        : {}),
      model: provenance.streamModel ?? options.model,
    };
  }

  /**
   * Whether queued work will dispatch, or a user send is still in its preflight. A withdrawn queue
   * entry drains as a no-op, so it does not count (Codex PRRT_kwDOPxxmWM6rxPMK).
   */
  private hasDispatchableFollowUp(): boolean {
    return (
      this.messageQueue.hasDispatchableEntries() ||
      this.coordinator.manualFollowUpPending ||
      this.hasManualSendInPreflight()
    );
  }

  /**
   * The goal's admission for a Stop continuation. A failed read declines the continuation: the
   * error must not skip the queue flush after the hooks (Codex PRRT_kwDOPxxmWM6r2jHN).
   */
  private async readStopContinuationGoalAdmission(
    goalId: string | undefined
  ): Promise<{ admissible: false } | { admissible: true; admissionStale: () => boolean }> {
    if (goalId == null || this.workspaceGoalService == null) return { admissible: false };
    try {
      return await this.workspaceGoalService.buildGoalRedispatchAdmission(
        this.workspaceId,
        goalId,
        GOAL_CONTINUATION_KIND
      );
    } catch (error) {
      log.warn("Prompt hooks: the goal admission for a turn.stop continuation failed", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
      return { admissible: false };
    }
  }

  private attachAiListeners(): void {
    const forward = (
      event: string,
      handler: (payload: WorkspaceChatMessage) => Promise<void> | void
    ) => {
      const wrapped = (...args: unknown[]) => {
        const [payload] = args;
        if (
          typeof payload === "object" &&
          payload !== null &&
          "workspaceId" in payload &&
          (payload as { workspaceId: unknown }).workspaceId !== this.workspaceId
        ) {
          return;
        }
        void handler(payload as WorkspaceChatMessage);
      };
      this.aiListeners.push({ event, handler: wrapped });
      this.aiService.on(event, wrapped);
    };

    forward("stream-start", (payload) => {
      if (payload.type === "stream-start" && payload.replay === true) {
        // Reconnect needs the stream envelope even when its live start was already
        // admitted. Replay must not rerun start policy or revive a retired attempt.
        if (
          this.streamManager.getStreamInfo(this.workspaceId)?.messageId === payload.messageId &&
          this.coordinator.observeStreamReplay(payload.messageId)
        )
          this.emitChatEvent(payload);
        return;
      }
      if (payload.type === "stream-start" && this.coordinator.streamStarted(payload)) {
        this.autoRetryAbandonedStatus = null;
        this.adoptPreparedRouting(payload);
        this.emitChatEvent(payload);
      }
    });
    forward("stream-delta", (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);
    });
    forward("stream-rewind", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("tool-call-start", (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);
      if (payload.type === "tool-call-start" && payload.replay !== true) {
        this.activeToolCallIds.add(payload.toolCallId);
      }
    });
    forward("tool-call-execution-start", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("bash-output", (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);
    });
    forward("bash-sandbox-approval", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("task-created", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("parallel-slot-wait", (payload) => {
      this.keepParallelSlotWait(payload as ParallelSlotWaitEvent);
      this.emitChatEvent(payload);
    });
    forward("workflow-run-attached", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("bridge-call", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("session-usage-delta", (payload) => {
      this.emitChatEvent(payload);
    });
    forward("tool-call-delta", (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);
    });
    forward("tool-call-end", async (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);

      // Post-compaction context state depends on plan writes + tracked file diffs.
      // Trigger a metadata refresh so the right sidebar updates immediately.
      if (
        payload.type === "tool-call-end" &&
        (payload.toolName === "propose_plan" || payload.toolName.startsWith("file_edit_"))
      ) {
        this.onPostCompactionStateChange?.();
      }

      if (payload.type === "tool-call-end" && payload.replay !== true) {
        // Memory writes leave the cached memory context alone: it is frozen per
        // context window (see memoryContextByModelString).
        this.activeToolCallIds.delete(payload.toolCallId);
        if (payload.providerExecuted === true && this.activeToolCallIds.size === 0) {
          await this.requestQueuedProviderToolEndDispatch();
        }
        // Native plan review: every successful proposal gets a snapshot row keyed by its tool
        // call, so review anchors stay bound to the text as proposed even after the (mutable)
        // plan file changes. Runs after the dispatch bookkeeping above and never throws, so it
        // cannot stall tool-end handling or affect the tool result. The forward wrapper does
        // not await this handler, so the capture is registered for the completion policy.
        if (payload.toolName === "propose_plan" && isSuccessfulToolResult(payload.result)) {
          const controller = new AbortController();
          const capture = {
            controller,
            promise: this.snapshotProposedPlan(payload.toolCallId, controller.signal),
          };
          this.pendingPlanSnapshots.add(capture);
          try {
            await capture.promise;
          } finally {
            // No-op when completion policy already abandoned (detached) this capture.
            this.pendingPlanSnapshots.delete(capture);
          }
        }
      }
    });
    forward("reasoning-delta", (payload) => {
      this.markActiveStreamHadAnyOutput();
      this.emitChatEvent(payload);
    });
    forward("reasoning-end", (payload) => this.emitChatEvent(payload));
    forward("prefix-swap-invalidated", async (payload) => {
      if (payload.type === "prefix-swap-invalidated")
        await this.contextController.onPrefixSwapInvalidated(payload.messageId);
    });

    forward("usage-delta", async (payload) => {
      this.emitChatEvent(payload);

      if (payload.type !== "usage-delta") {
        return;
      }

      const modelForUsage = this.activeStreamContext?.modelString;
      if (!modelForUsage) {
        return;
      }

      this.updateUsageStateFromModelUsage({
        model: modelForUsage,
        usage: payload.usage,
        providerMetadata: payload.providerMetadata,
        live: true,
      });

      await this.previewGoalAccountingFromUsage({
        model: modelForUsage,
        usage: payload.cumulativeUsage ?? payload.usage,
        providerMetadata: payload.cumulativeProviderMetadata ?? payload.providerMetadata,
        metadataModel: resolveModelForMetadata(
          modelForUsage,
          this.activeStreamContext?.providersConfig ?? null
        ),
        isCompaction: this.activeCompactionRequest !== undefined,
        goalKind: this.activeStreamContext?.goalKind,
        agentInitiated: this.activeStreamContext?.agentInitiated,
      });

      await this.contextController.onUsage({
        modelForUsage,
        usage: payload.usage,
        stream: this.activeStreamContext,
        isCompactionRequest: this.activeCompactionRequest != null,
      });
    });
    forward("stream-abort", (payload) => {
      if (payload.type !== "stream-abort") return;
      if (this.forwardDisposalTerminal(payload)) return;
      if (this.finishObservedStream(payload.messageId, payload)) return;
      if (this.coordinator.observeStartupAbort(payload)) return this.handleStartupAbort(payload);
      this.coordinator.rawTerminal("aborted", payload.messageId);
    });
    forward("runtime-status", (payload) => {
      if (payload.type === "runtime-status") {
        this.updatePreparingRuntimeStatus(payload);
      }
      this.emitChatEvent(payload);
    });

    forward("stream-end", (payload) => {
      if (payload.type !== "stream-end") return;
      if (this.forwardDisposalTerminal(payload)) return;
      if (this.finishObservedStream(payload.messageId, payload)) return;
      // Opened in the event's own emit (TaskService's listener of the same event reads it only
      // after its awaits) and settled by the turn's completion policy on every exit.
      this.workspaceGoalService?.beginStreamAccountingReceipt(this.workspaceId, payload.messageId);
      this.coordinator.rawTerminal("completed", payload.messageId);
    });

    const errorHandler = (...args: unknown[]) => {
      const [raw] = args;
      if (
        typeof raw !== "object" ||
        raw === null ||
        !("workspaceId" in raw) ||
        (raw as { workspaceId: unknown }).workspaceId !== this.workspaceId
      ) {
        return;
      }
      const data = raw as StreamErrorPayload & { workspaceId: string };
      if (
        this.finishObservedStream(data.messageId, {
          ...data,
          type: "stream-error",
          errorType: data.errorType ?? "unknown",
        })
      )
        return;
      // Begin synchronously at event emission so completion waiters always find
      // this attempt's decision before they run.
      this.coordinator.beginErrorDecision(data.messageId);
    };

    this.aiListeners.push({ event: "error", handler: errorHandler });
    this.aiService.on("error", errorHandler);
  }

  private attachInitListeners(): void {
    const forward = (event: string, handler: (payload: WorkspaceChatMessage) => void) => {
      const wrapped = (...args: unknown[]) => {
        const [payload] = args;
        if (
          typeof payload === "object" &&
          payload !== null &&
          "workspaceId" in payload &&
          (payload as { workspaceId: unknown }).workspaceId !== this.workspaceId
        ) {
          return;
        }
        // Strip workspaceId from payload before forwarding (WorkspaceInitEvent doesn't include it)
        const { workspaceId: _, ...message } = payload as WorkspaceChatMessage & {
          workspaceId: string;
        };
        handler(message as WorkspaceChatMessage);
      };
      this.initListeners.push({ event, handler: wrapped });
      this.initStateManager.on(event, wrapped as never);
    };

    forward("init-start", (payload) => this.emitChatEvent(payload));
    forward("init-output", (payload) => this.emitChatEvent(payload));
    forward("init-progress", (payload) => this.emitChatEvent(payload));
    forward("init-end", (payload) => this.emitChatEvent(payload));
  }

  private forwardDisposalTerminal(payload: StreamAbortEvent | StreamEndEvent): boolean {
    if (!this.disposePromise) return false;
    if (payload.messageId && payload.messageId === this.disposalMessageId) {
      this.disposalMessageId = undefined;
      this.emitter.emit("chat-event", {
        workspaceId: this.workspaceId,
        message: payload,
      } satisfies AgentSessionChatEvent);
    }
    return true;
  }

  private finishObservedStream(messageId: string, payload: WorkspaceChatMessage): boolean {
    return this.coordinator.finishObservedStream(messageId, () => this.emitChatEvent(payload));
  }

  // Public method to emit chat events (used by init hooks and other workspace events)
  emitChatEvent(message: WorkspaceChatMessage): void {
    // Destructive disposal keeps raw terminal presentation separate from late policy work.
    if (this.coordinator.disposed) {
      return;
    }

    const event = { workspaceId: this.workspaceId, message } satisfies AgentSessionChatEvent;
    const replay = this.replayPublication.getStore();
    if (replay && "replay" in message && message.replay === true) {
      // Async-local routing isolates concurrent reconnects without redirecting live
      // provider events or resetting another subscriber's active-stream queue state.
      replay.emittedStreamEvents = true;
      replay.listener(event);
      return;
    }
    this.emitter.emit("chat-event", event);
  }

  private publishTurnPhase(next: TurnPhase, isCurrent: () => boolean): void {
    this.clearPreparingRuntimeStatus();
    if (next === "preparing") this.autoRetryAbandonedStatus = null;
    if (next !== "idle") {
      this.terminalStreamLifecycle = null;
      this.terminalStreamError = null;
    }
    this.emitStreamLifecycleIfChanged();
    // A lifecycle observer may already have admitted a replacement. Its queue attribution
    // belongs to that turn; the coordinator has separately detached the old resources/waiters.
    if (next === "idle" && isCurrent()) {
      this.dispatchingQueuedEntry = false;
      this.dispatchingQueuedEntryMuxMetadata = undefined;
      this.preparingWorkspaceTurnMetadata = undefined;
    }
  }

  isBusy(): boolean {
    // An edit reservation covers the edit flow's pre-PREPARING window (r32):
    // truncation + abandoned-branch summary can take seconds before the edit
    // turn reaches PREPARING, and a concurrent ordinary send observing an
    // idle session would interleave its rows with the edit's against moved
    // history.
    return this.coordinator.isBusy();
  }

  /**
   * r43: true while any turn is active OR mid-stream compaction is between
   * stopping the original stream and dispatching its compaction request.
   * During that window the session looks idle (turnPhase IDLE, no stream,
   * the original send's preflight already settled), but interruptForCompaction
   * will imminently call sendMessage directly — bypassing WorkspaceService
   * entry accounting — so context-discarding mutations must treat it as turn
   * work and refuse.
   */
  hasActiveOrPendingTurnWork(): boolean {
    return this.isBusy() || this.midStreamCompactionPending;
  }

  /**
   * Resolves once no mid-stream compaction request is pending. The window closes with no
   * chat event when the compaction request never becomes a turn, so idle waiters need this
   * signal rather than the stream lifecycle.
   */
  waitForMidStreamCompactionSettled(): Promise<void> {
    return this.coordinator.waitForMidStreamCompactionSettled();
  }

  /**
   * Number of queued message entries (including synthetic/internal ones). The
   * interrupt_active archive path compares this against the delegated queued turns it is
   * about to interrupt: any entry beyond those is user work that the sink would refuse on
   * only after the turns were already destroyed.
   */
  queuedMessageEntryCount(): number {
    return this.messageQueue.entryCount();
  }

  /**
   * r41: discard pending auto-retry state and the persisted partial as part
   * of a context-discarding history mutation. A retry scheduled before the
   * mutation (session idle during backoff) would otherwise fire after the
   * admission guard releases, commit the pre-mutation partial, and stream a
   * request derived from the discarded context. Clearing the resume request
   * makes any straggler reschedule self-abandon (missing_retry_options), and
   * deleting the partial removes the discarded transcript's tail durably.
   */
  async discardAutoRetryForContextMutation(): Promise<Result<void>> {
    this.contextController.reset("context-mutation");
    // Abandon (not a silent cancel): a partial truncation keeps the interrupted tail, and the
    // renderer would otherwise keep that tail's countdown on "Retrying… (attempt N)".
    this.retryManager.abandon("context_changed");
    // A cancelled retry was a blocker of the pending goal advancement.
    this.reevaluateGoalAdvancement();
    this.setAutoRetryResumeState(undefined);
    const deleteResult = await this.historyService.deletePartial(this.workspaceId);
    if (!deleteResult.success) {
      return Err(deleteResult.error);
    }
    return Ok(undefined);
  }

  /**
   * Block new turn admission while a context-discarding history mutation
   * (reset, full clear, destructive replace) runs (r40). Unlike
   * edit reservations this does NOT claim busy-ness — the holder requires an
   * idle session — it refuses turn starts during the mutation's awaits (up
   * to seconds) that would otherwise
   * snapshot the about-to-be-discarded transcript and stream across the
   * mutation, repopulating the cleared context with derived output.
   *
   * Every idle→PREPARING entry point checks the counter in the same
   * synchronous block that sets PREPARING (or arms busy-ness); the mutation
   * arms this block and only then (re)checks busy-ness. On a single thread
   * one side always observes the other: a turn admitted first fails the
   * mutation's busy check, a mutation armed first fails the turn's admission
   * check.
   */
  holdTurnAdmission(): Disposable {
    this.contextController.reset("context-refresh");
    return this.coordinator.reserve("admission");
  }

  /**
   * Mid-turn thinking change: request that the active turn's next model step
   * uses `level`. Returns accepted:false when no turn is active — the caller
   * already persisted the setting, which covers the next turn. Last write wins
   * across consecutive calls; the pending value expires silently if the turn
   * ends before another model step occurs.
   */
  setActiveTurnThinkingLevel(level: ThinkingLevel): { accepted: boolean } {
    this.assertNotDisposed("setActiveTurnThinkingLevel");
    const holder = this.coordinator.thinkingOverride;
    if (!holder) {
      return { accepted: false };
    }
    holder.pending = level;
    holder.manual = true;
    // A Continue built from the captured options must run at the picked level, as for a speed
    // pick below, even when the turn stops before its next model step (#7237).
    const context = this.activeStreamContext;
    if (context?.options) {
      context.options = { ...context.options, thinkingLevel: level };
    }
    return { accepted: true };
  }

  /** Speed changes belong to this chat and apply only to its next provider call. */
  setActiveTurnServiceTier(serviceTier: ServiceTier): { accepted: boolean } {
    this.assertNotDisposed("setActiveTurnServiceTier");
    const holder = this.coordinator.thinkingOverride;
    if (!holder) return { accepted: false };
    holder.serviceTier = serviceTier;
    const retryRequest = this.lastAutoRetryResumeRequest;
    if (retryRequest) {
      retryRequest.options = { ...retryRequest.options, serviceTier };
    }
    // Recovery/compaction may start a fresh request after this holder is retired.
    const context = this.activeStreamContext;
    if (context?.options) {
      context.options = { ...context.options, serviceTier };
    }
    return { accepted: true };
  }

  // A receipt publishes the answer before terminal policy releases the turn. A remove
  // immediately after a wait can join that cleanup, but must never wait out a running model.
  async waitForTerminalCleanup(signal: AbortSignal): Promise<void> {
    if (this.coordinator.phase === "completing") await this.waitForIdle(signal);
  }

  isPreparingTurn(): boolean {
    return this.coordinator.phase === "preparing";
  }

  // Back-compat alias; prefer isPreparingTurn() + isBusy().
  isStreamStarting(): boolean {
    return this.isPreparingTurn();
  }

  async waitForIdle(signal?: AbortSignal): Promise<void> {
    await this.coordinator.waitForIdle(signal);
  }

  /**
   * Slash workflow commands are user follow-ups even though they do not live in MessageQueue.
   * Reserve a manual slot while they wait so goal continuations do not outrun them at stream end.
   */
  registerExternalManualFollowUp(signal?: AbortSignal): () => void {
    return this.coordinator.registerManualFollowUp(signal);
  }

  queueMessage(
    message: string,
    options?: SendMessageOptions & { fileParts?: FilePart[] },
    internal?: {
      cliReceipt?: CliSendReceipt;
      /** The send ids the queued entry keeps; see MessageQueue sendIdentities. */
      sendIdentities?: SendIdentity[];
      /** Never batch this send with other queued input (a held Retry: its ids stay together). */
      sealed?: boolean;
      acceptanceOrigin?: TurnAcceptanceOrigin;
      synthetic?: boolean;
      agentInitiated?: boolean;
      /** Request-entry authoring time captured before send preflight awaits (see MessageQueue). */
      authoredAtMs?: number;
      /** True only for a report that continues an existing workspace turn. */
      workspaceTurnContinuation?: boolean;
      /** Automatic sub-agent turn provenance carried to the dispatched send. */
      taskTurnKind?: TaskTurnKind;
      /** The send launches its turn (SendMessageInternalOptions.launchesTurn). */
      launchesTurn?: boolean;
      /** Goal-loop provenance carried to the dispatched send (seals the entry). */
      goalKind?: GoalSyntheticMessageKind;
      goalId?: string;
      /**
       * Coalescing: drop the message when an entry with the same key is already queued. A keyed
       * message owns its queue entry, so it can be selectively superseded later.
       */
      dedupeKey?: string;
      /** Queue ahead of hidden turn-end predecessors (see MessageQueue). */
      promoteAheadOfHiddenTurnEnd?: boolean;
      onAccepted?: () => Promise<void> | void;
      onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
      onCanceled?: (reason: string) => Promise<void> | void;
      cancelState?: { canceledBeforeAcceptance: boolean };
      cancelSignal?: AbortSignal;
      /** Synthetic assistant rows persisted just before the dispatched turn's user row. */
      preTurnMessages?: MuxMessage[];
      /** Caller staleness probe re-checked at this entry's dispatch admission. */
      admissionStale?: () => boolean;
      /** See SendMessageInternalOptions.userRowCarriesProjectSkillContent. */
      userRowCarriesProjectSkillContent?: boolean;
      /** See SendMessageInternalOptions.skipOnSendCompaction. */
      skipOnSendCompaction?: boolean;
      /** See SendMessageInternalOptions.skipPromptHooks. */
      skipPromptHooks?: boolean;
      /** Task-attempt obligation owned by the entry until its dispatch or removal. */
      turnAdmission?: TurnAdmissionToken;
      compactionAdmissionStale?: () => boolean;
      readCompactionAdmission?: () => Promise<Result<CompactionReplacementCapture>>;
      /** Refresh only this entry's Stop capture for an explicit manual Send now. */
      refreshCompactionAdmission?: (
        isStale: () => boolean,
        capture?: CompactionReplacementCapture
      ) => void;
    }
  ): "tool-end" | "turn-end" | null {
    this.assertNotDisposed("queueMessage");
    if (internal?.dedupeKey != null && this.messageQueue.hasDedupeKey(internal.dedupeKey))
      return null;
    if (!internal?.readCompactionAdmission) {
      const admission = (async () => {
        // Direct queue callers own disk acquisition even if the entry is cleared before
        // dispatch. Disposal must join its repair/write before releasing the session.
        using _capture = this.coordinator.enterExecution();
        return await this.historyService.captureCompactionReplacement(this.workspaceId, {
          onRepaired: () => this.clearUsageState(),
          replaceUnreadable: (internal?.acceptanceOrigin ?? "manual") === "manual",
        });
      })().catch((error: unknown) => Err(getErrorMessage(error)));
      internal = { ...internal, readCompactionAdmission: () => admission };
    }
    const didEnqueue =
      internal?.dedupeKey != null
        ? this.messageQueue.addOnce(message, options, internal.dedupeKey, internal)
        : this.messageQueue.add(message, options, internal);
    if (!didEnqueue) {
      return null;
    }
    // A newly authored manual turn replaces a resume still waiting on preflight I/O.
    if ((internal?.acceptanceOrigin ?? "manual") === "manual") this.pendingResumeIntent?.abort();
    this.emitQueuedMessageChanged();
    // Foreground task waits follow the entry that can actually run, not a withdrawn head.
    const nextDispatchableMode = this.messageQueue.getNextDispatchableMode();
    // Undefined only if the entry just added is itself withdrawn; WorkspaceService.sendMessage
    // refuses those before enqueue, so null keeps its "nothing pending was queued" meaning.
    return nextDispatchableMode ?? null;
  }

  clearQueue(cancelReason = "Queued message cleared before dispatch.", composerOnly = false): void {
    this.assertNotDisposed("clearQueue");
    using _execution = this.coordinator.enterExecution();
    const callbackSets = composerOnly
      ? this.messageQueue.clearComposer()
      : this.messageQueue.getClearCallbacks();
    if (!composerOnly) this.messageQueue.clear();
    this.emitQueuedMessageChanged();
    for (const callbacks of callbackSets) {
      this.notifyQueuedMessageCleared(callbacks, cancelReason);
    }
  }

  setQueuedMessageDispatchMode(mode: "tool-end" | "turn-end"): boolean {
    this.assertNotDisposed("setQueuedMessageDispatchMode");
    const didUpdate = this.messageQueue.setVisibleQueueDispatchMode(mode);
    if (!didUpdate) {
      return false;
    }

    this.emitQueuedMessageChanged();
    return true;
  }

  private notifyQueuedMessageCleared(
    callbacks: {
      onCanceled?: (reason: string) => Promise<void> | void;
      onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
    },
    cancelReason: string
  ): void {
    const notify = async () => {
      using _execution = this.coordinator.enterExecution();
      if (callbacks.onCanceled != null) {
        await callbacks.onCanceled(cancelReason);
        return;
      }
      await callbacks.onAcceptedPreStreamFailure?.(createUnknownSendMessageError(cancelReason));
    };
    notify().catch((error: unknown) => {
      log.error("Queued message clear callback failed", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    });
  }

  removeQueuedMessagesByDedupeKeyPrefix(
    prefix: string,
    cancelReason: string,
    options?: { skipCancelCallbacks?: boolean }
  ): number {
    this.assertNotDisposed("removeQueuedMessagesByDedupeKeyPrefix");
    using _execution = this.coordinator.enterExecution();
    assert(prefix.length > 0, "removeQueuedMessagesByDedupeKeyPrefix requires prefix");
    const removal = this.messageQueue.removeByDedupeKeyPrefix(prefix);
    if (removal.removedCount === 0) {
      return 0;
    }
    this.emitQueuedMessageChanged();
    // Supersession is not withdrawal: a sub-agent progress report dropped because its child's
    // terminal outcome arrived carries workspace-turn continuation callbacks that would settle
    // this session's still-active delegated turn as interrupted (see
    // TaskService.wakeParentWorkspaceWithSyntheticMessage). The terminal delivery is that
    // turn's next wake, so the caller opts out of the failure notification.
    if (options?.skipCancelCallbacks !== true) {
      for (const callbacks of removal.callbacks) {
        this.notifyQueuedMessageCleared(callbacks, cancelReason);
      }
    }
    return removal.removedCount;
  }

  hasQueuedWorkspaceTurn(handleId: string): boolean {
    assert(handleId.length > 0, "hasQueuedWorkspaceTurn requires handleId");
    return this.messageQueue.hasWorkspaceTurn(handleId);
  }

  /**
   * Remove only the queued workspace-turn entry for this handle, keeping any
   * unrelated queued messages (interrupting a queued turn must not drop user
   * input queued before/behind it). Returns true when an entry was removed.
   */
  removeQueuedWorkspaceTurn(handleId: string, cancelReason: string): boolean {
    this.assertNotDisposed("removeQueuedWorkspaceTurn");
    using _execution = this.coordinator.enterExecution();
    assert(handleId.length > 0, "removeQueuedWorkspaceTurn requires handleId");
    const callbacks = this.messageQueue.removeWorkspaceTurn(handleId);
    if (callbacks == null) {
      return false;
    }
    this.emitQueuedMessageChanged();
    this.notifyQueuedMessageCleared(callbacks, cancelReason);
    return true;
  }

  /**
   * A settled step of the streaming turn, before the queued-input stop check: input that waits
   * for the step boundary may queue now as this turn's successor. Only into a queue with nothing
   * to dispatch, so it neither waits behind other input nor holds input behind it. Never rejects:
   * input that did not queue waits for idle.
   */
  private async queueSettledStepInput(): Promise<void> {
    if (
      this.onSettledStep == null ||
      this.coordinator.phase !== "streaming" ||
      this.queueDispatchBlocked() ||
      this.hasQueuedMessages()
    ) {
      return;
    }
    try {
      await this.onSettledStep();
    } catch (error: unknown) {
      log.debug("Settled-step input failed to queue", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  getQueuedInputStopCause(): QueuedInputStopCause | undefined {
    const candidate = this.messageQueue.getNextQueueCutCandidate();
    if (candidate?.dispatchMode !== "tool-end") return undefined;
    this.registerQueueCutReceipt(candidate.entryId);
    return {
      kind: "queued-input",
      entryId: candidate.entryId,
      // Monitor wakes acquire this execution correlation when they dispatch.
      muxMetadata: structuredClone(
        this.messageQueue.isNextEntryBashMonitorWake()
          ? (this.activeStreamContext?.workspaceTurnMetadata ?? candidate.muxMetadata)
          : candidate.muxMetadata
      ),
    };
  }

  getQueueCutReceipt(entryId: string): QueueCutReceipt | undefined {
    return this.queueCutReceipts.get(entryId);
  }

  /** The coordinator turn (TurnId) currently owning this session; receipts key successors by it. */
  getTurnGeneration(): symbol {
    return this.coordinator.turnId;
  }

  /** The admitted generation while a turn is preparing/streaming/completing; undefined when idle. */
  getActiveTurnGeneration(): symbol | undefined {
    return this.coordinator.phase === "idle" ? undefined : this.coordinator.turnId;
  }

  /** Termination releases every receipt regardless of its release rule. */
  clearQueueCutReceipts(): void {
    this.queueCutReceipts.clear();
  }

  markQueueCutSourceHandled(entryId: string): void {
    const receipt = this.queueCutReceipts.get(entryId);
    if (receipt == null) return;
    receipt.sourceHandled = true;
    this.releaseQueueCutReceiptIfSettled(entryId);
  }

  /** Consume-once: true only for the caller that flipped `disposed` (see QueueCutReceipt). */
  disposeQueueCut(entryId: string): boolean {
    const receipt = this.queueCutReceipts.get(entryId);
    if (receipt == null || receipt.disposed) return false;
    receipt.disposed = true;
    this.releaseQueueCutReceiptIfSettled(entryId);
    return true;
  }

  /** Idempotent for the same entry: a repeated selection keeps the original source turn. */
  private registerQueueCutReceipt(entryId: string | undefined): void {
    if (entryId == null || this.queueCutReceipts.has(entryId)) return;
    this.queueCutReceipts.set(entryId, {
      sourceTurnGeneration: this.coordinator.turnId,
      successor: "pending",
      sourceHandled: false,
      disposed: false,
    });
  }

  /**
   * Deleting on `disposed` alone would let a source handler arriving after the failure
   * notification miss the consumed marker and recover a second time; deleting on `streaming`
   * alone would hide the transfer from a late source handler the same way.
   */
  private releaseQueueCutReceiptIfSettled(entryId: string): void {
    const receipt = this.queueCutReceipts.get(entryId);
    if (receipt?.sourceHandled && (receipt.disposed || receipt.successor === "streaming")) {
      this.queueCutReceipts.delete(entryId);
    }
  }

  /** Pending successors whose entry left the queue without being dispatched were withdrawn. */
  private settleWithdrawnQueueCutReceipts(): boolean {
    let changed = false;
    for (const [entryId, receipt] of this.queueCutReceipts) {
      if (receipt.successor !== "pending" || this.messageQueue.hasEntry(entryId)) continue;
      receipt.successor = "canceled";
      changed = true;
    }
    return changed;
  }

  /** The attempt's dispatched cut entry was admitted but will never stream. */
  private recordQueueCutSuccessorPreStreamFailure(attempt: PreparationAttempt): void {
    const entryId = attempt.queueCutEntryId;
    if (entryId == null) return;
    const receipt = this.queueCutReceipts.get(entryId);
    if (typeof receipt?.successor !== "object") return;
    receipt.successor = "prestream-failed";
    this.releaseQueueCutReceiptIfSettled(entryId);
    this.emitQueuedMessageChanged();
  }

  /** Successors admitted under `turnGeneration` reach `streaming` or fail before it. */
  private settleAdmittedQueueCutReceipts(
    turnGeneration: TurnId,
    outcome: "streaming" | "prestream-failed"
  ): void {
    let changed = false;
    for (const [entryId, receipt] of this.queueCutReceipts) {
      if (
        typeof receipt.successor !== "object" ||
        receipt.successor.turnGeneration !== turnGeneration
      )
        continue;
      receipt.successor = outcome;
      changed = true;
      this.releaseQueueCutReceiptIfSettled(entryId);
    }
    if (changed) this.emitQueuedMessageChanged();
  }

  /** Pending work only: withdrawn (aborted) entries still occupy the queue but never start a turn. */
  /** The user's manual input is queued or held here: disposing this session would lose it. */
  hasPendingUserInput(): boolean {
    return this.messageQueue.hasManualUserInput() || this.heldInputs.length > 0;
  }

  /** See MessageQueue.promotedToolEndWouldLead. */
  promotedToolEndWouldLeadQueue(): boolean {
    return this.messageQueue.promotedToolEndWouldLead();
  }

  hasQueuedMessages(dispatchMode?: "tool-end" | "turn-end"): boolean {
    // Input ownership survives admission refusal until the drain moves it to held input.
    if (dispatchMode == null) {
      return this.messageQueue.hasManualUserInput() || this.messageQueue.hasDispatchableEntries();
    }
    return (
      !this.queueDispatchBlocked() && this.messageQueue.getNextDispatchableMode() === dispatchMode
    );
  }

  /** Edit/compaction/Stop own the next dispatch; tools and queue drains share those barriers. */
  private queueDispatchBlocked(): boolean {
    return (
      this.coordinator.closing ||
      this.coordinator.editBlocked() ||
      this.midStreamCompactionPending ||
      this.isStopInProgress()
    );
  }

  /** Queued intra-tree agent peer messages awaiting dispatch (peer-message queue cap input). */
  countQueuedAgentPeerMessages(): number {
    return this.messageQueue.countAgentPeerMessageEntries();
  }

  /**
   * Whether an earlier queued, dequeued, or direct send supersedes a continuation.
   *
   * A predecessor with the same workspace-turn correlation remains part of the
   * continuation chain and does not supersede the proposed report. A send that will be
   * enqueued with promoteAheadOfHiddenTurnEnd (see MessageQueue) never dispatches behind
   * the trailing hidden turn-end entries, so those are not counted as predecessors.
   */
  hasQueuedOrDispatchingEntry(
    continuationMetadata?: WorkspaceTurnMuxMetadata,
    options?: { promoteAheadOfHiddenTurnEnd?: boolean }
  ): boolean {
    const hasDifferentPreparingSend =
      this.coordinator.phase === "preparing" &&
      !hasSameWorkspaceTurnCorrelation(this.preparingWorkspaceTurnMetadata, continuationMetadata);
    if (hasDifferentPreparingSend) {
      return true;
    }

    if (this.dispatchingQueuedEntry) {
      const dispatchingMetadata = getWorkspaceTurnMuxMetadata(
        this.dispatchingQueuedEntryMuxMetadata
      );
      if (!hasSameWorkspaceTurnCorrelation(dispatchingMetadata, continuationMetadata)) {
        return true;
      }
    }

    if (!this.messageQueue.isEmpty()) {
      if (continuationMetadata == null) {
        return true;
      }
      return !this.messageQueue.hasAllWorkspaceTurnContinuations(
        continuationMetadata.taskHandleId,
        continuationMetadata.ownerWorkspaceId,
        continuationMetadata.turnId,
        options
      );
    }

    return false;
  }

  /**
   * Whether a bash-monitor-wake continuation is pending dispatch: the next
   * queued entry is a wake, or a dequeued wake is mid-dispatch (dequeue →
   * stream start). Wake sends are the only input that inherits an open
   * delegated workspace turn's correlation, so TaskService uses this — not
   * generic queued/preparing state — to decide whether a correlated
   * "tool-calls" queue cut will be continued rather than superseded. Once the
   * wake's stream starts, TaskService matches the active stream's inherited
   * correlation instead (see hasSameTurnWakeContinuation).
   */
  hasPendingBashMonitorWakeContinuation(): boolean {
    if (this.messageQueue.isNextEntryBashMonitorWake()) {
      return true;
    }
    const dispatching = this.dispatchingQueuedEntryMuxMetadata as MuxMessageMetadata | undefined;
    return dispatching?.type === "bash-monitor-wake";
  }

  /**
   * Whether a queued or dispatching entry continues the exact workspace-turn correlation.
   */
  hasPendingWorkspaceTurnContinuation(
    metadata: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>
  ): boolean {
    if (hasSameWorkspaceTurnCorrelation(this.preparingWorkspaceTurnMetadata, metadata)) {
      return true;
    }

    if (
      this.messageQueue.hasNextWorkspaceTurnContinuation(
        metadata.taskHandleId,
        metadata.ownerWorkspaceId,
        metadata.turnId
      )
    ) {
      return true;
    }

    const dispatching = this.dispatchingQueuedEntryMuxMetadata as MuxMessageMetadata | undefined;
    return (
      dispatching?.type === "workspace-turn-task" &&
      dispatching.taskHandleId === metadata.taskHandleId &&
      dispatching.ownerWorkspaceId === metadata.ownerWorkspaceId &&
      dispatching.turnId === metadata.turnId
    );
  }

  /**
   * Input poised to take over this session at a queue cut. Engaged stages win
   * over the queue head; an engaged stage is reported even when its metadata is
   * undefined (manual message) so callers cannot misattribute the cut to an
   * entry queued behind it. Pure read.
   */
  getQueueCutCutter(): QueueCutCutter | undefined {
    // PREPARING covers both direct sends (preparingWorkspaceTurnMetadata set
    // alongside preparation publication) and dequeued entries (set at dequeue in
    // sendQueuedMessages). The metadata is already parsed workspace-turn
    // correlation or undefined for any other input.
    if (this.coordinator.phase === "preparing") {
      return { stage: "preparing", muxMetadata: this.preparingWorkspaceTurnMetadata };
    }
    // Dequeue-to-stream-start window after PREPARING released (e.g. a
    // background send resolved before stream-start): the dispatched entry is
    // still the engaged cutter.
    if (this.dispatchingQueuedEntry) {
      return { stage: "dispatching", muxMetadata: this.dispatchingQueuedEntryMuxMetadata };
    }
    const candidate = this.messageQueue.getNextQueueCutCandidate();
    return candidate != null ? { stage: "queued", ...candidate } : undefined;
  }

  /**
   * Correlation of the delegated workspace turn whose PREPARING send has already handed its
   * startup to the engine, the only PREPARING state stopStream() cancels: earlier PREPARING
   * work (history acceptance, request preparation) has no pending stream start, so a stop
   * there only notifies and the turn still streams. Undefined for user sends and every other
   * phase. The interrupt_active archive gates use this to tell an interruptible delegated
   * turn from user input that merely looks like a queued message.
   */
  getStoppablePreparingWorkspaceTurn(): WorkspaceTurnTaskCorrelation | undefined {
    const preparing = this.preparingWorkspaceTurnMetadata;
    if (
      preparing == null ||
      this.coordinator.phase !== "preparing" ||
      !this.coordinator.startupRegistered
    ) {
      return undefined;
    }
    return {
      taskHandleId: preparing.taskHandleId,
      ownerWorkspaceId: preparing.ownerWorkspaceId,
      turnId: preparing.turnId,
    };
  }

  /** Whether a message queued with this dedupe key is still pending (see MessageQueue.addOnce). */
  hasQueuedDedupeKey(dedupeKey: string): boolean {
    assert(dedupeKey.length > 0, "hasQueuedDedupeKey requires a dedupeKey");
    return this.messageQueue.hasDedupeKey(dedupeKey);
  }

  /**
   * Drop the queue when its only content is the entry queued under this dedupe key.
   * Returns true when a drop happened. Supersede semantics for scheduled maintenance
   * messages: new input must own its turn, not batch behind a pending heartbeat whose
   * muxMetadata would mislabel it.
   */
  dropQueuedMessageWithOnlyDedupeKey(
    dedupeKey: string,
    cancelReason = "Scheduled message superseded by new input."
  ): boolean {
    this.assertNotDisposed("dropQueuedMessageWithOnlyDedupeKey");
    assert(dedupeKey.length > 0, "dropQueuedMessageWithOnlyDedupeKey requires a dedupeKey");
    if (!this.messageQueue.holdsOnlyDedupeKey(dedupeKey)) {
      return false;
    }
    this.clearQueue(cancelReason);
    return true;
  }

  /**
   * Settle every in-flight propose_plan capture before completion policy runs. A completed turn
   * waits up to planSnapshotCaptureTimeoutMs for the row to become durable; on a stopped or
   * failed turn, or once the deadline passes, the captures are aborted instead so settlement is
   * never held hostage by a stalled plan read. Captures never reject.
   */
  private async settlePendingPlanSnapshots(waitForCompletion: boolean): Promise<void> {
    if (this.pendingPlanSnapshots.size === 0) return;
    // Abandoning aborts the capture AND detaches it from settlement tracking: a read that
    // ignores the abort (a hung remote command) can stay pending for minutes, and while it sat
    // in the set every later completed turn would wait through another full deadline. Its late
    // result is still refused by ensurePlanSnapshot's admission checks on the aborted signal.
    const abandonAll = () => {
      for (const capture of this.pendingPlanSnapshots) {
        capture.controller.abort();
        this.pendingPlanSnapshots.delete(capture);
      }
    };
    if (!waitForCompletion) {
      abandonAll();
      return;
    }
    const deadline = Promise.withResolvers<"deadline">();
    const cancelDeadline = this.hostClock.setTimer(
      () => deadline.resolve("deadline"),
      this.planSnapshotCaptureTimeoutMs
    );
    try {
      // Captures remove themselves from the set when they finish. The wait races the deadline
      // rather than relying on the capture to notice the abort: the stall can be inside the
      // plan read itself (a remote command can block for minutes), so the abandoned capture is
      // left running, detached from the set, and its late result is refused at
      // ensurePlanSnapshot's admission checks.
      while (this.pendingPlanSnapshots.size > 0) {
        const outcome = await Promise.race([
          Promise.all([...this.pendingPlanSnapshots].map((capture) => capture.promise)).then(
            () => "settled" as const
          ),
          deadline.promise,
        ]);
        if (outcome === "deadline") {
          log.warn("plan review: snapshot capture exceeded its deadline; abandoning it", {
            workspaceId: this.workspaceId,
            timeoutMs: this.planSnapshotCaptureTimeoutMs,
          });
          abandonAll();
          return;
        }
      }
    } finally {
      cancelDeadline();
    }
  }

  /**
   * Snapshot the plan file after a successful `propose_plan` (see the tool-call-end listener).
   * Fully non-throwing: a missing plan, an oversized plan, or a history failure only logs.
   * Dedup by content hash makes a replayed or repeated proposal a no-op. `signal` is the
   * completion policy's abandonment (deadline/Stop); session close aborts the capture as well.
   */
  private async snapshotProposedPlan(
    proposalToolCallId: string,
    signal: AbortSignal
  ): Promise<void> {
    const captureSignal = AbortSignal.any([signal, this.closingSignal]);
    // The capture belongs to this turn, so it is admitted under the turn's own frontier: a clear
    // committed since the turn was admitted (a sibling backend's too; its busy guards cannot see
    // this turn) refuses it, while the turn's own rollovers advance this live capture in place
    // (advanceOwnedCompactionAdmission) and compaction leaves it alone.
    const frontier = this.activeStreamContext?.admissionCapture;
    // The bytes propose_plan validated, not a re-read of the mutable plan file. Absent only when
    // the tool did not run here (e.g. a delegated result); then the file is read as before.
    const proposedContent = this.proposedPlanContents.get(proposalToolCallId);
    this.proposedPlanContents.delete(proposalToolCallId);
    try {
      const metadata = await this.aiService.getWorkspaceMetadata(this.workspaceId);
      if (captureSignal.aborted) {
        log.debug("plan review: snapshot capture abandoned before the plan read", {
          workspaceId: this.workspaceId,
          proposalToolCallId,
        });
        return;
      }
      if (!metadata.success) {
        log.warn("plan review: skipping snapshot, workspace metadata unavailable", {
          workspaceId: this.workspaceId,
          error: metadata.error,
        });
        return;
      }
      const result = await ensurePlanSnapshot(
        {
          historyService: this.historyService,
          emitChatEvent: (_workspaceId, message) =>
            this.emitChatEvent({ ...message, type: "message" }),
        },
        {
          workspaceId: this.workspaceId,
          metadata: metadata.data,
          runtimeFactory: this.aiService.runtimeFactory,
          planStorage: this.config,
          proposalToolCallId,
          signal: captureSignal,
          ...(frontier !== undefined ? { frontier } : {}),
          ...(proposedContent !== undefined ? { proposedContent } : {}),
        }
      );
      if (!result.success) {
        if (result.error.type === "capture_aborted") {
          log.debug("plan review: snapshot capture abandoned", {
            workspaceId: this.workspaceId,
            proposalToolCallId,
          });
          return;
        }
        log.warn("plan review: skipping snapshot after propose_plan", {
          workspaceId: this.workspaceId,
          proposalToolCallId,
          error: result.error,
        });
      }
    } catch (error) {
      log.warn("plan review: snapshot after propose_plan failed", {
        workspaceId: this.workspaceId,
        proposalToolCallId,
        error,
      });
    }
  }

  private async requestQueuedProviderToolEndDispatch(): Promise<void> {
    if (
      this.coordinator.phase !== "streaming" ||
      this.queuedProviderToolEndAbortInFlight ||
      this.activeToolCallIds.size > 0 ||
      !this.hasQueuedMessages("tool-end")
    ) {
      return;
    }

    this.queuedProviderToolEndAbortInFlight = true;
    const result = await this.streamManager.stopStream(this.workspaceId, {
      soft: true,
      abortReason: "system",
    });
    if (!result.success) {
      this.queuedProviderToolEndAbortInFlight = false;
      log.warn("Failed to stop stream after provider-executed tool result", {
        workspaceId: this.workspaceId,
        error: result.error,
      });
    }
  }

  private dispatchQueuedProviderToolEndMessageAfterAbort(
    abortReason: StreamAbortReason | undefined
  ): boolean {
    if (!this.queuedProviderToolEndAbortInFlight) {
      return false;
    }

    // Physical check: withdrawn entries must still drain so their onCanceled fires.
    const shouldDispatch =
      abortReason !== "user" && !this.coordinator.editBlocked() && !this.messageQueue.isEmpty();
    this.queuedProviderToolEndAbortInFlight = false;

    if (!shouldDispatch) {
      return false;
    }

    this.sendQueuedMessages("provider-tool");
    return true;
  }

  async waitForPendingCompactionCompletionDecision(messageId: string): Promise<boolean> {
    return this.coordinator.waitForCompactionDecision(
      messageId,
      this.activeCompactionRequest != null
    );
  }

  /** Late callers receive the retained decision for their attempt, never a sampled phase. */
  async waitForPendingStreamErrorRecoveryDecision(
    messageId: string
  ): Promise<StreamErrorRecoveryOutcome | undefined> {
    return this.coordinator.waitForErrorDecision(messageId);
  }

  hasPendingAutoRetry(): boolean {
    return this.retryManager.isRetryPending || this.coordinator.retryStarting;
  }

  hasExhaustedAutoRetryLimit(errorType: string): boolean {
    return this.retryManager.hasExhaustedRetryLimit(errorType);
  }

  hasPendingManualFollowUp(): boolean {
    return !this.messageQueue.isEmpty() || this.coordinator.manualFollowUpPending;
  }

  /**
   * Restore queued user input to the composer after a user-initiated interrupt.
   * Fully synthetic background work is canceled with the queue but never surfaced
   * as editable text, so monitor wakes cannot replace or pollute the user's draft.
   */
  restoreQueueToInput(): void {
    this.assertNotDisposed("restoreQueueToInput");
    const preparing = this.preparingQueuedInput;
    const restoresPreparing =
      preparing?.attempt.durability === "rollback-eligible" &&
      // Complete bytes may survive a failed flush without granting a durable acceptance receipt.
      preparing.attempt.inputPublication?.metadata?.historySequence === undefined &&
      (preparing.attempt.compactionAdmissionStale() || preparing.attempt.failure != null);
    const interrupted = restoresPreparing ? preparing.read() : undefined;
    // Under the same condition as `interrupted`: a published send held here would be sent twice.
    const interruptedSend = restoresPreparing ? preparing.readSend() : undefined;
    if (interrupted) this.preparingQueuedInput = undefined;
    const inputs = [interrupted, this.messageQueue.getInputForRestore()].filter(
      (input) => input != null
    );
    // Per send, for composers that retain sends by id (restore-to-input `inputs`).
    const inputsPerSend = [
      ...(interrupted
        ? [
            {
              text: interrupted.text,
              ...(interrupted.fileParts != null && interrupted.fileParts.length > 0
                ? { fileParts: interrupted.fileParts }
                : {}),
              ...(interrupted.reviews != null && interrupted.reviews.length > 0
                ? { reviews: interrupted.reviews }
                : {}),
              sendIds: (interruptedSend?.sendIdentities ?? []).map(({ id }) => id),
            },
          ]
        : []),
      ...this.messageQueue.getInputsForRestore(),
    ];
    const restoredSends = [interruptedSend, ...this.messageQueue.getRestorableManualSends()].filter(
      (send) => send != null
    );
    if (this.messageQueue.isEmpty() && inputs.length === 0) return;

    // Execution authority is not ownership of the user's input. A manual entry whose task-attempt
    // admission went stale while queued (e.g. the report released its attempt before the queue
    // drained) must never run and is skipped by the composer restore above, but it is still the
    // user's unsent input: keep it as held input (a later Send is a fresh admission; the stale
    // token is disposed with the queue below) instead of letting the clear delete it. Held before
    // the clear is published, so no observer sees the input in neither.
    for (const { send, refusal } of this.messageQueue.getTaskStaleManualSends()) {
      this.holdRefusedSend(send, refusal);
    }

    // The restore below is a one-shot event: a composer in edit mode drops it, and nobody receives
    // it while this workspace's composer is not mounted or not subscribed (#4448). So the restored
    // input is also held until a composer takes it and releases these entries
    // (discardHeldInput). Held before the clear is published, so no observer sees the input in
    // neither; announced after the restore, so a composer that takes it can hide the entries
    // before the renderer would show them.
    const restoredHeld = restoredSends.map((send) => ({
      id: randomUUID(),
      send,
      reason: "interrupted" as const,
    }));
    if (restoredHeld.length > 0) this.heldInputs = [...this.heldInputs, ...restoredHeld];

    // Clear everything: synthetic wake callbacks need cancellation so their durable
    // records do not retry after the user explicitly interrupted the workspace.
    this.clearQueue();

    if (inputs.length > 0) {
      const reviews = inputs.flatMap((input) => input.reviews ?? []);
      this.emitChatEvent({
        type: "restore-to-input",
        workspaceId: this.workspaceId,
        text: inputs
          .map((input) => input.text)
          .filter((text) => text.length > 0)
          .join("\n"),
        fileParts: inputs.flatMap((input) => input.fileParts ?? []),
        reviews: reviews.length > 0 ? reviews : undefined,
        ...(restoredHeld.length > 0 ? { heldInputIds: restoredHeld.map(({ id }) => id) } : {}),
        inputs: inputsPerSend,
      });
    }
    if (restoredHeld.length > 0) this.emitChatEvent(this.heldInputsChangedEvent());
  }

  private heldInputsChangedEvent(): Extract<WorkspaceChatMessage, { type: "held-inputs-changed" }> {
    return {
      type: "held-inputs-changed",
      workspaceId: this.workspaceId,
      heldInputs: this.heldInputs.map(({ id, send, reason }) => ({
        id,
        reason,
        displayText: send.displayText,
        attachmentCount: send.attachmentCount,
        reviewCount: send.reviewCount,
        ...(send.options.acpPromptId != null ? { acpPromptId: send.options.acpPromptId } : {}),
      })),
    };
  }

  /**
   * Settle a send whose ids history already holds. Undefined: continue (no id is known). Ok:
   * every id is on a row with the same payload, so this send adds nothing (a held Retry then
   * drops its entry). Err: a refused decision (a known id with another payload, a row that
   * proves none, or a batch only partly on rows): no row, and the caller keeps the input.
   */
  private settleKnownSendIds(
    decision: SendIdDecision | undefined,
    attempt: PreparationAttempt
  ): AgentSessionResult<SendMessageAccepted | undefined> | undefined {
    if (decision?.kind === "already-accepted") {
      // The accepting row is durable: an attempt that ends here restores nothing.
      attempt.durability = "durable";
      log.info("Send already accepted: its ids are on a history row", {
        workspaceId: this.workspaceId,
      });
      return Ok(undefined);
    }
    const refusal = sendIdRefusalMessage(decision);
    return refusal === undefined ? undefined : Err(createUnknownSendMessageError(refusal));
  }

  /**
   * Keep a refused manual send as held input. Only the dequeue gate's report refusal proves a
   * report happened; every other refusal (indeterminate report outcome, closed/superseded
   * attempt) must not claim one.
   */
  private holdRefusedSend(send: RefusedManualSend, refusal: string | undefined): void {
    const reason =
      refusal === TASK_REPORTED_QUEUED_SEND_UNSENT_MESSAGE ? "reported" : "indeterminate";
    this.heldInputs = [...this.heldInputs, { id: randomUUID(), send, reason }];
    this.emitChatEvent(this.heldInputsChangedEvent());
  }

  /**
   * Send ids this session still holds: queued, held, or carried by a preparation that has not
   * settled. Together with WorkspaceService's running calls this is "pending" for getSendStatus:
   * such an id may still be accepted here, so it is never answered "not accepted".
   */
  getPendingSendIds(): Set<string> {
    const ids = new Set<string>();
    for (const identity of this.messageQueue.getSendIdentities()) ids.add(identity.id);
    for (const held of this.heldInputs)
      for (const identity of held.send.sendIdentities ?? []) ids.add(identity.id);
    for (const attempt of this.activeSendAttempts)
      for (const identity of attempt.sendIdentities ?? []) ids.add(identity.id);
    return ids;
  }

  /** Held inputs, oldest first (see heldInputs). */
  getHeldInputs(): readonly HeldInputEntry[] {
    return this.heldInputs;
  }

  /**
   * Claim a held input for an explicit re-send. `busy` while an earlier claim is in flight, so a
   * double-click cannot send it twice; the caller must {@link releaseHeldInputSend} afterwards.
   */
  claimHeldInputSend(
    id: string,
    acpCorrelation?: AcpPromptCorrelation
  ): { kind: "claimed"; send: RefusedManualSend } | { kind: "missing" } | { kind: "busy" } {
    const held = this.heldInputs.find((input) => input.id === id);
    if (held == null) return { kind: "missing" };
    if (this.sendingHeldInputIds.has(id)) return { kind: "busy" };
    this.sendingHeldInputIds.add(id);
    if (acpCorrelation == null) return { kind: "claimed", send: held.send };
    // An ACP /send-held re-sends as a NEW prompt (#5170): replace the correlation the input was
    // queued with, in options and in the metadata fallback that stream correlation also reads,
    // on a copy. The held copy stays exactly as queued, so a failed re-send keeps the original.
    const heldMetadata: unknown = held.send.options.muxMetadata;
    const muxMetadata: Record<string, unknown> = {
      ...(typeof heldMetadata === "object" && heldMetadata != null && !Array.isArray(heldMetadata)
        ? (heldMetadata as Record<string, unknown>)
        : {}),
      [ACP_PROMPT_ID_METADATA_KEY]: acpCorrelation.acpPromptId,
    };
    delete muxMetadata[ACP_DELEGATED_TOOLS_METADATA_KEY];
    if (acpCorrelation.delegatedToolNames != null) {
      muxMetadata[ACP_DELEGATED_TOOLS_METADATA_KEY] = [...acpCorrelation.delegatedToolNames];
    }
    const options = {
      ...held.send.options,
      acpPromptId: acpCorrelation.acpPromptId,
      delegatedToolNames: acpCorrelation.delegatedToolNames,
      muxMetadata,
    };
    return { kind: "claimed", send: { ...held.send, options } };
  }

  releaseHeldInputSend(id: string): void {
    this.sendingHeldInputIds.delete(id);
  }

  /**
   * The user discards a held input. `busy` while a re-send of it is in flight: that send may still
   * fail and keep it, so discarding now could remove the only copy of an unsent message.
   */
  discardHeldInput(id: string): "discarded" | "missing" | "busy" {
    if (this.sendingHeldInputIds.has(id)) return "busy";
    return this.removeHeldInput(id) ? "discarded" : "missing";
  }

  /** Drop a held input (re-sent and accepted, or discarded). Returns whether it was held. */
  removeHeldInput(id: string): boolean {
    const remaining = this.heldInputs.filter((input) => input.id !== id);
    if (remaining.length === this.heldInputs.length) return false;
    this.heldInputs = remaining;
    this.emitChatEvent(this.heldInputsChangedEvent());
    // Held input blocks goal advancement and defers every goal continuation.
    this.reevaluateGoalAdvancement();
    return true;
  }

  private emitQueuedMessageChanged(): void {
    // Every queue mutation publishes here, so successor withdrawal is recorded before observers
    // (TaskService deferral reconciliation) read the receipt for this notification.
    this.settleWithdrawnQueueCutReceipts();
    // Human and agent input share delivery, even without a mounted renderer.
    if (this.hasQueuedMessages("tool-end")) {
      for (const toolCallId of this.backgroundProcessManager.getForegroundToolCallIds(
        this.workspaceId
      )) {
        this.backgroundProcessManager.sendToBackground(toolCallId);
      }
    }
    this.emitChatEvent(this.queuedMessageChangedEvent());
    // A queue mutation may remove the last blocker of goal advancement: a withdrawn, refused
    // or removed entry never streams, so its turn end never re-evaluates.
    this.reevaluateGoalAdvancement();
  }

  private queuedMessageChangedEvent(): Extract<
    WorkspaceChatMessage,
    { type: "queued-message-changed" }
  > {
    return {
      type: "queued-message-changed",
      workspaceId: this.workspaceId,
      hasQueuedMessages: !this.messageQueue.isEmpty(),
      queuedMessages: this.messageQueue.getVisibleMessages(),
      displayText: this.messageQueue.getVisibleDisplayText(),
      sendIds: this.messageQueue.getVisibleSendIds(),
      fileParts: this.messageQueue.getVisibleFileParts(),
      reviews: this.messageQueue.getVisibleReviews(),
      artifactInteraction: this.messageQueue.getVisibleArtifactInteraction(),
      queueDispatchMode: this.messageQueue.getVisibleQueueDispatchMode(),
      hasCompactionRequest: this.messageQueue.hasVisibleCompactionRequest(),
      acpPromptIds: this.messageQueue.getAcpPromptIds(),
    };
  }

  /**
   * Dispatch the next user-authored queued entry immediately. Hidden synthetic
   * entries remain queued behind it and resume through the normal drain lifecycle.
   */
  sendNextUserQueuedMessage(stopAdmission?: CompactionStopAdmission): boolean {
    this.assertNotDisposed("sendNextUserQueuedMessage");
    if (!this.messageQueue.prioritizeNextUserEntry()) {
      return false;
    }
    this.sendQueuedMessages("send-immediately", stopAdmission);
    return true;
  }

  /**
   * Drain the queue when no turn owns the next dispatch. For callers whose
   * reservation kept a send invisible to isBusy() (WorkspaceService preflight)
   * and that settled without a turn, so no stream end will drain what queued
   * behind them. A turn in flight, a mid-stream compaction about to dispatch its
   * request, or the edit flow still owns the next dispatch, so the queue keeps
   * waiting for them. A scheduled auto-retry does not: this is the only drain
   * the queued input gets, and the retry defers to the busy session
   * (retry_deferred_busy) until stream success cancels it, matching the
   * failed-startup drains elsewhere in this file.
   */
  drainQueuedMessagesIfIdle(): void {
    if (this.hasActiveOrPendingTurnWork() || this.messageQueue.isEmpty()) {
      return;
    }
    this.sendQueuedMessages("idle");
  }

  /**
   * Send queued messages if any exist.
   * Called when the current turn ends or the user chooses to send immediately.
   */
  sendQueuedMessages(
    trigger: QueueDrainTrigger = "terminal",
    stopAdmission?: CompactionStopAdmission
  ): void {
    // Stop-cascade barrier: hold queued entries (do not dequeue or consume them) while the
    // workspace's stop latch is held; the cascade's single clearQueue owns their removal.
    if (this.queueDispatchBlocked()) return;
    using _dispatch = this.coordinator.enterExecution();
    const candidate = this.messageQueue.peekNext();
    if (candidate == null) {
      return;
    }
    // Report-decision hold: the stream that just ended may still be deciding whether it carried
    // the task's terminal report (TaskService classifies it under its event lock, after this
    // drain runs). Until that decision resolves the head entry is RETAINED — not dequeued, not
    // dispatched, not removed — and this drain returns; TaskService re-runs the idle drain when
    // the decision lands. Nothing here awaits TaskService: the turn's own completion (compaction
    // decision, finishTurn) proceeds, so no circular wait exists. Every trigger passes through
    // this gate, so no drain path can dispatch the held entry.
    const dispatchDecision = candidate.turnAdmission?.resolveDispatch?.() ?? "proceed";
    if (dispatchDecision === "hold") return;
    // Dequeue gate: a task-attempt obligation whose attempt was closed, superseded or stopped
    // while the entry waited — or whose report decision resolved against it — is refused BEFORE
    // the coordinator claims a turn for it — the token must never report admission for work its
    // attempt no longer authorizes. The entry is removed (its own token disposed as refused, its
    // cancel callbacks notified) and the drain continues with the next head; every pass removes
    // one entry, so this recursion is bounded. A manual entry was never sent: the session keeps
    // its original send as held input (see heldInputs) until the user re-sends it — a new,
    // normally admitted manual send, never an automatic continuation — or discards it.
    const refusal =
      typeof dispatchDecision === "object"
        ? dispatchDecision.refuse
        : candidate.turnAdmission?.admissionStale() === true
          ? SEND_ADMISSION_STALE_MESSAGE
          : undefined;
    if (refusal != null) {
      const refusedSend = candidate.refusedManualSend();
      const removed = this.messageQueue.removeEntry(candidate.identity);
      if (removed != null) {
        if (refusedSend != null) {
          // Held before the queue change is published, so no observer sees the input in neither.
          this.holdRefusedSend(refusedSend, refusal);
        }
        this.emitQueuedMessageChanged();
        this.notifyQueuedMessageCleared(removed, refusal);
      }
      this.sendQueuedMessages(trigger, stopAdmission);
      return;
    }
    const expectedTurnId = this.coordinator.turnId;
    const attempt: PreparationAttempt = {
      intent: "send",
      acceptanceOrigin: candidate.acceptanceOrigin,
      compactionAdmissionStale: this.captureCompactionAdmission(candidate.acceptanceOrigin),
      expectedTurn: expectedTurnId,
      outcome: "preparing",
      durability: "rollback-eligible",
      queued: false,
      failureNotified: false,
    };
    this.completePreparation(attempt, async () => {
      const admission = this.coordinator.prepare(
        { kind: "fresh", intent: trigger, expectedTurnId },
        undefined,
        (turnId) => {
          attempt.owner = turnId;
          candidate.turnAdmission?.onAdmitted(turnId);
          this.dispatchingQueuedEntry = true;
          this.dispatchingQueuedEntryMuxMetadata = candidate.muxMetadata;
          this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(candidate.muxMetadata);
        }
      );
      if (admission.status !== "admitted") return Ok(undefined);
      const preparedTurn = admission.turnId;
      attempt.admissionStopEpoch = this.getStopEpoch();
      // PREPARING observers can clear/reorder the head without retiring its owner. Never
      // consume a replacement entry or notify callbacks already handled by queue removal.
      if (this.messageQueue.peekNext()?.identity !== candidate.identity) return Ok(undefined);
      attempt.queued = true;
      const {
        entryId,
        message,
        options,
        internal = {},
        enqueuedAtMs,
      } = this.messageQueue.dequeueNext();
      // Synchronously with the dequeue: the entry's ids stay pending (getPendingSendIds).
      attempt.sendIdentities = internal.sendIdentities;
      // Admission transfers the cut to this turn; streamStarted or this attempt's failure
      // settlement records the outcome (see QueueCutReceipt).
      const receipt = entryId != null ? this.queueCutReceipts.get(entryId) : undefined;
      if (receipt?.successor === "pending") {
        receipt.successor = { kind: "admitted", turnGeneration: preparedTurn };
        attempt.queueCutEntryId = entryId;
      }
      this.preparingQueuedInput = {
        attempt,
        read: candidate.inputForRestore,
        readSend: candidate.sendForRestore,
      };
      attempt.acceptanceOrigin = internal.acceptanceOrigin ?? "manual";
      attempt.onFailure = internal.onAcceptedPreStreamFailure;
      attempt.cliReceipt = internal.cliReceipt;
      this.dispatchingQueuedEntry = true;
      this.dispatchingQueuedEntryMuxMetadata = options?.muxMetadata;
      this.preparingWorkspaceTurnMetadata = getWorkspaceTurnMuxMetadata(options?.muxMetadata);
      this.queuedProviderToolEndAbortInFlight = false;
      this.emitQueuedMessageChanged();
      if (!this.coordinator.isCurrentTurn(preparedTurn) || this.coordinator.closing) {
        return Err(
          createUnknownSendMessageError("Queued preparation was retired before dispatch.")
        );
      }
      if (trigger === "send-immediately" && attempt.acceptanceOrigin === "manual") {
        // Send now replaces the Stop it just issued, while caller cancellation and
        // automatic queue entries keep their original authority. This attempt's own
        // capture still refuses a second Stop during PREPARING or publication.
        const admission = stopAdmission?.isStale ?? attempt.compactionAdmissionStale;
        attempt.compactionAdmissionStale = admission;
        attempt.queuedStopAdmission = stopAdmission;
        const captured = stopAdmission?.readCapture();
        if (captured) internal.refreshCompactionAdmission?.(admission, captured);
        else if (!stopAdmission) {
          const fresh = await this.historyService.captureCompactionReplacement(this.workspaceId, {
            onRepaired: () => this.clearUsageState(),
            replaceUnreadable: (internal.acceptanceOrigin ?? "manual") === "manual",
          });
          if (!fresh.success) return Err(createUnknownSendMessageError(fresh.error));
          internal.refreshCompactionAdmission?.(admission, fresh.data);
        }
      }
      return this.sendMessage(message, options, {
        acceptanceOrigin: attempt.acceptanceOrigin,
        ...internal,
        enqueuedAtMs,
        turnReservation: preparedTurn,
        preparation: attempt,
      }).then(async (result) => {
        // Busy-queued SKILL sends suppressed the renderer's messageSent
        // (routing unknown at queue time): attribute at dispatch, routed or
        // unbound. A compaction-DEFERRED dispatch ({ queued: true }) has not
        // streamed the skill — dispatchPendingFollowUp owns its attribution —
        // and an accepted pre-stream refusal never streamed at all; capturing
        // either here would double-count or attribute a request that never
        // happened.
        if (
          result.success &&
          result.data?.queued !== true &&
          result.data?.acceptedWithoutStream !== true &&
          (options?.muxMetadata as MuxMessageMetadata | undefined)?.type === "agent-skill"
        ) {
          const dispatchModel = result.data?.routedModel ?? options?.model;
          if (dispatchModel != null) {
            await this.captureBackendMessageSent({
              model: dispatchModel,
              agentId: options?.agentId,
              messageLength: message.length,
              thinkingLevel: result.data?.routedThinkingLevel ?? options?.thinkingLevel,
            });
          }
        }
        // A busy-queued send answered { queued: true } at enqueue, so the
        // service's fork auto-title waits for this delivery (see
        // onDeferredSendDelivered) — ordinary queue dispatches are not
        // compaction follow-ups or background startups, which report their
        // own. Not when this dispatch deferred again (its delivery reports)
        // or never streamed.
        if (
          result.success &&
          result.data?.queued !== true &&
          result.data?.acceptedWithoutStream !== true
        ) {
          this.onDeferredSendDelivered?.(message);
        }
        return result;
      });
    }).catch((error: unknown) => {
      log.error("Queued preparation failed", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    });
  }

  /**
   * If a `goal_continuation` turn finished with no `dynamic-tool` parts,
   * treat it as an implicit `complete_goal` call. The caller is expected
   * to have already gated on `activeStreamGoalKind === GOAL_CONTINUATION_KIND`
   * and on the standard plan/compact/queued-input exclusions; this helper
   * owns the parts inspection + summary synthesis.
   *
   * Requires `finishReason === "stop"` so truncated turns
   * (`"length"` / `"content-filter"` / unknown) keep the goal active and
   * can resume on the next continuation. Matches the same conservatism
   * `TaskService` uses for implicit task-report finalization (see
   * `taskService.ts` comment at the `finishReason === "stop"` gate):
   * partial assistant text must not prematurely finalize the goal.
   */
  private async maybeAutoCompleteGoalFromSilentContinuation(
    payload: StreamEndEvent,
    callerToolPolicy: ToolPolicy | undefined
  ): Promise<void> {
    if (!this.workspaceGoalService) {
      return;
    }
    const action = silentContinuationGoalAction(payload, hasNoInteractiveUser(callerToolPolicy));
    if (action === "none") {
      return;
    }
    try {
      if (action === "pause") {
        await this.workspaceGoalService.pauseGoalFromSilentContinuation({
          workspaceId: this.workspaceId,
          reason: "waiting for you: a bash-only continuation ended with text alone",
        });
        return;
      }
      await this.workspaceGoalService.completeGoalFromSilentContinuation({
        workspaceId: this.workspaceId,
        completionSummary: synthesizeSilentContinuationSummary(payload.parts),
      });
    } catch (error) {
      // Best-effort: never let goal-completion bookkeeping break the
      // stream-end cleanup path. The service already swallows typed
      // `Result` errors; this catch is defense-in-depth for unexpected
      // throws.
      log.warn("Failed to auto-complete goal from silent continuation", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Dispatch the pending follow-up from a compaction summary message.
   * Called after compaction completes - the follow-up is stored on the summary
   * for crash safety. The user message persisted by sendMessage() serves as
   * proof of dispatch (no history rewrite needed).
   *
   * A config or history read failure keeps the handoff and still throws to the caller. The
   * session also retries the same dispatch (#5548), so a live handoff does not wait for a restart.
   */
  private async dispatchPendingFollowUp(
    summaryMessageId?: string,
    cancelResume?: () => boolean,
    startStreamInBackground = false,
    // The interrupted stream's own gate when the dispatch happens in-session
    // with it still in hand (continuous fast-apply). The persisted
    // routedProjectConsent flag reconstructs one otherwise (stream end after a
    // legacy compaction, startup recovery), so the continuation re-verifies
    // Project Trust either way.
    inheritedConsentRejection?: RoutedConsentRejection,
    // Task-attempt obligation bound by a startup re-drive for exactly the attempt it rotated
    // (see TaskWorkspaceSeam.dispatchPendingCompactionFollowUp); rides the send as its token
    // and staleness probe. Absent for the session's own stream-end dispatch.
    turnAdmission?: TurnAdmissionToken
  ): Promise<boolean> {
    // The retry keeps this call's Stop identity: a Stop after this call cancels the retry too.
    const stopGeneration = this.compactionStopGeneration;
    const canceled = () =>
      stopGeneration !== this.compactionStopGeneration || cancelResume?.() === true;
    try {
      return await this.dispatchPendingFollowUpOnce(
        summaryMessageId,
        canceled,
        startStreamInBackground,
        inheritedConsentRejection,
        turnAdmission
      );
    } catch (error) {
      // A task re-drive's admission token is disposed by its caller once this throws, and that
      // caller owns its own retry: only the session's own dispatches are retried here.
      if (error instanceof FollowUpReadError && turnAdmission == null) {
        this.retryFollowUpAfterReadFailure(() =>
          this.dispatchPendingFollowUpOnce(
            summaryMessageId,
            canceled,
            true,
            inheritedConsentRejection,
            undefined
          )
        );
      }
      throw error;
    }
  }

  /**
   * Retries the latest follow-up dispatch that failed on a read (#5548), with the startup-recovery
   * backoff, until a dispatch gets past its reads or the session closes. The dispatch re-validates
   * the handoff each time (tail, Stop, heartbeat on/off), and the history lock refuses a second
   * dispatch of the same handoff, so the retry needs no other coordination. One loop per session.
   */
  private retryFollowUpAfterReadFailure(attempt: () => Promise<boolean>): void {
    this.followUpRetryAttempt = attempt;
    if (this.followUpRetryLoop != null || this.coordinator.closing) return;
    this.followUpRetryLoop = this.runFollowUpRetryLoop()
      .catch((error: unknown) => {
        if (this.coordinator.closing) return;
        log.warn("Pending follow-up retry stopped", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      })
      .finally(() => {
        this.followUpRetryLoop = undefined;
      });
  }

  private async runFollowUpRetryLoop(): Promise<void> {
    let failures = 0;
    while (!this.coordinator.closing) {
      await this.waitForStartupReadRetry(
        Math.min(
          STARTUP_RECOVERY_READ_BASE_DELAY_MS * 2 ** failures,
          STARTUP_RECOVERY_READ_MAX_DELAY_MS
        )
      );
      // A turn in flight dispatches or supersedes the handoff itself: try once it settles.
      await this.coordinator.waitForUnbusy(this.closingSignal);
      const attempt = this.followUpRetryAttempt;
      if (this.coordinator.closing || attempt == null) return;
      try {
        await attempt();
        failures = 0;
      } catch (error) {
        if (error instanceof FollowUpReadError) {
          failures += 1;
          log.warn("Pending follow-up still unreadable; retrying", {
            workspaceId: this.workspaceId,
            error: getErrorMessage(error),
          });
          continue;
        }
        log.warn("Pending follow-up retry failed", {
          workspaceId: this.workspaceId,
          error: getErrorMessage(error),
        });
      }
      // Done with this handoff, unless a newer read failure replaced it meanwhile.
      if (this.followUpRetryAttempt === attempt) {
        this.followUpRetryAttempt = undefined;
        return;
      }
    }
  }

  private async dispatchPendingFollowUpOnce(
    summaryMessageId: string | undefined,
    cancelResume: () => boolean,
    startStreamInBackground: boolean,
    inheritedConsentRejection: RoutedConsentRejection | undefined,
    turnAdmission: TurnAdmissionToken | undefined
  ): Promise<boolean> {
    if (this.coordinator.disposed || this.coordinator.closing) {
      return false;
    }
    using _execution = this.coordinator.enterExecution();
    // Recovery keeps the Stop identity from entry; its later send must not appear fresh.
    const stopGeneration = this.compactionStopGeneration;
    const resumeCanceled = () => stopGeneration !== this.compactionStopGeneration || cancelResume();

    const recoveryCapture = await this.historyService.captureCompactionReplacement(
      this.workspaceId
    );
    // An unreadable frontier proves no handoff stale. Preserve durable work and let
    // startup recovery retry instead of clearing a fresh heartbeat as canceled.
    if (!recoveryCapture.success)
      throw new FollowUpReadError(
        `Failed to capture follow-up recovery frontier: ${recoveryCapture.error}`
      );
    // The Stop journal is read state too: a failure here keeps the handoff and is retried.
    const canceled = await this.readCompactionCancellation().catch((error: unknown) => {
      throw new FollowUpReadError(
        `Failed to read the compaction cancellation journal: ${getErrorMessage(error)}`
      );
    });
    // Stop can be waiting for this policy to settle before its final cleanup.
    // Do not join that same mutation from automatic continuation dispatch.
    if (this.compactionCancellation.blocksRecovery) return false;
    const canceledScope = canceled?.scope.kind === "summary" ? canceled.scope : undefined;
    const isCanceledSummary = (message: MuxMessage) =>
      canceledScope?.id === message.id &&
      canceledScope?.sequence === message.metadata?.historySequence;
    summaryMessageId ??= canceledScope?.id;
    let summaryMessage: MuxMessage | undefined;
    if (summaryMessageId) {
      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      if (!historyResult.success) {
        throw new FollowUpReadError(
          `Failed to read history for targeted follow-up recovery: ${historyResult.error}`
        );
      }
      const summaryIndex = historyResult.data.findIndex(
        (message) => message.id === summaryMessageId
      );
      if (summaryIndex === -1) {
        return false;
      }
      // Same staleness rule as the startup-recovery branch below: background
      // writers (such as agent peer messages) can append between
      // the compaction boundary committing and this stream-end dispatch. Any
      // non-copy row after the targeted summary means the follow-up would
      // continue after unrelated content — do not fire. Model-hidden records
      // (plan-review resolve/reopen/snapshot rows) are UI state, not content:
      // resolving a thread in that window must not strand the follow-up.
      const onlyTailCopiesAfterSummary = historyResult.data
        .slice(summaryIndex + 1)
        .every(leavesCompactionFollowUpPending);
      summaryMessage = historyResult.data[summaryIndex];
      const pending = pendingCompactionSummary(summaryMessage);
      if (
        !onlyTailCopiesAfterSummary &&
        !(canceled && pending && matchesCompactionCancellation(canceled, pending)) &&
        !(pending == null && isCanceledSummary(summaryMessage))
      ) {
        return false;
      }
    } else {
      // Keep mayEndInPendingCompactionFollowUp a superset of what this branch dispatches: startup
      // recovery skips a legacy task whose probe is `idle` without calling this dispatch (#6511).
      // Read the last message from history — only need 1 message, avoid full-file read.
      // Startup recovery must retry on transient read failures, so bubble errors.
      const historyResult = await this.historyService.getLastMessages(this.workspaceId, 1);
      if (!historyResult.success) {
        const historyError =
          typeof historyResult.error === "string"
            ? historyResult.error
            : getErrorMessage(historyResult.error);
        throw new FollowUpReadError(
          `Failed to read history for startup follow-up recovery: ${historyError}`
        );
      }

      if (historyResult.data.length === 0) {
        return false;
      }
      summaryMessage = historyResult.data[0];

      // Model-hidden records (plan-review resolve/reopen/snapshot rows) appended after the
      // summary are UI state and must not hide it: only then, scan newest-first to the newest
      // visible row (the common case keeps the single-row read above).
      if (isModelHiddenMessage(summaryMessage)) {
        let newestVisible: MuxMessage | undefined;
        const scanned = await this.historyService.iterateFullHistory(
          this.workspaceId,
          "backward",
          (chunk) => {
            for (const message of chunk) {
              if (isModelHiddenMessage(message)) continue;
              newestVisible = message;
              return false;
            }
            return true;
          }
        );
        if (!scanned.success) {
          throw new FollowUpReadError(
            `Failed to read history for startup follow-up recovery: ${scanned.error}`
          );
        }
        if (newestVisible === undefined) {
          return false;
        }
        summaryMessage = newestVisible;
      }

      // Preserved-tail copies (continuous compaction) sit after the boundary,
      // so "compaction just completed" means the epoch is exactly
      // [summary, ...tail copies]. Any non-copy row after the summary means
      // something else happened and the follow-up must not fire (same
      // staleness guard as the plain "last message is the summary" check).
      if (summaryMessage.metadata?.rlmPreservedTailCopy === true) {
        const epochResult = await this.historyService.getHistoryFromLatestBoundary(
          this.workspaceId
        );
        if (!epochResult.success) {
          throw new FollowUpReadError(
            `Failed to read epoch for preserved-tail follow-up recovery: ${epochResult.error}`
          );
        }
        const epoch = epochResult.data;
        const boundary = epoch[0];
        const onlyTailCopiesAfterBoundary = epoch.slice(1).every(leavesCompactionFollowUpPending);
        if (boundary === undefined || !onlyTailCopiesAfterBoundary) {
          return false;
        }
        summaryMessage = boundary;
      }
    }

    const lastMessage = summaryMessage;
    const muxMeta = lastMessage.metadata?.muxMetadata;

    if (!isCompactionSummaryMetadata(muxMeta) || !muxMeta.pendingFollowUp) {
      if (
        canceled &&
        !canceled.retainUntilReplacement &&
        isCanceledSummary(lastMessage) &&
        isCompactionSummaryMetadata(muxMeta) &&
        muxMeta.pendingFollowUp === undefined &&
        (await this.clearPendingFollowUpFromSummary(lastMessage, "confirm-cleared"))
      )
        await this.compactionCancellation.retire(canceled.nonce);
      return false;
    }

    const summary = pendingCompactionSummary(lastMessage);
    // V2 cleanup removed every older handoff before settlement. Only an explicitly stamped
    // heartbeat publication in that exact generation can be newer, including without a sidecar.
    // Marker-preserving legacy rewrites omit this generation and gain no recovery authority.
    const freshHeartbeat =
      canceled?.version === 2 &&
      !canceled.retainUntilReplacement &&
      lastMessage.metadata?.compacted === "heartbeat" &&
      lastMessage.metadata.compactionPublicationId !== undefined &&
      lastMessage.metadata.compactionPublicationGeneration === canceled.settledGeneration &&
      recoveryCapture.data.nonce === canceled.nonce &&
      recoveryCapture.data.generation === canceled.settledGeneration;
    if (
      canceled &&
      summary &&
      !freshHeartbeat &&
      matchesCompactionCancellation(canceled, summary)
    ) {
      // The history read may have admitted a newer Stop that is waiting for this policy.
      if (this.compactionCancellation.blocksRecovery) return false;
      await this.compactionCancellation.narrow(canceled.nonce, summary);
      // Skipped cleanup proves neither removal nor replacement of the durable handoff.
      if (await this.clearPendingFollowUpFromSummary(lastMessage))
        await this.compactionCancellation.retire(canceled.nonce);
      return false;
    }
    if (this.compactionCancellation.blocksRecovery || canceled?.retainUntilReplacement)
      return false;

    // A user can abandon after the boundary commits but before its continuation
    // dispatches. Keep the fold, but remove the crash-recoverable resume intent.
    if (resumeCanceled()) {
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // A heartbeat's compact or reset handoff persists its heartbeat turn here. A heartbeat turned
    // off since it fired must not start that turn, now or at startup recovery: drop the handoff,
    // keep the fold. An unreadable config fails closed: no turn starts, the handoff stays, and the
    // read is retried (#5548). Re-checked at the send's admission gates below.
    const isHeartbeatFollowUp = muxMeta.pendingFollowUp.muxMetadata?.type === "heartbeat-request";
    const heartbeatState = (): "on" | "off" | "unreadable" => {
      try {
        return this.isHeartbeatOnOnDisk() ? "on" : "off";
      } catch {
        return "unreadable";
      }
    };
    // Set when an admission gate refused the send because config could not be read.
    let heartbeatUnreadableAtGate = false;
    const heartbeatRefuses = () => {
      if (!isHeartbeatFollowUp) return false;
      const state = heartbeatState();
      if (state === "unreadable") heartbeatUnreadableAtGate = true;
      return state !== "on";
    };
    const heartbeatAtCheck = isHeartbeatFollowUp ? heartbeatState() : "on";
    if (heartbeatAtCheck === "unreadable") {
      throw new FollowUpReadError("Failed to read heartbeat settings for the pending follow-up");
    }
    if (heartbeatAtCheck === "off") {
      log.info("Dropping heartbeat follow-up: the heartbeat was turned off", {
        workspaceId: this.workspaceId,
        summaryMessageId: lastMessage.id,
      });
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // Handle legacy formats: older persisted requests may have `mode` instead of `agentId`,
    // and `imageParts` instead of `fileParts`.
    const followUp = muxMeta.pendingFollowUp as typeof muxMeta.pendingFollowUp & {
      mode?: "exec" | "plan";
      imageParts?: FilePart[];
    };

    // Compaction summaries are unchecked chat.jsonl. Reject malformed persisted
    // goal attribution instead of forwarding it into goal-service assertions or
    // repeatedly crashing startup recovery on the same row.
    const persistedGoalKind = coerceGoalSyntheticMessageKind(followUp.goalKind);
    const persistedGoalId = coerceGoalId(followUp.goalId);
    // Task-turn provenance is a classification, not an identity the redispatch is admitted
    // against: an unknown value is dropped and the follow-up still replays.
    const persistedTaskTurnKind = coerceTaskTurnKind(followUp.taskTurnKind);
    if (
      (followUp.goalKind !== undefined && persistedGoalKind == null) ||
      (followUp.goalId !== undefined && persistedGoalId == null)
    ) {
      log.warn("Discarding pending follow-up with malformed goal attribution", {
        workspaceId: this.workspaceId,
        summaryMessageId: lastMessage.id,
      });
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // Codex P1 (PRRT_kwDOPxxmWM6cS8Bq): pre-upgrade summaries persisted
    // goalKind without any goalId field, so the durable admission
    // revalidation below cannot scope them — goal A could be replaced while
    // the summary sat at the tail, and redispatching its captured objective
    // as an unscoped synthetic turn would do autonomous work charged to the
    // current goal. Fail closed and discard; an active goal re-arms fresh,
    // properly scoped continuations through the normal idle/stream-end paths.
    if (persistedGoalKind != null && persistedGoalId == null) {
      log.info("Discarding legacy goal follow-up without goal identity", {
        workspaceId: this.workspaceId,
        summaryMessageId: lastMessage.id,
        goalKind: persistedGoalKind,
      });
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // Codex P1 (PRRT_kwDOPxxmWM6cPuMw): goal-loop follow-ups were originally
    // requireIdle sends — enforce the idle rule for them unconditionally so a
    // user message queued during the compaction stream wins the race instead
    // of the synthetic continuation starting first.
    const enforceIdleRule =
      followUp.dispatchOptions?.requireIdle === true || persistedGoalKind != null;
    const hasQueuedMessages = this.hasPendingManualFollowUp();
    const hasActiveNonCompletingTurn = this.isBusy() && this.coordinator.phase !== "completing";
    // Codex P1 (PRRT_kwDOPxxmWM6cRJD-): a manual service-level send can sit
    // in its preflight (awaiting pricing/settings) without queueing or
    // holding the turn phase — it must win over the synthetic follow-up too.
    const hasExternalPreflightSend = this.hasFollowUpBlockingSendPreflight();
    if (
      enforceIdleRule &&
      (hasQueuedMessages || hasActiveNonCompletingTurn || hasExternalPreflightSend)
    ) {
      log.info("Skipping pending follow-up because the workspace is no longer idle", {
        workspaceId: this.workspaceId,
        summaryMessageId: lastMessage.id,
        hasQueuedMessages,
        turnPhase: this.coordinator.phase,
      });
      await this.skipIdleRuleFollowUp(
        lastMessage,
        hasQueuedMessages || hasExternalPreflightSend,
        hasActiveNonCompletingTurn
      );
      return false;
    }

    // Derive agentId: new field has it directly, legacy may use `mode` field.
    // Legacy `mode` was "exec" | "plan" and maps directly to agentId.
    const effectiveAgentId = followUp.agentId ?? followUp.mode ?? "exec";

    // Normalize attachments: newer metadata uses `fileParts`, older persisted entries used `imageParts`.
    const effectiveFileParts = followUp.fileParts ?? followUp.imageParts;

    // Model fallback for legacy follow-ups that may lack the model field.
    // DEFAULT_MODEL is a safe fallback that's always available.
    const effectiveModel = followUp.model ?? DEFAULT_MODEL;

    // Codex P1 (PRRT_kwDOPxxmWM6cPuMw): the durable handoff preserves the
    // goal identity but not the original send's admission guards. An explicit
    // Pause (or a replacement/completion/suppression) persisted while the
    // compaction stream ran must veto the redispatch — otherwise the
    // synthetic row lands after the pause boundary and reads as fresh active
    // evidence. Revalidate against durable goal state and carry a fresh
    // staleness probe through the redispatched send's admission gates.
    let goalAdmissionStale: (() => boolean) | undefined;
    if (persistedGoalKind != null && persistedGoalId != null && this.workspaceGoalService) {
      const admission = await this.workspaceGoalService.buildGoalRedispatchAdmission(
        this.workspaceId,
        persistedGoalId,
        persistedGoalKind
      );
      if (!admission.admissible) {
        log.info("Skipping goal-scoped pending follow-up: goal no longer admits it", {
          workspaceId: this.workspaceId,
          goalKind: persistedGoalKind,
        });
        await this.clearPendingFollowUpFromSummary(lastMessage);
        return false;
      }
      goalAdmissionStale = admission.admissionStale;
    }

    // Codex P1 (PRRT_kwDOPxxmWM6cQt3j): the queue/busy sample above ages
    // across the awaited goal read and the send's own preflight. Re-evaluate
    // the idle rule through the send-admission gates — all of them run before
    // this send claims the turn phase, so the probe cannot self-trip — and a
    // manual message queued during those awaits wins instead of waiting
    // behind the synthetic follow-up's stream.
    const idleRuleStale = enforceIdleRule
      ? () =>
          this.hasPendingManualFollowUp() ||
          this.hasFollowUpBlockingSendPreflight() ||
          (this.isBusy() && this.coordinator.phase !== "completing")
      : undefined;
    const followUpAdmissionStale = () =>
      resumeCanceled() ||
      heartbeatRefuses() ||
      idleRuleStale?.() === true ||
      goalAdmissionStale?.() === true ||
      turnAdmission?.admissionStale() === true;

    log.debug("Dispatching pending follow-up from compaction summary", {
      workspaceId: this.workspaceId,
      hasText: Boolean(followUp.text),
      hasFileParts: Boolean(effectiveFileParts?.length),
      hasReviews: Boolean(followUp.reviews?.length),
      model: effectiveModel,
      agentId: effectiveAgentId,
      requireIdle: followUp.dispatchOptions?.requireIdle === true,
    });

    // Process the follow-up content (handles reviews -> text formatting + metadata)
    const { finalText, metadata } = prepareUserMessageForSend(
      {
        text: followUp.text,
        fileParts: effectiveFileParts,
        reviews: followUp.reviews,
      },
      followUp.muxMetadata
    );

    // Same raw JSON boundary as below: a persisted follow-up may carry a malformed toolPolicy,
    // and restoring it unvalidated would throw during resolution. Invalid values are dropped
    // like any corrupt persisted policy (self-healing doctrine); a restricted turn's
    // follow-up must otherwise keep its policy instead of redispatching allow-all.
    const persistedToolPolicy =
      followUp.toolPolicy != null ? ToolPolicySchema.safeParse(followUp.toolPolicy) : undefined;
    if (persistedToolPolicy != null && !persistedToolPolicy.success) {
      log.warn("Ignoring malformed persisted toolPolicy on compaction follow-up", {
        workspaceId: this.workspaceId,
      });
    }
    const persistedRoutingRecord =
      followUp.autoModelRouting != null
        ? AutoModelRoutingRecordSchema.safeParse(followUp.autoModelRouting)
        : undefined;
    if (persistedRoutingRecord != null && !persistedRoutingRecord.success) {
      log.warn("Ignoring malformed persisted autoModelRouting record on compaction follow-up", {
        workspaceId: this.workspaceId,
      });
    }

    // Build options for the follow-up message from the preserved send settings captured
    // when the compaction handoff was staged. Avoid forwarding internal-only recovery flags.
    const options: ResolvedSendMessageOptions & {
      fileParts?: FilePart[];
      muxMetadata?: MuxMessageMetadata;
    } = {
      model: effectiveModel,
      agentId: effectiveAgentId,
      thinkingLevel: followUp.thinkingLevel,
      // Restores the Auto badge and the routed-model resume path without reclassifying. Same
      // raw JSON boundary as toolPolicy above: a malformed record is dropped, not forwarded.
      ...(persistedRoutingRecord?.success
        ? { autoModelRoutingRecord: persistedRoutingRecord.data }
        : {}),
      reasoningMode: followUp.reasoningMode,
      serviceTier: ServiceTierSchema.safeParse(followUp.serviceTier).data,
      additionalSystemInstructions: followUp.additionalSystemInstructions,
      providerOptions: followUp.providerOptions,
      disableWorkspaceAgents: followUp.disableWorkspaceAgents,
      ...(persistedToolPolicy?.success ? { toolPolicy: persistedToolPolicy.data } : {}),
      // Explicit-agent turns stay loud on the resumed turn too: the requested agent
      // may have been removed/hidden/disabled while compaction ran.
      strictAgentResolution: followUp.strictAgentResolution,
      skipAiSettingsPersistence: followUp.skipAiSettingsPersistence,
      // An explicit one-shot carried through compaction keeps bypassing class routing.
      skipSkillModelRouting: followUp.skipSkillModelRouting,
      // A raw numeric thinking index re-resolves against the routed model if
      // this re-dispatched send gets class-routed.
      oneShotThinkingIndex: followUp.oneShotThinkingIndex,
    };

    if (effectiveFileParts && effectiveFileParts.length > 0) {
      options.fileParts = effectiveFileParts;
    }

    if (metadata) {
      options.muxMetadata = metadata;
    }

    // Leave the follow-up pending on the summary: it dispatches on the next startup after an
    // unarchive instead of running hidden now.
    if (this.isWorkspaceArchivedOnDisk()) {
      log.debug("Pending follow-up skipped: workspace is archived", {
        workspaceId: this.workspaceId,
        summaryMessageId: lastMessage.id,
      });
      return false;
    }

    if (resumeCanceled()) {
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // The compaction summary is now the source of truth for the next live resume
    // request. Pre-arm retry state from the reconstructed follow-up so failures
    // before stream startup do not fall back to the already-completed compact turn.
    // A routed stream's continuation streams on the routed options and may
    // carry the project snapshot (tail copies) or post-compaction project-skill
    // attachments: it inherits the consent obligation like the compaction
    // request that replaced the stream did — and seeds it into the pre-armed
    // retry state so a pre-stream failure's resume re-verifies trust too.
    const followUpConsentRejection =
      inheritedConsentRejection ??
      (followUp.routedProjectConsent === true
        ? this.createDurableFollowUpConsentGate()
        : undefined);
    this.setAutoRetryResumeState(
      options,
      followUp.agentInitiated,
      persistedGoalKind,
      persistedGoalId,
      persistedTaskTurnKind,
      undefined,
      undefined,
      undefined,
      followUpConsentRejection != null
    );

    // Only genuinely user-authored follow-ups get manual rejection recovery:
    // heartbeat prompts and mid-stream compaction's "Continue" sentinel ride
    // the same pendingFollowUp field, but no user typed them — persisting them
    // as manual rows (and pausing a goal) would fabricate an intervention. The
    // follow-up text is the USER's prompt (their composer cleared when
    // compaction started), redispatched synthetically, so the pre-stream gates
    // inside sendMessage preserve it only on this opt-in — a bare throw would
    // reach only the logs while the summary re-armed the same failing dispatch.
    const userAuthoredFollowUp =
      persistedGoalKind == null &&
      (options.muxMetadata as MuxMessageMetadata | undefined)?.type !== "heartbeat-request" &&
      // Persisted provenance, not content matching: a user who literally
      // typed "Continue" must keep manual recovery, while the generated
      // mid-stream resume sentinel carries dispatchOptions.source.
      followUp.dispatchOptions?.source !== "internal-resume";
    let preservedAtGate = false;

    // Startup waits for durable acceptance, not provider completion. Other callers still await fully.
    // Either way, the follow-up message is written to history
    // before sendQueuedMessages() runs, preventing race conditions.
    // Mark as synthetic so recovery/background dispatches do not implicitly
    // re-enable auto-retry after a user explicitly opted out.
    // Acceptance boundary marker for the failure branch below: once the
    // session accepted the send, the user row is durable and emitted — any
    // later startup failure must not re-preserve (duplicate) it.
    let followUpAccepted = false;
    const sendResult = await this.sendMessage(finalText, options, {
      startStreamInBackground,
      recoveryReplacement:
        freshHeartbeat && recoveryCapture.success ? recoveryCapture.data : undefined,
      acceptanceOrigin: "automatic",
      synthetic: true,
      onAccepted: () => {
        followUpAccepted = true;
      },
      agentInitiated: followUp.agentInitiated,
      goalKind: persistedGoalKind,
      // Keep the re-dispatched continuation row goal-scoped so a replaced
      // goal's follow-up cannot reactivate its successor during chat-tail
      // reconciliation (Codex P2 PRRT_kwDOPxxmWM6cIv2E).
      goalId: persistedGoalId,
      taskTurnKind: persistedTaskTurnKind,
      // The follow-up of a send that launched its turn is the rest of that launch.
      ...launchesTurnFields(followUp.launchesTurn),
      goalContinuation: persistedGoalKind === GOAL_CONTINUATION_KIND,
      // Codex P1 (PRRT_kwDOPxxmWM6cPuMw): re-derived admission guard for the
      // redispatched goal turn (see buildGoalRedispatchAdmission above).
      admissionStale: followUpAdmissionStale,
      inheritedConsentRejection: followUpConsentRejection,
      ...(userAuthoredFollowUp
        ? {
            preserveGateRejections: {
              onPreserved: () => {
                preservedAtGate = true;
              },
            },
          }
        : {}),
      turnAdmission,
      compactionFollowUpSummary: lastMessage,
      // The diverted send already ran the prompt hooks.
      ...(followUp.pluginSendHooksApplied === true
        ? {
            pluginSendHooksApplied: {
              context: coercePluginHookContext(followUp.pluginHookContext),
            },
          }
        : {}),
    });
    if (!sendResult.success) {
      const heartbeatAfterSend = isHeartbeatFollowUp ? heartbeatState() : "on";
      if (resumeCanceled() || heartbeatAfterSend === "off") {
        await this.clearPendingFollowUpFromSummary(lastMessage);
        return false;
      }
      // Refused because config could not be read: keep the handoff and retry the read (#5548).
      if (heartbeatUnreadableAtGate || heartbeatAfterSend === "unreadable") {
        throw new FollowUpReadError(
          "Failed to read heartbeat settings at the follow-up's admission"
        );
      }
      // A stale-admission refusal is the idle rule (or a goal transition)
      // working as intended, not a recovery failure: route it through the
      // same skip path as the pre-send check instead of throwing.
      if (followUpAdmissionStale()) {
        log.info("Pending follow-up refused at send admission; skipping it", {
          workspaceId: this.workspaceId,
          summaryMessageId: lastMessage.id,
        });
        await this.skipIdleRuleFollowUp(
          lastMessage,
          this.hasPendingManualFollowUp() || this.hasFollowUpBlockingSendPreflight(),
          this.isBusy() && this.coordinator.phase !== "completing"
        );
        return false;
      }
      // Another dispatch (e.g. a sibling backend's startup recovery) or other row consumed the
      // handoff after the unlocked read above; its row is the one that runs. Not a failure.
      if (
        sendResult.error.type === "unknown" &&
        sendResult.error.raw === COMPACTION_FOLLOW_UP_CONSUMED_MESSAGE
      ) {
        log.info("Pending follow-up already consumed; skipping duplicate dispatch", {
          workspaceId: this.workspaceId,
          summaryMessageId: lastMessage.id,
        });
        return false;
      }
      // Corrupted history (the summary's id and sequence appear twice): which copy owns the
      // handoff is unknowable, so the dispatch is refused as before, under its own reason.
      if (
        sendResult.error.type === "unknown" &&
        sendResult.error.raw === COMPACTION_FOLLOW_UP_DUPLICATE_SUMMARY_MESSAGE
      ) {
        log.warn("Pending follow-up refused: its compaction summary appears more than once", {
          workspaceId: this.workspaceId,
          summaryMessageId: lastMessage.id,
          historySequence: lastMessage.metadata?.historySequence,
        });
        return false;
      }
      const message = this.extractRetryFailureMessage(sendResult.error) ?? sendResult.error.type;
      if (followUpAccepted) {
        // The user row is already durable and emitted (post-acceptance
        // startup failure): re-preserving would duplicate it. The pre-armed
        // resume state above owns recovery; clear the marker so a later
        // stream-end cannot dispatch the same follow-up again on top of the
        // durable row.
        await this.clearPendingFollowUpFromSummary(lastMessage);
        throw new Error(`Failed to dispatch pending follow-up: ${message}`);
      }
      if (preservedAtGate) {
        // A pre-stream gate refused the USER's prompt and preserved it as a
        // durable, visible row under this turn's own admission capture: that
        // row is the durable copy now, so the summary's marker may go.
        await this.clearPendingFollowUpFromSummary(lastMessage);
      } else if (!userAuthoredFollowUp) {
        // Synthetic content: nothing user-visible to preserve; drop the
        // marker so the same failing dispatch cannot loop.
        await this.clearPendingFollowUpFromSummary(lastMessage);
      } else if (sendResult.error.type !== "unknown") {
        // A typed pre-stream failure (provider, runtime, policy, context
        // budget) does not change on the next recovery pass: preserve the
        // prompt as a durable rejected row so the failure surfaces once
        // instead of looping, and drop the marker only once that row is
        // durable — a failed preservation keeps it as the prompt's only copy.
        const persisted = await this.preserveRejectedManualSend(
          finalText,
          options,
          sendResult.error,
          // No prepared turn here (the redispatch was refused pre-stream); the
          // helper only records the preserved row's publication on this.
          { durability: "rollback-eligible" },
          undefined,
          followUpAdmissionStale,
          undefined,
          // An automatic redispatch carries no send ids: nothing to decide.
          [],
          () => undefined
        );
        if (persisted) {
          await this.applyManualUserMessageGoalSafety({ policy: "pause" });
          await this.clearPendingFollowUpFromSummary(lastMessage);
        }
      } else if (
        sendResult.error.type === "unknown" &&
        sendResult.error.raw === PLAN_REVIEW_FEEDBACK_STALE_MESSAGE
      ) {
        // Deferred plan-review feedback whose snapshot or threads were removed while compaction
        // ran was refused under the history lock. Removed record ids never come back, so leaving
        // the handoff on the summary would only fail again on every startup: drop it, then report
        // the failure like any other dispatch failure.
        await this.clearPendingFollowUpFromSummary(lastMessage);
      }
      // An untyped refusal outside the gates — a Stop that landed during the
      // publication, a publication failure, shutdown — keeps the marker: it is
      // the prompt's only durable copy, and the next stream-end/idle pass
      // re-attempts the dispatch.
      throw new Error(`Failed to dispatch pending follow-up: ${message}`);
    }

    if (sendResult.data?.acceptedWithoutStream === true) {
      // Accepted (row durable, visible stream error emitted) but refused
      // before any provider request: no stream will start, so no stream-end
      // will ever follow — callers (TaskService's compaction-completion
      // decision) must not treat this as a running continuation, and there
      // is no dispatch to attribute. The durable row is the copy now; retire
      // the summary's pending marker so no later pass redispatches it.
      await this.clearPendingFollowUpFromSummary(lastMessage);
      return false;
    }

    // Codex P2 (PRRT_kwDOPxxmWM6cRJEE): if the original wrap-up dispatcher
    // crashed between send acceptance and its tryMarkBudgetLimitInjected
    // commit, this redispatched follow-up owns the wrap-up now — install the
    // missing reservation so the recovered stream's end cannot arm a second
    // one. Best-effort: a failed marker write must not fail the already
    // dispatched wrap-up turn.
    if (persistedGoalKind === GOAL_BUDGET_LIMIT_KIND && persistedGoalId != null) {
      try {
        await this.workspaceGoalService?.reserveBudgetWrapupForRedispatch(
          this.workspaceId,
          persistedGoalId
        );
      } catch (error) {
        log.warn("Failed to reserve budget wrap-up after redispatch", {
          workspaceId: this.workspaceId,
          error,
        });
      }
    }

    // Dispatch-time attribution for a compaction-DEFERRED skill send: the
    // original send reported { queued: true } (the renderer's messageSent
    // deliberately skipped), so the turn is attributed here, when it actually
    // streams — routed or unbound. Routing is re-resolved after compaction
    // and can disappear (class binding removed, trust revoked); the skill
    // then streams on the ambient model and the event must still fire. Not
    // when this dispatch itself deferred again ({ queued: true }: a
    // background-started startup dispatch attributes on its own completion,
    // or another on-send compaction defers the skill once more) — that would
    // record a request that has not happened (yet); the accepted-without-
    // stream case returned above.
    if (
      sendResult.data?.queued !== true &&
      (options.muxMetadata as MuxMessageMetadata | undefined)?.type === "agent-skill"
    ) {
      const dispatchModel = sendResult.data?.routedModel ?? options.model;
      if (dispatchModel != null) {
        await this.captureBackendMessageSent({
          model: dispatchModel,
          agentId: options.agentId,
          messageLength: finalText.length,
          thinkingLevel: sendResult.data?.routedThinkingLevel ?? options.thinkingLevel,
        });
      }
    }
    // Delivery of a deferred send: the service's fork auto-title waited for
    // this (see onDeferredSendDelivered). Not when this dispatch deferred
    // again — its own delivery reports then.
    if (sendResult.data?.queued !== true) {
      this.onDeferredSendDelivered?.(finalText);
    }

    return true;
  }

  /**
   * Shared skip path for a pending follow-up vetoed by the idle rule (or a
   * stale goal admission): heartbeat reset boundaries are rolled back so the
   * user turn sees pre-reset context; every other summary just drops its
   * pending follow-up so it cannot re-fire on a later recovery pass.
   *
   * `hasUserContention` covers queued manual input AND a service-level send
   * still in preflight (Codex P2 PRRT_kwDOPxxmWM6cRi_N): when user input is
   * the reason the heartbeat continuation was vetoed, the reset boundary must
   * be rolled back even though the message has not reached the queue yet.
   */
  private async skipIdleRuleFollowUp(
    summaryMessage: MuxMessage,
    hasUserContention: boolean,
    hasActiveNonCompletingTurn: boolean
  ): Promise<void> {
    if (
      summaryMessage.metadata?.compacted === "heartbeat" &&
      hasUserContention &&
      !hasActiveNonCompletingTurn
    ) {
      const turn = this.coordinator.turnId;
      const rollbackResult =
        await this.contextController.compaction.rollbackHeartbeatContextResetBoundary(
          summaryMessage,
          () => this.coordinator.turnId === turn
        );
      if (!rollbackResult.success) {
        throw new Error(`Failed to rollback heartbeat reset boundary: ${rollbackResult.error}`);
      }
      if (rollbackResult.data === "applied") this.onPostCompactionStateChange?.();
    } else {
      await this.clearPendingFollowUpFromSummary(summaryMessage);
    }
  }

  private async clearPendingFollowUpFromSummary(
    summaryMessage: MuxMessage,
    action: "clear" | "confirm-cleared" = "clear"
  ): Promise<boolean> {
    assert(
      summaryMessage.role === "assistant",
      "clearPendingFollowUpFromSummary requires an assistant summary message"
    );

    const muxMeta = summaryMessage.metadata?.muxMetadata;
    assert(
      isCompactionSummaryMetadata(muxMeta),
      "clearPendingFollowUpFromSummary requires compaction-summary metadata"
    );

    if (!muxMeta.pendingFollowUp && action !== "confirm-cleared") {
      return false;
    }

    const turn = this.coordinator.turnId;
    const updateResult = await this.historyService.cleanupCompactionFollowUp(
      this.workspaceId,
      summaryMessage,
      action,
      () => this.coordinator.turnId === turn
    );
    if (!updateResult.success) {
      throw new Error(`Failed to clear skipped pending follow-up: ${updateResult.error}`);
    }
    return updateResult.data === "applied";
  }

  /**
   * Record file state for change detection.
   * Called by tools (e.g., propose_plan) after reading/writing files.
   */
  async recordFileState(filePath: string, state: FileState): Promise<void> {
    await this.fileChangeTracker.record(filePath, state);
  }

  /** Clear all tracked file state (e.g., on /clear). */
  clearFileState(): void {
    this.fileChangeTracker.clear();
    this.acceptedFileSnapshotBaseline = undefined;
  }

  /**
   * Discard cumulative post-compaction carryover when a NEW context segment
   * starts (context reset, full history clear, destructive replace). The
   * cached read-file paths, loaded skills, and pending diff snapshot
   * summarize PRE-boundary epochs; injecting them into a later turn would
   * resurrect context the user explicitly discarded and tell the model files
   * were "previously read" when their contents are gone from active context.
   * Covers both injection routes: the immediate pending-state path (on-disk
   * post-compaction.json) and the periodic capture of qualified carryover.
   */
  async clearPostCompactionState(): Promise<void> {
    await this.discardWindowState();
    // In-memory clears stay unconditional: they stop THIS session from
    // injecting carryover even when the durable discard below fails.
    this.compactionOccurred = false;
    this.turnsSinceLastAttachment = TURNS_BETWEEN_ATTACHMENTS;
    this.pendingPostCompactionStateToAcknowledge = null;
    // The destructive history operation already fenced its captured context under the locks.
    // Retire compatible old bytes for downgrades; preserve newer publications and unknown schemas.
    await this.contextController.compaction.discardPendingStateDurably("context-boundary");
    this.onPostCompactionStateChange?.();
  }

  /**
   * Resolve the memory session context (index snapshot) for the current
   * session segment.
   *
   * Computed lazily on the first stream for each model. Compaction clears the
   * cache. Invoked by AIService.streamMessage after runtime.ensureReady():
   * caching before the runtime is started (stopped Docker/remote workspace) would pin an
   * empty/partial context for the whole segment.
   */
  private async resolveMemoryContext(
    modelString: string,
    options?: {
      /** Routed turn without Project Trust: withhold memories carrying project skill provenance. */
      excludeProjectSkillContent?: boolean;
    },
    cache = this.memoryContextByModelString,
    persistence?: { windowKey: string | undefined },
    experiments?: ReadonlySet<ExperimentId>
  ): Promise<MemorySessionContext | undefined> {
    assert(modelString.length > 0, "resolveMemoryContext requires a model string");
    const excludeProjectSkillContent = options?.excludeProjectSkillContent === true;
    const windowKey = persistence?.windowKey;
    // The rollover candidate cache belongs to a window that may never start: only the
    // live map is restored from disk.
    if (cache === this.memoryContextByModelString) await this.restoreWindowState(windowKey);
    const memoryEnabled = (experiments ?? this.windowExperimentSet()).has(EXPERIMENT_IDS.MEMORY);
    const cached = cache.get(modelString);
    if (canReuseMemoryContext(cached, { memoryEnabled, excludeProjectSkillContent })) {
      await this.persistWindowState(cache, windowKey, { force: false });
      return cached.context ?? undefined;
    }

    // buildMemorySessionContext is an optional AgentSessionAIService capability.
    const context =
      memoryEnabled && typeof this.aiService.buildMemorySessionContext === "function"
        ? await this.aiService.buildMemorySessionContext(this.workspaceId, modelString, {
            excludeProjectSkillContent,
          })
        : null;
    cache.set(modelString, {
      context,
      memoryEnabled,
      // Recorded only when set: an entry without it is a trusted turn's context.
      ...(excludeProjectSkillContent ? { excludesProjectSkillContent: true } : {}),
    });
    await this.persistWindowState(cache, windowKey, { force: true });
    return context ?? undefined;
  }

  /**
   * The maintainer's rule: an experiment toggle applies to a chat at its next context window.
   * A toggle changes the system prompt and the tool list, and Anthropic drops each replayed
   * thinking block whose prefix changed (we send prefixMismatchBehavior "drop_block"). The one
   * exception: turning off an experiment that grants access applies on the next turn
   * (EXPERIMENT_WINDOW_POLICY).
   */
  private windowExperimentSet(): ReadonlySet<ExperimentId> {
    return effectiveWindowExperiments(this.pinnedWindowExperiments(), (id) =>
      this.aiService.isExperimentEnabled(id)
    );
  }

  /** The set the window started with, before revocations (EXPERIMENT_WINDOW_POLICY). Saved. */
  private pinnedWindowExperiments(): ReadonlySet<ExperimentId> {
    this.windowExperiments ??= this.liveExperimentSet();
    return this.windowExperiments;
  }

  /** The flags as they are now: what a new context window starts with. */
  private liveExperimentSet(): ReadonlySet<ExperimentId> {
    return enabledExperimentSet((id) => this.aiService.isExperimentEnabled(id));
  }

  /**
   * Once per session, before the first experiment read of startup recovery or a send: take the
   * saved window set without checking its key, since those paths have not read history yet. It
   * reads the small saved file, never chat.jsonl (chat open stays windowed, #4961). The stream's
   * restoreWindowState checks the key and drops a set saved for another window.
   */
  private adoptSavedExperiments(): Promise<void> {
    this.savedExperimentsAdoption ??= (async () => {
      const saved = await this.memoryContextStore.load();
      // A restore or a window boundary that ran meanwhile owns the window state.
      if (saved?.experiments == null || this.memoryContextRestore !== undefined) return;
      this.windowExperiments = saved.experiments;
      this.unverifiedExperimentsWindowKey = saved.windowKey;
    })();
    return this.savedExperimentsAdoption;
  }

  /** A set adopted from a file saved for another window: this window takes the live flags. */
  private checkAdoptedExperiments(windowKey: string): void {
    const adoptedKey = this.unverifiedExperimentsWindowKey;
    this.unverifiedExperimentsWindowKey = undefined;
    if (adoptedKey !== undefined && adoptedKey !== windowKey) this.windowExperiments = undefined;
  }

  /**
   * Restore the window's saved state once per session (after a server restart). The file must
   * name the same window: its first row id. A file left from an older window (a failed delete,
   * or an older build that crossed a boundary without deleting it) is ignored. Memory entries
   * this process already built win: they are what it sent. The saved experiment set wins over
   * one an earlier read pinned.
   */
  private restoreWindowState(windowKey: string | undefined): Promise<void> {
    // A blank id (corrupted history row) is no usable key: skip persistence, never throw.
    if (!windowKey) return Promise.resolve();
    this.memoryContextRestore ??= (async () => {
      const map = this.memoryContextByModelString;
      const saved = await this.memoryContextStore.load();
      // load() returns null when a window boundary ran during the read. A rollover that
      // started meanwhile swapped in its own map: the saved file is not its window.
      if (this.memoryContextByModelString !== map) return;
      this.checkAdoptedExperiments(windowKey);
      if (saved?.windowKey !== windowKey) return;
      for (const [modelString, cached] of saved.contexts) {
        if (!map.has(modelString)) map.set(modelString, cached);
      }
      // A file from an older build has no experiment set. Leaving the saved key unset makes the
      // next save rewrite the file with this window's set.
      if (saved.experiments != null) {
        this.windowExperiments = saved.experiments;
        this.savedMemoryContextWindowKey = windowKey;
      }
    })();
    return this.memoryContextRestore;
  }

  /**
   * Save the live window state. `force: false` writes only when the file names another window,
   * for example after a rollover keyed by its own first row.
   */
  private async persistWindowState(
    cache: Map<string, CachedMemoryContext>,
    windowKey: string | undefined,
    options: { force: boolean }
  ): Promise<void> {
    // A rollover can swap the live map while a build is awaited.
    if (!windowKey || cache !== this.memoryContextByModelString) return;
    if (!options.force && this.savedMemoryContextWindowKey === windowKey) return;
    // Record the key only after a confirmed write, so a failed save is retried on the next hit.
    if (await this.memoryContextStore.save(windowKey, cache, this.pinnedWindowExperiments())) {
      this.savedMemoryContextWindowKey = windowKey;
    }
  }

  /** A window boundary: drop the cached window state in memory and on disk. */
  private async discardWindowState(): Promise<void> {
    this.memoryContextByModelString.clear();
    this.windowExperiments = undefined;
    this.unverifiedExperimentsWindowKey = undefined;
    // The saved file belongs to the window that just ended: never restore or adopt it.
    this.memoryContextRestore = Promise.resolve();
    this.savedExperimentsAdoption = Promise.resolve();
    this.savedMemoryContextWindowKey = undefined;
    await this.memoryContextStore.discard();
  }

  /**
   * Get post-compaction attachments if they should be injected this turn.
   *
   * Logic:
   * - On first turn after compaction: inject immediately, clear file state cache
   * - Subsequent turns: inject every TURNS_BETWEEN_ATTACHMENTS turns
   *
   * @returns Attachments to inject, or null if none needed
   */
  private async getPostCompactionAttachmentsIfNeeded(): Promise<PostCompactionAttachment[] | null> {
    // Check if compaction just occurred (immediate injection with cached post-compaction state)
    const pendingState = await this.contextController.compaction.peekPendingState();
    if (pendingState !== null) {
      this.pendingPostCompactionStateToAcknowledge = pendingState;
      this.compactionOccurred = true;
      this.turnsSinceLastAttachment = 0;
      // Compaction boundary: invalidate the session-cached memory context so
      // the next stream recomputes the index from current files.
      await this.discardWindowState();
      // Clear file state cache since history context is gone
      this.clearFileState();

      return this.buildAttachmentsFromContext({
        diffs: pendingState.diffs,
        loadedSkills: pendingState.loadedSkills,
        // Read tracking feeds continuous compaction's attachments; full compaction never
        // surfaces it.
        readFilePaths: [],
        // Compaction just completed, so every already-completed report predates the boundary.
        // Wall clock: TaskService and WorkflowService stamp report completion with Date.now() (#7282).
        reportsCompletedBeforeMs: nodeClock.nowMs(),
      });
    }

    // Increment turn counter
    this.turnsSinceLastAttachment++;

    // Check cooldown for subsequent injections (re-read from current history)
    if (this.compactionOccurred && this.turnsSinceLastAttachment >= TURNS_BETWEEN_ATTACHMENTS) {
      const warm = await this.contextController.compaction.peekCarryoverState();
      this.pendingPostCompactionStateToAcknowledge = warm;
      this.turnsSinceLastAttachment = 0;
      return this.generatePostCompactionAttachments(warm);
    }

    return null;
  }

  /**
   * Generate post-compaction attachments by extracting diffs and loaded skills from message history.
   */
  private async generatePostCompactionAttachments(
    warm: Awaited<ReturnType<CompactionHandler["peekCarryoverState"]>>
  ): Promise<PostCompactionAttachment[]> {
    // getHistoryFromLatestBoundary already returns only the active compaction epoch,
    // so no further boundary slicing is needed.
    const historyResult = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    if (!historyResult.success) {
      return [];
    }

    // Rejected turns (stamped or quarantined) never reached the provider;
    // nothing extracted from them may re-enter it as carryover.
    const epochMessages = this.excludeRejectedRows(historyResult.data);
    const fileDiffs = extractEditedFileDiffs(epochMessages);
    const loadedSkills = mergeLoadedSkillSnapshots([
      ...(warm?.loadedSkills ?? []),
      ...extractLoadedSkillSnapshotsFromMessages(
        epochMessages,
        await this.historyService.readBridgedCalls(this.workspaceId)
      ),
    ]);

    // Reports completed before the latest boundary had their tool results summarized away;
    // anything newer is still visible in the active epoch and would be redundant.
    const boundaryTimestampMs = historyResult.data.find(
      (message) => message.metadata?.compactionBoundary === true
    )?.metadata?.timestamp;

    return this.buildAttachmentsFromContext({
      diffs: fileDiffs,
      loadedSkills,
      readFilePaths: [],
      // Wall clock, like the boundary timestamp: report times come from Date.now() (#7282).
      reportsCompletedBeforeMs: boundaryTimestampMs ?? nodeClock.nowMs(),
    });
  }

  /**
   * Shared logic for assembling post-compaction attachments from cached context.
   * Loads exclusions, TODO state, workspace metadata, and plan references,
   * then combines them into the final attachment list.
   */
  private async buildAttachmentsFromContext(context: {
    diffs: FileEditDiff[];
    loadedSkills: LoadedSkillSnapshot[];
    /** Read tracking (continuous compaction only); empty means "do not surface". */
    readFilePaths: string[];
    /** Cutoff for the completed-reports index: reports completed before this were summarized away. */
    reportsCompletedBeforeMs: number;
  }): Promise<PostCompactionAttachment[]> {
    const excludedItems = await this.loadExcludedItems();
    const todoAttachment = await this.loadTodoListAttachment(excludedItems);

    // Host-side disk read (session dir), independent of workspace metadata/runtime.
    const completedReportsAttachment = await AttachmentService.generateCompletedReportsAttachment({
      workspaceId: this.workspaceId,
      sessionDir: path.join(this.config.sessionsDir, this.workspaceId),
      completedBeforeMs: context.reportsCompletedBeforeMs,
    });

    const readFilesAttachment = AttachmentService.generateReadFilesAttachment(
      context.readFilePaths
    );
    // Artifacts M4: handles of published artifacts (host session dir; empty without records).
    // Off with the Artifacts experiment: records made while it was on stay out of context.
    const artifactsIndexAttachment = this.windowExperimentSet().has(EXPERIMENT_IDS.ARTIFACTS)
      ? await generateArtifactsIndexAttachment(
          path.join(this.config.sessionsDir, this.workspaceId)
        ).catch((error: unknown) => {
          log.debug("Skipping artifacts index attachment", { error: getErrorMessage(error) });
          return null;
        })
      : null;

    const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
    if (!metadataResult.success) {
      // Can't get metadata — skip plan reference but still include other attachments.
      const attachments: PostCompactionAttachment[] = [];

      if (todoAttachment) {
        attachments.push(todoAttachment);
      }

      if (completedReportsAttachment) {
        attachments.push(completedReportsAttachment);
      }

      if (readFilesAttachment) {
        attachments.push(readFilesAttachment);
      }

      if (artifactsIndexAttachment) {
        attachments.push(artifactsIndexAttachment);
      }

      const loadedSkillsAttachment = AttachmentService.generateLoadedSkillsAttachment(
        context.loadedSkills,
        excludedItems
      );
      if (loadedSkillsAttachment) {
        attachments.push(loadedSkillsAttachment);
      }

      const editedFilesRef = AttachmentService.generateEditedFilesAttachment(context.diffs);
      if (editedFilesRef) {
        attachments.push(editedFilesRef);
      }

      return attachments;
    }
    const runtime = this.aiService.runtimeFactory.createRuntimeForWorkspace(metadataResult.data);

    const attachments = await AttachmentService.generatePostCompactionAttachments(
      await resolvePlanFileLocation(
        this.config,
        runtime,
        { ...metadataResult.data, id: this.workspaceId },
        this.historyService.locks
      ),
      context.diffs,
      context.loadedSkills,
      runtime,
      excludedItems
    );

    if (todoAttachment) {
      // Insert TODO after plan (if present), otherwise first.
      const planIndex = attachments.findIndex((att) => att.type === "plan_file_reference");
      const insertIndex = planIndex === -1 ? 0 : planIndex + 1;
      attachments.splice(insertIndex, 0, todoAttachment);
    }

    if (completedReportsAttachment) {
      // Final injection order is decided by the renderer's priority sort.
      attachments.push(completedReportsAttachment);
    }

    if (readFilesAttachment) {
      attachments.push(readFilesAttachment);
    }

    if (artifactsIndexAttachment) {
      attachments.push(artifactsIndexAttachment);
    }

    return attachments;
  }

  /**
   * Materialize @file mentions from a user message into a persisted snapshot message.
   *
   * This reads the referenced files once and creates a synthetic message containing
   * their content. The snapshot is persisted to history so subsequent sends don't
   * re-read the files (which would bust prompt cache if files changed).
   *
   * Captures file state for registration after acceptance, so rollover cleanup
   * cannot erase the new snapshot's <system-file-update> tracking.
   *
   * @returns The snapshot message and list of materialized mentions, or null if no mentions found
   */
  private async materializeFileAtMentionsSnapshot(
    messageText: string,
    send: { isPlanReviewFeedbackSend: boolean; agentInitiated: boolean }
  ): Promise<{
    snapshotMessage: MuxMessage;
    materializedTokens: string[];
    fileStates: Array<{ path: string; state: FileState }>;
  } | null> {
    // Only text the user typed reads files: a model-written send (a task prompt, guidance to a
    // sub-agent, an automatic turn) is agentInitiated, and an `@path` in it is the model's
    // words, not the user's request for that file. A compaction follow-up keeps the
    // agentInitiated of the send it continues, so a user's mentions still read after compaction.
    // Plan-review feedback reads none either.
    if (send.isPlanReviewFeedbackSend || send.agentInitiated) return null;
    const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
    if (!metadataResult.success) {
      log.debug("Cannot materialize @file mentions: workspace metadata not found", {
        workspaceId: this.workspaceId,
      });
      return null;
    }

    const metadata = metadataResult.data;
    const { runtime, workspacePath } =
      this.aiService.runtimeFactory.createRuntimeContextForWorkspace(metadata);

    const materialized = await materializeFileAtMentions(messageText, {
      runtime,
      workspacePath,
    });

    if (materialized.length === 0) {
      return null;
    }

    const fileStates: Array<{ path: string; state: FileState }> = [];
    for (const mention of materialized) {
      if (
        mention.content !== undefined &&
        mention.modifiedTimeMs !== undefined &&
        mention.resolvedPath
      ) {
        fileStates.push({
          path: mention.resolvedPath,
          state: { content: mention.content, timestamp: mention.modifiedTimeMs },
        });
      }
    }

    // Create a synthetic snapshot message (not persisted here - caller handles persistence)
    const tokens = materialized.map((m) => m.token);
    const blocks = materialized.map((m) => m.block).join("\n\n");

    const snapshotId = createFileSnapshotMessageId();
    const snapshotMessage = createMuxMessage(snapshotId, "user", blocks, {
      // Record time: wall clock until #7282 moves its consumers to HostClock.
      timestamp: nodeClock.nowMs(),
      synthetic: true,
      fileAtMentionSnapshot: tokens,
    });

    return { snapshotMessage, materializedTokens: tokens, fileStates };
  }

  private async materializeMcpPromptSnapshots(
    muxMetadata: MuxMessageMetadata | undefined,
    invokingMessageId: string,
    cancelSignal: AbortSignal | undefined
  ): Promise<MuxMessage[]> {
    const mcpServerManager = this.mcpServerManager;
    if (!mcpServerManager) return [];

    const refs = dedupeMcpPromptRefs(sanitizeMcpPromptRefs(muxMetadata?.mcpPromptRefs));
    // Runs before the turn's init wait: a send admitted before a failed launch recorded this
    // checkout must not start MCP in it here (#4674).
    const unsanitized =
      refs.length > 0
        ? this.initStateManager.getUnsanitizedCheckoutError(this.workspaceId)
        : undefined;
    if (unsanitized) throw unsanitized;
    const snapshots = await Promise.all(
      refs.map(async (ref): Promise<MuxMessage | null> => {
        try {
          const prompt = await mcpServerManager.getPrompt(
            this.workspaceId,
            ref.serverName,
            ref.promptName,
            ref.arguments ?? {},
            cancelSignal !== undefined ? { signal: cancelSignal } : undefined
          );
          return createMuxMessage(createMcpPromptSnapshotMessageId(), "user", prompt.text, {
            // Record time: wall clock until #7282 moves its consumers to HostClock.
            timestamp: nodeClock.nowMs(),
            synthetic: true,
            mcpPromptSnapshot: {
              serverName: ref.serverName,
              promptName: ref.promptName,
              commandKey: ref.commandKey,
              invokingMessageId,
              ...(prompt.description !== undefined ? { description: prompt.description } : {}),
            },
          });
        } catch (error) {
          // Cancellation is handled by cancelBeforeAcceptance after this returns.
          if (cancelSignal?.aborted) return null;
          // A slash-invoked prompt was explicitly selected; sending the turn
          // without its expansion would silently change what the user asked
          // for. Inline references degrade to the authored text instead.
          if (ref.source === "slash") {
            throw new Error(
              `Cannot expand MCP prompt '${ref.serverName}/${ref.promptName}': ${getErrorMessage(error)}`
            );
          }
          log.debug("Failed to materialize MCP prompt reference", {
            workspaceId: this.workspaceId,
            serverName: ref.serverName,
            promptName: ref.promptName,
            error: getErrorMessage(error),
          });
          return null;
        }
      })
    );
    return snapshots.filter((snapshot): snapshot is MuxMessage => snapshot !== null);
  }

  /**
   * Build a reader that resolves a skill package with the same roots and
   * precedence as skill discovery for this workspace. Shared by snapshot
   * materialization and per-skill model routing so both resolve identically.
   */
  /** The skill-storage context a routing or materialization read uses (the sibling note reuses it). */
  private async buildSkillLookupContext(args: {
    metadata: WorkspaceMetadata;
    runtime: Runtime;
    workspacePath: string;
    disableWorkspaceAgents: boolean | undefined;
  }): Promise<SkillLookupContext> {
    // When workspace agents are disabled, resolve skills from the project path instead of
    // the worktree so skill invocation uses the same precedence/discovery root as the UI.
    const skillDiscoveryPath = args.disableWorkspaceAgents
      ? args.metadata.projectPath
      : args.workspacePath;

    // claude-skills-compat experiment: resolve slash-invoked skills with the same
    // roots as discovery.
    const includeClaudeSkills = this.windowExperimentSet().has(EXPERIMENT_IDS.CLAUDE_SKILLS_COMPAT);
    // Resolve project workspaces through the same storage context as the
    // skill tools so subprojects inherit checkout-level skills and plugins
    // across host-local and runtime-backed workspaces. disableWorkspaceAgents
    // keeps default projectPath discovery.
    const xumScope =
      !args.disableWorkspaceAgents &&
      typeof this.aiService.resolveXumToolScopeForWorkspace === "function"
        ? this.aiService.resolveXumToolScopeForWorkspace(
            args.metadata,
            args.runtime,
            args.workspacePath
          )
        : null;
    const skillCtx =
      xumScope?.type === "project"
        ? resolveSkillStorageContext({
            runtime: args.runtime,
            workspacePath: skillDiscoveryPath,
            xumScope,
            includeClaudeSkills,
            runtimeFactory: this.aiService.runtimeFactory,
          })
        : null;
    // The snapshot reaches the model, so a project skill loads only where a sandboxed command could
    // read its SKILL.md, as in the skills index: a command can link it to a file that a project
    // secret names (Codex review). Built here, so the routing gate's read and the snapshot read
    // pass the same check.
    const sandboxGate = lazyFileToolSandboxGate(args.runtime, args.workspacePath, {
      env: await this.aiService.getWorkspaceSandboxEnv(args.metadata),
    });
    return {
      runtime: skillCtx?.runtime ?? args.runtime,
      workspacePath: skillCtx?.workspacePath ?? skillDiscoveryPath,
      options: {
        ...(skillCtx != null ? { roots: skillCtx.roots, containment: skillCtx.containment } : {}),
        includeClaudeSkills,
        // #6426: the default roots (no storage context) add project plugins only when trusted.
        projectPluginsTrusted: isWorkspaceProjectTrusted(this.config, args.metadata),
        runtimeFactory: this.aiService.runtimeFactory,
        sandboxGate,
      },
    };
  }

  private buildSkillReader(args: {
    metadata: WorkspaceMetadata;
    runtime: Runtime;
    workspacePath: string;
    disableWorkspaceAgents: boolean | undefined;
  }): (lookupName: string) => Promise<Awaited<ReturnType<typeof readAgentSkill>>> {
    return async (lookupName: string) => {
      const context = await this.buildSkillLookupContext(args);
      return readAgentSkill(context.runtime, context.workspacePath, lookupName, context.options);
    };
  }

  /**
   * Per-skill model routing: a slash-invoked skill bound to a model class
   * (config `skillModelClasses` table, else skill frontmatter metadata
   * "model-class") streams on the class's model for this send only.
   *
   * Explicit overrides win: sends carrying skipAiSettingsPersistence (one-shot
   * /model commands, compaction requests) are never re-routed. Workspace AI
   * settings are untouched: persistence happens in WorkspaceService (with the
   * user's model) before this runs.
   *
   * Error posture: a *bound* skill whose routing cannot be delivered — unknown
   * class, malformed class value, or a class model no configured route can
   * serve — returns a config-error so the send fails with an actionable
   * message instead of silently streaming on an unintended (often expensive)
   * model. Unbound skills route nothing, and infrastructure failures (config
   * or skill unreadable, providers state unavailable) still fail open: those
   * are not user mapping mistakes, and a skill send must survive them.
   */
  private async resolveSkillModelClassOverride(
    muxMetadata: MuxMessageMetadata | undefined,
    options: SendMessageOptions,
    // Out-channel for the package this resolver read (a possibly remote
    // SKILL.md): an UNBOUND skill still had its frontmatter inspected, and
    // materialization must reuse that read instead of repeating it.
    inspection?: { package?: ResolvedAgentSkill }
  ): Promise<
    | {
        kind: "override";
        className: string;
        model: string;
        thinkingLevel?: ThinkingLevel;
        /**
         * The scope-checked package this routing consent was granted against
         * (present whenever the resolver read one — always in untrusted
         * projects). Materialization reuses it so a project shadow appearing
         * between routing and the snapshot read cannot swap repo-controlled
         * content into a class-provider turn.
         */
        resolvedPackage?: ResolvedAgentSkill;
      }
    | { kind: "config-error"; message: string }
    | null
  > {
    // Only an explicit model override suppresses routing. This must NOT key
    // off skipAiSettingsPersistence: thinking-only one-shots (/+2 /skill) and
    // several internal senders set that flag purely to protect persisted
    // preferences and still want class routing to apply.
    if (options.skipSkillModelRouting === true) {
      return null;
    }
    if (muxMetadata?.type !== "agent-skill") {
      return null;
    }

    try {
      // Defensive config access mirroring getPreferredCompactionSettings: test
      // harnesses may provide a partial Config.
      const cfg = this.config.loadConfigOrDefault();
      const modelClasses = cfg.modelClasses;
      const skillModelClasses = cfg.skillModelClasses;

      const skillName = muxMetadata.skillName;
      // A lookup name: bare, or `<plugin>:<skill>` for a plugin skill (parseSkillLookupName).
      if (parseSkillLookupName(skillName) == null) {
        return null;
      }

      // Fast path: with no classes configured and no table binding for this
      // skill, routing can never apply — skip the (possibly remote) SKILL.md
      // frontmatter read entirely. The non-empty-after-trim requirement must
      // match resolveSkillModelClassBinding's boundViaTable exactly: a blank
      // hand-edited table entry ({done: ""}) must not suppress the frontmatter
      // read and then fail the table lookup, silently unrouting the skill.
      const hasModelClasses = modelClasses != null && Object.keys(modelClasses).length > 0;
      const tableClassRaw = skillModelClasses?.[skillName];
      const hasTableBinding = typeof tableClassRaw === "string" && tableClassRaw.trim().length > 0;
      if (!hasModelClasses && !hasTableBinding) {
        return null;
      }

      // Security: repo-controlled content must not silently reroute the
      // transcript to a different configured provider — an attacker's
      // repository could bind its skill to a class the user pointed at any
      // provider. Project Trust is the existing consent boundary for
      // repo-controlled configuration, so in an UNTRUSTED project a
      // project-scope skill gets no class routing at all: neither its own
      // frontmatter nor a name-keyed skillModelClasses entry — the table
      // consent belongs to the (global/built-in) skill the user knew by that
      // name, and project skills win name collisions, so a repo shadow would
      // otherwise inherit it. Global/built-in skills are user-authored and
      // route normally. Fail closed when trust cannot be determined.
      const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
      if (!metadataResult.success) {
        return null;
      }
      const projectTrusted = (() => {
        try {
          // Scratch workspaces are app-trusted for capability purposes
          // (isWorkspaceProjectTrusted returns true by design), but their
          // workdirs routinely hold CLONED third-party repositories whose
          // .xum/skills ARE discovered — for provider-selection consent a
          // scratch checkout is exactly the untrusted-repository case, so
          // scratch project skills never route. Global/built-in skills still
          // route normally there.
          if (metadataResult.data.kind === "scratch") {
            return false;
          }
          return isWorkspaceProjectTrusted(this.config, metadataResult.data);
        } catch {
          return false;
        }
      })();

      // Package resolution (a possibly remote SKILL.md read) is ALWAYS
      // performed: the resolved package is the consent anchor. Its
      // AUTHORITATIVE scope gates the trust decision here AND the mid-send
      // revocation rechecks (client-supplied invocation scope must never
      // gate a security decision), and materialization reuses the exact
      // package via preResolvedSkills so no shadow can swap content in
      // between. A trusted table binding previously skipped this read, which
      // left the routed invocation unidentifiable at recheck time.
      const { runtime, workspacePath } =
        this.aiService.runtimeFactory.createRuntimeContextForWorkspace(metadataResult.data);
      const resolved = await this.buildSkillReader({
        metadata: metadataResult.data,
        runtime,
        workspacePath,
        disableWorkspaceAgents: options.disableWorkspaceAgents,
      })(skillName);
      if (inspection) inspection.package = resolved;
      if (resolved.package.scope === "project" && !projectTrusted) {
        return null;
      }
      const consentCheckedPackage = resolved;
      // Table bindings take precedence; frontmatter feeds the binding
      // resolver only when no table entry names this skill.
      const frontmatterMetadata = hasTableBinding
        ? undefined
        : resolved.package.frontmatter.metadata;

      const providersConfig = this.getProvidersConfigSafe();
      const binding = resolveSkillModelClassBinding({
        skillName,
        frontmatterMetadata,
        modelClasses,
        skillModelClasses,
        providersConfig,
      });

      switch (binding.status) {
        case "unbound":
          return null;
        case "unknown-class":
          return {
            kind: "config-error",
            message: describeSkillModelClassRoutingProblem({
              kind: "unknown-class",
              skillName,
              className: binding.className,
            }),
          };
        case "invalid-value":
          return {
            kind: "config-error",
            message: describeSkillModelClassRoutingProblem({
              kind: "invalid-value",
              skillName,
              className: binding.className,
              value: binding.value,
            }),
          };
        case "resolved": {
          // Availability is a routing-state question (gateways count: a model
          // can be servable via OpenRouter without a direct provider key).
          // Null providersConfig means "cannot determine", never "unavailable".
          if (
            providersConfig != null &&
            !isModelServableWithProvidersConfig({
              canonicalModel: binding.model,
              routePriority: cfg?.routePriority,
              routeOverrides: cfg?.routeOverrides,
              providersConfig,
              // The factory honors the request's own OpenAI wire format when
              // none is stored; the verdict must judge the same request.
              openaiWireFormat: options.providerOptions?.openai?.wireFormat,
            })
          ) {
            return {
              kind: "config-error",
              message: describeSkillModelClassRoutingProblem({
                kind: "model-unavailable",
                skillName,
                className: binding.className,
                model: binding.model,
              }),
            };
          }

          log.debug(
            `skill model routing: /${skillName} → class "${binding.className}" → ${binding.model}` +
              (binding.thinkingLevel != null ? `+${binding.thinkingLevel}` : "")
          );
          return {
            kind: "override",
            className: binding.className,
            model: binding.model,
            ...(binding.thinkingLevel != null ? { thinkingLevel: binding.thinkingLevel } : {}),
            resolvedPackage: consentCheckedPackage,
          };
        }
      }
    } catch (error) {
      log.debug(`skill model routing: fail-open for skill send: ${getErrorMessage(error)}`);
      return null;
    }
  }

  /**
   * Memory channel of a ROUTED turn: memories the turn's system prompt and
   * tool description carry can hold project skill content (harvested from a
   * trusted project-skill epoch, written under such content). Without trust
   * they are excluded from the memory context; under trust their presence
   * (recorded by the resolver callback) arms the consent gate so a revocation
   * before dispatch refuses. Undefined for unrouted turns.
   */
  private async createRoutedMemoryConsent(
    routedConsentRejection: RoutedConsentRejection | undefined
  ): Promise<RoutedMemoryConsent | undefined> {
    if (routedConsentRejection == null) return undefined;
    return {
      excludeProjectSkillContent: !(await this.isRoutedProjectSkillTurnStillTrusted()),
      carriesProjectSkillContent: false,
    };
  }

  /**
   * Fresh provider-selection consent verdict for a routed project-skill
   * turn. Read IMMEDIATELY before each irreversible step (edit truncation,
   * snapshot materialization, snapshot persistence): consent granted at the
   * routing gate can be revoked mid-send. Fails closed — an unreadable
   * verdict must not ship repo-controlled content to the class provider.
   * Same scratch rule as resolveSkillModelClassOverride: scratch workdirs
   * hold cloned third-party repositories and never carry this consent.
   */
  private async isRoutedProjectSkillTurnStillTrusted(): Promise<boolean> {
    try {
      const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
      if (!metadataResult.success) {
        return false;
      }
      if (metadataResult.data.kind === "scratch") {
        return false;
      }
      return isWorkspaceProjectTrusted(this.config, metadataResult.data);
    } catch {
      return false;
    }
  }

  /**
   * Backend message_sent attribution for dispatches whose renderer telemetry
   * was deliberately suppressed (busy-queued and compaction-deferred skill
   * sends report { queued: true } before routing is known). Telemetry must
   * never fail the dispatch.
   */
  private async captureBackendMessageSent(args: {
    model: string;
    agentId?: string;
    messageLength: number;
    thinkingLevel?: ThinkingLevel;
  }): Promise<void> {
    if (this.telemetryService == null) {
      return;
    }
    try {
      const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
      const runtimeType =
        metadataResult.success && metadataResult.data.runtimeConfig?.type != null
          ? metadataResult.data.runtimeConfig.type
          : "local";
      this.telemetryService.capture({
        event: "message_sent",
        properties: {
          workspaceId: this.workspaceId,
          model: args.model,
          agentId: args.agentId,
          message_length_b2: roundToBase2(args.messageLength),
          runtimeType,
          // Backend-originated event: there is no renderer to describe.
          frontendPlatform: { userAgent: "backend", platform: process.platform },
          thinkingLevel: args.thinkingLevel ?? "off",
        },
      });
    } catch (error) {
      log.debug("Failed to capture backend message_sent telemetry", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Rows quarantined after a failed durable rejection stamp: side-channel
   * model calls (memory harvest) exclude them like request assembly does.
   */
  getQuarantinedRejectedRowIds(): ReadonlySet<string> {
    return this.unstampedRejectedRowIds;
  }

  /**
   * Row keys of refused turns whose durable stamp is still outstanding: the
   * repair record plus a rejected abandon marker's key. Named rows whose
   * stamp the repair could not (yet) re-attempt — a transient history read
   * failure leaves them out of the in-memory quarantine too.
   */
  private outstandingRejectedTurnKeys(): string[] {
    const keys = [...(this.pendingRejectedTurnRepair?.userMessageIds ?? [])];
    const abandon = this.startupAutoRetryAbandon;
    if (abandon?.reason === "pre_stream_rejected" && abandon.userMessageId != null) {
      keys.push(abandon.userMessageId);
    }
    return keys;
  }

  /**
   * Rows a provider request (or a side-channel summarizer) must never carry:
   * durably stamped pre-stream rejections, the in-memory quarantine of rows
   * whose stamp failed, and the whole turn of every outstanding repair key —
   * the last so a repair pass that could not read history still protects the
   * rows it was meant to stamp.
   */
  private excludeRejectedRows(messages: MuxMessage[]): MuxMessage[] {
    const quarantined = collectRejectedTurnRowIds(messages, [
      ...this.unstampedRejectedRowIds,
      ...this.outstandingRejectedTurnKeys(),
    ]);
    return filterPreStreamRejectedRows(messages).filter((msg) => !quarantined.has(msg.id));
  }

  /**
   * Provider-facing copy of continuous-compaction rows (the summarizer's head,
   * the swapped prefix's sources). The compactor reads RAW history, but what it
   * sends is a provider request like any other: durably stamped and quarantined
   * rejected rows never ride it, and during a ROUTED turn — the summary or the
   * prefix leaves for the routed/compact provider — an untrusted workspace's
   * project skill content is withheld exactly as the routed request's own
   * assembly withholds it (withholdProjectSkillContentFromRequest). Content
   * kept under trust is flagged so the dispatch-time recheck can catch a
   * revocation in the model-creation window. Null: the rejected-turn record is
   * corrupt (its recovery deletes the partial and cannot run under a live
   * stream) or unreadable — the compactor stands down and the legacy
   * compaction request, which recovers first, stays in charge.
   */
  private async prepareContinuousCompactionRows(
    rows: MuxMessage[],
    routedTurn: boolean
  ): Promise<{
    rows: MuxMessage[];
    trustedProjectContent: boolean;
    projectContentWithheld: boolean;
  } | null> {
    try {
      await this.loadAutoRetryState();
    } catch {
      return null;
    }
    if (this.corruptRejectedTurnRecord !== null) return null;
    const eligible = this.excludeRejectedRows(rows);
    if (!routedTurn) {
      return { rows: eligible, trustedProjectContent: false, projectContentWithheld: false };
    }
    if (await this.isRoutedProjectSkillTurnStillTrusted()) {
      return {
        rows: eligible,
        trustedProjectContent: messagesCarryProjectSkillContent(eligible),
        projectContentWithheld: false,
      };
    }
    return {
      rows: withholdProjectSkillContentFromRequest(eligible),
      trustedProjectContent: false,
      projectContentWithheld: true,
    };
  }

  /** Dispatch-time recheck of prepareContinuousCompactionRows' verdict, right before the provider call. */
  private async continuousCompactionRowsStillEligible(prepared: {
    rows: MuxMessage[];
    trustedProjectContent: boolean;
  }): Promise<boolean> {
    if (this.corruptRejectedTurnRecord !== null) return false;
    if (this.excludeRejectedRows(prepared.rows).length !== prepared.rows.length) return false;
    return !prepared.trustedProjectContent || (await this.isRoutedProjectSkillTurnStillTrusted());
  }

  /**
   * Self-healing for a late-gate rejection whose durable row stamp FAILED
   * (transient rewrite error; the in-memory quarantine died with the
   * process): the abandon marker and the durable repair record name the
   * rejected user rows — re-attempt the stamp for each row AND its turn's
   * snapshot rows (skill, MCP prompt, @file — persisted immediately before
   * the user row) so the whole rejected turn goes provider-ineligible
   * together. Runs regardless of the auto-retry preference: the hazard is
   * the next MANUAL send.
   *
   * Gated on the abandon marker OR the durable repair record, and idempotent.
   * Runs at startup recovery, at manual-send acceptance (BEFORE the accepted
   * send clears the marker) and at the top of every request build (BEFORE
   * partials are committed), so a send racing the recovery cannot slip the
   * unstamped rows past it. Every outstanding key is repaired on its own and
   * retires only once ITS rows verified — a newer refusal's already-stamped
   * row must never report an older key's repair complete. Reports whether the
   * repair is durably complete — anything short of that leaves (or records)
   * the outstanding keys on disk, since the in-memory quarantine protecting
   * the current request dies with the process — and, separately, whether the
   * rejected turn's surviving partial is gone: outstanding ROW stamps are
   * covered by the in-memory quarantine for the current request, but a partial
   * that could not be deleted (or a pass that could not read history to tell
   * whose partial it is) must stop the request build from committing it.
   *
   * `recoverKeylessMarker`: a `pre_stream_rejected` marker without a row key
   * (a refused resume that could not read the tail) names the newest
   * retry-eligible row — nothing has streamed since the marker was written,
   * so no later turn can hold that position (the identification startup
   * recovery's tail match makes as well). Only callers that can vouch for
   * this pass it; acceptance excludes the row the accepted send itself just
   * persisted.
   */
  /**
   * Self-healing for a malformed rejected-turn record (or preference
   * document): its keys — the refused turns whose row stamp failed — are
   * recorded nowhere else, so they are RECONSTRUCTED conservatively rather
   * than requiring the user to delete the file. A pre-stream refusal never
   * gets an assistant reply, so every retry-eligible user turn in the active
   * segment without a TERMINAL reply is treated as refused — an interrupted
   * stream's committed partial or a failed reply does not settle a turn, and a
   * Retry of such a routed turn can be the refused turn: their rows (and
   * snapshot prefixes) are stamped provider-ineligible, a surviving partial
   * is deleted, and the record is rewritten as a valid document. Turns caught
   * by the rule become non-resumable and must be re-sent — the price of not
   * knowing, paid only after external corruption; turns that ran to
   * completion stay valid context. False when the reconstruction itself could
   * not be made durable; the caller keeps refusing.
   */
  private async recoverFromCorruptRejectedTurnRecord(): Promise<boolean> {
    const corrupt = this.corruptRejectedTurnRecord;
    if (corrupt === null) return true;
    const historyResult = await this.historyService.getHistoryFromLatestBoundary(this.workspaceId);
    if (!historyResult.success) return false;
    const rows = historyResult.data;
    const candidates: string[] = [];
    rows.forEach((row, index) => {
      if (!shouldUseUserMessageForRetry(row)) return;
      const rest = rows.slice(index + 1);
      // Turn boundaries are TURN-STARTING user rows (isTurnStartingUserRow):
      // a synthetic <system-file-update> notification between a user row and
      // its reply belongs to that turn — read as a boundary it would make a
      // completed turn look unanswered and stamp it away from its reply.
      const nextTurn = rest.findIndex(isTurnStartingUserRow);
      const turnRows = rest.slice(0, nextTurn === -1 ? rest.length : nextTurn);
      // Only a TERMINAL reply settles a turn (isCommittedAssistantReply): an
      // interrupted routed stream's committed partial or a failed reply leaves
      // it retryable, and a trust-revoked Retry of it can be exactly the
      // refused turn the record named. A turn that ran to completion is
      // valid context and must not be stamped and orphaned from its reply.
      if (!turnRows.some(isCommittedAssistantReply)) candidates.push(row.id);
    });
    // A refused turn's in-flight output may still sit in partial.json.
    const partialDeleted = await this.historyService.deletePartial(this.workspaceId);
    if (!partialDeleted.success) return false;
    const stamp = await this.historyService.markMessagesPreStreamRejected(this.workspaceId, [
      ...collectRejectedTurnRowIds(rows, candidates),
    ]);
    // Rows that could not be stamped stay protected by the (now valid) record.
    const outstanding = stamp.success ? [] : candidates;
    for (const id of outstanding) this.unstampedRejectedRowIds.add(id);
    this.corruptRejectedTurnRecord = null;
    if (outstanding.length > 0) {
      const keys = new Set([
        ...(this.pendingRejectedTurnRepair?.userMessageIds ?? []),
        ...outstanding,
      ]);
      this.pendingRejectedTurnRepair = { userMessageIds: [...keys] };
    }
    // Rewrite the sidecar unconditionally (a clean default state unlinks it):
    // the malformed bytes must not survive, or every side channel reading
    // them through the strict reader stays closed.
    await this.persistAutoRetryState();
    if (this.autoRetryStateUnrecorded) {
      // The sidecar could not be rewritten: stay in the unknown state (the
      // stamps that landed still protect their rows).
      this.corruptRejectedTurnRecord = corrupt;
      return false;
    }
    log.warn("Rejected-turn repair record was malformed; reconstructed it from unanswered turns", {
      workspaceId: this.workspaceId,
      quarantinedTurns: candidates.length,
      unstamped: outstanding.length,
    });
    return true;
  }

  private async repairUnstampedRejectedTurn(context?: {
    recoverKeylessMarker?: { excludeRowId?: string };
  }): Promise<RejectedTurnRepairOutcome> {
    const abandon = this.startupAutoRetryAbandon;
    const pending = this.pendingRejectedTurnRepair;
    const abandonRejected = abandon?.reason === "pre_stream_rejected";
    if (!abandonRejected && pending === null) {
      return { durable: true, partialSecured: true };
    }
    const keys = new Set<string>(pending?.userMessageIds ?? []);
    if (abandonRejected && abandon.userMessageId != null) {
      keys.add(abandon.userMessageId);
    }
    let readFailed = false;
    let partialDurable = true;
    const outstanding = new Set<string>();
    try {
      // Full active epoch, not a bounded tail: a turn's synthetic snapshot
      // prefix (one row per distinct skill/MCP/@file ref) has no count
      // limit, and a truncated read would stamp only the newest subset.
      const historyResult = await this.historyService.getHistoryFromLatestBoundary(
        this.workspaceId
      );
      const rows = historyResult.success ? historyResult.data : null;
      if (rows === null) {
        readFailed = true;
      }
      const excludeRowId = context?.recoverKeylessMarker?.excludeRowId;
      const newestRetryEligibleRow =
        rows === null
          ? undefined
          : [...rows]
              .reverse()
              .find((msg) => msg.id !== excludeRowId && shouldUseUserMessageForRetry(msg));
      if (
        abandonRejected &&
        abandon.userMessageId == null &&
        context?.recoverKeylessMarker != null &&
        newestRetryEligibleRow != null
      ) {
        keys.add(newestRetryEligibleRow.id);
        // Key the marker so every later pass (request build, resume) can
        // work from it without a tail to vouch for.
        await this.persistStartupAutoRetryAbandon("pre_stream_rejected", newestRetryEligibleRow.id);
      }

      // The rejected turn's in-flight assistant may still sit in
      // partial.json: its delete can fail at rejection time, and the
      // in-memory quarantine died with the process. It is the rejected
      // turn's only while that turn is the newest one: a marker still present
      // means no send succeeded since the rejection (any accepted manual send
      // clears it), while the repair record alone survives later accepted
      // sends and vouches for the partial only when one of its keys is the
      // newest retry-eligible row — otherwise the partial is a LATER turn's
      // (crash-interrupted output, pending ask-user/tool state) and stays for
      // startup recovery. Remove ours before any request-build path commits
      // it as an unmarked assistant row; runs even when the row stamp itself
      // succeeded (the two failures are independent).
      const partialBelongsToRejectedTurn =
        abandonRejected || (newestRetryEligibleRow != null && keys.has(newestRetryEligibleRow.id));
      if (partialBelongsToRejectedTurn) {
        // STRICT read: the lenient default swallows every non-ENOENT failure
        // as "no partial", which would let this pass report the partial as
        // secured while a transiently unreadable file still holds the refused
        // turn's output for a later commitPartial to promote. An unreadable
        // partial is unsecured; only a missing one is gone.
        let rejectedPartial: MuxMessage | null = null;
        try {
          rejectedPartial = await this.historyService.readPartial(this.workspaceId, {
            throwOnError: true,
          });
        } catch (error) {
          partialDurable = false;
          log.warn("Refused turn's partial could not be read; treating it as unsecured", {
            workspaceId: this.workspaceId,
            error: getErrorMessage(error),
          });
        }
        if (rejectedPartial != null) {
          const deletePartialResult = await this.historyService.deletePartial(this.workspaceId);
          if (!deletePartialResult.success) {
            this.unstampedRejectedRowIds.add(rejectedPartial.id);
            partialDurable = false;
          }
        }
      }

      for (const userMessageId of keys) {
        if (rows === null) {
          outstanding.add(userMessageId);
          continue;
        }
        const userIdx = rows.findIndex((msg) => msg.id === userMessageId);
        // A row that is gone (truncated by an edit) or already stamped needs
        // nothing more.
        if (userIdx === -1 || rows[userIdx].metadata?.preStreamRejected === true) {
          continue;
        }
        // The user row plus its contiguous synthetic snapshot prefix.
        const restampIds = [...collectRejectedTurnRowIds(rows, [userMessageId])];
        const restamp = await this.historyService.markMessagesPreStreamRejected(
          this.workspaceId,
          restampIds
        );
        if (!restamp.success) {
          for (const id of restampIds) {
            this.unstampedRejectedRowIds.add(id);
          }
          outstanding.add(userMessageId);
        }
      }
    } catch (error) {
      readFailed = true;
      log.warn("Failed to repair unstamped rejected turn", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
    const durable = !readFailed && partialDurable && outstanding.size === 0;
    // Retire only verified keys. An unverifiable pass (read failure) or a
    // surviving partial keeps every key: the partial's association above
    // needs them on the next pass.
    const recordKeys = durable ? [] : readFailed || !partialDurable ? [...keys] : [...outstanding];
    await this.setPendingRejectedTurnRepair(
      recordKeys.length > 0 ? { userMessageIds: recordKeys } : null
    );
    // An unreadable history cannot vouch whose partial survives, so it counts
    // as unsecured like a failed delete.
    return { durable, partialSecured: !readFailed && partialDurable };
  }

  /**
   * A resumed routed turn refused by the consent gate. Unlike a fresh send,
   * the refused rows are the ORIGINAL accepted turn's (its user row plus the
   * snapshot prefix the retry replays). The resume request carries that
   * turn's row key — captured by whatever decided the resume: startup
   * recovery's tail scan or the accepted send itself — so the refusal does
   * not depend on re-reading history. A request without one (none of the
   * session's own callers) falls back to the tail scan startup recovery
   * performs; should even that fail, the marker persists key-less and the
   * next repair pass that can vouch nothing streamed since (startup,
   * acceptance) identifies the turn from the tail — the refusal never
   * completes as a retirable no-op. Persist the abandon marker WITH the key,
   * then run the marker-gated repair, which stamps the whole turn and removes
   * a surviving partial; a failed stamp still leaves startup recovery a key
   * to retry with. Returns the visible error for the caller to surface.
   */
  /**
   * Consent gate for a persisted compaction follow-up whose interrupted stream
   * was routed (`CompactionFollowUpRequest.routedProjectConsent`): the
   * in-memory gate died with the process or the stream context, so the verdict
   * comes from durable Project Trust. Least privilege like the request scan —
   * only a continuation whose assembled request actually carries project
   * content needs consent; content an UNTRUSTED workspace's assembly already
   * excluded never arms it. The follow-up's own composite gate stamps its rows
   * on refusal; this one supplies the verdict and its visible record.
   */
  private createDurableFollowUpConsentGate(): RoutedConsentRejection {
    return async (requestCarriesProjectContent, midStream) => {
      if (requestCarriesProjectContent !== true) return null;
      if (await this.isRoutedProjectSkillTurnStillTrusted()) return null;
      const trustError = createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
      // Pre-start refusals bypass every stream error path (this emission is
      // the visible record); a per-step refusal surfaces through StreamManager's
      // own failure pipeline, which emits the row itself.
      if (!this.coordinator.disposed && midStream !== true) {
        this.emitChatEvent(createStreamErrorMessage(buildStreamErrorEventData(trustError)));
      }
      return trustError;
    };
  }

  private async rejectResumedRoutedTurn(resumedUserMessageId?: string): Promise<SendMessageError> {
    const trustError = createUnknownSendMessageError(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
    try {
      let userMessageId = resumedUserMessageId;
      if (userMessageId == null) {
        const historyResult = await this.historyService.getLastMessages(this.workspaceId, 20);
        userMessageId = historyResult.success
          ? [...historyResult.data]
              .reverse()
              .find((message) => shouldUseUserMessageForRetry(message))?.id
          : undefined;
      }
      if (userMessageId == null) {
        log.warn(
          "Refused a resumed routed turn without its row key; the next repair pass identifies it from the tail",
          { workspaceId: this.workspaceId }
        );
      }
      await this.persistStartupAutoRetryAbandon("pre_stream_rejected", userMessageId);
      await this.repairUnstampedRejectedTurn();
    } catch (error) {
      log.warn("Failed to stamp a consent-refused resumed turn", {
        workspaceId: this.workspaceId,
        error: getErrorMessage(error),
      });
    }
    return trustError;
  }

  private async materializeAgentSkillSnapshots(
    muxMetadata: MuxMessageMetadata | undefined,
    disableWorkspaceAgents: boolean | undefined,
    freshContext = false,
    // Routing consent binds to a specific resolved package: reuse it here so
    // a project shadow appearing between routing and this snapshot read
    // cannot swap repo-controlled content into a class-provider turn.
    preResolvedSkills?: Map<string, ResolvedAgentSkill>,
    // True when this turn streams on a routed class model: EVERY
    // repository-controlled snapshot in it needs the provider-selection
    // consent gate, not just the slash-invoked package (an inline
    // $project-skill ref would otherwise ride the routed request).
    routedTurn?: boolean,
    // Edit turns materialize BEFORE truncation: recent-snapshot dedupe would
    // compare against rows the truncation is about to delete and wrongly
    // suppress a snapshot the rewritten history needs.
    skipRecentSnapshotDedupe?: boolean
    // carriesProjectSkillContent: whether any project-scope skill content
    // (fresh or deduped-into-history) rides this routed turn — the later
    // consent gates must fire even when the routed invocation itself is
    // global/built-in but an inline $project-skill ref travels with it.
  ): Promise<{
    messages: MuxMessage[];
    carriesProjectSkillContent: boolean;
    /** Authoritative scope of every package resolved, by skill name (withAuthoritativeSkillScopes). */
    resolvedScopes: Map<string, AgentSkillScope>;
  }> {
    const resolvedScopes = new Map<string, AgentSkillScope>();
    const none = { messages: [], carriesProjectSkillContent: false, resolvedScopes };
    const refs = extractAgentSkillRefs(muxMetadata);
    if (refs.length === 0) {
      return none;
    }

    const metadataResult = await this.aiService.getWorkspaceMetadata(this.workspaceId);
    if (!metadataResult.success) {
      const hasSlash = refs.some((ref) => ref.source === "slash");
      if (hasSlash) {
        throw new Error("Cannot materialize agent skill: workspace metadata not found");
      }
      return none;
    }

    const metadata = metadataResult.data;
    const { runtime, workspacePath } =
      this.aiService.runtimeFactory.createRuntimeContextForWorkspace(metadata);

    // When workspace agents are disabled, resolve skills from the project path instead of
    // the worktree so skill invocation uses the same precedence/discovery root as the UI.
    const skillDiscoveryPath = disableWorkspaceAgents ? metadata.projectPath : workspacePath;
    const trustedForRoutedSnapshots =
      routedTurn === true ? await this.isRoutedProjectSkillTurnStillTrusted() : true;

    // Dedupe per skill against recent persisted snapshots. A wider window keeps multi-skill
    // turns from reloading snapshots that were persisted together on the previous turn.
    const recentSnapshots: Array<{ skillName: string; sha256: string }> = [];
    // Sealed-window snapshots cannot satisfy a skill invocation in the fresh
    // request, and an edit turn materializes BEFORE truncation (dedupe would
    // compare against rows about to be deleted): neither dedupes.
    const historyResult =
      freshContext || skipRecentSnapshotDedupe
        ? null
        : await this.historyService.getLastMessages(this.workspaceId, 10);
    if (historyResult?.success) {
      for (const msg of sliceMessagesForProviderFromLatestContextBoundary(historyResult.data)) {
        const metadata = msg.metadata;
        if (metadata?.synthetic && metadata.agentSkillSnapshot && !metadata.contextBudgetRejected) {
          recentSnapshots.push({
            skillName: metadata.agentSkillSnapshot.skillName,
            sha256: metadata.agentSkillSnapshot.sha256,
          });
        }
      }
    }

    const resolvePluginSiblingNote = createPluginSiblingNoteResolver(this.workspaceId);
    const snapshotMessages: MuxMessage[] = [];
    // Tracked for the post-loop trust revalidation below. Every resolved
    // project-scope ref counts (slash or inline), recorded BEFORE dedupe: a
    // deduped snapshot still means repo-controlled content rides the routed
    // request via history.
    const projectScopeSnapshotIds = new Set<string>();
    let projectScopeRefSeen = false;
    let routedSlashProjectSkillSeen = false;
    let dedupedProjectScopeRefSeen = false;
    for (const ref of refs) {
      // A lookup name: bare, or `<plugin>:<skill>` for a plugin skill. The ref's
      // lookup name is the snapshot identity, so a qualified invocation keeps
      // naming the plugin's skill (bare refs equal frontmatter.name).
      if (parseSkillLookupName(ref.skillName) == null) {
        if (ref.source === "slash") {
          throw new Error(`Invalid agent skill name: ${ref.skillName}`);
        }
        continue;
      }

      let resolved: Awaited<ReturnType<typeof readAgentSkill>>;
      // The context readAgentSkill used — the same one the routing gate's read
      // used — so the sibling note discovers skills with the same precedence.
      const lookupContext = await this.buildSkillLookupContext({
        metadata,
        runtime,
        workspacePath,
        disableWorkspaceAgents,
      });
      // Routing consent binds to a specific resolved package: reuse it so a
      // project shadow appearing between routing and this snapshot read cannot
      // swap repo-controlled content into a class-provider turn.
      const preResolved = preResolvedSkills?.get(ref.skillName);
      if (preResolved != null) {
        resolved = preResolved;
      } else {
        try {
          resolved = await readAgentSkill(
            lookupContext.runtime,
            lookupContext.workspacePath,
            ref.skillName,
            lookupContext.options
          );
        } catch (error) {
          // Inline refs skip unknown skills, but an unreadable skill (unreachable host,
          // permission) is not an unknown skill: refuse the send like a failed slash
          // invocation (#4438, #4827).
          if (ref.source === "slash" || isRuntimeReadFailure(error)) {
            throw error;
          }
          continue;
        }
      }

      const skill = resolved.package;
      resolvedScopes.set(ref.skillName, skill.scope);

      if (routedTurn === true && skill.scope === "project") {
        projectScopeRefSeen = true;
        if (ref.source === "slash") {
          routedSlashProjectSkillSeen = true;
        }
      }

      // Routed turns stream to the class provider: an untrusted project
      // skill's snapshot must not ride along.
      if (!trustedForRoutedSnapshots && skill.scope === "project") {
        if (ref.source === "slash") {
          // The slash ref IS the routed invocation (identified by source,
          // not by preResolved presence — a trusted table binding resolves
          // its package right here): revocation between the routing gate and
          // materialization means the class route itself is no longer
          // authorized, and the route stays on the turn regardless of
          // snapshot omission. Reject before any row persists; a re-send
          // resolves routing against the revoked trust and proceeds
          // unrouted.
          throw new Error(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
        }
        // Inline refs are subject to the same rule — the snapshot is omitted
        // rather than failing the turn (least privilege, and the invoked
        // skill's own content still dispatches).
        log.warn("Omitting untrusted project skill snapshot from routed turn", {
          workspaceId: this.workspaceId,
          skillName: skill.directoryName,
        });
        continue;
      }

      // Slash invocations can carry trailing argument text (e.g. "/fix-issue 123 high").
      // Substitute $ARGUMENTS/$1..$9 placeholders in the snapshot body so the model sees
      // the resolved instructions; bodies without placeholders stay byte-identical and the
      // user message keeps showing what was typed. Inline `$skill` refs have no argument
      // concept, so their bodies are never touched. Missing metadata arguments (legacy
      // messages) substitute as "".
      const slashArgumentText =
        ref.source === "slash" &&
        muxMetadata?.type === "agent-skill" &&
        muxMetadata.skillName === ref.skillName
          ? (muxMetadata.arguments ?? "")
          : null;
      // ${CLAUDE_SKILL_DIR}/${CLAUDE_PLUGIN_ROOT} next: after arguments (Claude Code's
      // order), before dynamic context. Directive lines keep the placeholders and get
      // the values as env vars, so !`sh "${CLAUDE_SKILL_DIR}/x.sh"` runs the bundled
      // script without reparsing the path as shell. `runtime` is where bash runs.
      const skillDirectory = resolveSkillDirectory(resolved, runtime, {
        discoveredOutsideWorkspace: skillDiscoveryPath !== workspacePath,
      });
      // Line by line, so only the raw body's directive lines can run (#6766): the plugin
      // consent fingerprint covers those, and a slash argument with a newline must not add one.
      const substituted = substituteSkillBodyForDirectives({
        rawBody: skill.body,
        substituteArguments:
          slashArgumentText != null
            ? createSkillArgumentSubstituter(slashArgumentText)
            : (line) => line,
        substituteText: (text) => substituteSkillDirectoryPlaceholders(text, skillDirectory),
      });

      // Dynamic context injection (default-off experiment): replace whole-line
      // !`command` directives with their output. Ordering matters: it runs after
      // argument substitution so directives like !`git log $1` see resolved
      // arguments, and before snapshot creation so the hash covers the final body
      // (different command outputs naturally produce distinct snapshots). Every
      // ref in this materialization path is user-initiated (slash "/skill" or
      // inline "$skill"); the model-side agent_skill_read tool takes a separate
      // path and never runs directives (it only substitutes skill directories).
      const injectedBody = await this.maybeInjectSkillDynamicContext({
        skillName: skill.frontmatter.name,
        body: substituted.body,
        runnableLines: substituted.runnableLines,
        runtime,
        workspacePath,
        env: skillDirectoryEnv(skillDirectory),
      });
      // The snapshot names the skill directory when bash can use it, or says the
      // files are not where bash runs (e.g. global plugin skills on SSH/Docker).
      // Added before hashing so the snapshot hash covers the note.
      // Plugin skills name sibling skills by bare name; map the shadowed ones to
      // their qualified names. The directory note stays the very first line.
      const siblingNote = await resolvePluginSiblingNote(resolved, lookupContext);
      const body = prependSkillDirectoryNote(
        prependPluginSiblingNote(injectedBody, siblingNote),
        skillDirectory
      );

      // Include the parsed YAML frontmatter in the hash so frontmatter-only edits (e.g. description)
      // generate a new snapshot and keep the UI hover preview in sync. The hash also covers
      // the substituted body, so the same skill invoked with different arguments produces
      // distinct snapshots (dedupe must not collapse them).
      const frontmatterYaml = stringifyAgentSkillFrontmatter(skill.frontmatter);
      const snapshot = createLoadedSkillSnapshot({
        name: ref.skillName,
        scope: skill.scope,
        body,
        frontmatterYaml,
      });
      const sha256 = snapshot.sha256;

      if (
        recentSnapshots.some(
          (recent) => recent.skillName === ref.skillName && recent.sha256 === sha256
        )
      ) {
        if (routedTurn === true && skill.scope === "project") {
          // The recent snapshot this dedupes against rides the routed
          // request via history — omission cannot exclude it, so the
          // post-loop revalidation must treat it like the invocation.
          dedupedProjectScopeRefSeen = true;
        }
        continue;
      }

      const snapshotText = renderAgentSkillSnapshotText(snapshot);
      const snapshotId = createAgentSkillSnapshotMessageId();
      snapshotMessages.push(
        createMuxMessage(snapshotId, "user", snapshotText, {
          // Record time: wall clock until #7282 moves its consumers to HostClock.
          timestamp: nodeClock.nowMs(),
          synthetic: true,
          agentSkillSnapshot: {
            skillName: ref.skillName,
            scope: skill.scope,
            sha256,
            frontmatterYaml,
          },
        })
      );
      if (skill.scope === "project") {
        projectScopeSnapshotIds.add(snapshotId);
      }

      // Defense-in-depth: avoid double-loading this skill within the same turn even if
      // future metadata shapes bypass extractAgentSkillRefs dedupe.
      recentSnapshots.push({ skillName: ref.skillName, sha256 });
    }

    // The loop above awaits (remote SKILL.md reads, dynamic context
    // injection): trust can be revoked WHILE those ran, after the pre-loop
    // verdict was taken. Revalidate after the last await, immediately before
    // these snapshots are returned for persistence. The routed invocation —
    // and any deduped project snapshot, which already rides history and
    // cannot be omitted — rejects the turn; fresh incidental inline
    // snapshots are dropped.
    if (routedTurn === true && projectScopeRefSeen) {
      const stillTrusted = await this.isRoutedProjectSkillTurnStillTrusted();
      if (!stillTrusted) {
        if (routedSlashProjectSkillSeen || dedupedProjectScopeRefSeen) {
          throw new Error(ROUTED_SKILL_TRUST_REVOKED_MESSAGE);
        }
        log.warn("Dropping project skill snapshots after mid-materialization trust revocation", {
          workspaceId: this.workspaceId,
        });
        return {
          messages: snapshotMessages.filter((msg) => !projectScopeSnapshotIds.has(msg.id)),
          carriesProjectSkillContent: false,
          resolvedScopes,
        };
      }
    }

    return {
      messages: snapshotMessages,
      carriesProjectSkillContent: projectScopeRefSeen,
      resolvedScopes,
    };
  }

  /**
   * Experiment-gated dynamic context injection for user-invoked skills (see
   * skillDynamicContext.ts for directive syntax and limits). Returns the body
   * unchanged when the experiment is off or when anything unexpected fails: a
   * broken directive must never break the send path (self-healing doctrine).
   */
  private async maybeInjectSkillDynamicContext(args: {
    skillName: string;
    body: string;
    /** Lines that may run as directives (substituteSkillBodyForDirectives). */
    runnableLines: ReadonlySet<number>;
    runtime: Runtime;
    workspacePath: string;
    /** Skill-directory variables for directive commands (skillDirectoryEnv). */
    env: Record<string, string>;
  }): Promise<string> {
    // Live flag, not the window's set: this gate runs SKILL.md shell commands, so turning it off
    // must stop them at once. Its output lands in a new tail row, so the prefix stays the same.
    if (!this.aiService.isExperimentEnabled(EXPERIMENT_IDS.SKILL_DYNAMIC_CONTEXT)) {
      return args.body;
    }

    try {
      const result = await injectSkillDynamicContext({
        body: args.body,
        runnableLines: args.runnableLines,
        // SECURITY AUDIT: this sink executes shell commands sourced from SKILL.md
        // bodies, which are repo-controlled and therefore attacker-controlled input
        // (any cloned repo can ship arbitrary skills). It is acceptable only because:
        // (1) it is gated on the default-off "skill-dynamic-context" experiment,
        // which only an explicit local Settings toggle can enable, so the user has
        // deliberately opted into skills running commands; and
        // (2) it runs solely on user-initiated skill invocations (slash "/skill" or
        // inline "$skill" refs) — the model-side agent_skill_read tool never reaches
        // this path — so each execution traces to a deliberate user action on a skill
        // they chose, the same trust level as the user running the command themselves.
        // Commands run non-interactively (no stdin) in the workspace directory with
        // the runtime's default environment; the bash tool's `.xum/tool_env` sourcing
        // lives behind hook/trust plumbing that is not reachable here, and directive
        // commands should not depend on tool-specific env anyway.
        execute: async (command) => {
          // Never run a directive with an unresolved skill-directory placeholder:
          // the shell would expand it to "" and target a path at the filesystem
          // root. The thrown reason becomes the directive's failure note.
          assertSkillDirectoryPlaceholdersResolved(command, args.env);
          const execResult = await execBuffered(args.runtime, command, {
            cwd: args.workspacePath,
            env: args.env,
            // Runtime-level timeout (seconds) actually kills the process; the
            // module-level race in injectSkillDynamicContext bounds our wait.
            timeout: Math.ceil(SKILL_DYNAMIC_COMMAND_TIMEOUT_MS / 1000),
            // Bound memory while reading, not just after: without this, a
            // directive like !`cat big.log` would buffer the entire output
            // before the module's truncateOutput cap applies. +1 so the
            // module still sees an over-cap payload and appends its
            // "[output truncated ...]" marker.
            maxOutputBytes: SKILL_DYNAMIC_OUTPUT_CAP_BYTES + 1,
          });
          return {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            exitCode: execResult.exitCode,
          };
        },
      });
      return result.body;
    } catch (error) {
      log.warn(
        `Skill dynamic context injection failed for ${args.skillName}: ${getErrorMessage(error)}`
      );
      return args.body;
    }
  }

  /**
   * Load excluded items from the exclusions file.
   * Returns empty set if file doesn't exist or can't be read.
   */
  private async loadExcludedItems(): Promise<Set<string>> {
    const exclusionsPath = path.join(
      path.join(this.config.sessionsDir, this.workspaceId),
      "exclusions.json"
    );
    try {
      const data = await this.historyService.files.promises.readFile(exclusionsPath, "utf-8");
      const exclusions = JSON.parse(data) as PostCompactionExclusions;
      return new Set(exclusions.excludedItems);
    } catch {
      return new Set();
    }
  }

  private async loadTodoListAttachment(
    excludedItems: Set<string>
  ): Promise<PostCompactionAttachment | null> {
    if (excludedItems.has("todo")) {
      return null;
    }

    const todoPath = path.join(this.config.sessionsDir, this.workspaceId, "todos.json");

    try {
      const data = await this.historyService.files.promises.readFile(todoPath, "utf-8");
      const parsed: unknown = JSON.parse(data);
      const todos = coerceTodoItems(parsed);
      if (todos.length === 0) {
        return null;
      }

      return {
        type: "todo_list",
        todos,
      };
    } catch {
      // File missing or unreadable
      return null;
    }
  }

  async appendHeartbeatContextResetBoundary(params: {
    boundaryText: string;
    pendingFollowUp: CompactionFollowUpRequest;
    /** True once the heartbeat firing must not start (unset, disabled, or a stale slot): no boundary publishes then. */
    heartbeatOff?: () => boolean;
  }): Promise<Result<{ summaryMessageId: string }, string>> {
    this.assertNotDisposed("appendHeartbeatContextResetBoundary");
    const compactionAdmissionStale = this.captureCompactionAdmission("automatic");
    const admissionStale = () => compactionAdmissionStale() || params.heartbeatOff?.() === true;
    const captured = await this.historyService.captureCompactionReplacement(this.workspaceId);
    if (!captured.success) return Err(captured.error);
    if (
      // A reset admitted during V1 cleanup cannot borrow that Stop's later V2 settlement.
      // A newer Stop after captured absence changes the generation and fails publication CAS.
      captured.data.cancellationVersion === 1 ||
      (await this.isAutomaticSendBlocked()) ||
      // Ordinary automatic input preserves scoped debt. A reset would archive its summary,
      // making the pending handoff unreachable to active-boundary recovery after restart.
      (await this.readCompactionCancellation())?.scope.kind === "summary" ||
      admissionStale()
    )
      return Err(CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE);

    if (this.isBusy()) {
      return Err("Cannot reset heartbeat context while a turn is active.");
    }
    if (this.hasQueuedMessages()) {
      return Err("Cannot reset heartbeat context while queued user input is pending.");
    }

    // A restart can run this before asynchronous startup recovery repaired a
    // refused turn whose row stamp failed: the boundary would seal those rows
    // where the repair no longer finds them, after the pending state had
    // already cached their project snapshot for the follow-up. Load the durable
    // record and repair first; whatever stays unstamped is excluded from the
    // carried-over state by key (see the compaction handler's quarantine).
    await this.loadAutoRetryEnabledPreference();
    await this.repairUnstampedRejectedTurn();
    if (this.coordinator.disposed || this.coordinator.closing) {
      return Err("Cannot reset heartbeat context while the session is closing.");
    }
    // Like request builds: a malformed record yields no keys for the handler's
    // quarantine filter, so the reset could cache a refused turn's project
    // snapshot in the carried-over state and seal its rows behind the
    // boundary — content a later follow-up would replay. Reconstruct the
    // record first; fail closed if that cannot be made durable.
    if (
      this.corruptRejectedTurnRecord !== null &&
      !(await this.recoverFromCorruptRejectedTurnRecord())
    ) {
      return Err(rejectedTurnRecordCorruptMessage(this.getAutoRetryPreferencePath()));
    }

    const turn = this.coordinator.turnId;
    const result = await this.contextController.compaction.appendHeartbeatContextResetBoundary({
      boundaryText: params.boundaryText,
      pendingFollowUp: params.pendingFollowUp,
      publication: { generation: captured.data.generation },
      isCurrent: () =>
        !admissionStale() &&
        this.coordinator.isCurrentTurn(turn) &&
        !this.isBusy() &&
        !this.hasQueuedMessages() &&
        !this.coordinator.closing &&
        !this.coordinator.disposed,
    });
    if (result.success) {
      this.clearUsageState();
      this.onPostCompactionStateChange?.();
    }
    return result;
  }

  async dispatchPendingCompactionFollowUpIfNeeded(
    summaryMessageId?: string,
    startStreamInBackground = false,
    internal?: { turnAdmission?: TurnAdmissionToken }
  ): Promise<boolean> {
    this.assertNotDisposed("dispatchPendingCompactionFollowUpIfNeeded");
    return this.dispatchPendingFollowUp(
      summaryMessageId,
      undefined,
      startStreamInBackground,
      undefined,
      internal?.turnAdmission
    );
  }

  /**
   * Peek at cached file paths from pending compaction.
   * Returns paths that will be reinjected, or null if no pending compaction.
   */
  async getPendingTrackedFilePaths(): Promise<string[] | null> {
    return this.contextController.compaction.peekCachedFilePaths();
  }

  private assertNotDisposed(operation: string): void {
    assert(!this.coordinator.disposed, `AgentSession.${operation} called after dispose`);
  }
}
