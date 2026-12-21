import { launchesTurnOf } from "@/common/utils/launchesTurn";
import { humanId } from "human-id";
import { assertParentAdmitsChild } from "@/node/services/creatorAdmission";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import { removeRuntimeScratchDir } from "@/node/runtime/runtimeScratchDir";
import type { ContextManagementService } from "./contextManagement/contextManagementService";
import type { CompactionReplacementCapture } from "./compactionCancellation";
import { ServiceTierSchema, type ServiceTier } from "@/common/config/schemas/providersConfig";
import type { RestartBlocker } from "@/common/orpc/types";
import { CompactionPendingState } from "./compactionPendingState";
import { POST_COMPACTION_STATE_FILENAME } from "@/constants/compaction";
import { Effect, type Scope } from "effect";
import { defaultEffectRunner, type EffectRunner } from "./di/effectRunner";
import { hostClockFor } from "./di/hostClockLive";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import {
  DesktopInputCoordinator,
  settleArchivedSharedDesktopTask,
} from "@/node/services/desktop/DesktopInputCoordinator";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import {
  TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS,
  WORKSPACE_NAME_GENERATION_TIMEOUT_MS,
} from "@/constants/terminationTimeouts";
import {
  isWorkspaceProjectTrustedIn,
  isInitHookTrusted,
  secretsForWorkspace,
} from "@/node/utils/projectTrust";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { SERVER_UPDATE_MONITOR_VERIFY_TIMEOUT_MS } from "@/constants/serverUpdate";
import { EventEmitter } from "events";
import { acquireCrossProcessLock } from "@/node/utils/main/crossProcessLock";
import {
  clearAgentWorkflowRunReferences,
  readAgentWorkflowRunReferences,
  type AgentWorkflowRunReference,
} from "@/node/services/agentWorkflowRunReferences";
import * as fsPromises from "fs/promises";
import assert from "@/common/utils/assert";
import { AsyncSemaphore } from "@/node/utils/concurrency/asyncSemaphore";
import { DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR } from "@/common/config/worktreeArchiveBehavior";
import type { WorktreeArchiveBehavior } from "@/common/config/worktreeArchiveBehavior";
import { listCheckoutBorrowers, sharedCheckoutOwner } from "@/node/config/sharedTaskCheckouts";
import type { CoderWorkspaceArchiveBehavior } from "@/common/config/coderArchiveBehavior";
import { DEFAULT_CODER_ARCHIVE_BEHAVIOR } from "@/common/config/coderArchiveBehavior";
import type { WorktreeArchiveSnapshot } from "@/common/schemas/project";
import { isWorkspaceArchived } from "@/common/utils/archive";
import {
  comparePinnedOrder,
  isWorkspacePinned,
  appendPinnedTimestamp,
  reassignPinnedTimestamps,
} from "@/common/utils/pin";
import { SCRATCH_PROJECT_CONFIG_KEY } from "@/common/constants/scratch";
import { STOP_UNRECORDED_MESSAGE } from "@/common/constants/workspace";
import { HELD_REPORT_TURN_NOTE } from "@/common/utils/machineTurnPrompts";
import { MULTI_PROJECT_CONFIG_KEY } from "@/common/constants/multiProject";
import type { CompactionCompletionMetadata } from "@/common/types/compaction";
import {
  ProvidersConfigStore,
  SecretsStore,
  WorkspaceNameTakenError,
  workspacesSharingPlanDirectory,
  type Config,
} from "@/node/config";
import { delegatedWorkStampOf } from "@/node/config/delegatedWork";
import type { ProjectConfig, ProjectsConfig, Workspace } from "@/common/types/project";
import type { Result } from "@/common/types/result";
import { Ok, Err } from "@/common/types/result";
import { askUserQuestionManager } from "@/node/services/askUserQuestionManager";
import { delegatedToolCallManager } from "@/node/services/delegatedToolCallManager";
import { log } from "@/node/services/log";
import { BRIDGE_CALL_LOG_FILE } from "@/node/services/xumToolBridge/bridgeCallLog";
import {
  isSessionTapeReplayMode,
  SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE,
} from "@/node/services/sessionTapes/sessionTapeReplaySource";
import { eventSpine } from "@/node/services/events/eventSpine";
import { codexPluginHookService } from "@/node/services/agentPlugins/codexHookService";
import { agentPluginHookService } from "@/node/services/agentPlugins/hookService";
import { discardDerivedContextState } from "@/node/services/contextDiscard";
import { isPathInsideDir } from "@/node/utils/pathUtils";
import type { ExtensionAgentStatus } from "@/node/utils/extensionMetadata";
import {
  AgentSession,
  clearProviderConfigFixableAbandonMarkers,
  CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE,
  inheritOpenWorkspaceTurnMetadata,
  type StreamErrorRecoveryOutcome,
} from "@/node/services/agentSession";
import type { QueueCutCutter } from "@/node/services/messageQueue";
import { cancelReasonBeforeAcceptance } from "@/node/services/messageQueue";
import type { HistoryService } from "@/node/services/historyService";
import { findOneShotJobTurnSelection } from "@/node/services/oneShotJobTurnSelection";
import type { AIService } from "@/node/services/aiService";
import type { StreamManager } from "@/node/services/streamManager";
import type { InitStateManager } from "@/node/services/initStateManager";
import type {
  ExtensionMetadataService,
  ExtensionMetadataStreamingUpdate,
} from "@/node/services/ExtensionMetadataService";
import {
  isStreamAbortEvent,
  isStreamEndEvent,
  isStreamErrorEvent,
  isStreamStartEvent,
  isSuccessfulToolResult,
  isBridgeCallEvent,
  isToolCallEndEvent,
  isWorkspaceEvent,
  statusSetResultStatus,
} from "@/node/services/aiServiceEventGuards";
// Outside the agent loop: WorkspaceService passes the host's runtimes (nodeRuntimeFactory) to agent and skill reads.
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { readTodosForSessionDir } from "@/node/services/todos/todoStorage";
import { normalizeLegacyMuxMetadata } from "@/node/utils/messages/legacy";
import type { TelemetryService } from "@/node/services/telemetryService";
import type { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import {
  NO_JOB_ACTIVITY,
  readJobActivity,
  type JobActivity,
} from "@/node/utils/processGroupActivity";
import type { ExperimentsService } from "@/node/services/experimentsService";
import { ARTIFACT_INTERACTION_METADATA_RESERVED_MESSAGE } from "@/common/constants/artifactInteractions";
import {
  isNestedCompactionFollowUp,
  isNestedCompactionPendingFollowUp,
  NESTED_COMPACTION_FOLLOW_UP_MESSAGE,
  stripClientPluginSendHookFields,
} from "@/common/utils/messages/pluginSendHookFields";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import type { MCPServerManager } from "@/node/services/mcpServerManager";
import {
  createRuntime,
  IncompatibleRuntimeError,
  runBackgroundInit,
  withInitUseLease,
  runFullInit,
} from "@/node/runtime/runtimeFactory";
import { MultiProjectRuntime } from "@/node/runtime/multiProjectRuntime";
import { listLeftoverProcesses, type LeftoverProcesses } from "@/node/runtime/leftoverProcesses";
import { DockerRuntime, getContainerName } from "@/node/runtime/DockerRuntime";
import {
  createRuntimeContextForWorkspace,
  createRuntimeForWorkspace,
  resolveWorkspaceExecutionPath,
  resolveWorkspaceRootPath,
} from "@/node/runtime/runtimeHelpers";
import {
  resolveNodeAgentAiSettings,
  type NodeAgentDefinitionContext,
} from "@/node/services/agentDefinitions/resolveNodeAgentAiSettings";
import {
  applyAiSelectionIntentToPins,
  targetWorkspaceBucketToLayer,
  type AiSelectionIntent,
  type TaskAiPins,
} from "@/common/types/agentAiSettings";
import { lookupMinThinkingLevelOverride } from "@/common/utils/thinking/policy";
import { resolveAgentAiSettings } from "@/common/utils/ai/resolveAgentAiSettings";
import { getWorkspacePathHintForProject } from "@/node/services/workspaceProjectRepos";
import {
  formatBranchWorkspaceNameConflict,
  getBranchWorkspaceNameConflict,
  sanitizeBranchNameForWorkspace,
  validateWorkspaceBranchName,
  validateWorkspaceName,
} from "@/common/utils/validation/workspaceValidation";
import { ensurePrivateDir, isErrnoWithCode, realpathKeepingBackslash } from "@/node/utils/fs";
import {
  CHAT_FILE_NAME,
  CHAT_ARCHIVE_FILE_NAME,
  HEADLESS_USAGE_FILE_NAME,
} from "@/common/constants/paths";
import { stripTrailingSlashes } from "@/node/utils/pathUtils";
import {
  normalizeRepoRootProjectPath,
  resolveExecuteBashScript,
  selectRepoRootProject,
} from "@/node/services/executeBashTargets";
import { getProjects, isMultiProject } from "@/common/utils/multiProject";
import { generateGitStatusScript, parseGitStatusScriptOutput } from "@/common/utils/git/gitStatus";
import { isWorkspaceTrustedForSharedExecution } from "@/node/services/utils/workspaceTrust";
import {
  creationRuntimeConfigError,
  sshProjectDirConfigToResolve,
} from "@/node/services/utils/workspaceCreationRuntime";
import { mergeMultiProjectSecrets } from "@/node/services/utils/multiProjectSecrets";
import { getLegacyPlanFilePath, sharesPlanDirectory } from "@/common/utils/planStorage";
import {
  findImportableLegacyPlanPath,
  importLegacyRemotePlan,
  markRemotePlanMigratedForDeletion,
  resolvePlanFileLocation,
  resolvePlanFilePath,
  type PlanFileLocation,
} from "@/node/utils/runtime/planLocation";
import { detectDefaultTrunkBranch, listLocalBranches } from "@/node/git";
import { extractEditedFilePaths } from "@/common/utils/messages/extractEditedFiles";
import { buildCompactionMessageText } from "@/common/utils/compaction/compactionPrompt";
import {
  CONTEXT_BOUNDARY_KINDS,
  hasProviderEligibleMessages,
  isDurableCompactedMarker,
  sliceMessagesForProviderFromLatestContextBoundary,
} from "@/common/utils/messages/compactionBoundary";
import { isNonNegativeInteger, isPositiveInteger } from "@/common/utils/numbers";
import { HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_ROWS } from "@/constants/orpcSubscriptions";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { deriveTodoStatus } from "@/common/utils/todoList";
import {
  createAssistantMessageId,
  createContextResetBoundaryMessageId,
} from "@/node/services/utils/messageIds";
import { fileExists } from "@/node/utils/runtime/fileExists";
import {
  deriveSideChannelModelCandidates,
  drainPendingUsageWrites,
} from "@/node/services/sideChannel";
import {
  pinDescendantWorkspaceMemoryOwners,
  resolveWorkspaceMemoryOwnerId,
} from "@/node/services/memoryWorkspaceOwner";
import type { MemoryService } from "@/node/services/memoryService";
/** Narrow MemoryService surface removal needs for the shared-memory handover. */
type SharedWorkspaceMemoryStoreForRemoval = Pick<
  MemoryService,
  "adoptLegacyPrivateStoreForRemoval"
>;
import {
  healRemovalTombstonesForRegisteredWorkspaces,
  removeSessionDirUnderMemoryLocks,
  sealSubAgentForRemovalUnderMemoryLocks,
  SharedMemoryRemovalAbortedError,
  rollbackRemovalTombstoneIfOwned,
  startRemovalTombstoneLease,
  TombstoneNotDurableError,
} from "@/node/services/workspaceRemoval";
import { orchestrateFork } from "@/node/services/utils/forkOrchestrator";
import {
  ADDITIONAL_SYSTEM_CONTEXT_DISABLED_FILENAME,
  ADDITIONAL_SYSTEM_CONTEXT_FILENAME,
} from "@/node/services/additionalSystemContext";
import { REVIEW_STATE_FILE_NAME } from "@/node/services/reviewStateService";
import {
  getSideChatCreationRefusal,
  materializeSideChatHistorySnapshot,
} from "@/node/services/sideChat";
import {
  generateWorkspaceIdentity,
  type GenerateWorkspaceIdentityResult,
  type NameGenerationCandidate,
} from "@/node/services/workspaceTitleGenerator";
import { NAME_GEN_PREFERRED_MODELS } from "@/common/constants/nameGeneration";
import { containerLabel, DevcontainerRuntime } from "@/node/runtime/DevcontainerRuntime";
import { WorktreeRuntime } from "@/node/runtime/WorktreeRuntime";
import {
  getDevcontainerContainerName,
  probeDevcontainerStatuses,
  stopDevcontainer,
} from "@/node/runtime/devcontainerCli";
import {
  archiveDeletesManagedWorktree,
  isWorktreeRuntime,
} from "@/node/runtime/worktreeLifecycleHooks";
import {
  WorkspaceBusyError,
  workspaceUseLeasesFor,
  type WorkspaceUseKind,
  type WorkspaceUseLease,
} from "@/node/services/workspaceUseLeases";
import { expandTilde } from "@/node/runtime/tildeExpansion";
import { EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";
import { removeManagedGitWorktree } from "@/node/worktree/removeManagedGitWorktree";
import { managedRootsByProject, syncProjectCodeWorkspace } from "@/node/worktree/codeWorkspaceSync";

import {
  backfillStagedAttachmentMirror,
  copyStagedAttachmentMirrorEntries,
  copyStagedWorkspaceAttachments,
  extractStagedAttachmentPathsFromFile,
  readStagedWorkspaceAttachment,
  rehydrateStagedWorkspaceAttachments,
  stageWorkspaceAttachment,
  type DownloadedStagedWorkspaceAttachment,
  type StagedWorkspaceAttachment,
} from "@/node/utils/attachments/stageWorkspaceAttachment";
import { ContainerManager } from "@/node/multiProject/containerManager";
import { PROJECT_METADATA_DIR_NAMES } from "@/common/compat/legacyMux";

import type { PostCompactionExclusions } from "@/common/types/attachment";
import type {
  AcpPromptCorrelation,
  SendMessageOptions,
  DeleteMessage,
  FilePart,
  WorkspaceChatMessage,
} from "@/common/orpc/types";

import type { z } from "zod";
import type { NameGenerationError, SendMessageError } from "@/common/types/errors";
import { formatNameGenerationError } from "@/common/utils/errors/formatNameGenerationError";
// Aliased to avoid clashing with the private `formatSendMessageError` string formatter below.
import {
  createStreamErrorMessage,
  formatSendMessageError as classifySendMessageError,
} from "@/node/services/utils/sendMessageError";
import type { IdleCompactionOutcome } from "@/node/services/idleCompactionService";
import type {
  FrontendWorkspaceMetadata,
  GitStatus,
  ProjectRef,
  WorkspaceActivitySnapshot,
  WorkspaceMetadata,
  WorkspaceRemovalDescendant,
  WorkspaceRemoveWarning,
  WorkspaceBackgroundProcessBlocker,
} from "@/common/types/workspace";
import { type DynamicToolPart, isDynamicToolPart } from "@/common/types/toolParts";
import {
  ASK_USER_QUESTION_NOT_WAITING_MESSAGE,
  buildAskUserQuestionSummary,
  isAsyncAskUserQuestionOutput,
  parseAskUserQuestionAnswerMetadata,
} from "@/common/utils/tools/askUserQuestionSummary";
import {
  AskUserQuestionToolArgsSchema,
  AskUserQuestionToolResultSchema,
  type SubagentGitPatchArtifact,
} from "@/common/utils/tools/toolDefinitions";
import { UIModeSchema, type UIMode } from "@/common/types/mode";
import {
  createMuxMessage,
  getCompactionFollowUpContent,
  isContextBudgetWarningMessage,
  isSameWorkspaceTurnTaskCorrelation,
  parseWorkspaceTurnTaskCorrelation,
  pickPreservedSendOptions,
  type CompactionFollowUpRequest,
  type MuxMessageMetadata,
  type MuxMessage,
  type WorkspaceTurnTaskCorrelation,
} from "@/common/types/message";
import { getFollowUpContentText } from "@/browser/utils/compaction/format";
import { stripStagedAttachmentNotice } from "@/browser/features/ChatInput/stagedAttachments";
import {
  STAGED_ATTACHMENT_MIRROR_DIR_NAME,
  STAGED_ATTACHMENT_REHYDRATE_PENDING_FILE_NAME,
} from "@/common/constants/stagedAttachments";
import { type WorkflowRunRecord, type WorkflowRunStatus } from "@/common/types/workflow";
import {
  hasInProcessWorkflowWork,
  type WorkflowArchiveAdmissionGuard,
} from "@/node/services/workflows/workflowArchiveAdmission";
import {
  WORKFLOW_RESULT_METADATA_TYPE,
  textContainsWorkflowResultPayload,
  WORKFLOW_RUN_CARD_DISPLAY_METADATA_TYPE,
  WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE,
  buildWorkflowRunCardMessage,
  isTerminalWorkflowRunToolOutput,
  isWorkflowRunEmittingToolName,
} from "@/common/utils/workflowRunMessages";
import type { RuntimeConfig } from "@/common/types/runtime";
import type {
  PendingMaterialization,
  Runtime,
  WorkspaceCreationResult,
  WorkspaceInitParams,
} from "@/node/runtime/Runtime";
import {
  hasSrcBaseDir,
  getSrcBaseDir,
  isSSHRuntime,
  isSshSharedProjectDirRuntime,
  isDockerRuntime,
  isDevcontainerRuntime,
} from "@/common/types/runtime";
import {
  BG_OUTPUT_SUBDIR,
  spawnRecordsAreHostLocal,
} from "@/node/services/backgroundProcessExecutor";
// Backend maintenance sends (goal continuations, idle compaction, heartbeats)
// normalize persisted models with gateway-preserving normalizeSelectedModel:
// normalizeToCanonical would rewrite cross-typed Coder selections
// (coder:openai/<claude> with type anthropic) to direct openai:<claude>,
// bypassing the gateway or failing without direct credentials.
import { isValidModelFormat, normalizeSelectedModel } from "@/common/utils/ai/models";
import {
  hasBudgetedResumableGoal,
  modelHasPricingData,
  UNPRICED_TARGET_MODEL_GOAL_MESSAGE,
} from "@/common/utils/goals/budgetPricing";
import {
  canonicalGoalDefaultsOverride,
  sameGoalDefaultsOverride,
} from "@/common/utils/goals/resolveGoalSetIntent";
import {
  coerceOpenAIReasoningMode,
  coerceThinkingLevel,
  type ThinkingLevel,
} from "@/common/types/thinking";
import { normalizeAgentId } from "@/common/utils/agentIds";
import {
  HEARTBEAT_CONTEXT_MODE_VALUES,
  HEARTBEAT_DEFAULT_CONTEXT_MODE,
  HEARTBEAT_DEFAULT_INTERVAL_MS,
  HEARTBEAT_DEFAULT_MESSAGE_BODY,
  HEARTBEAT_MAX_INTERVAL_MS,
  HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_QUEUE_DEDUPE_KEY,
  HEARTBEAT_REMOVED_SUMMARY,
  HEARTBEAT_RESET_BOUNDARY_MESSAGE,
  formatHeartbeatInterval,
  summarizeHeartbeatSettings,
  isHeartbeatTrigger,
  isHeartbeatWhenBusy,
  isValidHeartbeatScheduleUpdatedAt,
  resolveHeartbeatSchedulePolicy,
  type HeartbeatContextMode,
  type HeartbeatSchedulePolicy,
} from "@/constants/heartbeat";
import { SIDE_CHAT_INITIAL_TITLE, WORKSPACE_DEFAULTS } from "@/constants/workspaceDefaults";
import {
  GOAL_BUDGET_LIMIT_KIND,
  GOAL_CONTINUATION_KIND,
  type GoalSyntheticMessageKind,
  type TaskTurnKind,
} from "@/constants/goals";
import type { TerminalService } from "@/node/services/terminalService";
import type { DesktopSessionManager } from "@/node/services/desktop/DesktopSessionManager";
import type {
  WorkspaceAISettingsSchema,
  WorkspaceGoalDefaultsOverrideSchema,
  WorkspaceHeartbeatSettingsSchema,
} from "@/common/orpc/schemas";
import type { WorkspaceAgentAISettingsSchema } from "@/common/orpc/schemas/workspaceAiSettings";
import { SendMessageOptionsSchema } from "@/common/orpc/schemas";
import {
  type AgentMessageDispatchMode,
  getValidAgentMessageDispatchMode,
  getValidUnrelatedWorkspaceConsent,
  normalizeMessagingTag,
} from "@/common/orpc/schemas/workspace";
import type {
  ArchiveLossyUntrackedFilesConfirmation,
  ArchivePreflightResult,
  ArchiveWorkspaceResult,
  BackgroundProcessInfo,
  WorkspaceNameGenerationRequest,
} from "@/common/orpc/schemas/api";
import type { SessionTimingService } from "@/node/services/sessionTimingService";
import type { SessionUsageService } from "@/node/services/sessionUsageService";
import type {
  GoalContinuationRuntimeState,
  WorkspaceGoalService,
} from "@/node/services/workspaceGoalService";
import { AutoModelRouter } from "@/node/services/autoModelRouter";
import { NOOP_TIMELINE_RECORDER, type TimelineRecorder } from "@/node/services/timelineRecorder";
import type {
  BackgroundProcess,
  BackgroundProcessManager,
  MonitorArmedPayload,
  MonitorMatchPayload,
  MonitorStoppedPayload,
  OutputShownPayload,
  RunningExitWakeProcess,
  ExitWakeScope,
} from "@/node/services/backgroundProcessManager";
import {
  BashMonitorRegistryStore,
  type BashMonitorRegistryRecord,
} from "@/node/services/bashMonitorRegistryStore";
import { BashMonitorPersistence } from "@/node/services/bashMonitorPersistence";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import { getSelfIdentity } from "@/node/utils/concurrency/processLiveness";
import {
  judgeLifecycleMarkerOwner,
  registerLifecycleMarkerOwner,
  retireLifecycleMarkerOwner,
} from "@/node/services/lifecycleMarkerOwners";
import {
  BashMonitorWakeReconciler,
  type BashMonitorWakeDispatch,
  type BashMonitorWakeDispatchOutcome,
  type BashMonitorWakeReconcilerSnapshot,
  type DeliveredWakeRecord,
  type RetiredExitWake,
} from "@/node/services/bashMonitorWakeReconciler";
import type {
  UnarchiveWorkspaceOptions,
  WorkspaceLifecycleHooks,
} from "@/node/services/workspaceLifecycleHooks";
import {
  DurableWatchers,
  endWatcherOfRun,
  WATCHER_RESET_BOUNDARY_MESSAGE,
  watcherWorkspaceState,
} from "@/node/services/watchers/durableWatchers";
import { launchWatcherRun } from "@/node/services/watchers/watcherLauncher";
import type { BashAiProxyService } from "@/node/services/bashAiProxy/bashAiProxyService";
import type { RuntimeMode } from "@/common/types/runtime";
import { workspaceSecrets } from "@/node/services/utils/multiProjectSecrets";
import { WorkspaceLifecycleGates } from "@/node/services/workspaceLifecycleGates";
import { WorkspaceExternalEditors } from "@/node/services/workspaceExternalEditors";
import { WorkspaceNaming } from "@/node/services/workspaceNaming";
import { WorkspaceWorkflowRuns } from "@/node/services/workspaceWorkflowRuns";
import { WorkspaceOperationAdmission } from "@/node/services/workspaceOperationAdmission";
import { SendPreflight } from "@/node/services/sendPreflight";
import { ContextMutationGate } from "@/node/services/contextMutationGate";
import {
  BashMonitorActivity,
  hasBashWakes,
  type BashWakeCounts,
} from "@/node/services/bashMonitorActivity";
import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import { runProjectLifecycleHook } from "@/node/services/projectLifecycleHooks";
import {
  areArchiveUntrackedPathListsEqual,
  normalizeArchiveUntrackedPaths,
  resolveTaskAgentIdForResume,
  type AgentTaskIntegration,
  type ArchiveCascadePreflight,
  type ArchiveWorkspaceOptions,
  type QueueCutReceipt,
  type RemovalAttemptBinding,
  type RemovalCheckoutOptions,
  type SendMessageInternalOptions,
  type TurnAcceptanceOrigin,
  type TurnAdmissionToken,
  type WorkspaceHost,
  type WorkspaceLiveActivity,
} from "@/node/services/taskWorkspaceSeam";
import { findWorkspaceEntry, rollupCreatorOf } from "@/node/services/taskUtils";
import {
  isManualUserSupersessionMessage,
  isResetBoundaryMessage,
  isTerminalWorkflowTaskAwaitRecord,
} from "@/node/services/taskMessagePredicates";
import { MINTED_SEND_ID_PREFIX } from "@/common/orpc/schemas/stream";
import {
  computeSendDigest,
  provesAccepted,
  SEND_ID_REFUSED_MESSAGE,
  sendIdRefusalMessage,
  type SendIdentity,
} from "@/node/services/sendIds";

/** getSendStatus's answer for one id (see WorkspaceService.getSendStatus). */
export type SendStatus = "accepted" | "pending" | "not-accepted" | "unknown";
import {
  SEND_ADMISSION_STALE_MESSAGE,
  WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE,
} from "@/constants/agentMessaging";
import type { WorktreeArchiveSnapshotService } from "@/node/services/worktreeArchiveSnapshotService";
import type { DevToolsService } from "@/node/services/devToolsService";
import type { WorkspaceMcpOverridesService } from "@/node/services/workspaceMcpOverridesService";

import { DisposableTempDir } from "@/node/services/tempDir";
import { createBashTool } from "@/node/services/tools/bash";
import { toBashTaskId } from "@/node/services/tools/taskId";
import type { AskUserQuestionToolSuccessResult, BashToolResult } from "@/common/types/tools";
import { secretsToRecord } from "@/common/types/secrets";

import {
  copyPlanFileAcrossRuntimes,
  execBuffered,
  getProjectName,
  movePlanFile,
  planReadPaths,
} from "@/node/utils/runtime/helpers";
import {
  buildFileCompletionsIndex,
  EMPTY_FILE_COMPLETIONS_INDEX,
  searchFileCompletions,
  type FileCompletionsIndex,
} from "@/node/services/fileCompletionsIndex";
import { taskQueueDebug } from "@/node/services/taskQueueDebug";
import {
  getSubagentGitPatchMboxPath,
  readSubagentGitPatchArtifactsFile,
  updateSubagentGitPatchArtifactsFile,
} from "@/node/services/subagentGitPatchArtifacts";
import {
  getSubagentReportArtifactPath,
  readSubagentReportArtifactsFile,
  updateSubagentReportArtifactsFile,
} from "@/node/services/subagentReportArtifacts";
import {
  getSubagentTranscriptChatPath,
  getSubagentTranscriptPartialPath,
  readSubagentTranscriptArtifactsFile,
  updateSubagentTranscriptArtifactsFile,
  upsertSubagentTranscriptArtifactIndexEntry,
} from "@/node/services/subagentTranscriptArtifacts";
import { getErrorMessage } from "@/common/utils/errors";
import { readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";
import type { BridgeCallRecord } from "@/common/types/stream";
import type { PlanReviewError } from "@/common/types/errors";
import type { PlanReviewState } from "@/common/utils/planReview/planReviewState";
import {
  PLAN_REVIEW_METADATA_RESERVED_MESSAGE,
  carriesPlanReviewMetadata,
  ensurePlanSnapshot,
  getPlanReviewState,
  preparePlanReviewFeedback,
  setPlanReviewThreadResolved,
  type EnsurePlanSnapshotResult,
  type PlanReviewHistoryDeps,
  type SubmitPlanReviewFeedbackInput,
} from "@/node/services/planReviewService";

/** Maximum number of retry attempts when workspace name collides */
const MAX_WORKSPACE_NAME_COLLISION_RETRIES = 3;

/**
 * Minimum age before an unreferenced session directory is treated as an orphan and
 * deleted at startup. Protects session data written by a workspace whose config entry
 * has not been observed yet (e.g., creation racing the sweep); true orphans are stale
 * for far longer and get reaped on a later startup.
 */
const ORPHAN_SESSION_DIR_GRACE_MS = 24 * 60 * 60 * 1000;

// Upper bound on startup .code-workspace reconciliation (see initialize()).
const STARTUP_CODE_WORKSPACE_SYNC_TIMEOUT_MS = 10_000;
const STARTUP_STAGED_ATTACHMENT_RECOVERY_TIMEOUT_MS = 10_000;

/**
 * Cap on transient startup-recovery AgentSessions alive at once (see initialize()). Each
 * session registers ~20 listeners on the shared AIService, so an unbounded burst over every
 * active workspace trips MaxListenersExceededWarning and pins N sessions' worth of heap
 * during launch; recovery is best-effort background work with no latency requirement.
 */
export const STARTUP_RECOVERY_CONCURRENCY = 8;

/**
 * Refusal for a history clear whose SSH host or container could not be reached to delete the
 * plan file first (#4568). The clear stays refused instead of committing without the deletion:
 * the old plan would otherwise remain on the host and could be snapshotted into the fresh
 * history (#4420). The message tells the user how to get past it.
 */
export const PLAN_FILE_DELETE_UNREACHABLE_MESSAGE =
  "History was not cleared: the plan file could not be deleted because the workspace's SSH host or container did not respond. Reconnect the host (or start the container) and try again.";

/** Labels are free text; the About dialog shows them verbatim, so they are cut here. */
const MAX_RESTART_BLOCKER_LABEL_CHARS = 40;

/**
 * Sorted display names for a restart blocker's workspaces (#4770): title, else name, else ID. A
 * hand-edited config can hold a non-string title or name, so those count as missing. Titles may
 * repeat (across projects, repeated task titles), so a label two workspaces share gets the ID.
 * Long labels are cut BEFORE that check and before the ID is appended (#5052): cutting the whole
 * name afterwards dropped the ID, and two titles that differ only past the cut read the same.
 */
export function nameRestartBlockerWorkspaces(
  workspaces: ReadonlyArray<{ id: string; title?: unknown; name?: unknown }>
): string[] {
  const labeled = workspaces.map((workspace) => {
    const label =
      [workspace.title, workspace.name].find(
        (value): value is string => typeof value === "string" && value.length > 0
      ) ?? workspace.id;
    return {
      id: workspace.id,
      label:
        label.length > MAX_RESTART_BLOCKER_LABEL_CHARS
          ? `${label.slice(0, MAX_RESTART_BLOCKER_LABEL_CHARS - 1).trimEnd()}…`
          : label,
    };
  });
  const labelCounts = new Map<string, number>();
  for (const { label } of labeled) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  return labeled
    .map(({ id, label }) => ((labelCounts.get(label) ?? 0) > 1 ? `${label} (${id})` : label))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * A removal without metadata has no runtime to list leftover processes with, so a sub-agent
 * removal (checkLeftoverProcesses) reports the check unavailable instead of reading clean.
 */
function leftoverCheckWithoutRuntime(checkLeftoverProcesses: boolean | undefined): {
  leftoverProcesses?: LeftoverProcesses;
} {
  return checkLeftoverProcesses === true
    ? { leftoverProcesses: { processes: [], processCheck: "unavailable" } }
    : {};
}

/**
 * A deleted Docker or devcontainer workspace took its container with it: `docker rm -f` kills
 * every process inside, so the processes listed before the deletion are no longer running.
 */
function leftoverCheckAfterDelete(
  leftoverCheck: { leftoverProcesses?: LeftoverProcesses },
  runtimeConfig: RuntimeConfig,
  deleted: boolean
): { leftoverProcesses?: LeftoverProcesses } {
  const containerRemoved =
    deleted && (runtimeConfig.type === "docker" || isDevcontainerRuntime(runtimeConfig));
  return containerRemoved ? {} : leftoverCheck;
}

/**
 * The warnings of a forced removal whose runtime failed to delete the checkout: the row is removed
 * anyway, so the failure must reach the caller, or a caller would report the checkout as deleted
 * (task_remove force does). A container left behind still holds this workspace's plan (#5143): the
 * plan step cannot reach it once the worktree is gone. Forced paths that skip the Force Delete
 * dialog (bulk delete, cancel-creation, shift-click) never saw the non-forced error that names it.
 * A failure that names no leftover can still leave the checkout itself, so that is named.
 */
function forcedDeleteFailureWarnings(params: {
  workspaceId: string;
  deleteResult: { error?: string; leftoverPaths?: string[] };
  checkoutPath: string;
  planContainer: string | undefined;
}): WorkspaceRemoveWarning[] {
  const { deleteResult } = params;
  if (!deleteResult.leftoverPaths?.length) {
    return [
      {
        kind: "leftover",
        description: `${params.checkoutPath} could not be deleted (${deleteResult.error ?? "unknown error"}) and may still exist; remove it manually.`,
      },
    ];
  }
  log.warn("Forced removal left these behind; a container may still hold the plan", {
    workspaceId: params.workspaceId,
    leftovers: deleteResult.leftoverPaths,
  });
  return deleteResult.leftoverPaths.map((leftover) => ({
    kind: "leftover",
    description:
      leftover === params.planContainer
        ? `The ${leftover} was left behind and may still hold this workspace's plan file; remove the container.`
        : `${leftover} was left behind; remove it manually.`,
  }));
}

/**
 * Another registered workspace whose plan path is `metadata`'s: plans key on the project
 * basename, so a same-named workspace in another project with that basename, on the same plan
 * storage, shares the path, and the plan there may be its live one. Removal and history clears
 * use this one check, so a delete either path makes cannot reach another workspace's plan.
 *
 * Not atomic with the delete that follows, and no lock is held across the two (the config
 * write queue would block every config edit behind a remote rm). A row that leaves in between
 * only keeps a file. A row that joins in between must register `metadata.name` in this plan
 * directory while this workspace is registered under it, and every registration path refuses
 * that name in its preflight (create, rename) or under the config write (fork). The residual
 * window: a create or rename whose preflight ran before this workspace registered the name, and
 * whose registration write does not re-check it (#5181 and the rename race), registers between
 * the registry read and the delete. Their locked re-checks close it.
 */
function findWorkspaceSharingPlanPath(
  registry: readonly FrontendWorkspaceMetadata[],
  workspaceId: string,
  metadata: FrontendWorkspaceMetadata
): FrontendWorkspaceMetadata | undefined {
  return registry.find(
    (other) =>
      other.id !== workspaceId &&
      other.name === metadata.name &&
      sharesPlanDirectory(other, metadata)
  );
}

/** Why the plan deletion before a history-discarding commit refused that commit. */
type PlanFileDeletionError =
  | { type: "runtime_unreachable"; message: string }
  | { type: "delete_failed"; message: string };

/**
 * Random draws before an auto-generated name falls back to a numbered suffix. The pool holds
 * millions of names, so a collision past the first draw means the generator is stubbed.
 */
const AUTO_WORKSPACE_NAME_ATTEMPTS = 10;

/**
 * Docker-style provisional names ("calm-otters-sing") read better than "workspace-N" while
 * auto-naming runs, and do not look like a numbered sequence the user has to manage.
 */
export function generateAutoWorkspaceName(existingNames: ReadonlySet<string>): string {
  let candidate = "";
  for (let attempt = 0; attempt < AUTO_WORKSPACE_NAME_ATTEMPTS; attempt++) {
    candidate = humanId({ separator: "-", capitalize: false });
    if (!existingNames.has(candidate)) return candidate;
  }
  return generateForkBranchName(candidate, [...existingNames]);
}

// Keep short to feel instant, but debounce bursts of file_edit_* tool calls.

// Shared type for workspace-scoped AI settings (model + thinking)
type WorkspaceAISettings = z.infer<typeof WorkspaceAISettingsSchema>;
type WorkspaceAgentAISettings = z.infer<typeof WorkspaceAgentAISettingsSchema>;
type WorkspaceHeartbeatSettings = z.infer<typeof WorkspaceHeartbeatSettingsSchema>;
// intervalMs: null clears the per-workspace override so the global default applies (#5692).
type WorkspaceHeartbeatSettingsUpdate = Omit<Partial<WorkspaceHeartbeatSettings>, "intervalMs"> & {
  intervalMs?: number | null;
};
type WorkspaceGoalDefaultsOverride = z.infer<typeof WorkspaceGoalDefaultsOverrideSchema>;

// Optional fields the update omits keep their stored value: older clients omit reasoning/speed,
// and only sends and workspace creation carry the auto-routing flags.
function mergeAgentAISettings(
  prev: WorkspaceAgentAISettings | undefined,
  next: WorkspaceAgentAISettings
): WorkspaceAgentAISettings {
  const reasoningMode = next.reasoningMode ?? prev?.reasoningMode;
  const serviceTier = next.serviceTier ?? prev?.serviceTier;
  const autoModelRouting = next.autoModelRouting ?? prev?.autoModelRouting;
  const autoThinkingLevel = next.autoThinkingLevel ?? prev?.autoThinkingLevel;
  return {
    model: next.model,
    thinkingLevel: next.thinkingLevel,
    ...(reasoningMode != null ? { reasoningMode } : {}),
    ...(serviceTier != null ? { serviceTier } : {}),
    ...(autoModelRouting === true ? { autoModelRouting } : {}),
    ...(autoThinkingLevel === true ? { autoThinkingLevel } : {}),
  };
}

interface AgentAISettingsUpdateOptions {
  persistSelectedAgentId?: boolean;
  pinIntent?: AiSelectionIntent;
  pinsOnly?: boolean;
}

interface AgentAISettingsUpdatePlan {
  /** The merged settings to store for the agent, or undefined to leave its bucket alone. */
  nextAgentSettings: WorkspaceAgentAISettings | undefined;
  /** The task's pins after the update; the same reference when nothing is pinned. */
  nextPins: TaskAiPins | undefined;
  /** Whether the update selects the agent as the workspace's current agent. */
  selectAgent: boolean;
}

// Pins apply only to new-style agent tasks (taskAiPins present; legacy tasks stay
// frozen) and only for the task's own agent. Same reference = nothing to pin.
function nextTaskAiPins(
  entry: Workspace,
  agentId: string,
  aiSettings: WorkspaceAgentAISettings | null,
  pinIntent: AiSelectionIntent | undefined
): TaskAiPins | undefined {
  if (
    pinIntent == null ||
    aiSettings == null ||
    entry.taskAiPins == null ||
    agentId !== resolveTaskAgentIdForResume(entry)
  ) {
    return entry.taskAiPins;
  }
  return applyAiSelectionIntentToPins(entry.taskAiPins, pinIntent, aiSettings);
}

/**
 * What persisting `aiSettings` for `agentId` writes to `entry`. The snapshot fast path and
 * the serialized write both plan with it, so they always agree on what changes.
 */
function planAgentAISettingsUpdate(
  entry: Workspace,
  agentId: string,
  aiSettings: WorkspaceAgentAISettings | null,
  options: AgentAISettingsUpdateOptions | undefined
): AgentAISettingsUpdatePlan {
  const pinsOnly = options?.pinsOnly === true;
  const prev = entry.aiSettingsByAgent?.[agentId];
  return {
    nextAgentSettings:
      aiSettings != null && !pinsOnly ? mergeAgentAISettings(prev, aiSettings) : undefined,
    nextPins: nextTaskAiPins(entry, agentId, aiSettings, options?.pinIntent),
    selectAgent: !pinsOnly && options?.persistSelectedAgentId === true,
  };
}

function agentAISettingsUpdateChanges(
  entry: Workspace,
  agentId: string,
  plan: AgentAISettingsUpdatePlan
): boolean {
  return (
    (plan.nextAgentSettings != null &&
      !isDeepStrictEqual(entry.aiSettingsByAgent?.[agentId], plan.nextAgentSettings)) ||
    (plan.selectAgent && entry.agentId !== agentId) ||
    plan.nextPins !== entry.taskAiPins
  );
}

interface HeartbeatWorkspaceConfigEntry {
  normalizedWorkspaceId: string;
  /** Project/workspace paths so editConfig transforms can re-find the FRESH entry. */
  projectPath: string;
  workspacePath: string;
  config: ProjectsConfig;
  /**
   * Entry from the pre-read snapshot: valid for read paths and input validation only.
   * Mutations must re-resolve the entry from fresh config inside editConfig — persisting
   * a stale snapshot loses concurrent edits (e.g. resurrects removed workspaces).
   */
  workspaceEntry: Workspace;
}
interface HeartbeatExecutionRequest {
  contextMode: HeartbeatContextMode;
  schedulePolicy: HeartbeatSchedulePolicy;
  sendOptions: SendMessageOptions;
  heartbeatPrompt: string;
  muxMetadata: Extract<MuxMessageMetadata, { type: "heartbeat-request" }>;
  followUp: CompactionFollowUpRequest;
  /**
   * True once this firing must not start: the heartbeat is unset or disabled (see
   * isHeartbeatOff), or HeartbeatService's slot went stale after a cadence edit (#5519).
   */
  firingStale: () => boolean;
  /** Records heartbeat.dispatched once, when the heartbeat's send is accepted. */
  onAccepted: () => void;
}

/** A send that first compacts or resets the context: a heartbeat or a durable watcher wake. */
interface ContextModeDispatch {
  /** Names the sender in errors and logs. */
  label: string;
  followUp: CompactionFollowUpRequest;
  resetBoundaryText: string;
  compactingStatus: { emoji: string; message: string };
  /** True once the send must not start. */
  admissionStale?: () => boolean;
  onAccepted: () => Promise<void> | void;
}

type WorktreeArchiveSnapshotLifecycleService = Pick<
  WorktreeArchiveSnapshotService,
  | "preflightSnapshotForArchive"
  | "captureSnapshotForArchive"
  | "restoreSnapshotAfterUnarchive"
  | "getUnsupportedUntrackedPaths"
>;
// Trim and normalize a heartbeat message for storage. Accepts `unknown` so it safely handles
// both user input (string | undefined) and persisted config values that may have been corrupted.
function isWorkflowInvocationMessage(message: MuxMessage, runId: string): boolean {
  if (
    message.metadata?.muxMetadata?.type === WORKFLOW_RUN_CARD_DISPLAY_METADATA_TYPE &&
    message.metadata.muxMetadata.runId === runId
  ) {
    return true;
  }

  return message.parts.some((part) => {
    // A workflow_resume call re-attaches the agent to an existing run, so it counts as the
    // current invocation for background-continuation supersession checks too.
    if (part.type !== "dynamic-tool" || !isWorkflowRunEmittingToolName(part.toolName)) {
      return false;
    }
    if (part.state !== "output-available") {
      return false;
    }
    const output = part.output;
    return (
      output != null &&
      typeof output === "object" &&
      (output as Record<string, unknown>).runId === runId
    );
  });
}

function isTerminalWorkflowToolResultMessage(message: MuxMessage, runId: string): boolean {
  return message.parts.some(
    (part) =>
      part.type === "dynamic-tool" &&
      part.state === "output-available" &&
      isTerminalWorkflowRunToolOutput(part.toolName, part.output, runId)
  );
}

function isWorkflowResultContinuationMessage(message: MuxMessage, runId: string): boolean {
  return (
    message.metadata?.muxMetadata?.type === WORKFLOW_RESULT_METADATA_TYPE &&
    message.metadata.muxMetadata.runId === runId
  );
}

/**
 * The terminal-attention drain delivers workflow results as one synthetic user prompt that may
 * coalesce several runs, so it carries no per-run workflow-result metadata. If a crash lands
 * between the send's durable acceptance and the settled-marker write, the next sweep re-queues
 * the run; recognizing the accepted row as consumption is what settles it without a re-send.
 * Only synthetic rows qualify: a manual user message is a supersession boundary and is
 * classified before this check runs.
 */
function isCoalescedWorkflowResultMessage(message: MuxMessage, runId: string): boolean {
  if (message.role !== "user" || message.metadata?.synthetic !== true) {
    return false;
  }
  return message.parts.some(
    (part) => part.type === "text" && textContainsWorkflowResultPayload(part.text, runId)
  );
}

function isTerminalWorkflowTaskAwaitResultMessage(message: MuxMessage, runId: string): boolean {
  if (message.role !== "assistant") {
    return false;
  }

  return message.parts.some((part) => {
    if (part.type !== "dynamic-tool" || part.toolName !== "task_await") {
      return false;
    }
    if (part.state !== "output-available") {
      return false;
    }
    const output = part.output;
    if (output == null || typeof output !== "object") {
      return false;
    }
    const results = (output as Record<string, unknown>).results;
    if (!Array.isArray(results)) {
      return false;
    }
    return results.some((result) => {
      if (result == null || typeof result !== "object") {
        return false;
      }
      return isTerminalWorkflowTaskAwaitRecord(result as Record<string, unknown>, runId);
    });
  });
}

function sanitizeHeartbeatMessage(message: unknown): string | undefined {
  if (typeof message !== "string") {
    return undefined;
  }

  const trimmedMessage = message.trim();
  if (trimmedMessage.length === 0) {
    return undefined;
  }

  return trimmedMessage;
}

function isHeartbeatContextMode(value: unknown): value is HeartbeatContextMode {
  return (
    typeof value === "string" &&
    HEARTBEAT_CONTEXT_MODE_VALUES.some((candidate) => candidate === value)
  );
}

function sanitizeHeartbeatContextMode(value: unknown): HeartbeatContextMode {
  return isHeartbeatContextMode(value) ? value : HEARTBEAT_DEFAULT_CONTEXT_MODE;
}

function sanitizeHeartbeatIntervalMs(intervalMs: unknown, defaultIntervalMs: number): number {
  assert(
    Number.isInteger(defaultIntervalMs) &&
      defaultIntervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
      defaultIntervalMs <= HEARTBEAT_MAX_INTERVAL_MS,
    "sanitizeHeartbeatIntervalMs requires a supported default interval"
  );

  if (
    typeof intervalMs === "number" &&
    Number.isInteger(intervalMs) &&
    intervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
    intervalMs <= HEARTBEAT_MAX_INTERVAL_MS
  ) {
    return intervalMs;
  }

  return defaultIntervalMs;
}

function isSupportedHeartbeatIntervalMs(intervalMs: unknown): intervalMs is number {
  return (
    typeof intervalMs === "number" &&
    Number.isInteger(intervalMs) &&
    intervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
    intervalMs <= HEARTBEAT_MAX_INTERVAL_MS
  );
}

/**
 * Persisted heartbeat settings, cleaned. intervalMs stays sparse: an absent (or invalid)
 * interval means "follow the global default", so the dialog can tell an override from the
 * default (#5692). Use withEffectiveHeartbeatInterval where a concrete interval is needed.
 */
function normalizeHeartbeatSettings(
  settings: Partial<WorkspaceHeartbeatSettings> | null | undefined
): WorkspaceHeartbeatSettings | null {
  if (!settings) {
    return null;
  }

  const message = sanitizeHeartbeatMessage(settings.message);
  return {
    enabled: settings.enabled === true,
    ...(isSupportedHeartbeatIntervalMs(settings.intervalMs)
      ? { intervalMs: settings.intervalMs }
      : {}),
    contextMode: sanitizeHeartbeatContextMode(settings.contextMode),
    ...(message != null ? { message } : {}),
    // trigger/whenBusy stay sparse: unset values are never materialized so read-time
    // defaulting (resolveHeartbeatSchedulePolicy) keeps working and "never touched"
    // remains distinguishable from an explicit choice.
    ...(isHeartbeatTrigger(settings.trigger) ? { trigger: settings.trigger } : {}),
    ...(isHeartbeatWhenBusy(settings.whenBusy) ? { whenBusy: settings.whenBusy } : {}),
    ...(isValidHeartbeatScheduleUpdatedAt(settings.scheduleUpdatedAt)
      ? { scheduleUpdatedAt: settings.scheduleUpdatedAt }
      : {}),
  };
}

function withEffectiveHeartbeatInterval(
  settings: WorkspaceHeartbeatSettings,
  defaultIntervalMs: number
): WorkspaceHeartbeatSettings & { intervalMs: number } {
  return { ...settings, intervalMs: settings.intervalMs ?? defaultIntervalMs };
}

type WorkspaceRuntimeStatus = "running" | "stopped" | "unknown" | "unsupported";

/** Narrow DevTools cleanup surface used on archive/remove and by the startup sweep. */
type WorkspaceDevToolsCleanup = Pick<DevToolsService, "hasWorkspaceData" | "removeWorkspaceData">;
/**
 * Narrow overrides surface: stale plugin-key sanitization on registration,
 * fork-time copy, and the per-workspace lock rename holds across its checkout move.
 */
type WorkspaceServiceMcpOverridesPort = Pick<
  WorkspaceMcpOverridesService,
  "prunePluginOverrideKeys" | "copyOverridesToForkedCheckout" | "acquireWorkspaceLock"
>;
const POST_COMPACTION_METADATA_REFRESH_DEBOUNCE_MS = 100;

const DESCENDANT_WORKSPACE_REMOVE_ERROR =
  "This workspace has descendant sub-agent workspaces. Remove those descendants deepest-first before removing their parent.";
const ACTIVE_DESCENDANT_ARCHIVE_ERROR =
  "This workspace has active descendant sub-agents. Stop them before archiving their parent.";
const MULTI_PROJECT_WORKSPACES_DISABLED_ERROR = "Multi-project workspaces experiment is disabled";
// Archive stops this backend's own stream, terminals and MCP servers itself, and so its own
// background processes and in-flight one-off commands (#4857). Its own init is aborted and awaited
// before the gate, so an init lease still held there is a new one and refuses.
const ARCHIVE_OWN_ACTIVITY_POLICY = {
  ignoreKinds: new Set<WorkspaceUseKind>(["turn", "terminal", "editor", "mcp", "exec"]),
  backgroundProcesses: "allow",
} as const;

/** A Coder workspace Xum created for this workspace (not an existing one it connected to). */
function isDedicatedCoderRuntime(runtimeConfig: RuntimeConfig | undefined): boolean {
  return (
    runtimeConfig != null &&
    isSSHRuntime(runtimeConfig) &&
    runtimeConfig.coder != null &&
    runtimeConfig.coder.existingWorkspace !== true &&
    (runtimeConfig.coder.workspaceName?.trim() ?? "") !== ""
  );
}

/**
 * The runtime of a workspace that borrows another's checkout. A dedicated Coder workspace stays
 * its owner's: the borrower marks it existing, as a Coder fork does, so archiving or removing the
 * borrower never stops or deletes it.
 */
function borrowedCheckoutRuntimeConfig(runtimeConfig: RuntimeConfig): RuntimeConfig {
  if (
    !isDedicatedCoderRuntime(runtimeConfig) ||
    !isSSHRuntime(runtimeConfig) ||
    runtimeConfig.coder == null
  ) {
    return runtimeConfig;
  }
  return { ...runtimeConfig, coder: { ...runtimeConfig.coder, existingWorkspace: true } };
}

/** What archiving does to the dedicated Coder workspace Xum created for this workspace. */
function remoteBoxArchiveBehavior(
  metadata: WorkspaceMetadata | undefined,
  coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior
): CoderWorkspaceArchiveBehavior {
  return isDedicatedCoderRuntime(metadata?.runtimeConfig) ? coderWorkspaceArchiveBehavior : "keep";
}

/**
 * Whether archiving takes the structural mutation gate (#4476): it deletes the managed checkout,
 * or stops or deletes a dedicated Coder workspace (#4871).
 */
function archiveTakesMutationGate(
  metadata: WorkspaceMetadata,
  worktreeArchiveBehavior: WorktreeArchiveBehavior,
  coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior
): boolean {
  return (
    archiveDeletesManagedWorktree(metadata, worktreeArchiveBehavior) ||
    remoteBoxArchiveBehavior(metadata, coderWorkspaceArchiveBehavior) !== "keep"
  );
}
// #4476: removal stops this backend's own stream, terminals, MCP servers, init hook and background
// processes itself (it waits for the init). So it ignores those, and its own in-flight one-off
// commands (#4857): removal never waited for them, and removingWorkspaces refuses new ones.
const REMOVAL_OWN_ACTIVITY_POLICY = {
  ignoreKinds: new Set<WorkspaceUseKind>(["turn", "terminal", "editor", "mcp", "init", "exec"]),
  backgroundProcesses: "allow",
} as const;

/**
 * A failed rollback after a rejected registration write (#4745) is logged, never thrown: the
 * caller must still fail with the original write error, not the cleanup's.
 */
function logRegistrationRollbackFailure(workspaceId: string, error: unknown): void {
  log.error("Failed to roll back after the workspace registration write rejected", {
    workspaceId,
    error: getErrorMessage(error),
  });
}

/**
 * Outcome of a creation rollback: whether the config entry is provably gone, and the paths it
 * tried to delete but could not (checkouts, the multi-project container). A leftover can collide
 * with a retry under the same name, so the caller reports it instead of only logging it (#4899).
 */
interface CreationRollbackResult {
  entryGone: boolean;
  leftovers: string[];
}

/** The backend naming of a workspace created before its generated name existed. */
interface CreationNaming {
  /** The generated identity, or why there is none (failure, timeout, abort). Never rejects. */
  readonly outcome: Promise<Result<GenerateWorkspaceIdentityResult, string>>;
  /**
   * Called once when create() settles: true when it returned the workspace, so the title may
   * apply; false aborts the naming.
   */
  settleCreation(created: boolean): void;
  /** Called once the branch is final: renamed, kept, or never to be renamed. Idempotent. */
  settleBranch(): void;
}

/** Why a backend-generated branch name cannot replace the provisional one, if it cannot. */
function refuseGeneratedBranchName(generated: string, provisional: string): string | undefined {
  const validation = validateWorkspaceBranchName(generated);
  if (!validation.valid) return validation.error ?? "invalid generated branch name";
  return generated === provisional ? "the generated name is the same" : undefined;
}

function describeRollbackLeftovers(leftovers: readonly string[]): string {
  assert(leftovers.length > 0, "describeRollbackLeftovers requires at least one leftover");
  return `The workspace could not be fully cleaned up: ${leftovers.join(", ")}; delete ${leftovers.length === 1 ? "it" : "them"} before retrying.`;
}

/** The error a creation reports after a rollback, naming what the rollback left behind. */
function withRollbackLeftovers(error: string, leftovers: readonly string[]): string {
  return leftovers.length === 0 ? error : `${error} ${describeRollbackLeftovers(leftovers)}`;
}

/**
 * After a rejected registration write (#4745) the creation rethrows the write's own error; this
 * extends it with the rollback's leftovers. A rollback that threw reports none (it is logged).
 */
function registrationErrorWithLeftovers(
  error: unknown,
  rollback: CreationRollbackResult | null
): unknown {
  if (rollback == null || rollback.leftovers.length === 0) return error;
  return new Error(withRollbackLeftovers(getErrorMessage(error), rollback.leftovers));
}

function buildArchiveLossyUntrackedFilesConfirmation(
  paths: readonly string[]
): ArchiveLossyUntrackedFilesConfirmation {
  const normalizedPaths = normalizeArchiveUntrackedPaths(paths);
  assert(
    normalizedPaths.length > 0,
    "buildArchiveLossyUntrackedFilesConfirmation: expected at least one untracked path"
  );
  return {
    kind: "confirm-lossy-untracked-files",
    paths: normalizedPaths,
  };
}

function isArchiveLossyUntrackedFilesConfirmation(
  value: unknown
): value is ArchiveLossyUntrackedFilesConfirmation {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const maybeConfirmation: { kind?: unknown; paths?: unknown } = value;
  return (
    maybeConfirmation.kind === "confirm-lossy-untracked-files" &&
    Array.isArray(maybeConfirmation.paths) &&
    maybeConfirmation.paths.every((path) => typeof path === "string")
  );
}

const WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE =
  "Workflow start canceled while waiting for workspace to become idle.";

// Returned by sendMessage when an idle-only (requireIdle) send is skipped because the
// workspace became active. This is an expected race, not a compaction failure, so the
// idle-compaction loop must not count it toward suppression.
const IDLE_ONLY_BUSY_SKIP_MESSAGE = "Workspace is busy; idle-only send was skipped.";

async function waitForAgentSessionIdle(session: AgentSession, signal?: AbortSignal): Promise<void> {
  assert(session instanceof AgentSession, "waitForAgentSessionIdle requires an AgentSession");
  try {
    await session.waitForIdle(signal);
  } catch (error) {
    if (signal?.aborted === true) {
      throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
    }
    throw new Error(getErrorMessage(error));
  }
}

interface FileCompletionsCacheEntry {
  index: FileCompletionsIndex;
  fetchedAt: number;
  refreshing?: Promise<void>;
}

function parseFileCompletionPaths(stdout: string): string[] {
  return (
    stdout
      .split("\n")
      .map((line) => line.trim())
      // File @mentions are whitespace-delimited, so we exclude spaced paths from autocomplete.
      .filter((filePath) => Boolean(filePath) && !/\s/.test(filePath))
  );
}

interface ArchiveMergedInProjectResult {
  archivedWorkspaceIds: string[];
  skippedWorkspaceIds: string[];
  errors: Array<{ workspaceId: string; error: string }>;
}

interface ProjectGitStatusResult {
  projectPath: string;
  projectName: string;
  gitStatus: GitStatus | null;
  error: string | null;
}

interface ExecuteBashOptions {
  timeout_secs?: number | null;
  cwdMode?: "default" | "repo-root" | null;
  repoRootProjectPath?: string | null;
}

/**
 * Checks if an error indicates a workspace name collision
 */
function isWorkspaceNameCollision(error: string | undefined): boolean {
  return error?.includes("Workspace already exists") ?? false;
}

/**
 * Generates a unique workspace name by appending a random suffix
 */
function appendCollisionSuffix(baseName: string): string {
  const suffix = Math.random().toString(36).substring(2, 6);
  return `${baseName}-${suffix}`;
}

const MAX_REGENERATE_TITLE_RECENT_TURNS = 3;

interface WorkspaceTitleContextTurn {
  role: "user" | "assistant";
  text: string;
  /** Token Budget warnings stay in the context but never name the latest user request. */
  contextBudgetWarning?: true;
}

interface WorkspaceTitleConversationContext {
  conversationContext: string | undefined;
  latestUserText: string | undefined;
}

function extractMuxMessageText(message: MuxMessage): string {
  const text =
    message.parts
      ?.filter((part) => part.type === "text")
      .map((part) => part.text.trim())
      .filter((partText) => partText.length > 0)
      .join("\n") ?? "";
  return text;
}

function collectWorkspaceTitleContextTurns(
  messages: readonly MuxMessage[]
): WorkspaceTitleContextTurn[] {
  const turns: WorkspaceTitleContextTurn[] = [];

  // Hidden records must not select the naming objective or consume the title's turn budget.
  for (const message of messages) {
    if (
      isModelHiddenMessage(message) ||
      (message.role !== "user" && message.role !== "assistant")
    ) {
      continue;
    }

    const text = extractMuxMessageText(message);
    if (!text) {
      continue;
    }

    turns.push({
      role: message.role,
      text,
      ...(isContextBudgetWarningMessage(message) ? { contextBudgetWarning: true as const } : {}),
    });
  }

  return turns;
}

function formatWorkspaceTitleContextTurns(turns: readonly WorkspaceTitleContextTurn[]): string {
  return turns
    .map(
      (turn, index) =>
        `Turn ${index + 1} (${turn.role === "user" ? "User" : "Assistant"}):\n${turn.text}`
    )
    .join("\n\n");
}

function buildWorkspaceTitleConversationContext(
  turns: readonly WorkspaceTitleContextTurn[]
): WorkspaceTitleConversationContext {
  const firstUserIndex = turns.findIndex((turn) => turn.role === "user");

  let latestUserText: string | undefined;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user" && !turns[i].contextBudgetWarning) {
      latestUserText = turns[i].text;
      break;
    }
  }

  const selectedIndexes = new Set<number>();
  if (firstUserIndex >= 0) {
    selectedIndexes.add(firstUserIndex);
  }
  const recentStartIndex = Math.max(0, turns.length - MAX_REGENERATE_TITLE_RECENT_TURNS);
  for (let i = recentStartIndex; i < turns.length; i++) {
    selectedIndexes.add(i);
  }

  const selectedTurns = [...selectedIndexes].sort((a, b) => a - b).map((index) => turns[index]);
  const omittedTurns = turns.length - selectedTurns.length;

  // If there is only the first user message, avoid adding a redundant conversation block.
  if (selectedTurns.length <= 1 && omittedTurns === 0) {
    return { conversationContext: undefined, latestUserText };
  }

  const formattedTurns = formatWorkspaceTitleContextTurns(selectedTurns);
  const omissionSummary =
    omittedTurns > 0
      ? `Note: ${omittedTurns} earlier conversation turn${omittedTurns === 1 ? "" : "s"} omitted for brevity.`
      : undefined;

  return {
    conversationContext: omissionSummary
      ? `${omissionSummary}\n\n${formattedTurns}`
      : formattedTurns,
    latestUserText,
  };
}

/**
 * Find the highest sequential number among items that match `prefix<digits>trailingSuffix`.
 * Returns 0 when no items match.
 */
function findMaxSequentialNumber(items: string[], prefix: string, trailingSuffix = ""): number {
  let max = 0;
  for (const item of items) {
    if (!item.startsWith(prefix)) continue;
    if (trailingSuffix && !item.endsWith(trailingSuffix)) continue;

    const numberStr = trailingSuffix
      ? item.slice(prefix.length, -trailingSuffix.length)
      : item.slice(prefix.length);
    if (!/^\d+$/.test(numberStr)) continue;

    const n = Number(numberStr);
    if (n > max) max = n;
  }
  return max;
}

function deriveForkFamilyBaseName(metadata: { name: string; forkFamilyBaseName?: string }): string {
  if (metadata.forkFamilyBaseName) {
    return metadata.forkFamilyBaseName;
  }

  const legacyForkMatch = /^(.*)-fork-\d+$/.exec(metadata.name);
  if (legacyForkMatch) {
    return legacyForkMatch[1];
  }

  return metadata.name;
}

/**
 * Generate a unique fork branch name from a stable fork family base name.
 * Scans existing workspace names for both the new `{base}-{N}` pattern and the legacy
 * `{base}-fork-{N}` pattern so numbering continues cleanly across upgrades.
 */
export function generateForkBranchName(
  forkFamilyBaseName: string,
  existingNames: string[]
): string {
  const nextForkNumber = Math.max(
    findMaxSequentialNumber(existingNames, `${forkFamilyBaseName}-`),
    findMaxSequentialNumber(existingNames, `${forkFamilyBaseName}-fork-`)
  );
  return `${forkFamilyBaseName}-${nextForkNumber + 1}`;
}

/**
 * Generate a forked workspace title by appending a " (N)" suffix to the parent title.
 * Scans existing titles in the same project to pick the next available number.
 */
export function generateForkTitle(parentTitle: string, existingTitles: string[]): string {
  // Strip any existing " (N)" suffix from the parent title to get the base
  const base = parentTitle.replace(/ \(\d+\)$/, "");
  const prefix = `${base} (`;
  // If parent title itself exists in the list (without suffix), start at (1)
  // Otherwise continue from the highest found suffix
  return `${base} (${findMaxSequentialNumber(existingTitles, prefix, ")") + 1})`;
}

async function copyIfExists(sourcePath: string, destinationPath: string): Promise<void> {
  try {
    await fsPromises.copyFile(sourcePath, destinationPath);
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) {
      throw error;
    }
  }
}

/**
 * Newest row timestamp in a workspace's history, or undefined when no row has one.
 * A fork's copied rows end here: every row the fork writes later is newer.
 */
async function getNewestHistoryTimestamp(
  historyService: HistoryService,
  workspaceId: string
): Promise<number | undefined> {
  let newest: number | undefined;
  // Full scan: idle compaction keeps an older recency timestamp, so rows are not
  // timestamp-ordered and the tail alone cannot give the maximum.
  const result = await historyService.iterateFullHistory(workspaceId, "forward", (messages) => {
    for (const message of messages) {
      const timestamp = message.metadata?.timestamp;
      if (typeof timestamp === "number" && Number.isSafeInteger(timestamp)) {
        newest = Math.max(newest ?? timestamp, timestamp);
      }
    }
  });
  if (!result.success) throw new Error(result.error);
  return newest;
}

async function resetForkedSessionUsage(
  historyService: HistoryService,
  sessionUsageService: SessionUsageService | undefined,
  workspaceId: string,
  sessionDir: string
): Promise<void> {
  // After the history copy, truncation and partial snapshot: the fork boundary is the
  // newest copied row, not the reset time, so a first turn in the same millisecond as the
  // reset still counts as the fork's own. No timestamped row: no marker (all turns shown).
  const forkedAt = await getNewestHistoryTimestamp(historyService, workspaceId);
  if (sessionUsageService) {
    await sessionUsageService.resetSessionUsage(workspaceId, forkedAt);
    return;
  }

  await fsPromises.writeFile(
    path.join(sessionDir, "session-usage.json"),
    JSON.stringify({ byModel: {}, version: 1, forkedAt }, null, 2)
  );
}

async function materializeForkedPartialSnapshot(params: {
  historyService: HistoryService;
  partialSnapshot: MuxMessage | null;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
}): Promise<void> {
  if (!params.partialSnapshot) {
    return;
  }

  // Forking must be read-only with respect to the source workspace. During tool calls
  // such as task_await, deleting or committing the source partial can make the live
  // parent turn look interrupted. Instead, copy the partial into the fork and finalize
  // only that snapshot so the child has no inherited live-stream state. The snapshot
  // is captured before fork checkout/copy I/O so a parent stream that finishes mid-fork
  // cannot make the child miss the latest visible assistant state.
  const writeResult = await params.historyService.writePartial(
    params.targetWorkspaceId,
    params.partialSnapshot
  );
  if (!writeResult.success) {
    log.warn("Failed to snapshot source partial into fork", {
      sourceWorkspaceId: params.sourceWorkspaceId,
      targetWorkspaceId: params.targetWorkspaceId,
      error: writeResult.error,
    });
    return;
  }

  const commitResult = await params.historyService.commitPartial(params.targetWorkspaceId);
  if (!commitResult.success) {
    log.warn("Failed to finalize forked partial snapshot", {
      sourceWorkspaceId: params.sourceWorkspaceId,
      targetWorkspaceId: params.targetWorkspaceId,
      error: commitResult.error,
    });
    await params.historyService.deletePartial(params.targetWorkspaceId);
  }
}

function getOldestSequencedMessage(
  messages: readonly MuxMessage[]
): { message: MuxMessage; historySequence: number } | null {
  let oldest: { message: MuxMessage; historySequence: number } | null = null;

  for (const message of messages) {
    const historySequence = message.metadata?.historySequence;
    if (!isNonNegativeInteger(historySequence)) {
      continue;
    }

    if (oldest === null || historySequence < oldest.historySequence) {
      oldest = { message, historySequence };
    }
  }

  return oldest;
}

interface WorkspaceHistoryLoadMoreCursor {
  beforeHistorySequence: number;
  beforeMessageId?: string | null;
}

interface WorkspaceHistoryLoadMoreResult {
  messages: WorkspaceChatMessage[];
  nextCursor: WorkspaceHistoryLoadMoreCursor | null;
  hasOlder: boolean;
  notPageable?: boolean;
  /** Bash-only: the side-log records of the page's rows. */
  bridgeCalls?: BridgeCallRecord[];
}

function isCompactedSummaryMessage(message: MuxMessage): boolean {
  return isDurableCompactedMarker(message.metadata?.compacted);
}

function getNextCompactionEpochForAppendBoundary(
  workspaceId: string,
  messages: MuxMessage[]
): number {
  let epochCursor = 0;

  for (const message of messages) {
    const metadata = message.metadata;
    if (!metadata) {
      continue;
    }

    const isCompactedSummary = isCompactedSummaryMessage(message);
    const hasBoundaryMarker = metadata.compactionBoundary === true;
    const epoch = metadata.compactionEpoch;

    if (hasBoundaryMarker && !isCompactedSummary) {
      // Self-healing read path: skip malformed persisted boundary markers.
      // Boundary markers are only valid on compacted summaries.
      log.warn("Skipping malformed compaction boundary while deriving next epoch", {
        workspaceId,
        messageId: message.id,
        reason: "compactionBoundary set on non-compacted message",
      });
      continue;
    }

    if (!isCompactedSummary) {
      continue;
    }

    if (hasBoundaryMarker) {
      if (!isPositiveInteger(epoch)) {
        // Self-healing read path: invalid boundary metadata should not brick compaction.
        log.warn("Skipping malformed compaction boundary while deriving next epoch", {
          workspaceId,
          messageId: message.id,
          reason: "compactionBoundary missing positive integer compactionEpoch",
        });
        continue;
      }
      epochCursor = Math.max(epochCursor, epoch);
      continue;
    }

    if (epoch === undefined) {
      // Legacy compacted summaries predate compactionEpoch metadata.
      epochCursor += 1;
      continue;
    }

    if (!isPositiveInteger(epoch)) {
      // Self-healing read path: malformed compactionEpoch should not crash compaction.
      log.warn("Skipping malformed compactionEpoch while deriving next epoch", {
        workspaceId,
        messageId: message.id,
        reason: "compactionEpoch must be a positive integer when present",
      });
      continue;
    }

    epochCursor = Math.max(epochCursor, epoch);
  }

  const nextEpoch = epochCursor + 1;
  assert(nextEpoch > 0, "next compaction epoch must be positive");
  return nextEpoch;
}

async function copyFileBestEffort(params: {
  srcPath: string;
  destPath: string;
  logContext: Record<string, unknown>;
}): Promise<boolean> {
  try {
    await fsPromises.mkdir(path.dirname(params.destPath), { recursive: true });
    await fsPromises.copyFile(params.srcPath, params.destPath);
    return true;
  } catch (error: unknown) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return false;
    }

    log.error("Failed to copy session artifact file", {
      ...params.logContext,
      srcPath: params.srcPath,
      destPath: params.destPath,
      error: getErrorMessage(error),
    });
    return false;
  }
}

/**
 * Concatenate source files (skipping missing ones) into destPath.
 * Returns false when no source exists or on write failure.
 */
async function concatFilesBestEffort(params: {
  srcPaths: string[];
  destPath: string;
  logContext: Record<string, unknown>;
}): Promise<boolean> {
  const chunks: Buffer[] = [];
  for (const srcPath of params.srcPaths) {
    try {
      chunks.push(await fsPromises.readFile(srcPath));
    } catch (error: unknown) {
      if (!isErrnoWithCode(error, "ENOENT")) {
        log.error("Failed to read session artifact file for concatenation", {
          ...params.logContext,
          srcPath,
          error: getErrorMessage(error),
        });
      }
    }
  }

  if (chunks.length === 0) {
    return false;
  }

  try {
    await fsPromises.mkdir(path.dirname(params.destPath), { recursive: true });
    await fsPromises.writeFile(params.destPath, Buffer.concat(chunks));
    return true;
  } catch (error: unknown) {
    log.error("Failed to write concatenated session artifact file", {
      ...params.logContext,
      destPath: params.destPath,
      error: getErrorMessage(error),
    });
    return false;
  }
}

async function copyDirIfMissingBestEffort(params: {
  srcDir: string;
  destDir: string;
  logContext: Record<string, unknown>;
}): Promise<void> {
  try {
    try {
      const stat = await fsPromises.stat(params.destDir);
      if (stat.isDirectory()) {
        return;
      }
      // If it's a file, fall through and try to copy (will likely fail).
    } catch (error: unknown) {
      if (!isErrnoWithCode(error, "ENOENT")) {
        throw error;
      }
    }

    // fs.cp creates missing parent folders of destDir itself (Node and Bun).
    await fsPromises.cp(params.srcDir, params.destDir, { recursive: true });
  } catch (error: unknown) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return;
    }

    log.error("Failed to copy session artifact directory", {
      ...params.logContext,
      srcDir: params.srcDir,
      destDir: params.destDir,
      error: getErrorMessage(error),
    });
  }
}

/**
 * Index entries a rollup can merge: a non-empty task id and an object value. Self-healing: the
 * index files are read without per-entry validation, and one malformed entry (e.g. null) would
 * throw in the merge and drop every other entry of the rollup.
 */
function mergeableIndexEntries<T>(entries: Array<[string, T]>): Array<[string, T]> {
  return entries.filter(
    ([taskId, entry]) => taskId.length > 0 && entry != null && typeof entry === "object"
  );
}

function coerceUpdatedAtMs(entry: { createdAtMs?: number; updatedAtMs?: number }): number {
  if (typeof entry.updatedAtMs === "number" && Number.isFinite(entry.updatedAtMs)) {
    return entry.updatedAtMs;
  }

  if (typeof entry.createdAtMs === "number" && Number.isFinite(entry.createdAtMs)) {
    return entry.createdAtMs;
  }

  return 0;
}

function rollUpAncestorWorkspaceIds(params: {
  ancestorWorkspaceIds: string[];
  removedWorkspaceId: string;
  newParentWorkspaceId: string;
}): string[] {
  const filtered = params.ancestorWorkspaceIds.filter((id) => id !== params.removedWorkspaceId);

  // Ensure the roll-up target is first (parent-first ordering).
  if (filtered[0] === params.newParentWorkspaceId) {
    return filtered;
  }

  return [
    params.newParentWorkspaceId,
    ...filtered.filter((id) => id !== params.newParentWorkspaceId),
  ];
}

/**
 * Staged paths referenced by the session's history files. Throws on an unreadable file unless
 * `onUnreadable` is given, in which case that file is reported and its readable siblings still
 * count.
 *
 * The three reads run under `workspaceId`'s history locks so they form one snapshot (#4901):
 * otherwise a sealed-history rotation between them moves rows from chat.jsonl into an archive
 * that was already read. Callers pass the ID of the workspace that owns `sessionDir` and must
 * not hold its history locks (the in-process lock is not re-entrant). Only the reads run under
 * the lock; callers copy files after it is released.
 */
async function collectReferencedStagedAttachmentPaths(input: {
  historyService: HistoryService;
  workspaceId: string;
  sessionDir: string;
  onUnreadable?: (fileName: string, error: unknown) => void;
}): Promise<string[]> {
  assert(
    path.basename(input.sessionDir) === input.workspaceId,
    "history scan locks must belong to the scanned session dir"
  );
  return input.historyService.withHistoryScanLocks(input.workspaceId, async () => {
    const paths = new Set<string>();
    for (const fileName of [CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME, "partial.json"] as const) {
      try {
        // Streamed: every snapshot archive scans the full append-only history.
        for (const stagedPath of await extractStagedAttachmentPathsFromFile(
          path.join(input.sessionDir, fileName),
          input.historyService.files
        )) {
          paths.add(stagedPath);
        }
      } catch (error) {
        if (isErrnoWithCode(error, "ENOENT")) {
          continue;
        }
        if (input.onUnreadable == null) {
          throw error;
        }
        input.onUnreadable(fileName, error);
      }
    }
    return [...paths];
  });
}

interface ChildPatchRollupTarget {
  parentWorkspaceId: string;
  parentSessionDir: string;
  childWorkspaceId: string;
  childSessionDir: string;
  /** The parent's workspace FIFO for its artifact index writes (phase 4: SessionLocks). */
  locks: SessionLocks;
}

type ChildPatchArtifactEntries = Array<[string, SubagentGitPatchArtifact]>;

/**
 * Copy each child task's patch artifact dir into the parent session dir (only when the parent
 * has none yet), refusing any source or destination outside its session dir.
 */
async function copyChildPatchArtifactDirs(
  params: ChildPatchRollupTarget,
  childEntries: ChildPatchArtifactEntries
): Promise<void> {
  for (const [taskId, childEntry] of childEntries) {
    if (!taskId) continue;

    for (const projectArtifact of childEntry.projectArtifacts) {
      if (!projectArtifact.mboxPath) {
        continue;
      }

      const srcDir = path.dirname(projectArtifact.mboxPath);
      const destDir = path.dirname(
        getSubagentGitPatchMboxPath(params.parentSessionDir, taskId, projectArtifact.storageKey)
      );

      if (!isPathInsideDir(params.childSessionDir, srcDir)) {
        log.error("Refusing to roll up patch artifact outside child session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          childSessionDir: params.childSessionDir,
          srcDir,
        });
        continue;
      }

      if (!isPathInsideDir(params.parentSessionDir, destDir)) {
        log.error("Refusing to roll up patch artifact outside parent session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          parentSessionDir: params.parentSessionDir,
          destDir,
        });
        continue;
      }

      await copyDirIfMissingBestEffort({
        srcDir,
        destDir,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "subagent-patches",
          taskId,
          projectPath: projectArtifact.projectPath,
        },
      });
    }
  }
}

/**
 * Merge the child's patch artifact index into the parent's: an entry replaces the parent's
 * only when it is newer, and its mbox paths point at the parent's copies.
 */
async function mergeChildPatchArtifactIndex(
  params: ChildPatchRollupTarget,
  childEntries: ChildPatchArtifactEntries
): Promise<void> {
  await updateSubagentGitPatchArtifactsFile({
    workspaceId: params.parentWorkspaceId,
    workspaceSessionDir: params.parentSessionDir,
    locks: params.locks,
    update: (parentFile) => {
      for (const [taskId, childEntry] of childEntries) {
        if (!taskId) continue;
        const existing = parentFile.artifactsByChildTaskId[taskId] ?? null;

        const childUpdated = coerceUpdatedAtMs(childEntry);
        const existingUpdated = existing ? coerceUpdatedAtMs(existing) : -1;

        if (!existing || childUpdated > existingUpdated) {
          parentFile.artifactsByChildTaskId[taskId] = {
            ...childEntry,
            childTaskId: taskId,
            parentWorkspaceId: params.parentWorkspaceId,
            projectArtifacts: childEntry.projectArtifacts.map((projectArtifact) => ({
              ...projectArtifact,
              mboxPath: projectArtifact.mboxPath
                ? getSubagentGitPatchMboxPath(
                    params.parentSessionDir,
                    taskId,
                    projectArtifact.storageKey
                  )
                : undefined,
            })),
          };
        }
      }
    },
  });
}

async function archiveChildSessionArtifactsIntoParentSessionDir(params: {
  parentWorkspaceId: string;
  parentSessionDir: string;
  childWorkspaceId: string;
  childSessionDir: string;
  /** Task-level model string for the child workspace (optional; persists into transcript artifacts). */
  childTaskModelString?: string;
  /** Task-level thinking/reasoning level for the child workspace (optional; persists into transcript artifacts). */
  childTaskThinkingLevel?: ThinkingLevel;
  /** The parent's workspace FIFO for its artifact index writes (phase 4: SessionLocks). */
  locks: SessionLocks;
}): Promise<void> {
  if (params.parentWorkspaceId.length === 0) {
    return;
  }

  if (params.childWorkspaceId.length === 0) {
    return;
  }

  if (params.parentSessionDir.length === 0 || params.childSessionDir.length === 0) {
    return;
  }

  // 1) Archive the child session transcript (chat.jsonl + partial.json) into the parent session dir
  // BEFORE deleting ~/.xum/sessions/<childWorkspaceId>.
  try {
    const childChatPath = path.join(params.childSessionDir, CHAT_FILE_NAME);
    const childChatArchivePath = path.join(params.childSessionDir, CHAT_ARCHIVE_FILE_NAME);
    const childPartialPath = path.join(params.childSessionDir, "partial.json");

    const archivedChatPath = getSubagentTranscriptChatPath(
      params.parentSessionDir,
      params.childWorkspaceId
    );
    const archivedPartialPath = getSubagentTranscriptPartialPath(
      params.parentSessionDir,
      params.childWorkspaceId
    );

    // Defensive: avoid path traversal in workspace IDs.
    if (!isPathInsideDir(params.parentSessionDir, archivedChatPath)) {
      log.error("Refusing to archive session transcript outside parent session dir", {
        parentWorkspaceId: params.parentWorkspaceId,
        childWorkspaceId: params.childWorkspaceId,
        parentSessionDir: params.parentSessionDir,
        archivedChatPath,
      });
    } else {
      // Sub-agent sessions can auto-compact, which rotates sealed history into
      // chat-archive.jsonl. The archived transcript is a one-time snapshot of a
      // dead workspace, so concatenate archive + active file into a single
      // chat.jsonl for the transcript reader.
      const didCopyChat = await concatFilesBestEffort({
        srcPaths: [childChatArchivePath, childChatPath],
        destPath: archivedChatPath,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "chat.jsonl",
        },
      });

      const didCopyPartial = await copyFileBestEffort({
        srcPath: childPartialPath,
        destPath: archivedPartialPath,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "partial.json",
        },
      });

      const childMetadataPath = path.join(params.childSessionDir, "metadata.json");
      const archivedMetadataPath = path.join(
        params.parentSessionDir,
        "subagent-transcripts",
        params.childWorkspaceId,
        "metadata.json"
      );
      await copyFileBestEffort({
        srcPath: childMetadataPath,
        destPath: archivedMetadataPath,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "metadata.json",
        },
      });

      // Headless usage (status generation, memory sweeps) has no chat row;
      // the archived sidecar is the only way the analytics ETL can restore
      // that spend after clearWorkspace deletes the child's event rows.
      await copyFileBestEffort({
        srcPath: path.join(params.childSessionDir, HEADLESS_USAGE_FILE_NAME),
        destPath: path.join(
          params.parentSessionDir,
          "subagent-transcripts",
          params.childWorkspaceId,
          HEADLESS_USAGE_FILE_NAME
        ),
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: HEADLESS_USAGE_FILE_NAME,
        },
      });

      if (didCopyChat || didCopyPartial) {
        const nowMs = Date.now();

        const model =
          typeof params.childTaskModelString === "string" &&
          params.childTaskModelString.trim().length > 0
            ? params.childTaskModelString.trim()
            : undefined;
        const thinkingLevel = coerceThinkingLevel(params.childTaskThinkingLevel);

        await upsertSubagentTranscriptArtifactIndexEntry({
          workspaceId: params.parentWorkspaceId,
          workspaceSessionDir: params.parentSessionDir,
          locks: params.locks,
          childTaskId: params.childWorkspaceId,
          updater: (existing) => ({
            childTaskId: params.childWorkspaceId,
            parentWorkspaceId: params.parentWorkspaceId,
            createdAtMs: existing?.createdAtMs ?? nowMs,
            updatedAtMs: nowMs,
            model: model ?? existing?.model,
            thinkingLevel: thinkingLevel ?? existing?.thinkingLevel,
            chatPath: didCopyChat ? archivedChatPath : existing?.chatPath,
            partialPath: didCopyPartial ? archivedPartialPath : existing?.partialPath,
          }),
        });
      }
    }
  } catch (error: unknown) {
    log.error("Failed to archive child transcript into parent session dir", {
      parentWorkspaceId: params.parentWorkspaceId,
      childWorkspaceId: params.childWorkspaceId,
      error: getErrorMessage(error),
    });
  }

  // 2) Roll up nested subagent artifacts from the child session dir into the parent session dir.
  // This preserves grandchild artifacts when intermediate subagent workspaces are cleaned up.

  // --- subagent-patches.json + subagent-patches/<taskId>/...
  try {
    const childArtifacts = await readSubagentGitPatchArtifactsFile(params.childSessionDir);
    const childEntries = Object.entries(childArtifacts.artifactsByChildTaskId);

    await copyChildPatchArtifactDirs(params, childEntries);

    if (childEntries.length > 0) {
      await mergeChildPatchArtifactIndex(params, childEntries);
    }
  } catch (error: unknown) {
    log.error("Failed to roll up subagent patch artifacts into parent", {
      parentWorkspaceId: params.parentWorkspaceId,
      childWorkspaceId: params.childWorkspaceId,
      error: getErrorMessage(error),
    });
  }

  // --- subagent-reports.json + subagent-reports/<taskId>/...
  try {
    const childArtifacts = await readSubagentReportArtifactsFile(params.childSessionDir);
    const childEntries = Object.entries(childArtifacts.artifactsByChildTaskId);

    for (const [taskId] of childEntries) {
      if (!taskId) continue;

      const srcDir = path.dirname(getSubagentReportArtifactPath(params.childSessionDir, taskId));
      const destDir = path.dirname(getSubagentReportArtifactPath(params.parentSessionDir, taskId));

      if (!isPathInsideDir(params.childSessionDir, srcDir)) {
        log.error("Refusing to roll up report artifact outside child session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          childSessionDir: params.childSessionDir,
          srcDir,
        });
        continue;
      }

      if (!isPathInsideDir(params.parentSessionDir, destDir)) {
        log.error("Refusing to roll up report artifact outside parent session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          parentSessionDir: params.parentSessionDir,
          destDir,
        });
        continue;
      }

      await copyDirIfMissingBestEffort({
        srcDir,
        destDir,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "subagent-reports",
          taskId,
        },
      });
    }

    if (childEntries.length > 0) {
      await updateSubagentReportArtifactsFile({
        workspaceId: params.parentWorkspaceId,
        workspaceSessionDir: params.parentSessionDir,
        locks: params.locks,
        update: (parentFile) => {
          // rollUpAncestorWorkspaceIds reads the array, so an entry without one is skipped too.
          const mergeable = mergeableIndexEntries(childEntries).filter(([, entry]) =>
            Array.isArray(entry.ancestorWorkspaceIds)
          );
          for (const [taskId, childEntry] of mergeable) {
            const existing = parentFile.artifactsByChildTaskId[taskId] ?? null;
            const childUpdated = coerceUpdatedAtMs(childEntry);
            const existingUpdated = existing ? coerceUpdatedAtMs(existing) : -1;

            if (!existing || childUpdated > existingUpdated) {
              parentFile.artifactsByChildTaskId[taskId] = {
                ...childEntry,
                childTaskId: taskId,
                parentWorkspaceId: params.parentWorkspaceId,
                ancestorWorkspaceIds: rollUpAncestorWorkspaceIds({
                  ancestorWorkspaceIds: childEntry.ancestorWorkspaceIds,
                  removedWorkspaceId: params.childWorkspaceId,
                  newParentWorkspaceId: params.parentWorkspaceId,
                }),
              };
            }
          }
        },
      });
    }
  } catch (error: unknown) {
    log.error("Failed to roll up subagent report artifacts into parent", {
      parentWorkspaceId: params.parentWorkspaceId,
      childWorkspaceId: params.childWorkspaceId,
      error: getErrorMessage(error),
    });
  }

  // --- subagent-transcripts.json + subagent-transcripts/<taskId>/...
  try {
    const childArtifacts = await readSubagentTranscriptArtifactsFile(params.childSessionDir);
    const childEntries = Object.entries(childArtifacts.artifactsByChildTaskId);

    for (const [taskId] of childEntries) {
      if (!taskId) continue;

      const srcDir = path.dirname(getSubagentTranscriptChatPath(params.childSessionDir, taskId));
      const destDir = path.dirname(getSubagentTranscriptChatPath(params.parentSessionDir, taskId));

      if (!isPathInsideDir(params.childSessionDir, srcDir)) {
        log.error("Refusing to roll up transcript artifact outside child session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          childSessionDir: params.childSessionDir,
          srcDir,
        });
        continue;
      }

      if (!isPathInsideDir(params.parentSessionDir, destDir)) {
        log.error("Refusing to roll up transcript artifact outside parent session dir", {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          taskId,
          parentSessionDir: params.parentSessionDir,
          destDir,
        });
        continue;
      }

      await copyDirIfMissingBestEffort({
        srcDir,
        destDir,
        logContext: {
          parentWorkspaceId: params.parentWorkspaceId,
          childWorkspaceId: params.childWorkspaceId,
          artifact: "subagent-transcripts",
          taskId,
        },
      });
    }

    if (childEntries.length > 0) {
      await updateSubagentTranscriptArtifactsFile({
        workspaceId: params.parentWorkspaceId,
        workspaceSessionDir: params.parentSessionDir,
        locks: params.locks,
        update: (parentFile) => {
          for (const [taskId, childEntry] of mergeableIndexEntries(childEntries)) {
            const existing = parentFile.artifactsByChildTaskId[taskId] ?? null;
            const childUpdated = coerceUpdatedAtMs(childEntry);
            const existingUpdated = existing ? coerceUpdatedAtMs(existing) : -1;

            if (!existing || childUpdated > existingUpdated) {
              parentFile.artifactsByChildTaskId[taskId] = {
                ...childEntry,
                childTaskId: taskId,
                parentWorkspaceId: params.parentWorkspaceId,
                chatPath: childEntry.chatPath
                  ? getSubagentTranscriptChatPath(params.parentSessionDir, taskId)
                  : undefined,
                partialPath: childEntry.partialPath
                  ? getSubagentTranscriptPartialPath(params.parentSessionDir, taskId)
                  : undefined,
              };
            }
          }
        },
      });
    }
  } catch (error: unknown) {
    log.error("Failed to roll up subagent transcript artifacts into parent", {
      parentWorkspaceId: params.parentWorkspaceId,
      childWorkspaceId: params.childWorkspaceId,
      error: getErrorMessage(error),
    });
  }
}

async function forEachWithConcurrencyLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  assert(Number.isInteger(limit) && limit > 0, "Concurrency limit must be a positive integer");

  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      await fn(items[index]);
    }
  });

  await Promise.all(workers);
}

export interface WorkspaceServiceEvents {
  chat: (event: { workspaceId: string; message: WorkspaceChatMessage }) => void;
  metadata: (event: {
    workspaceId: string;
    metadata: FrontendWorkspaceMetadata | null;
    /**
     * Set on removal (metadata === null) when the removed workspace was a
     * sub-agent/task child: its transcript was archived into this parent's
     * session dir, so analytics can re-ingest the parent to restore the
     * child's spend after clearing the child's live rows.
     */
    removedParentWorkspaceId?: string;
  }) => void;
  activity: (event: { workspaceId: string; activity: WorkspaceActivitySnapshot | null }) => void;
  /**
   * A write changed the workspace's session usage (SessionUsageService.onUsageChanged), so a
   * renderer refetches it and its ancestors' sub-agent projections. A session-usage-delta
   * reaches only a live session's subscribed chat, and nothing else announces a sub-agent's
   * in-flight or headless spend.
   */
  "usage-changed": (event: { workspaceId: string }) => void;
  /** Request an incremental analytics ingest outside the stream-end path. */
  analyticsIngest: (event: { workspaceId: string }) => void;
  /**
   * A manual reset or a full clear is durable: everything before it is no longer readable, so
   * derived copies of the transcript (the project history index) catch this workspace up now.
   */
  "history-reset": (event: { workspaceId: string }) => void;
  /** An admitted session turn generation ended for good (see TurnAdmissionHost). */
  "workspace-turn-settled": (event: { workspaceId: string; turnGeneration: symbol }) => void;
  "workspace-turn-superseded": (event: {
    workspaceId: string;
    previous: symbol;
    next: symbol;
  }) => void;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export declare interface WorkspaceService {
  on<U extends keyof WorkspaceServiceEvents>(event: U, listener: WorkspaceServiceEvents[U]): this;
  emit<U extends keyof WorkspaceServiceEvents>(
    event: U,
    ...args: Parameters<WorkspaceServiceEvents[U]>
  ): boolean;
}

function createDefaultActivitySnapshot(): WorkspaceActivitySnapshot {
  return {
    recency: 0,
    streaming: false,
    lastModel: null,
    lastThinkingLevel: null,
  };
}

function mergeActiveWorkflowRuns(
  snapshot: WorkspaceActivitySnapshot | null,
  activeRunIds: ReadonlySet<string>
): WorkspaceActivitySnapshot {
  const merged: WorkspaceActivitySnapshot = { ...(snapshot ?? createDefaultActivitySnapshot()) };
  const sortedRunIds = [...activeRunIds].sort();
  if (sortedRunIds.length > 0) {
    merged.activeWorkflowRunIds = sortedRunIds;
    merged.activeWorkflowRunCount = sortedRunIds.length;
  } else {
    delete merged.activeWorkflowRunIds;
    delete merged.activeWorkflowRunCount;
  }
  return merged;
}

// Merge the live bash wake counts into an activity snapshot: a positive count sets its field,
// while zero deletes it so the snapshot stays sparse (absent === none).
function mergeBashWakeCounts(
  snapshot: WorkspaceActivitySnapshot | null,
  counts: BashWakeCounts
): WorkspaceActivitySnapshot {
  const merged: WorkspaceActivitySnapshot = { ...(snapshot ?? createDefaultActivitySnapshot()) };
  for (const [key, count] of Object.entries(counts) as Array<[keyof BashWakeCounts, number]>) {
    assert(count >= 0, `${key} must be non-negative`);
    if (count > 0) {
      merged[key] = count;
    } else {
      delete merged[key];
    }
  }
  return merged;
}

/**
 * `/compact` stores its follow-up separately from `rawCommand`; reconstruct it to match the
 * transcript display.
 */
function appendCompactionFollowUp(rawCommand: string, message: MuxMessage): string {
  const muxMeta: unknown = message.metadata?.muxMetadata;
  if (rawCommand.includes("\n") || typeof muxMeta !== "object" || muxMeta === null) {
    return rawCommand;
  }
  const followUpText = getFollowUpContentText(
    getCompactionFollowUpContent(message.metadata?.muxMetadata)
  );
  return followUpText === null ? rawCommand : `${rawCommand}\n${followUpText}`;
}

/**
 * Prefer `rawCommand` so slash commands match the transcript instead of provider-expanded content.
 * Treat malformed persisted rows as empty so they cannot hide older valid prompts.
 */
function extractUserPromptText(message: MuxMessage): string {
  const muxMeta: unknown = message.metadata?.muxMetadata;
  const rawCommand =
    typeof muxMeta === "object" &&
    muxMeta !== null &&
    "rawCommand" in muxMeta &&
    typeof muxMeta.rawCommand === "string"
      ? muxMeta.rawCommand.trim()
      : "";
  if (rawCommand.length > 0) {
    return stripStagedAttachmentNotice(appendCompactionFollowUp(rawCommand, message)).trim();
  }

  if (!Array.isArray(message.parts)) {
    return "";
  }

  const partsText = message.parts
    .map((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? part.text
        : ""
    )
    .join("");

  return stripStagedAttachmentNotice(partsText).trim();
}

/**
 * Canonical whitelist for options replayed from a persisted delegated-turn row
 * (see getDelegatedTurnContinuationSendOptions). History metadata stores
 * retrySendOptions as an untyped blob, so a malformed or tampered row must be
 * rejected (parse failure) or stripped to exactly these fields — never spread
 * verbatim into an internal send where extras like editMessageId would trigger
 * the edit/truncation flow.
 */
const DELEGATED_TURN_CONTINUATION_OPTIONS_SCHEMA = SendMessageOptionsSchema.pick({
  model: true,
  agentId: true,
  thinkingLevel: true,
  reasoningMode: true,
  serviceTier: true,
  toolPolicy: true,
  additionalSystemInstructions: true,
  maxOutputTokens: true,
  providerOptions: true,
  disableWorkspaceAgents: true,
  strictAgentResolution: true,
});

/**
 * Mints a fresh unrelated-messaging consent generation (see setUnrelatedWorkspaceConsent).
 * New root workspaces (create, scratch, multi-project, fork) are opted in by default so an agent
 * in another task tree can reach them without a manual toggle. Consent is granted only once the
 * workspace's creation setup is complete (grantCreationUnrelatedWorkspaceConsent): create after
 * registration-time plugin sanitization or, for a deferred checkout, after that checkout's own
 * sanitization; fork after all of its setup; scratch and multi-project have no such steps and
 * persist it with the entry. Delegated task(kind:"workspace") targets get it when their creating
 * turn settles (WorkspaceTurnManager.afterHandleWrite, #4453). Pre-existing workspaces are
 * deliberately not backfilled: an absent value means both "never enabled" and "turned off", so
 * a backfill would silently undo explicit opt-outs. Sub-agent children are created by
 * TaskService and stay off; their parent owns them.
 */
/**
 * Whether a multi-project container link with this name would resolve as a workspace metadata
 * directory (#4455). Case-insensitive volumes (macOS, Windows) fold case, and Windows trims
 * trailing dots and spaces, so `.XUM` and `.xum.` alias `.xum` there too.
 */
function aliasesProjectMetadataDir(projectName: string): boolean {
  const folded = projectName.replace(/[. ]+$/, "").toLowerCase();
  return PROJECT_METADATA_DIR_NAMES.some((dirName) => dirName === folded);
}

/**
 * Why an entry may not carry a messaging tag, or null when it may (see setMessagingTag).
 * Root chats only: a side chat is discarded with its main chat, and a sub-agent child's
 * parent owns its messaging — tagging either would create a link that outlives its meaning.
 */
function messagingTagRootRefusal(
  entry: Pick<Workspace, "parentWorkspaceId" | "sideChatParentWorkspaceId">
): string | null {
  if (entry.sideChatParentWorkspaceId != null) {
    return "Messaging tags can only be set on a root chat, not a side chat.";
  }
  if (entry.parentWorkspaceId != null) {
    return "Messaging tags can only be set on a root chat, not a sub-agent chat.";
  }
  return null;
}

// These paths resolve a workspace within its known project, preferring the ID over the path.
function findWorkspaceByIdOrPath(
  config: ProjectsConfig,
  workspaceId: string,
  location: { projectPath: string; workspacePath: string } | null | undefined
): Workspace | undefined {
  if (!location) return undefined;
  const project = config.projects.get(location.projectPath);
  return (
    project?.workspaces.find((row) => row.id === workspaceId) ??
    project?.workspaces.find((row) => row.path === location.workspacePath)
  );
}

// A CLI run initializes a new workspace even when an agent supplied the prompt. A follow-up
// from another workspace is synthetic too, but never gets to change the recipient's settings.
function remembersSendSettings(internal?: SendMessageInternalOptions): boolean {
  return internal?.synthetic !== true || (internal.cliReceipt != null && launchesTurnOf(internal));
}

// The same send owns its ID, receipt and turn provenance whether dispatched, queued, or
// rejected by the pricing gate (which still persists a manual user row).
function sendProvenance(internal: SendMessageInternalOptions = {}) {
  return {
    acceptanceOrigin: internal.acceptanceOrigin ?? "manual",
    sendIdentities: internal.sendIdentities,
    cliReceipt: internal.cliReceipt,
    synthetic: internal.synthetic,
    agentInitiated: internal.agentInitiated,
    taskTurnKind: internal.taskTurnKind,
    launchesTurn: launchesTurnOf(internal),
  };
}

// Older readers infer archive state from strict timestamp order. Preserve that order even
// when two writes land in one clock tick or the system clock moved backwards.
function nextArchiveTimestamp(previous: string | undefined): string {
  const prior = previous === undefined ? NaN : Date.parse(previous);
  return new Date(
    Number.isFinite(prior) ? Math.max(Date.now(), prior + 1) : Date.now()
  ).toISOString();
}

/**
 * Applies a tag write to a fresh entry. Re-mints the revocation generation only on a
 * real change (mirroring consent's repeat-on rule): a clear/re-tag cycle must fence
 * tag-linked sends admitted under the previous link, while a no-op write fences nothing.
 */
function applyMessagingTag(
  entry: Pick<Workspace, "messagingTag" | "messagingTagGeneration">,
  normalizedTag: string | null
): void {
  if ((entry.messagingTag ?? null) === normalizedTag) {
    return;
  }
  if (normalizedTag === null) {
    delete entry.messagingTag;
  } else {
    entry.messagingTag = normalizedTag;
  }
  entry.messagingTagGeneration = crypto.randomUUID();
}

/** Root-only refusal first, then tag validation: the value a tag write may persist. */
function messagingTagWriteValue(
  entry: Pick<Workspace, "parentWorkspaceId" | "sideChatParentWorkspaceId">,
  tag: string | null
): Result<string | null, string> {
  const refusal = messagingTagRootRefusal(entry);
  if (refusal != null) {
    return Err(refusal);
  }
  return resolveMessagingTagValue(tag);
}

/**
 * Resolves user tag input to the value to persist: null clears (null/empty input), a
 * normalized tag sets, and anything else is an error the caller returns before any write.
 */
function resolveMessagingTagValue(tag: string | null): Result<string | null, string> {
  if (tag === null || tag.trim() === "") {
    return Ok(null);
  }
  const normalized = normalizeMessagingTag(tag);
  if (normalized === null) {
    return Err(
      "Invalid messaging tag: use 1-32 characters, starting with a letter or digit, " +
        "followed by letters, digits, hyphens, or underscores (an optional leading @ is allowed)."
    );
  }
  return Ok(normalized);
}

function mintUnrelatedWorkspaceConsent(): string {
  const generation = crypto.randomUUID();
  assert(
    getValidUnrelatedWorkspaceConsent(generation) === generation,
    "minted unrelated-workspace consent must satisfy the fail-closed reader"
  );
  return generation;
}

type MuxMessagePart = MuxMessage["parts"][number];

/** Finalizes one ask_user_question tool part with `answers` (already answered is idempotent). */
function finalizeAskUserQuestionPart(
  part: DynamicToolPart,
  answers: Record<string, string>
): Result<{ part: MuxMessagePart; output: AskUserQuestionToolSuccessResult }> {
  if (part.toolName !== "ask_user_question") {
    return Err(
      `toolCallId=${part.toolCallId} is toolName=${part.toolName}, expected ask_user_question`
    );
  }

  if (part.state === "output-available") {
    // A non-blocking question completed without answers; its answers are a chat message, so this
    // path must not report them as delivered.
    if (isAsyncAskUserQuestionOutput(part.output)) {
      return Err(ASK_USER_QUESTION_NOT_WAITING_MESSAGE);
    }
    // Already answered - treat as idempotent.
    const parsedOutput = AskUserQuestionToolResultSchema.safeParse(part.output);
    return parsedOutput.success
      ? Ok({ part, output: parsedOutput.data })
      : Err(`ask_user_question output validation failed: ${parsedOutput.error.message}`);
  }

  const parsedArgs = AskUserQuestionToolArgsSchema.safeParse(part.input);
  if (!parsedArgs.success) {
    return Err(`ask_user_question input validation failed: ${parsedArgs.error.message}`);
  }

  const output: AskUserQuestionToolSuccessResult = {
    summary: buildAskUserQuestionSummary(answers),
    ui_only: {
      ask_user_question: {
        questions: parsedArgs.data.questions,
        answers,
      },
    },
  };
  return Ok({ part: { ...part, state: "output-available" as const, output }, output });
}

/**
 * Restart fallback of answerAskUserQuestion: finalizes the ask_user_question tool call in `msg`
 * with `answers`, or reports why it cannot.
 */
function finalizeAskUserQuestionMessage(
  msg: MuxMessage,
  toolCallId: string,
  answers: Record<string, string>
): Result<{ updated: MuxMessage; output: AskUserQuestionToolSuccessResult }> {
  const index = msg.parts.findIndex(
    (part) => isDynamicToolPart(part) && part.toolCallId === toolCallId
  );
  const part = msg.parts[index];
  if (!isDynamicToolPart(part)) {
    return Err("ask_user_question toolCallId not found in message");
  }
  const finalized = finalizeAskUserQuestionPart(part, answers);
  if (!finalized.success) {
    return Err(finalized.error);
  }
  return Ok({
    updated: { ...msg, parts: msg.parts.with(index, finalized.data.part) },
    output: finalized.data.output,
  });
}

/**
 * How a wake's send meets its owner. "idle": the wake starts its own turn and never queues, so
 * later manual tool-end input cannot be held behind it. "successor": the owner's turn waits at a
 * settled step, where every tool of the step has ended and the queue holds no input, so the wake
 * queues as the turn's successor and the queued-input stop ends the step there.
 */
const BASH_MONITOR_WAKE_SENDS = {
  idle: { requireIdle: true, options: {}, outcome: "in-flight" },
  successor: { requireIdle: false, options: { queueDispatchMode: "tool-end" }, outcome: "queued" },
} as const satisfies Record<
  string,
  {
    requireIdle: boolean;
    options: Pick<SendMessageOptions, "queueDispatchMode">;
    outcome: BashMonitorWakeDispatchOutcome;
  }
>;

type BashMonitorWakeSend = keyof typeof BASH_MONITOR_WAKE_SENDS;

/**
 * Where a wake goes given its owner's turn: a send (BASH_MONITOR_WAKE_SENDS), a wait for idle, or a
 * wait for a stream the session does not own. Cancelable attention must not cut a turn that can
 * consume it in its current tool call, so a busy turn takes it only at a settled step.
 */
function bashMonitorWakeAdmission(owner: {
  pendingTurn: boolean;
  turnBusy: boolean;
  streaming: boolean;
  atSettledStep: boolean;
}): BashMonitorWakeSend | "after-idle" | "wait" {
  if (owner.atSettledStep && owner.streaming && !owner.pendingTurn) return "successor";
  if (owner.pendingTurn || owner.turnBusy) return "after-idle";
  return owner.streaming ? "wait" : "idle";
}

/** How a refusal names a workspace config row: its title, and its id with an optional note. */
function describeWorkspaceRow(row: Workspace, note?: string): string {
  const details = note == null ? (row.id ?? "no id") : `${row.id ?? "no id"}, ${note}`;
  return `"${row.title ?? row.name ?? "workspace"}" (${details})`;
}

/** An archive, as archiveDeletionRefusal judges what it would delete. */
interface ArchiveDeletion {
  workspaceId: string;
  metadata: WorkspaceMetadata | undefined;
  worktreeArchiveBehavior: WorktreeArchiveBehavior;
  remoteBoxBehavior: CoderWorkspaceArchiveBehavior;
  forbidCoderWorkspaceDeletion: boolean;
}

/** The shared workspaces a lent-checkout refusal protects, archived ones marked. */
function describeBorrowers(rows: readonly Workspace[]): string {
  return rows
    .map((row) =>
      describeWorkspaceRow(
        row,
        isWorkspaceArchived(row.archivedAt, row.unarchivedAt) ? "archived" : undefined
      )
    )
    .join(", ");
}

// A CLI workspace can name its source without belonging to a task. Register the link in
// the same write as the workspace so archive/removal cannot race checkout ownership.
interface CreationSource {
  sourceWorkspaceId?: string;
  delegatedCreation?: { handleId: string; ownerWorkspaceId: string };
}

function createdWorkspaceFields(
  config: Parameters<typeof assertParentAdmitsChild>[0],
  source?: CreationSource
) {
  const delegatedCreation = source?.delegatedCreation;
  const creatorWorkspaceId = delegatedCreation?.ownerWorkspaceId ?? source?.sourceWorkspaceId;
  if (creatorWorkspaceId == null) return { bornWithoutDelegation: true as const };
  assertParentAdmitsChild(config, creatorWorkspaceId, { requireRow: true, role: "creator" });
  return {
    creatorWorkspaceId,
    ...delegatedWorkStampOf(config, creatorWorkspaceId),
    ...(delegatedCreation ? { delegatedCreation } : { bornWithoutDelegation: true as const }),
  };
}

/** A created workspace's tags: each key non-empty, each value a string. */
function assertWorkspaceTags(tags: Record<string, string> | undefined): void {
  for (const [tagKey, tagValue] of Object.entries(tags ?? {})) {
    assert(tagKey.trim().length > 0, "Workspace tag keys must be non-empty");
    assert(typeof tagValue === "string", "Workspace tag values must be strings");
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class WorkspaceService
  extends EventEmitter
  implements WorkspaceHost, WorkflowArchiveAdmissionGuard
{
  private readonly sessions = new Map<string, AgentSession>();
  /** Last Context-tab file list per workspace, keyed by the history receipt it came from. */
  private readonly editedFilePathsByReceipt = new Map<
    string,
    { receiptKey: string; paths: string[] }
  >();
  private shuttingDown = false;
  private readonly shutdownSessions = new Set<AgentSession>();
  private readonly pendingWorkspaceCleanup = new Set<Promise<void>>();
  private readonly providerConfigChangedListener = (): void => {
    const liveSessions = new Map([
      ...this.sessions.entries(),
      ...this.transientStartupRecoverySessions.entries(),
    ]);

    // Clearing persisted credential failures restores the manual retry path only. The config
    // change itself must never schedule or resume a stream (PR #2317 was rejected).
    for (const [workspaceId, session] of liveSessions) {
      void session.handleProviderConfigChanged().catch((error: unknown) => {
        log.warn("Failed to clear provider-fixable auto-retry abandon state", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
    }

    // Closed chats have no session to clear their persisted marker, so sweep their
    // preference files directly; otherwise reopening after a credential fix would
    // resurrect the stale abandoned state from disk.
    void clearProviderConfigFixableAbandonMarkers(
      this.config.sessionsDir,
      new Set(liveSessions.keys())
    ).catch((error: unknown) => {
      log.warn("Failed to sweep persisted auto-retry abandon markers", {
        error: getErrorMessage(error),
      });
    });
  };
  // Startup recovery may need a short-lived session even before the workspace is opened.
  // Promote only sessions that keep retry/stream activity alive after the initial check.
  private readonly transientStartupRecoverySessions = new Map<string, AgentSession>();
  private readonly startupRecoverySemaphore = new AsyncSemaphore(STARTUP_RECOVERY_CONCURRENCY);
  private readonly sessionSubscriptions = new Map<
    string,
    { chat: () => void; metadata: () => void }
  >();

  private readonly bashMonitorRegistryStore: BashMonitorRegistryStore;
  readonly durableWatchers: DurableWatchers;
  private readonly bashMonitorWakeReconciler: BashMonitorWakeReconciler;
  private readonly constructedAtMs = Date.now();
  private readonly pendingBashMonitorWakeIdleWaitsByOwner = new Map<string, Promise<void>>();
  /** Owners whose wake waits for a busy turn: the turn's next settled step can take it. */
  private readonly bashMonitorWakesAwaitingSettledStep = new Set<string>();
  /** Owners whose stream waits at a settled step for their wake to queue (see gateBashMonitorWake). */
  private readonly bashMonitorOwnersAtSettledStep = new Set<string>();
  /** The wake send in flight per owner (at most one: dispatch runs under the history lock). */
  private readonly inFlightBashMonitorWakeSendsByOwner = new Map<string, Promise<unknown>>();
  /**
   * Innermost of the task locks: held under the task-tree lock (removal) and the task event
   * lock (a wake reactivating an inactive sub-agent). Never acquire either while holding it.
   */
  private readonly bashMonitorHistoryLocks = new MutexMap<string>();
  private readonly bashMonitorRecoveryPromise: Promise<void>;
  private readonly bashMonitorPersistence = new BashMonitorPersistence({
    registry: () => this.bashMonitorRegistryStore,
    discardProcess: (workspaceId, processId, createdAt) =>
      this.bashMonitorWakeReconciler.discardProcess(workspaceId, processId, createdAt),
    isRemoving: (workspaceId) => this.removingWorkspaces.has(workspaceId),
    onPersisted: (workspaceId) => this.scheduleBashMonitorWakeReconcile(workspaceId),
  });
  private readonly bashOutputShownListener = (
    workspaceId: string,
    _payload: OutputShownPayload
  ): void => {
    this.scheduleBashMonitorWakeReconcile(workspaceId);
  };
  private readonly bashMonitorMatchListener = (
    workspaceId: string,
    _payload: MonitorMatchPayload
  ): void => {
    this.scheduleBashMonitorWakeReconcile(workspaceId);
  };
  private readonly bashMonitorArmedListener = (
    _workspaceId: string,
    payload: MonitorArmedPayload
  ): void => {
    this.bashMonitorPersistence.onMonitorArmed(payload);
    if (payload.durable != null) this.durableWatchers.track(payload.workspaceId);
  };
  private readonly bashMonitorStoppedListener = (
    workspaceId: string,
    payload: MonitorStoppedPayload
  ): void => {
    this.bashMonitorPersistence.onMonitorStopped(workspaceId, payload);
    // Only an exit of the process's own wakes its owner, and a sub-agent may hold its report for
    // that wake (TaskService.holdForOwnProcesses).
    if (payload.armMetadata?.exitWake != null && payload.terminal?.wakeOnExit !== true) {
      this.agentTaskIntegration?.noteExitWakeEndedWithoutWake(workspaceId);
    }
  };
  // Activity emits for bash monitor counts (the dedupe map and the seen set behind the
  // zero-count tombstone). Lives in BashMonitorActivity; the closures read this service's live
  // count, the extension metadata and the activity emitter at call time.
  private readonly bashMonitorActivity = new BashMonitorActivity({
    getBashWakeCounts: (workspaceId) => this.getBashWakeCounts(workspaceId),
    getSnapshot: (workspaceId, options) => this.extensionMetadata.getSnapshot(workspaceId, options),
    emitWorkspaceActivity: (workspaceId, snapshot) =>
      this.emitWorkspaceActivity(workspaceId, snapshot),
  });
  private readonly bashProcessChangeListener = (workspaceId: string): void => {
    this.bashMonitorActivity.onProcessChange(workspaceId);
    this.durableWatchers.poke(workspaceId);
  };

  // Debounce post-compaction metadata refreshes (file_edit_* can fire rapidly)
  private readonly postCompactionRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Tracks workspaces currently being renamed to prevent streaming during rename. The Set lives in
  // the shared WorkspaceLifecycleGates so services split out of this class can read it; the getter
  // keeps the old name for this file and for tests that reach it through casts.
  private get renamingWorkspaces(): Set<string> {
    return this.lifecycleGates.renaming;
  }
  // Plan deletions of a full clear in flight, per workspace (a count: two clears may overlap).
  // rename() refuses while one runs (#5479, see deletePlanFilesForWorkspace).
  private readonly planDeletionsInFlight = new Map<string, number>();

  // Cache for @file mention autocomplete (git ls-files output).
  private readonly fileCompletionsCache = new Map<string, FileCompletionsCacheEntry>();
  // Tracks workspaces currently being removed to prevent new sessions/streams during deletion.
  // Lives in WorkspaceLifecycleGates (see renamingWorkspaces).
  private get removingWorkspaces(): Set<string> {
    return this.lifecycleGates.removing;
  }
  private onTodosChanged: ((workspaceId: string) => void) | null = null;

  // Tracks workspaces currently being archived to prevent runtime-affecting operations (e.g. SSH)
  // from waking a dedicated workspace during archive(). Lives in WorkspaceLifecycleGates (see
  // renamingWorkspaces).
  private get archivingWorkspaces(): Set<string> {
    return this.lifecycleGates.archiving;
  }

  // Tracks stream generations that are compaction turns so background stop snapshots
  // can carry authoritative notification policy instead of forcing the frontend to
  // infer compaction from best-effort chat replay state.
  private readonly compactionStreamGenerations = new Map<string, number>();

  // Tracks workspaces undergoing idle (background) compaction so the activity snapshot
  // can tag the stream, letting the frontend suppress notifications for maintenance work.
  private readonly idleCompactingWorkspaces = new Set<string>();

  // Reports the terminal outcome of an idle compaction (success or failure, including
  // mid-stream failures like model_not_found) back to IdleCompactionService so it can
  // stop re-attempting a persistently failing workspace. Wired in ServiceContainer.
  private idleCompactionOutcomeListener:
    | ((workspaceId: string, outcome: IdleCompactionOutcome) => void)
    | undefined;

  // Context-discarding history mutations in flight and their completed count (the epoch).
  // Lives in ContextMutationGate; the guard reaches the sessions through these closures.
  private readonly contextMutationGate = new ContextMutationGate({
    getOrCreateSession: (workspaceId) => this.getOrCreateSession(workspaceId),
    isStreaming: (workspaceId) => this.aiService.isStreaming(workspaceId),
    hasSendInPreflight: (workspaceId) => this.sendPreflight.hasSendInPreflight(workspaceId),
  });

  // Sends between their entry check and their settled outcome, the session-invisible send
  // tickets and the idempotent send ids. Lives in SendPreflight; a disposed head-of-line ticket
  // drains the session queue through the closure.
  private readonly sendPreflight = new SendPreflight({
    drainQueuedMessagesIfIdle: (workspaceId) =>
      this.sessions.get(workspaceId)?.drainQueuedMessagesIfIdle(),
  });

  // Monotonic per-workspace stream generations prevent delayed stop-side metadata writes
  // from older streams from clobbering a newer streaming=true snapshot after async awaits.
  private readonly streamingGenerations = new Map<string, number>();

  private timelineRecorder: TimelineRecorder = NOOP_TIMELINE_RECORDER;

  // Serialize todo snapshot refreshes so back-to-back todo_write/propose_plan updates cannot
  // finish out of order and briefly restore stale progress in workspace activity metadata.
  private readonly todoStatusUpdateQueue = new Map<string, Promise<void>>();
  /** Latest streaming=true metadata write per workspace; see updateStreamingStatus. */
  private readonly pendingStreamingStartWrites = new Map<string, Promise<void>>();

  // AbortControllers for in-progress workspace initialization (postCreateSetup + initWorkspace).
  //
  // Why this lives here: archive/remove are the user-facing lifecycle operations that should
  // cancel any fire-and-forget init work to avoid orphaned processes (e.g., SSH sync, .xum/init).
  private readonly initAbortControllers = new Map<string, AbortController>();

  /**
   * Settlement promises of fire-and-forget background inits (create/createMulti/fork), kept
   * so archive can wait for the init hook process to actually exit after aborting it: the
   * abort only signals, and snapshot capture, checkout deletion, or a Coder stop under a
   * still-writing init would race its writes. Entries self-clean on settlement; the stored
   * promises never reject (init failures are reported through the init logger).
   */
  private readonly initSettlementPromises = new Map<string, Promise<void>>();

  /**
   * Registers a fire-and-forget background init started outside this service (task orchestration
   * starts inits for task workspaces after materializing their checkouts) with the same
   * abort-and-settlement mechanism archive uses: archiveUnlocked aborts the registered
   * controller when init state is still running, and always awaits the retained settlement
   * before snapshot capture, checkout deletion, or Coder hooks can proceed. The controller
   * entry self-cleans on settlement.
   */
  registerExternalBackgroundInit(
    workspaceId: string,
    abortController: AbortController,
    settled: Promise<unknown>
  ): void {
    this.initAbortControllers.set(workspaceId, abortController);
    this.retainInitSettlement(workspaceId, settled);
    void settled
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        if (this.initAbortControllers.get(workspaceId) === abortController) {
          this.initAbortControllers.delete(workspaceId);
        }
      });
  }

  /** See initSettlementPromises. */
  private retainInitSettlement(workspaceId: string, settled: Promise<unknown>): void {
    const swallowed = settled.then(
      () => undefined,
      () => undefined
    );
    this.initSettlementPromises.set(workspaceId, swallowed);
    void swallowed.then(() => {
      if (this.initSettlementPromises.get(workspaceId) === swallowed) {
        this.initSettlementPromises.delete(workspaceId);
      }
    });
  }

  // ExtensionMetadataService now serializes all mutations globally because every
  // workspace shares the same extensionMetadata.json file.

  /** Check if a workspace is currently being removed. */
  isRemoving(workspaceId: string): boolean {
    return this.removingWorkspaces.has(workspaceId);
  }

  isArchiving(workspaceId: string): boolean {
    return this.archivingWorkspaces.has(workspaceId);
  }

  /** Names this instance in the pendingRemoval and pendingArchive markers it writes. */
  private readonly removalInstanceId = registerLifecycleMarkerOwner();
  /** Archives between their pendingArchive claim and its release (see retireRemovalInstanceIfIdle). */
  private fencedArchivesInFlight = 0;

  constructor(
    private readonly config: Config,
    private readonly historyService: HistoryService,
    private readonly aiService: AIService,
    private readonly contextManagement: ContextManagementService,
    private readonly initStateManager: InitStateManager,
    private readonly extensionMetadata: ExtensionMetadataService,
    private readonly backgroundProcessManager: BackgroundProcessManager,
    private readonly sessionUsageService: SessionUsageService | undefined,
    telemetryService: TelemetryService | undefined,
    experimentsService: ExperimentsService | undefined,
    sessionTimingService: SessionTimingService | undefined,
    // Every session's stream lifecycle (and its clock-driven retries) runs on this manager.
    private readonly streamManager: StreamManager,
    private readonly secretsStore: Pick<SecretsStore, "getEffectiveSecrets"> = new SecretsStore(
      config.rootDir
    ),
    private readonly providersConfigStore = new ProvidersConfigStore(config.rootDir),
    private readonly desktopInputCoordinator = new DesktopInputCoordinator(config),
    private readonly effectRunner: EffectRunner = defaultEffectRunner,
    private readonly appFiberScope?: Scope.Scope,
    // The core graph injects the shared router (AutoModelRouterLive); a standalone
    // construction builds its own from the stores above, like the other defaults.
    private readonly autoModelRouter: Pick<AutoModelRouter, "classify"> = new AutoModelRouter({
      providersConfigStore,
    }),
    // The turn path stamps the user message, its recency and the stream end on the sessions'
    // clock. WorkspaceLive passes the HostClock service; by default the clock of the runner.
    private readonly hostClock: HostClock = hostClockFor(effectRunner),
    // WorkspaceLive passes the shared WorkspaceLifecycleGatesTag service; a standalone
    // construction (tests, the bench) gets its own.
    private readonly lifecycleGates: WorkspaceLifecycleGates = new WorkspaceLifecycleGates(),
    // WorkspaceLive passes the WorkspaceExternalEditorsTag service, built on the same gates.
    private readonly externalEditors: WorkspaceExternalEditors = new WorkspaceExternalEditors({
      config,
      files: nodeHostFiles,
      leases: workspaceUseLeasesFor(config),
      gates: lifecycleGates,
    }),
    // WorkspaceLive passes the WorkspaceNamingTag service.
    private readonly naming: WorkspaceNaming = new WorkspaceNaming(),
    // WorkspaceLive passes the WorkspaceWorkflowRunsTag service.
    private readonly workflowRuns: WorkspaceWorkflowRuns = new WorkspaceWorkflowRuns({ config }),
    // WorkspaceLive passes the WorkspaceOperationAdmissionTag service, built on the same gates.
    private readonly operationAdmission: WorkspaceOperationAdmission = new WorkspaceOperationAdmission(
      { config, gates: lifecycleGates }
    )
  ) {
    super();
    this.bashMonitorRegistryStore = new BashMonitorRegistryStore(config);
    this.durableWatchers = new DurableWatchers({
      registry: this.bashMonitorRegistryStore,
      processes: this.backgroundProcessManager,
      persisted: (workspaceId) =>
        this.bashMonitorPersistence.drainBashMonitorPersistence(workspaceId),
      launch: (record, durable, admitted) =>
        launchWatcherRun(
          {
            leases: workspaceUseLeasesFor(this.config),
            processes: this.backgroundProcessManager,
            saved: (workspaceId, processId) => this.durableWatchers.saved(workspaceId, processId),
            sessionsDir: config.sessionsDir,
            getWorkspace: async (workspaceId) => {
              const metadata = await this.aiService.getWorkspaceMetadata(workspaceId);
              return metadata.success ? metadata.data : undefined;
            },
            getProjectsConfig: () => this.config.loadConfigOrDefault().projects,
            getSecrets: (metadata) => workspaceSecrets(metadata, this.secretsStore, this.config),
            aiProxyEnv: (workspaceId, runtimeType, secretKeys) =>
              this.watcherAiProxyEnv(workspaceId, runtimeType, secretKeys),
          },
          record,
          durable,
          admitted
        ),
      workspaceState: (workspaceId) => this.watcherWorkspaceState(workspaceId),
      discard: (workspaceId, processId, createdAt) =>
        this.bashMonitorWakeReconciler.discardProcess(workspaceId, processId, createdAt),
      deliverWake: (dispatch) => this.deliverBashMonitorWake(dispatch),
      deliveredWakes: (workspaceId, sinceMs) =>
        this.listDeliveredBashMonitorWakes(workspaceId, sinceMs),
    });
    const monitorManager = this.backgroundProcessManager;
    this.bashMonitorWakeReconciler = new BashMonitorWakeReconciler({
      sessionsDir: config.sessionsDir,
      processManager: {
        pullMonitorWakeSignals: (ownerWorkspaceId) =>
          monitorManager.pullMonitorWakeSignals(ownerWorkspaceId),
        getMonitorWakeDeliveryState: (processId, originNotAfterMs) =>
          monitorManager.getMonitorWakeDeliveryState(processId, originNotAfterMs),
        acknowledgeMonitorWake: (processId, originNotAfterMs, matchedThroughOffset, settledAt) =>
          monitorManager.acknowledgeMonitorWake(
            processId,
            originNotAfterMs,
            matchedThroughOffset,
            settledAt
          ),
        dropRetiredMonitor: (processId, createdAt) =>
          monitorManager.dropRetiredMonitor(processId, createdAt),
        cancelExitWake: (processId, createdAt) =>
          monitorManager.cancelExitWake(processId, createdAt),
      },
      registry: this.bashMonitorRegistryStore,
      deliveredWakes: (ownerWorkspaceId, sinceMs) =>
        this.listDeliveredBashMonitorWakes(ownerWorkspaceId, sinceMs),
      onWake: (dispatch) => this.deliverBashMonitorWake(dispatch),
      onWatcherConsumed: (workspaceId) => this.durableWatchers.poke(workspaceId),
    });
    this.backgroundProcessManager.on("output:shown", this.bashOutputShownListener);
    this.backgroundProcessManager.on("monitor:match", this.bashMonitorMatchListener);
    this.backgroundProcessManager.on("monitor:armed", this.bashMonitorArmedListener);
    this.backgroundProcessManager.on(
      "monitor:progress",
      this.bashMonitorPersistence.onWatcherProgress
    );
    this.backgroundProcessManager.on("monitor:stopped", this.bashMonitorStoppedListener);
    this.backgroundProcessManager.on("change", this.bashProcessChangeListener);
    this.bashMonitorRecoveryPromise = this.recoverBashMonitorStateAfterRestart();
    this.telemetryService = telemetryService;
    this.experimentsService = experimentsService;
    this.sessionTimingService = sessionTimingService;
    this.aiService.on("providers-config-changed", this.providerConfigChangedListener);
    this.sessionUsageService?.onUsageChanged((workspaceId) =>
      this.emit("usage-changed", { workspaceId })
    );
    this.setupMetadataListeners();
    this.setupInitMetadataListeners();
    // A cleared tombstone means a removed id was re-registered (downgraded
    // concurrent backend re-creating a deterministic legacy id): evict the
    // process-local activity caches bootstrapped for the REMOVED incarnation
    // so the revived workspace re-probes disk instead of showing ghost
    // workflow-run counts from session state that removal deleted.
    this.extensionMetadata.setTombstoneClearedListener((workspaceId) => {
      this.evictWorkspaceActivityCaches(workspaceId);
    });
    // r63 startup self-heal: reclaim removal tombstones left behind by a
    // removal whose config deregistration AND tombstone rollback both failed
    // — otherwise that workspace stays registered but refused every mutation
    // across restarts. Fire-and-forget with an explicit catch (startup
    // initialization must never crash the app).
    healRemovalTombstonesForRegisteredWorkspaces(this.config).catch((error: unknown) => {
      log.debug("Removal tombstone self-heal failed at startup", { error });
    });
    if (this.appFiberScope) {
      // A sibling of session guardians, never a child of a session being disposed. Producers
      // can enqueue destructive cleanup while their final callbacks release physical leases.
      this.effectRunner.runSync(
        Effect.forkIn(
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                this.beginShutdown();
                // Empty graph rollback must stay synchronous so constructor failures retain
                // their original error instead of becoming an async runSync failure.
                if (this.shutdownSessions.size === 0 && this.pendingWorkspaceCleanup.size === 0)
                  return Effect.void;
                return Effect.promise(async () => {
                  await Promise.all(
                    [...this.shutdownSessions].map((session) =>
                      session.finishShutdown().catch((error: unknown) => {
                        log.warn("Session shutdown failed", { error });
                      })
                    )
                  );
                  while (this.pendingWorkspaceCleanup.size > 0) {
                    await Promise.all([...this.pendingWorkspaceCleanup]);
                  }
                });
              })
            )
          ),
          this.appFiberScope,
          { startImmediately: true }
        )
      );
    }
  }

  /**
   * Starts the durable watchers' passes. Security (Codex review): ServiceContainer calls this only
   * after agentSandbox.start publishes the sandbox policy, since a run started before then would
   * run unsandboxed; the launcher also refuses one until then.
   */
  startDurableWatchers(): void {
    this.durableWatchers.start().catch((error: unknown) => {
      log.warn("Durable watchers failed to start", { error: getErrorMessage(error) });
    });
  }

  private async recoverBashMonitorRegistryPass(): Promise<boolean> {
    let scan: { ownerWorkspaceIds: string[]; scanFailed: boolean };
    try {
      scan = await this.bashMonitorRegistryStore.listOwnerWorkspaceIds();
    } catch (error) {
      log.debug("Failed to scan bash monitor registry", { error });
      return true;
    }
    let retryNeeded = scan.scanFailed;
    for (const ownerWorkspaceId of scan.ownerWorkspaceIds) {
      try {
        const records = await this.bashMonitorRegistryStore.listAll(ownerWorkspaceId);
        // A durable watcher's run did not survive the restart: its next pass starts it again.
        if (records.some((record) => record.durable != null)) {
          this.durableWatchers.track(ownerWorkspaceId);
          this.durableWatchers.poke(ownerWorkspaceId);
        }
        if (
          records.some((record) => {
            const createdAtMs = Date.parse(record.createdAt);
            return !Number.isFinite(createdAtMs) || createdAtMs < this.constructedAtMs;
          })
        ) {
          this.scheduleBashMonitorWakeReconcile(ownerWorkspaceId);
        }
      } catch (error) {
        retryNeeded = true;
        log.debug("Failed to scan bash monitor registry owner", { ownerWorkspaceId, error });
      }
    }
    return retryNeeded;
  }

  private async recoverBashMonitorStateAfterRestart(): Promise<void> {
    if (!(await this.recoverBashMonitorRegistryPass())) return;
    if (!(await this.recoverBashMonitorRegistryPass())) return;
    const timer = setTimeout(() => {
      void this.recoverBashMonitorRegistryPass();
    }, 1_000);
    timer.unref();
  }

  private scheduleBashMonitorWakeReconcile(ownerWorkspaceId: string): void {
    if (this.removingWorkspaces.has(ownerWorkspaceId)) return;
    assert(
      ownerWorkspaceId.trim().length > 0,
      "scheduleBashMonitorWakeReconcile requires workspaceId"
    );
    this.notifyBashMonitorWakeStateChanged(ownerWorkspaceId);
    this.bashMonitorWakeReconciler.scheduleReconcile(ownerWorkspaceId);
    this.durableWatchers.poke(ownerWorkspaceId);
  }

  private scheduleBashMonitorWakeReconcileAfterIdle(ownerWorkspaceId: string): void {
    this.bashMonitorWakesAwaitingSettledStep.add(ownerWorkspaceId);
    if (this.pendingBashMonitorWakeIdleWaitsByOwner.has(ownerWorkspaceId)) return;
    const promise = this.waitForIdleAndNoQueuedMessages(ownerWorkspaceId)
      .catch((error: unknown) => {
        log.debug("Bash monitor idle wait failed; retrying reconciliation anyway", {
          ownerWorkspaceId,
          error,
        });
      })
      .then(() => {
        // Release the slot before scheduling: the reconcile may find a new turn already running
        // and must be able to install the next idle wait.
        if (this.pendingBashMonitorWakeIdleWaitsByOwner.get(ownerWorkspaceId) === promise) {
          this.pendingBashMonitorWakeIdleWaitsByOwner.delete(ownerWorkspaceId);
        }
        this.bashMonitorWakesAwaitingSettledStep.delete(ownerWorkspaceId);
        this.scheduleBashMonitorWakeReconcile(ownerWorkspaceId);
      });
    this.pendingBashMonitorWakeIdleWaitsByOwner.set(ownerWorkspaceId, promise);
  }

  /**
   * A settled step of the owner's turn (AgentSession's onSettledStep: createSession, and
   * `xum run` for its own session). A wake that waited for that turn queues now as the turn's
   * successor, so the model reads it right after this step's tool results instead of after the
   * turn. The reconcile runs after the step's tools ended, so attention they consumed is
   * withdrawn first: what queues is still owed, and the queued-input stop that follows always
   * has its successor (#4114).
   */
  async queueBashMonitorWakeAtSettledStep(ownerWorkspaceId: string): Promise<void> {
    if (!this.bashMonitorWakesAwaitingSettledStep.delete(ownerWorkspaceId)) return;
    this.bashMonitorOwnersAtSettledStep.add(ownerWorkspaceId);
    try {
      await this.bashMonitorWakeReconciler.reconcile(ownerWorkspaceId);
    } catch (error: unknown) {
      // The reconciler's retry backoff and the idle wait still deliver the wake.
      log.debug("Bash monitor wake reconcile at a settled step failed", {
        ownerWorkspaceId,
        error,
      });
    } finally {
      this.bashMonitorOwnersAtSettledStep.delete(ownerWorkspaceId);
    }
  }

  /**
   * Wake records in transcript rows written since `sinceMs`, scanning newest-first across the
   * compaction archive too because a delivered row stays proof of delivery after it leaves the
   * window the model sees. A failed read rejects so the reconciler holds dispatch in its retry
   * backoff instead of risking a duplicate row.
   */
  private async listDeliveredBashMonitorWakes(
    ownerWorkspaceId: string,
    sinceMs: number
  ): Promise<readonly DeliveredWakeRecord[]> {
    const records: DeliveredWakeRecord[] = [];
    const result = await this.historyService.iterateFullHistory(
      ownerWorkspaceId,
      "backward",
      (messages) => {
        // A wake row is appended after its process was created, so once a whole chunk predates
        // every process being checked the rest of history cannot carry one.
        let predatesAll = messages.length > 0;
        for (const message of messages) {
          const muxMetadata = message.metadata?.muxMetadata;
          // A wake that triggered on-send compaction persists only the compaction request, with
          // the wake's metadata nested as its follow-up.
          const wake =
            muxMetadata?.type === "bash-monitor-wake"
              ? muxMetadata
              : getCompactionFollowUpContent(muxMetadata)?.muxMetadata;
          if (message.role === "user" && wake?.type === "bash-monitor-wake") {
            // Persisted metadata is unvalidated: a malformed row must degrade to "not delivered"
            // rather than fail the scan, which would hold every wake of this owner.
            const rows: unknown = wake.records;
            if (Array.isArray(rows)) {
              for (const row of rows) {
                if (
                  isPlainObject(row) &&
                  typeof row.processId === "string" &&
                  typeof row.wakeUpdatedAt === "string"
                ) {
                  records.push({ processId: row.processId, wakeUpdatedAt: row.wakeUpdatedAt });
                }
              }
            }
          }
          const timestamp = message.metadata?.timestamp;
          if (!(typeof timestamp === "number" && timestamp < sinceMs)) predatesAll = false;
        }
        return !predatesAll;
      }
    );
    if (!result.success) throw new Error(result.error);
    return records;
  }

  /** Whether a durable watcher of this workspace may run and wake it. */
  private watcherWorkspaceState(workspaceId: string): "active" | "archived" | "missing" {
    return watcherWorkspaceState(
      findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace,
      {
        removing: this.removingWorkspaces.has(workspaceId),
        archiving: this.archivingWorkspaces.has(workspaceId),
      }
    );
  }

  /** A durable watcher's wake in its context mode: same idle gate as a monitor wake, never queued. */
  private async dispatchWatcherWakeWithContextMode(
    dispatch: BashMonitorWakeDispatch,
    mode: "reset" | "compact"
  ): Promise<BashMonitorWakeDispatchOutcome> {
    const workspaceId = dispatch.ownerWorkspaceId;
    return this.bashMonitorHistoryLocks.withLock(workspaceId, async () => {
      const gate = await this.gateBashMonitorWake(dispatch);
      if (typeof gate === "string") return gate;
      let accepted = false;
      try {
        await this.dispatchWithContextMode(workspaceId, mode, {
          label: "watcher wake",
          followUp: {
            text: dispatch.prompt,
            model: gate.sendOptions.model,
            agentId: gate.sendOptions.agentId,
            ...pickPreservedSendOptions(gate.sendOptions),
            agentInitiated: true,
            muxMetadata: dispatch.muxMetadata,
            dispatchOptions: { requireIdle: true },
          },
          resetBoundaryText: WATCHER_RESET_BOUNDARY_MESSAGE,
          compactingStatus: { emoji: "👀", message: "Compacting before a watcher wake..." },
          // A withdrawn wake (its watcher stopped) must not reset or compact the context.
          admissionStale: () => dispatch.cancelSignal.aborted,
          onAccepted: async () => {
            accepted = true;
            await dispatch.onAccepted();
          },
        });
      } catch (error: unknown) {
        if (accepted) throw error;
        log.info("Watcher wake deferred", { workspaceId, error: getErrorMessage(error) });
        return "deferred";
      }
      return "in-flight";
    });
  }

  /** Monitor and watcher wakes; a watcher's reset or compact context changes the send. */
  private async deliverBashMonitorWake(
    dispatch: BashMonitorWakeDispatch
  ): Promise<BashMonitorWakeDispatchOutcome> {
    const context = dispatch.context;
    if (context == null) return this.dispatchBashMonitorWake(dispatch);
    let accepted = false;
    const watched: BashMonitorWakeDispatch = {
      ...dispatch,
      onAccepted: async () => {
        accepted = true;
        await dispatch.onAccepted();
      },
    };
    const outcome =
      context === "normal"
        ? await this.dispatchBashMonitorWake(watched)
        : await this.dispatchWatcherWakeWithContextMode(watched, context);
    // A watcher's send can end without accepting the wake (a disposed session): it stays owed.
    return accepted ? outcome : "deferred";
  }

  private async dispatchBashMonitorWake(
    dispatch: BashMonitorWakeDispatch
  ): Promise<BashMonitorWakeDispatchOutcome> {
    const ownerWorkspaceId = dispatch.ownerWorkspaceId;
    const gate = await this.bashMonitorHistoryLocks.withLock(ownerWorkspaceId, () =>
      this.gateBashMonitorWake(dispatch)
    );
    if (typeof gate === "string") return gate;

    // A wake aimed at an inactive sub-agent runs as a fresh parent-owned continuation (see
    // AgentTaskIntegration.reactivateInactiveAgentTaskFromBashMonitorWake). Decided outside the
    // history lock: the reactivation takes the task's event lock and createWorkspaceTurn's
    // lifecycle locks, while workspace removal nests task-tree -> history. The wake's own send
    // re-enters the history lock exactly like a plain wake, and the row keeps its wake type with
    // the continuation's correlation embedded.
    let continuationOutcome: BashMonitorWakeDispatchOutcome | undefined;
    let reactivation: Result<void, string> | null = null;
    if (
      typeof this.agentTaskIntegration?.reactivateInactiveAgentTaskFromBashMonitorWake ===
      "function"
    ) {
      try {
        reactivation =
          await this.agentTaskIntegration.reactivateInactiveAgentTaskFromBashMonitorWake(
            ownerWorkspaceId,
            dispatch.prompt,
            async (workspaceId, message, options, internal) => {
              assert(
                workspaceId === ownerWorkspaceId,
                "bash monitor wake continuation must target the woken workspace"
              );
              const correlation = parseWorkspaceTurnTaskCorrelation(options.muxMetadata);
              const sent = await this.bashMonitorHistoryLocks.withLock(ownerWorkspaceId, () =>
                this.sendBashMonitorWake(
                  dispatch,
                  message,
                  {
                    ...options,
                    muxMetadata:
                      correlation != null
                        ? { ...dispatch.muxMetadata, workspaceTurn: correlation }
                        : dispatch.muxMetadata,
                  },
                  "idle",
                  internal
                )
              );
              continuationOutcome = sent.outcome;
              return sent.result;
            }
          );
      } catch (error: unknown) {
        reactivation = Err(getErrorMessage(error));
      }
    }
    // The continuation's send ran (even if the handle bookkeeping after it threw): its turn owns
    // the wake now.
    if (continuationOutcome != null) return continuationOutcome;
    if (reactivation != null && !reactivation.success) {
      // Refused while a Stop of this sub-agent is in progress (its latch refuses before any
      // attempt is published): a plain send's manual-resume rescue would restart the sub-agent
      // the user is stopping (#5377). The wake stays owed and the throw lands in the
      // reconciler's retry backoff, which offers it to the reactivation again once the Stop
      // settled (input that arrives during a Stop stays automatic).
      if (this.agentTaskIntegration?.isWorkspaceStopInProgress(ownerWorkspaceId) === true) {
        log.debug("Bash monitor wake reactivation refused during a Stop; retrying", {
          ownerWorkspaceId,
          error: reactivation.error,
        });
        throw new Error(`Bash monitor wake reactivation refused: ${reactivation.error}`);
      }
      // Never lose the wake: fall back to today's plain synthetic turn.
      log.warn("Bash monitor wake could not reactivate the inactive sub-agent; sending plainly", {
        ownerWorkspaceId,
        error: reactivation.error,
      });
    }

    return this.bashMonitorHistoryLocks.withLock(ownerWorkspaceId, async () => {
      // Withdrawal during send-option resolution must not enter preflight or persist settings.
      if (dispatch.cancelSignal.aborted) return "deferred";
      const wake = this.plainWake(dispatch);
      const sent = await this.sendBashMonitorWake(
        dispatch,
        wake.prompt,
        { ...gate.sendOptions, muxMetadata: wake.muxMetadata },
        gate.send
      );
      return sent.outcome;
    });
  }

  /**
   * A plain wake's prompt and row metadata. A sub-agent's report hold keeps its delegated turn
   * open while its own jobs run, though history shows that turn closed (it ended with "stop"):
   * the wake of one continues that turn, so the wake turn's end decides the reply. That turn
   * settles with the reply the hold kept, so the prompt tells the sub-agent how news reaches its
   * parent.
   */
  private plainWake(dispatch: BashMonitorWakeDispatch): {
    prompt: string;
    muxMetadata: BashMonitorWakeDispatch["muxMetadata"];
  } {
    const held = this.agentTaskIntegration?.heldWorkspaceTurnCorrelation(dispatch.ownerWorkspaceId);
    if (held == null) return { prompt: dispatch.prompt, muxMetadata: dispatch.muxMetadata };
    return {
      prompt: `${dispatch.prompt}\n\n${HELD_REPORT_TURN_NOTE}`,
      muxMetadata: { ...dispatch.muxMetadata, workspaceTurn: held },
    };
  }

  /** Idle/eligibility checks for a wake dispatch; runs under the owner's history lock. */
  private async gateBashMonitorWake(
    dispatch: BashMonitorWakeDispatch
  ): Promise<
    BashMonitorWakeDispatchOutcome | { sendOptions: SendMessageOptions; send: BashMonitorWakeSend }
  > {
    const ownerWorkspaceId = dispatch.ownerWorkspaceId;
    const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), ownerWorkspaceId);
    if (entry == null) {
      await dispatch.onAccepted();
      this.notifyBashMonitorWakeStateChanged(ownerWorkspaceId);
      return "in-flight";
    }
    // sendMessage refuses archived workspaces and no session exists to wait on, so an after-idle
    // retry would spin; the wake stays owed and unarchive reconciles it.
    if (
      this.archivingWorkspaces.has(ownerWorkspaceId) ||
      isWorkspaceArchived(entry.workspace.archivedAt, entry.workspace.unarchivedAt)
    ) {
      return "deferred";
    }
    const admission = bashMonitorWakeAdmission({
      pendingTurn: this.hasPendingQueuedOrPreparingTurn(ownerWorkspaceId),
      // Pending mid-stream compaction counts as turn work: the session reads idle between the
      // stopped stream and its compaction request, which the session sends directly.
      turnBusy: this.sessions.get(ownerWorkspaceId)?.hasActiveOrPendingTurnWork() === true,
      streaming: this.aiService.isStreaming(ownerWorkspaceId),
      // A durable watcher's wake waits for idle: its delivery must accept at once (see
      // deliverBashMonitorWake), and its context modes run only on an idle owner.
      atSettledStep:
        dispatch.context == null && this.bashMonitorOwnersAtSettledStep.has(ownerWorkspaceId),
    });
    if (admission === "after-idle") {
      this.scheduleBashMonitorWakeReconcileAfterIdle(ownerWorkspaceId);
      return "deferred";
    }
    if (admission === "wait") return "deferred";
    // Retained Stop waits for manual replacement; an already-idle retry would spin.
    if (await this.sessions.get(ownerWorkspaceId)?.isAutomaticSendBlocked()) return "deferred";
    const sendOptions =
      (await this.getDelegatedTurnContinuationSendOptions(ownerWorkspaceId)) ??
      (await this.getJobContinuationSendOptions(ownerWorkspaceId, dispatch.jobStartedAtMs));
    if (sendOptions == null) {
      log.debug("Bash monitor wake has no send options; leaving pending", { ownerWorkspaceId });
      return "deferred";
    }
    // Withdrawal during send-option resolution must not enter preflight or persist settings.
    if (dispatch.cancelSignal.aborted) return "deferred";
    return { sendOptions, send: admission };
  }

  /**
   * The wake's send itself; runs under the owner's history lock. `internal` carries a
   * continuation's own handle callbacks (createWorkspaceTurn), which run before the wake's
   * acceptance bookkeeping so a turn canceled before stream start never acknowledges the wake.
   */
  private async sendBashMonitorWake(
    dispatch: BashMonitorWakeDispatch,
    message: string,
    options: SendMessageOptions,
    mode: BashMonitorWakeSend,
    internal?: SendMessageInternalOptions
  ): Promise<{
    outcome: BashMonitorWakeDispatchOutcome;
    result: Result<void, SendMessageError>;
  }> {
    const ownerWorkspaceId = dispatch.ownerWorkspaceId;
    let accepted = false;
    const how = BASH_MONITOR_WAKE_SENDS[mode];
    const send = this.sendMessage(
      ownerWorkspaceId,
      message,
      { ...options, ...how.options },
      {
        acceptanceOrigin: "automatic",
        agentInitiated: true,
        ...internal,
        // An idle send never queues, even when the continuation found the workspace busy after
        // the gate: the failed send defers the wake and retries after idle.
        requireIdle: how.requireIdle,
        skipAutoResumeReset: true,
        synthetic: true,
        cancelSignal: dispatch.cancelSignal,
        withdrawAcceptedOnCancel: true,
        onAccepted: async () => {
          await internal?.onAccepted?.();
          accepted = true;
          await dispatch.onAccepted();
          this.notifyBashMonitorWakeStateChanged(ownerWorkspaceId);
        },
        onAcceptedPreStreamFailure: async (error) => {
          await internal?.onAcceptedPreStreamFailure?.(error);
          if (accepted) await dispatch.onAccepted();
        },
        onCanceled: async (reason) => {
          await internal?.onCanceled?.(reason);
          if (!accepted) {
            await dispatch.onDeferred();
            this.scheduleBashMonitorWakeReconcile(ownerWorkspaceId);
          }
        },
      }
    );
    // Published so a hard Stop that withdraws this wake can join it (see interruptStream).
    this.inFlightBashMonitorWakeSendsByOwner.set(ownerWorkspaceId, send);
    let result: Awaited<typeof send>;
    try {
      result = await send;
    } finally {
      if (this.inFlightBashMonitorWakeSendsByOwner.get(ownerWorkspaceId) === send) {
        this.inFlightBashMonitorWakeSendsByOwner.delete(ownerWorkspaceId);
      }
    }
    if (!result.success && !accepted) {
      if (!(await this.sessions.get(ownerWorkspaceId)?.isAutomaticSendBlocked())) {
        this.scheduleBashMonitorWakeReconcileAfterIdle(ownerWorkspaceId);
      }
      return { outcome: "deferred", result };
    }
    return { outcome: how.outcome, result };
  }

  private readonly telemetryService?: TelemetryService;
  private readonly experimentsService?: ExperimentsService;
  private mcpServerManager?: MCPServerManager;
  // Optional services for workspace cleanup during archive/remove lifecycle operations.
  private terminalService?: TerminalService;
  private desktopSessionManager?: DesktopSessionManager;
  private readonly sessionTimingService?: SessionTimingService;
  private workspaceLifecycleHooks?: WorkspaceLifecycleHooks;
  private memoryConsolidationService?: {
    triggerInBackground(workspaceId: string, trigger: "compaction" | "archive"): void;
    triggerHarvestThenSweepInBackground(metadata: CompactionCompletionMetadata): void;
    cancelInFlightConsolidation(workspaceId: string): Promise<void>;
    releaseRemovalCancellation(workspaceId: string): void;
    finalizeHarvestsForRemoval(workspaceId: string): Promise<void>;
  };
  /** Narrow MemoryService surface for removal's shared-memory handover; wired by coreServices. */
  private sharedWorkspaceMemoryStore?: SharedWorkspaceMemoryStoreForRemoval;
  private worktreeArchiveSnapshotService?: WorktreeArchiveSnapshotLifecycleService;
  private agentTaskIntegration?: AgentTaskIntegration;
  private workspaceGoalService?: WorkspaceGoalService;
  /** Narrow DevTools cleanup surface; wired by coreServices when a DevToolsService exists. */
  private devToolsService?: WorkspaceDevToolsCleanup;
  /** Copies the composer draft into a fork (DraftService); wired by the service container. */
  private bashAiProxy?: Pick<BashAiProxyService, "envFor">;
  private draftForkCopier?: {
    copyWorkspaceDraftForFork(sourceWorkspaceId: string, newWorkspaceId: string): Promise<void>;
  };
  /** Prompt-cache keep-warm: a history change that replaces the prompt drops its prefix. */
  private promptCacheKeepWarm?: { forget(workspaceId: string): void };
  /** Aborts a running status page agent pass before removal deletes the session dir; wired post-construction. */
  private statusPageAgentCanceller: { cancelInFlightPass(workspaceId: string): Promise<void> } = {
    cancelInFlightPass: () => Promise.resolve(),
  };
  /** Narrow overrides-cleanup surface; wired by ServiceContainer for stale plugin-key sanitization. */
  private workspaceMcpOverridesService?: WorkspaceServiceMcpOverridesPort;
  /** Revokes `xum tool` bridge tokens on a user Stop, a banner Terminate and a workspace stop. */
  private xumToolBridge: Pick<XumToolBridgeService, "revokeWorkspace" | "revokeProcess"> = {
    revokeWorkspace: () => undefined,
    revokeProcess: () => undefined,
  };

  setXumToolBridge(bridge: Pick<XumToolBridgeService, "revokeWorkspace" | "revokeProcess">): void {
    this.xumToolBridge = bridge;
  }

  setTimelineRecorder(recorder: TimelineRecorder): void {
    this.timelineRecorder = recorder;
  }

  /**
   * Set the MCP server manager for tool access.
   * Called after construction due to circular dependency.
   */
  setMCPServerManager(manager: MCPServerManager): void {
    this.mcpServerManager = manager;
  }

  setWorkspaceMcpOverridesService(service: WorkspaceServiceMcpOverridesPort): void {
    this.workspaceMcpOverridesService = service;
  }

  /**
   * Workspace IDs whose creation persisted a config entry but has not yet
   * finished registration-time plugin-override sanitization. Two overlapping
   * creations for the same checkout would otherwise each see the other's
   * just-persisted entry as a live sibling and BOTH skip sanitizing; entries
   * in this set never qualify as siblings, so the first sanitize to run
   * prunes (a concurrent double-prune is idempotent) and later ones see a
   * completed registration.
   */
  private readonly pendingPluginSanitizations = new Set<string>();

  /**
   * Serializes persist + sanitize of a new host-local registration across
   * PROCESSES sharing this config root. pendingPluginSanitizations only
   * covers this process: two processes registering the same preserved
   * checkout could otherwise each persist an entry and then each read the
   * other's unsanitized entry as a live sibling — both skipping the prune,
   * letting a stale canonical enable activate a same-name reinstall's
   * default-disabled server. Under the lock the second registrant scans only
   * after the first's prune committed, so it correctly sees a completed live
   * sibling.
   */
  private acquireRegistrationSanitizeLock(): Promise<() => Promise<void>> {
    return acquireCrossProcessLock({
      lockPath: path.join(this.config.rootDir, "workspace-registration.lock"),
      // Persist + sibling scan + one override-file prune; canonicalization is
      // bounded per entry, so a minute outlasts any legitimate holder.
      acquireTimeoutMs: 60_000,
      staleMs: 5 * 60_000,
      timeoutMessage:
        "Another Mux process is currently registering a workspace. Wait for it to finish and try again.",
    });
  }

  /**
   * Task orchestration entry point: task worktrees are REGISTERED before their
   * checkout exists (queued/reserved launches persist the entry with a future
   * path), so creation-time sanitization cannot cover them and an uninstall's
   * override pruning enumerates a path with nothing to prune — the later
   * materialization then restores a committed stale `plugin:` enable. Call
   * this after the checkout materializes and BEFORE the first send. Off-host
   * runtimes are skipped (plugin servers never spawn there in v1); shared
   * parent checkouts are skipped by the live-sibling scan inside.
   * Returns an error string (the launch must fail) or undefined on success.
   */
  async sanitizeMaterializedTaskWorkspace(
    workspaceId: string,
    workspacePath: string,
    runtimeConfig: RuntimeConfig | undefined,
    persistentSiblingConfig?: Pick<Config, "loadConfigOrDefault">
  ): Promise<string | undefined> {
    const hostLocal =
      runtimeConfig === undefined ||
      runtimeConfig.type === "local" ||
      runtimeConfig.type === "worktree";
    if (!hostLocal) {
      return undefined;
    }
    return this.sanitizeStalePluginOverridesForNewWorkspace(
      workspaceId,
      workspacePath,
      persistentSiblingConfig
    );
  }

  /**
   * Registration-time sanitization for workspaces that AgentSession registers
   * directly (CLI `xum run` / `xum workflow` in a directory without existing
   * metadata) — a path that bypasses WorkspaceService.create/fork and the
   * task-materialization flows. Called between the config write and the
   * metadata announcement; on failure the registration is rolled back so a
   * preserved checkout's stale `plugin:` enables can never activate a
   * same-name reinstall's default-disabled server on the first CLI send.
   * Returns an error string (the caller must abort) or undefined on success.
   */
  async sanitizeCliRegisteredWorkspace(
    workspaceId: string,
    workspacePath: string,
    runtimeConfig: RuntimeConfig | undefined,
    /**
     * CLI sessions run on an EPHEMERAL config whose project entries carry no
     * workspace records, so the live-sibling scan below would never see a
     * desktop workspace registered for the same checkout — and would prune
     * plugin enables that live consent context still owns from the shared
     * .xum/mcp.local.jsonc. Callers on a temp config must pass the persistent
     * config so those siblings are visible.
     */
    persistentSiblingConfig?: Pick<Config, "loadConfigOrDefault">
  ): Promise<string | undefined> {
    this.pendingPluginSanitizations.add(workspaceId);
    try {
      const sanitizeError = await this.sanitizeMaterializedTaskWorkspace(
        workspaceId,
        workspacePath,
        runtimeConfig,
        persistentSiblingConfig
      );
      if (sanitizeError !== undefined) {
        await this.rollbackUnsanitizedWorkspaceRegistration(workspaceId);
      }
      return sanitizeError;
    } finally {
      this.pendingPluginSanitizations.delete(workspaceId);
    }
  }

  /**
   * Registration-time sanitization of stale Agent Plugin override keys.
   *
   * A host-local workspace's `.mux/mcp.local.jsonc` lives in the checkout,
   * which removal PRESERVES — while a removed workspace is invisible to the
   * plugin uninstaller's pruning/tombstones. Plugin-server consent must die
   * with the workspace that granted it: when a directory is REGISTERED as a
   * new local workspace and no other live workspace resolves to the same
   * path, canonical `plugin:<16-hex>:` keys are pruned before the workspace
   * is announced, so a stale enable can never silently re-activate a
   * same-name reinstall's default-disabled server.
   *
   * Deliberately NOT done at removal time: a removal-time prune edits a file
   * that sibling workspaces (conversation forks share the local checkout) may
   * still be using, has no durable retry if it fails (the workspace becomes
   * unresolvable), and races Workspace MCP dialog saves that land between the
   * prune and the metadata drop. Sanitizing at the moment the NEW workspace
   * identity is created has none of those windows: siblings force a skip,
   * a failure aborts creation (nothing announced, no silent activation), and
   * no dialog can target a workspace that has not been announced yet.
   *
   * Returns an error string (creation must abort) or undefined on success.
   */
  private async sanitizeStalePluginOverridesForNewWorkspace(
    workspaceId: string,
    workspacePath: string,
    persistentSiblingConfig?: Pick<Config, "loadConfigOrDefault">
  ): Promise<string | undefined> {
    if (!this.workspaceMcpOverridesService) {
      return undefined;
    }
    // A sibling workspace resolving to the same checkout (local-runtime
    // conversation forks) means the consent context is still ALIVE — its
    // enables must survive, and the uninstaller can still reach the file
    // through that sibling. Qualification is deliberately strict on runtime
    // KIND and loose on path SPELLING:
    // - Only host-local workspaces (project-dir local / worktree, including
    //   legacy entries without a runtimeConfig) qualify: an SSH or container
    //   workspace whose persisted remote path merely equals this local path
    //   string lives in a different filesystem namespace and preserves no
    //   consent context for the local file.
    // - Paths compare by canonical filesystem identity (realpath) IN ADDITION
    //   to normalized spelling: a sibling registered through a symlinked or
    //   differently-cased spelling of the same checkout must still be
    //   recognized, or pruning would strip a live workspace's enables.
    //   Failures fall back to spelling so an unresolvable path errs toward
    //   skipping (leaving keys) rather than pruning live consent.
    // Bounded canonicalization: realpath against a stalled filesystem (e.g. a
    // dead NFS mount backing an UNRELATED persistent workspace record) must
    // not hang CLI registration indefinitely. Timeouts join ordinary realpath
    // failures in the spelling fallback below.
    const CANONICALIZE_TIMEOUT_MS = 2_000;
    const canonicalize = async (candidate: string): Promise<string> => {
      const stripped = stripTrailingSlashes(candidate);
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          realpathKeepingBackslash(stripped),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("realpath timed out")),
              CANONICALIZE_TIMEOUT_MS
            );
          }),
        ]);
      } catch {
        return stripped;
      } finally {
        clearTimeout(timer);
      }
    };
    const isHostLocalConfig = (runtimeConfig: RuntimeConfig | undefined): boolean =>
      runtimeConfig === undefined ||
      runtimeConfig.type === "local" ||
      runtimeConfig.type === "worktree";
    const normalizedPath = stripTrailingSlashes(workspacePath);
    const canonicalPath = await canonicalize(workspacePath);
    // Scan the service's own config AND (when provided) the persistent one:
    // ephemeral CLI configs carry no workspace records, so a desktop
    // workspace live on the same checkout is only visible in the latter.
    // The persistent source reads in THROWING mode: the lenient read swallows
    // a malformed/unreadable config into an empty project map, which reads as
    // "no live sibling" and would prune enables a live desktop workspace
    // still owns. A missing file still yields the default (genuinely no
    // siblings). this.config keeps the lenient read — it is the service's own
    // store, whose desktop/task registration paths already depend on it.
    let configSnapshots: ProjectsConfig[];
    try {
      configSnapshots = [
        this.config.loadConfigOrDefault(),
        ...(persistentSiblingConfig
          ? [persistentSiblingConfig.loadConfigOrDefault({ throwOnError: true })]
          : []),
      ];
    } catch (error) {
      return `Cannot verify live sibling workspaces for plugin override sanitization (the persistent config is unreadable: ${getErrorMessage(error)}). Refusing to prune; fix the config and retry.`;
    }
    for (const config of configSnapshots) {
      for (const project of config.projects.values()) {
        for (const workspace of project.workspaces) {
          if (
            workspace.id === workspaceId ||
            // Registered-but-unsanitized entries from an overlapping creation
            // are not live consent contexts (see pendingPluginSanitizations).
            (workspace.id !== undefined && this.pendingPluginSanitizations.has(workspace.id)) ||
            !isHostLocalConfig(workspace.runtimeConfig)
          ) {
            continue;
          }
          if (
            stripTrailingSlashes(workspace.path) === normalizedPath ||
            (await canonicalize(workspace.path)) === canonicalPath
          ) {
            return undefined;
          }
        }
      }
    }
    try {
      // A new identity owes no earlier pass an epoch bump: require the
      // cross-process signal only when this pass actually rewrote a file, so
      // a fork copy's valid key-free document is not rolled back by a
      // transiently unwritable epoch file.
      await this.workspaceMcpOverridesService.prunePluginOverrideKeys(workspaceId, "plugin:", {
        epochOnlyWhenRewritten: true,
      });
      return undefined;
    } catch (error) {
      // Abort creation instead of proceeding with the stale file: continuing
      // would re-create the silent-activation path this sanitization exists
      // to close, with no durable record left to retry it.
      return `The directory's existing MCP overrides file could not be sanitized: ${getErrorMessage(error)}. Fix or remove the workspace MCP overrides file (.xum/mcp.local.jsonc, or legacy .mux/mcp.local.jsonc) in ${workspacePath} and try again.`;
    }
  }

  /**
   * Roll back a just-persisted workspace registration and VERIFY it left the on-disk config. A
   * removeWorkspace that rejects or whose write another writer replaced can leave the entry
   * persisted — after a restart that entry would resurrect with the unsanitized overrides file this
   * rollback exists to keep unreachable. Returns whether the entry is provably gone from disk.
   */
  private async rollbackUnsanitizedWorkspaceRegistration(workspaceId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.config.removeWorkspace(workspaceId).catch(() => undefined);
      if (this.isRegistrationProvablyGone(workspaceId)) {
        return true;
      }
    }
    log.error(`Failed to roll back workspace ${workspaceId} after its creation aborted`);
    return false;
  }

  private isRegistrationProvablyGone(workspaceId: string): boolean {
    // Strict: a lenient read of an unreadable file returns an empty default, which would
    // falsely prove the entry gone and license deleting its checkout (#4775).
    try {
      const persisted = this.config.loadConfigOrDefault({ throwOnError: true });
      return !Array.from(persisted.projects.values()).some((project) =>
        project.workspaces.some((workspace) => workspace.id === workspaceId)
      );
    } catch {
      return false;
    }
  }

  /**
   * Tear down what a creation set up before its config entry: the session, init record and
   * abort controller, and (only when `entryGone`) the session dir. While the entry persists,
   * the workspace still references that dir.
   */
  private async discardCreationState(
    workspaceId: string,
    initAbortController: AbortController,
    entryGone: boolean
  ): Promise<void> {
    initAbortController.abort();
    this.initAbortControllers.delete(workspaceId);
    this.initStateManager.clearInMemoryState(workspaceId);
    await this.disposeSession(workspaceId);
    if (!entryGone) return;
    // startInit persists its running status fire-and-forget. That write skips once the state
    // above is cleared, or this delete queues behind it on the per-workspace file lock, so the
    // write cannot recreate the removed dir.
    await this.initStateManager.deleteInitStatus(workspaceId);
    await fsPromises
      .rm(path.join(this.config.sessionsDir, workspaceId), { recursive: true, force: true })
      .catch((error: unknown) => {
        log.warn("Failed to remove the session dir of an aborted creation", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
  }

  /**
   * Undo a registration whose checkout could not be sanitized, or whose registration write
   * rejected (#4745): the config entry, the worktree this creation made, and the state
   * registered for it. Returns whether the entry is provably gone and the checkout it could not
   * delete, if any.
   */
  private async abortUnsanitizedCreation(args: {
    workspaceId: string;
    runtime: Runtime;
    runtimeConfig: RuntimeConfig;
    projectPath: string;
    workspaceName: string;
    trusted: boolean;
    initAbortController: AbortController;
    /**
     * What to do with a worktree checkout; "delete" runs `branch -d`, which keeps unmerged
     * branches but deletes merged ones. "force-delete" also removes a dirty or unpopulated
     * checkout but runs `branch -D`. The "-keep-branch" variants remove the checkout the same way
     * but never touch a branch this creation did not make (#4745, #4775, #4842).
     */
    checkout: "delete" | "delete-keep-branch" | "force-delete" | "force-delete-keep-branch";
  }): Promise<CreationRollbackResult> {
    const { workspaceId, checkout } = args;
    const rolledBack = await this.rollbackUnsanitizedWorkspaceRegistration(workspaceId);
    const leftovers: string[] = [];
    // WORKTREE runtimes created a fresh checkout; without deleting it,
    // retrying the same branch collides with the orphaned worktree and leaks
    // a suffixed checkout per attempt. LocalRuntime registered an EXISTING
    // user directory, which must be preserved (its deleteWorkspace is a
    // no-op by design, but we never call it here to keep that contract
    // explicit). Only after a successful config rollback: while the entry
    // persists, the checkout is still referenced.
    // A devcontainer creation made only a host worktree: its container comes from init, which
    // starts after every rollback point. Its runtime delete would also run `devcontainer down`,
    // which matches containers by path, so remove the worktree alone (#4775).
    const devcontainer = isDevcontainerRuntime(args.runtimeConfig);
    if (devcontainer) {
      assert(
        args.runtime instanceof DevcontainerRuntime,
        "a devcontainer creation must roll back through DevcontainerRuntime"
      );
    }
    // SSH, Docker and Coder creations have made nothing to delete by now (#4775): createWorkspace
    // only computes their path or container name (Docker also checks that the name is free), and
    // the checkout, container or Coder workspace comes from init, which starts after publication,
    // when no rollback point is left. Their runtime deletes would instead reach state this
    // creation did not make: an existing remote directory, or a container or Coder workspace of
    // the same name. So nothing is deleted. A new-mode Coder creation's provisioning token, which
    // only init would consume, is released below (#5113).
    if (rolledBack && (isWorktreeRuntime(args.runtimeConfig) || devcontainer)) {
      const force = checkout.startsWith("force-");
      const deleteOptions = { keepBranch: checkout.endsWith("-keep-branch") };
      // Worktree directories are named after the sanitized workspace name (branch names may
      // contain "/").
      const deleteResult = await (
        args.runtime instanceof DevcontainerRuntime
          ? args.runtime.deleteHostWorktree(
              args.projectPath,
              args.workspaceName,
              force,
              args.trusted,
              deleteOptions
            )
          : args.runtime.deleteWorkspace(
              args.projectPath,
              args.workspaceName,
              force,
              undefined,
              args.trusted,
              deleteOptions
            )
      ).catch((error: unknown) => ({
        success: false as const,
        error: getErrorMessage(error),
      }));
      if (!deleteResult.success) {
        log.warn("Failed to remove created worktree after sanitization aborted creation", {
          workspaceId,
          error: deleteResult.error,
        });
        leftovers.push(args.runtime.getWorkspacePath(args.projectPath, args.workspaceName));
      }
    }
    // Init never runs for this creation, whether or not the entry is gone.
    await args.runtime.releaseCreationSetup?.();
    // Tear down the in-memory state registered earlier in this creation
    // (session, init record, abort controller) exactly like workspace
    // removal would; without this every aborted retry against the same bad
    // file leaks another unreachable session for the process lifetime.
    await this.discardCreationStateAfterRollback(workspaceId, args.initAbortController, rolledBack);
    return { entryGone: rolledBack, leftovers };
  }

  /**
   * The paths a fork's failed checkout delete left (#4899). A multi-project runtime deletes one
   * checkout per project plus the container, so it names the ones it could not delete itself; its
   * workspace path is only the container (#4936).
   */
  private forkCleanupLeftovers(
    runtime: Runtime,
    projectPath: string,
    workspaceName: string,
    deleteResult: Awaited<ReturnType<Runtime["deleteWorkspace"]>>
  ): string[] {
    if (deleteResult.success) return [];
    if (runtime instanceof MultiProjectRuntime) return deleteResult.leftoverPaths ?? [];
    // A devcontainer names its container this way too, which the workspace path is not (#5120).
    if (deleteResult.leftoverPaths !== undefined) return deleteResult.leftoverPaths;
    // A Docker workspace path is the in-container /src; what is left is the container (#5117).
    if (runtime instanceof DockerRuntime) {
      return [`Docker container ${getContainerName(projectPath, workspaceName)}`];
    }
    return [runtime.getWorkspacePath(projectPath, workspaceName)];
  }

  /**
   * The last step of a creation rollback. A failure here is logged, not thrown: the entry and the
   * checkouts are already settled, and the caller must still report what was left (#4899).
   */
  private async discardCreationStateAfterRollback(
    workspaceId: string,
    initAbortController: AbortController,
    entryGone: boolean
  ): Promise<void> {
    await this.discardCreationState(workspaceId, initAbortController, entryGone).catch(
      (error: unknown) => logRegistrationRollbackFailure(workspaceId, error)
    );
  }

  /**
   * Run a creation rollback that deletes the checkout of an already persisted row, under the
   * structural mutation gate (#4476, #4883): from the registration write on, another backend
   * may see the row and use the workspace. If it does, keep the row and the checkout instead of
   * deleting them under that activity, and return false ("could not be rolled back", as for a
   * row that did not leave the config). `ignoreOwnKinds`: this creation's own activity that
   * `abort` ends itself (fork aborts and awaits its init); all other own activity refuses.
   */
  private async abortCreationUnlessInUse(
    workspaceId: string,
    initAbortController: AbortController,
    abort: () => Promise<CreationRollbackResult>,
    ignoreOwnKinds: ReadonlySet<WorkspaceUseKind> = new Set()
  ): Promise<CreationRollbackResult> {
    const gate = await this.acquireStructuralMutationGate(workspaceId, {
      ignoreKinds: ignoreOwnKinds,
      backgroundProcesses: "refuse",
      // A gate that cannot be taken (lock I/O error) cannot rule out a user either: keep the row.
    }).catch((error: unknown) => Err(getErrorMessage(error)));
    if (!gate.success) {
      log.warn("Kept a half-created workspace that is in use", { workspaceId, error: gate.error });
      await this.discardCreationState(workspaceId, initAbortController, false);
      return { entryGone: false, leftovers: [] };
    }
    try {
      return await abort();
    } finally {
      await gate.data();
    }
  }

  /**
   * #4818: undo the registration of a create()/fork() that failed after its config write and
   * before publishing the workspace, so the caller is not told creation failed while the workspace
   * stays listed (and, after the default grant, messageable). `rollback` is the operation's own
   * abort, which keeps
   * #4777's rules: only a branch this operation made is deleted, and the checkout only after a
   * strict read shows the entry gone. Returns the error to report, naming any leftovers (#4899).
   */
  private async rollBackFailedRegistration(
    workspaceId: string,
    rollback: () => Promise<CreationRollbackResult>,
    error: string
  ): Promise<string> {
    const { entryGone, leftovers } = await rollback().catch((rollbackError: unknown) => {
      logRegistrationRollbackFailure(workspaceId, rollbackError);
      // A cleanup step after the deregistration can throw too.
      return { entryGone: this.isRegistrationProvablyGone(workspaceId), leftovers: [] };
    });
    if (!entryGone) {
      return `${error} Additionally, the half-created workspace registration could not be rolled back; remove workspace ${workspaceId} manually before retrying.`;
    }
    // Setup may already have written activity (fork's goal inheritance, for example).
    await this.discardExtensionMetadataEntry(workspaceId);
    return withRollbackLeftovers(error, leftovers);
  }

  /**
   * Background init for a worktree announced before its files existed: populate the
   * checkout (streaming progress to the creation card), then sanitize plugin overrides
   * exactly as task worktrees do after materialization, then run the ordinary init.
   * A checkout failure fails the init like any deferred runtime's sync failure, but the
   * checkout is still sanitized first: a later step (submodules, .xumignore) can fail after
   * the tracked override file is already on disk, and sends proceed after a failed init.
   * A sanitize failure tears the creation down, as it would have at registration time.
   */
  private async materializeDeferredCheckout(args: {
    workspaceId: string;
    runtime: Runtime;
    runtimeConfig: RuntimeConfig;
    workspaceName: string;
    initParams: WorkspaceInitParams;
    pending: PendingMaterialization;
    initAbortController: AbortController;
    /** Whether the creation made the branch; a sanitize abort keeps one it merely reused. */
    createdBranch: boolean;
    /** Backend naming whose branch rename runs once the checkout is complete. */
    naming?: CreationNaming;
  }): Promise<void> {
    const { workspaceId, runtime, initParams } = args;
    assert(
      runtime.materializeWorkspace !== undefined,
      "materializeDeferredCheckout: runtime cannot materialize"
    );
    // Only removal may interrupt the file checkout itself: archive aborts init too but keeps
    // the checkout registered and never reruns it, so parking a half-populated worktree
    // would strand it. Archive awaits this settlement, so it parks complete files; every
    // other phase (the origin fetch before them; hooks, .xumignore, fast-forward, submodules
    // after them) honours its abort.
    const checkoutAbort = new AbortController();
    const forwardRemovalAbort = () => {
      if (this.removingWorkspaces.has(workspaceId)) checkoutAbort.abort();
    };
    args.initAbortController.signal.addEventListener("abort", forwardRemovalAbort);
    let materializeError: unknown;
    try {
      forwardRemovalAbort();
      await runtime.materializeWorkspace(
        { ...initParams, checkoutAbortSignal: checkoutAbort.signal },
        args.pending
      );
    } catch (error) {
      materializeError = error;
    } finally {
      args.initAbortController.signal.removeEventListener("abort", forwardRemovalAbort);
    }
    if (this.removingWorkspaces.has(workspaceId)) {
      // Removal owns the checkout now (it aborted us and awaits this settlement).
      return;
    }
    const sanitizeError = await this.sanitizeMaterializedTaskWorkspace(
      workspaceId,
      initParams.workspacePath,
      args.runtimeConfig
    );
    if (sanitizeError !== undefined) {
      log.error(`Workspace creation aborted for ${workspaceId}: ${sanitizeError}`);
      initParams.initLogger.logStderr(sanitizeError);
      // Announced, so another backend may already use the workspace: the abort runs under the
      // mutation gate and keeps the row while the workspace is in use (#4883).
      const rollback = await this.abortCreationUnlessInUse(
        workspaceId,
        args.initAbortController,
        () =>
          this.abortUnsanitizedCreation({
            workspaceId,
            runtime,
            runtimeConfig: args.runtimeConfig,
            projectPath: initParams.projectPath,
            workspaceName: args.workspaceName,
            trusted: initParams.trusted ?? false,
            initAbortController: args.initAbortController,
            // Not forced: the workspace is already announced. `branch -d` alone would still delete
            // a merged branch that existed before this creation (#4842).
            checkout: args.createdBranch ? "delete" : "delete-keep-branch",
          })
      );
      if (!rollback.entryGone) {
        initParams.initLogger.logStderr(
          `The half-created workspace could not be rolled back; remove workspace ${workspaceId} manually before retrying.`
        );
        initParams.initLogger.logComplete(-1);
        return;
      }
      if (rollback.leftovers.length > 0) {
        initParams.initLogger.logStderr(describeRollbackLeftovers(rollback.leftovers));
      }
      initParams.initLogger.logComplete(-1);
      // Already announced, unlike a registration-time abort.
      this.emit("metadata", { workspaceId, metadata: null });
      return;
    }
    if (materializeError !== undefined) {
      log.error(`Workspace checkout failed for ${workspaceId}:`, { error: materializeError });
      const [summary, ...details] = getErrorMessage(materializeError).split(/\r?\n/);
      initParams.initLogger.logStderr(`Initialization failed: ${summary}`);
      for (const line of details) {
        if (line) initParams.initLogger.logStderr(line);
      }
      initParams.initLogger.logComplete(-1);
      // No default consent (fail closed, #4455): the checkout is missing or incomplete, so the
      // row keeps no consent and the caller's settlement clears the pending mark. The user can
      // still opt in from the workspace's settings.
      return;
    }
    // Checkout populated and sanitized: only now may other task trees discover and message
    // this workspace. Granting at registration would rely on waitForInit, which a second
    // backend sharing this root does not observe.
    await this.runCreatedWorkspaceInit(
      runtime,
      initParams,
      workspaceId,
      args.workspaceName,
      args.naming,
      args.createdBranch,
      () => this.grantPendingDefaultUnrelatedWorkspaceConsent(workspaceId)
    );
  }

  /**
   * The init of a new workspace's populated checkout: a backend-named workspace's branch rename
   * first, then `beforeInit`, then the init hook. A backend-named workspace holds the init use
   * lease (#4857) from before its naming wait, not only while the hook runs: a structural rename
   * meanwhile, by this backend or another, would move the checkout and the provisional branch
   * under the branch rename and the hook. runBackgroundInit's own hold nests inside it.
   */
  private async runCreatedWorkspaceInit(
    runtime: Runtime,
    initParams: WorkspaceInitParams,
    workspaceId: string,
    workspaceName: string,
    naming: CreationNaming | undefined,
    createdBranch: boolean,
    beforeInit?: () => Promise<void>
  ): Promise<void> {
    const useLeases = workspaceUseLeasesFor(this.config);
    const init = async () => {
      if (naming) {
        await this.renameBranchAfterCreationNaming(
          runtime,
          initParams,
          workspaceName,
          naming,
          createdBranch
        );
        // Removal may have started during the naming wait; it now owns the checkout.
        if (this.removingWorkspaces.has(workspaceId)) return;
      }
      await beforeInit?.();
      await runBackgroundInit(runtime, initParams, workspaceId, useLeases, log);
    };
    if (!naming) return init();
    await withInitUseLease(useLeases, workspaceId, init).catch((error: unknown) => {
      // The hold refuses while another backend mutates the workspace: neither the rename nor the
      // hook ran.
      naming.settleBranch();
      initParams.initLogger.logStderr(`Initialization failed: ${getErrorMessage(error)}`);
      initParams.initLogger.logComplete(-1);
    });
  }

  setWorkspaceGoalService(service: WorkspaceGoalService): void {
    this.workspaceGoalService = service;
  }

  /**
   * Set the terminal service for cleanup on workspace removal.
   */
  setTerminalService(terminalService: TerminalService): void {
    this.terminalService = terminalService;
    // Archive admission pairing for terminal startups: create() checks this guard in the same
    // synchronous block as its startup reservation, so whichever of {archive gate, terminal
    // entry} runs first is observed by the other (see archiveUnlocked's refuseLiveUserActivity
    // gate and TerminalService.create). Removal is covered too (#4478): it closes terminals
    // before deleting the checkout, so a terminal still starting then must be refused or
    // closed by TerminalService's post-spawn recheck, as the desktop-session guard does.
    terminalService.setWorkspaceArchiveGuard(
      (workspaceId) =>
        this.archivingWorkspaces.has(workspaceId) || this.removingWorkspaces.has(workspaceId)
    );
  }

  setDesktopSessionManager(manager: DesktopSessionManager): void {
    this.desktopSessionManager = manager;
    // Archive admission pairing for desktop startups (mirrors setTerminalService above):
    // ensureStarted checks this guard in the same synchronous block that registers its startup
    // promise, so whichever of {archive gate, desktop startup entry} runs first is observed by
    // the other. Removal latches removingWorkspaces before closing the desktop and only then
    // awaits config deletion, so a borrower bridge connecting in that window must be refused
    // by the same guard rather than start a session the removal never closes.
    manager.setWorkspaceArchiveGuard(
      (workspaceId) =>
        this.archivingWorkspaces.has(workspaceId) || this.removingWorkspaces.has(workspaceId)
    );
  }

  private async closeDesktopSessionBestEffort(
    workspaceId: string,
    reason: "archive" | "remove"
  ): Promise<void> {
    try {
      await this.desktopSessionManager?.close(workspaceId);
    } catch (error) {
      log.debug(
        `Failed to close desktop session during ${reason} for workspace ${workspaceId}: ${getErrorMessage(error)}`
      );
    }
  }

  /** Background dream consolidation (memory-consolidation experiment); wired by coreServices. */
  setMemoryConsolidationService(service: {
    triggerInBackground(workspaceId: string, trigger: "compaction" | "archive"): void;
    triggerHarvestThenSweepInBackground(metadata: CompactionCompletionMetadata): void;
    cancelInFlightConsolidation(workspaceId: string): Promise<void>;
    releaseRemovalCancellation(workspaceId: string): void;
    finalizeHarvestsForRemoval(workspaceId: string): Promise<void>;
  }): void {
    this.memoryConsolidationService = service;
  }

  setSharedWorkspaceMemoryStore(store: SharedWorkspaceMemoryStoreForRemoval): void {
    this.sharedWorkspaceMemoryStore = store;
  }

  /**
   * Called (synchronously, must not throw) after a successful todo_write/propose_plan call. The
   * artifacts goal status board re-renders its checklist here.
   */
  setOnTodosChanged(listener: (workspaceId: string) => void): void {
    this.onTodosChanged = listener;
  }

  setWorkspaceLifecycleHooks(hooks: WorkspaceLifecycleHooks): void {
    this.workspaceLifecycleHooks = hooks;
  }

  setWorktreeArchiveSnapshotService(service: WorktreeArchiveSnapshotLifecycleService): void {
    this.worktreeArchiveSnapshotService = service;
  }

  /**
   * A patch job can still read a removed workspace's checkout (a workspace turn's target) or write
   * into its store (its own turns' targets): removal lets those settle first, so the patch is
   * whole and the roll-up carries it, not its pending marker.
   */
  private async waitForPatchJobsOf(workspaceId: string): Promise<void> {
    await this.agentTaskIntegration?.waitForPatchJobsOf(workspaceId);
  }

  setAgentTaskIntegration(integration: AgentTaskIntegration): void {
    this.agentTaskIntegration = integration;
  }

  /** DevTools debug-log cleanup on archive/remove; wired by coreServices. */
  setDevToolsService(service: WorkspaceDevToolsCleanup): void {
    this.devToolsService = service;
  }

  /** The desktop layer's AI proxy: durable watcher runs get the variables a turn's bash gets. */
  setBashAiProxy(proxy: Pick<BashAiProxyService, "envFor">): void {
    this.bashAiProxy = proxy;
  }

  /** Best effort, as in the bash tool: a proxy problem leaves the run without the pair. */
  private async watcherAiProxyEnv(
    workspaceId: string,
    runtimeType: RuntimeMode,
    secretKeys: readonly string[]
  ): Promise<Record<string, string> | undefined> {
    try {
      return await this.bashAiProxy?.envFor(workspaceId, runtimeType, secretKeys);
    } catch (error) {
      log.warn("[watchers] AI proxy env setup failed", {
        workspaceId,
        error: getErrorMessage(error),
      });
      return undefined;
    }
  }

  setDraftForkCopier(service: {
    copyWorkspaceDraftForFork(sourceWorkspaceId: string, newWorkspaceId: string): Promise<void>;
  }): void {
    this.draftForkCopier = service;
  }

  /** Status page agent pass cancellation on remove; wired by the service container. */
  setStatusPageAgentCanceller(service: {
    cancelInFlightPass(workspaceId: string): Promise<void>;
  }): void {
    this.statusPageAgentCanceller = service;
  }

  setPromptCacheKeepWarm(service: { forget(workspaceId: string): void }): void {
    this.promptCacheKeepWarm = service;
  }

  /**
   * The workspace's prompt is no longer the one its last request sent (clear, reset, start
   * here, rollover, a replaced history) or the workspace goes away: its cached prefix must not
   * be refreshed again.
   */
  private forgetPromptCachePrefix(workspaceId: string): void {
    this.promptCacheKeepWarm?.forget(workspaceId);
  }

  /**
   * Block turn admission while a background service (stale workspace-turn
   * recovery) settles state of an idle workspace (r40). Fails when a turn is
   * active: it must not act inside a PREPARING snapshot window or between a
   * streaming turn's user row and its response. Same Dekker pairing as
   * acquireContextMutationAdmissionGuard, without the send entry-set.
   */
  acquireIdleTurnExclusion(workspaceId: string): Result<Disposable> {
    // #4965: model-driven archive and task_remove hold archivingWorkspaces through their
    // lossy-work checks and the destructive step, and removal holds removingWorkspaces, so
    // refuse here; an exclusion taken first is counted below and refuses their hold instead.
    // Both run in one synchronous block, like the other preflight admissions.
    if (this.archivingWorkspaces.has(workspaceId) || this.removingWorkspaces.has(workspaceId)) {
      return Err("the workspace is being archived or removed");
    }
    const session = this.getOrCreateSession(workspaceId);
    const hold = session.holdTurnAdmission();
    // Pending mid-stream compaction counts as turn work (r43): its direct
    // session send bypasses this service's entry accounting.
    if (session.hasActiveOrPendingTurnWork() || this.aiService.isStreaming(workspaceId)) {
      hold[Symbol.dispose]();
      return Err("a turn is preparing or streaming");
    }
    // r41: a send between its entry check and admission looks idle here, but
    // may have already persisted its user row. Refuse instead; the caller
    // reports a retryable failure. Counted synchronously at the send's entry,
    // so on a single thread one side always observes the other.
    if (this.sendPreflight.hasSendInPreflight(workspaceId)) {
      hold[Symbol.dispose]();
      return Err("a send is being admitted");
    }
    const counted = this.operationAdmission.idleTurnExclusion.acquire(workspaceId);
    return Ok({
      [Symbol.dispose]: () => {
        counted[Symbol.dispose]();
        hold[Symbol.dispose]();
      },
    });
  }

  private getWorktreeArchiveBehavior(): "keep" | "delete" | "snapshot" {
    return (
      this.config.loadConfigOrDefault().worktreeArchiveBehavior ?? DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR
    );
  }

  private isSharedTaskWorkspace(workspaceId: string): boolean {
    const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
    return entry?.workspace.taskIsolation === "none";
  }

  private async getCurrentArchiveUntrackedPaths(args: {
    workspaceId: string;
    workspaceMetadata: WorkspaceMetadata;
  }): Promise<Result<string[]>> {
    if (this.worktreeArchiveSnapshotService == null) {
      return Ok([]);
    }

    if (!isWorktreeRuntime(args.workspaceMetadata.runtimeConfig)) {
      return Ok([]);
    }

    // Multi-project workspaces skip snapshot capture entirely, so there is nothing to confirm.
    if (
      Array.isArray(args.workspaceMetadata.projects) &&
      args.workspaceMetadata.projects.length > 1
    ) {
      return Ok([]);
    }

    const unsupportedUntrackedPathsResult =
      await this.worktreeArchiveSnapshotService.getUnsupportedUntrackedPaths({
        workspaceId: args.workspaceId,
        workspaceMetadata: args.workspaceMetadata,
      });
    if (!unsupportedUntrackedPathsResult.success) {
      return Err(unsupportedUntrackedPathsResult.error);
    }

    return Ok(normalizeArchiveUntrackedPaths(unsupportedUntrackedPathsResult.data));
  }

  private async getArchiveUntrackedFilesConfirmation(args: {
    workspaceId: string;
    workspaceMetadata: WorkspaceMetadata;
    acknowledgedUntrackedPaths?: string[];
  }): Promise<Result<ArchiveLossyUntrackedFilesConfirmation | null>> {
    const currentUntrackedPathsResult = await this.getCurrentArchiveUntrackedPaths({
      workspaceId: args.workspaceId,
      workspaceMetadata: args.workspaceMetadata,
    });
    if (!currentUntrackedPathsResult.success) {
      return Err(currentUntrackedPathsResult.error);
    }

    const currentUntrackedPaths = currentUntrackedPathsResult.data;
    if (currentUntrackedPaths.length === 0) {
      return Ok(null);
    }

    if (args.acknowledgedUntrackedPaths == null) {
      return Ok(buildArchiveLossyUntrackedFilesConfirmation(currentUntrackedPaths));
    }

    if (
      !areArchiveUntrackedPathListsEqual(args.acknowledgedUntrackedPaths, currentUntrackedPaths)
    ) {
      return Ok(buildArchiveLossyUntrackedFilesConfirmation(currentUntrackedPaths));
    }

    return Ok(null);
  }

  /**
   * Best-effort startup recovery for non-task chats so restart auto-retry can resume
   * interrupted turns before the user explicitly opens each workspace.
   */
  async initialize(options?: { signal?: AbortSignal }): Promise<void> {
    const startupStartedAt = Date.now();

    try {
      await this.cleanupOrphanScratchWorkdirs().catch((error: unknown) => {
        log.debug("Failed to clean orphaned scratch workdirs", { error });
      });
      // Side chats survive restart like other conversations. Only explicit close or their
      // parent's removal/archive discards them; startup cannot infer ownership from age.
      const allMetadata = await this.config.getAllWorkspaceMetadata({ probeCheckouts: false });
      await this.cleanupOrphanSessionDirs(allMetadata).catch((error: unknown) => {
        log.debug("Failed to clean orphaned session directories", { error });
      });
      // Before chat recovery below, so a resumed turn already finds its attachments. Capped like
      // the .code-workspace sync: a stalled volume must not delay recovery; past the deadline the
      // sweep keeps running in the background and never rejects.
      await raceWithAbortAndTimeout(
        this.recoverPendingStagedAttachmentRehydration(allMetadata, options?.signal).catch(
          (error: unknown) => {
            log.warn("Failed to recover pending staged attachment rehydration", {
              error: getErrorMessage(error),
            });
          }
        ),
        { signal: options?.signal, timeoutMs: STARTUP_STAGED_ATTACHMENT_RECOVERY_TIMEOUT_MS }
      );
      let scheduledCount = 0;
      let skippedTaskCount = 0;
      let skippedArchivedCount = 0;

      // Shutdown may have started during the cleanups above; the (synchronous) loop below must
      // not spawn recovery sessions that beginShutdown() has already swept.
      if (options?.signal?.aborted === true) {
        log.info("[startup] WorkspaceService.initialize cancelled before scheduling recovery");
        return;
      }
      // This can run while the server is already serving clients, and the cleanups above took
      // time: re-read config right before the (synchronous) scheduling loop so a workspace archived
      // or removed since `allMetadata` was read does not get a hidden recovery stream.
      const liveConfig = this.config.loadConfigOrDefault();
      for (const metadata of allMetadata) {
        if (metadata.parentWorkspaceId != null) {
          skippedTaskCount += 1;
          continue;
        }

        const live = findWorkspaceEntry(liveConfig, metadata.id)?.workspace;
        if (live == null || isWorkspaceArchived(live.archivedAt, live.unarchivedAt)) {
          skippedArchivedCount += 1;
          continue;
        }

        this.startStartupRecovery(metadata.id, metadata);
        scheduledCount += 1;
      }

      // Repair .code-workspace drift from lifecycle changes that happened while
      // the app was not running. Each sync is internally bounded, but startup
      // additionally caps the whole loop: many enabled projects on a stalled
      // filesystem must never delay launch. Past the deadline the loop keeps
      // running in the background; syncProjectCodeWorkspace never throws, so
      // the orphaned promise cannot reject unhandled.
      const codeWorkspaceSyncAll = (async () => {
        for (const [projectPath, projectConfig] of this.config.loadConfigOrDefault().projects) {
          if (projectConfig.codeWorkspaceSyncPath?.trim()) {
            await syncProjectCodeWorkspace(this.config, projectPath);
          }
        }
      })();
      await raceWithAbortAndTimeout(codeWorkspaceSyncAll, {
        timeoutMs: STARTUP_CODE_WORKSPACE_SYNC_TIMEOUT_MS,
      });

      log.info("[startup] WorkspaceService.initialize completed", {
        totalMs: Date.now() - startupStartedAt,
        scheduledCount,
        skippedTaskCount,
        skippedArchivedCount,
      });
    } catch (error) {
      log.warn("[startup] WorkspaceService.initialize failed", {
        totalMs: Date.now() - startupStartedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  isExperimentEnabled(experimentId: (typeof EXPERIMENT_IDS)[keyof typeof EXPERIMENT_IDS]): boolean {
    return this.experimentsService?.isExperimentEnabled(experimentId) === true;
  }

  private async stopLiveWorkspaceActivityForArchive(workspaceId: string): Promise<void> {
    // Archiving removes the workspace from the sidebar; ensure we don't leave a stream running
    // "headless" with no obvious UI affordance to interrupt it.
    if (this.aiService.isStreaming(workspaceId)) {
      const stopResult = await this.interruptStream(workspaceId);
      if (!stopResult.success) {
        log.debug("Failed to stop stream during workspace archive", {
          workspaceId,
          error: stopResult.error,
        });
      }
    }

    // Archiving hides workspace UI; do not leave terminal PTYs running headless.
    this.terminalService?.closeWorkspaceSessions(workspaceId);

    // Cached MCP servers outlive the stream that started them, and stdio ones run inside the
    // checkout a snapshot archive is about to delete. Removal-style stop (no
    // retainRestartOptions): its stop-epoch bump makes a startup already in flight close its late
    // clients instead of publishing them; servers restart lazily on the first MCP use after
    // unarchive.
    await this.mcpServerManager?.stopServers(workspaceId);

    // archiveUnlocked already stopped this workspace's background processes before its hooks
    // and keeps the workspace sealed. A foreground command of the stream stopped above whose
    // migration the seal refused meanwhile is still being killed: cleanup() waits for it (and
    // stops anything else), so it cannot outlive the checkout. Same order as removal: stream
    // stop, then cleanup. Bounded: a throw here skips the checkout deletion (#5477).
    await this.backgroundProcessManager.cleanup(workspaceId, { failClosedAfterDrainTimeout: true });
  }

  /**
   * What ends before archive writes archivedAt. Borrowed desktop viewers release input before
   * archivedAt revokes their bridge identity (a snapshot archive closed them before its capture).
   * An archived sub-agent runs again only once it is unarchived and reawakened, so an active one
   * ends as task_stop ends it, and whoever waits on its report hears it was interrupted. The write
   * then finds it interrupted, so its shared-desktop settlement leaves it alone.
   */
  private async endActivityBeforeArchiveWrite(
    workspaceId: string,
    options: { desktopSessionClosed: boolean }
  ): Promise<void> {
    if (!options.desktopSessionClosed) {
      await this.closeDesktopSessionBestEffort(workspaceId, "archive");
    }
    await this.agentTaskIntegration?.stopAgentTaskForArchiveWhileTaskTreeLocked(workspaceId);
  }

  /**
   * Setup listeners to update metadata store based on AIService events.
   * This tracks workspace recency and streaming status for VS Code extension integration.
   */
  private setupMetadataListeners(): void {
    // Update streaming status and recency on stream start
    this.aiService.on("stream-start", (data: unknown) => {
      if (isStreamStartEvent(data)) {
        const generation = (this.streamingGenerations.get(data.workspaceId) ?? 0) + 1;
        this.streamingGenerations.set(data.workspaceId, generation);
        if (data.agentId === "compact" || data.mode === "compact") {
          this.compactionStreamGenerations.set(data.workspaceId, generation);
        } else {
          this.compactionStreamGenerations.delete(data.workspaceId);
        }
        // These metadata writes stay unawaited (EventEmitter does not await listeners) but go
        // through the cleanup tracker so the shutdown join waits for them (#5055). The tracker
        // calls each one synchronously, so updateStreamingStatus still queues them in event order.
        void this.trackWorkspaceCleanup(() =>
          this.updateStreamingStatus(data.workspaceId, true, {
            model: data.model,
            thinkingLevel: data.thinkingLevel,
            generation,
          })
        );
      }
    });

    this.aiService.on("stream-end", (data: unknown) => {
      if (isStreamEndEvent(data)) {
        void this.trackWorkspaceCleanup(() => this.handleStreamCompletion(data.workspaceId));
        this.scheduleBashMonitorWakeReconcile(data.workspaceId);
      }
    });

    this.aiService.on("stream-abort", (data: unknown) => {
      if (isStreamAbortEvent(data)) {
        void this.trackWorkspaceCleanup(() => this.stopStreamingStatus(data.workspaceId));
        this.scheduleBashMonitorWakeReconcile(data.workspaceId);
        // Goal mutations are drained by AgentSession after any abort accounting
        // runs. Draining here would race ahead of AgentSession's stream-abort
        // listener and could charge the aborted in-flight stream to a goal that
        // was queued during that stream. User aborts are still discarded by
        // recordUserStoppedStream in AgentSession.
      }
    });

    this.aiService.on("error", (data: unknown) => {
      if (isStreamErrorEvent(data)) {
        // Read the idle-compaction marker before stopStreamingStatus clears it, so a
        // mid-stream failure (e.g. provider rejecting the compaction model) stops the loop.
        if (this.idleCompactingWorkspaces.has(data.workspaceId)) {
          this.reportIdleCompactionOutcome(data.workspaceId, {
            success: false,
            modelNotFound: data.errorType === "model_not_found",
          });
        }
        void this.trackWorkspaceCleanup(() => this.stopStreamingStatus(data.workspaceId));
        this.scheduleBashMonitorWakeReconcile(data.workspaceId);
        void this.workspaceGoalService?.applyPendingAfterStreamEnd(data.workspaceId);
      }
    });

    this.aiService.on("tool-call-end", (data: unknown) => {
      if (!isToolCallEndEvent(data) || data.replay === true) {
        return;
      }

      if (data.toolName === "status_set") {
        const agentStatus = statusSetResultStatus(data.result);
        if (!agentStatus) {
          return;
        }

        // Tracked like the stream-listener writes above so the shutdown join waits (#5059).
        // The tracker calls the write synchronously, so writes still start in event order.
        void this.trackWorkspaceCleanup(() =>
          this.updateAgentStatus(data.workspaceId, agentStatus)
        );
        return;
      }

      if (
        (data.toolName === "todo_write" || data.toolName === "propose_plan") &&
        isSuccessfulToolResult(data.result)
      ) {
        this.todosWritten(data.workspaceId);
      }
    });

    this.aiService.on("bridge-call", (data: unknown) => this.bridgeCallEnded(data));
  }

  /**
   * Bash-only: a `xum tool todo_write` call has no tool-call-end of its own, so its live event
   * (bridgeCallLiveEvent, also for a call made after its bash call returned) refreshes the status.
   */
  private bridgeCallEnded(data: unknown): void {
    if (!isBridgeCallEvent(data)) return;
    if (data.call.toolName === "todo_write" && data.call.result?.ok === true) {
      this.todosWritten(data.workspaceId);
    }
  }

  /** A todo_write (or propose_plan) succeeded: refresh the sidebar's todo status. */
  private todosWritten(workspaceId: string): void {
    // Same shutdown join (#5059); ordering stays with todoStatusUpdateQueue.
    void this.trackWorkspaceCleanup(() => this.updateTodoStatusFromStorage(workspaceId));
    try {
      this.onTodosChanged?.(workspaceId);
    } catch (error) {
      log.debug("Todos-changed listener failed", { workspaceId, error });
    }
  }

  private setupInitMetadataListeners(): void {
    // When init completes, refresh metadata so the UI can clear isInitializing and swap
    // "Cancel creation" back to the normal archive affordance.
    this.initStateManager.on("init-end", (event: unknown) => {
      if (!isWorkspaceEvent(event)) {
        return;
      }
      void this.refreshAndEmitMetadata(event.workspaceId);
    });
  }

  private mergeCachedActiveWorkflowRuns(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot | null
  ): WorkspaceActivitySnapshot | null {
    const activeRunIds = this.workflowRuns.installedActiveWorkflowRunIds(workspaceId);
    if (activeRunIds == null) {
      return snapshot;
    }
    if (snapshot == null && activeRunIds.size === 0) {
      return null;
    }
    return mergeActiveWorkflowRuns(snapshot, activeRunIds);
  }

  private getBashWakeCounts(workspaceId: string): BashWakeCounts {
    return {
      activeBashMonitorCount: this.backgroundProcessManager.getActiveMonitorCount(workspaceId),
      activeBashExitWakeCount: this.backgroundProcessManager.getArmedExitWakeCount(workspaceId),
    };
  }

  private readonly lastGoodPendingWakesByWorkspace = new Map<
    string,
    {
      snapshot: BashMonitorWakeReconcilerSnapshot;
      registryRows: readonly BashMonitorRegistryRecord[];
    }
  >();

  // One retry timer per workspace after a failed pending-wake read. The fallback above
  // makes listBackgroundProcesses RESOLVE, so the subscription's failure-retry path never
  // sees the error — and with no live process there may be no later change event either.
  // Re-emitting a change re-drives a read; if that read fails again its own catch
  // reschedules, giving the same bounded once-per-delay retry loop as the subscription,
  // and the chain stops as soon as a read succeeds or no subscriber re-reads.
  private readonly pendingWakeReadRetryTimers = new Map<string, NodeJS.Timeout>();

  private schedulePendingWakeReadRetry(workspaceId: string): void {
    if (this.pendingWakeReadRetryTimers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.pendingWakeReadRetryTimers.delete(workspaceId);
      this.notifyBashMonitorWakeStateChanged(workspaceId);
    }, 1_000);
    // Never hold process shutdown open for a UI refresh nudge.
    timer.unref();
    this.pendingWakeReadRetryTimers.set(workspaceId, timer);
  }

  private notifyBashMonitorWakeStateChanged(workspaceId: string): void {
    this.backgroundProcessManager.notifyMonitorWakeStateChanged(workspaceId);
  }

  private mergeCurrentBashWakeCounts(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot | null
  ): WorkspaceActivitySnapshot | null {
    const counts = this.getBashWakeCounts(workspaceId);
    if (snapshot == null && !hasBashWakes(counts)) {
      return snapshot;
    }
    return mergeBashWakeCounts(snapshot, counts);
  }

  private async mergeCurrentActiveWorkflowRuns(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot
  ): Promise<WorkspaceActivitySnapshot> {
    return mergeActiveWorkflowRuns(
      snapshot,
      await this.workflowRuns.getActiveWorkflowRunIds(workspaceId)
    );
  }

  public async emitWorkflowRunActivity(event: {
    workspaceId: string;
    runId: string;
    status: WorkflowRunStatus;
  }): Promise<void> {
    assert(event.workspaceId.length > 0, "emitWorkflowRunActivity requires workspaceId");
    assert(event.runId.length > 0, "emitWorkflowRunActivity requires runId");
    await this.workflowRuns.updateActiveWorkflowRunCount(event);
    let snapshot: WorkspaceActivitySnapshot | null;
    try {
      snapshot = await this.extensionMetadata.getSnapshot(event.workspaceId, {
        throwOnError: true,
      });
    } catch (error) {
      // Emitting a suspect (partial-main) snapshot after a failed sidecar
      // reconcile would clear goal/status in the renderer with no repair
      // event. Retention is recoverable: the run count is already cached,
      // so the next emit or list read delivers it.
      log.debug("Skipping workflow-run activity emit after failed snapshot read", {
        workspaceId: event.workspaceId,
        error,
      });
      return;
    }
    this.emitWorkspaceActivity(event.workspaceId, snapshot);
  }

  /**
   * Public so AgentStatusService can broadcast a snapshot it produced after
   * a direct setX call. (Most callers use emitWorkspaceActivityUpdate, which
   * couples persist + emit but swallows persist errors.)
   */
  public emitWorkspaceActivity(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot | null
  ): void {
    const activity = this.mergeCurrentBashWakeCounts(
      workspaceId,
      this.mergeCachedActiveWorkflowRuns(
        workspaceId,
        this.overlayPendingGoal(workspaceId, snapshot)
      )
    );
    // A late in-flight producer (e.g. a stream-abort stop-status handler mid
    // todo read) can complete after removal deleted this workspace's
    // metadata entry. Its disk write is already blocked by the write
    // tombstone; suppress the broadcast too, or the renderer re-inserts the
    // removed id into its activity map after having processed the
    // metadata-removal event. Null (clearing) emissions stay allowed — the
    // check runs on the MERGED payload (not the raw snapshot) because the
    // workflow/bash-monitor cache overlays above can turn a null snapshot
    // into a non-null activity from still-populated caches, which would
    // re-insert the deleted id just the same.
    if (activity !== null && this.extensionMetadata.isWorkspaceDeleted(workspaceId)) {
      return;
    }
    this.emit("activity", { workspaceId, activity });
  }

  /**
   * Overlay the optimistic mid-stream goal onto an activity snapshot.
   *
   * A goal set while the agent is streaming is held as optimistic state in the
   * goal service until stream-end persistence; goal.json keeps the pre-stream
   * goal. Activity snapshots built from persisted metadata (status_set,
   * todo_write, recency, streaming) therefore still carry the pre-stream goal,
   * and emitting them as-is makes the Goal tab flicker back to the stale goal
   * mid-stream until the next goal read re-emits the optimistic one. Overlaying
   * the pending snapshot here keeps the displayed goal stable across those
   * emits. Authoritative goal emits authored by the goal service are left
   * untouched: transient goal pushes already carry the optimistic goal
   * (`transientGoalOnly`), and abort reverts / durable persistence clear the
   * pending snapshot before emitting, so they win naturally.
   */
  private overlayPendingGoal(
    workspaceId: string,
    snapshot: WorkspaceActivitySnapshot | null
  ): WorkspaceActivitySnapshot | null {
    if (!snapshot || snapshot.transientGoalOnly === true) {
      return snapshot;
    }
    const pending = this.workspaceGoalService?.getPendingGoalSnapshot(workspaceId);
    if (!pending) {
      return snapshot;
    }
    return { ...snapshot, goal: pending };
  }

  private async emitWorkspaceActivityUpdate(
    workspaceId: string,
    description: string,
    update: () => Promise<WorkspaceActivitySnapshot>
  ): Promise<void> {
    try {
      this.emitWorkspaceActivity(
        workspaceId,
        await this.mergeCurrentActiveWorkflowRuns(workspaceId, await update())
      );
    } catch (error) {
      log.error(`Failed to ${description}`, { workspaceId, error });
    }
  }

  private async updateRecencyTimestamp(workspaceId: string, timestamp?: number): Promise<void> {
    await this.emitWorkspaceActivityUpdate(workspaceId, "update workspace recency", () =>
      this.extensionMetadata.updateRecency(workspaceId, timestamp ?? Date.now())
    );
  }

  public async updateAgentStatus(
    workspaceId: string,
    agentStatus: ExtensionAgentStatus | null
  ): Promise<void> {
    await this.emitWorkspaceActivityUpdate(workspaceId, "update workspace agent status", () =>
      this.extensionMetadata.setAgentStatus(workspaceId, agentStatus)
    );
  }

  private async updateTodoStatusFromStorage(workspaceId: string): Promise<void> {
    const previousUpdate = this.todoStatusUpdateQueue.get(workspaceId) ?? Promise.resolve();
    const nextUpdate = previousUpdate
      .catch(() => undefined)
      .then(async () => {
        const sessionDir = path.join(this.config.sessionsDir, workspaceId);
        // Outside the agent loop: the host's session files.
        const todos = await readTodosForSessionDir(sessionDir, nodeSessionFiles);
        const todoStatus = deriveTodoStatus(todos) ?? null;

        await this.emitWorkspaceActivityUpdate(workspaceId, "update workspace todo status", () =>
          this.extensionMetadata.setTodoStatus(workspaceId, todoStatus, todos.length > 0)
        );
      });

    this.todoStatusUpdateQueue.set(workspaceId, nextUpdate);
    try {
      await nextUpdate;
    } finally {
      if (this.todoStatusUpdateQueue.get(workspaceId) === nextUpdate) {
        this.todoStatusUpdateQueue.delete(workspaceId);
      }
    }
  }

  private async updateStreamingStatus(
    workspaceId: string,
    streaming: boolean,
    update: ExtensionMetadataStreamingUpdate = {}
  ): Promise<void> {
    // Each write awaits file I/O before ExtensionMetadataService queues it, so a stream-start
    // write could land after the stop that followed it and leave the workspace "streaming"
    // (#5055). Starts run in call order and every stop waits for the start writes before it.
    // A start never waits for a stop: a stale stop parked in its todo read must not delay a
    // newer stream's start (the generation check then drops that stop).
    // writeStreamingStatus never rejects.
    const previousStart = this.pendingStreamingStartWrites.get(workspaceId);
    if (!streaming) {
      await previousStart;
      return this.writeStreamingStatus(workspaceId, false, update);
    }
    const write = (previousStart ?? Promise.resolve()).then(() =>
      this.writeStreamingStatus(workspaceId, true, update)
    );
    this.pendingStreamingStartWrites.set(workspaceId, write);
    try {
      await write;
    } finally {
      if (this.pendingStreamingStartWrites.get(workspaceId) === write) {
        this.pendingStreamingStartWrites.delete(workspaceId);
      }
    }
  }

  private async writeStreamingStatus(
    workspaceId: string,
    streaming: boolean,
    update: ExtensionMetadataStreamingUpdate
  ): Promise<void> {
    const streamGeneration = update.generation ?? this.streamingGenerations.get(workspaceId) ?? 0;
    try {
      let { hasTodos, todoStatus } = update;
      if (!streaming && (hasTodos === undefined || todoStatus === undefined)) {
        // Stop snapshots need an authoritative todo summary even for background workspaces,
        // and centralizing the read here preserves the fire-and-forget abort/error handlers.
        const sessionDir = path.join(this.config.sessionsDir, workspaceId);
        // Outside the agent loop: the host's session files.
        const todos = await readTodosForSessionDir(sessionDir, nodeSessionFiles);
        hasTodos ??= todos.length > 0;
        // When there are no todos to derive from, leave `todoStatus` undefined
        // so setStreaming doesn't touch the slot. AgentStatusService writes
        // its AI-generated summary into the same `todoStatus` field — passing
        // `null` here would clobber a freshly generated summary every time a
        // free-form (no-todo) turn ends. Explicit clears still happen via
        // setTodoStatus(null) when the agent calls `todo_write([])`.
        todoStatus ??= deriveTodoStatus(todos);
      }
      if (
        !streaming &&
        update.generation !== undefined &&
        update.generation !== (this.streamingGenerations.get(workspaceId) ?? 0)
      ) {
        // A newer stream has started since this stop was initiated, so dropping the stale
        // streaming=false write preserves the active stream's metadata snapshot.
        return;
      }

      const snapshot = await this.extensionMetadata.setStreaming(workspaceId, streaming, {
        ...update,
        ...(todoStatus !== undefined ? { todoStatus } : {}),
        ...(hasTodos !== undefined ? { hasTodos } : {}),
      });
      // Compaction tagging is stop-snapshot only. Never tag streaming=true updates,
      // otherwise fast follow-up turns can inherit stale compaction metadata before cleanup runs.
      const shouldTagCompaction =
        !streaming && this.compactionStreamGenerations.get(workspaceId) === streamGeneration;
      const shouldTagIdleCompaction = !streaming && this.idleCompactingWorkspaces.has(workspaceId);
      this.emitWorkspaceActivity(
        workspaceId,
        await this.mergeCurrentActiveWorkflowRuns(workspaceId, {
          ...snapshot,
          ...(shouldTagCompaction ? { isCompaction: true } : {}),
          ...(shouldTagIdleCompaction ? { isIdleCompaction: true } : {}),
        })
      );
    } catch (error) {
      log.error("Failed to update workspace streaming status", { workspaceId, error });
    } finally {
      // Compaction markers are turn-scoped. Always clear matching streaming=false
      // transitions, even when metadata writes fail, so stale state cannot leak into
      // future user streams. Match by generation so an old stop cannot clear a newer
      // compaction that started while the stop snapshot was doing async work.
      if (!streaming) {
        if (this.compactionStreamGenerations.get(workspaceId) === streamGeneration) {
          this.compactionStreamGenerations.delete(workspaceId);
        }
        this.idleCompactingWorkspaces.delete(workspaceId);
      }
    }
  }

  /**
   * Snapshot the current streaming generation and fire a streaming=false metadata update.
   * Accepts an optional pre-captured generation for callers that need to snapshot before
   * async work (e.g., handleStreamCompletion captures before updateRecencyTimestamp so a
   * concurrent stream-start won't cause the stop to silently overwrite the newer stream).
   */
  private stopStreamingStatus(workspaceId: string, capturedGeneration?: number): Promise<void> {
    const generation = capturedGeneration ?? this.streamingGenerations.get(workspaceId) ?? 0;
    return this.updateStreamingStatus(workspaceId, false, { generation });
  }

  private async handleStreamCompletion(workspaceId: string): Promise<void> {
    const generation = this.streamingGenerations.get(workspaceId) ?? 0;
    const isIdleCompaction = this.idleCompactingWorkspaces.has(workspaceId);

    // Note: idle-compaction success/failure is reported from onIdleCompactionOutcome
    // (after the summary is actually persisted), not here — a clean provider stream-end
    // does not guarantee the post-stream history compaction succeeded.

    // Idle compaction is maintenance work, so preserve the pre-existing recency.
    // That keeps the workspace from jumping to the top of the sidebar and also
    // prevents the background activity path from treating compaction as a fresh response.

    if (!isIdleCompaction) {
      // Always use Date.now() for stream-completion recency.
      // extractTimestamp() returns the message-creation timestamp from stream
      // metadata, which is effectively the same as the sendMessage recency and
      // can lose the race against the frontend's lastRead (set via Date.now()
      // after the IPC round-trip). Using a fresh timestamp here ensures the
      // completion recency is strictly after any earlier lastRead write.
      // Wall clock on purpose: the renderer writes lastRead with Date.now() (#7282).
      await this.updateRecencyTimestamp(workspaceId, nodeClock.nowMs());
    }

    await this.stopStreamingStatus(workspaceId, generation);
    // Goal mutations are drained by AgentSession after stream accounting. Doing
    // it here races with per-session stream-end listeners because EventEmitter
    // does not await async handlers.
  }

  private createInitLogger(workspaceId: string) {
    const hasInitState = () => this.initStateManager.getInitState(workspaceId) !== undefined;

    return {
      logStep: (message: string) => {
        if (!hasInitState()) {
          return;
        }
        this.initStateManager.appendOutput(workspaceId, message, false, true);
      },
      logProgress: (label: string, percent: number) =>
        this.initStateManager.reportProgress(workspaceId, label, percent),
      logStdout: (line: string) => {
        if (!hasInitState()) {
          return;
        }
        this.initStateManager.appendOutput(workspaceId, line, false);
      },
      logStderr: (line: string) => {
        if (!hasInitState()) {
          return;
        }
        this.initStateManager.appendOutput(workspaceId, line, true);
      },
      logComplete: (exitCode: number) => {
        this.initAbortControllers.delete(workspaceId);

        // WorkspaceService.remove() clears in-memory init state early so waiters/tools can bail out.
        // If init completes after deletion, avoid noisy logs (endInit() would report missing state).
        if (!hasInitState()) {
          return;
        }

        void this.initStateManager.endInit(workspaceId, exitCode);
      },
      enterHookPhase: () => {
        if (!hasInitState()) {
          return;
        }
        this.initStateManager.enterHookPhase(workspaceId);
      },
    };
  }

  private schedulePostCompactionMetadataRefresh(workspaceId: string): void {
    assert(typeof workspaceId === "string", "workspaceId must be a string");
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "workspaceId must not be empty");

    const existing = this.postCompactionRefreshTimers.get(trimmed);
    if (existing) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      this.postCompactionRefreshTimers.delete(trimmed);
      void this.emitPostCompactionMetadata(trimmed);
    }, POST_COMPACTION_METADATA_REFRESH_DEBOUNCE_MS);

    this.postCompactionRefreshTimers.set(trimmed, timer);
  }

  private async emitPostCompactionMetadata(workspaceId: string): Promise<void> {
    try {
      const session = this.sessions.get(workspaceId);
      if (!session) {
        return;
      }

      const metadata = await this.getInfo(workspaceId);
      if (!metadata) {
        return;
      }

      const postCompaction = await this.getPostCompactionState(workspaceId);
      const enrichedMetadata = { ...metadata, postCompaction };
      session.emitMetadata(enrichedMetadata);
    } catch (error) {
      // Workspace runtime unavailable (e.g., SSH unreachable) - skip emitting post-compaction state.
      log.debug("Failed to emit post-compaction metadata", { workspaceId, error });
    }
  }

  // Clear persisted sidebar status only after the user turn is accepted and emitted.
  // sendMessage can fail before acceptance (for example invalid_model_string), so
  // clearing inside sendMessage would drop status for turns that never entered history.
  private shouldClearAgentStatusFromChatMessage(message: WorkspaceChatMessage): boolean {
    return (
      message.type === "message" && message.role === "user" && message.metadata?.synthetic !== true
    );
  }

  async getRestartSafeBashMonitors(
    processes: readonly BackgroundProcess[]
  ): Promise<Map<string, string>> {
    const monitors = processes.flatMap((process) =>
      process.status === "running" &&
      !process.isForeground &&
      process.monitor &&
      !process.monitor.stopped
        ? [process.monitor.armMetadata]
        : []
    );
    // Only durable registrations can produce a monitor-lost wake after an update restart.
    // Read without draining pending writes: a failed or stalled arm write must still block.
    try {
      const result = await raceWithAbortAndTimeout(
        Promise.all(
          [...new Set(monitors.map((monitor) => monitor.workspaceId))].map((workspaceId) =>
            this.bashMonitorRegistryStore.listAll(workspaceId)
          )
        ),
        { timeoutMs: SERVER_UPDATE_MONITOR_VERIFY_TIMEOUT_MS }
      );
      if (result.kind === "ok") {
        const records = new Map(result.value.flat().map((record) => [record.processId, record]));
        return new Map(
          monitors
            .filter((monitor) => {
              const record = records.get(monitor.processId);
              return (
                record?.ownerWorkspaceId === monitor.workspaceId &&
                record.createdAt === monitor.createdAt &&
                !record.terminal &&
                !record.lost
              );
            })
            .map((monitor) => [monitor.processId, monitor.createdAt])
        );
      }
    } catch (error) {
      log.warn("Failed to verify restart-safe bash monitors", { error });
    }
    return new Map();
  }

  collectRestartBlockers(): RestartBlocker[] {
    const sessions = new Map([...this.sessions, ...this.transientStartupRecoverySessions]);
    const config = this.config.loadConfigOrDefault();
    const pendingTurns = new Set(this.sendPreflight.sends.workspaceIds());
    let queuedMessages = 0;
    const heldInputWorkspaces: Array<{ id: string; title?: unknown; name?: unknown }> = [];
    let autoRetries = 0;
    for (const [workspaceId, session] of sessions) {
      if (session.hasActiveOrPendingTurnWork()) pendingTurns.add(workspaceId);
      if (session.hasQueuedMessages()) queuedMessages++;
      // Held inputs are not queued work, but they live only in session memory: a restart would
      // silently drop the user's unsent text, attachments and reviews.
      // Named (#4770): an archived workspace shows its held input only when opened.
      if (session.getHeldInputs().length > 0) {
        const entry = findWorkspaceEntry(config, workspaceId)?.workspace;
        heldInputWorkspaces.push({ id: workspaceId, title: entry?.title, name: entry?.name });
      }
      if (session.hasPendingAutoRetry()) autoRetries++;
    }
    const blockers: RestartBlocker[] = [
      { kind: "pending-turns", count: pendingTurns.size },
      {
        kind: "workspace-inits",
        // Controllers exist from the start of provisioning; settlements from init start onward.
        // logComplete queues the final status write without awaiting it, so the in-memory
        // running state outlives both until that write lands.
        count: new Set([
          ...this.initAbortControllers.keys(),
          ...this.initSettlementPromises.keys(),
          ...this.initStateManager.runningInitWorkspaceIds(),
        ]).size,
      },
      {
        kind: "workspace-lifecycle",
        count: new Set([
          ...this.renamingWorkspaces,
          ...this.removingWorkspaces,
          ...this.archivingWorkspaces,
          ...this.contextMutationGate.mutatingWorkspaceIds(),
          ...this.operationAdmission.fork.workspaceIds(),
          ...this.operationAdmission.staging.workspaceIds(),
        ]).size,
      },
      { kind: "queued-messages", count: queuedMessages },
      {
        kind: "held-inputs",
        count: heldInputWorkspaces.length,
        workspaceNames: nameRestartBlockerWorkspaces(heldInputWorkspaces),
      },
      { kind: "auto-retries", count: autoRetries },
      {
        kind: "background-processes",
        count: this.operationAdmission.exec.total(),
      },
    ];
    return blockers.filter((blocker) => blocker.count > 0);
  }

  /**
   * Shutdown: stop startup chat recovery before the services it dispatches through go away.
   * Transient recovery sessions are disposed outright. Sessions that outlived that sweep (promoted
   * because recovery left a retry pending, or client-created ones housekeeping scheduled recovery
   * on) may own a live stream whose partial the next startup needs, so they only stop dispatching.
   */
  /**
   * Archive side of the workflow admission pairing (see workflowArchiveAdmission): workflow
   * start/resume entry points call this in the same synchronous block that counts their
   * admission, so whichever of {archive gate, workflow admission} runs first is observed by
   * the other.
   */
  getWorkflowArchiveRefusal(workspaceId: string): string | null {
    if (this.archivingWorkspaces.has(workspaceId)) {
      return `Workspace is being archived: ${workspaceId}. Unarchive it before starting or resuming workflows.`;
    }
    const workspaceEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
    if (
      workspaceEntry != null &&
      isWorkspaceArchived(
        workspaceEntry.workspace.archivedAt,
        workspaceEntry.workspace.unarchivedAt
      )
    ) {
      return `Workspace is archived: ${workspaceId}. Unarchive it before starting or resuming workflows.`;
    }
    return null;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    // Shutdown kills the watcher runs; their rows stay for the next start.
    this.durableWatchers.dispose();
    this.retireRemovalInstanceIfIdle();
    // Capture before disposal can remove transient instances from either registry.
    for (const session of [
      ...this.sessions.values(),
      ...this.transientStartupRecoverySessions.values(),
    ]) {
      this.shutdownSessions.add(session);
    }
    for (const [workspaceId] of this.transientStartupRecoverySessions)
      this.disposeSession(workspaceId).catch((error: unknown) =>
        log.warn("Transient session disposal failed", { workspaceId, error })
      );
    for (const session of this.sessions.values()) session.beginShutdown();
  }

  /**
   * Removal's in-lock shared-memory handover (see removeSessionDirUnderMemoryLocks
   * `beforeTombstone`): the legacy-notebook adoption delta pass, run while
   * the owner-store lock is held so nothing can land after it. Throws to
   * abort the removal unless `force` accepts the loss.
   */
  private async lockedSharedMemoryHandover(
    workspaceId: string,
    ownerWorkspaceId: string,
    force: boolean
  ): Promise<void> {
    try {
      await this.sharedWorkspaceMemoryStore?.adoptLegacyPrivateStoreForRemoval(
        workspaceId,
        ownerWorkspaceId,
        { locksHeld: true }
      );
    } catch (error) {
      if (!force) throw error;
      log.warn("Forced removal: locked shared-memory handover to the owner failed", {
        workspaceId,
        ownerWorkspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /** Transfer destructive cleanup out of a callback that still owns a session lease. */
  deferWorkspaceCleanup(run: () => Promise<void>): void {
    this.trackWorkspaceCleanup(run).catch((error: unknown) =>
      log.warn("Deferred workspace cleanup failed", { error })
    );
  }

  private trackWorkspaceCleanup(run: () => Promise<void>): Promise<void> {
    const settled = Promise.withResolvers<void>();
    this.pendingWorkspaceCleanup.add(settled.promise);
    (async () => run())()
      .catch((error: unknown) => log.warn("Workspace cleanup failed", { error }))
      .finally(() => {
        this.pendingWorkspaceCleanup.delete(settled.promise);
        settled.resolve();
      });
    return settled.promise;
  }

  /**
   * Run startup recovery without permanently caching a session for every workspace.
   * Only promote the temporary session if recovery leaves background activity alive.
   */
  private startStartupRecovery(workspaceId: string, metadata?: WorkspaceMetadata): void {
    const trimmed = workspaceId.trim();
    if (!trimmed) {
      return;
    }

    // Still fire-and-forget through the cleanup tracker (shutdown awaits it); the permit only
    // bounds how many transient sessions exist at once (see STARTUP_RECOVERY_CONCURRENCY).
    this.deferWorkspaceCleanup(async () => {
      const slot = await this.startupRecoverySemaphore.acquire();
      // Disposal of a non-promoted session, when withStartupSession queued one.
      let disposal: Promise<void> | undefined;
      try {
        // Waited-for recoveries would otherwise each throw from createSession after
        // beginShutdown() has already swept the transient registry.
        if (this.shuttingDown) return;
        // The permit wait is a window in which the user can archive or remove this workspace.
        // Archive disposes only sessions that already exist, and the session's own archived
        // guard covers just the auto-retry step and treats a removed entry as live, so an
        // interrupted turn could otherwise resume in a workspace the user just put away.
        // Re-read the registry (memoized per config snapshot, so this is one build per edit)
        // and hand recovery the current metadata rather than the scheduling-time copy.
        let current = metadata;
        let registry: FrontendWorkspaceMetadata[] | undefined;
        try {
          registry = await this.config.getAllWorkspaceMetadata({
            throwOnError: true,
            probeCheckouts: false,
          });
        } catch (error) {
          // Unreadable config must not silently cancel every queued chat's recovery; fall back
          // to the scheduling-time snapshot and let the session's dispatch-time guards decide.
          log.debug("Startup recovery revalidation failed; using scheduling-time metadata", {
            workspaceId: trimmed,
            error: getErrorMessage(error),
          });
        }
        if (registry !== undefined) {
          current = registry.find((entry) => entry.id === trimmed);
          if (
            current === undefined ||
            isWorkspaceArchived(current.archivedAt, current.unarchivedAt)
          ) {
            log.debug("Skipping startup recovery: workspace archived or removed while queued", {
              workspaceId: trimmed,
            });
            return;
          }
        }
        await this.withStartupSession(
          trimmed,
          (session) => session.runStartupRecovery(current),
          (settled) => {
            disposal = settled;
          }
        );
      } catch (error) {
        log.warn("Failed to run startup recovery for workspace", {
          workspaceId: trimmed,
          error: getErrorMessage(error),
        });
      } finally {
        // AgentSession.dispose detaches its AIService listeners only after its awaited cleanup
        // settles, so releasing on recovery completion would let the next admitted session
        // overlap with an undisposed one and stack past the cap. A promoted session is live by
        // design and queues no disposal, so its slot frees immediately. The tracked promise
        // never rejects (trackWorkspaceCleanup logs failures).
        if (disposal !== undefined) await disposal;
        slot.release();
      }
    });
  }

  /**
   * `onDisposal` receives the tracked disposal promise when the session is NOT promoted, so a
   * caller that budgets live sessions can wait for teardown without owning the session.
   */
  private async withStartupSession<T>(
    workspaceId: string,
    run: (session: AgentSession) => Promise<T>,
    onDisposal?: (settled: Promise<void>) => void
  ): Promise<T> {
    workspaceId = workspaceId.trim();
    assert(workspaceId.length > 0, "workspaceId must not be empty");
    const existing =
      this.sessions.get(workspaceId) ?? this.transientStartupRecoverySessions.get(workspaceId);
    if (existing) return run(existing);
    const session = this.createSession(workspaceId);
    this.transientStartupRecoverySessions.set(workspaceId, session);
    try {
      const result = await run(session);
      if (
        this.transientStartupRecoverySessions.get(workspaceId) === session &&
        !this.shuttingDown &&
        session.shouldRetainAfterStartupRecovery()
      ) {
        this.registerSession(workspaceId, session);
      }
      return result;
    } finally {
      // Adoption transfers ownership. Otherwise detach before asynchronous cleanup so a timed-out
      // physical read cannot block startup or make a later caller adopt a closing session.
      if (this.transientStartupRecoverySessions.get(workspaceId) === session) {
        this.transientStartupRecoverySessions.delete(workspaceId);
        const settled = this.trackWorkspaceCleanup(() => session.dispose());
        onDisposal?.(settled);
      }
    }
  }

  private createSession(workspaceId: string): AgentSession {
    if (this.shuttingDown) throw new Error("Server is shutting down");
    return new AgentSession({
      contextManagement: this.contextManagement,
      effectRunner: this.effectRunner,
      hostClock: this.hostClock,
      appFiberScope: this.appFiberScope,
      workspaceId,
      config: this.config,
      historyService: this.historyService,
      aiService: this.aiService,
      streamManager: this.streamManager,
      mcpServerManager: this.mcpServerManager,
      telemetryService: this.telemetryService,
      initStateManager: this.initStateManager,
      workspaceGoalService: this.workspaceGoalService,
      backgroundProcessManager: this.backgroundProcessManager,
      // Branch-summary side-channel spend recording (edit-resend path).
      sessionUsageService: this.sessionUsageService,
      autoModelRouter: this.autoModelRouter,
      sanitizeCliWorkspaceRegistration: (args) =>
        this.sanitizeCliRegisteredWorkspace(
          args.workspaceId,
          args.workspacePath,
          args.runtimeConfig
        ),
      onContextWindowRollover: () => {
        this.contextMutationGate.advanceContextMutationEpoch(workspaceId);
        this.forgetPromptCachePrefix(workspaceId);
      },
      onCompactionComplete: (metadata) => {
        this.schedulePostCompactionMetadataRefresh(workspaceId);
        // Compaction marks a long session with accumulated learnings: harvest
        // the compacted epoch first, then let Dream sweep/merge the candidates.
        this.memoryConsolidationService?.triggerHarvestThenSweepInBackground(metadata);
      },
      onIdleCompactionOutcome: (success) => {
        // Reports the *persisted* idle-compaction outcome (success only after the summary
        // is written; failure on post-stream persistence errors). Reporting on actual
        // persistence — not the provider stream-end — keeps the idle loop's failure streak
        // accurate. A persistence failure is not a model error, so modelNotFound is false.
        this.reportIdleCompactionOutcome(
          workspaceId,
          success ? { success: true } : { success: false, modelNotFound: false }
        );
      },
      onPostCompactionStateChange: () => {
        this.schedulePostCompactionMetadataRefresh(workspaceId);
      },
      // Codex P1 (PRRT_kwDOPxxmWM6cRJD-): expose service-level send
      // preflights (manual sends counted but not yet queued or busy) to the
      // session's follow-up idle probes so redispatched synthetic turns yield
      // to them. Codex P1 (PRRT_kwDOPxxmWM6cRi_J): reads the session-invisible
      // counter, not sendPreflight.sends — the originating send's reservation
      // is released at its queue/session handoff so a follow-up dispatched
      // from within that turn does not veto itself.
      hasExternalSendPreflight: () => this.sendPreflight.hasSessionInvisiblePreflight(workspaceId),
      hasExternalManualSendPreflight: () =>
        this.sendPreflight.hasManualSessionInvisiblePreflight(workspaceId),
      isStopInProgress: () =>
        this.agentTaskIntegration?.isWorkspaceStopInProgress(workspaceId) === true,
      isWorkspaceTurnStopped: async (correlation) =>
        (await this.agentTaskIntegration?.isWorkspaceTurnStopped(workspaceId, correlation)) ===
        true,
      getStopEpoch: () => this.agentTaskIntegration?.getWorkspaceStopEpoch(workspaceId) ?? 0,
      onBeforeTurnCompletion: async () => {
        await this.agentTaskIntegration?.acknowledgeAgentReports(workspaceId);
      },
      onSettledStep: () => this.queueBashMonitorWakeAtSettledStep(workspaceId),
      onTurnSettled: (turnGeneration) =>
        this.emit("workspace-turn-settled", { workspaceId, turnGeneration }),
      onTurnSuperseded: (previous, next) =>
        this.emit("workspace-turn-superseded", { workspaceId, previous, next }),
    });
  }

  private attachSessionSubscriptions(workspaceId: string, session: AgentSession): void {
    const chatUnsubscribe = session.onChatEvent((event) => {
      this.emit("chat", { workspaceId: event.workspaceId, message: event.message });
      if (this.shouldClearAgentStatusFromChatMessage(event.message)) {
        void this.updateAgentStatus(event.workspaceId, null);
      }
    });

    const metadataUnsubscribe = session.onMetadataEvent((event) => {
      this.emit("metadata", {
        workspaceId: event.workspaceId,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        metadata: event.metadata!,
      });
    });

    this.sessionSubscriptions.set(workspaceId, {
      chat: chatUnsubscribe,
      metadata: metadataUnsubscribe,
    });
  }

  public getOrCreateSession(workspaceId: string): AgentSession {
    assert(typeof workspaceId === "string", "workspaceId must be a string");
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "workspaceId must not be empty");

    const existing = this.sessions.get(trimmed);
    if (existing) return existing;
    const session =
      this.transientStartupRecoverySessions.get(trimmed) ?? this.createSession(trimmed);
    this.registerSession(trimmed, session);
    return session;
  }

  async waitForWorkspaceIdle(
    workspaceId: string,
    options?: { signal?: AbortSignal; manualFollowUp?: boolean }
  ): Promise<void> {
    assert(typeof workspaceId === "string", "waitForWorkspaceIdle requires a workspaceId string");
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "waitForWorkspaceIdle requires a non-empty workspaceId");

    let releaseManualFollowUp: (() => void) | undefined;
    try {
      for (;;) {
        if (options?.signal?.aborted === true) {
          throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
        }

        const session =
          this.sessions.get(trimmed) ?? this.transientStartupRecoverySessions.get(trimmed);
        if (session?.closingSignal.aborted) throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
        if (session?.isBusy() !== true) {
          return;
        }

        if (options?.manualFollowUp === true && releaseManualFollowUp == null) {
          releaseManualFollowUp = session.registerExternalManualFollowUp(options.signal);
        }
        await waitForAgentSessionIdle(session, options?.signal);
      }
    } finally {
      releaseManualFollowUp?.();
    }
  }

  /**
   * Register an externally-created AgentSession so that WorkspaceService
   * operations (sendMessage, resumeStream, remove, etc.) reuse it instead of
   * creating a duplicate. Used by `mux run` CLI to keep a single session
   * instance for the parent workspace.
   */
  public registerSession(workspaceId: string, session: AgentSession): void {
    workspaceId = workspaceId.trim();
    assert(workspaceId.length > 0, "workspaceId must not be empty");
    assert(!this.sessions.has(workspaceId), `session already registered for ${workspaceId}`);
    if (this.transientStartupRecoverySessions.get(workspaceId) === session) {
      this.transientStartupRecoverySessions.delete(workspaceId);
    }

    this.sessions.set(workspaceId, session);
    this.attachSessionSubscriptions(workspaceId, session);
  }

  public emitChatEvent(workspaceId: string, message: WorkspaceChatMessage): void {
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "emitChatEvent requires workspaceId");
    this.sessions.get(trimmed)?.emitChatEvent(message);
  }

  /** Queued agent peer messages behind a busy workspace; sessions are lazy, so no session ⇒ 0. */
  public countQueuedAgentPeerMessages(workspaceId: string): number {
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "countQueuedAgentPeerMessages requires workspaceId");
    return this.sessions.get(trimmed)?.countQueuedAgentPeerMessages() ?? 0;
  }

  public disposeSession(workspaceId: string): Promise<void> {
    const trimmed = workspaceId.trim();
    // Archive and removal end here: the workspace's cached prefix is never refreshed again.
    this.forgetPromptCachePrefix(trimmed);
    const transientSession = this.transientStartupRecoverySessions.get(trimmed);
    const session = this.sessions.get(trimmed);
    const subscriptions = this.sessionSubscriptions.get(trimmed);
    const refreshTimer = this.postCompactionRefreshTimers.get(trimmed);
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      this.postCompactionRefreshTimers.delete(trimmed);
    }
    return this.trackWorkspaceCleanup(async () => {
      // Start both synchronous admission latches before the first await. Registry identity
      // remains visible through terminal delivery and prevents a late old disposer removing B.
      await Promise.all([transientSession?.dispose(), session?.dispose()]);
      if (this.transientStartupRecoverySessions.get(trimmed) === transientSession) {
        this.transientStartupRecoverySessions.delete(trimmed);
      }
      subscriptions?.chat();
      subscriptions?.metadata();
      if (this.sessionSubscriptions.get(trimmed) === subscriptions)
        this.sessionSubscriptions.delete(trimmed);
      if (this.sessions.get(trimmed) === session) this.sessions.delete(trimmed);
    });
  }

  private async getPersistedPostCompactionDiffPaths(workspaceId: string): Promise<string[] | null> {
    const pendingPath = path.join(
      this.config.sessionsDir,
      workspaceId,
      POST_COMPACTION_STATE_FILENAME
    );
    // This reader owns no local receipts. Skip the redundant history proof only for
    // confirmed absence; present or uncertain paths retain load qualification and cleanup.
    if (
      await fsPromises.stat(pendingPath).then(
        () => false,
        (error: unknown) => isErrnoWithCode(error, "ENOENT")
      )
    )
      return null;
    const pending = new CompactionPendingState(
      pendingPath,
      this.historyService.getCompactionPendingHistory(workspaceId),
      this.historyService.files
    );
    const receipt = await pending.load(() => true).catch(() => undefined);
    return receipt?.attachments.diffs.map((diff) => diff.path) ?? null;
  }

  /**
   * The shared pre-#5174 plan path the user can import into this SSH workspace (Option B): only
   * for a row from before #5174 whose only legacy plan is that file. Null otherwise, and for
   * non-SSH workspaces. This runs the row's automatic migration first, so an own plans/<id>.md
   * plan is migrated rather than offered.
   */
  public async getImportableLegacyPlan(workspaceId: string): Promise<Result<string | null>> {
    const metadata = await this.getInfo(workspaceId);
    if (!metadata) return Err(`Workspace not found: ${workspaceId}`);
    if (!isSSHRuntime(metadata.runtimeConfig)) return Ok(null);
    try {
      const runtime = createRuntimeForWorkspace(metadata);
      const owner = { ...metadata, id: workspaceId };
      const legacyPath = await findImportableLegacyPlanPath(
        this.config,
        runtime,
        owner,
        this.historyService.locks
      );
      return Ok(legacyPath === undefined ? null : await runtime.resolvePath(legacyPath));
    } catch (error) {
      return Err(`Failed to check for a plan from an older Xum: ${getErrorMessage(error)}`);
    }
  }

  /**
   * The user's explicit import of an SSH workspace's plan from before #5174 (Option B,
   * planLocation.ts importLegacyRemotePlan). Never replaces an existing plan; never moves or
   * deletes the legacy file.
   */
  public async importLegacyPlan(workspaceId: string): Promise<
    Result<{
      status: "imported" | "already_present" | "nothing_to_import";
      planPath: string;
    }>
  > {
    const metadata = await this.getInfo(workspaceId);
    if (!metadata) return Err(`Workspace not found: ${workspaceId}`);
    if (!isSSHRuntime(metadata.runtimeConfig)) {
      return Err("Only SSH and Coder workspaces have plans from an older Xum to import");
    }
    try {
      const runtime = createRuntimeForWorkspace(metadata);
      const result = await importLegacyRemotePlan(
        this.config,
        runtime,
        { ...metadata, id: workspaceId },
        this.historyService.locks
      );
      return Ok({ status: result.status, planPath: await runtime.resolvePath(result.planPath) });
    } catch (error) {
      return Err(`Failed to import the plan: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Get post-compaction context state for a workspace.
   * Returns info about what will be injected after compaction.
   * Prefers cached paths from pending compaction, falls back to history extraction.
   */
  public async getPostCompactionState(workspaceId: string): Promise<{
    planPath: string | null;
    trackedFilePaths: string[];
    excludedItems: string[];
  }> {
    // Get workspace metadata to create runtime for plan file check
    const metadata = await this.getInfo(workspaceId);
    if (!metadata) {
      // Can't get metadata, return empty state
      const exclusions = await this.getPostCompactionExclusions(workspaceId);
      return { planPath: null, trackedFilePaths: [], excludedItems: exclusions.excludedItems };
    }

    const runtime = createRuntimeForWorkspace(metadata);
    // Every path that holds this workspace's plan (planLocation.ts), in read order.
    const planLocation = await this.resolvePlanLocation(metadata, runtime);
    const planPaths = planReadPaths(planLocation);
    // Prefer the first that exists. Resolve it via the runtime for deep links (local: expands ~
    // to the local home; SSH: expands ~ on the remote host).
    let activePlanPath: string | null = null;
    for (const candidate of planPaths) {
      if (await fileExists(runtime, candidate)) {
        activePlanPath = await runtime.resolvePath(candidate);
        break;
      }
    }

    // Load exclusions
    const exclusions = await this.getPostCompactionExclusions(workspaceId);

    // Helper to check if a path is a plan file (any of the paths above). Local/SSH paths are
    // compared with ~ expanded too, as message history records them; Docker's are absolute.
    const planPathSet = new Set(planPaths.flatMap((p) => [p, expandTilde(p)]));
    const isPlanPath = (p: string) => planPathSet.has(p);

    // If session has pending compaction attachments, use cached paths
    // (history is cleared after compaction, but cache survives)
    const session = this.sessions.get(workspaceId);
    const pendingPaths = await session?.getPendingTrackedFilePaths();
    if (pendingPaths) {
      // Filter out both new and legacy plan file paths
      const trackedFilePaths = pendingPaths.filter((p) => !isPlanPath(p));
      return {
        planPath: activePlanPath,
        trackedFilePaths,
        excludedItems: exclusions.excludedItems,
      };
    }

    // Fallback (crash-safe): if a post-compaction snapshot exists on disk, use it.
    const persistedPaths = await this.getPersistedPostCompactionDiffPaths(workspaceId);
    if (persistedPaths !== null) {
      const trackedFilePaths = persistedPaths.filter((p) => !isPlanPath(p));
      return {
        planPath: activePlanPath,
        trackedFilePaths,
        excludedItems: exclusions.excludedItems,
      };
    }

    // Fallback: compute tracked files from message history (survives reloads).
    // Only the current compaction epoch matters — post-compaction files are from
    // the active epoch only.
    const allPaths = await this.getActiveEpochEditedFilePaths(workspaceId);

    // Exclude plan file from tracked files since it has its own section
    // Filter out both new and legacy plan file paths
    const trackedFilePaths = allPaths.filter((p) => !isPlanPath(p));
    return {
      planPath: activePlanPath,
      trackedFilePaths,
      excludedItems: exclusions.excludedItems,
    };
  }

  /**
   * The Context tab read the whole active epoch under the history lock (17–19 s at 1.24M rows,
   * #5315). It now uses the token-stats snapshot reader (#5329): the same rows as
   * getHistoryFromLatestBoundary, scanned with the locks released, plus a receipt key that
   * certifies them. The paths depend only on those rows, so an unchanged history reuses them.
   * A snapshot that stays stale rejects (the tab keeps its last state) instead of reporting none.
   */
  private async getActiveEpochEditedFilePaths(workspaceId: string): Promise<string[]> {
    const cached = this.editedFilePathsByReceipt.get(workspaceId);
    if (cached) {
      const receiptKey = await this.historyService.captureTokenStatsReceiptKey(workspaceId);
      if (receiptKey === cached.receiptKey) return cached.paths;
    }
    const read = await this.historyService.getHistoryForTokenStats(workspaceId);
    if (!read.success) throw new Error(read.error);
    const paths = extractEditedFilePaths(read.data.messages);
    const { receiptKey } = read.data;
    if (receiptKey === null) this.editedFilePathsByReceipt.delete(workspaceId);
    else this.editedFilePathsByReceipt.set(workspaceId, { receiptKey, paths });
    return paths;
  }

  /**
   * Get post-compaction exclusions for a workspace.
   * Returns empty exclusions if file doesn't exist.
   */
  public async getPostCompactionExclusions(workspaceId: string): Promise<PostCompactionExclusions> {
    const exclusionsPath = path.join(this.config.sessionsDir, workspaceId, "exclusions.json");
    try {
      const data = await fsPromises.readFile(exclusionsPath, "utf-8");
      return JSON.parse(data) as PostCompactionExclusions;
    } catch {
      return { excludedItems: [] };
    }
  }

  /**
   * Set whether an item is excluded from post-compaction context.
   * Item IDs: "plan" for plan file, "skills" for loaded skill snapshots, "file:<path>" for tracked files.
   */
  public async setPostCompactionExclusion(
    workspaceId: string,
    itemId: string,
    excluded: boolean
  ): Promise<Result<void>> {
    try {
      const exclusions = await this.getPostCompactionExclusions(workspaceId);
      const set = new Set(exclusions.excludedItems);

      if (excluded) {
        set.add(itemId);
      } else {
        set.delete(itemId);
      }

      const sessionDir = path.join(this.config.sessionsDir, workspaceId);
      await ensurePrivateDir(sessionDir);
      const exclusionsPath = path.join(sessionDir, "exclusions.json");
      await fsPromises.writeFile(
        exclusionsPath,
        JSON.stringify({ excludedItems: [...set] }, null, 2)
      );
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to set exclusion: ${message}`);
    }
  }

  private getScratchRoot(): string {
    return path.join(this.config.rootDir, "scratch");
  }

  private getScratchWorkdir(workspaceId: string): string {
    return path.join(this.getScratchRoot(), workspaceId);
  }

  private isManagedScratchWorkdir(workspacePath: string): boolean {
    const scratchRoot = path.resolve(this.getScratchRoot());
    const resolvedPath = path.resolve(workspacePath);
    return path.dirname(resolvedPath) === scratchRoot && isPathInsideDir(scratchRoot, resolvedPath);
  }

  /**
   * Scratch workdirs are named after the workspace that created them, and
   * isolation "none" task children share an ancestor's workdir. Deletion is
   * only safe when the dir basename matches the removed workspace or one of
   * its task ancestors; a stale or hand-edited config entry pointing at some
   * other chat's directory must never recursively delete it.
   */
  private scratchWorkdirOwnedByWorkspace(
    configSnapshot: ProjectsConfig,
    metadata: WorkspaceMetadata,
    workdirBasename: string
  ): boolean {
    if (workdirBasename === metadata.id) {
      return true;
    }

    const parentIdsByWorkspaceId = new Map<string, string | undefined>();
    for (const project of configSnapshot.projects.values()) {
      for (const workspace of project.workspaces) {
        if (workspace.id) {
          parentIdsByWorkspaceId.set(workspace.id, workspace.parentWorkspaceId);
        }
      }
    }
    let ancestorId = metadata.parentWorkspaceId;
    for (let depth = 0; ancestorId != null && depth < 32; depth++) {
      if (ancestorId === workdirBasename) {
        return true;
      }
      ancestorId = parentIdsByWorkspaceId.get(ancestorId);
    }
    return false;
  }

  /**
   * Scratch workdirs referenced by config. Throws on unreadable config: never interpret a
   * config read failure as an empty reference set, because that would turn best-effort
   * orphan cleanup into deletion of valid scratch chats.
   */
  private listReferencedScratchPaths(): Set<string> {
    const config = this.config.loadConfigOrDefault({ throwOnError: true });
    return new Set(
      (config.projects.get(SCRATCH_PROJECT_CONFIG_KEY)?.workspaces ?? [])
        .filter((workspace) => workspace.kind === "scratch")
        .map((workspace) => path.resolve(workspace.path))
    );
  }

  private async cleanupOrphanScratchWorkdirs(): Promise<void> {
    const scratchRoot = this.getScratchRoot();
    await ensurePrivateDir(scratchRoot);

    const referencedScratchPaths = this.listReferencedScratchPaths();

    const nowMs = Date.now();
    for (const entry of await fsPromises.readdir(scratchRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;

      const candidatePath = path.resolve(scratchRoot, entry.name);
      if (referencedScratchPaths.has(candidatePath)) continue;

      try {
        // This sweep can run while the server is already accepting requests, and createScratch
        // creates the workdir before persisting its config entry. Same guards as the session
        // sweep: skip recently touched directories, then re-check fresh config right before
        // deleting so a scratch chat created after the snapshot above is never reaped.
        const stat = await fsPromises.stat(candidatePath);
        if (nowMs - stat.mtimeMs < ORPHAN_SESSION_DIR_GRACE_MS) continue;
        if (this.listReferencedScratchPaths().has(candidatePath)) continue;

        await fsPromises.rm(candidatePath, { recursive: true, force: true });
      } catch (error: unknown) {
        log.debug("Failed to clean orphaned scratch workdir", { candidatePath, error });
      }
    }
  }

  /**
   * Startup sweep over the sessions directory: delete session directories whose
   * workspace no longer exists in config at all (orphans left behind by crashed
   * or partially-failed removals), so they stop hogging disk forever.
   */
  private async cleanupOrphanSessionDirs(allMetadata: FrontendWorkspaceMetadata[]): Promise<void> {
    // Never interpret a config read failure as an empty reference set, because that
    // would turn best-effort orphan cleanup into deletion of every workspace's session data.
    const config = this.config.loadConfigOrDefault({ throwOnError: true });

    const knownIds = new Set<string>(allMetadata.map((metadata) => metadata.id));
    // Same rationale as the extension-metadata prune: normalization is lossy,
    // and a live workspace whose config entry gets filtered (e.g. invalid
    // project path) must not have its session data reaped as an orphan.
    // Throws on unreadable/unparseable config, aborting this cleanup.
    for (const persistedId of this.config.readPersistedWorkspaceIdSuperset()) {
      knownIds.add(persistedId);
    }
    // The config load-time migration (removeLegacyXumChatEntries) drops the
    // removed Chat with Xum workspace from config, which would make its
    // session dir look orphaned here. Preserve the transcript: a downgraded
    // build recreates the workspace and should find its history intact.
    knownIds.add("mux-chat");
    for (const [projectPath, projectConfig] of config.projects) {
      for (const workspace of projectConfig.workspaces) {
        if (workspace.id) {
          knownIds.add(workspace.id);
        }
        // Pre-stable-ID sessions are keyed by the legacy "<project>-<workspace>" ID;
        // keep them even if the config entry has since been migrated.
        knownIds.add(this.config.generateLegacyId(projectPath, workspace.path));
      }
    }

    const entries = await fsPromises
      .readdir(this.config.sessionsDir, { withFileTypes: true })
      .catch((error: unknown) => {
        if (isErrnoWithCode(error, "ENOENT")) {
          return null;
        }
        throw error;
      });
    if (entries == null) {
      return;
    }

    const nowMs = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (knownIds.has(entry.name)) continue;

      const candidatePath = path.join(this.config.sessionsDir, entry.name);
      try {
        // Grace window: never reap a directory with recent activity, so a workspace
        // being created concurrently with this sweep cannot lose its session data.
        const stat = await fsPromises.stat(candidatePath);
        if (nowMs - stat.mtimeMs < ORPHAN_SESSION_DIR_GRACE_MS) continue;

        // Re-check fresh config immediately before deleting (findWorkspace also
        // resolves legacy IDs), closing the race with workspaces created after
        // the snapshot above.
        if (this.config.findWorkspace(entry.name)) continue;

        await fsPromises.rm(candidatePath, { recursive: true, force: true });
        log.info("Removed orphaned session directory", { workspaceId: entry.name });
      } catch (error: unknown) {
        log.debug("Failed to clean orphaned session directory", { candidatePath, error });
      }
    }
  }

  /**
   * Startup sweep deleting devtools.jsonl for archived workspaces. Archive-time cleanup
   * handles new archives; this retroactively heals workspaces archived before that
   * cleanup existed (debug logs routinely dwarf all other session data).
   */
  async cleanupArchivedDevToolsLogs(options?: { signal?: AbortSignal }): Promise<void> {
    if (!this.devToolsService || options?.signal?.aborted) {
      return;
    }

    const devToolsService = this.devToolsService;
    const allMetadata = await this.config.getAllWorkspaceMetadata({ probeCheckouts: false });
    const archived = allMetadata.filter((metadata) =>
      isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)
    );
    await this.effectRunner.runPromise(
      Effect.forEach(
        archived,
        (metadata) =>
          Effect.promise(async () => {
            if (options?.signal?.aborted) return;
            try {
              if (!(await devToolsService.hasWorkspaceData(metadata.id))) return;
              // Unarchive shares this lock, so a revived workspace keeps its new logs.
              await this.withTaskTreeLifecycleLock(metadata.id, async () => {
                if (options?.signal?.aborted) return;
                const live = findWorkspaceEntry(
                  this.config.loadConfigOrDefault(),
                  metadata.id
                )?.workspace;
                if (live == null || !isWorkspaceArchived(live.archivedAt, live.unarchivedAt))
                  return;
                await devToolsService.removeWorkspaceData(metadata.id);
              });
            } catch (error: unknown) {
              log.debug("Failed to remove DevTools log for archived workspace", {
                workspaceId: metadata.id,
                error,
              });
            }
          }),
        { concurrency: 16, discard: true }
      )
    );
  }

  /**
   * Undo a scratch creation that failed after its row was written (#5397). The row carries the
   * default consent from that write on, so another task tree may already be using the
   * workspace: like create()'s rollback (abortCreationUnlessInUse), keep it rather than delete
   * it under that activity. Returns the note the caller appends to its error ("" if removed).
   */
  private async rollBackScratchCreationUnlessInUse(
    workspaceId: string,
    workspacePath: string
  ): Promise<string> {
    const gate = await this.acquireStructuralMutationGate(workspaceId, {
      ignoreKinds: new Set(),
      backgroundProcesses: "refuse",
      // A gate that cannot be taken (lock I/O error) cannot rule out a user either: keep the row.
    }).catch((error: unknown) => Err(getErrorMessage(error)));
    if (!gate.success) {
      log.warn("Kept a half-created scratch workspace that is in use", {
        workspaceId,
        error: gate.error,
      });
      return `; the workspace is in use, so it was kept (${gate.error})`;
    }
    try {
      await this.config.removeWorkspace(workspaceId).catch(() => undefined);
      await fsPromises.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
      return "";
    } finally {
      await gate.data();
    }
  }

  async createScratch(
    title?: string,
    tags?: Record<string, string>,
    /**
     * Delegated task(kind:"workspace") targets from a scratch owner (see create()): only
     * "caller-finalizes" and "none" apply, since scratch has no setup that must precede the
     * default consent; omitted keeps the interactive default of granting it with the entry.
     */
    options?: CreationSource & {
      defaultUnrelatedConsent?: "caller-finalizes" | "none";
    }
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata }>> {
    const delegatedCreation = options?.delegatedCreation;
    assert(
      delegatedCreation == null ||
        (delegatedCreation.handleId.length > 0 && delegatedCreation.ownerWorkspaceId.length > 0),
      "createScratch: a delegated creation names its handle and owner"
    );
    assertWorkspaceTags(tags);
    const workspaceId = this.config.generateStableId();
    const workspaceName = `scratch-${workspaceId}`;
    const workspacePath = this.getScratchWorkdir(workspaceId);
    const createdAt = new Date().toISOString();

    try {
      await ensurePrivateDir(this.getScratchRoot());
      await ensurePrivateDir(workspacePath);

      await this.config.editConfig((config) => {
        const source = createdWorkspaceFields(config, options);
        const scratchProject = config.projects.get(SCRATCH_PROJECT_CONFIG_KEY) ?? {
          workspaces: [],
          projectKind: "system" as const,
          trusted: true,
        };
        scratchProject.projectKind = "system";
        scratchProject.trusted = true;
        scratchProject.workspaces.push({
          kind: "scratch",
          path: workspacePath,
          id: workspaceId,
          name: workspaceName,
          title,
          createdAt,
          runtimeConfig: { type: "local" },
          // New rows have no legacy plan to migrate (#5174).
          remotePlanMigrated: true,
          ...(tags != null && Object.keys(tags).length > 0 ? { tags } : {}),
          // Same consent/crash-binding contract as create(): a delegated target's pending
          // default is finalized by its creating turn (#4453), and the creation mark lands in
          // the row's own write so a crash cannot leave the target unbound (#4983).
          ...(options?.defaultUnrelatedConsent === "caller-finalizes"
            ? { unrelatedWorkspaceConsentPending: true as const }
            : options?.defaultUnrelatedConsent === "none"
              ? {}
              : { unrelatedWorkspaceConsent: mintUnrelatedWorkspaceConsent() }),
          ...source,
        });
        config.projects.set(SCRATCH_PROJECT_CONFIG_KEY, scratchProject);
        return config;
      });

      const completeMetadata = (await this.config.getAllWorkspaceMetadata()).find(
        (metadata) => metadata.id === workspaceId
      );
      if (!completeMetadata) {
        const kept = await this.rollBackScratchCreationUnlessInUse(workspaceId, workspacePath);
        return Err(`Failed to retrieve scratch workspace metadata${kept}`);
      }

      const enrichedMetadata = this.enrichFrontendMetadata(completeMetadata);
      this.getOrCreateSession(workspaceId).emitMetadata(enrichedMetadata);
      eventSpine.emit("workspace.created", { workspaceId });
      return Ok({ metadata: enrichedMetadata });
    } catch (error) {
      const kept = await this.rollBackScratchCreationUnlessInUse(workspaceId, workspacePath).catch(
        () => ""
      );
      return Err(`Failed to create scratch workspace: ${getErrorMessage(error)}${kept}`);
    }
  }

  /** A free random name, as /new and backend-named creations use. */
  private async nextAutoWorkspaceBranchName(
    owningProjectPath: string,
    projectConfig: ProjectConfig,
    planDirectoryNames: ReadonlySet<string>
  ): Promise<string> {
    const existingNamesSet = new Set<string>(planDirectoryNames);
    for (const entry of projectConfig.workspaces ?? []) {
      if (typeof entry.name === "string") {
        existingNamesSet.add(entry.name);
      }
    }
    try {
      for (const localBranch of await listLocalBranches(owningProjectPath)) {
        existingNamesSet.add(localBranch);
      }
    } catch (error) {
      log.debug("Failed to list local branches for /new auto-name preflight", {
        projectPath: owningProjectPath,
        error: getErrorMessage(error),
      });
    }
    return generateAutoWorkspaceName(existingNamesSet);
  }

  async create(
    projectPath: string,
    branchName: string | undefined,
    trunkBranch: string | undefined,
    title?: string,
    runtimeConfig?: RuntimeConfig,
    subProjectPath?: string,
    pendingAutoTitle?: boolean,
    tags?: Record<string, string>,
    options?: CreationSource & {
      /**
       * Resolve only once the checkout's files exist. By default a local worktree is
       * announced first so its checkout progress streams to the creation card; callers that
       * read the checkout right after create() (and cannot wait for init) opt out.
       */
      awaitMaterialization?: boolean;
      /**
       * Default unrelated-messaging consent. "after-setup" (the default) grants it once setup
       * completes. "caller-finalizes" writes the pending mark but never grants: on success the
       * caller owns it and must grant or clear it (WorkspaceTurnManager, when the creating turn
       * settles, #4453). "none" never marks or grants.
       */
      defaultUnrelatedConsent?: "after-setup" | "caller-finalizes" | "none";
      /**
       * Name the workspace after announcing it (see startCreationNaming): it opens under the
       * provisional random name, and its branch is renamed before the init hook runs.
       */
      nameGeneration?: WorkspaceNameGenerationRequest;
      /**
       * Run no .xum/init hook: the delegated turn's agent asks for none (subagent.skip_init_hook),
       * as a sub-agent's does. Provisioning still runs. Internal only; never from the API.
       */
      skipInitHook?: boolean;
    }
  ): Promise<
    Result<{ metadata: FrontendWorkspaceMetadata; createdBranch?: boolean; branchName?: string }>
  > {
    const defaultConsent = options?.defaultUnrelatedConsent ?? "after-setup";
    const delegatedCreation = options?.delegatedCreation;
    const nameGeneration = options?.nameGeneration;
    assert(
      delegatedCreation == null ||
        (delegatedCreation.handleId.length > 0 && delegatedCreation.ownerWorkspaceId.length > 0),
      "create: a delegated creation names its handle and owner"
    );
    // A deferred checkout grants from materializeDeferredCheckout, which would bypass the caller.
    assert(
      defaultConsent !== "caller-finalizes" || options?.awaitMaterialization === true,
      'create: defaultUnrelatedConsent "caller-finalizes" requires awaitMaterialization'
    );
    assertWorkspaceTags(tags);
    const configSnapshot = this.config.loadConfigOrDefault();
    const requestedProjectPath = stripTrailingSlashes(projectPath);
    const requestedProjectConfig = configSnapshot.projects.get(requestedProjectPath);
    const owningProjectPath = requestedProjectConfig?.parentProjectPath ?? requestedProjectPath;
    const effectiveSubProjectPath = requestedProjectConfig?.parentProjectPath
      ? requestedProjectPath
      : subProjectPath;
    const projectConfig = configSnapshot.projects.get(owningProjectPath);

    if (
      effectiveSubProjectPath &&
      configSnapshot.projects.get(effectiveSubProjectPath)?.parentProjectPath !== owningProjectPath
    ) {
      return Err(`Sub-project not found under parent: ${effectiveSubProjectPath}`);
    }

    // Trust gate: block workspace creation for untrusted projects.
    // The frontend shows a confirmation dialog before reaching here,
    // but this guards secondary paths (slash commands, forking). Sub-projects
    // share their parent's checkout, so trust is owned by that parent project.
    if (!projectConfig?.trusted) {
      return Err(
        "This project must be trusted before creating workspaces. Trust the project in Settings → Project trust, or create a workspace from the project page."
      );
    }

    // Create runtime for workspace creation
    // Default to worktree runtime for backward compatibility
    let finalRuntimeConfig: RuntimeConfig = runtimeConfig ?? {
      type: "worktree",
      srcBaseDir: this.config.srcDir,
    };
    const namingRefusal = this.refuseCreationNaming(
      nameGeneration,
      branchName,
      title,
      finalRuntimeConfig
    );
    if (namingRefusal) {
      return Err(namingRefusal);
    }

    // Names whose plan file another workspace already uses: plans live at
    // plans/<projectName>/<name>.md, and same-basename projects on the same plan storage share that
    // directory (#5139). A new row under owningProjectPath reads back with its basename.
    const planTarget = {
      projectName: getProjectName(owningProjectPath),
      projectPath: owningProjectPath,
      runtimeConfig: finalRuntimeConfig,
    };
    const planDirectoryNames = new Set<string>();
    for (const { workspace } of workspacesSharingPlanDirectory(
      configSnapshot.projects,
      planTarget
    )) {
      if (typeof workspace.name === "string") planDirectoryNames.add(workspace.name);
    }

    // Auto-generate a branch name when the caller omits one (used by /new to
    // mirror /fork's seamless creation flow). Scan existing workspace names AND
    // local git branches so the random name never collides.
    // Branches/worktrees are owned by the parent project, so always read from
    // owningProjectPath even when a sub-project initiated creation.
    const resolvedBranchName =
      branchName ??
      (await this.nextAutoWorkspaceBranchName(
        owningProjectPath,
        projectConfig,
        planDirectoryNames
      ));

    const validation = validateWorkspaceBranchName(resolvedBranchName);
    if (!validation.valid) {
      return Err(validation.error ?? "Invalid branch name");
    }

    const initialWorkspaceName = sanitizeBranchNameForWorkspace(resolvedBranchName);
    // Sanitized collisions must fail so distinct Git branches cannot share one workspace identity,
    // or one plan file (#5139). Checked before any per-workspace state exists.
    const initialConflict = getBranchWorkspaceNameConflict(resolvedBranchName, [
      ...(projectConfig.workspaces ?? []).map((workspace) => workspace.name),
      ...planDirectoryNames,
    ]);
    if (initialConflict) {
      return Err(initialConflict);
    }

    const normalizedTrunkBranch = trunkBranch?.trim() ?? "";
    const runtimeConfigError = creationRuntimeConfigError(
      finalRuntimeConfig,
      normalizedTrunkBranch
    );
    if (runtimeConfigError) {
      return Err(runtimeConfigError);
    }

    const workspaceId = this.config.generateStableId();

    let runtime;
    try {
      runtime = createRuntime(finalRuntimeConfig, { projectPath: owningProjectPath, workspaceId });

      // Resolve srcBaseDir path if the config has one.
      // Skip if runtime has deferredRuntimeAccess flag (runtime doesn't exist yet, e.g., Coder).
      const srcBaseDir = getSrcBaseDir(finalRuntimeConfig);
      if (srcBaseDir && !runtime.createFlags?.deferredRuntimeAccess) {
        const resolvedSrcBaseDir = await runtime.resolvePath(srcBaseDir);
        if (resolvedSrcBaseDir !== srcBaseDir && hasSrcBaseDir(finalRuntimeConfig)) {
          finalRuntimeConfig = {
            ...finalRuntimeConfig,
            srcBaseDir: resolvedSrcBaseDir,
          };
          runtime = createRuntime(finalRuntimeConfig, {
            projectPath: owningProjectPath,
            workspaceId,
          });
        }
      }
      // SSH+None: persist the project directory absolute (~ expanded on the host), like srcBaseDir.
      const sshProjectDirConfig = sshProjectDirConfigToResolve(finalRuntimeConfig, runtime);
      if (sshProjectDirConfig !== null) {
        const resolvedProjectDir = await runtime.resolvePath(sshProjectDirConfig.projectDir.trim());
        if (resolvedProjectDir !== sshProjectDirConfig.projectDir) {
          finalRuntimeConfig = { ...sshProjectDirConfig, projectDir: resolvedProjectDir };
          runtime = createRuntime(finalRuntimeConfig, {
            projectPath: owningProjectPath,
            workspaceId,
          });
        }
      }
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      return Err(errorMsg);
    }

    const session = this.getOrCreateSession(workspaceId);
    this.initStateManager.startInit(workspaceId, owningProjectPath);

    // Create abort controller immediately so workspace lifecycle operations (e.g., cancel/remove)
    // can reliably interrupt init even if the UI deletes the workspace during create().
    const initAbortController = new AbortController();
    this.initAbortControllers.set(workspaceId, initAbortController);
    // Settled in the finally below; started now so naming overlaps the checkout.
    const naming = this.startCreationNaming(
      workspaceId,
      nameGeneration,
      initAbortController.signal
    );
    let namingCreated = false;

    const initLogger = this.createInitLogger(workspaceId);
    // True once a retained owner (the deferred checkout's settlement) finalizes the pending
    // default; otherwise the finally below does (#4455).
    let pendingDefaultHandedOff = false;
    // Set while a failure must undo this creation's registration (#4818).
    let rollBackRegistration: (() => Promise<CreationRollbackResult>) | undefined;

    try {
      let finalBranchName = resolvedBranchName;
      let finalWorkspaceName = initialWorkspaceName;
      const hasSanitizedWorkspaceName = finalBranchName !== finalWorkspaceName;
      let createResult: WorkspaceCreationResult;
      // Whether this creation made its branch: undoing the creation deletes only such a branch,
      // and a backend-named workspace renames only such a branch.
      let createdBranch = false;

      // A name another workspace's plan file uses (#5139) is occupied on every runtime, like a
      // taken checkout directory: it gets the same collision suffix (or, for a sanitized branch
      // name, the same refusal). If runtime uses config-level collision detection (e.g., Coder -
      // can't reach host), the project's existing workspace names are checked here too.
      const existingNames = new Set<string | undefined>(planDirectoryNames);
      if (runtime.createFlags?.configLevelCollisionDetection) {
        for (const w of this.config.loadConfigOrDefault().projects.get(owningProjectPath)
          ?.workspaces ?? []) {
          existingNames.add(w.name);
        }
      }
      if (existingNames.size > 0) {
        const configConflict = getBranchWorkspaceNameConflict(finalBranchName, existingNames);
        if (configConflict) {
          initLogger.logComplete(-1);
          return Err(configConflict);
        }

        for (
          let i = 0;
          i < MAX_WORKSPACE_NAME_COLLISION_RETRIES && existingNames.has(finalWorkspaceName);
          i++
        ) {
          log.debug(`Workspace name collision for "${finalWorkspaceName}", adding suffix`);
          finalBranchName = appendCollisionSuffix(resolvedBranchName);
          finalWorkspaceName = sanitizeBranchNameForWorkspace(finalBranchName);
        }
      }

      const createEnv = await secretsToRecord(
        secretsForWorkspace(this.secretsStore, this.config, owningProjectPath, finalRuntimeConfig)
      );
      const maxCollisionRetries = hasSanitizedWorkspaceName
        ? 0
        : MAX_WORKSPACE_NAME_COLLISION_RETRIES;

      for (let attempt = 0; attempt <= maxCollisionRetries; attempt++) {
        createResult = await runtime.createWorkspace({
          projectPath: owningProjectPath,
          branchName: finalBranchName,
          trunkBranch: normalizedTrunkBranch,
          directoryName: finalWorkspaceName,
          initLogger,
          abortSignal: initAbortController.signal,
          env: createEnv,
          trusted: projectConfig.trusted ?? false,
          deferMaterialization:
            options?.awaitMaterialization !== true && runtime.materializeWorkspace !== undefined,
        });
        createdBranch = createResult.createdBranch === true;

        if (createResult.success) break;

        if (hasSanitizedWorkspaceName && isWorkspaceNameCollision(createResult.error)) {
          initLogger.logComplete(-1);
          return Err(formatBranchWorkspaceNameConflict(finalBranchName));
        }

        if (
          isWorkspaceNameCollision(createResult.error) &&
          attempt < MAX_WORKSPACE_NAME_COLLISION_RETRIES
        ) {
          log.debug(`Workspace name collision for "${finalWorkspaceName}", retrying with suffix`);
          finalBranchName = appendCollisionSuffix(resolvedBranchName);
          finalWorkspaceName = sanitizeBranchNameForWorkspace(finalBranchName);
          continue;
        }
        break;
      }

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      if (!createResult!.success || !createResult!.workspacePath) {
        initLogger.logComplete(-1);
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        return Err(createResult!.error ?? "Failed to create workspace");
      }

      // Let runtime finalize config (e.g., derive names, compute host) after collision handling
      if (runtime.finalizeConfig) {
        const finalizeResult = await runtime.finalizeConfig(finalWorkspaceName, finalRuntimeConfig);
        if (!finalizeResult.success) {
          initLogger.logComplete(-1);
          return Err(finalizeResult.error);
        }
        finalRuntimeConfig = finalizeResult.data;
        runtime = createRuntime(finalRuntimeConfig, {
          projectPath: owningProjectPath,
          workspaceId,
        });
      }

      // Let runtime validate before persisting (e.g., external collision checks)
      if (runtime.validateBeforePersist) {
        const validateResult = await runtime.validateBeforePersist(
          finalWorkspaceName,
          finalRuntimeConfig
        );
        if (!validateResult.success) {
          initLogger.logComplete(-1);
          return Err(validateResult.error);
        }
      }

      // The same name as the plan-directory checks above (getProjectName, process.platform aware):
      // it names plans/<projectName>/ (#6714).
      const projectName = getProjectName(owningProjectPath);

      const metadata = {
        id: workspaceId,
        name: finalWorkspaceName,
        title,
        projectName,
        projectPath: owningProjectPath,
        subProjectPath: effectiveSubProjectPath,
        createdAt: new Date().toISOString(),
      };

      // Host-local checkouts (project-dir local and worktree) get their
      // preserved/tracked .mux/mcp.local.jsonc sanitized below. Mark this
      // registration pending BEFORE the entry persists so an overlapping
      // creation for the same checkout cannot mistake the not-yet-sanitized
      // entry for a live sibling and skip its own sanitization.
      // A deferred worktree has no files yet; it is sanitized once
      // materialized, before its init hook (see materializeDeferredCheckout).
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      const pendingMaterialization = createResult!.pendingMaterialization;
      const sanitizeAtRegistration =
        (finalRuntimeConfig.type === "local" || finalRuntimeConfig.type === "worktree") &&
        pendingMaterialization === undefined;
      let completeMetadata: FrontendWorkspaceMetadata | undefined;
      if (sanitizeAtRegistration) {
        this.pendingPluginSanitizations.add(workspaceId);
      }
      let releaseRegistrationLock: (() => Promise<void>) | undefined;
      try {
        const registeredRuntime: Runtime = runtime;
        const abortRegistration = () =>
          this.abortUnsanitizedCreation({
            workspaceId,
            runtime: registeredRuntime,
            runtimeConfig: finalRuntimeConfig,
            projectPath: owningProjectPath,
            workspaceName: finalWorkspaceName,
            trusted: projectConfig.trusted ?? false,
            initAbortController,
            // Force is what removes an unpopulated or hook-dirtied checkout, and its `branch -D`
            // is safe only on a branch this creation made.
            checkout: createdBranch ? "force-delete" : "force-delete-keep-branch",
          });
        // #4745: nothing references this checkout before the registration write lands; undo the
        // creation, then fail with the failed step's own error.
        const undoUnregisteredCreation = async (error: unknown): Promise<never> => {
          const rollback = await abortRegistration().catch((rollbackError: unknown) => {
            logRegistrationRollbackFailure(workspaceId, rollbackError);
            return null;
          });
          throw registrationErrorWithLeftovers(error, rollback);
        };
        if (sanitizeAtRegistration) {
          // Cross-process: persist + sanitize must not interleave with a
          // sibling process registering the same checkout (see
          // acquireRegistrationSanitizeLock). The checkout and branch already exist, so a lock
          // timeout undoes them like a failed write: a leftover directory would block a retry
          // under the same name.
          releaseRegistrationLock =
            await this.acquireRegistrationSanitizeLock().catch(undoUnregisteredCreation);
        }
        const registration = this.config.editConfig((config) => {
          // #5181: the plan-directory preflight above ran before this creation's awaits, and a
          // local runtime has no checkout directory to collide on, so a same-basename project
          // may have registered this name since. Re-checked on the fresh config inside the
          // serialized write: of two such creations exactly one lands, and the other is undone
          // like any rejected registration.
          for (const other of workspacesSharingPlanDirectory(config.projects, {
            projectName: getProjectName(owningProjectPath),
            projectPath: owningProjectPath,
            runtimeConfig: finalRuntimeConfig,
          })) {
            if (other.workspace.id !== workspaceId && other.workspace.name === finalWorkspaceName) {
              throw new WorkspaceNameTakenError(
                finalWorkspaceName,
                other.projectPath === owningProjectPath ? undefined : other.projectPath
              );
            }
          }
          const source = createdWorkspaceFields(config, options);
          let projectConfig = config.projects.get(owningProjectPath);
          if (!projectConfig) {
            projectConfig = { workspaces: [] };
            config.projects.set(owningProjectPath, projectConfig);
          }
          projectConfig.workspaces.push({
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            path: createResult!.workspacePath!,
            id: workspaceId,
            name: finalWorkspaceName,
            title,
            createdAt: metadata.createdAt,
            runtimeConfig: finalRuntimeConfig,
            // New rows have no legacy plan to migrate (#5174).
            remotePlanMigrated: true,
            subProjectPath: effectiveSubProjectPath,
            // Persist tags atomically with creation so orchestration loops that
            // look workspaces up by tag (e.g. workspace.ensure) never observe a
            // created-but-untagged window after a crash.
            ...(tags != null && Object.keys(tags).length > 0 ? { tags } : {}),
            // Mirror /fork: when /new is invoked with a start message, defer title
            // selection until the first message can drive LLM-based generation.
            ...(pendingAutoTitle === true || naming !== undefined
              ? { pendingAutoTitle: true }
              : {}),
            // Default consent is granted once setup completes; marked in this same write so a
            // toggle from any backend that sees the row cancels it (#4446).
            ...(defaultConsent === "none"
              ? {}
              : { unrelatedWorkspaceConsentPending: true as const }),
            // Same write as the row itself: no crash can leave a delegated target unbound.
            ...source,
          });
          return config;
        });
        await registration.catch(undoUnregisteredCreation);
        // Persisted from here on: another backend may already use the workspace (#4883).
        rollBackRegistration = () =>
          this.abortCreationUnlessInUse(workspaceId, initAbortController, abortRegistration);

        const allMetadata = await this.config.getAllWorkspaceMetadata();
        completeMetadata = allMetadata.find((m) => m.id === workspaceId);
        if (!completeMetadata) {
          throw new Error("Failed to retrieve workspace metadata");
        }

        // The checkout being registered may already hold plugin enables no
        // live workspace consented to: LocalRuntime registers an EXISTING
        // directory whose preserved .mux/mcp.local.jsonc can carry enables
        // from a since-removed workspace, and a fresh WORKTREE checkout
        // materializes the file when the repository tracks it (project plugin
        // instance IDs are stable across a project's worktrees, so committed
        // enables would silently activate here). Sanitize before announcing;
        // a failure aborts the creation so nothing stale ever activates.
        // SSH/container runtimes exec off-host, where plugin servers never
        // spawn (host-path containers only in v1).
        if (sanitizeAtRegistration) {
          const sanitizeError = await this.sanitizeStalePluginOverridesForNewWorkspace(
            workspaceId,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            createResult!.workspacePath
          );
          if (sanitizeError !== undefined) {
            rollBackRegistration = undefined;
            // Same abort as a failed registration: it keeps a branch this creation reused (#4842).
            // The row is persisted, so it runs under the mutation gate (#4883).
            const rollback = await this.abortCreationUnlessInUse(
              workspaceId,
              initAbortController,
              abortRegistration
            );
            initLogger.logComplete(-1);
            return Err(
              rollback.entryGone
                ? withRollbackLeftovers(sanitizeError, rollback.leftovers)
                : `${sanitizeError} Additionally, the half-created workspace registration could not be rolled back; remove workspace ${workspaceId} manually before retrying.`
            );
          }
        }
        // Publication starts here (the consent grant, then the announcement below): once other
        // task trees or the UI can reach the workspace, a forced rollback could delete it under
        // them, so the steps from here on must not fail.
        rollBackRegistration = undefined;
        if (defaultConsent !== "after-setup") {
          // Off until the caller finalizes the mark, or for good (see the option).
        } else if (pendingMaterialization !== undefined) {
          // Deferred checkout: its files (and their sanitization) arrive after the announcement,
          // so the grant waits for materializeDeferredCheckout. The row's pending mark lets a
          // toggle the user makes once the workspace appears cancel it.
        } else {
          // Registration is complete (sanitized when required) and nothing has been announced
          // yet: only now may other task trees discover and message this workspace.
          const unrelatedWorkspaceConsent = await this.grantCreationUnrelatedWorkspaceConsent(
            owningProjectPath,
            workspaceId,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            createResult!.workspacePath
          );
          completeMetadata = { ...completeMetadata, unrelatedWorkspaceConsent };
        }
      } finally {
        await releaseRegistrationLock?.();
        this.pendingPluginSanitizations.delete(workspaceId);
      }
      assert(
        completeMetadata !== undefined,
        "create: registration must have produced workspace metadata"
      );

      session.emitMetadata(this.enrichFrontendMetadata(completeMetadata));

      // Background init: run postCreateSetup (if present) then initWorkspace. It reuses the
      // secrets read before the checkout: a second, fallible read here would come after
      // publication (#4818).
      // Background init: postCreateSetup (provisioning) + initWorkspace (sync/checkout/hook)
      //
      // If the user cancelled creation while create() was still in flight, avoid spawning
      // additional background work for a workspace that's already being removed.
      if (!this.removingWorkspaces.has(workspaceId) && !initAbortController.signal.aborted) {
        const initParams: WorkspaceInitParams = {
          projectPath: owningProjectPath,
          branchName: finalBranchName,
          trunkBranch: normalizedTrunkBranch,
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
          workspacePath: createResult!.workspacePath,
          initLogger,
          env: createEnv,
          abortSignal: initAbortController.signal,
          skipInitHook: options?.skipInitHook,
          // SSH+None: the host directory is not the local project, so it needs its own trust too.
          trusted: isInitHookTrusted(
            this.config,
            projectConfig.trusted,
            owningProjectPath,
            finalRuntimeConfig
          ),
        };
        // The deferred checkout's settlement grants or clears the pending default from here on.
        pendingDefaultHandedOff = pendingMaterialization !== undefined;
        // Retained (not just fired) so archive can await the hook process's actual exit.
        this.retainInitSettlement(
          workspaceId,
          pendingMaterialization
            ? this.materializeDeferredCheckout({
                workspaceId,
                runtime,
                runtimeConfig: finalRuntimeConfig,
                workspaceName: finalWorkspaceName,
                initParams,
                pending: pendingMaterialization,
                initAbortController,
                createdBranch,
                naming,
                // Removal, failed checkout or failed sanitization: the default never applies,
                // and the branch is never renamed.
              }).finally(() => {
                naming?.settleBranch();
                return this.clearPendingDefaultUnrelatedConsent(workspaceId);
              })
            : this.runCreatedWorkspaceInit(
                runtime,
                initParams,
                workspaceId,
                finalWorkspaceName,
                naming,
                createdBranch
              )
        );
      } else {
        initAbortController.abort();
        this.initAbortControllers.delete(workspaceId);

        // Background init will never run, so init-end won’t fire.
        // Clear init state + re-emit metadata so the sidebar doesn’t stay stuck on isInitializing.
        this.initStateManager.clearInMemoryState(workspaceId);
        session.emitMetadata(this.enrichFrontendMetadata(completeMetadata));
      }

      await this.syncCodeWorkspaceFiles(completeMetadata);
      eventSpine.emit("workspace.created", { workspaceId });
      // The caller now owns the pending default (see the option).
      if (defaultConsent === "caller-finalizes") pendingDefaultHandedOff = true;
      namingCreated = true;
      return Ok({
        metadata: this.enrichFrontendMetadata(completeMetadata),
        // Lets a caller that undoes this creation keep a branch it merely reused (#4819).
        createdBranch,
        // The branch it checked out, which the directory name may only sanitize; a nameGeneration
        // rename changes it later.
        branchName: finalBranchName,
      });
    } catch (error) {
      initLogger.logComplete(-1);
      const message = `Failed to create workspace: ${getErrorMessage(error)}`;
      return Err(
        rollBackRegistration
          ? await this.rollBackFailedRegistration(workspaceId, rollBackRegistration, message)
          : message
      );
    } finally {
      // Fail closed (#4455): one finalization for every exit that did not hand the pending default
      // to the deferred checkout's settlement. That covers an Err after registration and a deferred
      // checkout skipped because the workspace is being removed or its init was aborted. A no-op
      // once the grant consumed the mark or a rollback removed the row.
      if (!pendingDefaultHandedOff) {
        await this.clearPendingDefaultUnrelatedConsent(workspaceId);
      }
      // Any exit but the success above aborts the naming.
      naming?.settleCreation(namingCreated);
    }
  }

  /**
   * Scope note: unlike create(), this does not accept creation-time `tags` —
   * multi-project workspaces currently can't be tagged atomically (callers
   * would need a follow-up updateTags, reintroducing a crash-window gap).
   * Thread tags through here if orchestration loops ever target multi-project
   * workspaces.
   */
  async createMultiProject(
    projects: ProjectRef[],
    branchName: string,
    trunkBranch: string | undefined,
    title?: string,
    runtimeConfig?: RuntimeConfig
  ): Promise<Result<FrontendWorkspaceMetadata>> {
    assert(projects.length > 1, "createMultiProject requires at least two projects");
    if (!this.isMultiProjectWorkspacesExperimentEnabled()) {
      return Err(MULTI_PROJECT_WORKSPACES_DISABLED_ERROR);
    }

    let initLogger: ReturnType<WorkspaceService["createInitLogger"]> | null = null;
    // Set while a failure must undo this creation's registration (#4818, #4842); returns the
    // error to report.
    let rollBackRegistration: ((error: string) => Promise<string>) | undefined;
    // Set once the registration write landed; the finally below drops a consent mark no grant
    // consumed.
    let registeredWorkspaceId: string | undefined;

    try {
      const validation = validateWorkspaceBranchName(branchName);
      if (!validation.valid) {
        return Err(validation.error ?? "Invalid branch name");
      }
      const workspaceName = sanitizeBranchNameForWorkspace(branchName);

      const normalizedProjects = projects.map((project) => ({
        projectPath: stripTrailingSlashes(project.projectPath),
        projectName: project.projectName,
      }));
      const primaryProject = normalizedProjects[0];
      assert(primaryProject, "createMultiProject requires a primary project");

      const configSnapshot = this.config.loadConfigOrDefault();
      for (const project of normalizedProjects) {
        const projectConfig = configSnapshot.projects.get(
          stripTrailingSlashes(project.projectPath)
        );
        if (projectConfig?.parentProjectPath) {
          return Err(
            `Sub-project ${project.projectName} cannot be added directly to a multi-project workspace. Add its parent project instead.`
          );
        }
        // The container links each project under its name, and the workspace's MCP overrides
        // are read from the container root, which is otherwise always fresh. A project named
        // like the metadata directory would alias that overrides path into its checkout, whose
        // tracked file could silently enable plugins once other trees can message this
        // workspace. (Registration-time sanitization, which multi-project does not need
        // otherwise, would refuse that symlinked path too; #4455.)
        if (aliasesProjectMetadataDir(project.projectName)) {
          return Err(
            `Project ${project.projectName} cannot join a multi-project workspace: its name collides with the workspace metadata directory. Rename the project's folder first.`
          );
        }
      }

      for (const project of normalizedProjects) {
        const projectConfig = configSnapshot.projects.get(
          stripTrailingSlashes(project.projectPath)
        );
        if (!projectConfig?.trusted) {
          return Err(
            `Project ${project.projectName} must be trusted before creating workspaces. Trust the project in Settings → Project trust, or create a workspace from the project page.`
          );
        }
      }

      const existingWorkspaceNames = [
        ...(configSnapshot.projects.get(MULTI_PROJECT_CONFIG_KEY)?.workspaces ?? []).map(
          (workspace) => workspace.name
        ),
        ...normalizedProjects.flatMap((project) =>
          (
            configSnapshot.projects.get(stripTrailingSlashes(project.projectPath))?.workspaces ?? []
          ).map((workspace) => workspace.name)
        ),
      ];
      const workspaceNameConflict = getBranchWorkspaceNameConflict(
        branchName,
        existingWorkspaceNames
      );
      if (workspaceNameConflict) {
        return Err(workspaceNameConflict);
      }

      const workspaceId = this.config.generateStableId();

      let finalRuntimeConfig: RuntimeConfig = runtimeConfig ?? {
        type: "worktree",
        srcBaseDir: this.config.srcDir,
      };

      const runtimeType = finalRuntimeConfig.type;
      assert(
        runtimeType === "local" || runtimeType === "worktree",
        `Multi-project workspaces currently require local or worktree runtime, got: ${runtimeType}`
      );

      const isLocalRuntime = finalRuntimeConfig.type === "local";
      const normalizedPreferredTrunkBranch = trunkBranch?.trim();
      if (!isLocalRuntime && normalizedPreferredTrunkBranch === "") {
        return Err("Trunk branch is required for worktree runtime");
      }

      let containerSrcBaseDir = getSrcBaseDir(finalRuntimeConfig) ?? this.config.srcDir;
      const runtimeSrcBaseDir = getSrcBaseDir(finalRuntimeConfig);
      if (runtimeSrcBaseDir) {
        const primaryRuntime = createRuntime(finalRuntimeConfig, {
          projectPath: primaryProject.projectPath,
        });

        if (!primaryRuntime.createFlags?.deferredRuntimeAccess) {
          const resolvedSrcBaseDir = await primaryRuntime.resolvePath(runtimeSrcBaseDir);
          containerSrcBaseDir = resolvedSrcBaseDir;
          if (resolvedSrcBaseDir !== runtimeSrcBaseDir && hasSrcBaseDir(finalRuntimeConfig)) {
            finalRuntimeConfig = {
              ...finalRuntimeConfig,
              srcBaseDir: resolvedSrcBaseDir,
            };
          }
        }
      }

      const session = this.getOrCreateSession(workspaceId);
      this.initStateManager.startInit(workspaceId, primaryProject.projectPath);
      const initAbortController = new AbortController();
      this.initAbortControllers.set(workspaceId, initAbortController);
      initLogger = this.createInitLogger(workspaceId);

      const resolveProjectTrunkBranch = async (projectPath: string): Promise<string> => {
        if (isLocalRuntime) {
          return normalizedPreferredTrunkBranch ?? "";
        }

        if (!normalizedPreferredTrunkBranch) {
          const localBranches = await listLocalBranches(projectPath);
          return detectDefaultTrunkBranch(projectPath, localBranches);
        }

        try {
          const localBranches = await listLocalBranches(projectPath);
          if (localBranches.includes(normalizedPreferredTrunkBranch)) {
            return normalizedPreferredTrunkBranch;
          }

          const detectedTrunkBranch = await detectDefaultTrunkBranch(projectPath, localBranches);
          log.debug("Requested multi-project trunk branch missing; using detected branch", {
            projectPath,
            requestedTrunkBranch: normalizedPreferredTrunkBranch,
            detectedTrunkBranch,
          });
          return detectedTrunkBranch;
        } catch (error: unknown) {
          // When branch discovery is unavailable, preserve the caller-provided branch.
          // This mirrors single-project create() behavior for non-local runtimes.
          log.debug("Failed to detect per-project trunk branch; using requested branch", {
            projectPath,
            requestedTrunkBranch: normalizedPreferredTrunkBranch,
            error: getErrorMessage(error),
          });
          return normalizedPreferredTrunkBranch;
        }
      };
      const projectRuntimeEntries = normalizedProjects.map((project) => ({
        project,
        runtime: createRuntime(finalRuntimeConfig, {
          projectPath: project.projectPath,
          workspaceName,
        }),
      }));

      const createdWorkspaces: Array<{
        project: ProjectRef;
        runtime: ReturnType<typeof createRuntime>;
        workspacePath: string;
        trunkBranch: string;
        createdBranch: boolean;
      }> = [];

      // forced (#4745) removes dirty checkouts too. Every rollback keeps the branches this creation
      // did not make: a delete otherwise runs `git branch -d`/`-D`, and `-d` alone still removes a
      // merged user branch the creation merely reused. Returns the checkouts it could not delete
      // (#4899).
      const rollbackCreatedWorkspaces = async (forced = false): Promise<string[]> => {
        const leftovers: string[] = [];
        for (const createdWorkspace of [...createdWorkspaces].reverse()) {
          const trusted =
            configSnapshot.projects.get(stripTrailingSlashes(createdWorkspace.project.projectPath))
              ?.trusted ?? false;
          // Rollback only removes the just-created workspace path; forcing deletion could
          // also drop an older same-named branch in worktree runtimes.
          const deleteResult = await createdWorkspace.runtime
            .deleteWorkspace(
              createdWorkspace.project.projectPath,
              workspaceName,
              forced,
              initAbortController.signal,
              trusted,
              { keepBranch: !createdWorkspace.createdBranch }
            )
            .catch((error: unknown) => ({
              success: false as const,
              error: getErrorMessage(error),
            }));
          if (!deleteResult.success) {
            log.error("Failed to roll back multi-project workspace creation", {
              workspaceId,
              projectPath: createdWorkspace.project.projectPath,
              error: deleteResult.error,
            });
            leftovers.push(createdWorkspace.workspacePath);
          }
        }
        return leftovers;
      };

      for (const projectRuntimeEntry of projectRuntimeEntries) {
        const trusted =
          configSnapshot.projects.get(stripTrailingSlashes(projectRuntimeEntry.project.projectPath))
            ?.trusted ?? false;

        let projectTrunkBranch: string;
        try {
          projectTrunkBranch = await resolveProjectTrunkBranch(
            projectRuntimeEntry.project.projectPath
          );
        } catch (error: unknown) {
          const leftovers = await rollbackCreatedWorkspaces();
          initLogger.logComplete(-1);
          return Err(
            withRollbackLeftovers(
              `Failed to resolve trunk branch for project ${projectRuntimeEntry.project.projectName}: ${getErrorMessage(error)}`,
              leftovers
            )
          );
        }

        assert(
          isLocalRuntime || projectTrunkBranch.length > 0,
          `Expected non-empty trunk branch for project ${projectRuntimeEntry.project.projectPath}`
        );

        const createEnv = await secretsToRecord(
          this.secretsStore.getEffectiveSecrets(projectRuntimeEntry.project.projectPath)
        );

        const createResult = await projectRuntimeEntry.runtime.createWorkspace({
          projectPath: projectRuntimeEntry.project.projectPath,
          branchName,
          trunkBranch: projectTrunkBranch,
          directoryName: workspaceName,
          initLogger,
          abortSignal: initAbortController.signal,
          env: createEnv,
          trusted,
        });

        if (!createResult.success || !createResult.workspacePath) {
          const leftovers = await rollbackCreatedWorkspaces();
          initLogger.logComplete(-1);
          if (branchName !== workspaceName && isWorkspaceNameCollision(createResult.error)) {
            return Err(
              withRollbackLeftovers(formatBranchWorkspaceNameConflict(branchName), leftovers)
            );
          }
          return Err(
            withRollbackLeftovers(
              createResult.error ??
                `Failed to create workspace for project ${projectRuntimeEntry.project.projectName}`,
              leftovers
            )
          );
        }

        createdWorkspaces.push({
          project: projectRuntimeEntry.project,
          runtime: projectRuntimeEntry.runtime,
          workspacePath: createResult.workspacePath,
          trunkBranch: projectTrunkBranch,
          createdBranch: createResult.createdBranch === true,
        });
      }

      const containerManager = new ContainerManager(containerSrcBaseDir);
      let containerPath: string;
      try {
        containerPath = await containerManager.createContainer(
          workspaceName,
          createdWorkspaces.map((workspace) => ({
            projectName: workspace.project.projectName,
            workspacePath: workspace.workspacePath,
          }))
        );
      } catch (error) {
        const leftovers = await rollbackCreatedWorkspaces();
        const containerAlreadyExists = isErrnoWithCode(error, "EEXIST");
        if (!containerAlreadyExists) {
          try {
            await containerManager.removeContainer(workspaceName);
          } catch (cleanupError: unknown) {
            log.error("Failed to clean up multi-project container after create failure", {
              workspaceId,
              branchName,
              error: getErrorMessage(cleanupError),
            });
            leftovers.push(containerManager.getContainerPath(workspaceName));
          }
        }
        initLogger.logComplete(-1);
        if (containerAlreadyExists) {
          if (branchName !== workspaceName) {
            return Err(
              withRollbackLeftovers(formatBranchWorkspaceNameConflict(branchName), leftovers)
            );
          }
          return Err(
            withRollbackLeftovers(
              `Failed to create multi-project container: ${workspaceName} already exists`,
              leftovers
            )
          );
        }
        return Err(
          withRollbackLeftovers(
            `Failed to create multi-project container: ${getErrorMessage(error)}`,
            leftovers
          )
        );
      }

      const createdAt = new Date().toISOString();
      const registration = this.config.editConfig((config) => {
        const multiProjectConfig = config.projects.get(MULTI_PROJECT_CONFIG_KEY) ?? {
          workspaces: [],
          projectKind: "system",
        };
        // Ensure legacy _multi entries are hidden from user-facing project lists.
        multiProjectConfig.projectKind = "system";
        multiProjectConfig.workspaces.push({
          path: containerPath,
          id: workspaceId,
          name: workspaceName,
          title,
          createdAt,
          runtimeConfig: finalRuntimeConfig,
          // New rows have no legacy plan to migrate (#5174).
          remotePlanMigrated: true,
          projects: normalizedProjects,
          // Default consent is granted at publication below, never in this write: a peer that
          // discovered the row could otherwise start work on a creation that still fails (and
          // whose rollback then keeps the in-use row with consent granted). Marked here so a
          // toggle from any backend that sees the row cancels it (#4446).
          unrelatedWorkspaceConsentPending: true,
        });
        config.projects.set(MULTI_PROJECT_CONFIG_KEY, multiProjectConfig);
        return config;
      });
      // Undo this creation newest first (container, then worktrees). Checkouts go only once the
      // entry is provably not persisted. Returns whether it is, and what it could not delete.
      const abortRegistration = async (): Promise<CreationRollbackResult> => {
        const entryGone = await this.rollbackUnsanitizedWorkspaceRegistration(workspaceId);
        const leftovers: string[] = [];
        if (entryGone) {
          await containerManager.removeContainer(workspaceName).catch((cleanupError: unknown) => {
            logRegistrationRollbackFailure(workspaceId, cleanupError);
            leftovers.push(containerPath);
          });
          leftovers.push(...(await rollbackCreatedWorkspaces(true)));
        }
        await this.discardCreationStateAfterRollback(workspaceId, initAbortController, entryGone);
        return { entryGone, leftovers };
      };
      await registration.catch(async (error: unknown) => {
        // #4745: fail with the write's own error once the creation is undone.
        const rollback = await abortRegistration().catch((rollbackError: unknown) => {
          logRegistrationRollbackFailure(workspaceId, rollbackError);
          return null;
        });
        throw registrationErrorWithLeftovers(error, rollback);
      });
      registeredWorkspaceId = workspaceId;
      // The row is persisted from here on, so another backend may already use the workspace
      // (#4476): keep it rather than delete the checkouts under that activity.
      rollBackRegistration = (error) =>
        this.rollBackFailedRegistration(
          workspaceId,
          () => this.abortCreationUnlessInUse(workspaceId, initAbortController, abortRegistration),
          error
        );

      const allMetadata = await this.config.getAllWorkspaceMetadata();
      const registeredMetadata = allMetadata.find((metadata) => metadata.id === workspaceId);
      if (!registeredMetadata) {
        throw new Error("Failed to retrieve workspace metadata");
      }
      // Publication starts here: once the UI can reach the workspace, a rollback could delete it
      // under the user, so the steps from here on do not undo the registration.
      rollBackRegistration = undefined;
      // Only now may other task trees discover and message this workspace.
      const completeMetadata: FrontendWorkspaceMetadata = {
        ...registeredMetadata,
        unrelatedWorkspaceConsent: await this.grantCreationUnrelatedWorkspaceConsent(
          MULTI_PROJECT_CONFIG_KEY,
          workspaceId,
          containerPath
        ),
      };

      const enrichedMetadata = this.enrichFrontendMetadata(completeMetadata);
      session.emitMetadata(enrichedMetadata);

      // Background init: run postCreateSetup (if present) then initWorkspace for each project runtime.
      // Multi-project creation should mirror create(): return metadata immediately, but only mark init
      // complete after initialization work has run.
      if (!this.removingWorkspaces.has(workspaceId) && !initAbortController.signal.aborted) {
        // Retained (not just fired) so archive can await the per-project init loop's exit. The
        // loop runs under one "init" use lease, as runBackgroundInit does (#4857).
        // Captured: the callback does not narrow the outer `let`.
        const projectsInitLogger = initLogger;
        this.retainInitSettlement(
          workspaceId,
          withInitUseLease(workspaceUseLeasesFor(this.config), workspaceId, async () => {
            let initFailed = false;

            for (const createdWorkspace of createdWorkspaces) {
              if (this.removingWorkspaces.has(workspaceId) || initAbortController.signal.aborted) {
                break;
              }

              const trusted =
                configSnapshot.projects.get(
                  stripTrailingSlashes(createdWorkspace.project.projectPath)
                )?.trusted ?? false;

              const projectInitLogger = {
                ...projectsInitLogger,
                // Each runtime's init path reports completion. Suppress per-project completion so
                // multi-project workspaces only transition out of initializing after all runtimes finish.
                logComplete: (_exitCode: number) => undefined,
              };

              try {
                const secrets = await secretsToRecord(
                  this.secretsStore.getEffectiveSecrets(createdWorkspace.project.projectPath)
                );

                const initResult = await runFullInit(createdWorkspace.runtime, {
                  projectPath: createdWorkspace.project.projectPath,
                  branchName,
                  trunkBranch: createdWorkspace.trunkBranch,
                  workspacePath: createdWorkspace.workspacePath,
                  initLogger: projectInitLogger,
                  env: secrets,
                  abortSignal: initAbortController.signal,
                  trusted,
                });

                if (!initResult.success) {
                  initFailed = true;
                  log.error("Multi-project workspace init failed", {
                    workspaceId,
                    projectPath: createdWorkspace.project.projectPath,
                    error: initResult.error ?? "Unknown initialization failure",
                  });
                }
              } catch (error: unknown) {
                initFailed = true;
                const message = getErrorMessage(error);
                log.error("Multi-project workspace init failed", {
                  workspaceId,
                  projectPath: createdWorkspace.project.projectPath,
                  error: message,
                });
                projectsInitLogger.logStderr(
                  `Initialization failed for ${createdWorkspace.project.projectName}: ${message}`
                );
              }
            }

            if (this.removingWorkspaces.has(workspaceId) || initAbortController.signal.aborted) {
              initAbortController.abort();
              this.initAbortControllers.delete(workspaceId);

              // Background init will never fully complete, so init-end won’t fire.
              // Clear init state + re-emit fresh metadata so the sidebar doesn’t stay stuck on isInitializing.
              this.initStateManager.clearInMemoryState(workspaceId);
              session.emitMetadata(this.enrichFrontendMetadata(completeMetadata));
              return;
            }

            projectsInitLogger.logComplete(initFailed ? -1 : 0);
          }).catch((error: unknown) => {
            // Refused while another backend mutates the workspace: no init hook ran.
            projectsInitLogger.logStderr(`Initialization failed: ${getErrorMessage(error)}`);
            projectsInitLogger.logComplete(-1);
          })
        );
      } else {
        initAbortController.abort();
        this.initAbortControllers.delete(workspaceId);

        // Background init will never run, so init-end won’t fire.
        // Clear init state + re-emit fresh metadata so the sidebar doesn’t stay stuck on isInitializing.
        this.initStateManager.clearInMemoryState(workspaceId);
        session.emitMetadata(this.enrichFrontendMetadata(completeMetadata));
      }

      await this.syncCodeWorkspaceFiles(completeMetadata);
      eventSpine.emit("workspace.created", { workspaceId });
      return Ok(enrichedMetadata);
    } catch (error) {
      initLogger?.logComplete(-1);
      const message = `Failed to create multi-project workspace: ${getErrorMessage(error)}`;
      return Err(rollBackRegistration ? await rollBackRegistration(message) : message);
    } finally {
      // Fail closed (#4455): a kept row (in use when its creation failed) never gets the default.
      // A no-op once the grant consumed the mark or a rollback removed the row.
      if (registeredWorkspaceId != null) {
        await this.clearPendingDefaultUnrelatedConsent(registeredWorkspaceId);
      }
    }
  }

  private async withTaskTreeLifecycleLock<T>(
    workspaceId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const integration = this.agentTaskIntegration;
    return integration == null
      ? await operation()
      : await integration.withTaskTreeLifecycleLock(workspaceId, operation);
  }

  /**
   * @param options.beforeRemove - evaluated inside the task-tree lifecycle lock; returning false
   *   turns the call into a no-op. Lets callers that screened eligibility outside the lock confirm
   *   it against live state within the same lock hold that performs the removal. Returning
   *   `{ expectedAttemptId }` binds the removal to the task attempt it confirmed: that lock is
   *   in-process only, so the removal refuses if another backend rotated the attempt since.
   */
  async remove(
    workspaceId: string,
    force = false,
    options?: {
      beforeRemove?: () => Promise<boolean | RemovalAttemptBinding>;
      acknowledgedDescendantIds?: string[];
      acknowledgedUnknownProcessRecords?: string[];
    }
  ): Promise<
    Result<void> & {
      descendants?: WorkspaceRemovalDescendant[];
      warnings?: WorkspaceRemoveWarning[];
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
    }
  > {
    // `sessions/` joined with "" is every session directory: refuse before any removal step.
    if (workspaceId.length === 0) return Err("Cannot remove workspace: no workspace ID was given");
    return await this.removeLocked(workspaceId, force, options);
  }

  private async removeLocked(
    workspaceId: string,
    force: boolean,
    options: {
      beforeRemove?: () => Promise<boolean | RemovalAttemptBinding>;
      acknowledgedDescendantIds?: string[];
      acknowledgedUnknownProcessRecords?: string[];
    } = {}
  ): Promise<
    Result<void> & {
      descendants?: WorkspaceRemovalDescendant[];
      warnings?: WorkspaceRemoveWarning[];
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
    }
  > {
    return await this.withTaskTreeLifecycleLock(workspaceId, async () => {
      const operation = async () => {
        const decision = options.beforeRemove == null ? true : await options.beforeRemove();
        if (decision === false) {
          return Ok(undefined);
        }
        const binding = decision === true ? undefined : decision;
        const failure = (
          error: string,
          backgroundProcesses?: WorkspaceBackgroundProcessBlocker[]
        ) => {
          const descendants =
            this.agentTaskIntegration?.listWorkspaceRemovalDescendants(workspaceId);
          return {
            ...Err(error),
            ...(descendants?.length ? { descendants } : {}),
            backgroundProcesses,
          };
        };
        let releaseTreeGate: (() => Promise<void>) | undefined;
        // What the acknowledged descendants' forced removals left behind (#5143).
        let descendantWarnings: WorkspaceRemoveWarning[] = [];
        try {
          if (options.acknowledgedDescendantIds != null) {
            if (this.agentTaskIntegration == null) {
              return failure("Task lifecycle service is unavailable.");
            }
            // #4477: gate the parent and every descendant in one sorted acquisition before the
            // first removal, so a descendant that either backend is using refuses the whole
            // delete with nothing removed. Held until the parent is gone: no backend can start
            // using any of them meanwhile. A descendant another backend adds later is outside
            // the acknowledged scope, which refuses it.
            const gatedIds = new Set([
              workspaceId,
              ...this.agentTaskIntegration
                .listWorkspaceRemovalDescendants(workspaceId)
                .map((descendant) => descendant.workspaceId),
            ]);
            const gate = await this.acquireStructuralMutationGate(
              [...gatedIds],
              REMOVAL_OWN_ACTIVITY_POLICY,
              options.acknowledgedUnknownProcessRecords
            );
            if (!gate.success)
              return failure(`Cannot remove workspace: ${gate.error}`, gate.backgroundProcesses);
            releaseTreeGate = gate.data;
            const descendantsResult =
              await this.agentTaskIntegration.removeAcknowledgedDescendantsWhileTaskTreeLocked(
                workspaceId,
                options.acknowledgedDescendantIds,
                gatedIds
              );
            if (!descendantsResult.success) return failure(descendantsResult.error);
            descendantWarnings = descendantsResult.warnings ?? [];
          }
          const result = await this.removeUnlocked(
            workspaceId,
            force,
            binding,
            releaseTreeGate != null
              ? { mutationGateHeld: true }
              : { acknowledgedUnknownProcessRecords: options.acknowledgedUnknownProcessRecords }
          );
          if (!result.success) return failure(result.error, result.backgroundProcesses);
          const warnings = [...descendantWarnings, ...(result.warnings ?? [])];
          return { ...result, ...(warnings.length > 0 ? { warnings } : {}) };
        } catch (error) {
          return failure(getErrorMessage(error));
        } finally {
          await releaseTreeGate?.().catch((error: unknown) => {
            log.error("Failed to release the sub-agent tree's mutation gate", {
              workspaceId,
              error: getErrorMessage(error),
            });
          });
        }
      };
      // Defer the project-list refresh until the complete descendant cascade ends.
      return options.acknowledgedDescendantIds != null
        ? await this.config.withDeferredChangeNotifications(operation)
        : await operation();
    });
  }

  /**
   * Internal entry point for task orchestration callers that already hold the task-tree lifecycle lock,
   * or that must not acquire it for lock-ordering reasons (e.g. createWorkspaceTurn cleanup runs
   * under the task creation mutex, which the tree lock is ordered before).
   */
  async removeWhileTaskTreeLocked(
    workspaceId: string,
    force = false,
    binding?: RemovalAttemptBinding,
    options?: RemovalCheckoutOptions
  ): Promise<
    Result<void> & {
      warnings?: WorkspaceRemoveWarning[];
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
      leftoverProcesses?: LeftoverProcesses;
    }
  > {
    return await this.removeUnlocked(workspaceId, force, binding, options);
  }

  /**
   * Removal's background cleanup, before the checkout deletion: it stops the process groups of
   * the running tasks, as every removal does. A cleanup that throws fails the removal (#5477).
   * A sub-agent removal (checkLeftoverProcesses) then lists, while its checkout still exists, the
   * processes the sub-agent left running outside those groups (leftoverProcesses.ts). It stops
   * none of them, and a check that cannot run says so in its result instead of failing the
   * removal. Without the check, cleanup starts in the caller's tick, as before.
   */
  private async stopTasksAndListLeftoverProcesses(removal: {
    workspaceId: string;
    checkLeftoverProcesses: boolean | undefined;
    metadata: { runtimeConfig: RuntimeConfig; projectPath: string; name: string };
    workspacePath: string | undefined;
  }): Promise<{ leftoverProcesses?: LeftoverProcesses }> {
    const { workspaceId, metadata } = removal;
    // Read before cleanup forgets them: each task's recorded pid is its process group, so the
    // list can name the task a leftover process came from.
    const tasks =
      removal.checkLeftoverProcesses === true
        ? await this.backgroundProcessManager.list(workspaceId)
        : undefined;
    await this.backgroundProcessManager.cleanup(workspaceId, { failClosedAfterDrainTimeout: true });
    if (tasks == null) return {};
    const taskIdByProcessGroup = new Map(
      tasks.map((proc) => [proc.pid, toBashTaskId(proc.id)] as const)
    );
    const leftoverProcesses = await listLeftoverProcesses(
      () =>
        createRuntime(metadata.runtimeConfig, {
          projectPath: metadata.projectPath,
          workspaceName: metadata.name,
          workspacePath: removal.workspacePath,
        }),
      workspaceId,
      taskIdByProcessGroup
    );
    return { leftoverProcesses };
  }

  /**
   * Close admission on the row durably before any destructive effect (#4478). Another backend's
   * in-process locks cannot see this removal; its task admissions refuse on this marker instead,
   * and they commit through the same cross-process config lock, so each side sees the other.
   * Returns the marker's id (undefined when the row is already gone), or an error when the
   * removal must not proceed: the row moved off the attempt the caller decided on, or another
   * live (or not provably dead) process holds a marker.
   */
  private async claimPendingRemoval(
    workspaceId: string,
    binding: RemovalAttemptBinding | undefined
  ): Promise<Result<string | undefined>> {
    const removalId = crypto.randomUUID();
    let outcome: Result<string | undefined> = Ok(undefined);
    await this.config.editConfig((config) => {
      const row = findWorkspaceEntry(config, workspaceId)?.workspace;
      if (row == null) return config;
      if (binding != null && row.taskAttemptId !== binding.expectedAttemptId) {
        outcome = Err(
          `Workspace ${workspaceId} was not removed: it started attempt ` +
            `${row.taskAttemptId ?? "none"} after the removal was decided.`
        );
        return config;
      }
      const held = row.pendingRemoval;
      // This instance's own marker (a removal whose clean-up could not clear it) is retaken.
      if (held != null && held.instanceId !== this.removalInstanceId) {
        const verdict = judgeLifecycleMarkerOwner(held);
        if (!verdict.dead) {
          outcome = Err(
            `Workspace removal is already in progress in Xum process pid ${held.pid} ` +
              `(${verdict.why}); retry once it finishes.`
          );
          return config;
        }
        log.info("Taking over the removal marker of a dead Xum process", {
          workspaceId,
          pid: held.pid,
        });
      }
      row.pendingRemoval = {
        removalId,
        instanceId: this.removalInstanceId,
        pid: process.pid,
        identity: { ...getSelfIdentity() },
        at: new Date().toISOString(),
      };
      outcome = Ok(removalId);
      return config;
    });
    return outcome;
  }

  /** Reopen admission after a removal that left the workspace registered (CAS on the marker). */
  private async releasePendingRemoval(workspaceId: string, removalId: string): Promise<void> {
    try {
      await this.config.editConfig((config) => {
        const row = findWorkspaceEntry(config, workspaceId)?.workspace;
        if (row?.pendingRemoval?.removalId === removalId) delete row.pendingRemoval;
        return config;
      });
    } catch (error) {
      // The marker stays: this instance's next removal retakes it, and any removal takes it over
      // once this process has exited. Until then task admissions refuse.
      log.error("Failed to clear the removal marker after an aborted removal", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async removeUnlocked(
    workspaceId: string,
    force = false,
    binding?: RemovalAttemptBinding,
    options?: RemovalCheckoutOptions
  ): Promise<
    Result<void> & {
      warnings?: WorkspaceRemoveWarning[];
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
      leftoverProcesses?: LeftoverProcesses;
    }
  > {
    const result = await this.removeSingleWorkspaceUnlocked(workspaceId, force, binding, options);
    // Both removal entrypoints must discard side chats, but only after the parent is gone.
    // Keep this outside the parent's checkout locks and do not reacquire a task-tree lock:
    // callers may already hold the same tree owner lock for the entire removal cascade.
    if (result.success && this.config.findWorkspace(workspaceId) == null) {
      await this.removeSideChatsOf(workspaceId, true);
    }
    return result;
  }

  /**
   * Folds a removed workspace's timing and usage into its creator's ledgers, after the producers
   * drained and before its session directory goes (see removeSingleWorkspaceUnlocked). The
   * creator is a sub-agent's parent, or the workspace that task(kind: "workspace") created it
   * from. Each rollup reads it again right before it runs, never from the removal's earlier
   * config snapshot: a removal of that creator in another backend (its own locks) may have moved
   * this workspace up meanwhile.
   */
  private async rollUpRemovedWorkspace(
    workspaceId: string,
    metadata: Pick<WorkspaceMetadata, "agentType" | "taskModelString">
  ): Promise<void> {
    try {
      await this.rollUpRemovedTiming(workspaceId);
    } catch (error: unknown) {
      log.error("Failed to roll up child session timing into parent", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
    try {
      await this.rollUpRemovedUsage(workspaceId, metadata);
    } catch (error: unknown) {
      log.error("Failed to roll up child session usage into parent", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private currentRollupCreator(workspaceId: string): string | undefined {
    return rollupCreatorOf(this.config.loadConfigOrDefault(), workspaceId);
  }

  private async rollUpRemovedTiming(workspaceId: string): Promise<void> {
    if (!this.sessionTimingService) return;
    // Flush any last timing write (e.g. from stream-abort) before reading.
    await this.sessionTimingService.waitForIdle(workspaceId);
    const rollupCreatorId = this.currentRollupCreator(workspaceId);
    if (rollupCreatorId) {
      await this.sessionTimingService.rollUpTimingIntoParent(rollupCreatorId, workspaceId);
    }
  }

  private async rollUpRemovedUsage(
    workspaceId: string,
    metadata: Pick<WorkspaceMetadata, "agentType" | "taskModelString">
  ): Promise<void> {
    if (!this.sessionUsageService) return;
    const childUsage = await this.sessionUsageService.getSessionUsage(workspaceId);
    const rollupCreatorId = this.currentRollupCreator(workspaceId);
    if (!rollupCreatorId || !childUsage || Object.keys(childUsage.byModel).length === 0) return;
    const rollup = await this.sessionUsageService.rollUpUsageIntoParent(
      rollupCreatorId,
      workspaceId,
      childUsage.byModel,
      { agentType: metadata.agentType, model: metadata.taskModelString }
    );
    if (rollup.didRollUp) {
      // Live UI update (best-effort): only emit if the creator session is already active.
      this.sessions.get(rollupCreatorId)?.emitChatEvent({
        type: "session-usage-delta",
        workspaceId: rollupCreatorId,
        sourceWorkspaceId: workspaceId,
        byModelDelta: childUsage.byModel,
        timestamp: Date.now(),
      });
    } else if (this.config.findWorkspace(rollupCreatorId) == null) {
      // Refused because the creator went away after the read: this usage is lost.
      log.warn("Removed workspace's usage was not rolled up: its creator is gone", {
        workspaceId,
        rollupCreatorId,
      });
    }
  }

  private async removeSingleWorkspaceUnlocked(
    workspaceId: string,
    force = false,
    binding?: RemovalAttemptBinding,
    options?: RemovalCheckoutOptions
  ): Promise<
    Result<void> & {
      warnings?: WorkspaceRemoveWarning[];
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
      leftoverProcesses?: LeftoverProcesses;
    }
  > {
    if (this.shuttingDown) return Err("Server is shutting down");
    // Only the checkout options reach the runtime.
    const {
      mutationGateHeld,
      acknowledgedUnknownProcessRecords,
      checkLeftoverProcesses,
      ...checkoutOptions
    } = options ?? {};
    const runtimeOptions = Object.keys(checkoutOptions).length > 0 ? checkoutOptions : undefined;
    // Idempotent: if already removing, return success to prevent race conditions
    if (this.removingWorkspaces.has(workspaceId)) {
      return Ok(undefined);
    }
    this.removingWorkspaces.add(workspaceId);
    let timelineClosed = false;
    let removedFromConfig = false;
    // Set when the runtime deletion ran and succeeded; for a devcontainer that confirms its
    // container, which holds the plan, is gone (#5043).
    let containerRemovalConfirmed = false;
    // What a forced removal left behind, returned with its success for the user (#5143).
    let removalWarnings: WorkspaceRemoveWarning[] = [];
    // The processes a sub-agent removal (checkLeftoverProcesses) found still running, or that
    // it could not check.
    let leftoverCheck: { leftoverProcesses?: LeftoverProcesses } = {};
    // Set once this attempt published the durable removal tombstone (sealed
    // sub-agent handover, or the session-dir teardown). If the removal then
    // ends with the workspace STILL REGISTERED — a refused checkout deletion,
    // a later teardown step throwing, deregistration failing — the marker is
    // rolled back in the finally (ownership-checked, r66): left in place it
    // would refuse every later memory access and removal retry of a
    // workspace that still exists. Only a completed deregistration keeps it.
    let tombstonePublished = false;
    // r66: identifies THIS removal attempt in the durable tombstone so the
    // compensating rollback below cannot delete a concurrent backend
    // attempt's marker.
    const removalAttemptId = crypto.randomUUID();
    // Sub-agents: the tombstone was published (with the final shared-memory
    // handover) BEFORE the checkout deletion; an abort between the two rolls
    // it back so the intact workspace stays usable.
    let sealedForRemoval = false;
    // This removal's pendingRemoval marker, once claimed (see claimPendingRemoval).
    let pendingRemovalId: string | undefined;

    // The registered entry is read AFTER the MCP-overrides lock below is held
    // (a sibling backend's rename retargets the lock onto the renamed checkout,
    // and the deletion must address that checkout, not a stale path); this
    // pre-lock view only serves the project-list refresh at the end.
    let persistedWorkspace = this.config.findWorkspace(workspaceId);
    // Startup recovery or a queued dispatch can be one await from starting a stream that the single
    // stopStream() below cannot see, and the entry stays present and unarchived until removal has
    // finished with the runtime. Hold admission for the whole removal: success disposes the session,
    // failure releases the hold so the workspace stays usable.
    const admissionHolds = [
      this.sessions.get(workspaceId),
      this.transientStartupRecoverySessions.get(workspaceId),
    ]
      .filter((session): session is AgentSession => session != null)
      .map((session) => session.holdTurnAdmission());

    // Removal deletes the checkout: hold THIS workspace's MCP-overrides lock
    // like rename does (see rename), so a settings save that verified the
    // checkout's existence cannot have its `mkdir -p` recreate the deleted
    // path and write an orphaned override file while both operations report
    // success. Scoped to this workspace; taken before any disk mutation and
    // released once removal has settled (finally below).
    let releaseOverridesLock: (() => Promise<void>) | undefined;
    let releaseMutationGate: (() => Promise<void>) | undefined;
    // Try to remove from runtime (filesystem)
    try {
      // #4476: refuse while another backend uses the workspace (or its shared sub-agents), before
      // any effect (own activity: see REMOVAL_OWN_ACTIVITY_POLICY). A parent removal already
      // holds the gate of its whole tree (#4477, see remove()).
      if (mutationGateHeld !== true) {
        const gate = await this.acquireStructuralMutationGate(
          workspaceId,
          REMOVAL_OWN_ACTIVITY_POLICY,
          acknowledgedUnknownProcessRecords
        );
        if (!gate.success)
          return {
            ...Err(`Cannot remove workspace: ${gate.error}`),
            backgroundProcesses: gate.backgroundProcesses,
          };
        releaseMutationGate = gate.data;
      }
      // #4914: the marker, the deregistration and other backends' task commits all find the row
      // by id, so persist a legacy id-less row's id first (the read-time migration that workspace
      // listing persists). Refuse if it still has none: the removal could not be fenced.
      if (
        findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId) == null &&
        this.config.findWorkspace(workspaceId) != null
      ) {
        await this.config.getWorkspaceMetadataById(workspaceId);
        if (findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId) == null) {
          return Err(
            "Cannot remove workspace: recording the id of its legacy config entry failed; try again."
          );
        }
      }
      const claim = await this.claimPendingRemoval(workspaceId, binding);
      if (!claim.success) return Err(claim.error);
      pendingRemovalId = claim.data;
      // #4782: after the claim, so a child that another backend commits under this workspace
      // either lands before the marker (seen here; the finally releases the marker) or sees the
      // marker and refuses (TaskService's assertParentAdmitsChild).
      const treeRefusal = this.removalTreeRefusal(workspaceId);
      if (treeRefusal != null) return Err(treeRefusal);
      // If this workspace is mid-init, cancel the fire-and-forget init work (postCreateSetup,
      // sync/checkout, .xum/init hook, etc.) so removal doesn't leave orphaned background work.
      // Only now that nothing above can refuse the removal (#5397): nothing reruns an aborted
      // init, so a refused removal would leave the workspace failed (a deferred checkout half
      // populated).
      const initAbortController = this.initAbortControllers.get(workspaceId);
      if (initAbortController) {
        initAbortController.abort();
        this.initAbortControllers.delete(workspaceId);
      }
      // The init abort above only signals: the init hook (or an SSH background materialization)
      // may still be writing. Wait for its retained settlement before any teardown, as archive
      // does (#4819: a failed delegated creation removes its target right after create()). Only
      // now, with local admission held and the durable marker refusing other backends' new work,
      // so nothing can be admitted during the wait. Never rejects.
      const initSettlement = this.initSettlementPromises.get(workspaceId);
      if (initSettlement != null) {
        await initSettlement;
      }
      // Same point for MCP prompt discoveries: new ones are refused since removingWorkspaces
      // was set, so joining the admitted ones leaves none that could publish servers after
      // the stopServers calls below (#4805).
      await this.operationAdmission.abortAndJoinMcpPromptDiscoveries(workspaceId);
      // r65: keep renewing the removal tombstone's mtime until this removal
      // settles so a foreign backend's startup self-heal cannot mistake a
      // merely SLOW removal (a hung runtime deletion or MCP server close) for
      // crash residue and delete the marker while removal is live — a healed
      // marker would readmit child writes after the final shared-memory
      // handover (sealSubAgentForRemovalUnderMemoryLocks). Held from before the
      // earliest publish point: ticks against a not-yet-published marker are
      // swallowed ENOENTs, as are ticks after a rollback deleted it, and
      // disposal at scope exit (after deregistration or its rollback) is safe
      // since a late renewal of a retained terminal marker is meaningless.
      using _tombstoneLease = startRemovalTombstoneLease(this.config.rootDir, workspaceId);
      // #4967: background cleanup() below refuses new fg→bg migrations and background spawns
      // only while it runs, and the checkout is deleted after it returns. Keep them refused until
      // this removal settles: a failed removal keeps the workspace, which can then background
      // commands again.
      using _admissionSeal = this.backgroundProcessManager.sealAdmissions(workspaceId);
      // Forced removals too (routine task cleanup uses force): proceeding
      // while a stalled writer still owns the lock would let it resume after
      // the deletion and recreate the removed path. The acquisition is
      // bounded (and a crashed holder's lease is reclaimed), so a failure here
      // is retryable rather than a permanent block.
      releaseOverridesLock =
        await this.workspaceMcpOverridesService?.acquireWorkspaceLock(workspaceId);
      // Fresh under the lock (see above).
      persistedWorkspace = this.config.findWorkspace(workspaceId) ?? persistedWorkspace;

      // The captured engine stop joins partial finalization and raw terminal delivery.
      try {
        const stopPromise = this.aiService.stopStream(workspaceId, { abandonPartial: true });
        const stopOutcome = await raceWithAbortAndTimeout(stopPromise, {
          timeoutMs: TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS,
        });
        if (stopOutcome.kind !== "ok") {
          void stopPromise.catch((error: unknown) => {
            log.debug("Timed-out workspace removal stopStream later threw", {
              workspaceId,
              error,
            });
          });
          return Err("Timed out stopping workspace stream; workspace was not removed");
        }
        if (!stopOutcome.value.success) {
          log.debug("Failed to stop stream during workspace removal", {
            workspaceId,
            error: stopOutcome.value.error,
          });
        }
      } catch (error: unknown) {
        log.debug("Failed to stop stream during workspace removal (threw)", { workspaceId, error });
      }

      // Raw terminal listeners may enqueue timing writes; join those before rollup/removal.
      await this.sessionTimingService?.waitForIdle(workspaceId);
      await this.waitForPatchJobsOf(workspaceId);
      const sessionDir = path.join(this.config.sessionsDir, workspaceId);

      let parentWorkspaceId: string | null = null;
      // Memory owner resolved while the workspace was still fully registered
      // (metadata path); reused for the destructive step below.
      let verifiedSharedMemoryOwnerId: string | null = null;
      let childTaskModelString: string | undefined;
      let childTaskThinkingLevel: ThinkingLevel | undefined;

      // Shared workspace memory (sub-agents write into their task-tree
      // owner's store): pin the owner on surviving descendants FIRST — their
      // parent chain is about to lose this node — verified by reading the
      // config back (belt and braces; a failed save rejects, #4444). A topology-only
      // edit from the persisted config, so it runs whether or not this
      // workspace's metadata can still be built (the phantom-cleanup path
      // below removes the config entry all the same, and a child left with a
      // dangling parent and no pin would silently fall back to a private
      // notebook). Failing to pin aborts the removal unless forced. The
      // owner is resolved from a STRICT config read: a lenient read of an
      // unreadable or malformed config.json yields an empty topology, which
      // would name this workspace its own owner and silently skip both the
      // pinning and the shared-memory handover below — a destructive
      // decision taken from fallback state. Strict, the failure lands in
      // this catch: a non-forced removal aborts (retryable), a forced one
      // proceeds with the loss logged.
      let sharedMemoryOwnerId = workspaceId;
      try {
        sharedMemoryOwnerId = resolveWorkspaceMemoryOwnerId(
          this.config.loadConfigOrDefault({ throwOnError: true }),
          workspaceId
        );
        verifiedSharedMemoryOwnerId = sharedMemoryOwnerId;
        if (sharedMemoryOwnerId !== workspaceId) {
          let pinnedOwners = new Map<string, string>();
          await this.config.editConfig((cfg) => {
            pinnedOwners = pinDescendantWorkspaceMemoryOwners(cfg, workspaceId);
            return cfg;
          });
          const persisted = this.config.loadConfigOrDefault();
          for (const [id, owner] of pinnedOwners) {
            const entry = findWorkspaceEntry(persisted, id);
            if (entry?.workspace.memoryOwnerWorkspaceId !== owner) {
              throw new Error(`memory owner pin for descendant ${id} did not persist`);
            }
          }
        }
      } catch (error) {
        if (!force) {
          return Err(
            `Failed to pin the shared memory owner on this sub-agent's descendants (${getErrorMessage(error)}); the workspace was left intact — retry the removal, or force it`
          );
        }
        log.warn("Forced removal: could not pin the shared memory owner on descendants", {
          workspaceId,
          sharedMemoryOwnerId,
          error: getErrorMessage(error),
        });
      }

      // Every removal path, with or without metadata: a process that outlives the removal
      // (setsid, tmux) keeps no bridge.
      this.xumToolBridge.revokeWorkspace(workspaceId);
      const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
      if (metadataResult.success) {
        const metadata = metadataResult.data;
        const configSnapshot = this.config.loadConfigOrDefault();

        const persistedWorkspacePath = persistedWorkspace?.workspacePath;

        // Tasks spawned with isolation: "none" share their parent workspace's checkout (their
        // persisted path points at it). Physically deleting that directory would destroy the
        // parent's working tree, so skip runtime deletion and only remove config/session state.
        // Runtime deletion is keyed on the task's unique name today (a safe no-op), but guard
        // explicitly so this stays correct if runtime deletion ever resolves the persisted path.
        const taskSharesParentCheckout =
          findWorkspaceEntry(configSnapshot, workspaceId)?.workspace.taskIsolation === "none";

        // Inverse direction: this workspace's checkout may be shared by live isolation: "none"
        // descendants (their persisted path points at it). Deleting it would yank the cwd out
        // from under their started streams, so preserve the directory and only clean up this
        // workspace's config/session state. Reported/interrupted shared tasks don't block
        // deletion, and neither do "queued" ones: dequeue requires the parent config entry
        // regardless of isolation, so a queued child of a removed parent fails fast at launch
        // ("Queued task parent not found") exactly like a queued forked task — preserving its
        // checkout would only leak the directory.
        const activeSharedTaskStatuses = new Set(["starting", "running", "awaiting_report"]);
        const checkoutSharedByActiveTask =
          persistedWorkspacePath != null &&
          Array.from(configSnapshot.projects.values()).some((project) =>
            project.workspaces.some(
              (ws) =>
                ws.id !== workspaceId &&
                ws.taskIsolation === "none" &&
                ws.path === persistedWorkspacePath &&
                activeSharedTaskStatuses.has(ws.taskStatus ?? "")
            )
          );

        parentWorkspaceId = metadata.parentWorkspaceId ?? null;
        childTaskModelString = metadata.taskModelString;
        childTaskThinkingLevel = coerceThinkingLevel(metadata.taskThinkingLevel);

        // Cancel and drain the background producers BEFORE any disk
        // mutation below: a draining producer records headless usage as it
        // settles, so the usage rollup below must read its snapshot only
        // after the drains (spend landing later is lost — the child is
        // deleted with no second rollup).
        // Trade-off: a force=false deletion failure below keeps the
        // workspace but its producers were already drained. That loss is
        // recoverable (refork). The calls are idempotent; they run again
        // later for the phantom-metadata path.
        // Dream/harvest consolidation is another producer (r60): its runs
        // ride only a hard timeout, so removal must abort them explicitly or
        // a detached run could mutate memory and journal into the deleted
        // session directory. Cancel BEFORE drainPendingUsageWrites so
        // residual wedged runs it hands to the usage-write registry get that
        // drain's bounded second chance.
        await this.memoryConsolidationService?.cancelInFlightConsolidation(workspaceId);
        await drainPendingUsageWrites(workspaceId);
        await this.statusPageAgentCanceller.cancelInFlightPass(workspaceId);

        // Shared workspace memory, BEFORE any destructive step — so a failure
        // leaves a fully intact, retryable workspace: fold this workspace's
        // pre-sharing private notebook into the owner's store (the owner pin
        // on surviving descendants was applied above). A second, delta pass
        // runs under the removal locks below so a note that lands in between
        // is captured too; that late pass only has the few notes written
        // since this one, keeping the fallible work at the point of no return
        // minimal.
        if (sharedMemoryOwnerId !== workspaceId) {
          try {
            // A pre-sharing build kept this child's notebook in its OWN
            // session dir (<sessionsDir>/<child>/memory); access-time adoption
            // may never have run for a child removed right after the upgrade,
            // and the deletion below would take those notes with it.
            await this.sharedWorkspaceMemoryStore?.adoptLegacyPrivateStoreForRemoval(
              workspaceId,
              sharedMemoryOwnerId
            );
          } catch (error) {
            if (!force) {
              return Err(
                `Failed to hand this sub-agent's shared workspace memory over to its owner (${getErrorMessage(error)}); the workspace was left intact — retry the removal`
              );
            }
            log.warn("Forced removal: shared-memory handover to the owner failed", {
              workspaceId,
              sharedMemoryOwnerId,
              error: getErrorMessage(error),
            });
          }
          // Final handover + tombstone under the removal locks, BEFORE the
          // checkout is deleted (sealSubAgentForRemovalUnderMemoryLocks): a
          // late legacy note the owner store cannot take must abort while the
          // checkout still exists, and once sealed no backend can add
          // another (they honor the tombstone at their commit points), so the
          // session-dir deletion after runtime deletion has nothing fallible
          // left. `force` accepts the loss of notes the handover cannot place.
          await sealSubAgentForRemovalUnderMemoryLocks({
            rootDir: this.config.rootDir,
            sessionDir,
            workspaceId,
            attemptId: removalAttemptId,
            sharedWorkspaceMemorySessionDir: path.join(
              this.config.sessionsDir,
              sharedMemoryOwnerId
            ),
            beforeTombstone: () =>
              this.lockedSharedMemoryHandover(workspaceId, sharedMemoryOwnerId, force),
            locks: this.historyService.locks,
          });
          sealedForRemoval = true;
          tombstonePublished = true;
        }

        // #4478: stop this process's users of the checkout BEFORE deleting it. MCP servers,
        // terminals and background processes run with their cwd inside the checkout; stopping them
        // only after the deletion (the later calls below, kept for the metadata-less path) left
        // them running in a deleted tree. Same trade-off as the producer drains above: a
        // force=false deletion that fails below keeps the workspace with these already stopped,
        // which is recoverable (MCP servers restart on demand), unlike a process outliving its
        // checkout.
        await this.mcpServerManager?.stopServers(workspaceId);
        this.terminalService?.closeWorkspaceSessions(workspaceId);
        // Bounded (#5477): a throw fails the removal before the deletion below.
        leftoverCheck = await this.stopTasksAndListLeftoverProcesses({
          workspaceId,
          checkLeftoverProcesses,
          metadata,
          workspacePath: persistedWorkspacePath,
        });

        if (isMultiProject(metadata)) {
          const projects = getProjects(metadata);
          const deleteErrors: string[] = [];
          const projectRemovals: Array<{
            project: (typeof projects)[number];
            runtime: ReturnType<typeof createRuntime>;
            trusted: boolean;
          }> = [];

          for (const project of projects) {
            try {
              const runtime = createRuntime(metadata.runtimeConfig, {
                projectPath: project.projectPath,
                workspaceName: metadata.name,
                workspacePath: persistedWorkspacePath
                  ? getWorkspacePathHintForProject(
                      {
                        workspaceId,
                        workspaceName: metadata.name,
                        workspacePath: persistedWorkspacePath,
                        runtimeConfig: metadata.runtimeConfig,
                        projectPath: metadata.projectPath,
                        projectName: metadata.projectName,
                        projects: metadata.projects,
                      },
                      project.projectPath
                    )
                  : undefined,
              });
              const trusted =
                configSnapshot.projects.get(stripTrailingSlashes(project.projectPath))?.trusted ??
                false;
              projectRemovals.push({ project, runtime, trusted });
            } catch (error: unknown) {
              deleteErrors.push(`[${project.projectName}] ${getErrorMessage(error)}`);
            }
          }

          if (deleteErrors.length > 0 && !force) {
            return Err(
              `Failed to delete multi-project workspace from disk: ${deleteErrors.join("; ")}`
            );
          }

          const requiresWorktreeDeletePreflight =
            !force &&
            (metadata.runtimeConfig.type === "worktree" ||
              (metadata.runtimeConfig.type === "local" && hasSrcBaseDir(metadata.runtimeConfig)));
          if (requiresWorktreeDeletePreflight) {
            const preflightErrors: string[] = [];

            for (const projectRemoval of projectRemovals) {
              const preflightRuntime = projectRemoval.runtime as typeof projectRemoval.runtime & {
                canDeleteWorkspaceWithoutForce?: (
                  projectPath: string,
                  workspaceName: string,
                  trusted?: boolean
                ) => Promise<{ success: true } | { success: false; error: string }>;
              };

              try {
                if (typeof preflightRuntime.canDeleteWorkspaceWithoutForce !== "function") {
                  preflightErrors.push(
                    `[${projectRemoval.project.projectName}] Worktree delete preflight is unavailable for runtime type ${metadata.runtimeConfig.type}`
                  );
                  continue;
                }

                // Preflight every worktree before mutating disk so force=false cannot partially
                // delete earlier projects when a later worktree still needs force.
                const preflightResult = await preflightRuntime.canDeleteWorkspaceWithoutForce(
                  projectRemoval.project.projectPath,
                  metadata.name,
                  projectRemoval.trusted
                );
                if (!preflightResult.success) {
                  preflightErrors.push(
                    `[${projectRemoval.project.projectName}] ${preflightResult.error}`
                  );
                }
              } catch (error: unknown) {
                preflightErrors.push(
                  `[${projectRemoval.project.projectName}] ${getErrorMessage(error)}`
                );
              }
            }

            if (preflightErrors.length > 0) {
              return Err(
                `Failed to delete multi-project workspace from disk: ${preflightErrors.join("; ")}`
              );
            }
          }

          await runProjectLifecycleHook({
            hook: "delete",
            workspaceId,
            workspacePath: persistedWorkspacePath,
            metadata,
            config: this.config,
            secretsStore: this.secretsStore,
          });

          for (const projectRemoval of projectRemovals) {
            try {
              const deleteResult = await projectRemoval.runtime.deleteWorkspace(
                projectRemoval.project.projectPath,
                metadata.name,
                force,
                undefined,
                projectRemoval.trusted,
                runtimeOptions
              );

              if (!deleteResult.success) {
                deleteErrors.push(
                  `[${projectRemoval.project.projectName}] ${
                    deleteResult.error ?? "Failed to delete workspace from disk"
                  }`
                );
              }
            } catch (error: unknown) {
              deleteErrors.push(
                `[${projectRemoval.project.projectName}] ${getErrorMessage(error)}`
              );
            }
          }

          if (deleteErrors.length > 0 && !force) {
            return Err(
              `Failed to delete multi-project workspace from disk: ${deleteErrors.join("; ")}`
            );
          }

          const containerManager = new ContainerManager(
            getSrcBaseDir(metadata.runtimeConfig) ?? this.config.srcDir
          );
          try {
            await containerManager.removeContainer(metadata.name);
          } catch (error: unknown) {
            deleteErrors.push(`[container] ${getErrorMessage(error)}`);
          }

          if (deleteErrors.length > 0) {
            if (!force) {
              return Err(
                `Failed to delete multi-project workspace from disk: ${deleteErrors.join("; ")}`
              );
            }
            log.error(
              `Failed to fully delete multi-project workspace from disk, but force=true. Removing from config. Errors: ${deleteErrors.join("; ")}`
            );
            // The row goes away with the checkouts possibly still on disk: return that as a warning
            // too, so a caller never reports the workspace as deleted (task_remove force).
            removalWarnings = [
              {
                kind: "leftover",
                description: `Part of this workspace could not be deleted (${deleteErrors.join("; ")}) and may still exist; remove it manually.`,
              },
            ];
          }
        } else if (metadata.kind === "scratch") {
          if (
            persistedWorkspacePath == null ||
            !this.isManagedScratchWorkdir(persistedWorkspacePath)
          ) {
            return Err(
              "Refusing to delete scratch workspace outside the managed scratch directory"
            );
          }

          const resolvedScratchPath = path.resolve(persistedWorkspacePath);
          const hasOtherScratchReference = Array.from(configSnapshot.projects.values()).some(
            (project) =>
              project.workspaces.some(
                (workspace) =>
                  workspace.id !== workspaceId &&
                  workspace.kind === "scratch" &&
                  path.resolve(workspace.path) === resolvedScratchPath
              )
          );
          if (!hasOtherScratchReference) {
            if (
              this.scratchWorkdirOwnedByWorkspace(
                configSnapshot,
                metadata,
                path.basename(resolvedScratchPath)
              )
            ) {
              await fsPromises.rm(persistedWorkspacePath, { recursive: true, force: true });
            } else {
              // Skip instead of failing: config cleanup still proceeds, and the
              // startup orphan sweep reclaims the dir once nothing references it.
              log.warn(
                "Skipping scratch workdir deletion: basename matches neither the workspace nor its task ancestors",
                { workspaceId, workspacePath: persistedWorkspacePath }
              );
            }
          }
        } else if (taskSharesParentCheckout) {
          // Shared checkout (isolation: "none"): do not touch the filesystem — the directory
          // belongs to the parent workspace. Config/session cleanup below still runs.
          log.debug("Skipping runtime deletion for shared-workspace task", {
            workspaceId,
            workspacePath: persistedWorkspacePath,
          });
        } else if (checkoutSharedByActiveTask) {
          // This checkout is the live cwd of one or more isolation: "none" descendants. Removing
          // the workspace from config/sessions is fine, but deleting the directory would break
          // those running/queued tasks mid-flight.
          log.warn("Skipping runtime deletion: checkout is shared by an active sub-agent task", {
            workspaceId,
            workspacePath: persistedWorkspacePath,
          });
        } else {
          const projectPath = metadata.projectPath;
          const runtime = createRuntime(metadata.runtimeConfig, {
            projectPath,
            workspaceName: metadata.name,
            workspacePath: persistedWorkspacePath,
          });

          // Delete workspace from runtime first - if this fails with force=false, we abort
          // and keep workspace in config so user can retry. This prevents orphaned directories.
          const trusted =
            configSnapshot.projects.get(stripTrailingSlashes(projectPath))?.trusted ?? false;
          await runProjectLifecycleHook({
            hook: "delete",
            workspaceId,
            workspacePath: persistedWorkspacePath,
            metadata,
            config: this.config,
            secretsStore: this.secretsStore,
          });
          const deleteResult = await runtime.deleteWorkspace(
            projectPath,
            metadata.name, // use branch name
            force,
            undefined, // abortSignal
            trusted,
            runtimeOptions
          );

          // A devcontainer's delete succeeds only once its container is gone (#5126, #5124).
          containerRemovalConfirmed = deleteResult.success;
          leftoverCheck = leftoverCheckAfterDelete(
            leftoverCheck,
            metadata.runtimeConfig,
            deleteResult.success
          );
          if (!deleteResult.success) {
            // If force is true, we continue to remove from config even if fs removal failed
            if (!force) {
              return Err(deleteResult.error ?? "Failed to delete workspace from disk");
            }
            log.error(
              `Failed to delete workspace from disk, but force=true. Removing from config. Error: ${deleteResult.error}`
            );
            const checkoutPath = runtime.getWorkspacePath(projectPath, metadata.name);
            removalWarnings = forcedDeleteFailureWarnings({
              workspaceId,
              deleteResult,
              checkoutPath,
              planContainer:
                runtime instanceof DevcontainerRuntime ? containerLabel(checkoutPath) : undefined,
            });
          }

          // Note: Coder workspace deletion is handled by CoderSSHRuntime.deleteWorkspace()
        }

        // Roll accumulated child timing/usage into the parent only AFTER runtime deletion is
        // committed (every force=false early return is behind us) and BEFORE the session
        // directory (session-timing.json / session-usage.json) is deleted below. rolledUpFrom
        // is a one-shot idempotency guard: rolling up before a failed non-forced deletion left
        // the child usable, and its post-failure spend was permanently skipped by the eventual
        // successful removal. Crash-safety is preserved: a crash between deletion and these
        // rollups keeps config + session files, and retrying removal re-runs deletion (a no-op
        // for an already-missing checkout) before rolling up, so drained spend is not lost.
        // Both producer drains above already ran, so the snapshots read here are complete.
        await this.rollUpRemovedWorkspace(workspaceId, metadata);

        // #5174: mark an SSH row migrated before the session directory, which holds the
        // migration lock, goes and before the plan is deleted below, so no migration (in this or
        // a sibling backend) can copy a legacy plan back in afterwards. Migrate first: a removal
        // that aborts after this point still has its plan in the scoped path.
        await this.markRemotePlanMigratedForRemoval(workspaceId, metadata);
      } else {
        log.error(`Could not find metadata for workspace ${workspaceId}, creating phantom cleanup`);
        leftoverCheck = leftoverCheckWithoutRuntime(checkLeftoverProcesses);
      }

      // Avoid leaking init waiters/logs after workspace deletion.
      // Must happen before deleting the session directory so queued init-status writes don't
      // recreate ~/.xum/sessions/<workspaceId>/ after removal.
      //
      // Intentionally deferred until we're committed to removal: if runtime deletion fails with
      // force=false we return early and keep init state intact so init-end can refresh metadata.
      this.initStateManager.clearInMemoryState(workspaceId);

      // Dispose the session before deleting its directory: disposal aborts the active stream, and
      // the resulting stream-abort event would otherwise be recorded on the timeline after the
      // delete, recreating the session directory for a workspace the user removed.
      await this.disposeSession(workspaceId);

      // Same for in-flight dream/harvest consolidation (r60): abort + drain
      // before the session directory disappears (idempotent; normally
      // already cancelled before the usage rollup above).
      await this.memoryConsolidationService?.cancelInFlightConsolidation(workspaceId);

      // Drain side-channel usage writes BEFORE deleting the session directory:
      // a late write could otherwise recreate the directory after removal,
      // leaving an orphaned session. Normally already drained before the usage
      // rollup above (idempotent); this covers the phantom-metadata path,
      // which skips that block.
      await drainPendingUsageWrites(workspaceId);
      // A status page agent pass writes status.html and session usage; abort it too.
      await this.statusPageAgentCanceller.cancelInFlightPass(workspaceId);

      // Plugin hook mounts live under their own scope keys; unregister their
      // spine middleware and drop their runtimes. Never throws.
      await agentPluginHookService.disposeWorkspace(workspaceId);
      await codexPluginHookService.disposeWorkspace(workspaceId);
      try {
        await this.timelineRecorder.closeWorkspace(workspaceId);
        timelineClosed = true;
      } catch (error: unknown) {
        log.warn("Failed to close the timeline before workspace removal", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }

      await this.bashMonitorPersistence.drainBashMonitorPersistence(workspaceId);
      await this.bashMonitorHistoryLocks.withLock(workspaceId, () =>
        this.bashMonitorWakeReconciler.dispose(workspaceId)
      );

      // Remove session data
      try {
        if (parentWorkspaceId) {
          try {
            const parentSessionDir = path.join(this.config.sessionsDir, parentWorkspaceId);
            await archiveChildSessionArtifactsIntoParentSessionDir({
              parentWorkspaceId,
              parentSessionDir,
              childWorkspaceId: workspaceId,
              childSessionDir: sessionDir,
              childTaskModelString,
              childTaskThinkingLevel,
              locks: this.historyService.locks,
            });
          } catch (error: unknown) {
            log.error("Failed to roll up child session artifacts into parent", {
              workspaceId,
              parentWorkspaceId,
              error: getErrorMessage(error),
            });
          }
        }

        // r61: serialized with the memory target mutation locks and preceded
        // by a durable removal tombstone (see workspaceRemoval.ts) — a memory
        // write stalled inside its commit either lands before this deletion
        // (and is deleted with the directory) or observes the tombstone under
        // its own lock and refuses, so a late write can never recreate the
        // directory. Fail-closed on a wedged writer: the catch below keeps
        // the directory as a recoverable orphan instead of deleting it out
        // from under a live commit.
        // A sub-agent's workspace notes live in its task-tree owner's store:
        // hold that store's lock too, so a child mutation admitted under the
        // owner key cannot commit after this tombstone. The workspace is
        // still registered here, so its parent chain resolves.
        const memoryOwnerId =
          verifiedSharedMemoryOwnerId ??
          resolveWorkspaceMemoryOwnerId(this.config.loadConfigOrDefault(), workspaceId);
        const ownerSessionDir =
          memoryOwnerId === workspaceId
            ? undefined
            : path.join(this.config.sessionsDir, memoryOwnerId);
        await removeSessionDirUnderMemoryLocks({
          rootDir: this.config.rootDir,
          sessionDir,
          workspaceId,
          attemptId: removalAttemptId,
          sharedWorkspaceMemorySessionDir: ownerSessionDir,
          tombstoneSealed: sealedForRemoval,
          // Sealed above (metadata path): handover done and tombstone
          // published under these locks already. Otherwise (phantom,
          // metadata-less path) the handover runs here, inside the locks
          // and right before the tombstone. Throws → removal aborts,
          // session intact.
          beforeTombstone:
            ownerSessionDir === undefined || sealedForRemoval
              ? undefined
              : () => this.lockedSharedMemoryHandover(workspaceId, memoryOwnerId, force),
          locks: this.historyService.locks,
        });
        tombstonePublished = true;
      } catch (error) {
        // r63: without a durable tombstone the retained orphan stays
        // writable by foreign backends forever — abort the removal (the
        // workspace stays registered and retryable) instead of proceeding
        // to deregistration below.
        if (
          error instanceof TombstoneNotDurableError ||
          error instanceof SharedMemoryRemovalAbortedError
        ) {
          // No durable tombstone was published (the locked handover or the
          // tombstone write itself failed): the workspace stays registered
          // with its session directory intact, so the consolidation teardown
          // gate is lifted again in the finally like any pre-commit abort.
          throw error;
        }
        // Orphan path (r62): the directory was retained but the tombstone
        // is durable, and deregistration proceeds below.
        tombstonePublished = true;
        log.error(`Failed to remove session directory for ${workspaceId}:`, error);
      }
      // The on-disk devtools.jsonl died with the session directory above; also drop any
      // in-memory DevTools state so stale runs cannot outlive the workspace.
      try {
        await this.devToolsService?.removeWorkspaceData(workspaceId);
      } catch (error) {
        log.debug("Failed to drop DevTools state after workspace removal", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }

      // Stop MCP servers for this workspace
      if (this.mcpServerManager) {
        await this.mcpServerManager.stopServers(workspaceId);
      }

      this.terminalService?.closeWorkspaceSessions(workspaceId);
      await this.releaseExternalAppUseLeases(workspaceId);
      await this.closeDesktopSessionBestEffort(workspaceId, "remove");

      // Capture managed roots before the config entry disappears: a worktree
      // under a custom/legacy srcBaseDir cannot be reconstructed afterwards,
      // which would leave its folder entry in the .code-workspace file forever.
      // Best-effort: removal must proceed even when the capture fails.
      let removedMetadata: FrontendWorkspaceMetadata | undefined;
      let removedWorkspaceRoots: Map<string, string[]> | undefined;
      try {
        removedMetadata = (await this.config.getAllWorkspaceMetadata()).find(
          (m) => m.id === workspaceId
        );
        removedWorkspaceRoots = removedMetadata
          ? managedRootsByProject(removedMetadata)
          : undefined;
      } catch (error) {
        log.debug("Failed to capture removed workspace roots for .code-workspace sync", {
          workspaceId,
          error,
        });
      }

      // #5019: delete the plan files after every step that can refuse the removal (the checkout
      // deletion and the session teardown above) and BEFORE deregistration frees the name: fork()
      // refuses a registered name, so no fork (in this or another backend) can copy a plan to this
      // path until the row is gone. If deregistration then fails, the workspace stays registered
      // without its plan, like its already deleted session. Without captured metadata there is no
      // path to derive.
      if (removedMetadata)
        await this.deletePlanFilesOfRemovedWorkspace(
          workspaceId,
          removedMetadata,
          containerRemovalConfirmed
        );
      if (removedMetadata)
        await this.deleteRuntimeScratchOfRemovedWorkspace(workspaceId, removedMetadata);

      // Remove from config. The workspaces it created move up to its creator in the same write.
      let movedWorkspaceIds: string[];
      try {
        movedWorkspaceIds = await (pendingRemovalId != null
          ? this.config.removeWorkspace(workspaceId, { removalId: pendingRemovalId })
          : this.config.removeWorkspace(workspaceId));
      } catch (error) {
        // r62: the session directory and its durable removal tombstone are
        // already committed above. If deregistration fails here (e.g. the
        // config lock timed out), the workspace would survive REGISTERED but
        // permanently tombstoned — every memory mutation refused forever.
        // Un-tombstone so the surviving workspace stays usable (its missing
        // session state self-heals on demand) and removal can be retried.
        // In-process consolidation stays cancelled until restart, matching
        // the drained-producers tradeoff documented above. Ownership-checked
        // (r66): only delete the marker while it still carries THIS
        // attempt's ID and the workspace is still registered — a concurrent
        // backend's removal may have republished or completed with it.
        try {
          await rollbackRemovalTombstoneIfOwned({
            rootDir: this.config.rootDir,
            sessionDir,
            workspaceId,
            attemptId: removalAttemptId,
            workspaceStillRegistered: () => this.config.findWorkspace(workspaceId) != null,
            locks: this.historyService.locks,
          });
        } catch (rollbackError) {
          // r63: a failed rollback must not be silent — the workspace
          // would stay registered but refused every mutation across
          // restarts. The startup self-heal
          // (healRemovalTombstonesForRegisteredWorkspaces) reclaims this
          // exact residue once the tombstone ages past its guard window.
          log.error(
            "Failed to roll back the removal tombstone after config deregistration failed; " +
              "the startup self-heal will reclaim it",
            { workspaceId, rollbackError }
          );
        }
        this.bashMonitorWakeReconciler.revive(workspaceId);
        throw error;
      }
      removedFromConfig = true;
      this.naming.releaseAutoTitle(workspaceId);
      this.agentTaskIntegration?.noteWorkspaceRemoved(workspaceId);
      // Only once the workspace is deregistered (and its session, with the
      // transcript, gone) are the retryable harvest records truly
      // unrecoverable; an aborted removal must leave them retryable.
      // Best-effort: the removal is committed, so a sidecar failure here
      // must not turn it into an error (the metadata event below still fires).
      try {
        await this.memoryConsolidationService?.finalizeHarvestsForRemoval(workspaceId);
      } catch (error) {
        log.warn("Failed to finalize harvest records after workspace removal", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }

      // Deregistration succeeded: drop the workspace's activity/status entry
      // so extensionMetadata.json stays bounded (stale entries were
      // historically never pruned and grew monotonically, issue #3959).
      await this.discardExtensionMetadataEntry(workspaceId);

      if (removedMetadata || persistedWorkspace) {
        await this.syncCodeWorkspaceFiles(
          removedMetadata ?? {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            projectPath: persistedWorkspace!.projectPath,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            projects: persistedWorkspace!.projects,
          },
          removedWorkspaceRoots
        );
      }

      this.emit("metadata", {
        workspaceId,
        metadata: null,
        ...(parentWorkspaceId ? { removedParentWorkspaceId: parentWorkspaceId } : {}),
      });
      await this.publishMovedWorkspaces(movedWorkspaceIds);

      return {
        ...Ok(undefined),
        ...(removalWarnings.length > 0 ? { warnings: removalWarnings } : {}),
        ...leftoverCheck,
      };
    } catch (error) {
      // An abort before the workspace left the config leaves it usable, so undo the timeline close:
      // otherwise every later event for it would be dropped for the rest of the process.
      if (timelineClosed && !removedFromConfig) {
        this.timelineRecorder.reopenWorkspace(workspaceId);
      }
      const message = getErrorMessage(error);
      return Err(`Failed to remove workspace: ${message}`);
    } finally {
      if (!removedFromConfig) {
        // The workspace is still registered (a refused checkout deletion, a
        // teardown step that threw, deregistration that failed): lift this
        // attempt's tombstone again (ownership-checked, r66) so it stays
        // usable, and the consolidation teardown gate with it.
        if (tombstonePublished) {
          try {
            await rollbackRemovalTombstoneIfOwned({
              rootDir: this.config.rootDir,
              sessionDir: path.join(this.config.sessionsDir, workspaceId),
              workspaceId,
              attemptId: removalAttemptId,
              workspaceStillRegistered: () => this.config.findWorkspace(workspaceId) != null,
              locks: this.historyService.locks,
            });
          } catch (rollbackError) {
            log.error(
              "Failed to roll back the removal tombstone after an aborted removal; " +
                "the startup self-heal will reclaim it",
              { workspaceId, rollbackError }
            );
          }
        }
        this.memoryConsolidationService?.releaseRemovalCancellation(workspaceId);
        if (pendingRemovalId != null) {
          await this.releasePendingRemoval(workspaceId, pendingRemovalId);
        }
      }
      if (releaseOverridesLock !== undefined) {
        try {
          await releaseOverridesLock();
        } catch (error) {
          log.debug("Failed to release the MCP overrides lock after workspace removal", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      }
      await releaseMutationGate?.().catch((error: unknown) => {
        log.warn("Failed to release the mutation gate after workspace removal", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
      for (const hold of admissionHolds) {
        hold[Symbol.dispose]();
      }
      this.removingWorkspaces.delete(workspaceId);
      this.retireRemovalInstanceIfIdle();
    }
  }

  /** See the call in remove(). Best effort: a failure is logged and the removal goes on. */
  private async markRemotePlanMigratedForRemoval(
    workspaceId: string,
    metadata: WorkspaceMetadata
  ): Promise<void> {
    const runtimeConfig = metadata.runtimeConfig;
    if (
      !isSSHRuntime(runtimeConfig) ||
      // Deleted with the Coder workspace Xum created: no host left, and no plan deletion below.
      (runtimeConfig.coder != null && runtimeConfig.coder.existingWorkspace !== true) ||
      this.config.isRemotePlanMigrated(workspaceId)
    ) {
      return;
    }
    const owner = { ...metadata, id: workspaceId };
    try {
      // Resolving the location runs the migration.
      await this.resolvePlanLocation(owner, createRuntimeForWorkspace(metadata));
    } catch (error) {
      log.warn("Failed to migrate the plan of a removed workspace", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
    try {
      await markRemotePlanMigratedForDeletion(this.config, owner, this.historyService.locks);
    } catch (error) {
      log.warn("Failed to mark the plan of a removed workspace migrated", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Delete a removed SSH workspace's runtime scratch dir ($XUM_SCRATCH_DIR on the remote host;
   * runtimeScratchDir.ts). Only removal deletes it: archive keeps it, like the host session dir.
   * Other runtimes need nothing here: local/worktree scratch is in the session dir deleted
   * above, a devcontainer mounts that same host dir, Docker's lives in the removed container, and
   * a Coder workspace that Xum created is deleted with its scratch. Best-effort and bounded by
   * the exec timeout: an unreachable host leaves an orphan dir, never a failed removal.
   */
  private async deleteRuntimeScratchOfRemovedWorkspace(
    workspaceId: string,
    metadata: FrontendWorkspaceMetadata
  ): Promise<void> {
    const runtimeConfig = metadata.runtimeConfig;
    if (!isSSHRuntime(runtimeConfig)) return;
    if (runtimeConfig.coder != null && runtimeConfig.coder.existingWorkspace !== true) return;
    try {
      const deleted = await removeRuntimeScratchDir(
        createRuntimeForWorkspace(metadata),
        workspaceId
      );
      if (!deleted) {
        log.warn("Could not delete the runtime scratch dir of a removed workspace", {
          workspaceId,
        });
      }
    } catch (error) {
      log.warn("Could not delete the runtime scratch dir of a removed workspace", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Delete a removed workspace's plan files (#5019): plan paths key on project and workspace
   * name, so a plan left behind is inherited by the next workspace that takes the name. Runs past
   * every refusal point of the removal, so it is best-effort: a failure (for example an
   * unreachable SSH host, which deletePlanFiles reports as a typed error) is logged and the orphan
   * stays.
   */
  private async deletePlanFilesOfRemovedWorkspace(
    workspaceId: string,
    metadata: FrontendWorkspaceMetadata,
    containerRemovalConfirmed: boolean
  ): Promise<void> {
    const runtimeConfig = metadata.runtimeConfig;
    // Skipped where the plan is not at a path this process can safely delete: Docker keeps it in
    // the container the removal deleted; a Coder workspace that Xum created is deleted with the
    // workspace, and an exec would reach for a host that is gone. A devcontainer keeps it inside
    // its container: skipped only once the removal confirmed that container gone (#5043).
    // Otherwise (a forced removal that could not remove it, or a task that shares its parent's
    // container) the container survives with the plan, and a later workspace at this path would
    // reconnect to it, so the plan is deleted in there, never at the same host path (#4775).
    if (
      isDockerRuntime(runtimeConfig) ||
      (isDevcontainerRuntime(runtimeConfig) && containerRemovalConfirmed) ||
      (isSSHRuntime(runtimeConfig) &&
        runtimeConfig.coder != null &&
        runtimeConfig.coder.existingWorkspace !== true)
    ) {
      return;
    }
    try {
      // A devcontainer's plan is in its own container (Docker returned above): nothing shares it.
      const sharedWith = isDevcontainerRuntime(runtimeConfig)
        ? undefined
        : findWorkspaceSharingPlanPath(await this.readPlanSharingRegistry(), workspaceId, metadata);
      if (sharedWith) {
        log.info("Keeping the removed workspace's plan path: another workspace shares it", {
          workspaceId,
          sharedWith: sharedWith.id,
        });
        return;
      }
      const deleted = await this.deletePlanFilesOfMetadata(workspaceId, metadata);
      if (!deleted.success) {
        log.warn("Failed to delete the plan files of a removed workspace", {
          workspaceId,
          errorType: deleted.error.type,
          error: deleted.error.message,
        });
      }
    } catch (error) {
      log.warn("Failed to delete the plan files of a removed workspace", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * A shut-down instance with no removal or fenced archive in flight writes no more markers: drop
   * it from the live set so a marker it left behind can be taken over by another service in this
   * process. A fenced archive keeps it live until its marker is gone (#4928).
   */
  private retireRemovalInstanceIfIdle(): void {
    if (
      this.shuttingDown &&
      this.removingWorkspaces.size === 0 &&
      this.fencedArchivesInFlight === 0
    ) {
      retireLifecycleMarkerOwner(this.removalInstanceId);
    }
  }

  /**
   * Best-effort .code-workspace reconcile for every project involved in a
   * workspace lifecycle change (multi-project workspaces touch several).
   * syncProjectCodeWorkspace never throws, so lifecycle ops cannot fail here.
   */
  private async syncCodeWorkspaceFiles(
    workspace: {
      projectPath: string;
      projects?: ReadonlyArray<{ projectPath: string }>;
      subProjectPath?: string;
    },
    extraManagedRootDirsByProject?: ReadonlyMap<string, string[]>
  ): Promise<void> {
    const involvedPaths = new Set([
      workspace.projectPath,
      // A registered sub-project's file lists workspaces assigned to it even
      // though they live in the parent's bucket.
      ...(workspace.subProjectPath != null ? [workspace.subProjectPath] : []),
      ...(workspace.projects ?? []).map((ref) => ref.projectPath),
    ]);
    for (const involvedPath of involvedPaths) {
      await syncProjectCodeWorkspace(this.config, involvedPath, {
        // Extras are scoped per project so one project's file never gains
        // removal rights under another project's root.
        extraManagedRootDirs: extraManagedRootDirsByProject?.get(
          stripTrailingSlashes(involvedPath)
        ),
      });
    }
  }

  private enrichFrontendMetadata(metadata: FrontendWorkspaceMetadata): FrontendWorkspaceMetadata {
    const isInitializing =
      this.initStateManager.getInitState(metadata.id)?.status === "running" || undefined;
    return {
      ...metadata,
      isRemoving: this.removingWorkspaces.has(metadata.id) || undefined,
      isInitializing,
    };
  }

  private isMultiProjectWorkspacesExperimentEnabled(): boolean {
    return (
      this.experimentsService?.isExperimentEnabled(EXPERIMENT_IDS.MULTI_PROJECT_WORKSPACES) ?? false
    );
  }

  private shouldExposeWorkspaceMetadata(
    metadata: WorkspaceMetadata | FrontendWorkspaceMetadata
  ): boolean {
    return this.isMultiProjectWorkspacesExperimentEnabled() || !isMultiProject(metadata);
  }

  private filterVisibleWorkspaceMetadata<T extends WorkspaceMetadata | FrontendWorkspaceMetadata>(
    workspaces: readonly T[]
  ): T[] {
    if (this.isMultiProjectWorkspacesExperimentEnabled()) {
      return [...workspaces];
    }

    // Keep persisted _multi config intact and hide it only at workspace-facing service boundaries.
    return workspaces.filter((workspace) => this.shouldExposeWorkspaceMetadata(workspace));
  }

  private enrichMaybeFrontendMetadata(
    metadata: FrontendWorkspaceMetadata | null
  ): FrontendWorkspaceMetadata | null {
    if (!metadata) {
      return null;
    }
    return this.enrichFrontendMetadata(metadata);
  }

  async list(
    archived: "all" | "active" | "archived" = "all"
  ): Promise<FrontendWorkspaceMetadata[]> {
    try {
      const workspaces = await this.config.getAllWorkspaceMetadata({ archived });
      return this.filterVisibleWorkspaceMetadata(workspaces).map((workspace) =>
        this.enrichFrontendMetadata(workspace)
      );
    } catch (error) {
      log.error("Failed to list workspaces:", error);
      return [];
    }
  }

  async listByArchivedStatus(archived: boolean): Promise<FrontendWorkspaceMetadata[]> {
    return this.list(archived ? "archived" : "active");
  }

  // Devcontainer Docker labels are keyed by the exact host worktree path from startup, so stop/status
  // APIs must prefer the persisted config path and only fall back to canonical reconstruction if the
  // config entry is missing.
  private async getDevcontainerHostWorkspacePath(workspaceId: string): Promise<string> {
    const workspace = this.config.findWorkspace(workspaceId);
    if (workspace) {
      return workspace.workspacePath;
    }

    const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
    if (!metadataResult.success) {
      throw new Error(metadataResult.error);
    }

    const metadata = metadataResult.data;
    const hostRuntime = new WorktreeRuntime(this.config.srcDir, {
      projectPath: metadata.projectPath,
      workspaceName: metadata.name,
    });
    return hostRuntime.getWorkspacePath(metadata.projectPath, metadata.name);
  }

  /**
   * Get devcontainer info for deep link generation.
   * Returns null if not a devcontainer workspace or container is not running.
   *
   * This queries Docker for the container name (on-demand discovery) and
   * calls ensureReady to get the container workspace path.
   */
  async getDevcontainerInfo(workspaceId: string): Promise<{
    containerName: string;
    containerWorkspacePath: string;
    hostWorkspacePath: string;
  } | null> {
    const metadata = await this.getInfo(workspaceId);
    if (metadata?.runtimeConfig?.type !== "devcontainer") {
      return null;
    }

    const workspace = this.config.findWorkspace(workspaceId);
    if (!workspace) {
      return null;
    }

    const runtimeConfig = metadata.runtimeConfig;
    const runtime = createRuntime(runtimeConfig, {
      projectPath: metadata.projectPath,
      workspaceName: metadata.name,
      workspacePath: workspace.workspacePath,
    });

    const hostWorkspacePath = workspace.workspacePath;

    // Query Docker for container name (on-demand discovery)
    const containerName = await getDevcontainerContainerName(hostWorkspacePath);
    if (!containerName) {
      return null; // Container not running
    }

    // Get container workspace path via ensureReady (idempotent if already running)
    const readyResult = await runtime.ensureReady();
    if (!readyResult.ready) {
      return null;
    }

    // Access the cached remoteWorkspaceFolder from DevcontainerRuntime
    const devRuntime = runtime as DevcontainerRuntime;
    const containerWorkspacePath = devRuntime.getRemoteWorkspaceFolder();
    if (!containerWorkspacePath) {
      return null;
    }

    return { containerName, containerWorkspacePath, hostWorkspacePath };
  }
  /**
   * The error for a workspace missing from config. A failed config load hides every
   * workspace, so report that cause instead of "Workspace not found" (#5757).
   */
  private workspaceNotFoundError(): string {
    return this.config.getConfigLoadError() ?? "Workspace not found";
  }

  async getInfo(workspaceId: string): Promise<FrontendWorkspaceMetadata | null> {
    const found = await this.config.findWorkspaceMetadata(workspaceId);
    if (found && !this.shouldExposeWorkspaceMetadata(found)) {
      return null;
    }
    return this.enrichMaybeFrontendMetadata(found);
  }

  private resolveHeartbeatWorkspaceEntry(
    workspaceId: string,
    methodName:
      | "getHeartbeatSettings"
      | "setHeartbeatSettings"
      | "unsetHeartbeatSettings"
      | "setUnrelatedWorkspaceConsent"
      | "setMessagingTag"
      | "setAgentMessageDispatchMode"
      | "executeHeartbeat"
  ): Result<HeartbeatWorkspaceConfigEntry, string> {
    const normalizedWorkspaceId = workspaceId.trim();
    assert(normalizedWorkspaceId.length > 0, `${methodName} requires a non-empty workspaceId`);

    const found = this.config.findWorkspace(normalizedWorkspaceId);
    if (!found) {
      return Err(this.workspaceNotFoundError());
    }

    const config = this.config.loadConfigOrDefault();
    const projectConfig = config.projects.get(found.projectPath);
    if (!projectConfig) {
      return Err(`Project not found: ${found.projectPath}`);
    }

    const workspaceEntry =
      projectConfig.workspaces.find((workspace) => workspace.id === normalizedWorkspaceId) ??
      // Legacy entries without a stable ID only, as in findFreshWorkspaceEntry: an entry at this
      // path with another ID is a replacement workspace, not this one.
      projectConfig.workspaces.find(
        (workspace) => workspace.path === found.workspacePath && !workspace.id
      );
    if (!workspaceEntry) {
      return Err(this.workspaceNotFoundError());
    }

    return Ok({
      normalizedWorkspaceId,
      projectPath: found.projectPath,
      workspacePath: found.workspacePath,
      config,
      workspaceEntry,
    });
  }

  /**
   * Re-resolve a workspace entry from a FRESH config snapshot inside an editConfig
   * transform. Mutating a pre-read snapshot entry and persisting that snapshot was a
   * lost-update race: a stale full-config write racing removeWorkspace() resurrected
   * the removed entry as a permanent sidebar ghost. All config mutations must re-find
   * their target entry here (or equivalent) inside the serialized transform.
   */
  private findFreshWorkspaceEntry(
    config: ProjectsConfig,
    target: { projectPath: string; workspaceId: string; workspacePath: string }
  ): Workspace | undefined {
    const projectConfig = config.projects.get(target.projectPath);
    return (
      projectConfig?.workspaces.find((workspace) => workspace.id === target.workspaceId) ??
      // Path fallback is for legacy entries that predate stable IDs only. A path match
      // that carries a DIFFERENT id is a replacement workspace (paths are reusable after
      // deletion) — treat the original entry as gone rather than leaking the stale
      // settings write into the fresh workspace.
      projectConfig?.workspaces.find(
        (workspace) => workspace.path === target.workspacePath && !workspace.id
      )
    );
  }

  /**
   * By default the result carries the effective interval (the override or the global default),
   * which the heartbeat tool reports. The settings dialog passes `resolveDefaultInterval: false`
   * to get the saved shape, where an absent intervalMs means "use the global default" (#5692).
   */
  getHeartbeatSettings(
    workspaceId: string,
    options?: { resolveDefaultInterval?: boolean }
  ): WorkspaceHeartbeatSettings | null {
    const resolved = this.resolveHeartbeatWorkspaceEntry(workspaceId, "getHeartbeatSettings");
    if (!resolved.success) {
      return null;
    }

    const settings = normalizeHeartbeatSettings(resolved.data.workspaceEntry.heartbeat);
    if (settings == null || options?.resolveDefaultInterval === false) {
      return settings;
    }
    return withEffectiveHeartbeatInterval(
      settings,
      this.getHeartbeatDefaultIntervalMsFromConfig(resolved.data.config)
    );
  }

  private getHeartbeatDefaultIntervalMsFromConfig(config: ProjectsConfig): number {
    const intervalMs = config.heartbeatDefaultIntervalMs ?? HEARTBEAT_DEFAULT_INTERVAL_MS;
    assert(
      Number.isInteger(intervalMs) &&
        intervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
        intervalMs <= HEARTBEAT_MAX_INTERVAL_MS,
      "Configured heartbeat default interval must be within supported bounds"
    );
    return intervalMs;
  }

  /**
   * Whether this workspace's heartbeat is unset or disabled now.
   * HeartbeatService checks eligibility before its dispatcher's awaits, and a busy firing then
   * waits in the session queue for a tool or turn boundary, so the heartbeat can be turned off
   * before its turn starts. Reads config, not process memory, so a change made by another backend
   * counts too. Only on/off is checked: other settings edits are tracked in #5516 and #5519.
   * An unreadable config reads as off: the firing then starts nothing, and the next slot retries.
   */
  private isHeartbeatOff(workspaceId: string): boolean {
    const resolved = this.resolveHeartbeatWorkspaceEntry(workspaceId, "executeHeartbeat");
    return !resolved.success || resolved.data.workspaceEntry.heartbeat?.enabled !== true;
  }

  /**
   * Drop a heartbeat queued behind a busy turn once the heartbeat is turned off: the model can
   * unset its own heartbeat mid-turn, and a tool-end heartbeat would otherwise soft-stop that turn
   * at its next tool boundary only to be refused at the drain. The queue mutation re-runs the
   * session's goal-advancement wake path (G4), so a goal continuation the heartbeat displaced is
   * requested again. Called right after the config commit.
   */
  private dropQueuedHeartbeat(workspaceId: string): void {
    const session = this.sessions.get(workspaceId);
    if (session == null) return;
    try {
      if (
        session.dropQueuedMessageWithOnlyDedupeKey(
          HEARTBEAT_QUEUE_DEDUPE_KEY,
          "Queued heartbeat dropped: the heartbeat was turned off."
        )
      ) {
        log.info("Dropped queued heartbeat: the heartbeat was turned off", { workspaceId });
        this.recordHeartbeatSkip(workspaceId, "heartbeat_disabled");
      }
    } catch (error) {
      // A session disposed meanwhile has no queue left to drain.
      log.debug("Could not drop queued heartbeat", { workspaceId, error: getErrorMessage(error) });
    }
  }

  async unsetHeartbeatSettings(workspaceId: string): Promise<Result<void, string>> {
    try {
      const resolved = this.resolveHeartbeatWorkspaceEntry(workspaceId, "unsetHeartbeatSettings");
      if (!resolved.success) {
        return Err(resolved.error);
      }

      const { normalizedWorkspaceId, projectPath, workspacePath } = resolved.data;
      if (!resolved.data.workspaceEntry.heartbeat) {
        return Ok(undefined);
      }

      // Mutate inside the serialized editConfig transform, re-finding the entry from
      // fresh config (see findFreshWorkspaceEntry). Entry gone meanwhile means the
      // workspace was removed concurrently — unset is then trivially satisfied.
      let removedHeartbeat = false;
      await this.config.editConfig((freshConfig) => {
        const entry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (entry?.heartbeat) {
          delete entry.heartbeat;
          removedHeartbeat = true;
        }
        return freshConfig;
      });
      if (!removedHeartbeat) {
        return Ok(undefined);
      }
      this.dropQueuedHeartbeat(normalizedWorkspaceId);

      const interactionTimestamp = Date.now();
      await this.updateRecencyTimestamp(normalizedWorkspaceId, interactionTimestamp);
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      this.timelineRecorder.record(normalizedWorkspaceId, {
        kind: "heartbeat.configured",
        source: { system: "heartbeat" },
        status: "completed",
        data: { digest: HEARTBEAT_REMOVED_SUMMARY },
      });

      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to unset heartbeat settings: ${message}`);
    }
  }

  /**
   * Recipient consent for unrelated (cross-tree) workspaces to discover this workspace and send it
   * untrusted agent messages. Persisted as an opaque revocation GENERATION, never a credential:
   * off deletes the field; off→on mints a fresh `crypto.randomUUID()`; an already-on workspace
   * keeps its value so a repeat enable is not a revocation. Messaging enforcement (TaskService)
   * captures the generation at admission and treats a changed or absent value as stale, which is
   * why every off→on transition must produce a new value. The returned Ok means the change is
   * committed to config AND published on the metadata channel; the UI must not flip its switch
   * before that ack. Application-level only: any same-UID process with config access can edit
   * this field, so it is an opt-in, not an isolation boundary. Recency is deliberately not bumped
   * (a settings toggle should not reorder the sidebar) and no timeline row is recorded.
   */
  async setUnrelatedWorkspaceConsent(
    workspaceId: string,
    enabled: boolean
  ): Promise<Result<void, string>> {
    try {
      assert(typeof enabled === "boolean", "setUnrelatedWorkspaceConsent requires a boolean");
      const resolved = this.resolveHeartbeatWorkspaceEntry(
        workspaceId,
        "setUnrelatedWorkspaceConsent"
      );
      if (!resolved.success) {
        return Err(resolved.error);
      }

      const { normalizedWorkspaceId, projectPath, workspacePath } = resolved.data;
      // Mutate inside the serialized editConfig transform against the FRESH entry (see
      // findFreshWorkspaceEntry): a stale snapshot write could resurrect a removed workspace.
      let outcome: Result<void, string> = Err(this.workspaceNotFoundError());
      await this.config.editConfig((freshConfig) => {
        const entry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (!entry) {
          outcome = Err(this.workspaceNotFoundError());
          return freshConfig;
        }
        outcome = Ok(undefined);
        // An explicit choice (either value) supersedes a still-pending creation default, even
        // one another backend sharing this root is about to grant (#4446).
        delete entry.unrelatedWorkspaceConsentPending;
        if (!enabled) {
          // Absent is the only "off" representation on disk. A malformed value already reads
          // as off, but it is scrubbed here so the entry does not carry junk indefinitely.
          delete entry.unrelatedWorkspaceConsent;
          return freshConfig;
        }
        if (getValidUnrelatedWorkspaceConsent(entry.unrelatedWorkspaceConsent) != null) {
          // Already on: keep the generation (a repeat enable is not a revocation).
          return freshConfig;
        }
        // Off (or malformed) → on: a NEW generation, so nothing admitted under an earlier
        // consent can be revived by re-enabling.
        entry.unrelatedWorkspaceConsent = mintUnrelatedWorkspaceConsent();
        return freshConfig;
      });
      if (!outcome.success) {
        return Err(outcome.error);
      }
      // Publish after EVERY successful write, including on-disk no-ops. The write above is
      // committed before this runs, so metadata readers never observe a generation that is
      // not yet durable; and if publication throws (the Err below), the retry with the same
      // value is a no-op on disk but is exactly what gets the authoritative state to the UI.
      // Gating on "changed" would leave the switch stale forever after one failed publish.
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to update unrelated workspace consent: ${getErrorMessage(error)}`);
    }
  }

  /**
   * User-only messaging tag for a root chat: chats sharing a tag may message each other
   * (TaskService resolves that relation). Only user API clients call this — no agent tool may
   * set a tag, and it is never routed through the generic `tags` map. `null`/empty clears the
   * tag (absent is the only untagged representation); an invalid tag is rejected before any
   * write. Side chats and sub-agent children are refused: tagging is root-chat only. This
   * never mints or changes unrelated-workspace consent. Like the consent switch, Ok means
   * committed to config AND published on the metadata channel; recency is not bumped.
   */
  async setMessagingTag(workspaceId: string, tag: string | null): Promise<Result<void, string>> {
    try {
      const resolved = this.resolveHeartbeatWorkspaceEntry(workspaceId, "setMessagingTag");
      if (!resolved.success) {
        return Err(resolved.error);
      }
      const { normalizedWorkspaceId, projectPath, workspacePath, workspaceEntry } = resolved.data;
      // Root-only, then validate before any write: an invalid tag must not persist or publish.
      const tagValue = messagingTagWriteValue(workspaceEntry, tag);
      if (!tagValue.success) {
        return Err(tagValue.error);
      }
      const normalizedTag = tagValue.data;

      // Mutate inside the serialized editConfig transform against the FRESH entry (see
      // findFreshWorkspaceEntry): a stale snapshot write could resurrect a removed workspace.
      let outcome: Result<void, string> = Err(this.workspaceNotFoundError());
      await this.config.editConfig((freshConfig) => {
        const entry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (!entry) {
          outcome = Err(this.workspaceNotFoundError());
          return freshConfig;
        }
        // Re-check on the fresh entry: it may have become a child/side chat since resolution.
        const freshRefusal = messagingTagRootRefusal(entry);
        if (freshRefusal != null) {
          outcome = Err(freshRefusal);
          return freshConfig;
        }
        outcome = Ok(undefined);
        applyMessagingTag(entry, normalizedTag);
        return freshConfig;
      });
      if (!outcome.success) {
        return Err(outcome.error);
      }
      // Publish after every successful write, including no-ops (same reason as consent above):
      // Ok means committed AND published, so clients observe the tag once this acks.
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to update messaging tag: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Recipient-side delivery preference for agent messages that arrive while this workspace is
   * busy (TaskService.sendAgentTreeMessage reads it at admission). "tool-end" is the default and
   * is stored as an absent field; only "turn-end" is persisted. Like the consent switch, Ok means
   * committed AND republished, so the UI only moves after the ack; recency is not bumped.
   */
  async setAgentMessageDispatchMode(
    workspaceId: string,
    mode: AgentMessageDispatchMode
  ): Promise<Result<void, string>> {
    try {
      assert(
        mode === "tool-end" || mode === "turn-end",
        "setAgentMessageDispatchMode requires a known mode"
      );
      const resolved = this.resolveHeartbeatWorkspaceEntry(
        workspaceId,
        "setAgentMessageDispatchMode"
      );
      if (!resolved.success) {
        return Err(resolved.error);
      }

      const { normalizedWorkspaceId, projectPath, workspacePath } = resolved.data;
      let outcome: Result<void, string> = Err(this.workspaceNotFoundError());
      await this.config.editConfig((freshConfig) => {
        const entry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (!entry) {
          return freshConfig;
        }
        outcome = Ok(undefined);
        if (mode === "tool-end") {
          delete entry.agentMessageDispatchMode;
        } else {
          entry.agentMessageDispatchMode = mode;
        }
        return freshConfig;
      });
      if (!outcome.success) {
        return Err(outcome.error);
      }
      // editConfig rejects when the save fails (#4444); this re-read is belt and braces against a
      // write another writer replaced. editConfig leaves no cached snapshot, so it reads the file.
      const persisted = this.findFreshWorkspaceEntry(this.config.loadConfigOrDefault(), {
        projectPath,
        workspaceId: normalizedWorkspaceId,
        workspacePath,
      });
      if (
        (getValidAgentMessageDispatchMode(persisted?.agentMessageDispatchMode) ?? "tool-end") !==
        mode
      ) {
        return Err("Failed to save agent message delivery: the config write did not persist.");
      }
      // Publish after every successful write, including no-ops (same reason as consent above).
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to update agent message delivery: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Opts a newly created root workspace in to unrelated messaging. Callers run this only once
   * the registration is complete, i.e. after registration-time plugin-override sanitization:
   * consent makes the entry discoverable (task_list scope:"instance" reads config directly) and
   * wakeable by other task trees, and an agent request during the sanitization window would
   * activate the stale plugin enable that sanitization exists to prune. Fails closed: if the
   * edit throws or does not persist, the workspace simply stays off. Returns the persisted
   * generation, if any.
   */
  private async grantCreationUnrelatedWorkspaceConsent(
    projectPath: string,
    workspaceId: string,
    workspacePath: string
  ): Promise<string | undefined> {
    let granted: string | undefined;
    try {
      await this.config.editConfig((freshConfig) => {
        const entry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId,
          workspacePath,
        });
        // Only while the registration's pending mark survives: an explicit toggle cleared it.
        // Report that choice as it stands (an opt-in from another backend stays on). A row being
        // removed never gets the default: drop the mark instead.
        if (entry?.unrelatedWorkspaceConsentPending === true && entry.pendingRemoval != null) {
          delete entry.unrelatedWorkspaceConsentPending;
        }
        if (entry?.unrelatedWorkspaceConsentPending !== true) {
          granted = getValidUnrelatedWorkspaceConsent(entry?.unrelatedWorkspaceConsent);
          return freshConfig;
        }
        delete entry.unrelatedWorkspaceConsentPending;
        granted =
          getValidUnrelatedWorkspaceConsent(entry.unrelatedWorkspaceConsent) ??
          mintUnrelatedWorkspaceConsent();
        entry.unrelatedWorkspaceConsent = granted;
        return freshConfig;
      });
    } catch (error) {
      log.warn("Failed to grant default unrelated-workspace consent; leaving it off", {
        workspaceId,
        error: getErrorMessage(error),
      });
      return undefined;
    }
    if (granted == null) {
      return undefined;
    }
    // editConfig rejects when the save fails (#4444); this re-read is belt and braces against a
    // write another writer replaced. Report only what discovery and admission will actually read.
    const persisted = getValidUnrelatedWorkspaceConsent(
      findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
        .unrelatedWorkspaceConsent
    );
    if (persisted !== granted) {
      log.warn("Default unrelated-workspace consent did not persist; leaving it off", {
        workspaceId,
      });
      return undefined;
    }
    return persisted;
  }

  /**
   * Default consent for an announced creation whose setup is done: a deferred checkout once
   * materializeDeferredCheckout populated and sanitized it, or a delegated target when its
   * creating turn settles (#4453). Applies only while the row's pending mark survives (an explicit
   * toggle clears it), and publishes the metadata since the workspace is already announced.
   */
  async grantPendingDefaultUnrelatedWorkspaceConsent(workspaceId: string): Promise<void> {
    try {
      const found = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
      // No early return on a missing mark: the grant then reports the consent as it stands, so an
      // opt-in another backend made meanwhile is still published to this backend's UI.
      if (found == null) {
        return;
      }
      const granted = await this.grantCreationUnrelatedWorkspaceConsent(
        found.projectPath,
        workspaceId,
        found.workspace.path
      );
      if (granted != null) {
        await this.emitCurrentWorkspaceMetadata(workspaceId);
      }
    } catch (error) {
      // Never throws: it runs inside the deferred checkout's init settlement, which must go on
      // to run the init hook. The grant itself is durable; publication is best-effort and the
      // next metadata refresh shows it.
      log.warn("Failed to publish default unrelated-workspace consent", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * A creation that failed, was cancelled or was removed never gets its default: drop the row's
   * pending mark (a no-op once the grant consumed it). Never throws: it runs in init and
   * workspace-turn settlements.
   */
  async clearPendingDefaultUnrelatedConsent(workspaceId: string): Promise<void> {
    if (
      findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
        .unrelatedWorkspaceConsentPending !== true
    ) {
      return;
    }
    try {
      await this.config.editConfig((freshConfig) => {
        const entry = findWorkspaceEntry(freshConfig, workspaceId)?.workspace;
        if (entry) delete entry.unrelatedWorkspaceConsentPending;
        return freshConfig;
      });
    } catch (error) {
      log.warn("Failed to clear pending default unrelated-workspace consent", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Drop a delegated target's creation mark once its handle record persisted (#4983). Hygiene
   * only: the record file is what the startup resolver trusts. Only this handle's unconfirmed
   * mark is dropped; a flag the resolver set stays for the user. Never throws.
   */
  async clearDelegatedCreationMark(workspaceId: string, handleId: string): Promise<void> {
    const isUnconfirmedMark = (entry: Workspace | undefined) =>
      entry?.delegatedCreation?.handleId === handleId &&
      entry.delegatedCreation.interruptedAt == null;
    if (
      !isUnconfirmedMark(
        findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
      )
    ) {
      return;
    }
    try {
      await this.config.editConfig((freshConfig) => {
        const entry = findWorkspaceEntry(freshConfig, workspaceId)?.workspace;
        if (entry != null && isUnconfirmedMark(entry)) delete entry.delegatedCreation;
        return freshConfig;
      });
    } catch (error) {
      log.warn("Failed to clear a delegated creation mark", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Flag a delegated target whose creator died before its handle record persisted (#4983). The
   * startup resolver calls this under the handle's live-owner lock, after it proved there is no
   * record. Nothing is removed: the user decides. Compare-and-set, so a row that is gone, pending
   * removal, or bound to another handle is left as it is. Returns whether it flagged the row.
   */
  async markDelegatedCreationInterrupted(workspaceId: string, handleId: string): Promise<boolean> {
    let flagged = false;
    await this.config.editConfig((freshConfig) => {
      const entry = findWorkspaceEntry(freshConfig, workspaceId)?.workspace;
      const mark = entry?.delegatedCreation;
      if (
        entry == null ||
        mark?.handleId !== handleId ||
        mark.interruptedAt != null ||
        entry.pendingRemoval != null
      ) {
        return freshConfig;
      }
      entry.delegatedCreation = { ...mark, interruptedAt: new Date().toISOString() };
      flagged = true;
      return freshConfig;
    });
    if (flagged) {
      // Published from the last known checkout state: a fresh probe could stall the startup pass
      // on a hung mount (#4983), and a renderer that loaded before the flag still needs it (#5189).
      try {
        const metadata = await this.config.getWorkspaceMetadataById(workspaceId, {
          probeCheckouts: "last-known",
        });
        // A row that list snapshots hide must not reach the renderer through this update either.
        if (metadata == null || this.shouldExposeWorkspaceMetadata(metadata)) {
          await this.emitCurrentWorkspaceMetadataBatch([workspaceId], metadata ? [metadata] : []);
        }
      } catch (error) {
        log.warn("Failed to publish an interrupted delegated creation flag", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }
    }
    return flagged;
  }

  /**
   * The user keeps a flagged delegated target as an ordinary workspace (#4983): drop its mark.
   * Only a flagged mark is dropped, so no client can erase the binding of a creation that is
   * still in progress. Idempotent.
   */
  async keepInterruptedDelegatedWorkspace(workspaceId: string): Promise<Result<void>> {
    if (findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId) == null) {
      return Err(this.workspaceNotFoundError());
    }
    try {
      await this.config.editConfig((freshConfig) => {
        const entry = findWorkspaceEntry(freshConfig, workspaceId)?.workspace;
        if (entry?.delegatedCreation?.interruptedAt != null) {
          delete entry.delegatedCreation;
          // Without the mark no later startup trusts the row's tags, so a pending consent default
          // the resolver failed to clear would never be cleared: drop it in the same write.
          delete entry.unrelatedWorkspaceConsentPending;
        }
        return freshConfig;
      });
    } catch (error) {
      return Err(`Failed to keep workspace: ${getErrorMessage(error)}`);
    }
    // Published even when the mark was already gone (#5199): another backend may have kept it, or
    // an earlier publish failed, and a retry must still clear this renderer's banner.
    try {
      await this.emitCurrentWorkspaceMetadata(workspaceId);
    } catch (error) {
      // The mark is gone either way; the next metadata load shows it.
      log.warn("Failed to publish a kept delegated workspace", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
    return Ok(undefined);
  }

  async setHeartbeatSettings(
    workspaceId: string,
    settings: WorkspaceHeartbeatSettingsUpdate
  ): Promise<Result<WorkspaceHeartbeatSettings, string>> {
    try {
      assert(
        settings != null && typeof settings === "object",
        "setHeartbeatSettings requires settings"
      );

      const hasEnabledUpdate = Object.prototype.hasOwnProperty.call(settings, "enabled");
      assert(
        !hasEnabledUpdate || typeof settings.enabled === "boolean",
        "Heartbeat enabled flag must be a boolean when provided"
      );
      const hasIntervalUpdate = Object.prototype.hasOwnProperty.call(settings, "intervalMs");
      assert(
        !hasIntervalUpdate || settings.intervalMs == null || Number.isInteger(settings.intervalMs),
        "Heartbeat interval must be an integer when provided"
      );
      assert(
        !hasIntervalUpdate ||
          settings.intervalMs == null ||
          (settings.intervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
            settings.intervalMs <= HEARTBEAT_MAX_INTERVAL_MS),
        `Heartbeat interval must be between ${HEARTBEAT_MIN_INTERVAL_MS} and ${HEARTBEAT_MAX_INTERVAL_MS} ms`
      );
      const hasMessageUpdate = Object.prototype.hasOwnProperty.call(settings, "message");
      assert(
        !hasMessageUpdate || settings.message == null || typeof settings.message === "string",
        "Heartbeat message must be a string when provided"
      );
      const hasContextModeUpdate = Object.prototype.hasOwnProperty.call(settings, "contextMode");
      assert(
        !hasContextModeUpdate ||
          settings.contextMode == null ||
          isHeartbeatContextMode(settings.contextMode),
        "Heartbeat context mode must be a supported value when provided"
      );
      const hasTriggerUpdate = Object.prototype.hasOwnProperty.call(settings, "trigger");
      assert(
        !hasTriggerUpdate || settings.trigger == null || isHeartbeatTrigger(settings.trigger),
        "Heartbeat trigger must be a supported value when provided"
      );
      const hasWhenBusyUpdate = Object.prototype.hasOwnProperty.call(settings, "whenBusy");
      assert(
        !hasWhenBusyUpdate || settings.whenBusy == null || isHeartbeatWhenBusy(settings.whenBusy),
        "Heartbeat whenBusy must be a supported value when provided"
      );

      const resolved = this.resolveHeartbeatWorkspaceEntry(workspaceId, "setHeartbeatSettings");
      if (!resolved.success) {
        return Err(resolved.error);
      }

      const { normalizedWorkspaceId, projectPath, workspacePath } = resolved.data;
      const interactionTimestamp = Date.now();
      // Merge with the FRESH entry inside the serialized editConfig transform (not the
      // pre-read snapshot): merging against a stale entry could silently drop a concurrent
      // heartbeat edit, and persisting the stale snapshot could resurrect concurrently
      // removed workspaces (lost-update race). Entry gone meanwhile → Err.
      let mergeResult: Result<{ settings: WorkspaceHeartbeatSettings; changed: boolean }, string> =
        Err(this.workspaceNotFoundError());
      await this.config.editConfig((freshConfig) => {
        const workspaceEntry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (!workspaceEntry) {
          mergeResult = Err(this.workspaceNotFoundError());
          return freshConfig;
        }

        const defaultIntervalMs = this.getHeartbeatDefaultIntervalMsFromConfig(freshConfig);
        const currentSettings = normalizeHeartbeatSettings(workspaceEntry.heartbeat);
        const nextMessage = hasMessageUpdate
          ? sanitizeHeartbeatMessage(settings.message)
          : currentSettings?.message;
        // trigger/whenBusy mirror the `message` pattern (not `contextMode`): a present key with
        // null clears back to unset, an absent key preserves, and unset is never materialized
        // into config so read-time defaulting stays intact (see resolveHeartbeatSchedulePolicy).
        const nextTrigger = hasTriggerUpdate
          ? (settings.trigger ?? undefined)
          : currentSettings?.trigger;
        const nextWhenBusy = hasWhenBusyUpdate
          ? (settings.whenBusy ?? undefined)
          : currentSettings?.whenBusy;
        const nextEnabled = hasEnabledUpdate
          ? // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
            settings.enabled!
          : (currentSettings?.enabled ?? true);
        // Sparse like trigger/whenBusy: absent follows the global default at read time, so a
        // later global change applies too (#5692). Null clears; an absent key preserves.
        const nextIntervalMs = hasIntervalUpdate
          ? (settings.intervalMs ?? undefined)
          : currentSettings?.intervalMs;
        // HeartbeatService never fires for sub-agent workspaces, so an enabled schedule there
        // would look active without ever running.
        if (nextEnabled && workspaceEntry.parentWorkspaceId != null) {
          mergeResult = Err("Heartbeats are not available for sub-agent workspaces");
          return freshConfig;
        }
        // Server-managed cadence-edit stamp: fixed-interval restart anchoring uses
        // max(last persisted firing, scheduleUpdatedAt), so a heartbeat fired under the
        // previous schedule cannot bypass this edit (HeartbeatService's
        // deriveInitialIntervalNextEligibleAt). Only cadence-affecting fields count —
        // resolved trigger, not raw, so an explicit no-op like null→"idle" does not
        // re-anchor (mirroring ensureTrackedWorkspace's live re-anchor conditions).
        const cadenceChanged =
          currentSettings?.enabled !== nextEnabled ||
          (currentSettings != null &&
            (currentSettings.intervalMs ?? defaultIntervalMs) !==
              (nextIntervalMs ?? defaultIntervalMs)) ||
          resolveHeartbeatSchedulePolicy(currentSettings ?? undefined).trigger !==
            resolveHeartbeatSchedulePolicy({ trigger: nextTrigger, whenBusy: nextWhenBusy })
              .trigger;
        const nextScheduleUpdatedAt = cadenceChanged
          ? interactionTimestamp
          : currentSettings?.scheduleUpdatedAt;
        // Keep the interval on disk even when disabled so re-enabling restores the user's choice.
        const nextSettings: WorkspaceHeartbeatSettings = {
          enabled: nextEnabled,
          ...(nextIntervalMs != null ? { intervalMs: nextIntervalMs } : {}),
          contextMode: hasContextModeUpdate
            ? sanitizeHeartbeatContextMode(settings.contextMode)
            : (currentSettings?.contextMode ?? HEARTBEAT_DEFAULT_CONTEXT_MODE),
          ...(nextMessage != null ? { message: nextMessage } : {}),
          ...(nextTrigger != null ? { trigger: nextTrigger } : {}),
          ...(nextWhenBusy != null ? { whenBusy: nextWhenBusy } : {}),
          ...(nextScheduleUpdatedAt != null ? { scheduleUpdatedAt: nextScheduleUpdatedAt } : {}),
        };

        const changed =
          workspaceEntry.heartbeat?.enabled !== nextSettings.enabled ||
          workspaceEntry.heartbeat?.intervalMs !== nextSettings.intervalMs ||
          workspaceEntry.heartbeat?.message !== nextSettings.message ||
          sanitizeHeartbeatContextMode(workspaceEntry.heartbeat?.contextMode) !==
            nextSettings.contextMode ||
          (workspaceEntry.heartbeat?.trigger ?? undefined) !== nextSettings.trigger ||
          (workspaceEntry.heartbeat?.whenBusy ?? undefined) !== nextSettings.whenBusy;
        // Persist the sparse shape. Callers (the heartbeat tool, the timeline) get the
        // effective interval.
        const effectiveSettings = withEffectiveHeartbeatInterval(nextSettings, defaultIntervalMs);
        if (!changed) {
          mergeResult = Ok({ settings: effectiveSettings, changed: false });
          return freshConfig;
        }

        workspaceEntry.heartbeat = nextSettings;
        mergeResult = Ok({ settings: effectiveSettings, changed: true });
        return freshConfig;
      });

      if (!mergeResult.success) {
        return Err(mergeResult.error);
      }
      if (!mergeResult.data.changed) {
        return Ok(mergeResult.data.settings);
      }
      if (mergeResult.data.settings.enabled !== true) {
        this.dropQueuedHeartbeat(normalizedWorkspaceId);
      }

      // Changing heartbeat settings is a real user interaction. Persist that recency before
      // emitting metadata so restarts preserve the post-config-change first-fire deadline
      // instead of rebuilding from an older completed turn.
      await this.updateRecencyTimestamp(normalizedWorkspaceId, interactionTimestamp);
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      // Recorded here rather than in the heartbeat tool so sidebar edits are on the record too.
      this.timelineRecorder.record(normalizedWorkspaceId, {
        kind: "heartbeat.configured",
        source: { system: "heartbeat" },
        status: "completed",
        data: { digest: summarizeHeartbeatSettings(mergeResult.data.settings) },
      });

      return Ok(mergeResult.data.settings);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to set heartbeat settings: ${message}`);
    }
  }

  /**
   * Read the per-workspace goal-defaults override.
   *
   * Returns `null` when this workspace has no override (callers should fall
   * back to `appConfig.goalDefaults`). The override is *sparse*: each field
   * is independently nullable so a workspace can pin (e.g.) a custom budget
   * without also overriding the turn cap.
   */
  getWorkspaceGoalDefaults(workspaceId: string): WorkspaceGoalDefaultsOverride | null {
    const normalizedWorkspaceId = workspaceId.trim();
    assert(
      normalizedWorkspaceId.length > 0,
      "getWorkspaceGoalDefaults requires a non-empty workspaceId"
    );

    const found = this.config.findWorkspace(normalizedWorkspaceId);
    if (!found) {
      return null;
    }

    const config = this.config.loadConfigOrDefault();
    const projectConfig = config.projects.get(found.projectPath);
    const workspaceEntry =
      projectConfig?.workspaces.find((workspace) => workspace.id === normalizedWorkspaceId) ??
      projectConfig?.workspaces.find((workspace) => workspace.path === found.workspacePath);
    const override = workspaceEntry?.goalDefaults;
    if (!override) {
      return null;
    }
    // Normalize sparse shape: each field defaults to null when absent so
    // the frontend can treat "missing" and "explicitly inherit" identically.
    return {
      defaultBudgetCents: override.defaultBudgetCents ?? null,
      defaultTurnCap: override.defaultTurnCap ?? null,
      alwaysRequireExplicitBudget: override.alwaysRequireExplicitBudget ?? null,
    };
  }

  /**
   * Write the per-workspace goal-defaults override.
   *
   * `null` fields mean "follow the global default" — when *every* field is
   * null, the entire override is dropped from `~/.xum/config.json` so the
   * workspace is indistinguishable from never having had one. Modeled on
   * `setHeartbeatSettings` so consumers re-fetch via the existing workspace
   * metadata subscription.
   */
  async setWorkspaceGoalDefaults(
    workspaceId: string,
    override: WorkspaceGoalDefaultsOverride
  ): Promise<Result<void, string>> {
    try {
      const normalizedWorkspaceId = workspaceId.trim();
      assert(
        normalizedWorkspaceId.length > 0,
        "setWorkspaceGoalDefaults requires a non-empty workspaceId"
      );

      const defaultBudgetCents = override.defaultBudgetCents;
      assert(
        defaultBudgetCents == null ||
          (Number.isInteger(defaultBudgetCents) && defaultBudgetCents >= 0),
        "Goal default budget must be a non-negative integer or null"
      );
      const defaultTurnCap = override.defaultTurnCap;
      assert(
        defaultTurnCap == null || (Number.isInteger(defaultTurnCap) && defaultTurnCap > 0),
        "Goal default turn cap must be a positive integer or null"
      );
      assert(
        override.alwaysRequireExplicitBudget == null ||
          typeof override.alwaysRequireExplicitBudget === "boolean",
        "alwaysRequireExplicitBudget must be a boolean or null"
      );

      const found = this.config.findWorkspace(normalizedWorkspaceId);
      if (!found) {
        return Err(this.workspaceNotFoundError());
      }

      const { projectPath, workspacePath } = found;

      // Drop the whole record when every field is null — keeps the
      // config.json minimal and makes "no override" the canonical state
      // that resolves to global defaults.
      const next = canonicalGoalDefaultsOverride(override);

      // No-op fast path from a snapshot read: skip the queued write entirely when the
      // override already matches. Race-safe — equivalent to a serialized write of the
      // identical value landing first, and skipping cannot resurrect removed entries.
      const snapshotEntry = this.findFreshWorkspaceEntry(this.config.loadConfigOrDefault(), {
        projectPath,
        workspaceId: normalizedWorkspaceId,
        workspacePath,
      });
      if (snapshotEntry && sameGoalDefaultsOverride(snapshotEntry.goalDefaults, next)) {
        return Ok(undefined);
      }

      // Compare against the FRESH entry inside the serialized editConfig transform
      // (see findFreshWorkspaceEntry): persisting a pre-read snapshot loses concurrent
      // edits and can resurrect removed workspaces. Entry gone meanwhile → Err.
      let writeResult: Result<{ changed: boolean }, string> = Err(this.workspaceNotFoundError());
      await this.config.editConfig((freshConfig) => {
        const workspaceEntry = this.findFreshWorkspaceEntry(freshConfig, {
          projectPath,
          workspaceId: normalizedWorkspaceId,
          workspacePath,
        });
        if (!workspaceEntry) {
          writeResult = Err(this.workspaceNotFoundError());
          return freshConfig;
        }
        if (sameGoalDefaultsOverride(workspaceEntry.goalDefaults, next)) {
          writeResult = Ok({ changed: false });
          return freshConfig;
        }
        if (next == null) {
          delete workspaceEntry.goalDefaults;
        } else {
          workspaceEntry.goalDefaults = next;
        }
        writeResult = Ok({ changed: true });
        return freshConfig;
      });

      if (!writeResult.success) {
        return Err(writeResult.error);
      }
      if (!writeResult.data.changed) {
        return Ok(undefined);
      }
      await this.emitCurrentWorkspaceMetadata(normalizedWorkspaceId);
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to set workspace goal defaults: ${message}`);
    }
  }

  /**
   * The workspaces a removal moved up to its creator (Config.removeWorkspace): their new nesting
   * reaches the sidebar. Best-effort: the removal is committed.
   */
  private async publishMovedWorkspaces(workspaceIds: readonly string[]): Promise<void> {
    for (const workspaceId of workspaceIds) {
      await this.refreshAndEmitMetadata(workspaceId).catch((error: unknown) => {
        log.warn("Failed to publish a moved workspace's creator after removal", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
    }
  }

  /**
   * Refresh workspace metadata from config and emit to subscribers.
   * Useful when external changes (like section assignment) modify workspace config.
   */
  async refreshAndEmitMetadata(workspaceId: string): Promise<void> {
    const metadata = await this.getInfo(workspaceId);
    if (metadata) {
      this.emit("metadata", { workspaceId, metadata });
    }
  }

  async rename(workspaceId: string, newName: string): Promise<Result<{ newWorkspaceId: string }>> {
    let releaseOverridesLock: (() => Promise<void>) | undefined;
    let releaseMutationGate: (() => Promise<void>) | undefined;
    // Only the rename that set the renaming flag clears it: an overlapping rename of the same
    // workspace that exits early must not end the first one's exclusion of streams and full
    // clears (#5479).
    let ownsRenamingFlag = false;
    try {
      if (this.shuttingDown) return Err("Server is shutting down");
      if (this.aiService.isStreaming(workspaceId)) {
        return Err(
          "Cannot rename workspace while AI stream is active. Please wait for the stream to complete."
        );
      }

      const validation = validateWorkspaceName(newName);
      if (!validation.valid) {
        return Err(validation.error ?? "Invalid workspace name");
      }

      // #5479: a full clear deletes the plan at the path of the name it read. A rename that moved
      // the plan meanwhile would carry it past the clear, so the two exclude each other in this
      // backend (deletePlanFilesForWorkspace refuses while this workspace is renaming). Checked
      // and set in one synchronous step with the renaming flag below.
      if (this.planDeletionsInFlight.has(workspaceId)) {
        return Err("Cannot rename workspace while its history is being cleared. Please try again.");
      }

      if (this.renamingWorkspaces.has(workspaceId)) {
        return Err("Workspace is already being renamed. Please wait and try again.");
      }
      // Mark workspace as renaming to block new streams during the rename operation
      this.renamingWorkspaces.add(workspaceId);
      ownsRenamingFlag = true;

      const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
      if (!metadataResult.success) {
        return Err(`Failed to get workspace metadata: ${metadataResult.error}`);
      }
      const oldMetadata = metadataResult.data;
      const oldName = oldMetadata.name;
      if (newName === oldName) {
        return Ok({ newWorkspaceId: workspaceId });
      }

      // Shared tasks do not own their checkout; runtime rename could move the owner's workspace.
      if (oldMetadata.taskIsolation === "none") {
        return Err(
          "Cannot rename a sub-agent that shares its parent's checkout. Rename the parent workspace instead."
        );
      }

      const allWorkspaces = await this.config.getAllWorkspaceMetadata();
      const collision = allWorkspaces.find(
        (ws) => (ws.name === newName || ws.id === newName) && ws.id !== workspaceId
      );
      if (collision) {
        return Err(`Workspace with name "${newName}" already exists`);
      }

      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err("Failed to find workspace in config");
      }
      const { projectPath: configProjectPath } = workspace;

      // #4476: the move must not pull the checkout from under a turn, terminal or background
      // process of another backend (or of a shared sub-agent), nor under this backend's own turn
      // or background process (#4478; the isStreaming check above misses preparation and shared
      // children). Own terminals stay open, as before: their shells follow the moved directory,
      // and so do its own MCP server processes (#4857). Its own init hook refuses: nothing here
      // stops it. Its own in-flight one-off commands keep today's handling (never waited for).
      const gate = await this.acquireStructuralMutationGate(workspaceId, {
        ignoreKinds: new Set(["terminal", "editor", "mcp", "exec"]),
        backgroundProcesses: "refuse",
      });
      if (!gate.success) return Err(`Cannot rename workspace: ${gate.error}`);
      releaseMutationGate = gate.data;
      const configSnapshot = this.config.loadConfigOrDefault();

      // Hold THIS workspace's MCP-overrides lock across the checkout move AND
      // the config rewrite below, for every runtime. Every writer of the
      // workspace's override document takes the same lock before the global
      // write lock: the Agent Plugin override prune (host-local checkouts)
      // would otherwise stat the vacated old path, find nothing, and retire a
      // cleanup tombstone while the moved .xum/mcp.local.jsonc still holds the
      // plugin key; and an MCP settings save (any runtime) that passed its
      // revision check on the old path would write its disable into a
      // recreated old path after the move while the renamed checkout keeps
      // the prior enable. The lock is scoped to this workspace, so a slow
      // remote move never blocks unrelated workspaces' settings saves; the
      // lease is re-stamped while held, so a long hold is never reclaimed as
      // stale.
      releaseOverridesLock =
        await this.workspaceMcpOverridesService?.acquireWorkspaceLock(workspaceId);

      let oldPath: string;
      let newPath: string;
      let runtimeForPlanFile: ReturnType<typeof createRuntime>;
      // Moves the checkout back when the config rewrite below rejects (#4779).
      let revertMove: () => Promise<void>;

      if (isMultiProject(oldMetadata)) {
        const projects = getProjects(oldMetadata);
        const primaryProject = projects[0];
        assert(primaryProject, "Multi-project workspace requires a primary project");
        const renamedProjectWorkspaces: Array<{
          projectName: string;
          projectPath: string;
          oldWorkspacePath: string;
          newWorkspacePath: string;
          branchRenamed: boolean;
        }> = [];

        const rollbackRenamedProjects = async (): Promise<void> => {
          // Roll back already-renamed project workspaces to avoid leaving mixed workspace names.
          for (const renamedProject of [...renamedProjectWorkspaces].reverse()) {
            try {
              const rollbackRuntime = createRuntime(oldMetadata.runtimeConfig, {
                projectPath: renamedProject.projectPath,
                workspaceName: newName,
                workspacePath: renamedProject.newWorkspacePath,
              });
              const rollbackTrusted =
                configSnapshot.projects.get(stripTrailingSlashes(renamedProject.projectPath))
                  ?.trusted ?? false;
              const rollbackResult = await rollbackRuntime.renameWorkspace(
                renamedProject.projectPath,
                newName,
                oldName,
                undefined,
                rollbackTrusted,
                { renameBranch: renamedProject.branchRenamed }
              );

              if (!rollbackResult.success) {
                log.error("Failed to rollback multi-project rename", {
                  workspaceId,
                  projectName: renamedProject.projectName,
                  error: rollbackResult.error,
                });
              }
            } catch (rollbackError: unknown) {
              log.error("Failed to rollback multi-project rename", {
                workspaceId,
                projectName: renamedProject.projectName,
                error: getErrorMessage(rollbackError),
              });
            }
          }
        };

        for (const project of projects) {
          const runtime = createRuntime(oldMetadata.runtimeConfig, {
            projectPath: project.projectPath,
            workspaceName: oldName,
            workspacePath: getWorkspacePathHintForProject(
              {
                workspaceId,
                workspaceName: oldName,
                workspacePath: workspace.workspacePath,
                runtimeConfig: oldMetadata.runtimeConfig,
                projectPath: oldMetadata.projectPath,
                projectName: oldMetadata.projectName,
                projects: oldMetadata.projects,
              },
              project.projectPath
            ),
          });

          const trusted =
            configSnapshot.projects.get(stripTrailingSlashes(project.projectPath))?.trusted ??
            false;
          const renameResult = await runtime.renameWorkspace(
            project.projectPath,
            oldName,
            newName,
            undefined,
            trusted
          );

          if (!renameResult.success) {
            await rollbackRenamedProjects();
            return Err(
              `Failed to rename workspace for project ${project.projectName}: ${renameResult.error}`
            );
          }

          renamedProjectWorkspaces.push({
            projectName: project.projectName,
            projectPath: project.projectPath,
            oldWorkspacePath: renameResult.oldPath,
            newWorkspacePath: renameResult.newPath,
            branchRenamed: renameResult.branchRenamed === true,
          });
        }

        const containerManager = new ContainerManager(
          getSrcBaseDir(oldMetadata.runtimeConfig) ?? this.config.srcDir
        );
        const oldContainerPath = containerManager.getContainerPath(oldName);
        const newContainerPath = containerManager.getContainerPath(newName);

        let newContainerExistedBeforeRename = false;
        try {
          await fsPromises.access(newContainerPath);
          newContainerExistedBeforeRename = true;
        } catch {
          newContainerExistedBeforeRename = false;
        }

        const revertMultiProjectMove = async (): Promise<void> => {
          await rollbackRenamedProjects();

          if (!newContainerExistedBeforeRename) {
            try {
              await containerManager.removeContainer(newName);
            } catch (cleanupErr: unknown) {
              log.error("Failed to remove partially created new container after rename failure", {
                workspaceId,
                workspaceName: newName,
                error: getErrorMessage(cleanupErr),
              });
            }
          }

          // Recreate the old container from the per-project paths returned by the rename
          // calls so rollback never reuses the primary project's runtime for sibling links.
          try {
            const originalWorkspaces = projects.map((project) => {
              const renamedWorkspaceEntry = renamedProjectWorkspaces.find(
                (workspaceEntry) => workspaceEntry.projectPath === project.projectPath
              );
              assert(
                renamedWorkspaceEntry,
                "Expected renamed workspace entry while recreating old container after rollback"
              );

              return {
                projectName: project.projectName,
                workspacePath: renamedWorkspaceEntry.oldWorkspacePath,
              };
            });
            await fsPromises.mkdir(oldContainerPath, { recursive: true });
            for (const workspaceEntry of originalWorkspaces) {
              const linkPath = path.join(oldContainerPath, workspaceEntry.projectName);
              await fsPromises.access(workspaceEntry.workspacePath);
              await fsPromises.symlink(workspaceEntry.workspacePath, linkPath);
            }
          } catch (recreateErr: unknown) {
            log.error("Failed to recreate old container after rename failure", recreateErr);
          }
        };

        try {
          await containerManager.removeContainer(oldName);
          await containerManager.createContainer(
            newName,
            renamedProjectWorkspaces.map((workspaceEntry) => ({
              projectName: workspaceEntry.projectName,
              workspacePath: workspaceEntry.newWorkspacePath,
            }))
          );
        } catch (containerError: unknown) {
          await revertMultiProjectMove();
          return Err(`Failed to recreate container: ${getErrorMessage(containerError)}`);
        }
        revertMove = revertMultiProjectMove;

        // Multi-project tasks/forks stored under a real project must keep their git-root path in
        // config so downstream artifact collection can resolve the owning repo after rename.
        const persistedWorkspacePath =
          configProjectPath === MULTI_PROJECT_CONFIG_KEY
            ? undefined
            : (renamedProjectWorkspaces.find(
                (workspaceEntry) => workspaceEntry.projectPath === configProjectPath
              ) ??
              renamedProjectWorkspaces.find(
                (workspaceEntry) => workspaceEntry.projectPath === primaryProject.projectPath
              ));
        assert(
          configProjectPath === MULTI_PROJECT_CONFIG_KEY || persistedWorkspacePath,
          "Expected multi-project rename to preserve the config project's workspace path"
        );
        oldPath = persistedWorkspacePath?.oldWorkspacePath ?? oldContainerPath;
        newPath = persistedWorkspacePath?.newWorkspacePath ?? newContainerPath;

        runtimeForPlanFile = createRuntime(oldMetadata.runtimeConfig, {
          projectPath: primaryProject.projectPath,
          workspaceName: newName,
        });
      } else {
        const runtime = createRuntime(oldMetadata.runtimeConfig, {
          projectPath: configProjectPath,
          workspaceName: oldName,
          workspacePath: workspace.workspacePath,
        });

        const trusted =
          configSnapshot.projects.get(stripTrailingSlashes(configProjectPath))?.trusted ?? false;
        const renameResult = await runtime.renameWorkspace(
          configProjectPath,
          oldName,
          newName,
          undefined, // abortSignal
          trusted
        );

        if (!renameResult.success) {
          return Err(renameResult.error);
        }

        oldPath = renameResult.oldPath;
        newPath = renameResult.newPath;
        runtimeForPlanFile = runtime;
        const movedPath = newPath;
        revertMove = async () => {
          const revert = await createRuntime(oldMetadata.runtimeConfig, {
            projectPath: configProjectPath,
            workspaceName: newName,
            workspacePath: movedPath,
          }).renameWorkspace(configProjectPath, newName, oldName, undefined, trusted, {
            renameBranch: renameResult.branchRenamed === true,
          });
          if (!revert.success) logRegistrationRollbackFailure(workspaceId, revert.error);
        };
      }

      // The plan's path under the old name and the new one.
      let planMove: { from: string; to: string };
      try {
        // Resolving runs an SSH row's one-shot migration (#5174), so the plan the move below
        // carries is in the scoped path.
        const from = await this.resolvePlanLocation(oldMetadata, runtimeForPlanFile);
        // A row whose only legacy plan is the shared basename file stays unmigrated until the
        // user imports it (Option B). That file is named after the workspace, so after a rename
        // the offer would look at another path and the plan would be orphaned: refuse instead.
        const importable = await findImportableLegacyPlanPath(
          this.config,
          runtimeForPlanFile,
          { ...oldMetadata, id: workspaceId },
          this.historyService.locks
        );
        if (importable !== undefined) {
          const shownPath = await runtimeForPlanFile.resolvePath(importable);
          await revertMove();
          return Err(
            `Failed to rename workspace: it has a plan from an older Xum at ${shownPath}. Import it (or write a new plan) before renaming.`
          );
        }
        planMove = {
          from: from.planPath,
          to: await resolvePlanFilePath(this.config, runtimeForPlanFile, {
            ...oldMetadata,
            name: newName,
          }),
        };
      } catch (error: unknown) {
        // No installation identity, or a failed migration: no remote plan path to move from or to
        // (fail closed, #5174).
        await revertMove();
        return Err(`Failed to rename workspace: ${getErrorMessage(error)}`);
      }

      // Set when the write below refused the name, so nothing landed.
      let nameTakenAtWrite = false;
      const registration = this.config.editConfig((config) => {
        // The name check above ran before the checkout move; a workspace created, forked or
        // renamed since may have taken the name (and with it the plan path the move below would
        // fill). Re-checked on the fresh config inside the serialized write, with the same scope.
        const taken = [...config.projects.values()].some((project) =>
          project.workspaces.some(
            (entry) => entry.id !== workspaceId && (entry.name === newName || entry.id === newName)
          )
        );
        if (taken) {
          nameTakenAtWrite = true;
          throw new Error(`Workspace with name "${newName}" already exists`);
        }
        const projectConfig = config.projects.get(configProjectPath);
        if (projectConfig) {
          const workspaceEntry =
            projectConfig.workspaces.find((w) => w.id === workspaceId) ??
            projectConfig.workspaces.find((w) => w.path === oldPath);
          if (workspaceEntry) {
            workspaceEntry.name = newName;
            workspaceEntry.path = newPath;
            // Side chats keep their own names but share this checkout. Publish the new paths
            // together so they never retain the vanished pre-rename worktree/SSH directory.
            for (const entry of projectConfig.workspaces) {
              if (entry.sideChatParentWorkspaceId === workspaceId && entry.path === oldPath) {
                entry.path = newPath;
              }
            }
          }
        }
        return config;
      });
      await registration.catch(async (error: unknown) => {
        // #4779: move the checkout back so disk agrees with config, then fail with the write's own
        // error. Only when a strict read shows the new path did not land; unsure means leave it.
        try {
          // A refused name wrote nothing; another row may now hold this path and name.
          const landed =
            !nameTakenAtWrite &&
            [...this.config.loadConfigOrDefault({ throwOnError: true }).projects.values()].some(
              (project) =>
                // Name too: a local-runtime rename returns the same path for old and new.
                project.workspaces.some((entry) => entry.path === newPath && entry.name === newName)
            );
          if (!landed) await revertMove();
        } catch (rollbackError: unknown) {
          logRegistrationRollbackFailure(workspaceId, rollbackError);
        }
        throw error;
      });
      // Checkout and config agree again: let MCP-settings writers proceed
      // instead of queueing behind plan-file moves and .code-workspace sync.
      const releaseNow = releaseOverridesLock;
      releaseOverridesLock = undefined;
      await releaseNow?.().catch((error: unknown) => {
        // The rename itself is complete; a lock-file cleanup failure must not
        // report it as failed. The lease simply ages out for other holders.
        log.warn("Failed to release MCP-overrides lock after rename", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });

      // Rename plan file if it exists (uses workspace name, not ID). Only after the write above
      // took the name, so no workspace this installation knows uses the new plan path and `mv`
      // replaces at most an orphan there. (Refusing an existing file instead would leave the
      // renamed workspace reading that file as its plan: the rename has committed.) The checkout
      // and config are already renamed, so a failed move (e.g. an unreachable SSH host) must not skip the
      // metadata updates below; it is reported once they are done (#4826). movePlanFile never
      // deletes the source on failure, so the plan stays at its old name.
      let planMoveError: string | undefined;
      try {
        await movePlanFile(runtimeForPlanFile, planMove.from, planMove.to);
      } catch (error: unknown) {
        planMoveError = getErrorMessage(error);
        log.warn("Failed to move plan file after rename", { workspaceId, error: planMoveError });
      }

      const allMetadataUpdated = await this.config.getAllWorkspaceMetadata();
      const updatedMetadata = allMetadataUpdated.find((m) => m.id === workspaceId);
      if (!updatedMetadata) {
        return Err("Failed to retrieve updated workspace metadata");
      }

      const enrichedMetadata = this.enrichFrontendMetadata(updatedMetadata);

      this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
      const sharedDescendantIds = allMetadataUpdated
        .filter(
          (metadata) =>
            metadata.taskIsolation === "none" &&
            metadata.id !== workspaceId &&
            metadata.namedWorkspacePath === updatedMetadata.namedWorkspacePath
        )
        .map((metadata) => metadata.id);
      if (sharedDescendantIds.length > 0) {
        await this.emitCurrentWorkspaceMetadataBatch(sharedDescendantIds, allMetadataUpdated);
      }

      await this.syncCodeWorkspaceFiles(updatedMetadata);

      if (planMoveError !== undefined) {
        // Retrying this rename is a no-op (the name already matches), but renaming back to the old
        // name finds the plan there again: movePlanFile skips a missing source.
        return Err(
          `Workspace renamed to "${newName}", but its plan file could not be moved from "${oldName}": ${planMoveError}. The plan is still under the old name; rename the workspace back to "${oldName}" to use it again.`
        );
      }
      return Ok({ newWorkspaceId: workspaceId });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to rename workspace: ${message}`);
    } finally {
      // Still held only when the move/config section exited early. Never let
      // a release failure skip clearing the renaming flag below.
      await releaseOverridesLock?.().catch((error: unknown) => {
        log.warn("Failed to release MCP-overrides lock after rename", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
      await releaseMutationGate?.().catch((error: unknown) => {
        log.warn("Failed to release the mutation gate after rename", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
      // Always clear this rename's flag, even on error
      if (ownsRenamingFlag) this.renamingWorkspaces.delete(workspaceId);
    }
  }

  /**
   * Deliver a chat event through the given session when there is one, else on the bus. Callers
   * pass the session they already hold, so the event goes where their own work went.
   */
  private publishChatEvent(
    workspaceId: string,
    session: AgentSession | undefined,
    message: WorkspaceChatMessage
  ): void {
    if (session) {
      session.emitChatEvent(message);
    } else {
      this.emit("chat", { workspaceId, message });
    }
  }

  /** Deliver workspace metadata through the workspace's session when one exists, else on the bus. */
  private publishWorkspaceMetadata(
    workspaceId: string,
    metadata: FrontendWorkspaceMetadata | null
  ): void {
    const session = this.sessions.get(workspaceId);
    if (session) {
      session.emitMetadata(metadata);
    } else {
      this.emit("metadata", { workspaceId, metadata });
    }
  }

  private async emitCurrentWorkspaceMetadata(workspaceId: string): Promise<void> {
    await this.emitCurrentWorkspaceMetadataBatch([workspaceId]);
  }

  /** Emit fresh metadata for several workspaces, reusing post-write metadata when given. */
  private async emitCurrentWorkspaceMetadataBatch(
    workspaceIds: string[],
    loadedMetadata?: FrontendWorkspaceMetadata[]
  ): Promise<void> {
    const allMetadata = loadedMetadata ?? (await this.config.getAllWorkspaceMetadata());
    const metadataById = new Map(allMetadata.map((metadata) => [metadata.id, metadata]));
    for (const workspaceId of workspaceIds) {
      const enrichedMetadata = this.enrichMaybeFrontendMetadata(
        metadataById.get(workspaceId) ?? null
      );
      this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
    }
  }

  private hasPendingAutoTitle(workspaceId: string): boolean {
    return this.config.findWorkspace(workspaceId)?.pendingAutoTitle === true;
  }

  private async updateWorkspaceTitleState(
    workspaceId: string,
    options: {
      title?: string;
      clearPendingAutoTitle?: boolean;
      requirePendingAutoTitle?: boolean;
    }
  ): Promise<Result<{ updated: boolean }>> {
    try {
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }
      const { projectPath, workspacePath } = workspace;

      let updated = false;
      await this.config.editConfig((config) => {
        const projectConfig = config.projects.get(projectPath);
        if (!projectConfig) {
          return config;
        }

        const workspaceEntry =
          projectConfig.workspaces.find((entry) => entry.id === workspaceId) ??
          projectConfig.workspaces.find((entry) => entry.path === workspacePath);
        if (!workspaceEntry) {
          return config;
        }

        if (options.requirePendingAutoTitle && workspaceEntry.pendingAutoTitle !== true) {
          return config;
        }

        if (options.title !== undefined) {
          workspaceEntry.title = options.title;
          updated = true;
        }

        if (options.clearPendingAutoTitle && workspaceEntry.pendingAutoTitle) {
          delete workspaceEntry.pendingAutoTitle;
          updated = true;
        }

        return config;
      });

      if (updated) {
        await this.emitCurrentWorkspaceMetadata(workspaceId);
      }

      return Ok({ updated });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to update workspace title: ${message}`);
    }
  }

  /**
   * Ordered naming candidates shared by every naming path (pre-creation,
   * fork auto-title, regenerate title). The user's configured `name_workspace`
   * settings (workspace bucket, then agent defaults) lead with their thinking
   * level; the hardcoded small-model fallbacks come next, then any
   * workspace-configured models and caller-supplied fallbacks (e.g. the model
   * selected for a workspace that does not exist yet) so a custom-model setup
   * still works when the preferred providers are unavailable.
   */
  public async getWorkspaceNamingCandidates(
    workspaceId: string | undefined,
    extraFallbackModels: string[] = []
  ): Promise<NameGenerationCandidate[]> {
    const metadataResult = workspaceId
      ? await this.aiService.getWorkspaceMetadata(workspaceId)
      : undefined;
    const metadata = metadataResult?.success ? metadataResult.data : undefined;

    const cfg = this.config.loadConfigOrDefault();
    const nameBucket = metadata?.aiSettingsByAgent?.name_workspace;
    // The workspace's active model (selected agent first; legacy settings can be
    // stale once per-agent settings exist), or the caller's models for a workspace
    // that does not exist yet.
    const activeModels = metadata
      ? deriveSideChannelModelCandidates(metadata)
      : extraFallbackModels;
    const resolved = resolveAgentAiSettings({
      targetAgentId: "name_workspace",
      profile: "interactive",
      agentAiDefaults: cfg.agentAiDefaults,
      targetWorkspaceSettings: nameBucket
        ? { model: nameBucket.model, thinkingLevel: nameBucket.thinkingLevel }
        : undefined,
      // A thinking-only naming override inherits the model the user actually
      // works with (active workspace/caller model, then the configured app
      // default), not the built-in constant.
      fallbacks: activeModels.map((model) => ({ model })),
      defaultModel: cfg.defaultModel,
      minThinkingLevelByModel: cfg.minThinkingLevelByModel,
    });

    const candidates: NameGenerationCandidate[] = [];
    const withFloor = (model: string, thinkingLevel?: ThinkingLevel): NameGenerationCandidate => {
      const minThinkingLevel = lookupMinThinkingLevelOverride(cfg.minThinkingLevelByModel, model);
      return {
        model,
        ...(thinkingLevel !== undefined && { thinkingLevel }),
        ...(minThinkingLevel !== undefined && { minThinkingLevel }),
      };
    };
    const modelTier = resolved.sources.model.tier;
    const explicitNamingModel = modelTier !== "fallback" && modelTier !== "default";
    if (explicitNamingModel || resolved.sources.thinkingLevel.tier !== "default") {
      // Only explicit naming settings lead. Thinking-only overrides count (the
      // model then inherits); an inherited model alone does not, so an unset
      // naming agent keeps the hardcoded small models first. Selected (not
      // effective) thinking: the generator clamps against the creation-time
      // route/config receipt rather than this resolver's view.
      candidates.push(withFloor(resolved.selected.model, resolved.selected.thinkingLevel));
    }
    const pushFallback = (model: string | undefined) => {
      if (model && !candidates.some((candidate) => candidate.model === model)) {
        candidates.push(withFloor(model));
      }
    };
    for (const preferred of NAME_GEN_PREFERRED_MODELS) {
      pushFallback(preferred);
    }
    for (const model of activeModels) {
      pushFallback(model);
    }
    for (const model of extraFallbackModels) {
      pushFallback(model);
    }

    return candidates;
  }

  /**
   * Model-only view of getWorkspaceNamingCandidates for "small model" callers
   * that pick their own thinking level (AI sidebar status runs with thinking
   * off). Public so
   * AgentStatusService can share the precedence.
   */
  public async getWorkspaceTitleModelCandidates(workspaceId: string): Promise<string[]> {
    const candidates = await this.getWorkspaceNamingCandidates(workspaceId);
    return candidates.map((candidate) => candidate.model);
  }

  /** create()'s preflight for nameGeneration; returns the refusal, if any. */
  private refuseCreationNaming(
    request: WorkspaceNameGenerationRequest | undefined,
    branchName: string | undefined,
    title: string | undefined,
    runtimeConfig: RuntimeConfig
  ): string | undefined {
    if (request === undefined) {
      return undefined;
    }
    if (branchName != null || title != null) {
      return "nameGeneration cannot be combined with branchName or title";
    }
    // Only a local worktree's branch can be renamed under its checkout before the init hook runs.
    if (runtimeConfig.type !== "worktree") {
      return "nameGeneration requires the worktree runtime";
    }
    if (!request.message.trim()) {
      return "nameGeneration requires a non-empty message";
    }
    return undefined;
  }

  /**
   * Start naming a workspace that create() opens under its provisional random name, while
   * its checkout runs. The title applies as soon as it arrives (unless the user titled the
   * workspace meanwhile); a failure keeps pendingAutoTitle so a later message titles it. The
   * auto-title claim, taken before the workspace is announced, keeps the first message from
   * starting a second naming request, and is released once this naming settles.
   */
  private startCreationNaming(
    workspaceId: string,
    request: WorkspaceNameGenerationRequest | undefined,
    initAbortSignal: AbortSignal
  ): CreationNaming | undefined {
    if (request === undefined) return undefined;
    this.naming.claimAutoTitle(workspaceId);
    const namingAbort = new AbortController();
    let settleCreation!: (created: boolean) => void;
    const created = new Promise<boolean>((resolve) => {
      settleCreation = resolve;
    });
    let settleBranch!: () => void;
    const branchFinal = new Promise<void>((resolve) => {
      settleBranch = resolve;
    });
    // An aborted init never reaches the rename (renameCreationBranch honours the abort).
    initAbortSignal.addEventListener("abort", () => settleBranch(), { once: true });
    const outcome = this.generateCreationIdentity(
      request,
      AbortSignal.any([namingAbort.signal, initAbortSignal]),
      namingAbort
    );
    const titleFinal = outcome
      .then(async (result) => {
        if (!result.success) {
          log.warn("Failed to name a new workspace", { workspaceId, error: result.error });
          return;
        }
        if (!(await created)) return;
        const persistResult = await this.updateWorkspaceTitleState(workspaceId, {
          title: result.data.title,
          clearPendingAutoTitle: true,
          requirePendingAutoTitle: true,
        });
        if (!persistResult.success) {
          log.warn("Failed to persist a new workspace's generated title", {
            workspaceId,
            error: persistResult.error,
          });
        }
      })
      .catch((error: unknown) => {
        log.error("Unexpected error naming a new workspace", {
          workspaceId,
          error: getErrorMessage(error),
        });
      })
      .finally(() => {
        this.naming.releaseAutoTitle(workspaceId);
      });
    // Neither part rejects: the title chain catches, and the branch only ever resolves.
    this.naming.trackCreationNaming(workspaceId, Promise.all([titleFinal, branchFinal]));
    return {
      outcome,
      settleCreation: (wasCreated) => {
        if (!wasCreated) {
          namingAbort.abort();
          settleBranch();
        }
        settleCreation(wasCreated);
      },
      settleBranch: () => settleBranch(),
    };
  }

  /**
   * A fork's source metadata, read once the backend has named a source create() opened under its
   * provisional name, so the fork copies its generated title and forks from its final branch. The
   * wait is bounded by the naming deadline. A source whose branch is still provisional then (a
   * long checkout holds the rename) refuses the fork: forking from that branch would race its
   * rename.
   */
  private async readNamedForkSource(
    sourceWorkspaceId: string
  ): Promise<Result<WorkspaceMetadata, string>> {
    if (!(await this.naming.waitForCreationNaming(sourceWorkspaceId))) {
      return Err("The workspace is still being set up. Fork it again once its checkout finishes.");
    }
    const result = await this.aiService.getWorkspaceMetadata(sourceWorkspaceId);
    if (!result.success) {
      return Err(`Failed to get source workspace metadata: ${result.error}`);
    }
    return result;
  }

  /**
   * nameGeneration.generate: names a creation draft's message before its workspace exists. With
   * a draftNamingId, the creation that hands this request off takes it over
   * (generateCreationIdentity) instead of asking the model a second time.
   */
  generateDraftIdentity(
    request: WorkspaceNameGenerationRequest
  ): Promise<Result<GenerateWorkspaceIdentityResult, NameGenerationError>> {
    const generation = this.generatePreCreationIdentity(request.message, request.candidates);
    if (request.draftNamingId !== undefined) {
      this.naming.retainDraftNaming(request.draftNamingId, generation);
    }
    return generation;
  }

  private async generatePreCreationIdentity(
    message: string,
    callerModels: string[],
    abortSignal?: AbortSignal
  ): Promise<Result<GenerateWorkspaceIdentityResult, NameGenerationError>> {
    // Pre-creation naming has no workspace yet: the configured naming agent (model + thinking)
    // still leads; the caller's models only fill in after the built-in fallbacks.
    const candidates = await this.getWorkspaceNamingCandidates(undefined, callerModels);
    return generateWorkspaceIdentity(
      message,
      candidates,
      this.aiService,
      undefined,
      undefined,
      abortSignal
    );
  }

  private async generateCreationIdentity(
    request: WorkspaceNameGenerationRequest,
    signal: AbortSignal,
    namingAbort: AbortController
  ): Promise<Result<GenerateWorkspaceIdentityResult, string>> {
    try {
      // The form's request this creation hands off, running or finished, answers sooner and
      // spares a second model call. One creation takes it: two workspaces given one generated
      // name would collide on the branch.
      const draftNaming = this.naming.takeDraftNaming(request.draftNamingId);
      const generated = await raceWithAbortAndTimeout(
        draftNaming ??
          this.generatePreCreationIdentity(request.message.trim(), request.candidates, signal),
        { signal, timeoutMs: WORKSPACE_NAME_GENERATION_TIMEOUT_MS }
      );
      if (generated.kind === "timeout") {
        // Stop the request instead of leaving it running past the deadline. A form request taken
        // over carries no signal of this creation's and runs to its end.
        namingAbort.abort();
        return Err("naming timed out");
      }
      if (generated.kind === "aborted") return Err("naming was cancelled");
      if (!generated.value.success) {
        return Err(formatNameGenerationError(generated.value.error).message);
      }
      return Ok(generated.value.data);
    } catch (error) {
      return Err(getErrorMessage(error));
    }
  }

  /**
   * The branch rename of a workspace create() named in the backend, at the one safe point: its
   * checkout is complete (a running `git checkout` would write HEAD back to the old branch name)
   * and its init hook has not started. Waits for the naming, honouring the init abort at once,
   * then renames only the branch: the workspace name, directory and XUM_WORKSPACE_NAME stay the
   * provisional name. Any failure keeps the provisional branch; the init continues either way.
   */
  private async renameBranchAfterCreationNaming(
    runtime: Runtime,
    initParams: WorkspaceInitParams,
    workspaceName: string,
    naming: CreationNaming,
    createdBranch: boolean
  ): Promise<void> {
    initParams.initLogger.logStep("Naming branch...");
    // Never throws: the init must run whatever happens to the rename.
    const renamed = await this.renameCreationBranch(
      runtime,
      initParams,
      workspaceName,
      naming,
      createdBranch
    ).catch((error: unknown) => Err(getErrorMessage(error)));
    naming.settleBranch();
    if (renamed.success) {
      initParams.initLogger.logStdout(`Renamed branch ${initParams.branchName} to ${renamed.data}`);
      return;
    }
    log.warn("Keeping the provisional branch of a new workspace", {
      workspaceName,
      branchName: initParams.branchName,
      reason: renamed.error,
    });
    initParams.initLogger.logStdout(`Keeping branch ${initParams.branchName}: ${renamed.error}`);
  }

  private async renameCreationBranch(
    runtime: Runtime,
    initParams: WorkspaceInitParams,
    workspaceName: string,
    naming: CreationNaming,
    createdBranch: boolean
  ): Promise<Result<string, string>> {
    // The creation attached to a branch that already existed (another process made it after the
    // provisional name was picked): that branch is not this workspace's to rename.
    if (!createdBranch) return Err("the branch existed before this workspace");
    const waited = await raceWithAbortAndTimeout(naming.outcome, {
      signal: initParams.abortSignal,
    });
    if (waited.kind !== "ok") return Err("workspace setup was cancelled");
    if (!waited.value.success) return Err(waited.value.error);
    const generatedBranch = waited.value.data.name;
    const refusal = refuseGeneratedBranchName(generatedBranch, initParams.branchName);
    if (refusal !== undefined) return Err(refusal);
    if (runtime.renameWorkspaceBranch === undefined) {
      return Err("this runtime cannot rename branches");
    }
    const result = await runtime.renameWorkspaceBranch(
      initParams.projectPath,
      workspaceName,
      initParams.branchName,
      generatedBranch,
      initParams.trusted
    );
    if (!result.success) return Err(result.error.split(/\r?\n/)[0] ?? result.error);
    return Ok(generatedBranch);
  }

  private async maybeRunPendingAutoTitleFromMessage(
    workspaceId: string,
    message: string
  ): Promise<void> {
    const trimmedMessage = message.trim();
    if (!trimmedMessage || !this.hasPendingAutoTitle(workspaceId)) {
      return;
    }

    try {
      const candidates = await this.getWorkspaceNamingCandidates(workspaceId);
      const result = await generateWorkspaceIdentity(trimmedMessage, candidates, this.aiService);
      if (result.success) {
        const persistResult = await this.updateWorkspaceTitleState(workspaceId, {
          title: result.data.title,
          clearPendingAutoTitle: true,
          requirePendingAutoTitle: true,
        });
        if (!persistResult.success) {
          log.warn("Failed to persist fork auto-title", {
            workspaceId,
            error: persistResult.error,
          });
        }
        return;
      }

      log.warn("Failed to generate fork auto-title", {
        workspaceId,
        error: result.error,
      });
    } catch (error) {
      log.error("Unexpected error generating fork auto-title", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }

    const clearPendingResult = await this.updateWorkspaceTitleState(workspaceId, {
      clearPendingAutoTitle: true,
      requirePendingAutoTitle: true,
    });
    if (!clearPendingResult.success) {
      log.warn("Failed to clear pending fork auto-title state", {
        workspaceId,
        error: clearPendingResult.error,
      });
    }
  }

  /**
   * Merge programmatic tag updates into a workspace (null value deletes a key).
   * Tags are not rendered in the UI; they exist for API/CLI/workflow-action
   * callers that need stable workspace identity (e.g. reconcile loops).
   */
  async updateTags(
    workspaceId: string,
    updates: Record<string, string | null>
  ): Promise<Result<{ tags: Record<string, string> }>> {
    assert(Object.keys(updates).length > 0, "updateTags requires at least one tag update");
    for (const tagKey of Object.keys(updates)) {
      assert(tagKey.trim().length > 0, "Workspace tag keys must be non-empty");
    }
    try {
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }

      let finalTags: Record<string, string> = {};
      // findWorkspace above can match via metadata fallback (legacy entries
      // without an id) or race a concurrent removal; track whether the edit
      // actually landed so callers never get a silent-success no-op.
      let applied = false;
      await this.config.editConfig((config) => {
        const projectConfig = config.projects.get(workspace.projectPath);
        const workspaceEntry = projectConfig?.workspaces.find((entry) => entry.id === workspaceId);
        if (!workspaceEntry) {
          return config;
        }
        const merged = { ...workspaceEntry.tags };
        for (const [tagKey, tagValue] of Object.entries(updates)) {
          if (tagValue === null) {
            delete merged[tagKey];
          } else {
            merged[tagKey] = tagValue;
          }
        }
        if (Object.keys(merged).length > 0) {
          workspaceEntry.tags = merged;
        } else {
          delete workspaceEntry.tags;
        }
        finalTags = merged;
        applied = true;
        return config;
      });
      if (!applied) {
        return Err(this.workspaceNotFoundError());
      }

      await this.emitCurrentWorkspaceMetadata(workspaceId);
      return Ok({ tags: finalTags });
    } catch (error) {
      return Err(`Failed to update workspace tags: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Update workspace title without affecting the filesystem name.
   * Unlike rename(), this can be called even while streaming is active.
   */
  async updateTitle(workspaceId: string, title: string): Promise<Result<void>> {
    const result = await this.updateWorkspaceTitleState(workspaceId, {
      title,
      clearPendingAutoTitle: true,
    });
    if (!result.success) {
      return Err(result.error);
    }
    return Ok(undefined);
  }

  /**
   * Pin or unpin a chat (root workspace) so it floats to the top of its project
   * in the sidebar. Pin order is stable: pinnedAt ascending, new pins append at
   * the bottom of the pinned block. Recency is intentionally untouched, so
   * unpinning drops the chat back to its natural recency position.
   */
  async setPinned(workspaceId: string, pinned: boolean): Promise<Result<void>> {
    try {
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }
      const { projectPath, workspacePath } = workspace;

      let updated = false;
      const healedIds: string[] = [];
      let validationError: string | undefined;
      await this.config.editConfig((config) => {
        const projectConfig = config.projects.get(projectPath);
        if (!projectConfig) {
          validationError = "Workspace not found";
          return config;
        }

        const workspaceEntry =
          projectConfig.workspaces.find((entry) => entry.id === workspaceId) ??
          projectConfig.workspaces.find((entry) => entry.path === workspacePath);
        if (!workspaceEntry) {
          validationError = "Workspace not found";
          return config;
        }

        // Only root chats are pinnable; sub-agents follow their pinned parent.
        if (workspaceEntry.parentWorkspaceId) {
          validationError = "Sub-agent chats cannot be pinned";
          return config;
        }

        if (pinned) {
          if (isWorkspaceArchived(workspaceEntry.archivedAt, workspaceEntry.unarchivedAt)) {
            validationError = "Archived chats cannot be pinned";
            return config;
          }
          // Idempotent: a concurrent double-pin from another client must not move the row.
          if (workspaceEntry.pinnedAt) {
            return config;
          }
          // Server-generated global monotonic timestamp, plus write-path
          // healing when corrupted state saturates the sane key range; see
          // appendPinnedTimestamp.
          const pinnedEntries = Array.from(config.projects.values()).flatMap((project) =>
            project.workspaces
              .filter((entry) => entry.pinnedAt)
              .map((entry) => ({ id: entry.id, pinnedAt: entry.pinnedAt }))
          );
          const { changed, pinnedAt } = appendPinnedTimestamp(pinnedEntries);
          if (changed.size > 0) {
            for (const project of config.projects.values()) {
              for (const entry of project.workspaces) {
                if (!entry.id) continue;
                const healedPinnedAt = changed.get(entry.id);
                if (healedPinnedAt !== undefined) {
                  entry.pinnedAt = healedPinnedAt;
                  healedIds.push(entry.id);
                }
              }
            }
          }
          workspaceEntry.pinnedAt = pinnedAt;
          updated = true;
        } else if (workspaceEntry.pinnedAt) {
          delete workspaceEntry.pinnedAt;
          updated = true;
        }

        return config;
      });

      if (validationError) {
        return Err(validationError);
      }

      if (healedIds.length > 0) {
        await this.emitCurrentWorkspaceMetadataBatch(healedIds);
      }
      if (updated) {
        await this.emitCurrentWorkspaceMetadata(workspaceId);
      }

      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to update pin state: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Reorder a pinned block. `workspaceIds` is the full desired pinned order
   * for that block as the client sees it: one project bucket in grouped mode,
   * or the unified cross-project block in flat sidebar mode. The reorder
   * scope is the union of config buckets referenced by the input ids, so a
   * grouped drag never disturbs other buckets while a flat drag re-deals the
   * whole unified block. Defensive contract: unknown/unpinned ids are
   * dropped, and partial inputs (e.g. the grouped multi-project section sends
   * only its own pins, which can span project buckets) permute the requested
   * ids among the slots they already occupy while every omitted pin keeps its
   * current position, so a section drag never shifts unrelated chats in the
   * flat global order and concurrent pin/unpin from other clients is absorbed
   * instead of erroring.
   *
   * Persistence model: pinnedAt is an ordering key, so reordering re-deals the
   * existing pool of pinnedAt timestamps onto the new order (see
   * reassignPinnedTimestamps). Reusing the pool keeps max(pinnedAt) stable,
   * preserving setPinned's append-at-bottom invariant across reorders.
   */
  async reorderPinned(workspaceIds: string[]): Promise<Result<void>> {
    try {
      // Resolve buckets from the ids so clients never need internal bucket
      // keys (e.g. the multi-project bucket). Nothing resolvable means the
      // client acted on stale state: a benign no-op.
      const projectPaths = new Set<string>();
      for (const id of workspaceIds) {
        const path = this.config.findWorkspace(id)?.projectPath;
        if (path !== undefined) {
          projectPaths.add(path);
        }
      }
      if (projectPaths.size === 0) {
        return Ok(undefined);
      }

      const changedIds: string[] = [];
      await this.config.editConfig((config) => {
        const bucketConfigs = [...projectPaths]
          .map((path) => config.projects.get(path))
          .filter((bucket) => bucket !== undefined);

        // Current pinned roots across the referenced buckets, in effective pin order.
        const pinnedEntries: Array<{ id: string; pinnedAt: string }> = [];
        for (const bucket of bucketConfigs) {
          for (const entry of bucket.workspaces) {
            if (!entry.id || !entry.pinnedAt) continue;
            if (!isWorkspacePinned(entry)) continue;
            pinnedEntries.push({ id: entry.id, pinnedAt: entry.pinnedAt });
          }
        }
        if (pinnedEntries.length < 2) {
          return config;
        }
        pinnedEntries.sort(comparePinnedOrder);
        const currentOrder = pinnedEntries.map((entry) => entry.id);
        const currentSet = new Set(currentOrder);

        // Desired order: dedupe the input, keep only currently-pinned ids,
        // then substitute the requested ids into the slots they currently
        // occupy so omitted pins never move.
        const seen = new Set<string>();
        const requestedIds: string[] = [];
        for (const id of workspaceIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          if (currentSet.has(id)) {
            requestedIds.push(id);
          }
        }
        const requestedSet = new Set(requestedIds);
        let nextRequestedIndex = 0;
        const desiredOrder = currentOrder.map((id) =>
          requestedSet.has(id) ? requestedIds[nextRequestedIndex++] : id
        );
        if (desiredOrder.every((id, index) => id === currentOrder[index])) {
          return config;
        }

        const currentPinnedAtById = new Map(
          pinnedEntries.map((entry) => [entry.id, entry.pinnedAt])
        );
        const changes = reassignPinnedTimestamps(desiredOrder, currentPinnedAtById);
        for (const bucket of bucketConfigs) {
          for (const entry of bucket.workspaces) {
            if (!entry.id) continue;
            const nextPinnedAt = changes.get(entry.id);
            if (nextPinnedAt !== undefined) {
              entry.pinnedAt = nextPinnedAt;
              changedIds.push(entry.id);
            }
          }
        }
        return config;
      });

      if (changedIds.length > 0) {
        await this.emitCurrentWorkspaceMetadataBatch(changedIds);
      }
      return Ok(undefined);
    } catch (error) {
      return Err(`Failed to reorder pinned chats: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Regenerate the workspace title from chat history using AI.
   * Uses the first user message as the durable objective, plus a context block with
   * that first user message and the latest turns, then persists the generated title.
   */
  async regenerateTitle(workspaceId: string): Promise<Result<{ title: string }>> {
    const historyResult = await this.historyService.getHistoryFromLatestBoundary(workspaceId);
    if (!historyResult.success) {
      return Err("Could not read workspace history");
    }

    let contextTurns = collectWorkspaceTitleContextTurns(historyResult.data);
    let firstUserText = contextTurns.find((turn) => turn.role === "user")?.text;

    if (!firstUserText) {
      // Compaction boundaries can leave the latest epoch with only an assistant summary.
      // Fall back to scanning full history so regenerateTitle still works for compacted chats.
      const fallbackTurns: WorkspaceTitleContextTurn[] = [];
      let fallbackFirstUserText: string | undefined;
      const fullHistoryResult = await this.historyService.iterateFullHistory(
        workspaceId,
        "forward",
        (messages) => {
          const chunkTurns = collectWorkspaceTitleContextTurns(messages);
          for (const turn of chunkTurns) {
            if (!fallbackFirstUserText && turn.role === "user") {
              fallbackFirstUserText = turn.text;
            }
            fallbackTurns.push(turn);
          }
        }
      );
      if (!fullHistoryResult.success) {
        return Err("Could not read workspace history");
      }

      firstUserText = fallbackFirstUserText;
      contextTurns = fallbackTurns;
    }

    if (!firstUserText) {
      return Err("No user messages in workspace history");
    }

    const { conversationContext, latestUserText } =
      buildWorkspaceTitleConversationContext(contextTurns);

    const candidates = await this.getWorkspaceNamingCandidates(workspaceId);

    const result = await generateWorkspaceIdentity(
      firstUserText,
      candidates,
      this.aiService,
      conversationContext,
      latestUserText
    );
    if (!result.success) {
      return Err("Title generation failed");
    }

    const updateTitleResult = await this.updateTitle(workspaceId, result.data.title);
    if (!updateTitleResult.success) {
      return Err(updateTitleResult.error);
    }

    return Ok({ title: result.data.title });
  }

  /**
   * Check whether archiving a workspace requires user acknowledgement (e.g. untracked files
   * that snapshot cannot preserve). Returns a discriminated union the frontend uses to decide
   * whether to show a destructive confirmation dialog.
   */
  async preflightArchive(
    workspaceId: string,
    options?: { worktreeArchiveBehaviorOverride?: WorktreeArchiveBehavior }
  ): Promise<Result<ArchivePreflightResult>> {
    try {
      if (
        this.agentTaskIntegration?.hasActiveDescendantAgentTasksForWorkspace(workspaceId) === true
      ) {
        return Err(ACTIVE_DESCENDANT_ARCHIVE_ERROR);
      }

      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }

      const snapshotBehaviorEnabled = this.isSnapshotArchiveEligibilityMutationSensitive(
        workspaceId,
        options?.worktreeArchiveBehaviorOverride ?? this.getWorktreeArchiveBehavior()
      );

      if (!snapshotBehaviorEnabled) {
        return Ok({ kind: "ready" as const });
      }

      const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
      if (!metadataResult.success) {
        return Err(metadataResult.error);
      }
      const metadata = metadataResult.data;
      // Same order as archive: mirror referenced uploads first, so they do not read as lost.
      if (isWorktreeRuntime(metadata.runtimeConfig)) {
        await this.backfillStagedAttachmentMirrorBeforeSnapshot(workspaceId, metadata);
      }

      const confirmationResult = await this.getArchiveUntrackedFilesConfirmation({
        workspaceId,
        workspaceMetadata: metadata,
      });
      if (!confirmationResult.success) {
        return Err(confirmationResult.error);
      }

      if (confirmationResult.data) {
        return Ok(confirmationResult.data);
      }

      return Ok({ kind: "ready" as const });
    } catch (error) {
      return Err(`Failed to preflight archive: ${getErrorMessage(error)}`);
    }
  }

  /**
   * True when this workspace's archive eligibility depends on its live untracked-file set:
   * snapshot-behavior archives require an exact acknowledgement of the current untracked
   * paths, so any worktree write can flip the archive between proceeding and bouncing with
   * requires_confirmation. Model-facing lifecycle paths consult this to refuse interrupting
   * active turns — a turn interrupted for an archive that then bounces would strand the
   * workspace with destroyed in-flight work and no archive.
   */
  isSnapshotArchiveEligibilityMutationSensitive(
    workspaceId: string,
    // Callers that pin one behavior read across an interrupt+archive operation pass it here so
    // this check agrees with the pinned sink decision.
    worktreeArchiveBehavior: WorktreeArchiveBehavior = this.getWorktreeArchiveBehavior(),
    // When provided, mirrors the sink's snapshot-capture scoping: only single-project managed
    // worktrees ever capture a snapshot, so other runtimes (SSH/Docker) and multi-project
    // targets are never untracked-file sensitive and may be interrupted safely.
    metadata?: WorkspaceMetadata
  ): boolean {
    if (
      metadata != null &&
      (!isWorktreeRuntime(metadata.runtimeConfig) ||
        (Array.isArray(metadata.projects) && metadata.projects.length > 1))
    ) {
      return false;
    }
    return (
      !this.isSharedTaskWorkspace(workspaceId) &&
      worktreeArchiveBehavior === "snapshot" &&
      this.worktreeArchiveSnapshotService != null
    );
  }

  /**
   * End this backend's native-terminal and editor use leases for a workspace it archives or
   * removes (#4883): the apps may still run, but the user chose to archive or remove it here,
   * as before. Release failures leave the lease held (fail closed) and are only logged.
   */
  private async releaseExternalAppUseLeases(workspaceId: string): Promise<void> {
    const editorLease = this.externalEditors.takeExternalEditorUseLease(workspaceId);
    const releases = [
      () => editorLease?.release(),
      () => this.terminalService?.releaseNativeTerminalUseLease(workspaceId),
    ];
    // Never throws: archive and removal have already committed when this runs.
    for (const release of releases) {
      try {
        await release();
      } catch (error) {
        log.warn("Failed to release an external app use lease", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }
    }
  }

  // External editor opens live in WorkspaceExternalEditors; these facades keep the public API
  // (the router, EditorService, TaskService) and the tests that spy on it unchanged.

  /** See WorkspaceExternalEditors.recordExternalEditorOpen. */
  recordExternalEditorOpen(
    workspaceId: string,
    launchToken: string,
    remotePath?: string | null
  ): Promise<Result<{ remotePath: string } | undefined>> {
    return this.externalEditors.recordExternalEditorOpen(workspaceId, launchToken, remotePath);
  }

  /** See WorkspaceExternalEditors.rollbackRecordedEditorOpen. */
  rollbackRecordedEditorOpen(workspaceId: string, launchToken: string): Promise<Result<void>> {
    return this.externalEditors.rollbackRecordedEditorOpen(workspaceId, launchToken);
  }

  /** See WorkspaceExternalEditors.recordExternalEditorOpenForLaunch. */
  recordExternalEditorOpenForLaunch(
    workspaceId: string
  ): Promise<Result<{ rollbackAfterFailedLaunch: () => Promise<void> }>> {
    return this.externalEditors.recordExternalEditorOpenForLaunch(workspaceId);
  }

  /** See WorkspaceExternalEditors.launchExternalEditor. */
  launchExternalEditor(
    workspaceId: string,
    launch: () => Promise<Result<void>>
  ): Promise<Result<void>> {
    return this.externalEditors.launchExternalEditor(workspaceId, launch);
  }

  /**
   * Whether an untrackable local app (native terminal or external editor) was ever opened for
   * this workspace. Such apps are detached and daemonize, so their lifetime cannot be tracked;
   * the model-facing lifecycle path refuses snapshot archives (which remove the checkout) for
   * such workspaces instead of pulling the directory out from under a live shell or editor.
   */
  async hasUntrackableExternalAppOpen(workspaceId: string): Promise<boolean> {
    if ((await this.terminalService?.hasOpenedNativeTerminal(workspaceId)) === true) {
      return true;
    }
    return await this.externalEditors.hasExternalEditorOpen(workspaceId);
  }

  listRunningExitWakeProcesses(
    workspaceId: string,
    scope?: ExitWakeScope
  ): RunningExitWakeProcess[] {
    return this.backgroundProcessManager.listRunningExitWakeProcesses(workspaceId, scope);
  }

  /**
   * What the workspace's background processes show now (readJobActivity). Their PIDs and log
   * paths name the runtime's namespace (spawnRecordsAreHostLocal): an SSH, Docker or
   * devcontainer job's are not this host's, so Xum reads nothing for them.
   */
  async readProcessActivity(
    workspaceId: string,
    processes: readonly RunningExitWakeProcess[]
  ): Promise<JobActivity[]> {
    const metadata = await this.getInfo(workspaceId);
    if (metadata == null || !spawnRecordsAreHostLocal(createRuntimeForWorkspace(metadata))) {
      return processes.map(() => NO_JOB_ACTIVITY);
    }
    return await readJobActivity(
      processes.map((process) => ({ pgid: process.pid, logPath: process.logPath }))
    );
  }

  retireExitWakes(workspaceId: string, scope?: ExitWakeScope): RetiredExitWake[] {
    return this.bashMonitorWakeReconciler.retireExitWakes(
      workspaceId,
      scope != null
        ? this.backgroundProcessManager.listExitWakeScopeProcessIds(workspaceId, scope)
        : undefined
    );
  }

  /**
   * Fresh background-bash check: refreshes exit statuses first so a long-exited process cannot
   * hold an archive refusal open. Pre-gates use this; the synchronous snapshot in
   * listLiveWorkspaceActivity covers the sink's same-tick gate. Also consults the durable
   * spawn records for crash orphans: nohup/setsid children survive an unclean app shutdown
   * while the manager's in-memory map resets, so a purely in-memory answer would let a
   * post-restart snapshot archive remove the checkout under a still-running process.
   */
  async hasRunningBackgroundBashProcesses(workspaceId: string): Promise<boolean> {
    const processes = await this.backgroundProcessManager.list(workspaceId);
    if (processes.some((process) => process.status === "running")) {
      return true;
    }
    return await this.backgroundProcessManager.hasOrphanedRunningBackgroundProcesses(workspaceId, {
      extraRecordDirs: this.extraBgRecordDirsForWorkspace(workspaceId),
    });
  }

  /**
   * Take the cross-process mutation gate for a structural mutation (#4476): rename, remove,
   * archive that deletes the checkout, unarchive snapshot restore, worktree deletion. Another
   * backend may use this workspace at the same time, and only its leases can tell. The gate
   * covers every shared-checkout (isolation "none") sub-agent of the workspace too: moving or
   * deleting the checkout disturbs their activity as well. Never waits: resolves to the gate's
   * release, or to the refusal message while any of them is in use.
   *
   * `own` says which of this backend's own activities in the mutated workspace itself the mutator
   * ends or tolerates; it never ends them in the shared sub-agents, so their own activity refuses
   * like other backends' activity always does.
   */
  /**
   * @param workspaceId - the workspace the mutation targets, or every workspace of a tree that
   *   one operation mutates (#4477: a parent removal gates its whole sub-agent tree at once, so a
   *   busy descendant refuses before anything is removed). `own` applies to each target alone.
   */
  private async acquireStructuralMutationGate(
    workspaceId: string | readonly string[],
    own: {
      ignoreKinds: ReadonlySet<WorkspaceUseKind>;
      // "refuse": also this backend's tracked background processes; "allow": only processes this
      // backend does not track (another backend's, or survivors of a crashed one).
      backgroundProcesses: "refuse" | "allow";
    },
    acknowledgedUnknownProcessRecords?: readonly string[]
  ): Promise<
    Result<() => Promise<void>> & {
      backgroundProcesses?: WorkspaceBackgroundProcessBlocker[];
    }
  > {
    const targets = new Set(typeof workspaceId === "string" ? [workspaceId] : workspaceId);
    const workspaceIds = [...targets];
    const config = this.config.loadConfigOrDefault();
    for (const target of targets) {
      const row = findWorkspaceEntry(config, target)?.workspace;
      // A shared sub-agent's own mutations never move or delete the checkout it borrows.
      if (row == null || row.taskIsolation === "none") continue;
      for (const project of config.projects.values()) {
        for (const ws of project.workspaces) {
          if (ws.taskIsolation === "none" && ws.path === row.path && ws.id != null) {
            workspaceIds.push(ws.id);
          }
        }
      }
    }
    let release: () => Promise<void>;
    try {
      release = await workspaceUseLeasesFor(this.config).acquireMutationGate(workspaceIds, {
        ignoreOwnKinds: new Map([...targets].map((id) => [id, own.ignoreKinds])),
        hasRunningBackgroundProcesses: (id) => this.hasRunningBackgroundBashProcesses(id),
        ...(own.backgroundProcesses === "allow"
          ? {
              getBackgroundProcessBlockers: (id: string) =>
                this.getRemovalBackgroundProcessBlockers(
                  id,
                  targets,
                  acknowledgedUnknownProcessRecords
                ),
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof WorkspaceBusyError)
        return {
          ...Err(error.message),
          ...(error.backgroundProcesses ? { backgroundProcesses: error.backgroundProcesses } : {}),
        };
      throw error;
    }
    // #4909: ignoring this backend's own terminal/editor leases must not let the mutation race an
    // open of either that is already past its gate probe: it would still launch at the path it
    // read. Opens are counted before their probe, and every later probe sees this gate, so no
    // open can join the count once it reads zero here.
    for (const target of targets) {
      const openInFlight =
        own.ignoreKinds.has("terminal") &&
        this.terminalService?.hasPendingNativeTerminalOpen(target) === true
          ? "a native terminal"
          : own.ignoreKinds.has("editor") &&
              this.externalEditors.hasPendingExternalEditorOpen(target)
            ? "an external editor"
            : null;
      if (openInFlight != null) {
        await release();
        const subject = targets.size > 1 ? `workspace ${target}` : "it";
        return Err(`${openInFlight} is being opened for ${subject} in this Xum process; try again`);
      }
    }
    return Ok(release);
  }

  private async getRemovalBackgroundProcessBlockers(
    workspaceId: string,
    targets: ReadonlySet<string>,
    acknowledgedUnknownProcessRecords?: readonly string[]
  ): Promise<WorkspaceBackgroundProcessBlocker[]> {
    // Shared-checkout siblings are not removal targets. Their tracked processes still block removal.
    if (!targets.has(workspaceId) && (await this.hasRunningBackgroundBashProcesses(workspaceId))) {
      throw new WorkspaceBusyError(
        `Workspace ${workspaceId} has a running background process; stop it and try again.`
      );
    }
    const blockers = await this.backgroundProcessManager.getOrphanedBackgroundProcessBlockers(
      workspaceId,
      { extraRecordDirs: this.extraBgRecordDirsForWorkspace(workspaceId) }
    );
    const acknowledged = new Set(acknowledgedUnknownProcessRecords);
    // Force never authorizes this bypass. Consent applies only to exact unknown records in removal targets.
    return blockers.filter(
      (record) =>
        record.state !== "unknown" ||
        !targets.has(workspaceId) ||
        !acknowledged.has(record.recordPath)
    );
  }

  /**
   * Devcontainer background spawn records live inside the container under
   * `<workspaceFolder>/.xum/tmp/mux-bashes/<workspaceId>` (DevcontainerRuntime.tempDir()),
   * which the standard workspace bind mount makes host-visible at the same path beneath the
   * checkout. The crash-orphan probe's default root covers only the host /tmp layout, so
   * devcontainer workspaces pass this root as an extra record dir; PIDs recorded there are
   * container-namespace, which the scan treats as unprobeable (running records fail closed).
   */
  private extraBgRecordDirsForWorkspace(workspaceId: string): string[] {
    const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
    const workspace = entry?.workspace;
    if (workspace == null || !isDevcontainerRuntime(workspace.runtimeConfig)) return [];
    if (workspace.path.trim().length === 0) return [];
    return [path.join(workspace.path, ".xum", "tmp", BG_OUTPUT_SUBDIR, workspaceId)];
  }

  /**
   * Live user-facing activity that archiveUnlocked would silently terminate (via
   * stopLiveWorkspaceActivityForArchive and its background-process cleanup). Model-facing
   * lifecycle paths consult this to refuse archiving instead of killing activity that has no
   * delegated workspace-turn handle.
   */
  listLiveWorkspaceActivity(workspaceId: string): WorkspaceLiveActivity {
    return {
      streaming: this.aiService.isStreaming(workspaceId),
      queuedMessages:
        this.hasQueuedMessages(workspaceId) || this.hasPendingQueuedOrPreparingTurn(workspaceId),
      backgroundBashProcesses:
        this.backgroundProcessManager.hasRunningBackgroundProcesses(workspaceId),
      terminalSessions: this.terminalService?.hasWorkspaceSessions(workspaceId) === true,
      desktopViewers: this.desktopSessionManager?.hasAttachedViewers(workspaceId) === true,
    };
  }

  /**
   * Arm the archive admission gate BEFORE a destructive pre-archive step (interrupt_active
   * turn interruption) and validate that no live user activity is already in flight. The
   * sink's refuseLiveUserActivity gate runs only inside archiveUnlocked — after the caller
   * has already destroyed the delegated turns — so a renderer send, bash execution,
   * attachment upload, file-completion refresh, workflow admission, or user queue entry
   * admitted between the caller's earlier activity snapshot and the sink would refuse the
   * archive with the turns already lost. This hold adds the workspace to
   * archivingWorkspaces (refusing new admissions synchronously, exactly like the sink) and
   * checks the same counters in the same synchronous block; the caller carries the returned
   * hold through the sink call so nothing can be admitted in between. Turn-shaped activity
   * (active streams, the delegated queue entries themselves) is intentionally NOT checked:
   * the caller is about to interrupt those turns, and the sink's admission-hold recheck
   * re-validates queue emptiness after interruption. Queue entries beyond
   * queuedDelegatedTurnCount — or any dispatching (PREPARING) entry other than a collected
   * delegated turn that stopStream can still cancel — fail closed here instead.
   *
   * The sink adds/removes the same Set entry around its own gate; both operations are
   * idempotent, and by the time the sink's finally removes it either archivedAt is
   * persisted (admissions refuse durably) or the archive failed and re-admission is
   * correct.
   */
  acquirePreInterruptionArchiveHold(
    workspaceId: string,
    options: {
      queuedDelegatedTurnCount: number;
      /**
       * Correlations of the collected active (starting/running) delegated turns on this
       * workspace. The workspace's one active stream is exempt only when its muxMetadata
       * correlates to one of these turns; a stream without that exact correlation (a user
       * stream that replaced an ended delegated stream, or one belonging to a different
       * turn) refuses the hold so interruption cannot stopStream() user work.
       */
      expectedDelegatedTurnCorrelations: readonly WorkspaceTurnTaskCorrelation[];
      /**
       * Which destructive operation the hold guards, for the refusal text. A model-driven
       * task_remove (#4761) holds it through its lossy-work check and the forced removal, so
       * no writer can be admitted between the check and the deletion.
       */
      operation?: "archive" | "remove";
    }
  ): Result<Disposable> {
    assert(workspaceId.length > 0, "acquirePreInterruptionArchiveHold requires workspaceId");
    assert(
      Number.isInteger(options.queuedDelegatedTurnCount) && options.queuedDelegatedTurnCount >= 0,
      "acquirePreInterruptionArchiveHold requires a non-negative queuedDelegatedTurnCount"
    );
    this.archivingWorkspaces.add(workspaceId);
    const session = this.getOrCreateSession(workspaceId);
    // Freeze queue dispatch for the hold's whole lifetime (through interruption and the
    // sink): counting queued delegated entries below is not enough on its own, because an
    // expected entry could leave the queue and enter PREPARING between this check and
    // interruptWorkspaceTurn's targeted queue removal — the interrupt would then mark the
    // handle interrupted without stopping the dispatch, and the sink would refuse on the
    // pending turn work with the tasks already destroyed. Admission blocks stack, so the
    // sink acquiring its own hold is fine.
    const turnAdmissionHold = session.holdTurnAdmission();
    const hold: Disposable = {
      [Symbol.dispose]: () => {
        this.archivingWorkspaces.delete(workspaceId);
        turnAdmissionHold[Symbol.dispose]();
      },
    };
    const activityLabels: string[] = [];
    if (this.sendPreflight.hasSendInPreflight(workspaceId)) {
      activityLabels.push("a message send in progress");
    }
    // A user stream admitted after the caller's activity snapshot has already released its
    // send preflight, so the counter above cannot see it — recheck streaming itself and
    // bind the exemption to the collected delegated turns: the caller's earlier snapshot is
    // stale by now, so only a stream whose correlation metadata names one of those turns is
    // interruptible delegated work. Anything else (no stream info, no correlation, or a
    // different turn) is treated as user work and refuses.
    if (this.aiService.isStreaming(workspaceId)) {
      const streamCorrelation = parseWorkspaceTurnTaskCorrelation(
        this.streamManager.getStreamInfo(workspaceId)?.muxMetadata
      );
      const streamIsExpectedDelegatedTurn =
        streamCorrelation != null &&
        options.expectedDelegatedTurnCorrelations.some((expected) =>
          isSameWorkspaceTurnTaskCorrelation(expected, streamCorrelation)
        );
      if (!streamIsExpectedDelegatedTurn) {
        activityLabels.push("an active stream not attributable to the delegated turns");
      }
    }
    activityLabels.push(...this.operationAdmission.inFlightOperationLabels(workspaceId));
    // In-flight native-terminal/editor opens passed their own archive guards before this
    // hold armed and surface only through the pending-open counters until their durable
    // markers persist; the sink's untrackable-app check would refuse on them after the
    // turns were already destroyed.
    if (this.externalEditors.hasPendingExternalEditorOpen(workspaceId)) {
      activityLabels.push("an external editor open in progress");
    }
    if (this.terminalService?.hasPendingNativeTerminalOpen(workspaceId) === true) {
      activityLabels.push("a native terminal open in progress");
    }
    if (hasInProcessWorkflowWork(workspaceId)) {
      activityLabels.push("a workflow run starting or running");
    }
    if (this.backgroundProcessManager.hasRunningBackgroundProcesses(workspaceId)) {
      activityLabels.push("running background bash processes");
    }
    if (this.terminalService?.hasWorkspaceSessions(workspaceId) === true) {
      activityLabels.push("open terminal sessions");
    }
    if (this.desktopSessionManager?.hasAttachedViewers(workspaceId) === true) {
      activityLabels.push("an open desktop viewer or popout");
    }
    // Narrow PREPARING/auto-retry check, NOT hasPendingQueuedOrPreparingTurn: that predicate
    // also reports plain queued messages, which would refuse every interrupt_active on a
    // queued delegated turn before the entry-count comparison below could attribute it.
    // (Queued entries cannot dispatch into PREPARING after this check: the turn-admission
    // hold above freezes queue dispatch for the hold's lifetime.)
    // A PREPARING send is exempt only when it IS one of the collected active delegated turns
    // (exact correlation) and has handed its startup to the engine, so interruptWorkspaceTurn's
    // stopStream cancels it. Any other PREPARING entry has left the queue without registering
    // a stream, so the queue comparison below cannot attribute it — fail closed. The same
    // correlation binding as the stream check above keeps a user send that replaced an ended
    // delegated turn, or a delegated turn still holding a queued handle, out of the exemption.
    const preparingTurn = session.getStoppablePreparingWorkspaceTurn();
    const preparingIsExpectedDelegatedTurn =
      preparingTurn != null &&
      options.expectedDelegatedTurnCorrelations.some((expected) =>
        isSameWorkspaceTurnTaskCorrelation(expected, preparingTurn)
      );
    if (
      (session.isPreparingTurn() && !preparingIsExpectedDelegatedTurn) ||
      session.hasPendingAutoRetry()
    ) {
      activityLabels.push("a message dispatching");
    }
    // Checked even while an exempt delegated turn is PREPARING: user entries queued behind it
    // are still user work the archive would silently drop.
    if (session.queuedMessageEntryCount() > options.queuedDelegatedTurnCount) {
      activityLabels.push("queued messages beyond the delegated turns");
    }
    if (activityLabels.length > 0) {
      hold[Symbol.dispose]();
      return Err(
        options.operation === "remove"
          ? `Workspace has live activity (${activityLabels.join(", ")}) that removing it would destroy or terminate. Wait for it to finish or ask the user to remove it.`
          : `Workspace has live activity (${activityLabels.join(", ")}) that interrupting and archiving would destroy or terminate. Wait for it to finish or ask the user to archive manually.`
      );
    }
    return Ok(hold);
  }

  async archive(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<Result<ArchiveWorkspaceResult>> {
    const result = await this.withTaskTreeLifecycleLock(workspaceId, async () =>
      this.archiveWithDescendants(workspaceId, acknowledgedUntrackedPaths, options)
    );
    // A single-workspace archive already ruled out side chats under the fence. Never discard
    // a new one created after a concurrent unarchive once the lock above has been released.
    if (!options?.singleWorkspaceOnly) await this.removeSideChatsAfterArchive(workspaceId, result);
    return result;
  }

  /**
   * An archived workspace's checkout may be snapshotted or deleted, and its side chats share it:
   * they go with the archive, like with removal. Each removal takes its own (different) lock.
   */
  private async removeSideChatsAfterArchive(
    workspaceId: string,
    result: Result<ArchiveWorkspaceResult>,
    taskTreeLockHeld = false
  ): Promise<void> {
    if (result.success && result.data.kind === "archived") {
      await this.removeSideChatsOf(workspaceId, taskTreeLockHeld);
    }
  }

  /**
   * Unarchived creator descendants of a workspace, deepest-first: the ones its archive cascades
   * over. Sub-agents and the workspaces task(kind: "workspace") created, with theirs, read from
   * the creator tree, where a creator cycle in damaged config reads as top level.
   */
  private listUnarchivedDescendants(workspaceId: string): WorkspaceRemovalDescendant[] {
    const config = this.config.loadConfigOrDefault();
    const listed = this.agentTaskIntegration?.listArchiveCascadeDescendants(workspaceId) ?? [];
    return listed.filter((descendant) => {
      const row = findWorkspaceEntry(config, descendant.workspaceId)?.workspace;
      return row != null && !isWorkspaceArchived(row.archivedAt, row.unarchivedAt);
    });
  }

  /**
   * #4930: the model-facing archive cascades over sub-agents too, but no tool acknowledgement
   * can approve losing work (#3950). Run before anything is interrupted or archived, this lists
   * the untracked files each sub-agent's snapshot archive would lose, and refuses a sub-agent the
   * delete policy would delete, as the lifecycle tool does for its target. When the tree has
   * sub-agents, it also lists the target's own lossy paths: the cascade archives the sub-agents
   * first, so the target's refusal at the sink would come after they were archived. The sink
   * rechecks each workspace, so a file created after this scan still refuses.
   */
  async preflightArchiveCascade(
    workspaceId: string,
    worktreeArchiveBehavior: WorktreeArchiveBehavior
  ): Promise<Result<ArchiveCascadePreflight>> {
    const descendants = this.listUnarchivedDescendants(workspaceId);
    if (descendants.length === 0) return Ok({ targetPaths: [], subagents: [] });
    if (descendants.some((descendant) => descendant.active)) {
      return Err(ACTIVE_DESCENDANT_ARCHIVE_ERROR);
    }
    const subagents: ArchiveCascadePreflight["subagents"] = [];
    for (const descendant of descendants) {
      const label = `sub-agent ${descendant.title} (${descendant.workspaceId})`;
      if (worktreeArchiveBehavior === "delete") {
        const metadata = await this.aiService.getWorkspaceMetadata(descendant.workspaceId);
        if (!metadata.success) return Err(`Cannot archive ${label}: ${metadata.error}`);
        if (archiveDeletesManagedWorktree(metadata.data, worktreeArchiveBehavior)) {
          return Err(
            `Worktree archive behavior is set to "Delete checkout", which would irreversibly delete the checkout of ${label} without user confirmation. Ask the user to archive this workspace manually or switch the archive behavior to "Keep" or "Snapshot".`
          );
        }
        continue;
      }
      const preflight = await this.preflightArchive(descendant.workspaceId, {
        worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
      });
      if (!preflight.success) return Err(`Cannot archive ${label}: ${preflight.error}`);
      if (preflight.data.kind === "confirm-lossy-untracked-files") {
        subagents.push({
          workspaceId: descendant.workspaceId,
          title: descendant.title,
          paths: preflight.data.paths,
        });
      }
    }
    const target = await this.preflightArchive(workspaceId, {
      worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
    });
    if (!target.success) return Err(target.error);
    return Ok({
      targetPaths: target.data.kind === "confirm-lossy-untracked-files" ? target.data.paths : [],
      subagents,
    });
  }

  /**
   * The user's archive preflight. It adds the untracked files each sub-agent's snapshot archive
   * would lose to the target's own, so one dialog confirms the whole cascade: without them the
   * archive refuses at the first lossy sub-agent and the user has no way to confirm it.
   */
  async preflightArchiveWithSubagents(
    workspaceId: string
  ): Promise<Result<ArchivePreflightResult>> {
    const worktreeArchiveBehavior = this.getWorktreeArchiveBehavior();
    // A "delete" archive snapshots nothing, and the cascade preflight refuses it for the
    // model-facing caller only.
    if (
      worktreeArchiveBehavior === "delete" ||
      this.listUnarchivedDescendants(workspaceId).length === 0
    ) {
      return await this.preflightArchive(workspaceId);
    }
    const cascade = await this.preflightArchiveCascade(workspaceId, worktreeArchiveBehavior);
    if (!cascade.success) return Err(cascade.error);
    const { targetPaths, subagents } = cascade.data;
    if (targetPaths.length === 0 && subagents.length === 0) return Ok({ kind: "ready" });
    return Ok({ kind: "confirm-lossy-untracked-files", paths: targetPaths, subagents });
  }

  /**
   * #4477: archiving a parent archives its unarchived sub-agents first, deepest-first, with the
   * parent's worktree archive behavior: "keep" archives them without touching their checkouts,
   * "delete" deletes their checkouts, "snapshot" snapshots them. The Coder archive policy applies
   * to the parent only. The descendants (and the parent, when its own archive takes the gate) are
   * gated in one sorted acquisition first, so a descendant that either backend is using refuses
   * the whole archive before anything is archived. Unarchiving the parent later leaves them
   * archived: the user restores each one on its own.
   */
  private async archiveWithDescendants(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<Result<ArchiveWorkspaceResult>> {
    // #4928: fence sub-agent creation before the listing below and before any destructive step.
    let claim: Result<string | undefined>;
    try {
      claim = await this.claimPendingArchive(workspaceId);
    } catch (error) {
      return Err(`Failed to archive workspace: ${getErrorMessage(error)}`);
    }
    if (!claim.success) return Err(claim.error);
    const archiveId = claim.data;
    this.fencedArchivesInFlight += 1;
    try {
      return await this.archiveWithDescendantsFenced(
        workspaceId,
        acknowledgedUntrackedPaths,
        options
      );
    } finally {
      // Committed archives cleared it in their archivedAt write; this reopens a refused one.
      if (archiveId != null) await this.releasePendingArchive(workspaceId, archiveId);
      this.fencedArchivesInFlight -= 1;
      this.retireRemovalInstanceIfIdle();
    }
  }

  /**
   * #4928: another backend's task creation cannot see this process's tree lock, so an archive
   * marks the row durably before it lists the sub-agents it cascades over: a creation committed
   * under the parent (or one of its descendants) refuses on the marker inside the same
   * cross-process config lock (assertParentAdmitsChild), so either it sees the marker or the
   * listing sees its child. Returns the marker's id, undefined when the workspace is not
   * registered (the archive then refuses on its own, so there is nothing to fence), or an error:
   * the row is id-less, it vanished before the locked edit, or another live process archives it.
   */
  private async claimPendingArchive(workspaceId: string): Promise<Result<string | undefined>> {
    // Strict on config.json alone (an unreadable config throws instead of reading as "not
    // registered"), and scoped to the target: no other row's session metadata is read.
    const config = this.config.loadConfigOrDefault({ throwOnError: true });
    if (findWorkspaceEntry(config, workspaceId)) return await this.writePendingArchive(workspaceId);
    // Not in config by id: unregistered, or an id-less (#4914) row whose id lives only in its
    // session metadata (lenient lookup: an unrelated malformed legacy session must not matter).
    // Such a row cannot carry a marker its sub-agents' creation walk would find (it follows ids),
    // so its archive refuses until a metadata listing records the id (any reload does).
    if (this.config.findWorkspace(workspaceId) == null) {
      // Unregistered only when no id-less row could be it: an unreadable legacy session must not
      // let its own archive run unfenced later.
      const hasIdlessRow = [...config.projects.values()].some((project) =>
        project.workspaces.some((row) => !row.id)
      );
      return hasIdlessRow ? Err(this.workspaceNotFoundError()) : Ok(undefined);
    }
    return Err(
      "This workspace's config entry has no ID yet (it predates workspace IDs), so it cannot be archived safely. Reload Xum so the ID is recorded, then archive it again."
    );
  }

  private async writePendingArchive(workspaceId: string): Promise<Result<string>> {
    const archiveId = crypto.randomUUID();
    // The pre-read found the row: losing it before this locked edit (another backend removed it,
    // and may register the same id again before the listing) must not let the archive run
    // unfenced, so a row missing here refuses.
    let outcome: Result<string> = Err(
      "Workspace was removed while its archive started; retry the archive."
    );
    await this.config.editConfig((config) => {
      const row = findWorkspaceEntry(config, workspaceId)?.workspace;
      if (row == null) return config;
      const held = row.pendingArchive;
      // This instance's own marker (an archive whose clean-up could not clear it) is retaken.
      if (held != null && held.instanceId !== this.removalInstanceId) {
        const verdict = judgeLifecycleMarkerOwner(held);
        if (!verdict.dead) {
          outcome = Err(
            `Workspace archive is already in progress in Xum process pid ${held.pid} ` +
              `(${verdict.why}); retry once it finishes.`
          );
          return config;
        }
      }
      row.pendingArchive = {
        archiveId,
        instanceId: this.removalInstanceId,
        pid: process.pid,
        identity: { ...getSelfIdentity() },
        at: new Date().toISOString(),
      };
      outcome = Ok(archiveId);
      return config;
    });
    return outcome;
  }

  /** Reopen sub-agent creation after an archive that did not commit (CAS on the marker). */
  private async releasePendingArchive(workspaceId: string, archiveId: string): Promise<void> {
    const holds = (config: ProjectsConfig) =>
      [...config.projects.values()].some((project) =>
        project.workspaces.some((row) => row.pendingArchive?.archiveId === archiveId)
      );
    try {
      // A committed archive cleared it in its archivedAt write: no second write then. Strict, so
      // an unreadable config falls through to the locked edit instead of reading as "gone".
      let held = true;
      try {
        held = holds(this.config.loadConfigOrDefault({ throwOnError: true }));
      } catch {
        // The edit below decides.
      }
      if (!held) return;
      await this.config.editConfig((config) => {
        for (const project of config.projects.values()) {
          for (const row of project.workspaces) {
            if (row.pendingArchive?.archiveId === archiveId) delete row.pendingArchive;
          }
        }
        return config;
      });
    } catch (error) {
      // The marker stays: this instance's next archive retakes it, and it stops refusing
      // creations once this process has exited.
      log.error("Failed to clear the archive marker after an archive", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async archiveWithDescendantsFenced(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<Result<ArchiveWorkspaceResult>> {
    const descendants = this.listUnarchivedDescendants(workspaceId);
    // Check after claiming pendingArchive so another backend cannot add a child or side chat
    // between the CLI's scope check and the archive.
    if (options?.singleWorkspaceOnly) {
      if (descendants.length > 0) {
        return Err(
          "Archiving would also archive other workspaces. Review them in the Xum archive dialog."
        );
      }
      if (this.sideChatIdsOf(workspaceId).length > 0) {
        return Err("Archiving would discard side chats. Review them in Xum before archiving.");
      }
    }
    if (descendants.length === 0) {
      return await this.archiveUnlocked(workspaceId, acknowledgedUntrackedPaths, options);
    }
    if (descendants.some((descendant) => descendant.active)) {
      return Err(ACTIVE_DESCENDANT_ARCHIVE_ERROR);
    }
    // One read of each policy for the whole tree, pinned for every archive below.
    const worktreeArchiveBehavior =
      options?.worktreeArchiveBehaviorOverride ?? this.getWorktreeArchiveBehavior();
    const coderWorkspaceArchiveBehavior =
      options?.coderWorkspaceArchiveBehaviorOverride ??
      this.config.loadConfigOrDefault().coderWorkspaceArchiveBehavior ??
      DEFAULT_CODER_ARCHIVE_BEHAVIOR;
    const parentMetadata = await this.cascadeArchivePreflight({
      workspaceId,
      descendantIds: descendants.map((descendant) => descendant.workspaceId),
      worktreeArchiveBehavior,
      coderWorkspaceArchiveBehavior,
    });
    if (!parentMetadata.success) return Err(parentMetadata.error);
    const parentGated = archiveTakesMutationGate(
      parentMetadata.data,
      worktreeArchiveBehavior,
      coderWorkspaceArchiveBehavior
    );
    let gate: Result<() => Promise<void>>;
    try {
      gate = await this.acquireStructuralMutationGate(
        [
          ...descendants.map((descendant) => descendant.workspaceId),
          ...(parentGated ? [workspaceId] : []),
        ],
        ARCHIVE_OWN_ACTIVITY_POLICY
      );
    } catch (error) {
      return Err(`Failed to archive workspace: ${getErrorMessage(error)}`);
    }
    if (!gate.success) return Err(`Cannot archive workspace: ${gate.error}`);
    const archivedDescendantIds: string[] = [];
    try {
      for (const descendant of descendants) {
        const failure = await this.archiveCascadeDescendant(
          descendant.workspaceId,
          worktreeArchiveBehavior,
          options
        );
        if (failure != null) {
          return Err(
            `Cannot archive sub-agent ${descendant.title} (${descendant.workspaceId}): ${failure}`
          );
        }
        archivedDescendantIds.push(descendant.workspaceId);
      }
      return await this.archiveUnlocked(workspaceId, acknowledgedUntrackedPaths, {
        ...options,
        worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
        coderWorkspaceArchiveBehaviorOverride: coderWorkspaceArchiveBehavior,
        mutationGateHeld: parentGated,
      });
    } finally {
      await gate.data().catch((error: unknown) => {
        log.warn("Failed to release the sub-agent tree's mutation gate after archive", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
      // Descendants bypass archive(). Clean their side chats even if a later archive failed,
      // after releasing the shared-checkout mutation gates that removal needs to acquire.
      // The task-tree lock remains held, so nested removal must not reacquire that lock.
      for (const id of archivedDescendantIds) await this.removeSideChatsOf(id, true);
    }
  }

  /**
   * The cascade root's metadata, or why the cascade must not start. A cascade archives the
   * workspaces a workspace created before it (#8700), so a shared workspace among them would stop
   * counting as living before its lender's archive deletes the checkout it works in. The
   * lent-checkout refusal therefore runs here, over the borrowers living before the cascade
   * archives anything, for each workspace whose archive deletes its checkout.
   */
  private async cascadeArchivePreflight(cascade: {
    workspaceId: string;
    descendantIds: readonly string[];
    worktreeArchiveBehavior: WorktreeArchiveBehavior;
    coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
  }): Promise<Result<WorkspaceMetadata>> {
    const metadata = await this.aiService.getWorkspaceMetadata(cascade.workspaceId);
    if (!metadata.success) return Err(metadata.error);
    const refusal = await this.cascadeLentCheckoutRefusal({ ...cascade, metadata: metadata.data });
    return refusal == null ? Ok(metadata.data) : Err(refusal);
  }

  private async cascadeLentCheckoutRefusal(cascade: {
    workspaceId: string;
    metadata: WorkspaceMetadata;
    descendantIds: readonly string[];
    worktreeArchiveBehavior: WorktreeArchiveBehavior;
    coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
  }): Promise<string | undefined> {
    const rootRefusal = this.archiveDeletionRefusal({
      workspaceId: cascade.workspaceId,
      metadata: cascade.metadata,
      worktreeArchiveBehavior: cascade.worktreeArchiveBehavior,
      remoteBoxBehavior: remoteBoxArchiveBehavior(
        cascade.metadata,
        cascade.coderWorkspaceArchiveBehavior
      ),
      forbidCoderWorkspaceDeletion: false,
    });
    if (rootRefusal != null) return rootRefusal;
    for (const descendantId of cascade.descendantIds) {
      const metadata = await this.aiService.getWorkspaceMetadata(descendantId);
      // archiveCascadeDescendant keeps every descendant's Coder workspace.
      const refusal = this.archiveDeletionRefusal({
        workspaceId: descendantId,
        metadata: metadata.success ? metadata.data : undefined,
        worktreeArchiveBehavior: cascade.worktreeArchiveBehavior,
        remoteBoxBehavior: "keep",
        forbidCoderWorkspaceDeletion: false,
      });
      if (refusal != null) return refusal;
    }
    return undefined;
  }

  /**
   * Archive one sub-agent of a cascade under the tree's held gate and pinned behavior. Returns
   * why it refused, or null once it is archived.
   */
  private async archiveCascadeDescendant(
    descendantId: string,
    worktreeArchiveBehavior: WorktreeArchiveBehavior,
    options: ArchiveWorkspaceOptions | undefined
  ): Promise<string | null> {
    const result = await this.archiveUnlocked(
      descendantId,
      options?.acknowledgedSubagentUntrackedPaths?.[descendantId],
      {
        // A model-facing caller's fail-closed checks apply to every sub-agent (#4930); the
        // user-facing archive passes none of them.
        forbidWorktreeCheckoutDeletion: options?.forbidWorktreeCheckoutDeletion,
        refuseLiveUserActivity: options?.refuseLiveUserActivity,
        forbidCoderWorkspaceDeletion: options?.forbidCoderWorkspaceDeletion,
        worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
        coderWorkspaceArchiveBehaviorOverride: "keep",
        mutationGateHeld: true,
      }
    );
    if (!result.success) return result.error;
    // Untracked files that the user did not confirm (or that appeared after the confirmation)
    // refuse; the dialog's retry preflights again and lists them.
    return result.data.kind === "archived"
      ? null
      : "its untracked files would be lost by the snapshot archive and were not confirmed; archive again to review them";
  }

  /**
   * Internal entry point for task orchestration callers that already hold the task-tree lifecycle
   * lock. The model-facing workspace lifecycle path pre-acquires that lock before its own
   * lifecycle locks to preserve the global lock order (task-tree → task-creation mutex →
   * workspace lifecycle), so the sink must not re-acquire it. It cascades over the workspace's
   * sub-agents like archive() does (#4930).
   */
  async archiveWhileTaskTreeLocked(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<Result<ArchiveWorkspaceResult>> {
    const result = await this.archiveWithDescendants(
      workspaceId,
      acknowledgedUntrackedPaths,
      options
    );
    if (!options?.singleWorkspaceOnly)
      await this.removeSideChatsAfterArchive(workspaceId, result, true);
    return result;
  }

  /**
   * Archive a workspace. Archived workspaces are hidden from the main sidebar
   * but can be viewed on the project page.
   *
   * If init is still running, we abort it before archiving so we don't leave
   * orphaned post-create work running in the background.
   *
   * Returns a typed confirmation result instead of a generic error when the current
   * untracked-file set must be re-reviewed before a lossy snapshot archive can proceed.
   */
  private async archiveUnlocked(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<Result<ArchiveWorkspaceResult>> {
    if (this.shuttingDown) return Err("Server is shutting down");
    this.archivingWorkspaces.add(workspaceId);
    let admissionHold: Disposable | undefined;
    let backgroundAdmissionSeal: Disposable | undefined;
    let releaseMutationGate: (() => Promise<void>) | undefined;

    try {
      // Fail-closed live-activity gate for model-facing callers. This check and the
      // archivingWorkspaces.add above run in one synchronous block, pairing with the
      // synchronous entry guards in sendMessage: a send whose entry block ran first is
      // visible here (sendPreflight.sends or a registered stream) and refuses the archive;
      // a send entering later observes archivingWorkspaces and is refused instead.
      if (options?.refuseLiveUserActivity === true) {
        const liveActivity = this.listLiveWorkspaceActivity(workspaceId);
        const activityLabels: string[] = [];
        if (liveActivity.streaming) activityLabels.push("an active stream");
        if (this.sendPreflight.hasSendInPreflight(workspaceId)) {
          activityLabels.push("a message send in progress");
        }
        activityLabels.push(...this.operationAdmission.inFlightOperationLabels(workspaceId));
        if (liveActivity.queuedMessages) activityLabels.push("queued messages");
        if (liveActivity.backgroundBashProcesses) {
          activityLabels.push("running background bash processes");
        }
        if (liveActivity.terminalSessions) activityLabels.push("open terminal sessions");
        if (liveActivity.desktopViewers) activityLabels.push("an open desktop viewer or popout");
        // Workflow admissions pair with this gate (see workflowArchiveAdmission): an admission
        // whose synchronous entry ran first is counted here; one entering later observes the
        // archivingWorkspaces guard registered in the constructor and refuses.
        if (hasInProcessWorkflowWork(workspaceId)) {
          activityLabels.push("a workflow run starting or running");
        }
        if (activityLabels.length > 0) {
          return Err(
            `Workspace has live activity (${activityLabels.join(", ")}) that archiving would terminate. Wait for it to finish or ask the user to archive manually.`
          );
        }
        // Hold the session's turn admission for the remainder of the archive: queued entries
        // dispatch through AgentSession's internal send path, which bypasses
        // WorkspaceService.sendMessage's archived guard, so without the hold a message queued
        // during this operation could start a hidden stream after archivedAt persists. Armed
        // synchronously with the checks above and released in this function's finally; the
        // post-arm recheck mirrors acquireContextMutationAdmissionGuard's pairing argument (a
        // turn admitted first is observed here; a turn admitted later observes the block).
        const session = this.getOrCreateSession(workspaceId);
        admissionHold = session.holdTurnAdmission();
        if (session.hasActiveOrPendingTurnWork() || this.aiService.isStreaming(workspaceId)) {
          return Err(
            "Workspace has pending turn work that archiving would terminate. Wait for it to finish or ask the user to archive manually."
          );
        }
        // Post-arm workflow recheck: an admission that entered before archivingWorkspaces was
        // armed either still holds its in-process admission (caught synchronously above) or
        // released it only after a durably active run record existed (caught here); admissions
        // entering later observe the armed guard and refuse. This closes the window between
        // the caller's earlier active-run snapshot and this sink.
        if (
          (await this.agentTaskIntegration?.hasActiveTopLevelWorkflowRunsForWorkspace(
            workspaceId
          )) === true
        ) {
          return Err(
            "Workspace has active workflow runs that archiving would orphan. Wait for them to finish or ask the user to archive manually."
          );
        }
        // Crash-orphan background processes: nohup/setsid children of a previous app session
        // survive an unclean shutdown while the manager's in-memory map (checked in the
        // synchronous gate above) resets. Orphans are static post-crash artifacts, not racing
        // admissions, so this sink recheck is defense-in-depth against callers that skipped
        // the fresh pre-gate.
        if (
          await this.backgroundProcessManager.hasOrphanedRunningBackgroundProcesses(workspaceId, {
            extraRecordDirs: this.extraBgRecordDirsForWorkspace(workspaceId),
          })
        ) {
          return Err(
            "Workspace has background processes surviving from a previous app session that archiving could strand. Terminate them or ask the user to archive manually."
          );
        }
      }
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }
      if (
        this.agentTaskIntegration?.hasActiveDescendantAgentTasksForWorkspace(workspaceId) === true
      ) {
        return Err(ACTIVE_DESCENDANT_ARCHIVE_ERROR);
      }
      const initState = this.initStateManager.getInitState(workspaceId);
      if (initState?.status === "running") {
        // Archiving should not leave post-create setup running in the background.
        const initAbortController = this.initAbortControllers.get(workspaceId);
        if (initAbortController) {
          initAbortController.abort();
          this.initAbortControllers.delete(workspaceId);
        }

        this.initStateManager.clearInMemoryState(workspaceId);
        // The running record startInit persisted would otherwise read as an app exit on replay.
        await this.initStateManager.deleteInitStatus(workspaceId);

        // Clearing init state prevents init-end from firing (createInitLogger.logComplete() bails when
        // state is missing). If archiving fails before we persist archivedAt (e.g., beforeArchive hook
        // error), ensure the sidebar doesn't stay stuck on isInitializing/"Cancel creation".
        try {
          const allMetadata = await this.config.getAllWorkspaceMetadata();
          const updatedMetadata = allMetadata.find((m) => m.id === workspaceId);
          if (updatedMetadata) {
            const enrichedMetadata = this.enrichFrontendMetadata(updatedMetadata);
            this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
          }
        } catch (error) {
          log.debug("Failed to emit metadata after init cancellation during archive", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      }

      // The abort above only signals: the fire-and-forget init hook process (create/
      // createMulti/fork) may still be writing to the checkout or reconnecting. Wait for its
      // retained settlement — a deterministic exit signal, not a timer — before snapshot
      // capture, checkout deletion, or Coder hooks can proceed under it. Checked outside the
      // init-state branch because state may already be cleared while the process is exiting;
      // the retained promise never rejects.
      const initSettlement = this.initSettlementPromises.get(workspaceId);
      if (initSettlement != null) {
        await initSettlement;
      }

      const { projectPath, workspacePath } = workspace;
      // Prefer the caller's pinned behavior: model-facing callers make interruption and
      // eligibility decisions against one read, and the sink honoring that same read keeps the
      // whole operation coherent under concurrent settings flips.
      const worktreeArchiveBehavior =
        options?.worktreeArchiveBehaviorOverride ?? this.getWorktreeArchiveBehavior();
      const forbidDeleteCheckNeeded =
        options?.forbidWorktreeCheckoutDeletion === true && worktreeArchiveBehavior === "delete";
      const snapshotBehaviorEnabled =
        !this.isSharedTaskWorkspace(workspaceId) &&
        worktreeArchiveBehavior === "snapshot" &&
        this.worktreeArchiveSnapshotService != null;

      let beforeArchiveMetadata: WorkspaceMetadata | undefined;
      if (this.workspaceLifecycleHooks || snapshotBehaviorEnabled || forbidDeleteCheckNeeded) {
        const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
        if (!metadataResult.success) {
          return Err(metadataResult.error);
        }
        beforeArchiveMetadata = metadataResult.data;
      }

      // Enforced at the sink, not just in callers: this read is the same snapshot passed to the
      // afterArchive worktree-deletion hook, so a concurrent settings flip cannot slip a
      // checkout deletion past a caller that forbade it. Scoped to targets the worktree
      // archive hook would actually delete (managed worktrees not shared via isolation:none);
      // for other runtimes the delete policy cannot destroy a checkout, so it must not make
      // reversible archive unavailable. Fails closed when metadata is unavailable.
      if (forbidDeleteCheckNeeded) {
        const runsManagedWorktreeDeletion =
          beforeArchiveMetadata == null ||
          (isWorktreeRuntime(beforeArchiveMetadata.runtimeConfig) &&
            beforeArchiveMetadata.taskIsolation !== "none");
        if (runsManagedWorktreeDeletion) {
          return Err(
            'Worktree archive behavior is set to "Delete checkout", which this caller forbids because it deletes the checkout without user confirmation.'
          );
        }
      }

      // Snapshot the Coder archive policy once: the before-archive hook receives this same
      // value, so a settings flip cannot slip a remote deletion past the guard below. Callers
      // that already pinned a read before committing to the archive (e.g. before interrupting
      // turns) pass it as an override so the whole operation honors one policy.
      const coderWorkspaceArchiveBehavior =
        options?.coderWorkspaceArchiveBehaviorOverride ??
        this.config.loadConfigOrDefault().coderWorkspaceArchiveBehavior ??
        DEFAULT_CODER_ARCHIVE_BEHAVIOR;
      const remoteBoxBehavior = remoteBoxArchiveBehavior(
        beforeArchiveMetadata,
        coderWorkspaceArchiveBehavior
      );
      const deletionRefusal = this.archiveDeletionRefusal({
        workspaceId,
        metadata: beforeArchiveMetadata,
        worktreeArchiveBehavior,
        remoteBoxBehavior,
        forbidCoderWorkspaceDeletion: options?.forbidCoderWorkspaceDeletion === true,
      });
      if (deletionRefusal != null) return Err(deletionRefusal);

      const canSnapshotManagedWorktree =
        snapshotBehaviorEnabled &&
        beforeArchiveMetadata != null &&
        isWorktreeRuntime(beforeArchiveMetadata.runtimeConfig);
      const shouldSkipSnapshotCapture =
        canSnapshotManagedWorktree &&
        beforeArchiveMetadata != null &&
        Array.isArray(beforeArchiveMetadata.projects) &&
        beforeArchiveMetadata.projects.length > 1;
      const needsSnapshotCapture = canSnapshotManagedWorktree && !shouldSkipSnapshotCapture;

      // Native terminals and external editors are detached and untrackable (see
      // hasUntrackableExternalAppOpen): when this archive would capture a snapshot and remove
      // the managed worktree — or stop a dedicated remote Coder workspace the user may still
      // be connected to through such an app — a model-driven archive must not pull the
      // environment out from under a user's live shell or editor. Mirrors the lifecycle
      // caller's early refusal against the same pinned behavior reads. ("delete" for a
      // dedicated Coder workspace is refused outright above, so non-"keep" here means stop.)
      const stopsDedicatedCoderWorkspace = remoteBoxBehavior !== "keep";
      if (
        options?.refuseLiveUserActivity === true &&
        (needsSnapshotCapture || stopsDedicatedCoderWorkspace) &&
        (await this.hasUntrackableExternalAppOpen(workspaceId))
      ) {
        return Err(
          "A native terminal or external editor was opened for this workspace and its lifetime cannot be tracked; the archive policy would remove the checkout or stop the dedicated remote Coder workspace under it. Ask the user to archive this workspace manually."
        );
      }

      // #4476: an archive that deletes the checkout (snapshot or delete behavior) refuses while
      // another backend uses the workspace or its shared sub-agents. Keep-mode archive is not a
      // structural mutation. This backend's own stream, terminals and MCP servers keep today's
      // handling (stopped below), and so do its own background processes and in-flight one-off
      // commands (#4857; a model-facing archive refuses those itself). Its own init hook was
      // aborted and awaited above, so a lease still held here is a new one and refuses.
      // #4871: stopping or deleting a dedicated Coder workspace (runBeforeArchive) ends the other
      // backend's activity in it just the same, so it takes the gate with the same policy.
      // A parent archive may already hold this gate (#4477, see archiveWithDescendants).
      if (
        beforeArchiveMetadata != null &&
        archiveTakesMutationGate(
          beforeArchiveMetadata,
          worktreeArchiveBehavior,
          coderWorkspaceArchiveBehavior
        )
      ) {
        if (options?.mutationGateHeld !== true) {
          const gate = await this.acquireStructuralMutationGate(
            workspaceId,
            ARCHIVE_OWN_ACTIVITY_POLICY
          );
          if (!gate.success) return Err(`Cannot archive workspace: ${gate.error}`);
          releaseMutationGate = gate.data;
        }
        const reloaded = await this.archiveMetadataUnderGate({
          workspaceId,
          worktreeArchiveBehavior,
          remoteBoxBehavior,
          forbidCoderWorkspaceDeletion: options?.forbidCoderWorkspaceDeletion === true,
        });
        if (!reloaded.success) return Err(reloaded.error);
        beforeArchiveMetadata = reloaded.data;
      }

      if (needsSnapshotCapture && beforeArchiveMetadata) {
        // The lossy list counts a staged attachment as kept only with a mirror copy (#4895), so
        // backfill before asking; otherwise a pre-mirror upload the chat references reads as lost
        // and a model-driven archive (no acknowledged paths) refuses. Repeated before capture.
        if (isWorktreeRuntime(beforeArchiveMetadata.runtimeConfig)) {
          await this.backfillStagedAttachmentMirrorBeforeSnapshot(
            workspaceId,
            beforeArchiveMetadata
          );
        }
        const initialArchiveConfirmationResult = await this.getArchiveUntrackedFilesConfirmation({
          workspaceId,
          workspaceMetadata: beforeArchiveMetadata,
          acknowledgedUntrackedPaths,
        });
        if (!initialArchiveConfirmationResult.success) {
          return Err(initialArchiveConfirmationResult.error);
        }
        if (initialArchiveConfirmationResult.data) {
          return Ok(initialArchiveConfirmationResult.data);
        }
      }

      // Archive stops this backend's own background processes (ARCHIVE_OWN_ACTIVITY_POLICY)
      // before the hooks below stop the runtime and before any checkout deletion, and keeps new
      // spawns and fg->bg migrations refused until it settles (a spawn waiting for its
      // record name is pending, so cleanup() waits for it). A cleanup that throws fails the
      // archive in the catch below, before anything is persisted or deleted. Like a failing
      // hook, a failed archive leaves the processes stopped: recoverable, unlike a process
      // running in a deleted checkout. stopLiveWorkspaceActivityForArchive cleans up again
      // once the stream is stopped.
      backgroundAdmissionSeal = this.backgroundProcessManager.sealAdmissions(workspaceId);
      // A process that outlives the archive (setsid, tmux) keeps no bridge.
      this.xumToolBridge.revokeWorkspace(workspaceId);
      await this.backgroundProcessManager.cleanup(workspaceId, {
        failClosedAfterDrainTimeout: true,
      });

      // Project cleanup needs the checkout before runtime hooks stop or delete it.
      await runProjectLifecycleHook({
        hook: "archive",
        workspaceId,
        workspacePath,
        metadata: beforeArchiveMetadata,
        config: this.config,
        secretsStore: this.secretsStore,
      });

      // Lifecycle hooks run *before* we persist archivedAt.
      //
      // NOTE: Archiving is typically a quick UI action, but it can fail if a hook needs to perform
      // cleanup (e.g., stopping a dedicated mux-created Coder workspace) and that cleanup fails.
      if (this.workspaceLifecycleHooks && beforeArchiveMetadata) {
        const hookResult = await this.workspaceLifecycleHooks.runBeforeArchive({
          workspaceId,
          workspaceMetadata: beforeArchiveMetadata,
          coderWorkspaceArchiveBehavior,
          // Model-facing archives (refuseLiveUserActivity) must not stop a running remote
          // workspace under a surviving detached job the host-local orphan scans cannot see.
          refuseStopUnderUnverifiedRemoteJobs: options?.refuseLiveUserActivity === true,
        });
        if (!hookResult.success) {
          return Err(hookResult.error);
        }
      }

      let capturedWorktreeSnapshot: WorktreeArchiveSnapshot | undefined;
      if (
        needsSnapshotCapture &&
        beforeArchiveMetadata &&
        isWorktreeRuntime(beforeArchiveMetadata.runtimeConfig)
      ) {
        const latestArchiveConfirmationResult = await this.getArchiveUntrackedFilesConfirmation({
          workspaceId,
          workspaceMetadata: beforeArchiveMetadata,
          acknowledgedUntrackedPaths,
        });
        if (!latestArchiveConfirmationResult.success) {
          return Err(latestArchiveConfirmationResult.error);
        }
        if (latestArchiveConfirmationResult.data) {
          return Ok(latestArchiveConfirmationResult.data);
        }

        if (acknowledgedUntrackedPaths != null) {
          log.info("Archive proceeding with acknowledged lossy untracked files", {
            workspaceId,
            acknowledgedPaths: acknowledgedUntrackedPaths,
          });
        }

        await this.closeDesktopSessionBestEffort(workspaceId, "archive");
        await this.stopLiveWorkspaceActivityForArchive(workspaceId);
        await this.backfillStagedAttachmentMirrorBeforeSnapshot(workspaceId, beforeArchiveMetadata);

        // Pass acknowledgedUntrackedPaths to capture so it re-verifies at capture time,
        // closing the remaining race window between the final confirmation check and the
        // actual snapshot capture work.
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        const captureResult = await this.worktreeArchiveSnapshotService!.captureSnapshotForArchive({
          workspaceId,
          workspaceMetadata: beforeArchiveMetadata,
          acknowledgedUntrackedPaths,
        });
        if (!captureResult.success) {
          if (isArchiveLossyUntrackedFilesConfirmation(captureResult.error)) {
            return Ok(captureResult.error);
          }
          return Err(captureResult.error);
        }
        capturedWorktreeSnapshot = captureResult.data;
      }

      await this.endActivityBeforeArchiveWrite(workspaceId, {
        desktopSessionClosed: needsSnapshotCapture,
      });

      // Set when this archive's write interrupted a shared-desktop child task.
      let interruptedSharedDesktopTask = false;
      await this.config.editConfig((config) => {
        const workspaceEntry = findWorkspaceByIdOrPath(config, workspaceId, {
          projectPath,
          workspacePath,
        });
        if (workspaceEntry) {
          workspaceEntry.archivedAt = nextArchiveTimestamp(workspaceEntry.unarchivedAt);
          workspaceEntry.workspaceCliGeneration = null;
          // This archive's sub-agent fence (#4928, claimPendingArchive) ends with it.
          if (workspaceEntry.pendingArchive?.instanceId === this.removalInstanceId) {
            delete workspaceEntry.pendingArchive;
          }
          // A shared-desktop child releases the owner's desktop in the same edit.
          interruptedSharedDesktopTask = settleArchivedSharedDesktopTask(workspaceEntry);
          // Archiving clears the pin; unarchive does not restore it.
          delete workspaceEntry.pinnedAt;
          if (capturedWorktreeSnapshot) {
            workspaceEntry.worktreeArchiveSnapshot = capturedWorktreeSnapshot;
          } else {
            delete workspaceEntry.worktreeArchiveSnapshot;
          }
        }
        return config;
      });
      // Only now that the archive is durable (#4883): a snapshot capture that asked for
      // confirmation or failed returned above with the native terminals and editors still
      // counted as in use.
      await this.releaseExternalAppUseLeases(workspaceId);

      // Startup housekeeping may still be recovering this chat in a transient session whose
      // stream has not started yet, so the stream stop cannot see it. Disposing it once
      // archivedAt is durable stops its pending auto-retry or follow-up dispatch; a session the
      // scheduling loop creates later sees the archived entry and is never started.
      const transientRecoverySession = this.transientStartupRecoverySessions.get(workspaceId);
      if (transientRecoverySession) {
        await this.disposeSession(workspaceId);
      }

      // Set when post-persistence teardown failed: the archive stays successful (archivedAt is
      // durable), but the afterArchive hooks, which delete the checkout, are skipped.
      let liveActivityStopFailed = false;
      if (!needsSnapshotCapture) {
        try {
          await this.stopLiveWorkspaceActivityForArchive(workspaceId);
        } catch (error) {
          liveActivityStopFailed = true;
          log.warn("Failed to stop live workspace activity after archive persistence", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      }
      // That interruption owes its goal pause (markChildGoalPauseOwed). Settle it as every other
      // termination does, so the Goal tab does not show a fenced goal as active (#5411): only
      // after live activity stopped, since the pause appends a boundary row to the history.
      if (interruptedSharedDesktopTask) {
        await this.agentTaskIntegration?.settleOwedChildGoalPause(workspaceId);
      }

      // DevTools debug logs can be huge and are only useful for live workspaces; drop them
      // once the archived state is durable (worst case after unarchive is an empty DevTools
      // panel). Best-effort: archive stays successful even if this fails — the startup sweep
      // in initialize() retries for archived workspaces.
      try {
        await this.devToolsService?.removeWorkspaceData(workspaceId);
      } catch (error) {
        log.debug("Failed to remove DevTools log after archive", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }

      // Emit updated metadata
      const allMetadata = await this.config.getAllWorkspaceMetadata();
      const updatedMetadata = allMetadata.find((m) => m.id === workspaceId);
      if (updatedMetadata) {
        const enrichedMetadata = this.enrichFrontendMetadata(updatedMetadata);
        this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
      }

      // Lifecycle hooks run after we persist archivedAt.
      //
      // Why best-effort: Archive should stay successful once the archived state is durable, even if
      // follow-up cleanup like managed worktree deletion fails.
      if (liveActivityStopFailed) {
        log.warn("Keeping the checkout of an archived workspace whose activity did not stop", {
          workspaceId,
        });
      } else if (this.workspaceLifecycleHooks) {
        let hookMetadata: WorkspaceMetadata | undefined = updatedMetadata;
        if (!hookMetadata) {
          const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
          if (!metadataResult.success) {
            log.debug("Failed to load workspace metadata for afterArchive hook", {
              workspaceId,
              error: metadataResult.error,
            });
          } else {
            hookMetadata = metadataResult.data;
          }
        }

        if (hookMetadata) {
          await this.workspaceLifecycleHooks.runAfterArchive({
            workspaceId,
            workspaceMetadata: hookMetadata,
            // Same read that decided snapshot capture above; keeps the deletion decision
            // consistent with the capture decision under concurrent settings changes.
            worktreeArchiveBehavior,
          });
          await this.emitCurrentWorkspaceMetadata(workspaceId);
        }
      }

      // Dream trigger (PRD #3534): final consolidation pass — last chance to
      // promote durable workspace-scope lessons to the narrowest available scope
      // before the workspace's memory dies with it. Fire-and-forget; never blocks archive.
      this.memoryConsolidationService?.triggerInBackground(workspaceId, "archive");

      // Plugin hooks re-register lazily on the next send after un-archive, so
      // disposal here only frees runtimes and spine middleware. Never throws.
      await agentPluginHookService.disposeWorkspace(workspaceId);
      await codexPluginHookService.disposeWorkspace(workspaceId);

      await this.syncCodeWorkspaceFiles({
        projectPath,
        projects: beforeArchiveMetadata?.projects,
        subProjectPath: beforeArchiveMetadata?.subProjectPath,
      });
      eventSpine.emit("workspace.archived", { workspaceId });
      return Ok({ kind: "archived" as const });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to archive workspace: ${message}`);
    } finally {
      await releaseMutationGate?.().catch((error: unknown) => {
        log.warn("Failed to release the mutation gate after archive", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
      admissionHold?.[Symbol.dispose]();
      backgroundAdmissionSeal?.[Symbol.dispose]();
      this.archivingWorkspaces.delete(workspaceId);
    }
  }

  /**
   * Unarchive a workspace. Restores it to the main sidebar view.
   */
  async unarchive(workspaceId: string, options?: UnarchiveWorkspaceOptions): Promise<Result<void>> {
    // Serialize with archive under the same task-tree lifecycle lock: an unarchive admitted
    // while an archive is still running its post-persist cleanup (e.g. worktree deletion after
    // a snapshot) could restore a checkout the archive hook then removes, leaving a visible
    // workspace with a missing checkout.
    return await this.withTaskTreeLifecycleLock(workspaceId, async () =>
      this.unarchiveUnlocked(workspaceId, options)
    );
  }

  /**
   * Internal entry point for task orchestration callers that already hold the task-tree lifecycle
   * lock (the model-facing unarchive path pre-acquires it for lock ordering; agent-task
   * ancestry unarchive runs under the send path's tree lock).
   */
  async unarchiveWhileTaskTreeLocked(workspaceId: string): Promise<Result<void>> {
    return await this.unarchiveUnlocked(workspaceId);
  }

  /**
   * Best effort (#4748): put unarchivedAt back to its value before this unarchive, unless a
   * later edit already replaced it. A failed rollback must not replace the restore error, and
   * the UI still needs what disk now says.
   */
  private async rollBackUnarchive(target: {
    workspaceId: string;
    projectPath: string;
    workspacePath: string;
    previousUnarchivedAt: string | undefined;
    persistedUnarchivedAt: string;
  }): Promise<void> {
    const { workspaceId, projectPath, workspacePath, previousUnarchivedAt, persistedUnarchivedAt } =
      target;
    await this.config
      .editConfig((config) => {
        const projectConfig = config.projects.get(projectPath);
        const workspaceEntry =
          projectConfig?.workspaces.find((w) => w.id === workspaceId) ??
          projectConfig?.workspaces.find((w) => w.path === workspacePath);
        if (workspaceEntry?.unarchivedAt === persistedUnarchivedAt) {
          workspaceEntry.workspaceCliGeneration = null;
          if (previousUnarchivedAt === undefined) {
            delete workspaceEntry.unarchivedAt;
          } else {
            workspaceEntry.unarchivedAt = previousUnarchivedAt;
          }
        }
        return config;
      })
      .catch((rollbackError: unknown) => {
        log.warn("Failed to roll back unarchive after a failed snapshot restore", {
          workspaceId,
          error: getErrorMessage(rollbackError),
        });
      });
    await this.emitCurrentWorkspaceMetadata(workspaceId);
  }

  /**
   * Restore the worktree archive snapshot of a workspace whose unarchive just persisted. When
   * the restore fails, the unarchive is rolled back (unarchivedAt goes back to its previous
   * value, if no later edit replaced it) so the workspace stays archived with its snapshot.
   */
  private async restoreArchiveSnapshotAfterUnarchive(
    snapshotService: WorktreeArchiveSnapshotLifecycleService,
    target: {
      workspaceId: string;
      projectPath: string;
      workspacePath: string;
      hookMetadata: WorkspaceMetadata;
      previousUnarchivedAt: string | undefined;
      persistedUnarchivedAt: string | undefined;
    }
  ): Promise<Result<void>> {
    const { workspaceId, hookMetadata, persistedUnarchivedAt } = target;
    // Durable before restore can recreate the checkout: a crash before rehydration finishes
    // leaves the workspace unarchived, so only the startup sweep can finish the job (#4850).
    await this.markStagedAttachmentRehydrationPending(workspaceId, hookMetadata);
    const restoreResult = await snapshotService.restoreSnapshotAfterUnarchive({
      workspaceId,
      workspaceMetadata: hookMetadata,
    });
    if (!restoreResult.success) {
      log.debug("Failed to restore worktree archive snapshot during unarchive", {
        workspaceId,
        error: restoreResult.error,
      });
      // The workspace goes back to archived; the next unarchive marks it again.
      await this.clearStagedAttachmentRehydrationPending(workspaceId);
      if (persistedUnarchivedAt) {
        await this.rollBackUnarchive({ ...target, persistedUnarchivedAt });
      }
      return Err(restoreResult.error);
    }
    if (restoreResult.data === "restored") {
      await this.rehydrateStagedAttachmentsAfterSnapshotRestore(workspaceId, hookMetadata);
    } else {
      await this.clearStagedAttachmentRehydrationPending(workspaceId);
    }
    return Ok(undefined);
  }

  /**
   * A shared task target works in another workspace's checkout, so it unarchives only into one
   * that is there. While the owner is archived or gone the checkout may not be (an archive
   * snapshots or deletes it once no living target borrows it). An owner unarchived after a delete
   * archive, or whose archived worktree was deleted, has none either, so the checkout itself is
   * checked, on the target's own runtime (an SSH checkout on its host).
   */
  private async unarchiveCheckoutRefusal(workspaceId: string): Promise<string | undefined> {
    const lent = sharedCheckoutOwner(this.config.loadConfigOrDefault().projects, workspaceId);
    if (lent == null) return undefined;
    const { owner } = lent;
    if (owner == null) {
      return 'Cannot unarchive: this workspace works in another workspace\'s checkout (isolation "none"), and that workspace was removed with its checkout. Remove this workspace instead.';
    }
    if (isWorkspaceArchived(owner.archivedAt, owner.unarchivedAt)) {
      return `Cannot unarchive: this workspace works in the checkout of ${describeWorkspaceRow(owner)}, which is archived. Unarchive that workspace first.`;
    }
    const missing = await this.missingCheckout(workspaceId);
    return missing == null
      ? undefined
      : `Cannot unarchive: this workspace works in the checkout of ${describeWorkspaceRow(owner)} at ${missing.path}, which is missing or unreachable (${missing.error}). Restore that checkout first, or remove this workspace.`;
  }

  /** This workspace's checkout and the error, when the workspace's own runtime cannot stat it. */
  private async missingCheckout(
    workspaceId: string
  ): Promise<{ path: string; error: string } | undefined> {
    const metadata = await this.config.findWorkspaceMetadata(workspaceId);
    if (metadata?.namedWorkspacePath == null) return undefined;
    try {
      await createRuntimeForWorkspace(metadata).stat(metadata.namedWorkspacePath);
      return undefined;
    } catch (error) {
      return { path: metadata.namedWorkspacePath, error: getErrorMessage(error) };
    }
  }

  /**
   * Admission for committing an unarchive: the shared-checkout check, the guard, and that check
   * again under the guard. Another backend's archive that deletes the owner's checkout gates this
   * workspace too (acquireStructuralMutationGate covers the shared workspaces in that checkout),
   * so it refuses this guard, or sees it and refuses, or finished first and is seen by the second
   * check. The first one gives the reason before a busy guard could hide it.
   */
  private async acquireUnarchiveAdmission(
    workspaceId: string
  ): Promise<Result<() => Promise<void>>> {
    const checkoutRefusal = await this.unarchiveCheckoutRefusal(workspaceId);
    if (checkoutRefusal != null) return Err(checkoutRefusal);
    const guard = await this.acquireUnarchiveGuard(workspaceId);
    if (!guard.success) return guard;
    let lateRefusal: string | undefined;
    try {
      lateRefusal = await this.unarchiveCheckoutRefusal(workspaceId);
    } catch (error) {
      await guard.data();
      throw error;
    }
    if (lateRefusal == null) return guard;
    await guard.data();
    return Err(lateRefusal);
  }

  /**
   * The guard an unarchive commits under. Returns the release for whichever it took: a workspace
   * use lease for a keep-mode unarchive (#4871), or the structural mutation gate when a snapshot
   * must be restored (#4476).
   */
  private async acquireUnarchiveGuard(workspaceId: string): Promise<Result<() => Promise<void>>> {
    const hasSnapshot = () =>
      findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
        .worktreeArchiveSnapshot != null;

    // #4871: a keep-mode unarchive restores no checkout, so the other backend's ordinary
    // activity must not refuse it. It must still not mark the workspace active while the other
    // backend deletes the worktree (or otherwise mutates it) under the gate: a use lease held
    // from before the commit to the end (through lifecycle startup, e.g. starting a Coder
    // workspace) either sees that gate (refuse) or is seen by its scan (Dekker ordering in
    // workspaceUseLeases.ts), where a bare gate probe could race the mutator's archived check.
    if (!hasSnapshot()) {
      let unarchiveLease: WorkspaceUseLease;
      try {
        unarchiveLease = await workspaceUseLeasesFor(this.config).hold(workspaceId, "unarchive");
      } catch (error) {
        return Err(`Cannot unarchive workspace: ${getErrorMessage(error)}`);
      }
      const releaseUnarchiveLease = () =>
        unarchiveLease.release().catch((error: unknown) => {
          log.warn("Failed to release the unarchive use lease", {
            workspaceId,
            error: getErrorMessage(error),
          });
        });
      // A snapshot archive the other backend finished before the lease is visible now, and no
      // new one can start while it is held: restoring that snapshot needs the gate below. The
      // lease is released if this check throws, as the caller's finally did before.
      let snapshotAppeared: boolean;
      try {
        snapshotAppeared = hasSnapshot();
      } catch (error) {
        await releaseUnarchiveLease();
        throw error;
      }
      if (!snapshotAppeared) {
        return Ok(releaseUnarchiveLease);
      }
      await releaseUnarchiveLease();
    }

    // #4476: restoring a snapshot rewrites the checkout, so it refuses (before unarchiving)
    // while another backend uses the workspace or its shared sub-agents.
    // Nothing here stops this backend's own background processes, so they refuse too.
    const gate = await this.acquireStructuralMutationGate(workspaceId, {
      ignoreKinds: new Set(),
      backgroundProcesses: "refuse",
    });
    if (!gate.success) return Err(`Cannot unarchive workspace: ${gate.error}`);
    const releaseMutationGate = gate.data;
    return Ok(() =>
      releaseMutationGate().catch((error: unknown) => {
        log.warn("Failed to release the mutation gate after unarchive", {
          workspaceId,
          error: getErrorMessage(error),
        });
      })
    );
  }

  private async unarchiveUnlocked(
    workspaceId: string,
    options?: UnarchiveWorkspaceOptions
  ): Promise<Result<void>> {
    let releaseAdmission: (() => Promise<void>) | undefined;
    try {
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(this.workspaceNotFoundError());
      }
      const { projectPath, workspacePath } = workspace;

      // Already active (e.g. unarchived by the other backend): nothing to commit, so no lease or
      // gate that could refuse this call or a concurrent mutation.
      const current = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace;
      if (current != null && !isWorkspaceArchived(current.archivedAt, current.unarchivedAt)) {
        return Ok(undefined);
      }

      const admission = await this.acquireUnarchiveAdmission(workspaceId);
      if (!admission.success) return Err(admission.error);
      releaseAdmission = admission.data;

      let didUnarchive = false;
      let previousUnarchivedAt: string | undefined;
      let persistedUnarchivedAt: string | undefined;

      await this.config.editConfig((config) => {
        const projectConfig = config.projects.get(projectPath);
        if (projectConfig) {
          const workspaceEntry =
            projectConfig.workspaces.find((w) => w.id === workspaceId) ??
            projectConfig.workspaces.find((w) => w.path === workspacePath);
          if (workspaceEntry) {
            const wasArchived = isWorkspaceArchived(
              workspaceEntry.archivedAt,
              workspaceEntry.unarchivedAt
            );
            if (wasArchived) {
              previousUnarchivedAt = workspaceEntry.unarchivedAt;
              persistedUnarchivedAt = nextArchiveTimestamp(workspaceEntry.archivedAt);
              workspaceEntry.workspaceCliGeneration = crypto.randomUUID();
              workspaceEntry.unarchivedAt = persistedUnarchivedAt;
              // Records archived before archive-time settlement must reappear as interrupted,
              // never as a competing active desktop controller.
              settleArchivedSharedDesktopTask(workspaceEntry);
              didUnarchive = true;
            }
          }
        }
        return config;
      });

      // Only run hooks when the workspace is transitioning from archived → unarchived.
      if (!didUnarchive) {
        return Ok(undefined);
      }

      this.workflowRuns.invalidateActiveWorkflowRunIds(workspaceId);

      // Emit updated metadata
      const allMetadata = await this.config.getAllWorkspaceMetadata();
      const updatedMetadata = allMetadata.find((m) => m.id === workspaceId);
      if (updatedMetadata) {
        const enrichedMetadata = this.enrichFrontendMetadata(updatedMetadata);
        this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
      }

      let hookMetadata: WorkspaceMetadata | undefined = updatedMetadata;
      if (!hookMetadata && (this.workspaceLifecycleHooks || this.worktreeArchiveSnapshotService)) {
        const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
        if (metadataResult.success) {
          hookMetadata = metadataResult.data;
        } else {
          log.debug("Failed to load workspace metadata for unarchive follow-up work", {
            workspaceId,
            error: metadataResult.error,
          });
        }
      }

      if (this.worktreeArchiveSnapshotService && hookMetadata) {
        const restored = await this.restoreArchiveSnapshotAfterUnarchive(
          this.worktreeArchiveSnapshotService,
          {
            workspaceId,
            projectPath,
            workspacePath,
            hookMetadata,
            previousUnarchivedAt,
            persistedUnarchivedAt,
          }
        );
        if (!restored.success) {
          return restored;
        }
      }

      // Restoration succeeded, so the unarchive is final from here: monitor attention held while
      // archived (see dispatchBashMonitorWake) wakes after lifecycle startup below, and still
      // wakes when a follow-up step throws, since a retried unarchive would take the
      // !didUnarchive exit and never reach this point again.
      try {
        // Lifecycle hooks run *after* we persist unarchivedAt.
        //
        // Why best-effort: Unarchive is a quick UI action and should not fail permanently due to a
        // start error (e.g., Coder workspace start).
        if (this.workspaceLifecycleHooks && hookMetadata) {
          await this.workspaceLifecycleHooks.runAfterUnarchive({
            workspaceId,
            workspaceMetadata: hookMetadata,
            forbidCoderWorkspaceStart: options?.forbidCoderWorkspaceStart,
          });
        }

        if (this.workspaceLifecycleHooks || this.worktreeArchiveSnapshotService) {
          await this.emitCurrentWorkspaceMetadata(workspaceId);
        }

        await this.syncCodeWorkspaceFiles({
          projectPath,
          projects: hookMetadata?.projects,
          subProjectPath: hookMetadata?.subProjectPath,
        });
      } finally {
        this.scheduleBashMonitorWakeReconcile(workspaceId);
      }

      // Archived owners park workflow terminal wakes unsettled; reconcile so an idle
      // workspace does not stay silent until the interval sweep. Only AFTER snapshot
      // restoration and lifecycle startup above: the drain can admit a synthetic agent turn,
      // which must not run against a half-restored checkout or precede a failed restoration's
      // config rollback. Contained: reconciliation failure must not fail the unarchive (the
      // sweep retries on its own cadence).
      try {
        await this.agentTaskIntegration?.noteWorkspaceUnarchived(workspaceId);
      } catch (error: unknown) {
        log.warn("Unarchive workflow attention reconciliation failed", { workspaceId, error });
      }

      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to unarchive workspace: ${message}`);
    } finally {
      await releaseAdmission?.();
    }
  }

  /**
   * Why deleting this workspace's checkout would delete another workspace's: a
   * task(kind: "workspace") target with isolation "none" lives in it. Removal and a worktree
   * deletion count every such target, archived or not: an archived target unarchives into this
   * checkout, and a removal would also leave its creator link pointing at a removed row (#8700's
   * keep cascade archives the targets of an archived owner, so a worktree deletion meets only
   * archived ones). An archive counts only living targets, since an archived one unarchives only
   * after this workspace, into a checkout that is there (unarchiveCheckoutRefusal). The checks sit
   * at the sinks, so no forced or cascading removal, and no startup cleanup, gets past them.
   */
  private lentCheckoutRefusal(
    workspaceId: string,
    deletion: { action: string; counts: "every" | "living" }
  ): string | undefined {
    const borrowers = listCheckoutBorrowers(
      this.config.loadConfigOrDefault().projects,
      workspaceId
    ).filter(
      (row) => deletion.counts === "every" || !isWorkspaceArchived(row.archivedAt, row.unarchivedAt)
    );
    if (borrowers.length === 0) return undefined;
    const [works, them] =
      borrowers.length === 1 ? ["works", "that workspace"] : ["work", "those workspaces"];
    const advice =
      deletion.counts === "every"
        ? `Remove ${them} first; archiving is not enough.`
        : `Remove or archive ${them} first.`;
    return `Cannot ${deletion.action}: ${describeBorrowers(borrowers)} ${works} in its checkout (isolation "none") and would lose it. ${advice}`;
  }

  /** A removal's refusals that depend on the workspaces around it, after its pendingRemoval claim. */
  private removalTreeRefusal(workspaceId: string): string | undefined {
    if (this.agentTaskIntegration?.hasDescendantAgentTasks(workspaceId) === true) {
      return DESCENDANT_WORKSPACE_REMOVE_ERROR;
    }
    return this.lentCheckoutRefusal(workspaceId, {
      action: "remove this workspace",
      counts: "every",
    });
  }

  /**
   * An archive's metadata read again under its mutation gate, or why it must stop there. What
   * another backend finished before the gate is visible now, and the gate refuses what it starts
   * later: a rename would leave the paths read before stale, and a shared workspace unarchived
   * into this checkout would live in it (the gate covers the workspaces in this checkout, so a
   * later unarchive refuses on it).
   */
  private async archiveMetadataUnderGate(
    archive: Omit<ArchiveDeletion, "metadata">
  ): Promise<Result<WorkspaceMetadata>> {
    const reloaded = await this.aiService.getWorkspaceMetadata(archive.workspaceId);
    if (!reloaded.success) return Err(reloaded.error);
    const refusal = this.archiveDeletionRefusal({ ...archive, metadata: reloaded.data });
    return refusal == null ? Ok(reloaded.data) : Err(refusal);
  }

  /** An archive that would delete what it must not: a lent checkout, or a forbidden Coder box. */
  private archiveDeletionRefusal(archive: ArchiveDeletion): string | undefined {
    if (archive.forbidCoderWorkspaceDeletion && archive.remoteBoxBehavior === "delete") {
      return 'Coder workspace archive behavior is set to "Delete", which would permanently delete the dedicated remote Coder workspace without user confirmation (unarchive cannot recreate it). Ask the user to archive this workspace manually or change the Coder archive behavior.';
    }
    // Without metadata no lifecycle hook runs, so nothing is deleted.
    const deletesCheckout =
      archive.metadata != null &&
      (archiveDeletesManagedWorktree(archive.metadata, archive.worktreeArchiveBehavior) ||
        archive.remoteBoxBehavior === "delete");
    return deletesCheckout
      ? this.lentCheckoutRefusal(archive.workspaceId, {
          action: "archive this workspace and delete its checkout",
          counts: "living",
        })
      : undefined;
  }

  /** Why an archived workspace's managed worktree must stay: it is borrowed, or it is lent. */
  private managedWorktreeDeletionRefusal(metadata: WorkspaceMetadata): string | undefined {
    if (metadata.taskIsolation === "none") {
      return "Shared-checkout sub-agents do not own a managed worktree";
    }
    return this.lentCheckoutRefusal(metadata.id, {
      action: "delete this workspace's checkout",
      counts: "every",
    });
  }

  async deleteWorktree(workspaceId: string): Promise<Result<void>> {
    let releaseMutationGate: (() => Promise<void>) | undefined;
    try {
      // #4476: refuse while another backend uses the workspace or its shared sub-agents. Taken
      // before the archived check below, so an unarchive by another backend in between is seen.
      // Nothing here stops this backend's own background processes, so they refuse too.
      const gate = await this.acquireStructuralMutationGate(workspaceId, {
        ignoreKinds: new Set(),
        backgroundProcesses: "refuse",
      });
      if (!gate.success) return Err(`Cannot delete the managed worktree: ${gate.error}`);
      releaseMutationGate = gate.data;
      const allMetadata = await this.config.getAllWorkspaceMetadata();
      const workspaceMetadata = allMetadata.find((metadata) => metadata.id === workspaceId);
      if (!workspaceMetadata) {
        return Err(this.workspaceNotFoundError());
      }

      if (!isWorkspaceArchived(workspaceMetadata.archivedAt, workspaceMetadata.unarchivedAt)) {
        return Err("Only archived workspaces can delete their managed worktree");
      }

      const checkoutRefusal = this.managedWorktreeDeletionRefusal(workspaceMetadata);
      if (checkoutRefusal != null) return Err(checkoutRefusal);

      if (!isWorktreeRuntime(workspaceMetadata.runtimeConfig)) {
        return Err("Deleting a managed worktree is only supported for worktree runtimes");
      }

      const managedPath = workspaceMetadata.namedWorkspacePath;
      await removeManagedGitWorktree(workspaceMetadata.projectPath, managedPath);
      await this.emitCurrentWorkspaceMetadata(workspaceId);
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to delete managed worktree: ${message}`);
    } finally {
      await releaseMutationGate?.().catch((error: unknown) => {
        log.warn("Failed to release the mutation gate after worktree deletion", {
          workspaceId,
          error: getErrorMessage(error),
        });
      });
    }
  }

  async stopRuntime(workspaceId: string): Promise<Result<void>> {
    const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
    if (!metadataResult.success) {
      return Err(metadataResult.error);
    }

    if (this.aiService.isStreaming(workspaceId)) {
      return Err("Cannot stop: workspace has an active AI stream");
    }

    // Treat any open terminal as active, even if idle, so we do not tear down a runtime with
    // attached shells still open in the UI.
    const workspaceActivity = this.terminalService?.getWorkspaceActivity(workspaceId);
    if ((workspaceActivity?.totalSessions ?? 0) > 0) {
      return Err("Cannot stop: workspace has active sessions");
    }

    const metadata = metadataResult.data;
    if (metadata.runtimeConfig.type !== "devcontainer") {
      return Err(`Runtime stop is unsupported for ${metadata.runtimeConfig.type} workspaces`);
    }

    const stopResult = await stopDevcontainer(
      await this.getDevcontainerHostWorkspacePath(workspaceId)
    );
    if (stopResult.kind === "error") {
      return Err(`Failed to stop runtime: ${stopResult.message}`);
    }

    return Ok(undefined);
  }

  async getRuntimeStatuses(
    workspaceIds: string[]
  ): Promise<Record<string, WorkspaceRuntimeStatus>> {
    const statuses: Record<string, WorkspaceRuntimeStatus> = {};
    for (const workspaceId of workspaceIds) {
      statuses[workspaceId] = "unknown";
    }

    if (workspaceIds.length === 0) {
      return statuses;
    }

    let allMetadata: WorkspaceMetadata[];
    try {
      allMetadata = await this.config.getAllWorkspaceMetadata();
    } catch (error) {
      log.debug("Failed to load workspace metadata for runtime status checks", {
        error: getErrorMessage(error),
      });
      return statuses;
    }

    const metadataById = new Map(allMetadata.map((metadata) => [metadata.id, metadata]));
    const devcontainerWorkspaces: Array<{ workspaceId: string; hostWorkspacePath: string }> = [];

    for (const workspaceId of workspaceIds) {
      const metadata = metadataById.get(workspaceId);
      if (!metadata) {
        continue;
      }

      if (metadata.runtimeConfig.type !== "devcontainer") {
        statuses[workspaceId] = "unsupported";
        continue;
      }

      try {
        devcontainerWorkspaces.push({
          workspaceId,
          hostWorkspacePath: await this.getDevcontainerHostWorkspacePath(workspaceId),
        });
      } catch (error) {
        log.debug("Failed to resolve devcontainer workspace path for runtime status", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }
    }

    // Passive status probes must not call ensureReady(); Docker labels are enough to tell
    // whether devcontainers are already running. Probe all requested paths with one docker ps.
    const probeResults = await probeDevcontainerStatuses(
      devcontainerWorkspaces.map((workspace) => workspace.hostWorkspacePath)
    );
    for (const workspace of devcontainerWorkspaces) {
      const probeResult = probeResults[workspace.hostWorkspacePath] ?? { kind: "absent" as const };
      statuses[workspace.workspaceId] =
        probeResult.kind === "found"
          ? "running"
          : probeResult.kind === "absent"
            ? "stopped"
            : "unknown";
    }

    return statuses;
  }

  async getProjectGitStatuses(
    workspaceId: string,
    baseRef?: string | null
  ): Promise<ProjectGitStatusResult[]> {
    assert(workspaceId.trim().length > 0, "getProjectGitStatuses requires a workspaceId");

    const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
    if (!metadataResult.success) {
      throw new Error(`Failed to get workspace metadata: ${metadataResult.error}`);
    }

    const metadata = metadataResult.data;
    assert(metadata, `Workspace ${workspaceId} metadata is required for git status checks`);

    if (metadata.kind === "scratch") {
      return [];
    }

    const projects = getProjects(metadata);
    assert(projects.length > 0, `Workspace ${workspaceId} must include at least one project`);

    const normalizedProjectPaths = projects.map((project) => {
      assert(
        project.projectPath.trim().length > 0,
        `Workspace ${workspaceId} project ${project.projectName} is missing a projectPath`
      );
      assert(
        project.projectName.trim().length > 0,
        `Workspace ${workspaceId} project ${project.projectPath} is missing a projectName`
      );
      const normalizedProjectPath = normalizeRepoRootProjectPath(project.projectPath);
      assert(
        normalizedProjectPath.length > 0,
        `Workspace ${workspaceId} project ${project.projectName} normalized to an empty projectPath`
      );
      return normalizedProjectPath;
    });
    const uniqueNormalizedProjectPaths = new Set(normalizedProjectPaths);
    assert(
      uniqueNormalizedProjectPaths.size === normalizedProjectPaths.length,
      `Workspace ${workspaceId} has duplicate project paths`
    );

    const script = generateGitStatusScript(baseRef ?? undefined);
    const results: ProjectGitStatusResult[] = [];

    for (const project of projects) {
      try {
        const result = await this.executeBash(workspaceId, script, {
          cwdMode: "repo-root",
          repoRootProjectPath: project.projectPath,
          timeout_secs: 5,
        });

        if (!result.success) {
          results.push({
            projectPath: project.projectPath,
            projectName: project.projectName,
            gitStatus: null,
            error: result.error,
          });
          continue;
        }

        if (!result.data.success) {
          results.push({
            projectPath: project.projectPath,
            projectName: project.projectName,
            gitStatus: null,
            error: result.data.error,
          });
          continue;
        }

        if (result.data.output.trim().length === 0) {
          results.push({
            projectPath: project.projectPath,
            projectName: project.projectName,
            gitStatus: null,
            error: "Git status script returned empty output",
          });
          continue;
        }

        const parsed = parseGitStatusScriptOutput(result.data.output);
        if (!parsed) {
          results.push({
            projectPath: project.projectPath,
            projectName: project.projectName,
            gitStatus: null,
            error: "Failed to parse git status script output",
          });
          continue;
        }

        results.push({
          projectPath: project.projectPath,
          projectName: project.projectName,
          gitStatus: {
            branch: parsed.headBranch,
            ahead: parsed.ahead,
            behind: parsed.behind,
            dirty: parsed.dirtyCount > 0,
            outgoingAdditions: parsed.outgoingAdditions,
            outgoingDeletions: parsed.outgoingDeletions,
            incomingAdditions: parsed.incomingAdditions,
            incomingDeletions: parsed.incomingDeletions,
          },
          error: null,
        });
      } catch (error) {
        results.push({
          projectPath: project.projectPath,
          projectName: project.projectName,
          gitStatus: null,
          error: getErrorMessage(error),
        });
      }
    }

    assert(
      results.length === projects.length,
      `Workspace ${workspaceId} git status result count must match project count`
    );
    const resultProjectPaths = results.map((result) =>
      normalizeRepoRootProjectPath(result.projectPath)
    );
    assert(
      new Set(resultProjectPaths).size === uniqueNormalizedProjectPaths.size,
      `Workspace ${workspaceId} git status results must contain one entry per project`
    );
    for (const resultProjectPath of resultProjectPaths) {
      assert(
        uniqueNormalizedProjectPaths.has(resultProjectPath),
        `Workspace ${workspaceId} git status returned an unknown project path: ${resultProjectPath}`
      );
    }

    return results;
  }

  /**
   * Archive all non-archived workspaces within a project whose GitHub PR is merged.
   *
   * This is intended for a single command-palette action (one backend call), to avoid
   * O(n) frontend→backend loops.
   */
  async archiveMergedInProject(projectPath: string): Promise<Result<ArchiveMergedInProjectResult>> {
    const targetProjectPath = projectPath.trim();
    if (!targetProjectPath) {
      return Err("projectPath is required");
    }

    const archivedWorkspaceIds: string[] = [];
    const skippedWorkspaceIds: string[] = [];
    const errors: Array<{ workspaceId: string; error: string }> = [];

    try {
      const allMetadata = await this.config.getAllWorkspaceMetadata();

      const candidates = allMetadata.filter((metadata) => {
        if (metadata.projectPath !== targetProjectPath) {
          return false;
        }
        return !isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt);
      });

      const mergedWorkspaceIds: string[] = [];

      const GH_CONCURRENCY_LIMIT = 4;
      const GH_TIMEOUT_SECS = 15;

      await forEachWithConcurrencyLimit(candidates, GH_CONCURRENCY_LIMIT, async (metadata) => {
        const workspaceId = metadata.id;

        try {
          const result = await this.executeBash(
            workspaceId,
            `gh pr view --json state 2>/dev/null || echo '{"no_pr":true}'`,
            {
              timeout_secs: GH_TIMEOUT_SECS,
              // gh requires the runtime environment — devcontainer auth/CLI
              // may only exist inside the container.
            }
          );

          if (!result.success) {
            errors.push({ workspaceId, error: result.error });
            return;
          }

          if (!result.data.success) {
            errors.push({ workspaceId, error: result.data.error });
            return;
          }

          const output = result.data.output;
          if (!output || output.trim().length === 0) {
            errors.push({ workspaceId, error: "gh pr view returned empty output" });
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(output);
          } catch (error) {
            const message = getErrorMessage(error);
            errors.push({ workspaceId, error: `Failed to parse gh output: ${message}` });
            return;
          }

          if (typeof parsed !== "object" || parsed === null) {
            errors.push({ workspaceId, error: "Unexpected gh output: not a JSON object" });
            return;
          }

          const record = parsed as Record<string, unknown>;

          if ("no_pr" in record) {
            skippedWorkspaceIds.push(workspaceId);
            return;
          }

          if (record.state === "MERGED") {
            mergedWorkspaceIds.push(workspaceId);
            return;
          }

          skippedWorkspaceIds.push(workspaceId);
        } catch (error) {
          const message = getErrorMessage(error);
          errors.push({ workspaceId, error: message });
        }
      });

      // Archive sequentially: config.editConfig is not mutex-protected.
      for (const workspaceId of mergedWorkspaceIds) {
        const result = await this.archive(workspaceId);
        if (!result.success) {
          errors.push({ workspaceId, error: result.error });
          continue;
        }
        if (result.data.kind !== "archived") {
          errors.push({
            workspaceId,
            error: `Archive requires confirmation for untracked files: ${result.data.paths.join(", ")}`,
          });
          continue;
        }
        archivedWorkspaceIds.push(workspaceId);
      }

      archivedWorkspaceIds.sort();
      skippedWorkspaceIds.sort();
      errors.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));

      return Ok({
        archivedWorkspaceIds,
        skippedWorkspaceIds,
        errors,
      });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to archive merged workspaces: ${message}`);
    }
  }

  private normalizeWorkspaceAISettings(
    aiSettings: WorkspaceAgentAISettings
  ): Result<WorkspaceAgentAISettings, string> {
    const rawModel = aiSettings.model;
    const model = normalizeSelectedModel(rawModel).trim();
    if (!model) {
      return Err("Model is required");
    }
    if (!isValidModelFormat(model)) {
      return Err(`Invalid model format: ${rawModel}`);
    }

    return Ok({
      model,
      thinkingLevel: aiSettings.thinkingLevel,
      ...(aiSettings.reasoningMode != null ? { reasoningMode: aiSettings.reasoningMode } : {}),
      ...(aiSettings.serviceTier != null ? { serviceTier: aiSettings.serviceTier } : {}),
      ...(aiSettings.autoModelRouting != null
        ? { autoModelRouting: aiSettings.autoModelRouting }
        : {}),
      ...(aiSettings.autoThinkingLevel != null
        ? { autoThinkingLevel: aiSettings.autoThinkingLevel }
        : {}),
    });
  }

  private normalizeSendMessageAgentId(options: SendMessageOptions): SendMessageOptions {
    // agentId is required by the schema, so this just normalizes the value.
    const rawAgentId = options.agentId;
    const normalizedAgentId = normalizeAgentId(rawAgentId, WORKSPACE_DEFAULTS.agentId);

    if (normalizedAgentId === options.agentId) {
      return options;
    }

    return {
      ...options,
      agentId: normalizedAgentId,
    };
  }

  private extractWorkspaceAISettingsFromSendOptions(
    options: SendMessageOptions | undefined
  ): WorkspaceAgentAISettings | null {
    const rawModel = options?.model;
    if (typeof rawModel !== "string" || rawModel.trim().length === 0) {
      return null;
    }

    const model = normalizeSelectedModel(rawModel).trim();
    if (!isValidModelFormat(model)) {
      return null;
    }

    const requestedThinking = options?.thinkingLevel;
    // Be defensive: if a (very) old client doesn't send thinkingLevel, don't overwrite
    // any existing workspace-scoped value.
    if (requestedThinking === undefined) {
      return null;
    }

    const thinkingLevel = requestedThinking;

    // reasoningMode is optional: old clients omit it and the persist path then
    // preserves any previously stored value instead of wiping it.
    const reasoningMode = options?.reasoningMode;
    // Speed belongs to this chat/agent, not provider-wide defaults. Older clients leave it alone.
    const serviceTier = options?.serviceTier;

    // Clients hide Auto while the experiment is off, so such a send carries no Auto choice
    // and the merge keeps the saved ones.
    if (!this.isExperimentEnabled(EXPERIMENT_IDS.AUTO_MODEL_ROUTING)) {
      return {
        model,
        thinkingLevel,
        ...(reasoningMode != null ? { reasoningMode } : {}),
        ...(serviceTier != null ? { serviceTier } : {}),
      };
    }

    return {
      model,
      thinkingLevel,
      ...(reasoningMode != null ? { reasoningMode } : {}),
      ...(serviceTier != null ? { serviceTier } : {}),
      // Clients send the auto-routing flags only when on, so an absent flag means off.
      autoModelRouting: options?.savedAutoRouting?.model ?? options?.autoModelRouting === true,
      autoThinkingLevel:
        options?.savedAutoRouting?.thinkingLevel ?? options?.autoThinkingLevel === true,
    };
  }

  /**
   * Pre-dispatch gate at the WorkspaceService boundary. Delegates to
   * `WorkspaceGoalService.assertPricedModelForBudgetedGoal` so the gate
   * lives in exactly one place; this layer exists so `sendMessage` /
   * `resumeStream` reject before persisting an unpriced model into the
   * workspace's AI settings (otherwise the user's stored model selection
   * gets corrupted on a rejected request).
   *
   * The same gate runs again inside `AgentSession.sendMessage` to cover
   * every dispatch path (queued messages, internal compaction/heartbeat
   * sends, agent-switch follow-ups), so a budgeted goal that becomes
   * resumable after queueing still cannot bypass enforcement.
   */
  private async assertPricedModelForBudgetedGoal(
    workspaceId: string,
    options: SendMessageOptions | undefined
  ): Promise<Result<void, SendMessageError>> {
    return (
      (await this.workspaceGoalService?.assertPricedModelForBudgetedGoal(
        workspaceId,
        options?.model
      )) ?? Ok(undefined)
    );
  }

  private async maybePersistAISettingsFromOptions(
    workspaceId: string,
    options: SendMessageOptions | undefined,
    pinIntent?: AiSelectionIntent,
    pinsOnly?: boolean
  ): Promise<void> {
    if (options?.skipAiSettingsPersistence) {
      // One-shot/compaction sends shouldn't overwrite workspace defaults.
      return;
    }

    const rawAgentId = options?.agentId;
    const agentId = normalizeAgentId(rawAgentId, WORKSPACE_DEFAULTS.agentId);
    const extractedSettings = this.extractWorkspaceAISettingsFromSendOptions(options);

    // Best-effort (#4444): a rejected config write must not fail the user's send, which
    // itself never needs one; the write failure is logged where it happens.
    const persistResult = await this.persistWorkspaceAISettingsForAgent(
      workspaceId,
      agentId,
      extractedSettings,
      {
        // Save the selected agent so heartbeats can reuse it after reloads and reconnects.
        persistSelectedAgentId: true,
        ...(options?.disableWorkspaceAgents === true ? { disableWorkspaceAgents: true } : {}),
        ...(pinIntent != null ? { pinIntent } : {}),
        ...(pinsOnly === true ? { pinsOnly: true } : {}),
      }
    ).catch((error: unknown): Result<boolean, string> => Err(getErrorMessage(error)));
    if (!persistResult.success) {
      log.debug("Failed to persist workspace AI settings from user message", {
        workspaceId,
        error: persistResult.error,
      });
    }
  }

  private async persistWorkspaceAISettingsForAgent(
    workspaceId: string,
    agentId: string,
    aiSettings: WorkspaceAgentAISettings | null,
    options?: {
      emitMetadata?: boolean;
      disableWorkspaceAgents?: boolean;
      persistSelectedAgentId?: boolean;
      /** Deliberate user picks sent with this message: pin them on new-style agent tasks. */
      pinIntent?: AiSelectionIntent;
      /**
       * Write only the pins (at message acceptance): the bucket and selected agent were
       * already persisted at send preflight and may have moved on since.
       */
      pinsOnly?: boolean;
    }
  ): Promise<Result<boolean, string>> {
    const found = this.config.findWorkspace(workspaceId);
    if (!found) {
      return Err(this.workspaceNotFoundError());
    }

    const { projectPath, workspacePath } = found;

    const normalizedAgentId = normalizeAgentId(agentId, "");
    if (!normalizedAgentId) {
      return Err("Agent ID is required");
    }

    // Removing the built-in Ask agent should not force writes into Auto's
    // settings bucket. Persist whatever agent ID the caller chose so legacy Ask
    // settings can fade out naturally instead of being mixed into Auto.

    // Hot path: this runs on every message send, so skip the queued write when a
    // snapshot read already shows no change. Skipping is race-safe — it is equivalent
    // to a serialized write of the identical value landing first, and not writing can
    // never resurrect concurrently removed entries.
    const snapshotEntry = this.findFreshWorkspaceEntry(this.config.loadConfigOrDefault(), {
      projectPath,
      workspaceId,
      workspacePath,
    });
    if (!snapshotEntry) {
      return Err(this.workspaceNotFoundError());
    }
    const snapshotPlan = planAgentAISettingsUpdate(
      snapshotEntry,
      normalizedAgentId,
      aiSettings,
      options
    );
    if (!agentAISettingsUpdateChanges(snapshotEntry, normalizedAgentId, snapshotPlan)) {
      return Ok(false);
    }

    // Compare/merge against the FRESH entry inside the serialized editConfig transform
    // (see findFreshWorkspaceEntry): persisting a pre-read snapshot loses concurrent
    // edits and can resurrect removed workspaces. Entry gone meanwhile → Err.
    let writeResult: Result<boolean, string> = Err(this.workspaceNotFoundError());
    await this.config.editConfig((freshConfig) => {
      const workspaceEntry = this.findFreshWorkspaceEntry(freshConfig, {
        projectPath,
        workspaceId,
        workspacePath,
      });
      if (!workspaceEntry) {
        writeResult = Err(this.workspaceNotFoundError());
        return freshConfig;
      }

      const plan = planAgentAISettingsUpdate(
        workspaceEntry,
        normalizedAgentId,
        aiSettings,
        options
      );
      if (!agentAISettingsUpdateChanges(workspaceEntry, normalizedAgentId, plan)) {
        writeResult = Ok(false);
        return freshConfig;
      }

      if (plan.nextPins !== workspaceEntry.taskAiPins) {
        workspaceEntry.taskAiPins = plan.nextPins;
      }

      if (plan.nextAgentSettings != null) {
        workspaceEntry.aiSettingsByAgent = {
          ...(workspaceEntry.aiSettingsByAgent ?? {}),
          [normalizedAgentId]: plan.nextAgentSettings,
        };
      }

      if (plan.selectAgent) {
        workspaceEntry.agentId = normalizedAgentId;
      }

      writeResult = Ok(true);
      return freshConfig;
    });

    if (!writeResult.success) {
      return Err(writeResult.error);
    }
    if (!writeResult.data) {
      return Ok(false);
    }

    if (options?.emitMetadata !== false) {
      const updatedMetadata = await this.config.findWorkspaceMetadata(workspaceId);
      const enrichedMetadata = this.enrichMaybeFrontendMetadata(updatedMetadata);

      this.publishWorkspaceMetadata(workspaceId, enrichedMetadata);
    }

    return Ok(true);
  }

  async updateModeAISettings(
    workspaceId: string,
    mode: UIMode,
    aiSettings: WorkspaceAISettings
  ): Promise<Result<void, string>> {
    // Mode-based updates use mode as the agentId.
    return this.updateAgentAISettings(workspaceId, mode, aiSettings);
  }

  async updateAgentAISettings(
    workspaceId: string,
    agentId: string,
    aiSettings: WorkspaceAgentAISettings,
    options?: { persistSelectedAgentId?: boolean }
  ): Promise<Result<void, string>> {
    try {
      const normalized = this.normalizeWorkspaceAISettings(aiSettings);
      if (!normalized.success) {
        return Err(normalized.error);
      }

      if (this.workspaceGoalService) {
        const goal = await this.workspaceGoalService.getGoal(workspaceId);
        // Use the resumable check rather than active-only: a paused or
        // budget-limited budgeted goal will resume accounting when the user
        // un-pauses or raises the budget. Letting them switch to an unpriced
        // model in the meantime silently records 0 cost on the next stream
        // and budget enforcement quietly stops working.
        if (
          hasBudgetedResumableGoal(goal) &&
          !modelHasPricingData(
            normalized.data.model,
            this.providersConfigStore.loadProvidersConfig()
          )
        ) {
          return Err(UNPRICED_TARGET_MODEL_GOAL_MESSAGE);
        }
      }

      const persistResult = await this.persistWorkspaceAISettingsForAgent(
        workspaceId,
        agentId,
        normalized.data,
        {
          emitMetadata: true,
          ...(options?.persistSelectedAgentId === true ? { persistSelectedAgentId: true } : {}),
        }
      );
      if (!persistResult.success) {
        return Err(persistResult.error);
      }

      if (persistResult.data) {
        const parsedMode = UIModeSchema.safeParse(agentId);
        this.timelineRecorder.record(workspaceId, {
          kind: "settings.changed",
          source: { system: "settings" },
          status: "completed",
          data: {
            agentId,
            model: normalized.data.model,
            mode: parsedMode.success ? parsedMode.data : undefined,
          },
        });
      }

      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to update workspace AI settings: ${message}`);
    }
  }

  /**
   * Mid-turn thinking change: forward the requested level to the workspace's
   * active turn (if any). Deliberately `sessions.get`, not getOrCreateSession —
   * creating a session to tell it "change the turn you don't have" is pointless;
   * persisted settings already cover the next turn.
   */
  setActiveTurnThinkingLevel(
    workspaceId: string,
    level: ThinkingLevel
  ): Result<{ accepted: boolean }, string> {
    try {
      const session = this.sessions.get(workspaceId.trim());
      if (!session) {
        return Ok({ accepted: false });
      }
      return Ok(session.setActiveTurnThinkingLevel(level));
    } catch (error) {
      return Err(`Failed to set active-turn thinking level: ${getErrorMessage(error)}`);
    }
  }

  /** Live speed changes stay turn-local; only a subsequent user send saves the chat preference. */
  setActiveTurnServiceTier(
    workspaceId: string,
    serviceTier: ServiceTier
  ): Result<{ accepted: boolean }, string> {
    try {
      const session = this.sessions.get(workspaceId.trim());
      return Ok(session?.setActiveTurnServiceTier(serviceTier) ?? { accepted: false });
    } catch (error) {
      return Err(`Failed to set active-turn service tier: ${getErrorMessage(error)}`);
    }
  }

  async fork(
    sourceWorkspaceId: string,
    newName?: string,
    sourceMessageId?: string,
    pendingAutoTitle?: boolean
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata; projectPath: string }>> {
    // Source-fork admission pairs with the model-facing archive gates (same synchronous
    // block as the entry guards in sendMessage/executeBash): a fork admitted first is
    // visible to the sink and the pre-interruption hold via operationAdmission.fork and refuses
    // the archive; a fork entering later observes archivingWorkspaces and refuses here.
    // Without this pairing, a Coder-stop archive could stop the dedicated remote workspace
    // mid-clone while the fork shares it, and the child's init could restart it afterwards.
    if (this.archivingWorkspaces.has(sourceWorkspaceId)) {
      return Err(`Workspace is being archived: ${sourceWorkspaceId}. Unarchive it before forking.`);
    }
    using _preflightFork = this.operationAdmission.fork.acquire(sourceWorkspaceId);
    // Set once the fork's ID exists; the finally below finalizes its pending default (#4455).
    let forkWorkspaceId: string | undefined;
    // Set while a failure must undo this fork's registration (#4818).
    let rollBackForkRegistration: (() => Promise<CreationRollbackResult>) | undefined;
    try {
      // Admitted first: archiving the source refuses meanwhile, as for any fork in progress.
      const sourceMetadataResult = await this.readNamedForkSource(sourceWorkspaceId);
      if (!sourceMetadataResult.success) {
        return Err(sourceMetadataResult.error);
      }
      const sourceMetadata = sourceMetadataResult.data;
      if (sourceMetadata.kind === "scratch") {
        return Err("Forking scratch chats is not supported yet");
      }
      const partialSnapshot =
        sourceMessageId == null ? await this.historyService.readPartial(sourceWorkspaceId) : null;
      const foundProjectPath = sourceMetadata.projectPath;
      const projectName = sourceMetadata.projectName;
      const sourceRuntimeConfig = sourceMetadata.runtimeConfig;

      // Trust gate: block fork for untrusted projects.
      // Same defense-in-depth as create() — the frontend shows a dialog,
      // but forking is a secondary creation path that needs backend gating.
      const projectConfig = this.config
        .loadConfigOrDefault()
        .projects.get(stripTrailingSlashes(foundProjectPath));
      if (!projectConfig?.trusted) {
        return Err(
          "This project must be trusted before creating workspaces. Trust the project in Settings → Project trust, or create a workspace from the project page."
        );
      }

      // Auto-generate branch name (and title) when user omits one (seamless fork).
      // Uses pattern: {parentName}-{N} for branch, "{parentTitle} (N)" for title.
      const isAutoName = newName == null;
      // Fetch all metadata upfront for the branch name, title and explicit-name collision checks.
      // Registry fields suffice: probing checkouts could block on an unrelated stalled mount.
      const allMetadata = await this.config.getAllWorkspaceMetadata({ probeCheckouts: false });
      // Names this fork cannot take: those in its project, and those of workspaces that keep their
      // plans in the same plan directory (a same-basename project on the same plan storage, #5139),
      // whose plan the fork's copy would overwrite. The fork's own runtime is known only after
      // orchestration; its plan storage is the source's or narrower (a Coder fork onto a new host
      // shares nothing), so the source's is the stricter test. The registration write re-checks
      // with the fork's own runtime.
      const planTarget = {
        projectName,
        projectPath: foundProjectPath,
        runtimeConfig: sourceRuntimeConfig,
      };
      const namesTakenFrom = allMetadata.filter(
        (m) => m.projectPath === foundProjectPath || sharesPlanDirectory(m, planTarget)
      );
      let resolvedName: string;
      if (isAutoName) {
        const existingNamesSet = new Set(namesTakenFrom.map((m) => m.name));
        // Also include local branch names to avoid silently reusing stale branches that
        // were left behind on disk but no longer exist in config metadata.
        try {
          for (const branchName of await listLocalBranches(foundProjectPath)) {
            existingNamesSet.add(branchName);
          }
        } catch (error) {
          log.debug("Failed to list local branches for fork auto-name preflight", {
            projectPath: foundProjectPath,
            error: getErrorMessage(error),
          });
        }

        const existingNames = [...existingNamesSet];
        const forkFamilyBaseName = deriveForkFamilyBaseName(sourceMetadata);
        resolvedName = generateForkBranchName(forkFamilyBaseName, existingNames);

        if (!validateWorkspaceName(resolvedName).valid) {
          // Legacy workspace names can violate current naming rules (invalid
          // chars / length). Normalize and shrink the parent base until the
          // generated fork name satisfies current invariants.
          let normalizedParent = forkFamilyBaseName
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .replace(/-+/g, "-")
            .replace(/^[-_]+|[-_]+$/g, "");

          if (!normalizedParent) {
            normalizedParent = "workspace";
          }

          let candidateParent = normalizedParent;
          while (candidateParent.length > 1) {
            resolvedName = generateForkBranchName(candidateParent, existingNames);
            if (validateWorkspaceName(resolvedName).valid) {
              break;
            }
            candidateParent = candidateParent.slice(0, -1);
          }

          if (!validateWorkspaceName(resolvedName).valid) {
            resolvedName = generateForkBranchName(candidateParent, existingNames);
          }
        }
      } else {
        resolvedName = newName;
      }

      const resolvedNameValidation = validateWorkspaceName(resolvedName);
      if (!resolvedNameValidation.valid) {
        return Err(resolvedNameValidation.error ?? "Invalid workspace name");
      }
      // Plan files live at plans/<projectName>/<name>.md, so a fork reusing the name of a workspace
      // in this project (#5009), or in a same-basename project on the same plan storage (#5139),
      // would overwrite that workspace's plan. Project-dir forks never fail on the name by
      // themselves; refuse for every runtime here, before anything is created or copied.
      // Concurrent forks can both pass this check; the registration write re-checks the name
      // (#5026). A workspace being removed stays registered until its plan is deleted, so a fork
      // cannot copy to that path in between.
      const nameTakenBy = namesTakenFrom.find((m) => m.name === resolvedName);
      if (nameTakenBy) {
        return Err(
          new WorkspaceNameTakenError(
            resolvedName,
            nameTakenBy.projectPath === foundProjectPath ? undefined : nameTakenBy.projectPath
          ).message
        );
      }

      const sourceWorkspace = this.config.findWorkspace(sourceWorkspaceId);
      const sourceRuntime = createRuntime(sourceRuntimeConfig, {
        projectPath: foundProjectPath,
        workspaceName: sourceMetadata.name,
        workspacePath: sourceWorkspace?.workspacePath,
      });

      const newWorkspaceId = this.config.generateStableId();
      forkWorkspaceId = newWorkspaceId;

      const session = this.getOrCreateSession(newWorkspaceId);
      this.initStateManager.startInit(newWorkspaceId, foundProjectPath);
      const initLogger = this.createInitLogger(newWorkspaceId);

      const initAbortController = new AbortController();
      this.initAbortControllers.set(newWorkspaceId, initAbortController);

      const projectEnvCache = new Map<string, Record<string, string>>();
      const resolveProjectEnv = async (runtimeProjectPath: string) => {
        const normalizedRuntimeProjectPath = stripTrailingSlashes(runtimeProjectPath);
        const cachedEnv = projectEnvCache.get(normalizedRuntimeProjectPath);
        if (cachedEnv) {
          return cachedEnv;
        }

        // An SSH+None fork shares the source's host directory, so the source runtime decides.
        const projectEnv = await secretsToRecord(
          secretsForWorkspace(
            this.secretsStore,
            this.config,
            normalizedRuntimeProjectPath,
            sourceRuntimeConfig
          )
        );
        projectEnvCache.set(normalizedRuntimeProjectPath, projectEnv);
        return projectEnv;
      };
      const createEnv = await resolveProjectEnv(foundProjectPath);

      let forkResult: Awaited<ReturnType<typeof orchestrateFork>>;
      try {
        forkResult = await orchestrateFork({
          sourceRuntime,
          projectPath: foundProjectPath,
          sourceWorkspaceName: sourceMetadata.name,
          newWorkspaceName: resolvedName,
          newWorkspaceId,
          initLogger,
          config: this.config,
          sourceWorkspaceId,
          sourceRuntimeConfig,
          parentMetadata: sourceMetadata,
          allowCreateFallback: false,
          abortSignal: initAbortController.signal,
          env: createEnv,
          projectEnvResolver: resolveProjectEnv,
          trusted: projectConfig.trusted ?? false,
          multiProjectExperimentEnabled: this.isExperimentEnabled(
            EXPERIMENT_IDS.MULTI_PROJECT_WORKSPACES
          ),
        });
      } catch (error) {
        // Guarantee init lifecycle cleanup when orchestrateFork rejects.
        // initLogger.logComplete deletes from initAbortControllers and ends init state.
        initLogger.logComplete(-1);
        throw error;
      }

      if (!forkResult.success) {
        initLogger.logComplete(-1);
        return Err(forkResult.error);
      }

      const {
        workspacePath,
        trunkBranch,
        forkedRuntimeConfig,
        targetRuntime,
        sourceRuntimeConfigUpdate,
        sourceRuntimeConfigUpdated,
        createdBranch: forkCreatedBranch,
      } = forkResult.data;

      // Per-workspace MCP enables live in the gitignored .xum/mcp.local.jsonc,
      // which a fresh checkout never materializes; without this copy a server
      // enabled only for the source workspace is silently gone in the fork.
      // Runs before the init hook starts (so the hook sees the fork's initial
      // configuration deterministically) and before the plugin-override
      // sanitization below (so stale plugin enables are pruned from the copy).
      // Target path = what WorkspaceMcpOverridesService will later derive for
      // the registered fork (runtime.getWorkspacePath), NOT forkResult's
      // primary-project checkout: they differ for multi-project forks, whose
      // persisted root is the multi-project container.
      await this.workspaceMcpOverridesService?.copyOverridesToForkedCheckout(sourceWorkspaceId, {
        runtime: targetRuntime,
        workspacePath: targetRuntime.getWorkspacePath(foundProjectPath, resolvedName),
        runtimeConfig: forkedRuntimeConfig,
      });

      // Run init for forked workspace (fire-and-forget like create()).
      // Multi-project forks need per-project secrets for each runtime's init hook.
      if (targetRuntime instanceof MultiProjectRuntime) {
        targetRuntime.envResolver = resolveProjectEnv;
      }

      const secrets = await resolveProjectEnv(foundProjectPath);
      // Fire-and-forget on the happy path, but keep the termination handle:
      // the sanitization-abort cleanup below deletes the fresh worktree, and
      // doing that while init still runs against the checkout races its
      // writes/open handles (a failed delete leaves an orphaned worktree that
      // collides with the next fork of the same branch).
      const initSettled = runBackgroundInit(
        targetRuntime,
        {
          projectPath: foundProjectPath,
          branchName: resolvedName,
          trunkBranch,
          workspacePath,
          initLogger,
          env: secrets,
          abortSignal: initAbortController.signal,
          // SSH+None: the host directory is not the local project, so it needs its own trust too.
          trusted: isInitHookTrusted(
            this.config,
            projectConfig.trusted,
            foundProjectPath,
            forkedRuntimeConfig
          ),
        },
        newWorkspaceId,
        workspaceUseLeasesFor(this.config),
        log
      );
      // Also retained for archive: see initSettlementPromises.
      this.retainInitSettlement(newWorkspaceId, initSettled);

      // Create a fresh source runtime handle because DockerRuntime.forkWorkspace() can
      // mutate the original runtime's container identity to target the new workspace.
      const freshSourceRuntime = createRuntime(sourceRuntimeConfig, {
        projectPath: foundProjectPath,
        workspaceName: sourceMetadata.name,
        workspacePath: sourceWorkspace?.workspacePath,
      });

      const sourceSessionDir = path.join(this.config.sessionsDir, sourceWorkspaceId);
      const newSessionDir = path.join(this.config.sessionsDir, newWorkspaceId);

      // Removed tail captured inside the try, summarized only after setup
      // survives the rollback window (see the comment at the capture site).
      // The plan file this fork created, which its registration rollback deletes (#4775).
      let copiedPlanPath: string | undefined;
      try {
        const historyCopyResult = await this.historyService.copyHistorySnapshotToNewWorkspace(
          sourceWorkspaceId,
          newWorkspaceId
        );
        if (!historyCopyResult.success) {
          throw new Error(historyCopyResult.error);
        }

        const sessionFiles = [
          "session-timing.json",
          // Code-review notes and hunk read/expand state belong to the diff the fork
          // inherits, so the fork starts with the same review progress as its source.
          REVIEW_STATE_FILE_NAME,
          ADDITIONAL_SYSTEM_CONTEXT_FILENAME,
          // Preserve the enabled/disabled toggle when forking so the fork
          // behaves identically to its source from the very first turn.
          ADDITIONAL_SYSTEM_CONTEXT_DISABLED_FILENAME,
          // The `xum tool` calls of the copied bash calls; a fork at a message then drops the
          // calls of the messages it cuts (HistoryService.truncateAfterMessage).
          BRIDGE_CALL_LOG_FILE,
        ] as const;
        for (const fileName of sessionFiles) {
          await copyIfExists(
            path.join(sourceSessionDir, fileName),
            path.join(newSessionDir, fileName)
          );
        }
        // The composer draft follows the fork like the other session files, minus staged
        // attachments (they point into the source worktree). Through DraftService so its index
        // and subscribers see the new draft.
        await this.draftForkCopier?.copyWorkspaceDraftForFork(sourceWorkspaceId, newWorkspaceId);

        if (sourceMessageId) {
          const truncateResult = await this.historyService.truncateAfterMessage(
            newWorkspaceId,
            sourceMessageId,
            {
              keepTargetMessage: true,
            }
          );
          if (!truncateResult.success) {
            throw new Error(truncateResult.error);
          }

          // Forking from a prior assistant response intentionally discards any later in-flight
          // state so the new workspace resumes cleanly at the chosen branch point.
          await this.historyService.files.promises.rm(path.join(newSessionDir, "partial.json"), {
            force: true,
          });
          if (this.sessionTimingService) {
            await this.sessionTimingService.clearTimingFile(newWorkspaceId);
          } else {
            await fsPromises.rm(path.join(newSessionDir, "session-timing.json"), { force: true });
          }
        }

        await materializeForkedPartialSnapshot({
          historyService: this.historyService,
          partialSnapshot,
          sourceWorkspaceId,
          targetWorkspaceId: newWorkspaceId,
        });

        // The fork's own copied history (after truncation and the partial snapshot), so the
        // fork's history locks, not the source's.
        const referencedStagedAttachmentPaths = await collectReferencedStagedAttachmentPaths({
          historyService: this.historyService,
          workspaceId: newWorkspaceId,
          sessionDir: newSessionDir,
        });
        if (referencedStagedAttachmentPaths.length > 0) {
          const sourceWorkspacePath = resolveWorkspaceExecutionPath(
            sourceMetadata,
            freshSourceRuntime
          );
          const targetWorkspacePath = resolveWorkspaceExecutionPath(
            {
              ...sourceMetadata,
              name: resolvedName,
              namedWorkspacePath: workspacePath,
              projectPath: foundProjectPath,
              runtimeConfig: forkedRuntimeConfig,
            },
            targetRuntime
          );
          const copyStagedAttachmentsResult = await copyStagedWorkspaceAttachments({
            sourceRuntime: freshSourceRuntime,
            targetRuntime,
            sourceWorkspacePath,
            stagedPaths: referencedStagedAttachmentPaths,
            targetWorkspacePath,
          });
          if (!copyStagedAttachmentsResult.success) {
            throw new Error(copyStagedAttachmentsResult.error);
          }
          // The fork needs its own durable copies so its snapshot archives keep them (#3947).
          await copyStagedAttachmentMirrorEntries({
            sourceSessionDir: path.join(this.config.sessionsDir, sourceWorkspaceId),
            targetSessionDir: newSessionDir,
            stagedPaths: referencedStagedAttachmentPaths,
          });
          // #4850: a source checkout that lost its copy leaves only the mirror. Host-local worktree
          // forks get the checkout copy from it through the guarded rehydration (real directories
          // only, never overwrites, so copies made above win). Best-effort like the mirror copy.
          if (isWorktreeRuntime(forkedRuntimeConfig)) {
            const rehydrated = await rehydrateStagedWorkspaceAttachments({
              runtime: targetRuntime,
              workspacePath: targetWorkspacePath,
              sessionDir: newSessionDir,
            });
            if (!rehydrated.success) {
              log.warn("Failed to materialize mirrored staged attachments in fork", {
                workspaceId: newWorkspaceId,
                error: rehydrated.error,
              });
            }
          }
        }

        // Forks inherit chat history, but their cost ledger must start fresh.
        // Persist an explicit empty usage file so later reads do not rebuild
        // historical costs from the copied messages.
        await resetForkedSessionUsage(
          this.historyService,
          this.sessionUsageService,
          newWorkspaceId,
          newSessionDir
        );
        // The plan is copied after the registration write below (#5175).
      } catch (copyError) {
        // Same ordering as abortForkRegistration below: background init still runs against this
        // checkout, so abort it and AWAIT termination before deleting the worktree.
        initAbortController.abort();
        await initSettled;
        const forkTrusted = projectConfig.trusted ?? false;
        const deleteResult = await targetRuntime
          .deleteWorkspace(
            foundProjectPath,
            resolvedName,
            true,
            undefined,
            forkTrusted,
            // An explicit fork name can reuse an existing branch; never delete that (#4775).
            { keepBranch: forkCreatedBranch !== true }
          )
          .catch((error: unknown) => ({ success: false as const, error: getErrorMessage(error) }));
        if (!deleteResult.success) {
          log.warn("Failed to remove forked worktree after a failed state copy", {
            newWorkspaceId,
            error: deleteResult.error,
          });
        }
        // No config entry exists yet, so the creation-state cleanup owns everything else: the
        // registered session, in-memory and persisted init state, and the session dir. A failure
        // there is logged, so the leftovers below are still reported (#4936).
        await this.discardCreationStateAfterRollback(newWorkspaceId, initAbortController, true);
        const message = getErrorMessage(copyError);
        return Err(
          withRollbackLeftovers(
            `Failed to copy fork state: ${message}`,
            this.forkCleanupLeftovers(targetRuntime, foundProjectPath, resolvedName, deleteResult)
          )
        );
      }

      const emitSourceMetadata = async (): Promise<void> => {
        const allMetadataUpdated = await this.config.getAllWorkspaceMetadata();
        const updatedMetadata = allMetadataUpdated.find((m) => m.id === sourceWorkspaceId) ?? null;
        const enrichedMetadata = this.enrichMaybeFrontendMetadata(updatedMetadata);
        this.publishWorkspaceMetadata(sourceWorkspaceId, enrichedMetadata);
      };

      // The fork's registration also marked its source as sharing the Coder workspace (#5114).
      // Undo that once the child row is gone, but keep it on any uncertainty: while another row
      // still uses that Coder workspace (a concurrent fork or task child of the source), or when
      // the source's config changed since, deleting the source must still keep the workspace.
      const restoreSourceRuntimeConfig = async (): Promise<void> => {
        const update = sourceRuntimeConfigUpdate;
        const coderWorkspaceName = update?.type === "ssh" ? update.coder?.workspaceName : undefined;
        if (update == null || coderWorkspaceName == null) {
          return;
        }
        // Persisted configs drop undefined fields, so compare JSON forms.
        const asPersisted = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));
        let restored = false;
        await this.config.editConfig((config) => {
          const rows = [...config.projects.values()].flatMap((p) => p.workspaces);
          const source = rows.find((w) => w.id === sourceWorkspaceId);
          const shared = rows.some(
            (w) =>
              w.id !== sourceWorkspaceId &&
              w.runtimeConfig?.type === "ssh" &&
              w.runtimeConfig.coder?.workspaceName === coderWorkspaceName
          );
          if (
            source != null &&
            !shared &&
            isDeepStrictEqual(asPersisted(source.runtimeConfig), asPersisted(update))
          ) {
            source.runtimeConfig = sourceRuntimeConfig;
            restored = true;
          }
          return config;
        });
        if (restored) {
          await emitSourceMetadata();
        }
      };

      // Compute namedWorkspacePath for frontend metadata
      const namedWorkspacePath = targetRuntime.getWorkspacePath(foundProjectPath, resolvedName);

      const metadata: FrontendWorkspaceMetadata = {
        id: newWorkspaceId,
        name: resolvedName,
        projectName,
        projectPath: foundProjectPath,
        projects: forkResult.data.projects ?? sourceMetadata.projects,
        createdAt: new Date().toISOString(),
        runtimeConfig: forkedRuntimeConfig,
        namedWorkspacePath,
        // Preserve sub-project cwd/prompt context when forking via /fork.
        subProjectPath: sourceMetadata.subProjectPath,
        aiSettings: sourceMetadata.aiSettings,
        aiSettingsByAgent: sourceMetadata.aiSettingsByAgent,
        agentId: sourceMetadata.agentId,
        // Forks with a continue message stay pending until the first accepted user send
        // can generate a more specific title, unless the user edits the title first.
        pendingAutoTitle: pendingAutoTitle === true ? true : undefined,
        ...(isAutoName
          ? {
              // Preserve the original base name only for auto-generated forks so future
              // auto-forks can keep the same numbered family without affecting manual names.
              forkFamilyBaseName: deriveForkFamilyBaseName(sourceMetadata),
              // Seamless fork: generate a numbered title like "Parent Title (1)".
              title: generateForkTitle(
                sourceMetadata.title ?? sourceMetadata.name,
                allMetadata
                  .filter((m) => m.projectPath === foundProjectPath)
                  .map((m) => m.title ?? m.name)
              ),
            }
          : {}),
      };

      // Undo everything this fork made, newest first. Shared by a failed sanitization and a
      // registration write that rejected (#4745). Returns whether the entry is provably gone, and
      // the checkout it could not delete (#4899).
      const abortForkRegistration = async (): Promise<CreationRollbackResult> => {
        // Background init is still running against this checkout: abort
        // it and AWAIT termination before deleting the worktree, or the
        // delete races init's writes/open handles and can fail, leaving
        // an orphaned worktree that collides with the next fork attempt.
        initAbortController.abort();
        await initSettled;
        const rolledBack = await this.rollbackUnsanitizedWorkspaceRegistration(newWorkspaceId);
        if (rolledBack) {
          // A failed restore leaves the source keeping the shared Coder workspace on delete, the
          // safe side, so it is logged rather than reported as a leftover.
          await restoreSourceRuntimeConfig().catch((error: unknown) => {
            log.warn("Failed to restore the source runtime config of an aborted fork", {
              newWorkspaceId,
              sourceWorkspaceId,
              error: getErrorMessage(error),
            });
          });
        }
        const leftovers: string[] = [];
        // These forks made their own checkout before registering: a new worktree (worktree,
        // devcontainer), a remote worktree at a path the fork checked was free (SSH; Coder forks
        // share the source's Coder workspace in existing mode, so the delete leaves that workspace
        // alone), or a new container (Docker: its fork refuses a container name in use, #5117).
        // Init was aborted and awaited above, so this is the same full delete as the copy-failure
        // cleanup. For a devcontainer it also removes the container the fork's init may have
        // started, which holds the fork's plan copy (#4775).
        // A multi-project fork made a fresh container directory too, on every runtime (a local
        // one's per-project deletes are no-ops); a failed plan copy rolls back through here since
        // the copy moved after the registration (#5175).
        if (
          rolledBack &&
          (isWorktreeRuntime(forkedRuntimeConfig) ||
            isDevcontainerRuntime(forkedRuntimeConfig) ||
            // An SSH+None fork shares the source's directory, like a local project-dir fork.
            (isSSHRuntime(forkedRuntimeConfig) &&
              !isSshSharedProjectDirRuntime(forkedRuntimeConfig)) ||
            isDockerRuntime(forkedRuntimeConfig) ||
            targetRuntime instanceof MultiProjectRuntime)
        ) {
          // The fork's checkout is known fresh, so force-delete is safe here.
          const deleteResult = await targetRuntime
            .deleteWorkspace(
              foundProjectPath,
              resolvedName,
              true,
              undefined,
              projectConfig.trusted ?? false,
              { keepBranch: forkCreatedBranch !== true }
            )
            .catch((error: unknown) => ({
              success: false as const,
              error: getErrorMessage(error),
            }));
          if (!deleteResult.success) {
            log.warn("Failed to remove forked worktree after an aborted registration", {
              newWorkspaceId,
              error: deleteResult.error,
            });
            leftovers.push(
              ...this.forkCleanupLeftovers(
                targetRuntime,
                foundProjectPath,
                resolvedName,
                deleteResult
              )
            );
          }
        }
        // A later workspace with this name would inherit the copy. Only once the entry is gone,
        // like the checkout: while it persists, the workspace still references its plan. Not for
        // devcontainers or Docker: the copy is inside the container, which the delete above
        // removed. For a devcontainer, deletePlanFiles would remove the host file at the same path
        // instead, which is not this fork's; for Docker it would exec into the removed container
        // and fail (#5117). A failed delete is already reported through the container it left.
        if (
          rolledBack &&
          copiedPlanPath !== undefined &&
          !isDevcontainerRuntime(forkedRuntimeConfig) &&
          !isDockerRuntime(forkedRuntimeConfig)
        ) {
          const planDeleted = await this.deletePlanFiles(
            targetRuntime,
            forkedRuntimeConfig,
            copiedPlanPath,
            // The fork never writes its legacy path; deleting a missing file is a no-op.
            getLegacyPlanFilePath(newWorkspaceId, targetRuntime.getXumHome())
          );
          if (!planDeleted.success) {
            log.warn("Failed to remove the plan file copied by an aborted fork", {
              newWorkspaceId,
              error: planDeleted.error.message,
            });
            leftovers.push(copiedPlanPath);
          }
        }
        await this.discardCreationStateAfterRollback(
          newWorkspaceId,
          initAbortController,
          rolledBack
        );
        return { entryGone: rolledBack, leftovers };
      };

      // Same pre-announcement sanitization as create(): a worktree fork of a
      // trusted repo materializes tracked files, so a committed
      // .mux/mcp.local.jsonc can carry a stale canonical plugin: enable that
      // no live workspace consented to — announced unpruned, the first agent
      // request would spawn that plugin's default-disabled MCP server. Local
      // (project-dir) forks share the source checkout, which the sibling scan
      // detects and skips (the source's consent context is alive).
      const forkIsHostLocalCheckout =
        forkedRuntimeConfig.type === "local" || forkedRuntimeConfig.type === "worktree";
      if (forkIsHostLocalCheckout) {
        this.pendingPluginSanitizations.add(newWorkspaceId);
      }
      // #4745: nothing references the fork before its registration write lands; undo it, then
      // fail with the failed step's own error.
      const undoUnregisteredFork = async (error: unknown): Promise<never> => {
        const rollback = await abortForkRegistration().catch((rollbackError: unknown) => {
          logRegistrationRollbackFailure(newWorkspaceId, rollbackError);
          return null;
        });
        throw registrationErrorWithLeftovers(error, rollback);
      };
      let releaseRegistrationLock: (() => Promise<void>) | undefined;
      try {
        if (forkIsHostLocalCheckout) {
          // Cross-process: persist + sanitize must not interleave with a
          // sibling process registering the same checkout (see
          // acquireRegistrationSanitizeLock).
          // The fork's checkout exists by now, so a lock timeout undoes it like a failed write.
          releaseRegistrationLock =
            await this.acquireRegistrationSanitizeLock().catch(undoUnregisteredFork);
        }
        // Marked in the registration write itself so a toggle from any backend cancels the
        // default granted below (#4446).
        await this.config
          .addWorkspace(foundProjectPath, metadata, {
            unrelatedWorkspaceConsentPending: true,
            // A concurrent fork may have registered this name since the early check (#5026).
            refuseTakenName: true,
            // In the same write, so a failed registration never leaves the source marked and a
            // failed mark never leaves an unregistered checkout (#5114).
            ...(sourceRuntimeConfigUpdate
              ? {
                  sourceRuntimeConfigUpdate: {
                    workspaceId: sourceWorkspaceId,
                    runtimeConfig: sourceRuntimeConfigUpdate,
                  },
                }
              : {}),
          })
          .catch(undoUnregisteredFork);
        // Persisted from here on: another backend may already use the workspace (#4883). The
        // abort itself aborts and awaits this fork's init, so the init's lease does not refuse.
        const abortForkRegistrationUnlessInUse = () =>
          this.abortCreationUnlessInUse(
            newWorkspaceId,
            initAbortController,
            abortForkRegistration,
            new Set(["init"])
          );
        rollBackForkRegistration = abortForkRegistrationUnlessInUse;
        // After the rollback is armed: a throwing metadata listener must still undo the fork.
        if (sourceRuntimeConfigUpdated) {
          await emitSourceMetadata();
        }
        // Copy the plan only now that the registration holds the name in the plan directory
        // (#5175): a fork that lost the name to a concurrent one never reaches this, so its copy
        // cannot replace the winner's live plan. The copy still overwrites the target, which can
        // then be only an orphan or the plan of a row this installation cannot see (#5174; a
        // no-clobber copy is #5487). A crash between the registration and this copy leaves the
        // fork without its plan, read as "no plan" (#5475). Explicit source/target runtimes for
        // cross-runtime safety. A plan the source
        // could not read (or the target could not store) fails the fork through the registration
        // rollback, instead of a fork missing its plan (#4826).
        try {
          // Resolving the source's location runs its one-shot SSH migration first (#5174). The
          // fork's own row is new and starts migrated.
          copiedPlanPath = await copyPlanFileAcrossRuntimes(
            freshSourceRuntime,
            targetRuntime,
            await this.resolvePlanLocation(sourceMetadata, freshSourceRuntime),
            await resolvePlanFilePath(this.config, targetRuntime, {
              name: resolvedName,
              projectName,
              projectPath: foundProjectPath,
              runtimeConfig: forkedRuntimeConfig,
            })
          );
        } catch (copyError: unknown) {
          rollBackForkRegistration = undefined;
          const rollback = await abortForkRegistrationUnlessInUse();
          initLogger.logComplete(-1);
          const copyErrorMessage = `Failed to copy fork state: ${getErrorMessage(copyError)}`;
          return Err(
            rollback.entryGone
              ? withRollbackLeftovers(copyErrorMessage, rollback.leftovers)
              : `${copyErrorMessage} Additionally, the half-created workspace registration could not be rolled back; remove workspace ${newWorkspaceId} manually before retrying.`
          );
        }
        if (forkIsHostLocalCheckout) {
          const sanitizeError = await this.sanitizeStalePluginOverridesForNewWorkspace(
            newWorkspaceId,
            workspacePath
          );
          if (sanitizeError !== undefined) {
            rollBackForkRegistration = undefined;
            const rollback = await abortForkRegistrationUnlessInUse();
            initLogger.logComplete(-1);
            return Err(
              rollback.entryGone
                ? withRollbackLeftovers(sanitizeError, rollback.leftovers)
                : `${sanitizeError} Additionally, the half-created workspace registration could not be rolled back; remove workspace ${newWorkspaceId} manually before retrying.`
            );
          }
        }
      } finally {
        await releaseRegistrationLock?.();
        this.pendingPluginSanitizations.delete(newWorkspaceId);
      }
      await this.workspaceGoalService?.inheritFromFork(sourceWorkspaceId, newWorkspaceId);

      // The fork is committed from here: the remaining steps do not throw (the grant fails
      // closed, code-workspace sync never throws).
      rollBackForkRegistration = undefined;

      // A fork is a new root workspace: opted in with its OWN generation (the metadata above
      // never copies the source's, so revoking one cannot be bypassed through the other). Granted
      // last, once sanitization and goal inheritance are in place, so an unrelated agent's first
      // send cannot race any of that setup.
      metadata.unrelatedWorkspaceConsent = await this.grantCreationUnrelatedWorkspaceConsent(
        foundProjectPath,
        newWorkspaceId,
        workspacePath
      );

      const enrichedMetadata = this.enrichFrontendMetadata(metadata);
      session.emitMetadata(enrichedMetadata);

      await this.syncCodeWorkspaceFiles(metadata);
      eventSpine.emit("workspace.created", { workspaceId: newWorkspaceId });
      return Ok({ metadata: enrichedMetadata, projectPath: foundProjectPath });
    } catch (error) {
      const message = `Failed to fork workspace: ${getErrorMessage(error)}`;
      return Err(
        rollBackForkRegistration && forkWorkspaceId != null
          ? await this.rollBackFailedRegistration(
              forkWorkspaceId,
              rollBackForkRegistration,
              message
            )
          : message
      );
    } finally {
      // Fail closed (#4455): a fork that fails after registering its row must not leave the
      // default pending on it. A no-op once the grant consumed the mark or a rollback removed the row.
      if (forkWorkspaceId != null) {
        await this.clearPendingDefaultUnrelatedConsent(forkWorkspaceId);
      }
    }
  }

  /**
   * A workspace turn's new workspace with isolation "none" (WorkspaceHost.createSharedCheckout).
   * Like a side chat, the row persists the owner's checkout path with taskIsolation "none", which
   * every removal path treats as "never delete this directory", and skips init, which the owner's
   * checkout already ran. Unlike a side chat it is a persistent workspace with its own history.
   */
  async createSharedCheckout(
    ownerWorkspaceId: string,
    options: Omit<Parameters<WorkspaceHost["createSharedCheckout"]>[1], "delegatedCreation"> & {
      delegatedCreation?: CreationSource["delegatedCreation"];
    }
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata }>> {
    const ownerMetadataResult = await this.aiService.getWorkspaceMetadata(ownerWorkspaceId);
    if (!ownerMetadataResult.success) {
      return Err(`Failed to get workspace metadata: ${ownerMetadataResult.error}`);
    }
    const ownerMetadata = ownerMetadataResult.data;
    const owner = this.config.findWorkspace(ownerWorkspaceId);
    if (owner == null) {
      return Err(`Workspace not found: ${ownerWorkspaceId}`);
    }

    const workspaceId = this.config.generateStableId();
    const projectPath = ownerMetadata.projectPath;
    this.getOrCreateSession(workspaceId);
    this.initStateManager.startInit(workspaceId, projectPath);
    const initLogger = this.createInitLogger(workspaceId);
    const initAbortController = new AbortController();
    this.initAbortControllers.set(workspaceId, initAbortController);
    initLogger.logStep("Sharing the creator's checkout (isolation: none) — skipping init");
    initLogger.logComplete(0);

    const metadata: FrontendWorkspaceMetadata = {
      id: workspaceId,
      // Unique, so the plan path and runtime identity never collide with the owner's.
      name: `shared-${workspaceId}`,
      title: options.title,
      projectName: ownerMetadata.projectName,
      projectPath,
      projects: ownerMetadata.projects,
      createdAt: new Date().toISOString(),
      runtimeConfig: borrowedCheckoutRuntimeConfig(ownerMetadata.runtimeConfig),
      namedWorkspacePath: owner.workspacePath,
      subProjectPath: ownerMetadata.subProjectPath,
      tags: options.tags,
      taskIsolation: "none",
      // The checkout stays on the owner's branch; children of this workspace branch from it.
      taskTrunkBranch: options.trunkBranch,
    };
    try {
      await this.config.addWorkspace(projectPath, metadata, {
        refuseTakenName: true,
        requireActiveParent: { workspaceId: ownerWorkspaceId, workspacePath: owner.workspacePath },
        // The checkout lender is also the source. A CLI run has no delegated turn handle.
        delegation: {
          creatorWorkspaceId: ownerWorkspaceId,
          ...(options.delegatedCreation
            ? { delegatedCreation: options.delegatedCreation }
            : { bornWithoutDelegation: true as const }),
        },
        admit: (config) =>
          assertParentAdmitsChild(config, ownerWorkspaceId, { requireRow: true, role: "creator" }),
        ...(options.defaultUnrelatedConsent === "caller-finalizes"
          ? { unrelatedWorkspaceConsentPending: true as const }
          : {}),
      });
    } catch (error) {
      await this.discardCreationStateAfterRollback(workspaceId, initAbortController, true);
      return Err(`Failed to create a workspace in the shared checkout: ${getErrorMessage(error)}`);
    }

    const registered = (await this.config.getAllWorkspaceMetadata()).find(
      (candidate) => candidate.id === workspaceId
    );
    const enrichedMetadata = this.enrichFrontendMetadata(registered ?? metadata);
    this.getOrCreateSession(workspaceId).emitMetadata(enrichedMetadata);
    eventSpine.emit("workspace.created", { workspaceId });
    return Ok({ metadata: enrichedMetadata });
  }

  /**
   * Start a `/side` chat (Codex's side conversation): an ephemeral fork of `parentWorkspaceId`
   * that inherits its history, shares its checkout, and is hidden from the workspace list. Each
   * invocation starts an independent conversation; existing side chats are left alone.
   *
   * Unlike fork(), no checkout is created: the row persists the parent's checkout path with
   * taskIsolation "none", which every removal path already treats as "never delete this
   * directory". Init and staged-attachment copies are skipped because the parent's checkout
   * already has them; only the plan (stored by workspace name) is copied.
   */
  async createSideChat(
    parentWorkspaceId: string
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata; projectPath: string }>> {
    // Held through registration: removal and archive of the parent take the same lock, so a side
    // chat is never registered against a parent (or checkout) that is going away meanwhile. The
    // parent is re-read inside the lock for the same reason.
    return await this.withTaskTreeLifecycleLock(parentWorkspaceId, () =>
      this.createSideChatLocked(parentWorkspaceId)
    );
  }

  private async createSideChatLocked(
    parentWorkspaceId: string
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata; projectPath: string }>> {
    if (this.archivingWorkspaces.has(parentWorkspaceId)) {
      return Err(`Workspace is being archived: ${parentWorkspaceId}.`);
    }
    const parentMetadataResult = await this.aiService.getWorkspaceMetadata(parentWorkspaceId);
    if (!parentMetadataResult.success) {
      return Err(`Failed to get workspace metadata: ${parentMetadataResult.error}`);
    }
    const parentMetadata = parentMetadataResult.data;
    const refusal = getSideChatCreationRefusal(parentMetadata);
    if (refusal != null) {
      return Err(refusal);
    }
    if (isWorkspaceArchived(parentMetadata.archivedAt, parentMetadata.unarchivedAt)) {
      return Err("Side chats are not available in archived workspaces.");
    }
    const parentWorkspace = this.config.findWorkspace(parentWorkspaceId);
    if (parentWorkspace == null) {
      return Err(`Workspace not found: ${parentWorkspaceId}`);
    }

    // Each /side request creates an independent conversation; existing side chats stay open.
    const newWorkspaceId = this.config.generateStableId();
    // Unique per side chat, so the plan path and runtime identity never collide with a real
    // workspace; the user never sees it (the title is shown instead).
    const name = `side-${newWorkspaceId}`;
    const projectPath = parentMetadata.projectPath;
    const partialSnapshot = await this.historyService.readPartial(parentWorkspaceId);

    const session = this.getOrCreateSession(newWorkspaceId);
    this.initStateManager.startInit(newWorkspaceId, projectPath);
    const initLogger = this.createInitLogger(newWorkspaceId);
    const initAbortController = new AbortController();
    this.initAbortControllers.set(newWorkspaceId, initAbortController);
    initLogger.logStep("Sharing the main chat's checkout for this side chat — skipping init");
    initLogger.logComplete(0);

    const parentSessionDir = path.join(this.config.sessionsDir, parentWorkspaceId);
    const newSessionDir = path.join(this.config.sessionsDir, newWorkspaceId);
    let registered = false;
    try {
      const historyCopyResult = await this.historyService.copyHistorySnapshotToNewWorkspace(
        parentWorkspaceId,
        newWorkspaceId
      );
      if (!historyCopyResult.success) {
        throw new Error(historyCopyResult.error);
      }
      // The parent's scratchpad context applies to questions about it as well.
      for (const fileName of [
        ADDITIONAL_SYSTEM_CONTEXT_FILENAME,
        ADDITIONAL_SYSTEM_CONTEXT_DISABLED_FILENAME,
      ]) {
        await copyIfExists(
          path.join(parentSessionDir, fileName),
          path.join(newSessionDir, fileName)
        );
      }
      // Preserve the main chat's visible context, never its live/recoverable execution state.
      await materializeSideChatHistorySnapshot({
        historyService: this.historyService,
        partialSnapshot,
        targetWorkspaceId: newWorkspaceId,
      });
      await resetForkedSessionUsage(
        this.historyService,
        this.sessionUsageService,
        newWorkspaceId,
        newSessionDir
      );

      const metadata: FrontendWorkspaceMetadata = {
        id: newWorkspaceId,
        name,
        title: SIDE_CHAT_INITIAL_TITLE,
        // Inherited history is context, not the side conversation's topic. The regular pending
        // title flow uses its first accepted user message, without the copied parent messages.
        pendingAutoTitle: true,
        projectName: parentMetadata.projectName,
        projectPath,
        projects: parentMetadata.projects,
        createdAt: new Date().toISOString(),
        runtimeConfig: parentMetadata.runtimeConfig,
        namedWorkspacePath: parentWorkspace.workspacePath,
        subProjectPath: parentMetadata.subProjectPath,
        // Match fork(): renderer storage alone cannot preserve backend model/agent overrides.
        aiSettings: parentMetadata.aiSettings,
        aiSettingsByAgent: parentMetadata.aiSettingsByAgent,
        agentId: parentMetadata.agentId,
        taskIsolation: "none",
        sideChatParentWorkspaceId: parentWorkspaceId,
      };
      await this.config.addWorkspace(projectPath, metadata, {
        refuseTakenName: true,
        requireActiveParent: {
          workspaceId: parentWorkspaceId,
          workspacePath: parentWorkspace.workspacePath,
        },
      });
      registered = true;

      // Plans live under the workspace's name, which the side chat does not share, so the
      // parent's plan is copied for the side chat to see the same plan context. After the
      // registration, like fork() (#5175); removing the side chat deletes the copy.
      const sideChatRuntime = createRuntimeForWorkspace(metadata);
      const parentRuntime = createRuntime(parentMetadata.runtimeConfig, {
        projectPath,
        workspaceName: parentMetadata.name,
        workspacePath: parentWorkspace.workspacePath,
      });
      await copyPlanFileAcrossRuntimes(
        parentRuntime,
        sideChatRuntime,
        await this.resolvePlanLocation(parentMetadata, parentRuntime),
        await resolvePlanFilePath(this.config, sideChatRuntime, {
          name,
          projectName: parentMetadata.projectName,
          projectPath,
          runtimeConfig: parentMetadata.runtimeConfig,
        })
      );

      const enrichedMetadata = this.enrichFrontendMetadata(metadata);
      session.emitMetadata(enrichedMetadata);
      return Ok({ metadata: enrichedMetadata, projectPath });
    } catch (error) {
      const message = `Failed to start side chat: ${getErrorMessage(error)}`;
      if (registered) {
        // The row shares the parent's checkout, so removal only deletes the side chat's own
        // state (and any plan copy).
        const removed = await this.removeWhileTaskTreeLocked(newWorkspaceId, true).catch(
          (removeError: unknown) => Err(getErrorMessage(removeError))
        );
        if (!removed.success) {
          log.warn("Failed to roll back a side chat", { newWorkspaceId, error: removed.error });
        }
        return Err(message);
      }
      // Nothing was registered, so the session directory and in-memory state are all there is
      // to undo.
      await this.discardCreationStateAfterRollback(newWorkspaceId, initAbortController, true);
      return Err(message);
    }
  }

  private sideChatIdsOf(parentWorkspaceId: string): string[] {
    return [...this.config.loadConfigOrDefault().projects.values()]
      .flatMap((project) => project.workspaces)
      .flatMap((ws) =>
        ws.sideChatParentWorkspaceId === parentWorkspaceId && ws.id != null ? [ws.id] : []
      );
  }

  /**
   * Discard the `/side` chats of a workspace. Side chats are ephemeral and share the parent's
   * checkout, so parent removal/archive discards all of them. A failure leaves a hidden row
   * that a later explicit close or parent cleanup can retry.
   */
  private async removeSideChatsOf(
    parentWorkspaceId: string,
    taskTreeLockHeld = false
  ): Promise<void> {
    for (const sideChatId of this.sideChatIdsOf(parentWorkspaceId)) {
      const result = await (
        taskTreeLockHeld
          ? this.removeWhileTaskTreeLocked(sideChatId, true)
          : this.remove(sideChatId, true)
      ).catch((error: unknown) => Err(getErrorMessage(error)));
      if (!result.success) {
        log.warn("Failed to discard side chat", { sideChatId, error: result.error });
      }
    }
  }

  async prepareManualWorkflowInvocation(workspaceId: string): Promise<void> {
    const trimmed = workspaceId.trim();
    assert(trimmed.length > 0, "prepareManualWorkflowInvocation requires workspaceId");
    const goalService = this.workspaceGoalService;
    if (!goalService) {
      return;
    }

    // Slash workflows are explicit user interventions, so they should preempt
    // pending automatic goal continuations just like queued composer messages do.
    goalService.clearPendingContinuationForManualUserMessage(trimmed);
    const goal = await goalService.acknowledgeUser(trimmed);
    if (goal?.status !== "active") {
      return;
    }

    const result = await goalService.setGoal({
      workspaceId: trimmed,
      status: "paused",
      initiator: "auto",
    });
    if (!result.success) {
      log.warn("Failed to auto-pause goal for workflow slash invocation", {
        workspaceId: trimmed,
        error: result.error,
      });
    }
  }

  async appendWorkflowRunInvocation(input: {
    workspaceId: string;
    rawCommand: string;
    scriptPath: string;
    args: unknown;
    runId: string;
    status: string;
    result: unknown;
    synthetic?: boolean;
    run?: WorkflowRunRecord;
  }): Promise<boolean> {
    assert(input.workspaceId.length > 0, "appendWorkflowRunInvocation requires workspaceId");
    assert(input.rawCommand.trim().length > 0, "appendWorkflowRunInvocation requires rawCommand");
    assert(input.scriptPath.length > 0, "appendWorkflowRunInvocation requires workflow scriptPath");
    assert(input.runId.length > 0, "appendWorkflowRunInvocation requires runId");

    const now = Date.now();
    void this.updateRecencyTimestamp(input.workspaceId, now);
    const commandPrefix = input.rawCommand.trim().split(/\s+/u)[0] ?? "/workflow";
    const userMessage = createMuxMessage(
      `workflow-run-command-${input.runId}`,
      "user",
      input.rawCommand,
      {
        timestamp: now,
        ...(input.synthetic === true ? { synthetic: true, uiVisible: true } : {}),
        muxMetadata: {
          type: WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE,
          rawCommand: input.rawCommand,
          commandPrefix,
          runId: input.runId,
        },
      }
    );
    const workflowMessage = buildWorkflowRunCardMessage(
      { scriptPath: input.scriptPath, args: input.args },
      {
        runId: input.runId,
        status: input.status,
        result: input.result,
        ...(input.run != null ? { run: input.run } : {}),
      },
      now
    );
    workflowMessage.metadata = {
      timestamp: now,
      synthetic: true,
      uiVisible: true,
      muxMetadata: {
        type: WORKFLOW_RUN_CARD_DISPLAY_METADATA_TYPE,
        runId: input.runId,
      },
    };

    const session = this.getOrCreateSession(input.workspaceId);
    const userAppend = await this.historyService.appendToHistory(input.workspaceId, userMessage);
    if (!userAppend.success) {
      log.error("Failed to append workflow slash command to history", {
        workspaceId: input.workspaceId,
        runId: input.runId,
        error: userAppend.error,
      });
      return false;
    }
    session.emitChatEvent({ ...userMessage, type: "message" });

    const toolAppend = await this.historyService.appendToHistory(
      input.workspaceId,
      workflowMessage
    );
    if (!toolAppend.success) {
      log.error("Failed to append workflow run card to history", {
        workspaceId: input.workspaceId,
        runId: input.runId,
        error: toolAppend.error,
      });
      return false;
    }
    session.emitChatEvent({ ...workflowMessage, type: "message" });
    return true;
  }

  async isWorkflowInvocationCurrent(workspaceId: string, runId: string): Promise<boolean> {
    return (await this.getWorkflowInvocationCurrentness(workspaceId, runId)) === "current";
  }

  // ---------------------------------------------------------------------------
  // Native plan review (workspace.planReview.*): thin adapters over planReviewService.
  // Record rows are appended without waking the agent and published like workflow rows.
  // ---------------------------------------------------------------------------

  private get planReviewHistoryDeps(): PlanReviewHistoryDeps {
    return {
      historyService: this.historyService,
      emitChatEvent: (workspaceId, message) =>
        this.getOrCreateSession(workspaceId).emitChatEvent({ ...message, type: "message" }),
    };
  }

  planReviewGetState(workspaceId: string): Promise<Result<PlanReviewState, PlanReviewError>> {
    return getPlanReviewState(this.historyService, workspaceId);
  }

  async planReviewEnsureSnapshot(
    workspaceId: string,
    proposalToolCallId?: string
  ): Promise<Result<EnsurePlanSnapshotResult, PlanReviewError>> {
    const metadata = await this.getInfo(workspaceId);
    if (!metadata) {
      return Err({ type: "plan_missing", message: `Workspace not found: ${workspaceId}` });
    }
    // No in-process fencing needed: ensurePlanSnapshot re-checks the generation and the plan
    // file's existence under the history write lock (see its admission contract).
    const result = await ensurePlanSnapshot(this.planReviewHistoryDeps, {
      workspaceId,
      metadata,
      // Outside the agent loop: the host's runtimes.
      runtimeFactory: nodeRuntimeFactory,
      planStorage: this.config,
      ...(proposalToolCallId !== undefined ? { proposalToolCallId } : {}),
    });
    // The client only shows the error; log the skip so an oversized plan is visible server-side
    // too, as the propose_plan capture path already does (#4421).
    if (!result.success && result.error.type === "plan_too_large") {
      log.warn("plan review: skipping on-demand snapshot, plan too large", {
        workspaceId,
        proposalToolCallId,
        error: result.error.message,
      });
    }
    return result;
  }

  planReviewSetThreadResolved(
    workspaceId: string,
    threadId: string,
    resolved: boolean
  ): Promise<Result<PlanReviewState, PlanReviewError>> {
    return setPlanReviewThreadResolved(this.planReviewHistoryDeps, {
      workspaceId,
      threadId,
      resolved,
    });
  }

  /**
   * Validate and stamp the feedback, then send it as an ordinary user turn so the plan agent
   * wakes with the envelope in its context. Feedback is only admitted as an immediate turn:
   * while the workspace is busy it is refused instead of queued, because the generic queue's
   * Stop/edit restoration returns queued input to the composer as plain text, which would drop
   * the structured review metadata (a resent envelope is neutralized and never enters review
   * state). The caller keeps its drafts and sends again once the turn finishes.
   *
   * Acceptance can be asynchronous: when the send trips on-send auto-compaction, only the
   * compaction request is appended now, carrying the feedback (text and plan-review metadata)
   * as its nested follow-up, and the authentic feedback row lands exactly once when that
   * follow-up dispatches (also across failure, restart and Stop; see
   * agentSession.planReviewCompactionHandoff.test.ts). The returned state reflects committed
   * review records, so it omits such feedback until then; clients refresh from transcript events.
   */
  async planReviewSubmitFeedback(
    workspaceId: string,
    input: SubmitPlanReviewFeedbackInput & { options: SendMessageOptions }
  ): Promise<Result<{ feedbackId: string; state: PlanReviewState | null }, PlanReviewError>> {
    // The feedback binds snapshot/thread ids read from history BEFORE sendMessage's entry
    // check, so a context clear/reset/replace committed in that gap (idle workspace, another
    // window) would append a row whose references were just discarded — the projection would
    // skip it as dangling while the transcript still shows it as sent. Compare the mutation
    // epoch in the same synchronous block that enters sendMessage (which counts the send as
    // in-preflight and re-probes the epoch itself), so a discard either lands before this check
    // and is refused here, or is refused by acquireContextMutationAdmissionGuard until the row
    // is admitted. The user re-sends against fresh state.
    // The oRPC schema omits edit fields; assert for internal callers because an edit would
    // truncate history at its target before the feedback row persists.
    assert(
      input.options.editMessageId === undefined &&
        input.options.historyEditPrecondition === undefined &&
        input.options.unfencedEdit === undefined,
      "plan review feedback cannot carry edit semantics"
    );
    // Whether the referenced snapshot and threads still exist is checked where it can be
    // decided: under the history write lock at the row's actual append (sendMessage's
    // publication, see createPlanReviewFeedbackPrecondition), which also covers partial
    // truncations, sibling backends and feedback deferred behind on-send compaction.
    const epochAtPrepare = this.contextMutationGate.epoch(workspaceId);
    const prepared = await preparePlanReviewFeedback(
      this.historyService,
      workspaceId,
      input,
      input.options
    );
    if (!prepared.success) return prepared;
    if (this.contextMutationGate.epoch(workspaceId) !== epochAtPrepare) {
      return Err({
        type: "send_failed",
        error: {
          type: "unknown",
          raw: "Plan review feedback was not sent: the workspace context was cleared or reset while it was being prepared. Review the current plan and send again.",
        },
      });
    }
    const sent = await this.sendMessage(
      workspaceId,
      prepared.data.text,
      {
        ...input.options,
        muxMetadata: prepared.data.muxMetadata,
      },
      // Never queue feedback (see above): requireIdle refuses instead of queueing when busy.
      // The user's own send, so it launches its turn with the agent they chose.
      { requireIdle: true, planReviewFeedback: true, launchesTurn: true }
    );
    if (!sent.success) {
      return Err({
        type: "send_failed",
        error:
          sent.error.type === "unknown" && sent.error.raw === IDLE_ONLY_BUSY_SKIP_MESSAGE
            ? {
                type: "unknown",
                raw: "Plan review feedback was not sent: the agent is busy. Send it again once the current turn finishes.",
              }
            : sent.error,
      });
    }
    // The feedback row is durable (and may already drive a turn) once sendMessage succeeds. A
    // failed refresh must not turn that into an error: a client keeping its drafts on failure
    // would resend and duplicate the threads and the turn. Report success without state.
    const state = await getPlanReviewState(this.historyService, workspaceId);
    if (!state.success) {
      log.warn("plan review: feedback sent but refreshing review state failed", {
        workspaceId,
        feedbackId: prepared.data.feedbackId,
        error: state.error,
      });
      return Ok({ feedbackId: prepared.data.feedbackId, state: null });
    }
    return Ok({ feedbackId: prepared.data.feedbackId, state: state.data });
  }

  /**
   * Three-state currentness: "indeterminate" means history/provenance could not be read or
   * ordered, so the answer is unknown rather than no. Callers that would permanently settle a
   * terminal wake on a negative answer (the terminal-attention drain records a superseded
   * settlement marker) must retain and retry on "indeterminate" instead; boolean callers treat
   * it as not-current,
   * the pre-existing fail-safe for non-destructive decisions.
   */
  async getWorkflowInvocationCurrentness(
    workspaceId: string,
    runId: string
  ): Promise<"current" | "not_current" | "indeterminate"> {
    assert(workspaceId.length > 0, "getWorkflowInvocationCurrentness requires workspaceId");
    assert(runId.length > 0, "getWorkflowInvocationCurrentness requires runId");

    const decision = await this.findWorkflowInvocationDecisionRow(workspaceId, runId);
    if (decision.status === "error") {
      return "indeterminate";
    }
    if (decision.status === "found" && decision.outcome === "invocation") {
      return "current";
    }

    // Kernel-launched runs (mux.workflow_run / mux.workflow_resume inside code_execution) leave
    // no recognizable invocation part in history, so the backward walk above stops at the prior
    // real user message (or, after a delivered result, at that consumed terminal message) and
    // would wrongly drop the run's notify_on_terminal wake. Their durable provenance is the
    // agent-workflow-runs sidecar, which snapshots the ID of the decision row that was newest
    // at record time: the run is current exactly when that row is still the newest decision row.
    // Row identity, not wall-clock ordering, so a backward clock correction can neither strand
    // a legitimate wake nor let a pre-supersession reference outrank a newer boundary. For a
    // consumed boundary, equality means a background resume/retry was recorded after the prior
    // result was delivered. References without a boundary snapshot (pre-upgrade entries,
    // record-time read failures) cannot be ordered against the decision row at all and defer
    // as indeterminate below.
    let references: AgentWorkflowRunReference[];
    try {
      references = await readAgentWorkflowRunReferences(
        path.join(this.config.sessionsDir, workspaceId)
      );
    } catch (error: unknown) {
      // The sidecar is the only invocation evidence a kernel-launched run has, so an
      // unreadable file is "cannot know right now", not "no reference": defer wake decisions
      // exactly like an unreadable history.
      log.warn("Could not read workflow run references for currentness", {
        workspaceId,
        runId,
        error,
      });
      return "indeterminate";
    }
    const reference = references.find((candidate) => candidate.runId === runId);
    if (decision.status === "none") {
      // A decision-free history is current only for a reference whose snapshot verified an
      // empty history at record time (null): kernel launches from a new or fully cleared
      // workspace (e.g. a heartbeat turn) have no decision row before or after, and their wake
      // must still deliver. Every other surviving reference fails safe, because a full clear
      // (truncateHistory) removes every row WITHOUT appending a reset boundary while leaving
      // the sidecar intact, and a reference pointing at a cleared row, or one without a
      // verified snapshot, must not inject a workflow result into the freshly cleared
      // conversation.
      return reference?.afterBoundaryMessageId === null ? "current" : "not_current";
    }
    if (reference == null) {
      return "not_current";
    }
    if (reference.afterBoundaryMessageId === undefined) {
      // No boundary snapshot (pre-upgrade entry or record-time history read failure): row
      // identity cannot be verified, and wall-clock ordering is the exact hole the identity
      // path exists to close (a backward clock correction would let a pre-supersession
      // reference outrank a newer manual turn and deliver its output under that turn's tool
      // policy). Fail quiet rather than deliver or defer forever: this is a deliberately
      // accepted narrow window (downgrade-stripped or snapshot-failed launches), and the
      // run's result stays retrievable via an explicit workflow_resume, which re-records the
      // reference with a fresh boundary.
      return "not_current";
    }
    if (reference.afterBoundaryMessageId === null) {
      // Verified-empty snapshot: a decision row now exists, so it appeared after the record.
      return "not_current";
    }
    return reference.afterBoundaryMessageId === decision.messageId ? "current" : "not_current";
  }

  /**
   * The newest invocation-decision row for this run: a manual user/reset supersession, a
   * consumed terminal result for the run, or a direct invocation part. Shared by
   * isWorkflowInvocationCurrent and the sidecar record path so both sides of the identity
   * comparison classify rows identically.
   */
  private async findWorkflowInvocationDecisionRow(
    workspaceId: string,
    runId: string
  ): Promise<
    | {
        status: "found";
        outcome: "invocation" | "consumed" | "superseded";
        messageId: string;
      }
    | { status: "none" }
    | { status: "error" }
  > {
    const state: {
      found: {
        outcome: "invocation" | "consumed" | "superseded";
        messageId: string;
      } | null;
    } = { found: null };
    const historyResult = await this.historyService.iterateFullHistory(
      workspaceId,
      "backward",
      (messages) => {
        for (const message of messages) {
          if (isManualUserSupersessionMessage(message) || isResetBoundaryMessage(message)) {
            state.found = { outcome: "superseded", messageId: message.id };
            return false;
          }
          if (
            isWorkflowResultContinuationMessage(message, runId) ||
            isCoalescedWorkflowResultMessage(message, runId) ||
            isTerminalWorkflowTaskAwaitResultMessage(message, runId) ||
            isTerminalWorkflowToolResultMessage(message, runId)
          ) {
            state.found = { outcome: "consumed", messageId: message.id };
            return false;
          }
          if (isWorkflowInvocationMessage(message, runId)) {
            state.found = { outcome: "invocation", messageId: message.id };
            return false;
          }
        }
        return undefined;
      }
    );
    if (!historyResult.success) {
      log.warn("Could not read history before workflow continuation", {
        workspaceId,
        runId,
        error: historyResult.error,
      });
      return { status: "error" };
    }
    return state.found != null
      ? { status: "found", outcome: state.found.outcome, messageId: state.found.messageId }
      : { status: "none" };
  }

  /** Testable seam for the pre-truncation retirement in truncateHistory. */
  private async retireKernelWorkflowRunReferences(workspaceId: string): Promise<void> {
    await clearAgentWorkflowRunReferences(path.join(this.config.sessionsDir, workspaceId));
  }

  /**
   * Boundary snapshot for the agent-workflow-runs sidecar: the message ID of the newest
   * invocation-decision row for this run, or null when history has none. Recorded at
   * background launch/resume so isWorkflowInvocationCurrent can compare row identity instead
   * of wall-clock timestamps, which clock corrections can reorder.
   */
  async getWorkflowInvocationBoundaryMessageId(
    workspaceId: string,
    runId: string
  ): Promise<string | null> {
    assert(workspaceId.length > 0, "getWorkflowInvocationBoundaryMessageId requires workspaceId");
    assert(runId.length > 0, "getWorkflowInvocationBoundaryMessageId requires runId");
    const decision = await this.findWorkflowInvocationDecisionRow(workspaceId, runId);
    // A read failure must not masquerade as a verified-empty history: persisting null would
    // permanently fail the run's currentness check even after storage recovers. Throw so the
    // record path can distinguish and record a rediscovery-only reference instead.
    if (decision.status === "error") {
      throw new Error("workflow invocation boundary unavailable: history read failed");
    }
    return decision.status === "found" ? decision.messageId : null;
  }

  /**
   * Archive admission pairing for MCP prompt discovery (workspace.mcp.prompts.list), which
   * readies the runtime and starts cached stdio servers outside any stream. The guard check and
   * the counter increment run in one synchronous block, mirroring executeBash: a discovery
   * admitted first holds the archive gate open until the caller disposes the admission, and one
   * entering after the gate armed (or against an archived workspace) is refused with undefined.
   *
   * Removal refuses new discoveries too (#4760), and aborts and joins the ones admitted before
   * it started (#4805): the discovery must run under the returned signal.
   */
  acquireMcpPromptDiscoveryAdmission(
    workspaceId: string
  ): (Disposable & { signal: AbortSignal }) | undefined {
    return this.operationAdmission.acquireMcpPromptDiscoveryAdmission(workspaceId);
  }

  /**
   * Snapshot archives capture only git-visible state, so the git-excluded staging dir is gone once
   * restore recreates the checkout (#3947). Put back every mirrored upload, including ones only a
   * persisted draft references. Best-effort: the restored checkout is already live, and downloads fall back
   * to the mirror anyway. Uploads staged before the mirror existed have no copy and stay lost.
   */
  private async rehydrateStagedAttachmentsAfterSnapshotRestore(
    workspaceId: string,
    metadata: WorkspaceMetadata,
    onlyPaths?: readonly string[]
  ): Promise<void> {
    // restoreSnapshotAfterUnarchive only restores worktree runtimes, whose checkout is host-local.
    assert(isWorktreeRuntime(metadata.runtimeConfig), "snapshot restores are worktree-only");
    try {
      const { runtime, workspacePath } = createRuntimeContextForWorkspace(metadata);
      const result = await rehydrateStagedWorkspaceAttachments({
        runtime,
        workspacePath,
        sessionDir: path.join(this.config.sessionsDir, workspaceId),
        onlyPaths,
      });
      if (!result.success) {
        // The pending marker stays, so the startup sweep retries.
        log.warn("Failed to restore staged attachments after snapshot restore", {
          workspaceId,
          error: result.error,
        });
        return;
      }
      if (result.data.skipped.length > 0) {
        log.debug("Skipped staged attachments without a restorable mirror copy", {
          workspaceId,
          skipped: result.data.skipped,
        });
      }
      if (result.data.failed.length > 0) {
        // Possibly transient (EACCES, ENOSPC): keep the marker so the next startup retries, but
        // only these paths (#4905). Retrying every entry would bring back restored uploads the
        // user deleted in between.
        log.warn("Failed to restore some staged attachments after snapshot restore", {
          workspaceId,
          failed: result.data.failed,
        });
        await this.writeStagedAttachmentRehydrationMarker(
          workspaceId,
          JSON.stringify(result.data.failed)
        );
        return;
      }
      await this.clearStagedAttachmentRehydrationPending(workspaceId);
    } catch (error) {
      log.warn("Failed to restore staged attachments after snapshot restore", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Uploads staged before the session mirror existed (#3947) have only the checkout copy, which
   * the snapshot archive is about to delete with the worktree (#4845). Copy the ones the chat
   * references into the mirror so unarchive can rehydrate them. Best-effort by design (#4845): a
   * skipped copy is lost exactly as before this backfill existed, and never blocks archiving.
   */
  private async backfillStagedAttachmentMirrorBeforeSnapshot(
    workspaceId: string,
    metadata: WorkspaceMetadata
  ): Promise<void> {
    // Snapshot capture runs only for worktree runtimes, whose checkout is host-local.
    assert(isWorktreeRuntime(metadata.runtimeConfig), "snapshot capture is worktree-only");
    try {
      const sessionDir = path.join(this.config.sessionsDir, workspaceId);
      // One damaged history file must not hide references in its readable siblings.
      const stagedPaths = await collectReferencedStagedAttachmentPaths({
        historyService: this.historyService,
        workspaceId,
        sessionDir,
        onUnreadable: (fileName, error) =>
          log.warn("Skipping unreadable history file for staged attachment backfill", {
            workspaceId,
            fileName,
            error: getErrorMessage(error),
          }),
      });
      if (stagedPaths.length === 0) {
        return;
      }
      const { workspacePath } = createRuntimeContextForWorkspace(metadata);
      const result = await backfillStagedAttachmentMirror({
        workspacePath,
        sessionDir,
        stagedPaths,
      });
      if (result.copied.length > 0 || result.skipped.length > 0) {
        log.info("Backfilled staged attachment mirror before snapshot archive", {
          workspaceId,
          copied: result.copied,
          skipped: result.skipped,
        });
      }
    } catch (error) {
      log.warn("Failed to backfill staged attachment mirror before snapshot archive", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private getStagedAttachmentRehydrationMarkerPath(workspaceId: string): string {
    return path.join(
      this.config.sessionsDir,
      workspaceId,
      STAGED_ATTACHMENT_REHYDRATE_PENDING_FILE_NAME
    );
  }

  /**
   * Record that a snapshot restore may recreate the checkout before rehydration runs (#4850).
   * Only worktree workspaces with a mirror need it. Best-effort: without the marker a crash in
   * that window behaves as before (downloads still fall back to the mirror).
   */
  private async markStagedAttachmentRehydrationPending(
    workspaceId: string,
    metadata: WorkspaceMetadata
  ): Promise<void> {
    // Without a pending snapshot, restore leaves the checkout untouched; a marker there would make
    // a crash look like a recreated checkout and resurrect deliberately deleted uploads.
    const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace;
    if (!isWorktreeRuntime(metadata.runtimeConfig) || entry?.worktreeArchiveSnapshot == null) {
      return;
    }
    const sessionDir = path.join(this.config.sessionsDir, workspaceId);
    try {
      const mirrorRoot = await fsPromises.lstat(
        path.join(sessionDir, STAGED_ATTACHMENT_MIRROR_DIR_NAME)
      );
      if (!mirrorRoot.isDirectory()) {
        return;
      }
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) {
        log.warn("Failed to mark staged attachment rehydration as pending", {
          workspaceId,
          error: getErrorMessage(error),
        });
      }
      return;
    }
    // Empty: the whole mirror is pending.
    await this.writeStagedAttachmentRehydrationMarker(workspaceId, "");
  }

  /**
   * Write the marker: empty for "every mirror entry", otherwise a JSON array of the staged paths
   * still to retry. Best-effort, like the marker itself.
   */
  private async writeStagedAttachmentRehydrationMarker(
    workspaceId: string,
    content: string
  ): Promise<void> {
    const markerPath = this.getStagedAttachmentRehydrationMarkerPath(workspaceId);
    try {
      // Anything but a regular file is corrupted state (#4905): a directory would fail every
      // later write with EISDIR, and writeFile would follow a symlink. lstat and rm act on the
      // entry itself, never on a link target.
      const existing = await fsPromises.lstat(markerPath).catch((error: unknown) => {
        if (isErrnoWithCode(error, "ENOENT")) {
          return null;
        }
        throw error;
      });
      if (existing != null && !existing.isFile()) {
        await fsPromises.rm(markerPath, { recursive: true, force: true });
      }
      await fsPromises.writeFile(markerPath, content);
    } catch (error) {
      log.warn("Failed to mark staged attachment rehydration as pending", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * The paths a retry covers; undefined means every mirror entry. An unreadable or malformed
   * marker also means every entry: that is the behavior before #4905 and never overwrites files.
   */
  private async readStagedAttachmentRehydrationScope(
    workspaceId: string
  ): Promise<string[] | undefined> {
    try {
      const content = await fsPromises.readFile(
        this.getStagedAttachmentRehydrationMarkerPath(workspaceId),
        "utf8"
      );
      if (content === "") {
        return undefined;
      }
      const parsed: unknown = JSON.parse(content);
      if (Array.isArray(parsed)) {
        const paths = parsed.filter((entry): entry is string => typeof entry === "string");
        if (paths.length === parsed.length) {
          return paths;
        }
      }
    } catch (error) {
      log.debug("Could not read the staged attachment rehydration marker", {
        workspaceId,
        error: getErrorMessage(error),
      });
      return undefined;
    }
    log.debug("Ignoring malformed staged attachment rehydration marker content", { workspaceId });
    return undefined;
  }

  private async clearStagedAttachmentRehydrationPending(workspaceId: string): Promise<void> {
    try {
      await fsPromises.rm(this.getStagedAttachmentRehydrationMarkerPath(workspaceId), {
        force: true,
      });
    } catch (error) {
      log.warn("Failed to clear the staged attachment rehydration marker", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Startup recovery for #4850: finish rehydration for unarchived worktree workspaces whose
   * pending marker survived a crash. Rehydration never overwrites, so a repeat is harmless.
   * A marker is the trigger, rather than rehydrating on every start, so uploads deleted from
   * the checkout on purpose are not brought back.
   */
  private async recoverPendingStagedAttachmentRehydration(
    allMetadata: readonly WorkspaceMetadata[],
    signal?: AbortSignal
  ): Promise<void> {
    for (const metadata of allMetadata) {
      if (signal?.aborted === true) {
        return;
      }
      if (!isWorktreeRuntime(metadata.runtimeConfig)) {
        continue;
      }
      // Only a regular file counts: anything else is corrupted state that clearing cannot remove,
      // and treating it as pending would re-run rehydration on every start.
      const marker = await fsPromises
        .lstat(this.getStagedAttachmentRehydrationMarkerPath(metadata.id))
        .catch(() => null);
      if (marker?.isFile() !== true) {
        continue;
      }
      // Unarchive shares this lock, so it cannot interleave with a live restore.
      await this.withTaskTreeLifecycleLock(metadata.id, async () => {
        const live = findWorkspaceEntry(this.config.loadConfigOrDefault(), metadata.id)?.workspace;
        if (live == null || isWorkspaceArchived(live.archivedAt, live.unarchivedAt)) {
          return;
        }
        await this.rehydrateStagedAttachmentsAfterSnapshotRestore(
          metadata.id,
          metadata,
          await this.readStagedAttachmentRehydrationScope(metadata.id)
        );
      });
    }
  }

  async stageAttachment(input: {
    workspaceId: string;
    filename: string;
    mediaType?: string | null;
    sizeBytes: number;
    dataBase64: string;
  }): Promise<Result<StagedWorkspaceAttachment, string>> {
    // Archive admission pairing (same synchronous block, mirroring executeBash): staging
    // writes into the checkout, so an archive must not capture/remove it mid-upload.
    if (this.archivingWorkspaces.has(input.workspaceId)) {
      return Err("Workspace is being archived. Unarchive it before attaching files.");
    }
    // Staging also writes the session-dir mirror; a removal in progress is deleting that dir.
    if (this.removingWorkspaces.has(input.workspaceId)) {
      return Err("Workspace is being removed.");
    }
    using _preflightStaging = this.operationAdmission.staging.acquire(input.workspaceId);

    const metadata = await this.getInfo(input.workspaceId);
    if (metadata == null) {
      return Err(this.workspaceNotFoundError());
    }
    if (isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)) {
      return Err("Workspace is archived. Unarchive it before attaching files.");
    }
    // Side chats are ephemeral and share the parent's checkout: staging here would leave
    // uploaded files behind after discard. Inherited attachments remain readable.
    if (metadata.sideChatParentWorkspaceId != null) {
      return Err("Attach files in the main chat instead of a side chat.");
    }

    // Deferred runtimes (Coder/SSH/devcontainer) return from create before
    // provisioning finishes; wait like executeBash so staging right after
    // creation does not write into a not-yet-ready workspace.
    await this.initStateManager.waitForInit(input.workspaceId);

    const { runtime, workspacePath } = createRuntimeContextForWorkspace(metadata);
    return stageWorkspaceAttachment({
      runtime,
      workspacePath,
      sessionDir: path.join(this.config.sessionsDir, input.workspaceId),
      filename: input.filename,
      mediaType: input.mediaType,
      sizeBytes: input.sizeBytes,
      dataBase64: input.dataBase64,
    });
  }

  async downloadStagedAttachment(input: {
    workspaceId: string;
    stagedPath: string;
  }): Promise<Result<DownloadedStagedWorkspaceAttachment, string>> {
    // Archive admission pairing (same synchronous block, mirroring stageAttachment): the
    // download reads from the checkout through the runtime, so an archive must not remove a
    // snapshot-managed checkout mid-read — and on a dedicated Coder target the admitted
    // read could reconnect and restart a workspace the archive just stopped. Downloads
    // share the staging counter: both directions are attachment transfers the archive
    // gates refuse on identically.
    if (this.archivingWorkspaces.has(input.workspaceId)) {
      return Err("Workspace is being archived. Unarchive it before downloading attachments.");
    }
    using _preflightDownload = this.operationAdmission.staging.acquire(input.workspaceId);

    const metadata = await this.getInfo(input.workspaceId);
    if (metadata == null) {
      return Err(this.workspaceNotFoundError());
    }
    if (isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)) {
      return Err("Workspace is archived. Unarchive it before downloading attachments.");
    }

    const { runtime, workspacePath } = createRuntimeContextForWorkspace(metadata);
    return readStagedWorkspaceAttachment({
      runtime,
      workspacePath,
      sessionDir: path.join(this.config.sessionsDir, input.workspaceId),
      stagedPath: input.stagedPath,
    });
  }

  /**
   * Revert the interrupted->running transition a manual resume committed when the task-attempt
   * fence refuses (or marks stale) its turn before the session ever saw it, e.g. a removal's
   * pendingRemoval marker landing between the reawaken and the fence. Without this the row stayed
   * `running` with an owned attempt and no turn. restoreInterruptedTaskAfterResumeFailure only
   * reverts a row that is still `running` under exactly `attemptId`, so a newer attempt, a Stop
   * or a report is never touched.
   */
  private async restoreTaskAfterRefusedResume(
    workspaceId: string,
    previousTaskStatus: ReturnType<AgentTaskIntegration["getAgentTaskStatus"]>,
    attemptId: string | undefined
  ): Promise<void> {
    try {
      await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
        workspaceId,
        previousTaskStatus,
        attemptId
      );
    } catch (error: unknown) {
      log.error("Failed to restore interrupted task status after a refused resume admission", {
        workspaceId,
        error,
      });
    }
  }

  /**
   * Send entry for idempotent sends. A person's manual send gets its id here: the client's
   * `options.sendId`, a re-send's own ids (held Retry), or a fresh one, so ID-less clients still
   * get a stable id for held entries. The row that accepts the send carries the ids; HistoryService
   * refuses a second row for a known id under its write lock. Automatic and synthetic sends carry
   * none (their rows stay rollback-eligible).
   */
  async sendMessage(
    workspaceId: string,
    message: string,
    options: SendMessageOptions & {
      fileParts?: FilePart[];
    },
    internal?: SendMessageInternalOptions
  ): Promise<Result<void, SendMessageError>> {
    const { sendId: clientSendId, ...optionsWithoutSendId } = options;
    const manualSend =
      (internal?.acceptanceOrigin ?? "manual") === "manual" &&
      internal?.agentInitiated !== true &&
      internal?.synthetic !== true;
    if (!manualSend) {
      // Nothing is minted here: such a send carries only the ids its caller supplies (a task
      // launch's brief, whose row must prove the brief reached history).
      return this.sendMessageWithIds(workspaceId, message, optionsWithoutSendId, internal);
    }
    const digest = computeSendDigest({
      message: message.trim(),
      fileParts: options.fileParts,
      editMessageId: options.editMessageId,
      muxMetadata: options.muxMetadata,
    });
    const sendIdentities: SendIdentity[] = internal?.sendIdentities ?? [
      clientSendId != null
        ? { id: clientSendId, digest }
        : { id: `${MINTED_SEND_ID_PREFIX}${crypto.randomUUID()}`, digest, unpublished: true },
    ];
    const key = workspaceId.trim();
    // A late arrival of an id this receiver answered "not accepted": the
    // client shows its content again, so appending it now would duplicate it. Checked and the
    // ids registered as running in one synchronous block, so getSendStatus sees one or the other.
    const sendIds = sendIdentities.map((identity) => identity.id);
    if (this.sendPreflight.isSendIdRefused(key, sendIds)) {
      log.info("sendMessage refused: the send id was already answered not accepted", {
        workspaceId: key,
      });
      return Err({ type: "unknown", raw: SEND_ID_REFUSED_MESSAGE });
    }
    using _inFlightSendIds = this.sendPreflight.trackInFlightSendIds(key, sendIds);
    return await this.sendManualMessage(
      workspaceId,
      message,
      optionsWithoutSendId,
      internal,
      sendIdentities
    );
  }

  /**
   * A user's send under the ids sendMessage gave it. A user's answer to the question of a
   * sub-agent that already reported can change that report, so it runs as a late turn of the
   * parent when it can (sendQuestionAnswerAsLateTurn); every other send takes the plain path.
   */
  private async sendManualMessage(
    workspaceId: string,
    message: string,
    options: SendMessageOptions & { fileParts?: FilePart[] },
    internal: SendMessageInternalOptions | undefined,
    sendIdentities: SendIdentity[]
  ): Promise<Result<void, SendMessageError>> {
    const lateTurn = (await this.answersReportedTask(workspaceId, options, sendIdentities))
      ? await this.sendQuestionAnswerAsLateTurn(workspaceId, message, options, sendIdentities)
      : undefined;
    return (
      lateTurn ??
      (await this.sendMessageWithIds(workspaceId, message, options, {
        ...internal,
        sendIdentities,
      }))
    );
  }

  /** Whether a send is a new answer to the question of a sub-agent that already reported. */
  private async answersReportedTask(
    workspaceId: string,
    options: SendMessageOptions,
    sendIdentities: readonly SendIdentity[]
  ): Promise<boolean> {
    if (
      parseAskUserQuestionAnswerMetadata(options.muxMetadata) == null ||
      this.agentTaskIntegration?.getAgentTaskStatus(workspaceId) !== "reported"
    ) {
      return false;
    }
    // A resent answer that history already holds adds nothing: the plain path settles it with no
    // turn, while a late turn would leave a continuation that no stream ever ends.
    const sendIds = sendIdentities.map((identity) => identity.id);
    return (await this.acceptedSendIds(workspaceId, sendIds)).size === 0;
  }

  /**
   * Runs the answer as a late turn of the parent (TaskService
   * reactivateReportedAgentTaskForQuestionAnswer), whose reply reaches the parent the way a
   * monitor wake's does. The user's own send starts that turn under the turn's correlation, and
   * its row keeps the answer metadata the question card reads. Undefined when the reactivation
   * refused before the send ran, so the answer takes the plain path.
   */
  private async sendQuestionAnswerAsLateTurn(
    workspaceId: string,
    message: string,
    options: SendMessageOptions & { fileParts?: FilePart[] },
    sendIdentities: SendIdentity[]
  ): Promise<Result<void, SendMessageError> | undefined> {
    let sent: Result<void, SendMessageError> | undefined;
    await this.agentTaskIntegration?.reactivateReportedAgentTaskForQuestionAnswer(
      workspaceId,
      message,
      async (targetId, prompt, turnOptions, turnInternal) => {
        const correlation = parseWorkspaceTurnTaskCorrelation(turnOptions.muxMetadata);
        assert(
          targetId === workspaceId && correlation != null,
          "a question answer's late turn must be correlated and target the answered workspace"
        );
        sent = await this.sendMessageWithIds(
          workspaceId,
          prompt,
          {
            ...options,
            muxMetadata: { ...options.muxMetadata, type: "workspace-turn-task", ...correlation },
          },
          // The user's input: a manual send under the ids its client gave it.
          { ...turnInternal, acceptanceOrigin: "manual", sendIdentities }
        );
        return sent;
      }
    );
    return sent;
  }

  /**
   * Receiver lookup for idempotent sends, per id:
   * - "accepted": a readable history row carries the id with its payload digest;
   * - "pending": this process still runs, queues or holds it (it may still be accepted here);
   * - "not-accepted": this process is the receiver (`receiverId` absent or ours) and holds it
   *   nowhere; the id is then remembered as refused, so a late arrival of it is refused too;
   * - "unknown": another process received it and may still run it. Never a rejection.
   * Decided under the history write lock, so no append lands between the read and the answer.
   * The answer names this receiver, so a client can record it for its sends.
   */
  async getSendStatus(
    workspaceId: string,
    sendIds: readonly string[],
    receiverId?: string
  ): Promise<
    Result<{ receiverId: string; statuses: Array<{ sendId: string; status: SendStatus }> }>
  > {
    const key = workspaceId.trim();
    if (findWorkspaceEntry(this.config.loadConfigOrDefault(), key) == null) {
      return Err(`Workspace ${key} not found`);
    }
    const isReceiver = receiverId == null || receiverId === this.sendPreflight.sendReceiverId;
    return this.historyService.resolveSendIds(key, sendIds, (evidenceOf) => {
      const pending = this.sessions.get(key)?.getPendingSendIds() ?? new Set<string>();
      for (const id of this.sendPreflight.inFlightSendIdsOf(key)) pending.add(id);
      const status = (id: string): SendStatus => {
        if (provesAccepted(evidenceOf(id))) return "accepted";
        if (pending.has(id)) return "pending";
        if (!isReceiver) return "unknown";
        this.sendPreflight.refuseSendId(key, id);
        return "not-accepted";
      };
      return {
        receiverId: this.sendPreflight.sendReceiverId,
        statuses: sendIds.map((sendId) => ({ sendId, status: status(sendId) })),
      };
    });
  }

  /**
   * The send ids durable history holds a row for (accepted). Passive, unlike getSendStatus: it
   * records no refusal, so it never fences a send still on its way (the draft merge uses it).
   */
  async acceptedSendIds(workspaceId: string, sendIds: readonly string[]): Promise<Set<string>> {
    const key = workspaceId.trim();
    if (sendIds.length === 0) return new Set();
    const result = await this.historyService.resolveSendIds(
      key,
      sendIds,
      (evidenceOf) => new Set(sendIds.filter((id) => provesAccepted(evidenceOf(id))))
    );
    if (!result.success) throw new Error(`Accepted send lookup failed: ${result.error}`);
    return result.data;
  }

  private async sendMessageWithIds(
    workspaceId: string,
    message: string,
    options: SendMessageOptions & {
      fileParts?: FilePart[];
    },
    internal?: SendMessageInternalOptions
  ): Promise<Result<void, SendMessageError>> {
    log.debug("sendMessage handler: Received", {
      workspaceId,
      messagePreview: message.substring(0, 50),
      agentId: options?.agentId,
      options,
    });
    // Codex P2 (PRRT_kwDOPxxmWM6b-orA): capture authoring time at request
    // entry, before the preflight awaits below (pricing gate, AI-settings
    // persistence). Goal safety compares this against goal creation, so
    // sampling later — at enqueue or dispatch — would misclassify a message
    // the user authored before a goal became visible as an intervention
    // against it, pausing the fresh goal.
    // Wall clock on purpose: messageQueue folds it with Date.now() and
    // WorkspaceGoalService.acknowledgeUser compares it with its wall-clock gate (#7282).
    const authoredAtMs = nodeClock.nowMs();
    // Deliberate picker intent pins agent-task AI fields; only a person's own send may carry
    // it. Strip it here so it never reaches the queue, AgentSession, or persisted options.
    const { aiSelectionIntent, ...optionsWithoutAiSelectionIntent } = options;
    options = optionsWithoutAiSelectionIntent;
    const pinIntent =
      (internal?.acceptanceOrigin ?? "manual") === "manual" && internal?.agentInitiated !== true
        ? aiSelectionIntent
        : undefined;
    // Plan-review rows may only come from the dedicated endpoints, which validate them first.
    // Every generic send (oRPC/UI, CLI, ACP prompts, workflow continuations) enters here, and so
    // does anything it later queues or defers behind compaction; refuse before any side effect.
    if (internal?.planReviewFeedback !== true && carriesPlanReviewMetadata(options.muxMetadata)) {
      return Err({ type: "unknown", raw: PLAN_REVIEW_METADATA_RESERVED_MESSAGE });
    }
    if (
      internal?.artifactInteraction !== true &&
      (options.muxMetadata as { artifactInteraction?: unknown } | undefined)?.artifactInteraction !=
        null
    ) {
      return Err({ type: "unknown", raw: ARTIFACT_INTERACTION_METADATA_RESERVED_MESSAGE });
    }
    if (isNestedCompactionFollowUp(options.muxMetadata)) {
      return Err({ type: "unknown", raw: NESTED_COMPACTION_FOLLOW_UP_MESSAGE });
    }

    let resumedInterruptedTask = false;
    // The attempt this call's own reawaken won: its failure rollback is CAS'd on it.
    let resumedAttemptId: string | undefined;
    let previousTaskStatus: ReturnType<AgentTaskIntegration["getAgentTaskStatus"]>;
    let claimedAutoTitle = false;
    // Task-attempt admission (see TurnAdmissionToken): a send into an agent-task workspace
    // carries exactly one obligation, minted by the caller (task launch) or by TaskService at the
    // handoff below. The queue owns an enqueued token; the session owns an admitted one; a token
    // that reaches this method's return in neither state never produced work and is disposed
    // here — the only place a refusal path has to account for it.
    let taskTurnAdmission: TurnAdmissionToken | undefined = internal?.turnAdmission;
    let taskTurnHandedToQueue = false;
    using _taskTurnAdmissionScope = {
      [Symbol.dispose]: () => {
        if (!taskTurnHandedToQueue) taskTurnAdmission?.onDisposed("refused");
      },
    };
    // Perf harness replay mode (XUM_REPLAY_TAPES): transcripts come from tapes, so no live turn
    // may run, append history or reach providers, in any workspace. Every send enters here.
    // Refused after the admission scope above, so a caller's task token is disposed.
    if (isSessionTapeReplayMode()) {
      return Err({ type: "session_tape_replay", message: SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE });
    }
    let taskTurnAdmissionComposed = false;
    // `expectedAttemptId`: the attempt this send's own reawaken committed (see below).
    const admitTaskTurn = (expectedAttemptId?: string): Result<void, SendMessageError> => {
      if (taskTurnAdmissionComposed) return Ok(undefined);
      if (taskTurnAdmission == null) {
        const admission = this.agentTaskIntegration?.admitTaskWorkspaceTurn(workspaceId, {
          acceptanceOrigin: internal?.acceptanceOrigin ?? "manual",
          ...(expectedAttemptId != null ? { expectedAttemptId } : {}),
        });
        if (admission == null || admission.kind === "not-a-task") return Ok(undefined);
        if (admission.kind === "refused") {
          log.debug("sendMessage refused by the task-attempt fence", {
            workspaceId,
            message: admission.message,
          });
          return Err({ type: "unknown", raw: admission.message });
        }
        taskTurnAdmission = admission.token;
      }
      // The token is the refusal authority at every later gate (enqueue block, session
      // admission, dequeue), composed with any probe the caller already supplied.
      taskTurnAdmissionComposed = true;
      const callerAdmissionStale = internal?.admissionStale;
      const token = taskTurnAdmission;
      internal = {
        ...internal,
        admissionStale: () => callerAdmissionStale?.() === true || token.admissionStale(),
        turnAdmission: token,
      };
      return Ok(undefined);
    };
    try {
      // Block streaming while workspace is being renamed to prevent path conflicts
      if (this.renamingWorkspaces.has(workspaceId)) {
        log.debug("sendMessage blocked: workspace is being renamed", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being renamed. Please wait and try again.",
        });
      }

      // Block streaming while workspace is being removed to prevent races with config/session deletion.
      if (this.removingWorkspaces.has(workspaceId)) {
        log.debug("sendMessage blocked: workspace is being removed", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being deleted. Please wait and try again.",
        });
      }

      // A task checkout left unsanitized by a failed launch (#4674): no turn may start MCP in it.
      const unsanitized = this.initStateManager.getUnsanitizedCheckoutError(workspaceId);
      if (unsanitized) {
        return Err({ type: unsanitized.code, message: unsanitized.message });
      }

      // Archive admission pairing (see archiveUnlocked's refuseLiveUserActivity gate): these
      // checks run in the same synchronous block as the sendPreflight.sends increment below,
      // so a send and an archive always observe each other — whichever entry block runs first
      // refuses the other side. Also refuses sends to already-archived workspaces so no stream
      // can run hidden in a workspace the UI no longer surfaces.
      if (this.archivingWorkspaces.has(workspaceId)) {
        log.debug("sendMessage blocked: workspace is being archived", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being archived. Unarchive it before sending messages.",
        });
      }
      {
        const workspaceEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
        if (
          workspaceEntry != null &&
          isWorkspaceArchived(
            workspaceEntry.workspace.archivedAt,
            workspaceEntry.workspace.unarchivedAt
          )
        ) {
          log.debug("sendMessage blocked: workspace is archived", { workspaceId });
          return Err({
            type: "unknown",
            raw: "Workspace is archived. Unarchive it before sending messages.",
          });
        }
      }

      if (this.contextMutationGate.isMutating(workspaceId)) {
        log.debug("sendMessage blocked: a context-discarding history mutation is in progress", {
          workspaceId,
        });
        return Err({
          type: "unknown",
          raw: CONTEXT_MUTATION_SEND_BLOCKED_MESSAGE,
        });
      }
      // Stop-cascade barrier (before queueing or starting): nothing may feed a workspace whose
      // stop latch is held; the session re-checks at admission for sends already in preflight.
      if (this.agentTaskIntegration?.isWorkspaceStopInProgress(workspaceId) === true) {
        log.debug("sendMessage blocked: a stop is in progress", { workspaceId });
        return Err({ type: "unknown", raw: WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE });
      }
      const dedupeKey = internal?.queueDedupeKey;
      if (dedupeKey && this.sessions.get(workspaceId)?.hasQueuedDedupeKey(dedupeKey)) {
        return Ok(undefined);
      }
      // Restarted questions have no busy phase: regain their queue without preflight or dispatch.
      if (internal?.restoreQueued) {
        const admitted = admitTaskTurn();
        if (!admitted.success) return admitted;
        const restored = this.getOrCreateSession(workspaceId).queueMessage(message, options, {
          ...internal,
          dedupeKey,
        });
        if (restored != null) taskTurnHandedToQueue = true;
        else taskTurnAdmission?.onDisposed("no-work");
        return Ok(undefined);
      }
      // r41: capture the mutation epoch in the same synchronous block as the
      // entry check; the session's admission gates re-verify it so a
      // reset/clear/replace that completes while this send is still doing
      // pre-admission work refuses the send instead of letting it append and
      // stream stale content into the fresh context.
      let admissionEpoch = this.contextMutationGate.epoch(workspaceId);
      let compactionAdmissionStale = () => false;
      const admissionEpochStale = () =>
        compactionAdmissionStale() ||
        this.contextMutationGate.epoch(workspaceId) !== admissionEpoch;
      // r41: count this send as in-preflight until it settles: a context
      // mutation refuses while it is counted (r42), and the epoch probe
      // above refuses the send when a mutation lands first. Released on
      // every exit path; admitted sends have set PREPARING (busy) by the
      // time sendMessage returns.
      using _preflightSend = this.sendPreflight.sends.acquire(workspaceId);
      // Maintenance sends that yield to user input: requireIdle skips and queue-mode
      // heartbeats. Both must yield to a manual send in preflight rather than race it.
      const yieldsToPreflightSends =
        internal?.requireIdle === true ||
        internal?.yieldToQueuedMessages === true ||
        internal?.yieldToPreflightSends === true;
      // A queue-mode heartbeat superseded by input that arrived during its preparation is a
      // quiet success: its next slot fires anyway.
      const yieldToPreflightSend = (): Result<void, SendMessageError> => {
        log.info("sendMessage: yielded to a send in preflight during send preparation", {
          workspaceId,
        });
        return Ok(undefined);
      };
      using sessionInvisiblePreflight = this.sendPreflight.armSessionInvisiblePreflight(
        workspaceId,
        {
          supersedable: yieldsToPreflightSends,
          manual:
            (internal?.acceptanceOrigin ?? "manual") === "manual" && internal?.synthetic !== true,
        }
      );

      // Guard: avoid creating sessions for workspaces that don't exist anymore.
      const workspaceConfig = this.config.findWorkspace(workspaceId);
      if (!workspaceConfig) {
        return Err({
          type: "unknown",
          raw: this.config.getConfigLoadError() ?? "Workspace not found. It may have been deleted.",
        });
      }

      // Guard: queued agent tasks must not start streaming via generic sendMessage calls.
      // They should only be started by task orchestration once a parallel slot is available.
      if (!internal?.allowQueuedAgentTask) {
        const config = this.config.loadConfigOrDefault();
        for (const [_projectPath, project] of config.projects) {
          const ws = project.workspaces.find((w) => w.id === workspaceId);
          if (!ws) continue;
          if (
            ws.parentWorkspaceId &&
            (ws.taskStatus === "queued" || ws.taskStatus === "starting")
          ) {
            taskQueueDebug("WorkspaceService.sendMessage blocked (queued/starting task)", {
              workspaceId,
              stack: new Error("sendMessage blocked").stack,
            });
            return Err({
              type: "unknown",
              raw: "This agent task is queued or starting and cannot accept generic messages yet.",
            });
          }
          break;
        }
      } else {
        taskQueueDebug("WorkspaceService.sendMessage allowed (internal dequeue)", {
          workspaceId,
          stack: new Error("sendMessage internal").stack,
        });
      }

      const session = this.getOrCreateSession(workspaceId);

      // Skip recency update for idle compaction - preserve original "last used" time
      compactionAdmissionStale = session.captureCompactionAdmission(
        internal?.acceptanceOrigin ?? "manual"
      );
      // Storage acquisition is admission's cross-backend linearization point. Complete it
      // before pricing/settings can suspend; dispatch must never adopt a later Stop.
      const admission = await this.historyService.captureCompactionReplacement(workspaceId, {
        onRepaired: () => session.clearUsageState(),
        replaceUnreadable: (internal?.acceptanceOrigin ?? "manual") === "manual",
      });
      if (!admission.success) return Err({ type: "unknown", raw: admission.error });
      const readCompactionAdmission = () => Promise.resolve(admission);

      const muxMeta = options?.muxMetadata as { type?: string; source?: string } | undefined;
      const isIdleCompaction =
        muxMeta?.type === "compaction-request" && muxMeta?.source === "idle-compaction";
      // Use current time for recency - this matches the timestamp used on the message
      // in agentSession.sendMessage(). Keeps ExtensionMetadata in sync with chat.jsonl.
      // Wall clock, like the user message timestamp that AgentSession stamps (#7282).
      const messageTimestamp = nodeClock.nowMs();
      if (!isIdleCompaction) {
        void this.updateRecencyTimestamp(workspaceId, messageTimestamp);
      }

      const normalizedOptions = this.normalizeSendMessageAgentId(options);
      // Pins commit when the workspace takes this send: at session acceptance for a direct
      // send (a later admission refusal — stale epoch, a Stop winning — must not pin), and
      // at enqueue for a queued one, because the renderer consumes the pick on IPC success
      // and a queued entry that is later cleared would otherwise lose the pick entirely.
      // A failed pin write is logged and never fails the send.
      // Eligibility is decided NOW, before preflight persistence records this send's agent as
      // the selected one: only a send for the task's own agent may pin (legacy tasks never).
      const pinTaskEntry =
        pinIntent != null
          ? findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
          : undefined;
      const pinEligible =
        pinTaskEntry?.taskAiPins != null &&
        internal?.synthetic !== true &&
        normalizeAgentId(normalizedOptions.agentId, WORKSPACE_DEFAULTS.agentId) ===
          resolveTaskAgentIdForResume(pinTaskEntry);
      const commitAiSelectionPins = async (): Promise<void> => {
        if (!pinEligible) return;
        try {
          await this.maybePersistAISettingsFromOptions(
            workspaceId,
            normalizedOptions,
            pinIntent,
            true
          );
        } catch (error) {
          log.warn("sendMessage: failed to persist AI selection pins", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      };
      const onAccepted = pinEligible
        ? async () => {
            await commitAiSelectionPins();
            await internal?.onAccepted?.();
          }
        : internal?.onAccepted;
      const normalizedMuxMetadata = normalizedOptions.muxMetadata as MuxMessageMetadata | undefined;
      const workspaceTurnContinuationMetadata =
        normalizedMuxMetadata?.type === "workspace-turn-task" ? normalizedMuxMetadata : undefined;

      const isWorkspaceTurnContinuation = internal?.workspaceTurnContinuation === true;
      const stripWorkspaceTurnCorrelation = (
        sendOptions: SendMessageOptions & { fileParts?: FilePart[] }
      ): SendMessageOptions & { fileParts?: FilePart[] } => {
        const withoutCorrelation = { ...sendOptions };
        // A peer-message trigger keeps its machine-notification identity even when its
        // delegated-turn correlation is superseded: downgrade to plain peer attribution
        // instead of deleting the metadata wholesale, or the fixed backend trigger would
        // render as a human prompt and re-enter prompt navigation.
        const typedMuxMetadata = sendOptions.muxMetadata as MuxMessageMetadata | undefined;
        const peerTrigger =
          typedMuxMetadata?.type === "workspace-turn-task"
            ? typedMuxMetadata.agentPeerMessageTrigger
            : undefined;
        if (peerTrigger != null) {
          withoutCorrelation.muxMetadata = { type: "agent-peer-message", ...peerTrigger };
        } else {
          delete withoutCorrelation.muxMetadata;
        }
        return withoutCorrelation;
      };
      // A promoted tool-end send (sub-agent progress) overtakes trailing hidden turn-end entries
      // such as a queued heartbeat, so they must not count as superseding predecessors here — or
      // the report would be stripped of the correlation it then dispatches ahead of them with.
      // Set at the enqueue point when the target holds agent messages (#4804); a turn-end entry
      // is never promoted, so promotion follows the effective mode.
      let heldQueueOptions: typeof normalizedOptions | undefined;
      const promotesAheadOfHiddenTurnEnd = () =>
        internal?.promoteAheadOfHiddenTurnEnd === true &&
        ((heldQueueOptions ?? normalizedOptions).queueDispatchMode ?? "tool-end") === "tool-end";
      const getContinuationSendState = () => {
        const sendOptions = heldQueueOptions ?? normalizedOptions;
        const preserveCorrelation =
          !isWorkspaceTurnContinuation ||
          !session.hasQueuedOrDispatchingEntry(workspaceTurnContinuationMetadata, {
            promoteAheadOfHiddenTurnEnd: promotesAheadOfHiddenTurnEnd(),
          });
        // Dropping callbacks on a superseded correlation protects the delegated-turn OWNER
        // (its onCanceled settles the owner's handle, which the superseded entry no longer
        // represents).
        // A CLI send's callbacks settle the sender's receipt, not the delegated owner.
        const keepCallbacks = preserveCorrelation || internal?.cliReceipt != null;
        return {
          options: preserveCorrelation ? sendOptions : stripWorkspaceTurnCorrelation(sendOptions),
          onCanceled: keepCallbacks ? internal?.onCanceled : undefined,
          onAcceptedPreStreamFailure: keepCallbacks
            ? internal?.onAcceptedPreStreamFailure
            : undefined,
        };
      };

      // Reject before any settings persistence so an unpriced model can never
      // be saved for a budgeted resumable goal — including via direct callers
      // that bypass the client-side guard. Manual sends still delegate into
      // AgentSession on rejection so it can preserve the user's interruption
      // message and apply goal auto-pause safety.
      const pricingGate = await this.assertPricedModelForBudgetedGoal(
        workspaceId,
        normalizedOptions
      );
      if (!pricingGate.success) {
        if (internal?.synthetic !== true) {
          // Codex P1 (PRRT_kwDOPxxmWM6cSCjs): unlike the accepted handoffs
          // below, this rejected send never streams and cannot produce its own
          // compaction follow-up, so the handoff release does not apply. Hold
          // the reservation (released by `using` disposal after the await
          // settles) so a completing goal-scoped follow-up cannot be admitted
          // ahead of the user's intervention while the fallback persists the
          // rejected row and applies goal safety.
          internal?.assertSubmissionActive?.();
          return await session.sendMessage(message, normalizedOptions, {
            ...sendProvenance(internal),
            readCompactionAdmission,
            goalKind: internal?.goalKind,
            goalId: internal?.goalId,
            cancelState: internal?.cancelState,
            cancelSignal: internal?.cancelSignal,
            withdrawAcceptedOnCancel: internal?.withdrawAcceptedOnCancel,
            onCanceled: internal?.onCanceled,
            onAccepted,
            onAcceptedPreStreamFailure: internal?.onAcceptedPreStreamFailure,
            startStreamInBackground: internal?.startStreamInBackground,
            goalContinuation: internal?.goalContinuation,
            admissionEpochStale,
            // The rejected manual send still persists the user row; carry the
            // authoring time so goal safety and restart reconciliation can
            // prove it predates any goal published during the pricing await.
            enqueuedAtMs: authoredAtMs,
            admissionStale: internal?.admissionStale,
          });
        }
        return Err(pricingGate.error);
      }

      if (remembersSendSettings(internal)) {
        await this.maybePersistAISettingsFromOptions(workspaceId, normalizedOptions);
      }

      // Decide queue-or-direct in arrival order: a later send whose awaits above finished
      // first would otherwise enqueue ahead of an earlier one. The decision below runs
      // synchronously up to queueMessage / the session handoff.
      await sessionInvisiblePreflight.awaitEarlierDecisions();
      sessionInvisiblePreflight.markDecided();

      // A send between service entry and the session's PREPARING claim is invisible to
      // isBusy(). A later send admitted against that idle snapshot reaches StreamManager
      // while the earlier turn is streaming, and ensureStreamSafety aborts the earlier turn
      // to start the later one. Queue behind the earlier in-preflight send instead.
      // requireIdle callers keep their skip semantics below (and are never waited on, see
      // SendPreflight.sessionInvisiblePreflights); edits bypass the queue by design.
      // An idle session can still hold queued work: a report-decision hold (see
      // TurnAdmissionToken.resolveDispatch) leaves its entry queued with no turn running. A send
      // started directly here would run before that entry, so queue behind it; the queue then
      // dispatches both in order.
      const hasEarlierPreflight = sessionInvisiblePreflight.hasEarlierPreflight();
      const queuesBehindIdleQueue = !session.isBusy() && session.hasQueuedMessages();
      const shouldQueue =
        !normalizedOptions?.editMessageId &&
        (session.isBusy() ||
          queuesBehindIdleQueue ||
          (hasEarlierPreflight && !yieldsToPreflightSends));

      // Codex P1 (PRRT_kwDOPxxmWM6cGSPP): a goal-continuation dispatch closure
      // captured before a manual send entered preflight would otherwise win
      // idle admission here — the session only reports busy late in
      // AgentSession.sendMessage, so `isBusy()` alone cannot see the user's
      // in-flight turn. `sendPreflight.sends` includes THIS send (incremented
      // synchronously at entry above), so any other in-preflight send makes
      // the count exceed 1; refusing is safe because idle-only callers
      // (continuations, heartbeats) treat this as a transient skip and retry.
      const hasOtherSendInPreflight = this.sendPreflight.sends.count(workspaceId) > 1;
      if (!shouldQueue && internal?.requireIdle && hasOtherSendInPreflight) {
        return Err({
          type: "unknown",
          raw: IDLE_ONLY_BUSY_SKIP_MESSAGE,
        });
      }
      // Starting a queue-mode heartbeat here would race that input to PREPARING.
      if (
        !shouldQueue &&
        (internal?.yieldToQueuedMessages === true || internal?.yieldToPreflightSends === true) &&
        hasOtherSendInPreflight
      ) {
        return yieldToPreflightSend();
      }

      // Codex P1 (PRRT_kwDOPxxmWM6cJ6NI): the count check above is a one-shot
      // snapshot — a manual send can enter preflight during the awaits between
      // here and the session reporting busy (markInterruptedTaskRunning, the
      // admission awaits inside AgentSession.sendMessage). Compose the
      // caller's staleness probe with a live preflight re-check so
      // AgentSession's admission gates (including the last gate before the
      // pre-turn batch becomes irrevocable) re-validate idleness; refusal
      // rolls back the synthetic row and idle-only callers retry. Queue-mode heartbeats
      // carry the same probe so they cannot claim PREPARING against a manual send that
      // entered preflight after their entry check (see the quiet yield below).
      if (yieldsToPreflightSends) {
        const callerAdmissionStale = internal?.admissionStale;
        internal = {
          ...internal,
          admissionStale: () =>
            callerAdmissionStale?.() === true || this.sendPreflight.sends.count(workspaceId) > 1,
        };
      }

      if (shouldQueue) {
        // Mirrors AgentSession's cancelBeforeAcceptance for the queue path: a send withdrawn
        // during the preflight awaits above must not occupy a queue slot (and hold its dedupe
        // key) until the stream drains it. Nothing is persisted yet, so only the handshake runs.
        if (internal?.cancelSignal?.aborted === true) {
          await getContinuationSendState().onCanceled?.(
            cancelReasonBeforeAcceptance(internal.cancelSignal)
          );
          if (internal.cancelState != null) {
            internal.cancelState.canceledBeforeAcceptance = true;
          }
          return Ok(undefined);
        }
        // Stop-cascade barrier, re-checked at the synchronous enqueue point: the entry check ran
        // before this send's preflight awaits, and a Stop latched during them clears the queue
        // (Phase B) at most once. An entry queued after the latch would be cleared or would run
        // after the Stop; refuse visibly instead, as the direct path's session admission does.
        if (this.agentTaskIntegration?.isWorkspaceStopInProgress(workspaceId) === true) {
          return Err({ type: "unknown", raw: WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE });
        }
        // Everything from here to queueMessage is synchronous, so a probe pass here cannot go
        // stale before the entry is enqueued. The task-attempt token is bound first so its
        // staleness is part of this pass and rides the entry to its dispatch gate.
        const admitted = admitTaskTurn();
        if (!admitted.success) return admitted;
        if (internal?.admissionStale?.() === true) {
          if (internal.yieldToQueuedMessages === true || internal.yieldToPreflightSends === true) {
            return yieldToPreflightSend();
          }
          return Err({ type: "unknown", raw: SEND_ADMISSION_STALE_MESSAGE });
        }
        const taskStatus = this.agentTaskIntegration?.getAgentTaskStatus(workspaceId);
        // Reactivation preserves the interrupted base status while a new continuation runs.
        // Accept guidance for that live execution; the stop and attempt fences still apply.
        if (
          taskStatus === "interrupted" &&
          !this.agentTaskIntegration?.hasLiveAgentTaskContinuation(workspaceId)
        ) {
          return Err({
            type: "unknown",
            raw: "Interrupted task is still winding down. Wait until it is idle, then try again.",
          });
        }

        if (internal?.requireIdle) {
          return Err({
            type: "unknown",
            raw: IDLE_ONLY_BUSY_SKIP_MESSAGE,
          });
        }

        // A pending interactive question is only moot when the user actually responds in
        // chat. Backend-initiated synthetic sends (scheduled heartbeats, task wakes) are
        // not user responses — canceling would destroy a user-facing prompt and record a
        // misleading cancel reason, so synthetic sends queue behind the question instead.
        const pendingAskUserQuestion =
          internal?.synthetic === true
            ? null
            : askUserQuestionManager.getLatestPending(workspaceId);
        if (pendingAskUserQuestion) {
          try {
            askUserQuestionManager.cancel(
              workspaceId,
              pendingAskUserQuestion.toolCallId,
              "User responded in chat; questions canceled"
            );
          } catch (error) {
            log.debug("Failed to cancel pending ask_user_question", {
              workspaceId,
              toolCallId: pendingAskUserQuestion.toolCallId,
              error: getErrorMessage(error),
            });
          }
        }

        // The reverse of yieldToQueuedMessages below: real input must never wait behind a
        // pending scheduled heartbeat. New input supersedes the check-in instead — the
        // heartbeat is periodic and its next slot will fire anyway.
        if (
          internal?.queueDedupeKey !== HEARTBEAT_QUEUE_DEDUPE_KEY &&
          session.dropQueuedMessageWithOnlyDedupeKey(HEARTBEAT_QUEUE_DEDUPE_KEY)
        ) {
          log.info("sendMessage: dropped pending queued heartbeat superseded by new input", {
            workspaceId,
          });
        }

        // Re-check queue emptiness at the enqueue point: the caller's decision may be stale
        // by now (the pricing/settings awaits above yield the event loop, so a user send can
        // queue first). Everything from here to queueMessage is synchronous, so this check
        // cannot go stale again.
        if (internal?.yieldToQueuedMessages === true && session.hasQueuedMessages()) {
          log.info("sendMessage: yielded to messages queued during send preparation", {
            workspaceId,
          });
          return Ok(undefined);
        }
        // Same synchronous enqueue point for promoted wakes: a user-authored (or tool-end) entry
        // queued during the awaits above would sit ahead of this one (see yieldToPreflightSends).
        if (internal?.yieldToPreflightSends === true && !session.promotedToolEndWouldLeadQueue()) {
          log.info("sendMessage: promoted wake yielded to input queued during send preparation", {
            workspaceId,
          });
          return Ok(undefined);
        }

        // #4804: the caller resolved the target's hold preference before this method's awaits;
        // re-read it here, in the synchronous enqueue block, so a hold turned on meanwhile applies.
        if (
          internal?.honorRecipientHold === true &&
          getValidAgentMessageDispatchMode(
            findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
              .agentMessageDispatchMode
          ) === "turn-end"
        ) {
          heldQueueOptions = { ...normalizedOptions, queueDispatchMode: "turn-end" };
        }
        // Background any foreground task waits so the queued message can dispatch promptly.
        // This must happen after queueMessage succeeds — if enqueue fails (throws),
        // we must not cancel foreground waits. Use the queue's effective dispatch mode
        // (not incoming options) because MessageQueue makes tool-end sticky.
        const continuationSendState = getContinuationSendState();
        internal?.assertSubmissionActive?.();
        sessionInvisiblePreflight.release();
        const effectiveQueueDispatchMode = session.queueMessage(
          message,
          continuationSendState.options,
          {
            ...sendProvenance(internal),
            ...(internal?.resendsHeldInput === true ? { sealed: true } : {}),
            readCompactionAdmission,
            authoredAtMs,
            workspaceTurnContinuation: internal?.workspaceTurnContinuation,
            dedupeKey: internal?.queueDedupeKey,
            promoteAheadOfHiddenTurnEnd: internal?.promoteAheadOfHiddenTurnEnd,
            cancelState: internal?.cancelState,
            cancelSignal: internal?.cancelSignal,
            onCanceled: continuationSendState.onCanceled,
            onAccepted: internal?.onAccepted,
            onAcceptedPreStreamFailure: continuationSendState.onAcceptedPreStreamFailure,
            preTurnMessages: internal?.preTurnMessages,
            // Thread the probe onto the queued entry: a Stop landing after dequeue is
            // invisible to queue clearing, so the session's turn-admission gates must
            // re-check it at dispatch.
            admissionStale: internal?.admissionStale,
            skipOnSendCompaction: internal?.skipOnSendCompaction,
            turnAdmission: taskTurnAdmission,
            compactionAdmissionStale: () => compactionAdmissionStale(),
            refreshCompactionAdmission:
              (internal?.acceptanceOrigin ?? "manual") === "manual"
                ? (isStale) => {
                    compactionAdmissionStale = isStale;
                  }
                : undefined,
          }
        );

        // A dedupe-keyed send that raced an already-pending duplicate is a quiet success:
        // the pending queue entry already covers it (coalescing), so don't double-queue. The
        // deduped-into entry keeps its own token; this send's token had no work.
        if (effectiveQueueDispatchMode == null && internal?.queueDedupeKey != null) {
          log.info("sendMessage: dropped duplicate queued message for dedupe key", {
            workspaceId,
            queueDedupeKey: internal.queueDedupeKey,
          });
        }
        if (effectiveQueueDispatchMode != null) taskTurnHandedToQueue = true;
        else taskTurnAdmission?.onDisposed("no-work");
        if (effectiveQueueDispatchMode != null) await commitAiSelectionPins();

        if (effectiveQueueDispatchMode != null && !internal?.skipAutoResumeReset) {
          this.agentTaskIntegration?.resetAutoResumeCount(workspaceId);
        }

        if (effectiveQueueDispatchMode === "tool-end") {
          this.agentTaskIntegration?.backgroundForegroundWaitsForWorkspace(workspaceId);
        }

        // No stream end will drain an idle session's queue. A held head keeps holding (its
        // decision re-runs the drain); otherwise this starts the oldest entry. An earlier
        // in-preflight send drains on its own disposal instead, so it is not overtaken.
        if (queuesBehindIdleQueue && !hasEarlierPreflight) {
          session.drainQueuedMessagesIfIdle();
        }

        return Ok(undefined);
      }

      if (!internal?.skipAutoResumeReset) {
        this.agentTaskIntegration?.resetAutoResumeCount(workspaceId);
      }

      // A stale caller probe must refuse BEFORE the interrupted-task rescue below: a peer send
      // racing task_stop would otherwise flip the freshly stopped task back to running and start
      // the very turn the stop was meant to prevent.
      if (internal?.admissionStale?.() === true) {
        return Err({ type: "unknown", raw: SEND_ADMISSION_STALE_MESSAGE });
      }

      // Non-destructive interrupt cascades preserve descendant task workspaces with
      // taskStatus=interrupted. Transition before starting a new stream so task orchestration
      // stream-end handling does not early-return on interrupted status.
      //
      // Guarded sends (peer messages) skip this rescue entirely: it exists for user-driven
      // resumes, and a task_stop persisting `interrupted` between the probe pass above and the
      // config read inside markInterruptedTaskRunning would otherwise be flipped straight back
      // to running — after which every later probe sees an active status and admits the very
      // turn the stop was meant to prevent.
      if (
        findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
          .taskDesktopOwnerWorkspaceId !== undefined
      ) {
        await this.desktopInputCoordinator.withAdmission(workspaceId, () =>
          Promise.resolve(undefined)
        );
      }
      const continuationSendState = getContinuationSendState();
      // WTM-correlated sends already own their attempt and execution mirror. A second manual
      // rescue would replace that ownership, defeating rollback when admission is refused.
      // Use the dispatched correlation: a downgraded continuation still needs ordinary rescue.
      let reawakenedAttemptId: string | undefined;
      if (
        internal?.admissionStale == null &&
        parseWorkspaceTurnTaskCorrelation(continuationSendState.options.muxMetadata) == null
      ) {
        previousTaskStatus = this.agentTaskIntegration?.getAgentTaskStatus(workspaceId);
        const reawaken = await this.agentTaskIntegration?.reawakenInterruptedTask(workspaceId);
        // A rescue that lost its identity CAS (another backend resumed the task first) refuses:
        // binding generically would adopt the winner's attempt and stream it from two sessions.
        if (reawaken?.kind === "refused") return Err({ type: "unknown", raw: reawaken.message });
        if (reawaken?.kind === "reawakened") {
          reawakenedAttemptId = reawaken.attemptId;
          resumedAttemptId = reawaken.attemptId;
          resumedInterruptedTask = reawaken.statusChanged;
        }
      }
      // Bind the obligation after the rescue above (a manual resume publishes a fresh attempt the
      // send must be admitted under — exactly that one) and before the session's admission awaits.
      // A refusal here never reaches the session, whose failure paths below restore the rescue,
      // so restore it on this path too.
      {
        const admitted = admitTaskTurn(reawakenedAttemptId);
        const refusal: Result<void, SendMessageError> | undefined = !admitted.success
          ? admitted
          : taskTurnAdmission?.admissionStale() === true
            ? Err({ type: "unknown", raw: SEND_ADMISSION_STALE_MESSAGE })
            : undefined;
        if (refusal != null) {
          if (resumedInterruptedTask) {
            await this.restoreTaskAfterRefusedResume(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          }
          return refusal;
        }
      }

      const onAcceptedPreStreamFailure = async (error: SendMessageError) => {
        if (resumedInterruptedTask && normalizedOptions?.editMessageId) {
          try {
            await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          } catch (restoreError: unknown) {
            log.error(
              "Failed to restore interrupted task status after accepted edit startup failure",
              {
                workspaceId,
                error,
                restoreError,
              }
            );
          }
        }
        await continuationSendState.onAcceptedPreStreamFailure?.(error);
      };

      // Feedback text is a review envelope quoting plan content, not the objective a pending
      // auto-title is generated from; leave the title for a later ordinary message.
      const shouldRunPendingAutoTitle =
        internal?.synthetic !== true &&
        internal?.planReviewFeedback !== true &&
        normalizedOptions.editMessageId == null &&
        workspaceConfig.pendingAutoTitle === true;
      if (shouldRunPendingAutoTitle) {
        claimedAutoTitle = this.naming.claimAutoTitle(workspaceId);
      }

      // Handoff: the session releases the probe reservation the moment the
      // turn synchronously claims PREPARING (onTurnAdmissionCommitted), so a
      // follow-up redispatched from within this very turn (on-send compaction
      // completion) does not veto itself — while the admission awaits between
      // here and the busy claim stay covered. Codex P2 (PRRT_kwDOPxxmWM6cSRkH):
      // releasing at the handoff itself left AgentSession's
      // cancelBeforeAcceptance yield observable as idle, letting follow-up
      // recovery admit an exec turn ahead of the accepted manual send. Refusal
      // paths never fire the callback; the scoped disposal releases on return.
      internal?.assertSubmissionActive?.();
      const result = await session.sendMessage(message, continuationSendState.options, {
        ...sendProvenance(internal),
        readCompactionAdmission,
        onTurnAdmissionCommitted: () => sessionInvisiblePreflight.release(),
        onContextWindowRollover: () => {
          this.contextMutationGate.advanceContextMutationEpoch(workspaceId);
          this.forgetPromptCachePrefix(workspaceId);
          admissionEpoch = this.contextMutationGate.epoch(workspaceId);
        },
        goalKind: internal?.goalKind,
        goalId: internal?.goalId,
        goalContinuation: internal?.goalContinuation,
        startStreamInBackground: internal?.startStreamInBackground,
        cancelState: internal?.cancelState,
        cancelSignal: internal?.cancelSignal,
        withdrawAcceptedOnCancel: internal?.withdrawAcceptedOnCancel,
        // Same authoring-time race as the queued path: the goal-creating
        // stream can end during the preflight awaits above, making a fresh
        // goal visible after the user hit enter but before this dispatch.
        enqueuedAtMs: authoredAtMs,
        onCanceled: continuationSendState.onCanceled,
        onAccepted,
        onAcceptedPreStreamFailure,
        preTurnMessages: internal?.preTurnMessages,
        admissionEpochStale,
        admissionStale: internal?.admissionStale,
        skipOnSendCompaction: internal?.skipOnSendCompaction,
        turnAdmission: taskTurnAdmission,
      });
      if (
        !result.success &&
        internal?.yieldToQueuedMessages === true &&
        result.error.type === "unknown" &&
        result.error.raw === SEND_ADMISSION_STALE_MESSAGE
      ) {
        return yieldToPreflightSend();
      }
      if (!result.success) {
        log.error("sendMessage handler: session returned error", {
          workspaceId,
          error: result.error,
        });

        if (claimedAutoTitle) {
          this.naming.releaseAutoTitle(workspaceId);
          claimedAutoTitle = false;
        }

        if (resumedInterruptedTask) {
          try {
            await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          } catch (error: unknown) {
            log.error("Failed to restore interrupted task status after sendMessage failure", {
              workspaceId,
              error,
            });
          }
        }

        return result;
      }

      if (claimedAutoTitle) {
        const autoTitlePromise = this.maybeRunPendingAutoTitleFromMessage(workspaceId, message);
        autoTitlePromise
          .catch((error: unknown) => {
            log.error("Unexpected rejection while running fork auto-title", {
              workspaceId,
              error: getErrorMessage(error),
            });
          })
          .finally(() => {
            this.naming.releaseAutoTitle(workspaceId);
          });
      }

      return result;
    } catch (error) {
      if (claimedAutoTitle) {
        this.naming.releaseAutoTitle(workspaceId);
        claimedAutoTitle = false;
      }

      if (resumedInterruptedTask) {
        try {
          await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
            workspaceId,
            previousTaskStatus,
            resumedAttemptId
          );
        } catch (restoreError: unknown) {
          log.error("Failed to restore interrupted task status after sendMessage throw", {
            workspaceId,
            error: restoreError,
          });
        }
      }

      const errorMessage = error instanceof Error ? error.message : JSON.stringify(error, null, 2);
      log.error("Unexpected error in sendMessage handler:", error);

      // Handle incompatible workspace errors from downgraded configs
      if (error instanceof IncompatibleRuntimeError) {
        const sendError: SendMessageError = {
          type: "incompatible_workspace",
          message: error.message,
        };
        return Err(sendError);
      }

      const sendError: SendMessageError = {
        type: "unknown",
        raw: `Failed to send message: ${errorMessage}`,
      };
      return Err(sendError);
    }
  }

  async resumeStream(
    workspaceId: string,
    options: SendMessageOptions,
    internal?: {
      acceptanceOrigin?: TurnAcceptanceOrigin;
      allowQueuedAgentTask?: boolean;
      agentInitiated?: boolean;
      turnAdmission?: TurnAdmissionToken;
      /** Automatic task-turn provenance for the resumed turn (gates set_goal in children). */
      taskTurnKind?: TaskTurnKind;
    }
  ): Promise<Result<{ started: boolean }, SendMessageError>> {
    let resumedInterruptedTask = false;
    // The attempt this call's own reawaken won: its failure rollback is CAS'd on it.
    let resumedAttemptId: string | undefined;
    let previousTaskStatus: ReturnType<AgentTaskIntegration["getAgentTaskStatus"]>;
    // Task-attempt obligation (see sendMessage): a caller-supplied token is this method's from
    // entry, so EVERY exit before the session handoff — each preflight return below, a throw —
    // disposes it; a pending obligation nobody holds would keep a later Stop's latch waiting on
    // it for good. Disposed as refused on error and as no-work when the resume returned without
    // starting a turn; an admitted one belongs to its turn and ignores this disposal. A token the
    // fence mints further down is assigned here and covered the same way.
    let taskTurnAdmission: TurnAdmissionToken | undefined = internal?.turnAdmission;
    let resumeRefused = true;
    using _taskTurnAdmissionScope = {
      [Symbol.dispose]: () => taskTurnAdmission?.onDisposed(resumeRefused ? "refused" : "no-work"),
    };
    try {
      // Perf harness replay mode (XUM_REPLAY_TAPES): see sendMessageWithIds.
      if (isSessionTapeReplayMode()) {
        return Err({ type: "session_tape_replay", message: SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE });
      }

      // Block streaming while workspace is being renamed to prevent path conflicts
      if (this.renamingWorkspaces.has(workspaceId)) {
        log.debug("resumeStream blocked: workspace is being renamed", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being renamed. Please wait and try again.",
        });
      }

      // Block streaming while workspace is being removed to prevent races with config/session deletion.
      if (this.removingWorkspaces.has(workspaceId)) {
        log.debug("resumeStream blocked: workspace is being removed", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being deleted. Please wait and try again.",
        });
      }

      // A task checkout left unsanitized by a failed launch (#4674): no turn may start MCP in it.
      const unsanitized = this.initStateManager.getUnsanitizedCheckoutError(workspaceId);
      if (unsanitized) {
        return Err({ type: unsanitized.code, message: unsanitized.message });
      }

      // Archive admission pairing (see archiveUnlocked's refuseLiveUserActivity gate): resume
      // is a stream-starting entry point just like sendMessage, so it shares the same
      // synchronous guards — otherwise a resume admitted after the gate's activity snapshot
      // could start a provider stream hidden in the archived workspace.
      if (this.archivingWorkspaces.has(workspaceId)) {
        log.debug("resumeStream blocked: workspace is being archived", { workspaceId });
        return Err({
          type: "unknown",
          raw: "Workspace is being archived. Unarchive it before resuming.",
        });
      }
      if (this.agentTaskIntegration?.isWorkspaceStopInProgress(workspaceId) === true) {
        log.debug("resumeStream blocked: a stop is in progress", { workspaceId });
        return Err({ type: "unknown", raw: WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE });
      }
      {
        const workspaceEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
        if (
          workspaceEntry != null &&
          isWorkspaceArchived(
            workspaceEntry.workspace.archivedAt,
            workspaceEntry.workspace.unarchivedAt
          )
        ) {
          log.debug("resumeStream blocked: workspace is archived", { workspaceId });
          return Err({
            type: "unknown",
            raw: "Workspace is archived. Unarchive it before resuming.",
          });
        }
      }
      // Count this resume as in-preflight in the same synchronous block as the checks above
      // (mirrors sendMessage): the archive gate refuses while a resume that already passed
      // these guards is still doing pre-admission work, so neither side can slip past the
      // other's snapshot.
      using _preflightResume = this.sendPreflight.sends.acquire(workspaceId);
      using sessionInvisiblePreflight =
        this.sendPreflight.armSessionInvisiblePreflight(workspaceId);
      // A resume never queues, so later sends must not wait on its decision.
      sessionInvisiblePreflight.markDecided();

      // Guard: avoid creating sessions for workspaces that don't exist anymore.
      if (!this.config.findWorkspace(workspaceId)) {
        return Err({
          type: "unknown",
          raw: this.config.getConfigLoadError() ?? "Workspace not found. It may have been deleted.",
        });
      }

      // Guard: queued agent tasks must not be resumed by generic UI/API calls.
      // Task orchestration is responsible for dequeuing and starting them.
      if (!internal?.allowQueuedAgentTask) {
        const config = this.config.loadConfigOrDefault();
        for (const [_projectPath, project] of config.projects) {
          const ws = project.workspaces.find((w) => w.id === workspaceId);
          if (!ws) continue;
          if (
            ws.parentWorkspaceId &&
            (ws.taskStatus === "queued" || ws.taskStatus === "starting")
          ) {
            taskQueueDebug("WorkspaceService.resumeStream blocked (queued/starting task)", {
              workspaceId,
              stack: new Error("resumeStream blocked").stack,
            });
            return Err({
              type: "unknown",
              raw: "This agent task is queued or starting and cannot resume through generic calls yet.",
            });
          }
          break;
        }
      } else {
        taskQueueDebug("WorkspaceService.resumeStream allowed (internal dequeue)", {
          workspaceId,
          stack: new Error("resumeStream internal").stack,
        });
      }

      const session = this.getOrCreateSession(workspaceId);

      const taskStatus = this.agentTaskIntegration?.getAgentTaskStatus(workspaceId);
      if (taskStatus === "interrupted" && session.isBusy()) {
        return Err({
          type: "unknown",
          raw: "Interrupted task is still winding down. Wait until it is idle, then try again.",
        });
      }

      const normalizedOptions = this.normalizeSendMessageAgentId(options);

      // Reject before persistence/dispatch when the chosen model would silently
      // bypass budget enforcement on a budgeted resumable goal.
      const resumeStale = session.captureCompactionAdmission(
        internal?.acceptanceOrigin ?? "manual"
      );
      using resumeIntent =
        (internal?.acceptanceOrigin ?? "manual") === "manual"
          ? session.beginResumeIntent()
          : undefined;
      const admission = await this.historyService.captureCompactionReplacement(workspaceId, {
        onRepaired: () => session.clearUsageState(),
        replaceUnreadable: (internal?.acceptanceOrigin ?? "manual") === "manual",
      });
      if (!admission.success) return Err({ type: "unknown", raw: admission.error });
      const pricingGate = await this.assertPricedModelForBudgetedGoal(
        workspaceId,
        normalizedOptions
      );
      if (!pricingGate.success) {
        return Err(pricingGate.error);
      }
      if (resumeStale() || resumeIntent?.signal.aborted) {
        resumeRefused = false;
        return Ok({ started: false });
      }

      // Non-destructive interrupt cascades preserve descendant task workspaces with
      // taskStatus=interrupted. Transition before stream start so task orchestration stream-end
      // handling does not early-return on interrupted status.
      if (
        findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
          .taskDesktopOwnerWorkspaceId !== undefined
      ) {
        await this.desktopInputCoordinator.withAdmission(workspaceId, () =>
          Promise.resolve(undefined)
        );
      }
      previousTaskStatus = this.agentTaskIntegration?.getAgentTaskStatus(workspaceId);
      const reawaken = await this.agentTaskIntegration?.reawakenInterruptedTask(workspaceId);
      // Same as sendMessage: a lost reawaken refuses, a won one binds to exactly its attempt.
      if (reawaken?.kind === "refused") return Err({ type: "unknown", raw: reawaken.message });
      resumedInterruptedTask = reawaken?.kind === "reawakened" && reawaken.statusChanged;
      resumedAttemptId = reawaken?.kind === "reawakened" ? reawaken.attemptId : undefined;

      // Task-attempt admission (see sendMessage): a resume is a stream-starting entry point and
      // carries the same obligation, bound after the rescue above (disposal: method entry).
      if (taskTurnAdmission == null) {
        const admission = this.agentTaskIntegration?.admitTaskWorkspaceTurn(workspaceId, {
          acceptanceOrigin: internal?.acceptanceOrigin ?? "manual",
          ...(reawaken?.kind === "reawakened" ? { expectedAttemptId: reawaken.attemptId } : {}),
        });
        if (admission?.kind === "refused") {
          // Same as sendMessage: a fence refusal never reaches the session, so restore here.
          if (resumedInterruptedTask) {
            await this.restoreTaskAfterRefusedResume(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          }
          return Err({ type: "unknown", raw: admission.message });
        }
        if (admission?.kind === "admitted") taskTurnAdmission = admission.token;
      }
      if (taskTurnAdmission?.admissionStale() === true) {
        if (resumedInterruptedTask) {
          await this.restoreTaskAfterRefusedResume(
            workspaceId,
            previousTaskStatus,
            resumedAttemptId
          );
        }
        return Err({ type: "unknown", raw: SEND_ADMISSION_STALE_MESSAGE });
      }

      // Codex P1 (PRRT_kwDOPxxmWM6cSREO): resumeStream runs its own async
      // admission (a second pricing gate) during which the session still
      // reports idle — releasing the reservation before that await let
      // follow-up recovery admit a recovered synthetic turn that then ran
      // concurrently with the resumed stream. Hold the reservation until the
      // session call settles: resumeStream returns once the stream has
      // started (or refused), so no follow-up redispatched from within the
      // resumed turn itself can observe the reservation and self-veto.
      const result = await session.resumeStream(normalizedOptions, {
        acceptanceOrigin: internal?.acceptanceOrigin ?? "manual",
        preparationSignal: resumeIntent?.signal,
        readCompactionAdmission: () => Promise.resolve(admission),
        agentInitiated: internal?.agentInitiated,
        turnAdmission: taskTurnAdmission,
        ...(internal?.taskTurnKind != null ? { taskTurnKind: internal.taskTurnKind } : {}),
      });
      sessionInvisiblePreflight.release();
      // A resume that returned without starting a turn had no work for its obligation (an
      // admitted one is bound to its turn and ignores this disposal).
      resumeRefused = !result.success;
      if (!result.success) {
        log.error("resumeStream handler: session returned error", {
          workspaceId,
          error: result.error,
        });
        if (resumedInterruptedTask) {
          try {
            await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          } catch (error: unknown) {
            log.error("Failed to restore interrupted task status after resumeStream failure", {
              workspaceId,
              error,
            });
          }
        }
        return result;
      }

      // resumeStream can succeed without starting a new stream when the session is
      // still busy (started=false). Keep interrupted semantics in that case.
      if (!result.data.started) {
        if (resumedInterruptedTask) {
          try {
            await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
              workspaceId,
              previousTaskStatus,
              resumedAttemptId
            );
          } catch (error: unknown) {
            log.error("Failed to restore interrupted task status after no-op resumeStream", {
              workspaceId,
              error,
            });
          }
        }
        return result;
      }

      return result;
    } catch (error) {
      if (resumedInterruptedTask) {
        try {
          await this.agentTaskIntegration?.restoreInterruptedTaskAfterResumeFailure(
            workspaceId,
            previousTaskStatus,
            resumedAttemptId
          );
        } catch (restoreError: unknown) {
          log.error("Failed to restore interrupted task status after resumeStream throw", {
            workspaceId,
            error: restoreError,
          });
        }
      }

      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error in resumeStream handler:", error);

      // Handle incompatible workspace errors from downgraded configs
      if (error instanceof IncompatibleRuntimeError) {
        const sendError: SendMessageError = {
          type: "incompatible_workspace",
          message: error.message,
        };
        return Err(sendError);
      }

      const sendError: SendMessageError = {
        type: "unknown",
        raw: `Failed to resume stream: ${errorMessage}`,
      };
      return Err(sendError);
    }
  }

  async setAutoRetryEnabled(
    workspaceId: string,
    enabled: boolean,
    persist = true
  ): Promise<Result<{ previousEnabled: boolean; enabled: boolean }>> {
    try {
      const session = this.getOrCreateSession(workspaceId);
      const state = await session.setAutoRetryEnabled(enabled, { persist });
      return Ok(state);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      log.error("Unexpected error in setAutoRetryEnabled handler:", error);
      return Err(`Failed to set auto-retry enabled state: ${errorMessage}`);
    }
  }

  async dispatchPendingCompactionFollowUp(
    workspaceId: string,
    internal?: { turnAdmission?: TurnAdmissionToken }
  ): Promise<Result<boolean>> {
    try {
      return Ok(
        await this.withStartupSession(workspaceId, (session) =>
          session.dispatchPendingCompactionFollowUpIfNeeded(undefined, true, internal)
        )
      );
    } catch (error) {
      log.warn("Failed to recover pending compaction follow-up", { workspaceId, error });
      return Err(getErrorMessage(error));
    }
  }

  getStartupRecoveryState(
    workspaceId: string
  ): ReturnType<AgentSession["getStartupRecoveryState"]> {
    return this.withStartupSession(workspaceId, (session) => session.getStartupRecoveryState());
  }

  /**
   * Retire the owed bash-monitor attention of a descendant that a user's tree Stop stops (#5377),
   * as interruptStream retires the stopped workspace's own: the in-flight wake is withdrawn and
   * the attention owed when the cascade latched the descendant is consumed; input arriving later
   * stays owed. Unlike the workspace's own retirement this does not wait for the descendant's stop
   * to settle: the user dismissed the attention either way, and a descendant whose stop has not
   * settled stays latched (no turn can start to consume it) until it is stopped. Resolves false
   * when the retirement, or a withdrawn wake's startup abandon marker, is not recorded.
   */
  private async retireStoppedDescendantBashMonitorAttention(workspaceId: string): Promise<boolean> {
    this.xumToolBridge.revokeWorkspace(workspaceId);
    const withdrawnWakeSend = this.inFlightBashMonitorWakeSendsByOwner.get(workspaceId);
    let recorded = true;
    try {
      await this.bashMonitorWakeReconciler.consumeForStop(workspaceId);
    } catch (error: unknown) {
      recorded = false;
      log.warn("Failed to retire a stopped descendant's bash monitor attention", {
        workspaceId,
        error,
      });
    }
    if (withdrawnWakeSend != null) {
      await withdrawnWakeSend.catch(() => undefined);
      const session = this.sessions.get(workspaceId);
      if (session != null && !(await session.recordPendingAutoRetryState())) recorded = false;
    }
    return recorded;
  }

  /**
   * Whether an interrupt is the user's Stop (it carries `retireBashMonitorAttention`). A Stop
   * also ends the `xum tool` bridge of everything this workspace's bash calls started; the
   * descendants it stops lose theirs in the cascade. Other interrupts keep the bridge.
   */
  private beginUserStop(
    workspaceId: string,
    options: { retireBashMonitorAttention?: boolean } | undefined
  ): boolean {
    const userStop = options?.retireBashMonitorAttention === true;
    if (userStop) this.xumToolBridge.revokeWorkspace(workspaceId);
    return userStop;
  }

  /**
   * The hard Stop's mark: synchronous in memory, then the row write it returns. Persisted after
   * the mark, against the persist-first default: a result that lands during the row write already
   * reads the creator stopped and joins its history quietly, so the order fails closed.
   * interruptStream returns only once the write settled, and a restart reads the stop back from
   * the row (Workspace.hardStoppedAt).
   */
  private markHardStop(workspaceId: string): Promise<void> | undefined {
    this.agentTaskIntegration?.markParentWorkspaceInterrupted(workspaceId);
    return this.agentTaskIntegration?.persistHardStop(workspaceId);
  }

  /** A hard Stop that did not take: clears the mark, and the row write it returns lifts it. */
  private undoHardStop(workspaceId: string): Promise<void> | undefined {
    this.agentTaskIntegration?.resetAutoResumeCount(workspaceId);
    return this.agentTaskIntegration?.liftHardStop(workspaceId);
  }

  async interruptStream(
    workspaceId: string,
    options?: {
      soft?: boolean;
      abandonPartial?: boolean;
      sendQueuedImmediately?: boolean;
      retireBashMonitorAttention?: boolean;
      disableAutoRetry?: boolean;
    }
  ): Promise<Result<void>> {
    let releaseHardStopLatch: (() => void) | undefined;
    let hardStopStamp: Promise<void> | undefined;
    let finalizeCompactionStop:
      | ((cleanupSucceeded: boolean | Promise<boolean>) => Promise<Result<void>>)
      | undefined;
    try {
      this.agentTaskIntegration?.resetAutoResumeCount(workspaceId);
      if (!options?.soft) {
        // Mark before attempting the session interrupt to close races where a child
        // could report between stop initiation and descendant cascade termination.
        hardStopStamp = this.markHardStop(workspaceId);
        // Latch synchronously at the request boundary, BEFORE the session-interrupt await
        // below: the suppression mark above is level-triggered (a user resume clears it), so
        // a peer send from a still-running descendant entering during that await — or during
        // the cascade's own mutex acquisition — would otherwise capture the already-bumped
        // ancestor epoch as its clean baseline and wake workspaces outside the stopped
        // subtree. Released in the finally, after the descendant cascade persisted terminal
        // statuses.
        releaseHardStopLatch = this.agentTaskIntegration?.latchHardInterruptCascade(workspaceId);
      }

      const session = this.getOrCreateSession(workspaceId);
      // Only a user Stop dismisses owed attention; internal interrupts (goal promotion, archive,
      // ACP disconnect, send-now) must not lose monitor output. Start retiring before the abort:
      // consumeForStop withdraws an in-flight dispatch synchronously and reserves the reconciler
      // lock ahead of the reconcile this abort's idle transition triggers, so the abort itself
      // never waits behind acceptance I/O. The durable consumption commits only once the stop
      // succeeded: a failed stop leaves the agent running, so its output stays owed. Monitors stay
      // armed for new output, but the exit wakes of processes running at the Stop end for good:
      // they were the attention of the turn the user stopped. Retirement I/O that fails keeps the
      // frontier owed in memory (the reconciler retries it before any dispatch, as does the next
      // Stop) but fails this Stop below: that obligation is not durable, so a restart before the
      // retry could wake the agent on the dismissed output. Never behind the history lock (a wake
      // admission holds it across stream construction).
      const retiring = this.beginUserStop(workspaceId, options);
      const withdrawnWakeSend = retiring
        ? this.inFlightBashMonitorWakeSendsByOwner.get(workspaceId)
        : undefined;
      let settleStop!: (stopped: boolean) => void;
      const stopSettled = new Promise<boolean>((resolve) => {
        settleStop = resolve;
      });
      let retirementRecorded = true;
      const retirementSettled = Promise.withResolvers<void>();
      if (!retiring) retirementSettled.resolve();
      const retirement = retiring
        ? this.bashMonitorWakeReconciler
            .consumeForStop(
              workspaceId,
              () => stopSettled,
              () => retirementSettled.resolve()
            )
            .catch((error: unknown) => {
              retirementRecorded = false;
              log.warn("Failed to retire bash monitor attention before Stop", {
                workspaceId,
                error,
              });
            })
        : undefined;
      // The opt-out starts only after retirement reserved the reconciler lock above: disabling
      // retry releases the idle gate a pending wake may be waiting behind, and that wake must
      // find its attention withdrawn, not a window to start a turn after the user's Stop. The
      // interrupt does not wait for the opt-out's disk write (a stuck write must not keep the
      // stream running); the write is joined and verified below, and a failure fails the Stop.
      const disabling = options?.disableAutoRetry === true;
      const optOut = disabling
        ? session.setAutoRetryEnabled(false).catch((error: unknown) => {
            log.warn("Failed to disable auto-retry during Stop", { workspaceId, error });
          })
        : undefined;
      let stopResult: Awaited<ReturnType<AgentSession["interruptStream"]>> | undefined;
      let stopCapture: CompactionReplacementCapture | undefined;
      let stopAdmission: ReturnType<AgentSession["captureCompactionAdmission"]> = () => true;
      try {
        const stopping = session.interruptStream({
          ...options,
          onCompactionSettled: () => this.scheduleBashMonitorWakeReconcile(workspaceId),
          deferCompactionSettlement: (finalize) => {
            finalizeCompactionStop = finalize;
          },
          onCompactionCanceled: (capture) => {
            stopCapture = capture;
          },
        });
        // cancelCompaction advances synchronously; later local or foreign Stops cannot be adopted.
        stopAdmission = session.captureCompactionAdmission("automatic");
        stopResult = await stopping;
      } finally {
        settleStop(stopResult?.success === true || stopResult?.streamStopped === true);
      }
      await retirement;
      await optOut;
      // A wake withdrawn past its point of no return (durable row, not yet PREPARING, so the
      // session interrupt above saw idle) records the startup abandon marker for that row on every
      // exit before it resolves, including a failed goal sync or acceptance (see
      // abandonWithdrawnSend in AgentSession.sendMessage). Stop is acknowledged after it settles: a
      // forced exit right after Stop must not leave the row eligible for startup replay. The send's
      // own result is the dispatch's to report; a marker (or a RetryBarrier Stop's opt-out) still
      // unrecorded after the session retried the write fails the Stop below, on this and every later
      // Stop, so the obligation is not lost with the joined send.
      await withdrawnWakeSend?.catch(() => undefined);
      const retryStateRecorded =
        !(retiring || disabling) || (await session.recordPendingAutoRetryState());
      const stopRecorded = retryStateRecorded && retirementRecorded;
      const cleanupQualification = () =>
        retryStateRecorded
          ? retirementRecorded
            ? true
            : retirementSettled.promise.then(() => true)
          : false;
      let descendantRetirementsRecorded = true;
      const finishOuterCleanup = async (allowQueueDispatch: boolean): Promise<boolean> => {
        if (!allowQueueDispatch && (stopAdmission() || session.closingSignal.aborted)) return false;
        // For hard interrupts, delete partial immediately. For soft interrupts,
        // defer to stream-abort handler (stream is still running and may recreate partial).
        if (options?.abandonPartial && !options?.soft) {
          log.debug("Abandoning partial for workspace:", workspaceId);
          await this.historyService.deletePartial(workspaceId);
        }

        let descendantsSettled = true;
        // Rationale: user-initiated hard interrupts should stop the entire task tree so
        // descendant sub-agents cannot finish later and auto-resume this workspace.
        if (!options?.soft) {
          // A user Stop dismisses the owed attention of every descendant it stops too (#5377):
          // otherwise a descendant's wake would reawaken a sub-agent of the tree just stopped.
          const descendantRetirements: Array<Promise<boolean>> = [];
          try {
            const interruptedTaskIds = await (retiring
              ? this.agentTaskIntegration?.terminateAllDescendantAgentTasks(workspaceId, {
                  quietStoppedOwners: true,
                  retireBashMonitorAttention: (taskId) => {
                    descendantRetirements.push(
                      this.retireStoppedDescendantBashMonitorAttention(taskId)
                    );
                  },
                })
              : this.agentTaskIntegration?.terminateAllDescendantAgentTasks(workspaceId, {
                  quietStoppedOwners: true,
                }));
            if (interruptedTaskIds && interruptedTaskIds.length > 0) {
              log.debug("Cascade-interrupted descendant tasks on interrupt", {
                workspaceId,
                interruptedTaskIds,
              });
            }
          } catch (error: unknown) {
            descendantsSettled = false;
            log.error("Failed to cascade-interrupt descendant tasks on interrupt", {
              workspaceId,
              error,
            });
          }
          // Like this workspace's own retirement, a descendant's that is not recorded fails the
          // Stop (the reconciler keeps it owed in memory and retires it before any dispatch).
          if (!(await Promise.all(descendantRetirements)).every(Boolean)) {
            descendantRetirementsRecorded = false;
          }
        }

        if (!allowQueueDispatch && (stopAdmission() || session.closingSignal.aborted)) return false;

        // The cascade above persisted every descendant's terminal status (each keeps its own
        // retained stop latch until it settles), so this workspace's hard-interrupt latch has
        // done its job. Release it BEFORE the user's send-now: queued dispatch honors the stop
        // barrier and would otherwise hold the very entry the user asked to send, with nothing
        // left to drain it after the finally. A failed cascade keeps the latch until the finally.
        if (allowQueueDispatch && descendantsSettled) {
          releaseHardStopLatch?.();
          releaseHardStopLatch = undefined;
        }

        // Handle queued messages based on option
        if (allowQueueDispatch && options?.sendQueuedImmediately) {
          // `sendQueuedMessages()` routes through AgentSession directly, so explicitly
          // clear hard-interrupt suppression first (it won't flow through sendMessage()).
          this.agentTaskIntegration?.resetAutoResumeCount(workspaceId);
          // The card represents only user-authored queue content. Prioritize that
          // entry over hidden synthetic/background work before dispatching.
          session.sendNextUserQueuedMessage(
            options?.soft
              ? undefined
              : {
                  isStale: stopAdmission,
                  readCapture: () => stopCapture,
                }
          );
        } else {
          // Restore queued messages to input box for user-initiated interrupts
          session.restoreQueueToInput();
        }

        return descendantsSettled;
      };

      if (!stopResult.success && !stopResult.streamStopped) {
        if (finalizeCompactionStop) {
          // Preserve the physical error promptly. The existing workspace cleanup owner keeps the
          // cascade/latch alive; V2 still needs both this receipt and the original producer exit.
          const cleanup = Promise.withResolvers<boolean>();
          const releaseCascade = releaseHardStopLatch;
          releaseHardStopLatch = undefined;
          this.deferWorkspaceCleanup(async () => {
            try {
              cleanup.resolve(await finishOuterCleanup(false));
            } catch (error) {
              cleanup.resolve(false);
              log.error("Failed outer cleanup after physical Stop failure", { workspaceId, error });
            } finally {
              releaseCascade?.();
            }
          });
          await finalizeCompactionStop(
            cleanup.promise.then((completed) => (completed ? cleanupQualification() : false))
          );
        }
        // Interrupt failed, so clear hard-interrupt suppression we set above.
        if (!options?.soft) {
          hardStopStamp = this.undoHardStop(workspaceId);
        }
        log.error("Failed to stop stream:", stopResult.error);
        return Err(stopResult.error);
      }

      const descendantsSettled = await finishOuterCleanup(true);

      const finalized = await finalizeCompactionStop?.(
        (stopResult.success || stopResult.streamStopped) && descendantsSettled
          ? cleanupQualification()
          : false
      );
      if (
        !stopRecorded ||
        !descendantRetirementsRecorded ||
        !stopResult.success ||
        finalized?.success === false
      ) {
        log.error("Stop left stopped work eligible to resume on restart", { workspaceId });
        return Err(STOP_UNRECORDED_MESSAGE);
      }
      return Ok(undefined);
    } catch (error) {
      if (!options?.soft) {
        // Keep suppression state consistent if interrupt setup/stop throws.
        hardStopStamp = this.undoHardStop(workspaceId);
      }
      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error in interruptStream handler:", error);
      return Err(`Failed to interrupt stream: ${errorMessage}`);
    } finally {
      // Every early return/throw abandons V2 qualification while still joining the exact Stop.
      await finalizeCompactionStop?.(false);
      releaseHardStopLatch?.();
      await hardStopStamp;
    }
  }

  async answerAskUserQuestion(
    workspaceId: string,
    toolCallId: string,
    answers: Record<string, string>
  ): Promise<Result<void>> {
    // Perf harness replay mode (XUM_REPLAY_TAPES): see truncateHistory. The fallback below
    // writes the answer into history.
    if (isSessionTapeReplayMode()) {
      return Err(SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE);
    }
    try {
      // Fast path: normal in-memory execution (stream still running, tool is awaiting input).
      askUserQuestionManager.answer(workspaceId, toolCallId, answers);
      return Ok(undefined);
    } catch (error) {
      // Fallback path: app restart (or other process death) means the in-memory
      // AskUserQuestionManager has no pending entry anymore.
      //
      // In that case we persist the tool result into partial.json or chat.jsonl,
      // then emit a synthetic tool-call-end so the renderer updates immediately.
      //
      // A live stream owns its partial (it rewrites it from memory), so an unregistered question
      // while streaming is not a restart leftover: it is a non-blocking (Exec) question whose
      // immediate result has not reached the renderer yet. Finalizing it here would lose the
      // answer, so refuse; once the result lands the card answers it with a chat message.
      if (this.aiService.isStreaming(workspaceId)) {
        return Err(ASK_USER_QUESTION_NOT_WAITING_MESSAGE);
      }
      try {
        // 1) Prefer partial.json (most common after restart while waiting)
        const partial = await this.historyService.readPartial(workspaceId);
        if (partial) {
          // Re-finalize under the partial's own message id (#5344): between the read above and
          // this write, the partial can be committed and a new stream can start its own
          // partial. A plain write would replace that newer partial with this old message; a
          // mismatch instead falls through to history, where the committed question now lives.
          let output: AskUserQuestionToolSuccessResult | undefined;
          const updateResult = await this.historyService.updatePartialIfMessageIdMatches(
            workspaceId,
            partial.id,
            (current) => {
              const finalized = finalizeAskUserQuestionMessage(current, toolCallId, answers);
              if (!finalized.success) return null;
              output = finalized.data.output;
              return finalized.data.updated;
            }
          );
          if (!updateResult.success) {
            return Err(updateResult.error);
          }
          if (updateResult.data && output) {
            const session = this.getOrCreateSession(workspaceId);
            session.emitChatEvent({
              type: "tool-call-end",
              workspaceId,
              messageId: partial.id,
              toolCallId,
              toolName: "ask_user_question",
              result: output,
              timestamp: Date.now(),
            });

            return Ok(undefined);
          }
        }

        // 2) Fall back to chat history (partial may have already been committed).
        // Only the current compaction epoch matters — pending tool calls don't survive compaction.
        const historyResult = await this.historyService.getHistoryFromLatestBoundary(workspaceId);
        if (!historyResult.success) {
          return Err(historyResult.error);
        }

        // Find the newest message containing this tool call.
        let best: MuxMessage | null = null;
        let bestSeq = -Infinity;
        for (const msg of historyResult.data) {
          const seq = msg.metadata?.historySequence;
          if (seq === undefined) continue;

          const hasTool = msg.parts.some(
            (p) => isDynamicToolPart(p) && p.toolCallId === toolCallId
          );
          if (hasTool && seq > bestSeq) {
            best = msg;
            bestSeq = seq;
          }
        }

        if (!best) {
          const errorMessage = getErrorMessage(error);
          return Err(`Failed to answer ask_user_question: ${errorMessage}`);
        }

        // Guard against answering stale tool calls. Model-hidden records (plan-review
        // snapshot/resolve/reopen rows, workflow display rows) are UI state, not conversational
        // turns: resolving a review thread while a question is pending must not make the
        // question unanswerable.
        const maxSeq = Math.max(
          ...historyResult.data
            .filter((m) => !isModelHiddenMessage(m))
            .map((m) => m.metadata?.historySequence)
            .filter((n): n is number => typeof n === "number")
        );
        if (bestSeq !== maxSeq) {
          return Err(
            `Refusing to answer ask_user_question: tool call is not the latest message (toolSeq=${bestSeq}, latestSeq=${maxSeq})`
          );
        }

        const finalized = finalizeAskUserQuestionMessage(best, toolCallId, answers);
        if (!finalized.success) {
          return Err(finalized.error);
        }

        const updateResult = await this.historyService.updateHistory(
          workspaceId,
          finalized.data.updated
        );
        if (!updateResult.success) {
          return Err(updateResult.error);
        }

        const session = this.getOrCreateSession(workspaceId);
        session.emitChatEvent({
          type: "tool-call-end",
          workspaceId,
          messageId: finalized.data.updated.id,
          toolCallId,
          toolName: "ask_user_question",
          result: finalized.data.output,
          timestamp: Date.now(),
        });

        return Ok(undefined);
      } catch (innerError) {
        const errorMessage = getErrorMessage(innerError);
        return Err(errorMessage);
      }
    }
  }

  answerDelegatedToolCall(workspaceId: string, toolCallId: string, result: unknown): Result<void> {
    try {
      delegatedToolCallManager.answer(workspaceId, toolCallId, result);
      return Ok(undefined);
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      return Err(`Failed to answer delegated tool call: ${errorMessage}`);
    }
  }

  clearQueue(
    workspaceId: string,
    options?: { cancelReason?: string; preserveUserInput?: boolean; composerOnly?: boolean }
  ): Result<void> {
    try {
      const session = this.sessions.get(workspaceId.trim());
      // Stop cascades revoke execution, not the user's input: queued manual sends are handed back
      // (held input + composer restore, as the workspace's own Stop does) instead of discarded.
      if (options?.preserveUserInput === true) session?.restoreQueueToInput();
      else session?.clearQueue(options?.cancelReason, options?.composerOnly);
      return Ok(undefined);
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error in clearQueue handler:", error);
      return Err(`Failed to clear queue: ${errorMessage}`);
    }
  }

  /**
   * Re-send a held input (see AgentSession.heldInputs) exactly as it was queued, as a NEW manual
   * send through the ordinary sendMessage path: a reported task's manual rescue mints a fresh
   * attempt for it, like any message the user types. The held copy is removed only once the send
   * is accepted (started or queued); a refused or failed send keeps it and returns the error.
   */
  async sendHeldInput(
    workspaceId: string,
    heldInputId: string,
    acpCorrelation?: AcpPromptCorrelation
  ): Promise<Result<void, SendMessageError>> {
    assert(heldInputId.length > 0, "sendHeldInput requires a heldInputId");
    const session = this.sessions.get(workspaceId.trim());
    const claim = session?.claimHeldInputSend(heldInputId, acpCorrelation) ?? {
      kind: "missing" as const,
    };
    if (claim.kind === "missing") {
      return Err({ type: "unknown", raw: "This unsent message is no longer held." });
    }
    if (claim.kind === "busy") {
      return Err({ type: "unknown", raw: "This unsent message is already being sent." });
    }
    assert(session != null, "a claimed held input belongs to a live session");
    try {
      // The re-send reuses the held send's ids (H1): if its first try already left a durable row,
      // the lookup here (or, in a race, the publication's in-lock check) finds it, adds no second
      // row, and the entry goes. A lookup that fails or finds nothing decides nothing: the
      // publication checks again under the history write lock.
      const identities = claim.send.sendIdentities;
      if (identities != null && identities.length > 0) {
        const known = await this.historyService.decideSendIds(workspaceId.trim(), identities);
        if (known.success && known.data.kind === "already-accepted") {
          log.info("sendHeldInput: the held send is already on a history row", { workspaceId });
          session.removeHeldInput(heldInputId);
          return Ok(undefined);
        }
        const refusal = known.success ? sendIdRefusalMessage(known.data) : undefined;
        if (refusal !== undefined) return Err({ type: "unknown", raw: refusal });
      }
      const result = await this.sendMessage(workspaceId, claim.send.message, claim.send.options, {
        ...(identities != null && identities.length > 0 ? { sendIdentities: identities } : {}),
        resendsHeldInput: true,
        // The user re-sends it as a new manual send with the agent it names: a launch
        // (launchToolPolicy.ts), so the automatic sends after it run within that agent's tools.
        launchesTurn: true,
      });
      if (result.success) session.removeHeldInput(heldInputId);
      return result;
    } finally {
      session.releaseHeldInputSend(heldInputId);
    }
  }

  discardHeldInput(workspaceId: string, heldInputId: string): Result<void> {
    assert(heldInputId.length > 0, "discardHeldInput requires a heldInputId");
    // Idempotent: a missing session or id means there is nothing left to discard. A send of it
    // in flight owns it until that send settles (a failed send keeps it held).
    const outcome = this.sessions.get(workspaceId.trim())?.discardHeldInput(heldInputId);
    if (outcome === "busy") {
      return Err("This unsent message is being sent; discard it after the send finishes.");
    }
    return Ok(undefined);
  }

  setQueuedMessageDispatchMode(
    workspaceId: string,
    queueDispatchMode: "tool-end" | "turn-end"
  ): Result<boolean> {
    try {
      const session = this.getOrCreateSession(workspaceId);
      return Ok(session.setQueuedMessageDispatchMode(queueDispatchMode));
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error updating queued message dispatch mode:", error);
      return Err(`Failed to update queued message dispatch mode: ${errorMessage}`);
    }
  }

  removeQueuedMessagesByDedupeKeyPrefix(
    workspaceId: string,
    prefix: string,
    options?: { cancelReason?: string; skipCancelCallbacks?: boolean }
  ): Result<number> {
    try {
      const session = this.sessions.get(workspaceId.trim());
      if (session == null) {
        return Ok(0);
      }
      return Ok(
        session.removeQueuedMessagesByDedupeKeyPrefix(
          prefix,
          options?.cancelReason ?? "Queued message superseded before dispatch.",
          options?.skipCancelCallbacks === true ? { skipCancelCallbacks: true } : undefined
        )
      );
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error removing queued messages by dedupe prefix:", error);
      return Err(`Failed to remove queued messages: ${errorMessage}`);
    }
  }

  isBusyForMessage(workspaceId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.isBusy() === true;
  }

  hasQueuedWorkspaceTurn(workspaceId: string, handleId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.hasQueuedWorkspaceTurn(handleId) ?? false;
  }

  /**
   * Remove only the queued workspace-turn entry for this handle (targeted cancel);
   * unrelated queued messages stay pending. Returns whether an entry was removed.
   */
  removeQueuedWorkspaceTurn(
    workspaceId: string,
    handleId: string,
    options: { cancelReason: string }
  ): Result<boolean> {
    try {
      const session = this.sessions.get(workspaceId.trim());
      if (session == null) {
        return Ok(false);
      }
      return Ok(session.removeQueuedWorkspaceTurn(handleId, options.cancelReason));
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      log.error("Unexpected error in removeQueuedWorkspaceTurn handler:", error);
      return Err(`Failed to remove queued workspace turn: ${errorMessage}`);
    }
  }

  hasQueuedOrDispatchingEntry(workspaceId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.hasQueuedOrDispatchingEntry() ?? false;
  }

  /** See WorkspaceHost.hasPendingUserInput. */
  hasPendingUserInput(workspaceId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.hasPendingUserInput() ?? false;
  }

  /** See WorkspaceHost.promotedToolEndWouldLeadQueue. */
  promotedToolEndWouldLeadQueue(workspaceId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.promotedToolEndWouldLeadQueue() ?? true;
  }

  hasQueuedMessages(workspaceId: string, dispatchMode?: "tool-end" | "turn-end"): boolean {
    return this.sessions.get(workspaceId.trim())?.hasQueuedMessages(dispatchMode) ?? false;
  }

  async waitForPendingCompactionCompletionDecision(
    workspaceId: string,
    messageId: string
  ): Promise<boolean | undefined> {
    const session = this.sessions.get(workspaceId.trim());
    return session?.waitForPendingCompactionCompletionDecision(messageId);
  }

  async waitForPendingStreamErrorRecoveryDecision(
    workspaceId: string,
    messageId: string
  ): Promise<StreamErrorRecoveryOutcome | undefined> {
    const session = this.sessions.get(workspaceId.trim());
    return session?.waitForPendingStreamErrorRecoveryDecision(messageId);
  }

  async waitForIdle(workspaceId: string): Promise<void> {
    const session = this.sessions.get(workspaceId.trim());
    await session?.waitForIdle();
  }

  async waitForIdleAndNoQueuedMessages(workspaceId: string): Promise<void> {
    const session = this.sessions.get(workspaceId.trim());
    if (!session) {
      return;
    }

    if (session.closingSignal.aborted) throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
    // Pending mid-stream compaction is turn work the coordinator cannot see: the session reads
    // idle until the compaction request claims PREPARING.
    const hasTurnWork = () =>
      session.hasActiveOrPendingTurnWork() ||
      session.hasQueuedMessages() ||
      session.hasPendingAutoRetry();
    while (hasTurnWork()) {
      if (session.closingSignal.aborted) throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
      if (session.isBusy()) {
        await session.waitForIdle();
        continue;
      }
      if (session.hasActiveOrPendingTurnWork()) {
        await session.waitForMidStreamCompactionSettled();
        continue;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          unsubscribe();
          session.closingSignal.removeEventListener("abort", finish);
          resolve();
        };
        const unsubscribe = session.onChatEvent((event) => {
          const eventType = event.message.type;
          const retryStartedOrTurnPhaseChanged =
            eventType === "auto-retry-starting" ||
            eventType === "auto-retry-scheduled" ||
            eventType === "stream-lifecycle";
          const queuedOrRetryCleared =
            (eventType === "queued-message-changed" || eventType === "auto-retry-abandoned") &&
            !hasTurnWork();
          if (retryStartedOrTurnPhaseChanged || queuedOrRetryCleared) {
            finish();
          }
        });
        session.closingSignal.addEventListener("abort", finish, { once: true });
        if (session.closingSignal.aborted || !hasTurnWork()) {
          finish();
        }
      });
    }
    if (session.closingSignal.aborted) throw new Error(WORKSPACE_IDLE_WAIT_CANCELED_MESSAGE);
  }

  /** See WorkspaceHost.drainQueuedMessagesIfIdle. */
  drainQueuedMessagesIfIdle(workspaceId: string): void {
    this.sessions.get(workspaceId.trim())?.drainQueuedMessagesIfIdle();
  }

  hasPendingQueuedOrPreparingTurn(workspaceId: string): boolean {
    const session = this.sessions.get(workspaceId.trim());
    if (!session) {
      return false;
    }

    return (
      session.hasQueuedMessages() || session.isPreparingTurn() || session.hasPendingAutoRetry()
    );
  }

  /**
   * Whether a bash-monitor-wake continuation is queued next or mid-dispatch.
   * See AgentSession.hasPendingBashMonitorWakeContinuation for semantics.
   */
  hasPendingBashMonitorWakeContinuation(workspaceId: string): boolean {
    const session = this.sessions.get(workspaceId.trim());
    return session?.hasPendingBashMonitorWakeContinuation() ?? false;
  }

  /**
   * Whether a queued or dispatching entry continues the exact workspace-turn correlation.
   */
  hasPendingWorkspaceTurnContinuation(
    workspaceId: string,
    metadata: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>
  ): boolean {
    const session = this.sessions.get(workspaceId.trim());
    return session?.hasPendingWorkspaceTurnContinuation(metadata) ?? false;
  }

  /**
   * Input poised to take over the session at a queue cut, for cut attribution.
   * See AgentSession.getQueueCutCutter for stage semantics.
   */
  getQueueCutCutter(workspaceId: string): QueueCutCutter | undefined {
    const session = this.sessions.get(workspaceId.trim());
    return session?.getQueueCutCutter();
  }

  getTurnGeneration(workspaceId: string): symbol | undefined {
    return this.sessions.get(workspaceId.trim())?.getTurnGeneration();
  }

  clearQueueCutReceipts(workspaceId: string): void {
    this.sessions.get(workspaceId.trim())?.clearQueueCutReceipts();
  }

  /** See AgentSession queue-cut receipts (QueueCutReceipt). */
  getQueueCutReceipt(workspaceId: string, entryId: string): QueueCutReceipt | undefined {
    return this.sessions.get(workspaceId.trim())?.getQueueCutReceipt(entryId);
  }

  markQueueCutSourceHandled(workspaceId: string, entryId: string): void {
    this.sessions.get(workspaceId.trim())?.markQueueCutSourceHandled(entryId);
  }

  disposeQueueCut(workspaceId: string, entryId: string): boolean {
    return this.sessions.get(workspaceId.trim())?.disposeQueueCut(entryId) ?? false;
  }

  onQueuedMessageChanged(listener: (workspaceId: string) => void): () => void {
    const handler = (payload: { workspaceId: string; message: WorkspaceChatMessage }) => {
      if (payload.message.type === "queued-message-changed") listener(payload.workspaceId);
    };
    this.on("chat", handler);
    return () => {
      this.off("chat", handler);
    };
  }

  getActiveTurnGeneration(workspaceId: string): symbol | undefined {
    return this.sessions.get(workspaceId.trim())?.getActiveTurnGeneration();
  }

  getContextMutationEpoch(workspaceId: string): number {
    return this.contextMutationGate.epoch(workspaceId);
  }

  isContextMutating(workspaceId: string): boolean {
    return this.contextMutationGate.isMutating(workspaceId);
  }

  onWorkspaceTurnSettled(
    listener: (workspaceId: string, turnGeneration: symbol) => void
  ): () => void {
    const handler = (payload: { workspaceId: string; turnGeneration: symbol }) =>
      listener(payload.workspaceId, payload.turnGeneration);
    this.on("workspace-turn-settled", handler);
    return () => {
      this.off("workspace-turn-settled", handler);
    };
  }

  onWorkspaceTurnSuperseded(
    listener: (workspaceId: string, previous: symbol, next: symbol) => void
  ): () => void {
    const handler = (payload: { workspaceId: string; previous: symbol; next: symbol }) =>
      listener(payload.workspaceId, payload.previous, payload.next);
    this.on("workspace-turn-superseded", handler);
    return () => {
      this.off("workspace-turn-superseded", handler);
    };
  }

  /** See AgentSession.getStoppablePreparingWorkspaceTurn. */
  getStoppablePreparingWorkspaceTurn(
    workspaceId: string
  ): WorkspaceTurnTaskCorrelation | undefined {
    return this.sessions.get(workspaceId.trim())?.getStoppablePreparingWorkspaceTurn();
  }

  /**
   * Narrow check for an actual scheduled/starting auto-retry, excluding queued
   * manual messages and preparing turns. Callers that must distinguish "the
   * same turn will resume on its own" from "some other queued work exists"
   * (e.g. workspace-turn stream-error settlement) need this instead of
   * hasPendingQueuedOrPreparingTurn.
   */
  hasPendingAutoRetry(workspaceId: string): boolean {
    const session = this.sessions.get(workspaceId.trim());
    return session?.hasPendingAutoRetry() ?? false;
  }

  /** Whether the session's auto-retry gave up on `errorType` at its consecutive limit. */
  hasExhaustedAutoRetryLimit(workspaceId: string, errorType: string): boolean {
    const session = this.sessions.get(workspaceId.trim());
    return session?.hasExhaustedAutoRetryLimit(errorType) ?? false;
  }

  /**
   * Delete a workspace's plan files (new + legacy paths) before a history commit that discards
   * them (full clear, replaceHistory with deletePlanFile). Missing files are fine; any other
   * failure is returned so the caller refuses the mutation before committing it.
   *
   * Why before the commit: ensurePlanSnapshot re-checks at its append, under the history write
   * lock, that the plan still exists, so a capture (in this or a sibling backend) that read the
   * plan earlier cannot land it in the new history. The deletion itself needs no history lock:
   * the commit takes that lock afterwards, so an append ordered after the commit sees no plan and
   * one ordered before it lands in the old history. Nothing ever restores the plan: when the
   * commit then fails, history is kept without its plan. The user asked for the deletion, and
   * snapshot rows already in history keep the reviewed content.
   */
  private async deletePlanFilesForWorkspace(
    workspaceId: string
  ): Promise<Result<void, PlanFileDeletionError>> {
    // #5479: the plan path derives from the name getInfo reads below, and the delete runs several
    // awaits later (the identity, the SSH migration flag, the location). A rename in between
    // moves the plan away under the new name: the clear would delete a missing path and commit
    // while the plan stays. A rename and this deletion exclude each other in this backend: refuse
    // while a rename runs (nothing committed, the plan kept), and rename() refuses while this
    // runs. Checked and counted in one synchronous step. A rename in another backend on the same
    // data root is not covered.
    if (this.renamingWorkspaces.has(workspaceId)) {
      return Err({
        type: "delete_failed",
        message: "Workspace is being renamed. Please wait and try again.",
      });
    }
    this.planDeletionsInFlight.set(
      workspaceId,
      (this.planDeletionsInFlight.get(workspaceId) ?? 0) + 1
    );
    try {
      return await this.deletePlanFilesForWorkspaceWhileNotRenaming(workspaceId);
    } finally {
      const remaining = (this.planDeletionsInFlight.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) this.planDeletionsInFlight.set(workspaceId, remaining);
      else this.planDeletionsInFlight.delete(workspaceId);
    }
  }

  /** deletePlanFilesForWorkspace once it excluded renames (#5479). */
  private async deletePlanFilesForWorkspaceWhileNotRenaming(
    workspaceId: string
  ): Promise<Result<void, PlanFileDeletionError>> {
    // The registry read for the sharing guard comes before getInfo: the guard adds no window of
    // its own between the name read and the delete. A failure is held until the runtime is
    // known: Docker and devcontainer plans are never shared, so it cannot refuse their clears.
    let registry: Result<FrontendWorkspaceMetadata[], string>;
    try {
      registry = Ok(await this.readPlanSharingRegistry());
    } catch (error) {
      registry = Err(getErrorMessage(error));
    }
    const metadata = await this.getInfo(workspaceId);
    // No metadata: no plan path to derive, so there is nothing to delete.
    if (!metadata) return Ok(undefined);
    // The removal's sharing guard, on the clear too: once another live workspace shares the plan
    // path, the plan there may be its live one, and deleting it would destroy that workspace's
    // plan. Keep the path and finish the clear: the plan stays readable here, as it was before
    // the clear, and the sharing itself is the defect. The legacy path is keyed by this
    // workspace's ID, so it is still deleted.
    let sharedWith: FrontendWorkspaceMetadata | undefined;
    if (
      !isDockerRuntime(metadata.runtimeConfig) &&
      !isDevcontainerRuntime(metadata.runtimeConfig)
    ) {
      if (!registry.success) {
        // Unknown whether the path is shared: refuse the clear before its commit, keeping the plan.
        return Err({
          type: "delete_failed",
          message: `Failed to check whether another workspace shares the plan file: ${registry.error}`,
        });
      }
      sharedWith = findWorkspaceSharingPlanPath(registry.data, workspaceId, metadata);
    }
    if (sharedWith) {
      log.info("Keeping the plan path on a history clear: another workspace shares it", {
        workspaceId,
        sharedWith: sharedWith.id,
      });
    }
    return this.deletePlanFilesOfMetadata(workspaceId, metadata, {
      keepPlanPath: sharedWith !== undefined,
      markMigrated: true,
    });
  }

  /**
   * The registry the plan-sharing guard reads (findWorkspaceSharingPlanPath). Registry fields
   * only: no checkout probes, so a stalled mount cannot delay a clear. A config read failure
   * throws instead of reading as "no other workspace": callers keep the plan then.
   */
  private readPlanSharingRegistry(): Promise<FrontendWorkspaceMetadata[]> {
    return this.config.getAllWorkspaceMetadata({ probeCheckouts: false, throwOnError: true });
  }

  /**
   * deletePlanFilesForWorkspace for metadata the caller already holds (removal: deregistered).
   *
   * Deletes the plan, and for local and container rows its legacy-by-id path. An SSH row's legacy
   * files are never deleted (#5174): the shared one may be another installation's plan, and both
   * stay for older builds. A full clear (`markMigrated`) first marks an SSH row migrated, under
   * the migration lock, so no migration copies a legacy plan back in after the delete. Never
   * undone: a delete that fails afterwards leaves the row migrated, which can only hide a legacy
   * file, never revive a cleared plan.
   */
  private async deletePlanFilesOfMetadata(
    workspaceId: string,
    metadata: FrontendWorkspaceMetadata,
    options: { keepPlanPath?: boolean; markMigrated?: true } = {}
  ): Promise<Result<void, PlanFileDeletionError>> {
    const owner = { ...metadata, id: workspaceId };
    // Create runtime to get correct xumHome (local ~/.xum, SSH ~/.mux, Docker /var/mux)
    const runtime = createRuntimeForWorkspace(metadata);
    let location: PlanFileLocation;
    try {
      // The identity first: a clear refused for want of one must not have marked the row.
      await resolvePlanFilePath(this.config, runtime, owner);
      if (options.markMigrated === true) {
        try {
          await markRemotePlanMigratedForDeletion(this.config, owner, this.historyService.locks);
        } catch (error) {
          return Err({
            type: "delete_failed",
            message: `Failed to record that the plan is cleared: ${getErrorMessage(error)}`,
          });
        }
      }
      location = await this.resolvePlanLocation(owner, runtime);
    } catch (error) {
      // No installation identity, no remote plan path: delete nothing (fail closed).
      return Err({ type: "delete_failed", message: getErrorMessage(error) });
    }
    return this.deletePlanFiles(
      runtime,
      metadata.runtimeConfig,
      options.keepPlanPath === true ? undefined : location.planPath,
      location.legacyIdPath
    );
  }

  /** Where a workspace's plan lives (planLocation.ts), with this service's config. */
  private resolvePlanLocation(
    metadata: Pick<
      FrontendWorkspaceMetadata,
      "id" | "name" | "projectName" | "projectPath" | "runtimeConfig"
    >,
    runtime: Runtime
  ): Promise<PlanFileLocation> {
    return resolvePlanFileLocation(this.config, runtime, metadata, this.historyService.locks);
  }

  /**
   * Delete a plan file and its legacy path where `runtime` stores them: over exec for SSH, Docker
   * and devcontainers, on the local filesystem otherwise. Missing files are fine; any other failure is
   * returned. An undefined `planPath` deletes only the legacy path (the plan path is shared); an SSH
   * row has no legacy path to delete (#5174).
   */
  private async deletePlanFiles(
    runtime: Runtime,
    runtimeConfig: RuntimeConfig,
    planPath: string | undefined,
    legacyPlanPath: string | undefined
  ): Promise<Result<void, PlanFileDeletionError>> {
    const paths = [planPath, legacyPlanPath].filter((p): p is string => p !== undefined);
    if (paths.length === 0) return Ok(undefined);
    // A devcontainer's plan is inside its container: the same path on the host is not this
    // workspace's (#4775, #5043).
    if (
      isDockerRuntime(runtimeConfig) ||
      isDevcontainerRuntime(runtimeConfig) ||
      isSSHRuntime(runtimeConfig)
    ) {
      // Plan paths are absolute or home-relative, never relative to the cwd below.
      for (const remotePath of paths) {
        assert(
          remotePath.startsWith("/") || remotePath.startsWith("~/"),
          `remote plan path must be absolute or home-relative: ${remotePath}`
        );
      }
      // Run from /tmp, like ensurePlanSnapshot's existence probe, not from the workspace
      // directory: RemoteRuntime.exec prefixes `cd <cwd> &&`, so a deleted, renamed or unmounted
      // worktree would skip the rm and refuse the clear although neither plan lives under it
      // (#4568). pathEnv turns both paths absolute per runtime (tilde -> remote home).
      let result: Awaited<ReturnType<typeof execBuffered>>;
      try {
        result = await execBuffered(
          runtime,
          planPath === undefined
            ? 'rm -f -- "$XUM_LEGACY_PLAN"'
            : legacyPlanPath === undefined
              ? 'rm -f -- "$XUM_PLAN"'
              : 'rm -f -- "$XUM_PLAN" "$XUM_LEGACY_PLAN"',
          {
            cwd: "/tmp",
            pathEnv: {
              ...(planPath === undefined ? {} : { XUM_PLAN: planPath }),
              ...(legacyPlanPath === undefined ? {} : { XUM_LEGACY_PLAN: legacyPlanPath }),
            },
            timeout: 10,
            maxOutputBytes: 4096,
          }
        );
      } catch (error) {
        // The exec could not start (no connection, container gone).
        return Err({
          type: "runtime_unreachable",
          message: `${PLAN_FILE_DELETE_UNREACHABLE_MESSAGE} (${getErrorMessage(error)})`,
        });
      }
      if (result.exitCode === 0) return Ok(undefined);
      // Fail closed either way (see PLAN_FILE_DELETE_UNREACHABLE_MESSAGE). ssh itself exits 255
      // when it cannot connect; rm never does. A container runtime's CLI exits nonzero for a
      // stopped or missing container ("Dev container not found"), which its classifier knows.
      if (
        result.exitCode === EXIT_CODE_TIMEOUT ||
        result.exitCode === EXIT_CODE_ABORTED ||
        (isSSHRuntime(runtimeConfig) && result.exitCode === 255) ||
        runtime.isTransportFailureExit?.(result.exitCode, result.stderr) === true
      ) {
        return Err({
          type: "runtime_unreachable",
          message: `${PLAN_FILE_DELETE_UNREACHABLE_MESSAGE} (exit ${result.exitCode})`,
        });
      }
      const stderr = result.stderr.trim();
      return Err({
        type: "delete_failed",
        message: `Failed to delete the plan file (rm exited ${result.exitCode}${stderr ? `: ${stderr}` : ""})`,
      });
    }

    try {
      // Local runtimes: delete directly on the local filesystem (force: a missing file is fine).
      await Promise.all(paths.map((p) => fsPromises.rm(expandTilde(p), { force: true })));
      return Ok(undefined);
    } catch (error) {
      return Err({
        type: "delete_failed",
        message: `Failed to delete the plan file: ${getErrorMessage(error)}`,
      });
    }
  }

  private async clearHistoryThroughCompactionCancellation(
    workspaceId: string,
    percentage: number,
    onCancellationFailure: (error: string) => void
  ): Promise<Result<number[]>> {
    let deleted: number[] | undefined;
    const canceled = await this.getOrCreateSession(workspaceId).cancelCompaction(true, undefined, {
      fullHistoryDeletion: {
        percentage,
        onCommitted: (sequences) => {
          deleted = sequences;
          return undefined;
        },
      },
    });
    if (deleted === undefined)
      return canceled.success ? Err("History deletion was superseded; retry the clear.") : canceled;
    // The transcript is already gone even if publishing Stop failed. Finish monitor and
    // deletion accounting, then report that failure without appending replacement input.
    if (!canceled.success) onCancellationFailure(canceled.error);
    return Ok(deleted);
  }

  private clearHistoryWithRetiredBashMonitorWakes<T>(
    workspaceId: string,
    clear: () => Promise<Result<T>>,
    options?: { discardUnacceptedOnSuccess?: boolean }
  ): Promise<Result<T>> {
    if (options?.discardUnacceptedOnSuccess !== true) return clear();
    return this.bashMonitorRecoveryPromise.then(() =>
      this.bashMonitorHistoryLocks.withLock(workspaceId, async () => {
        if (this.removingWorkspaces.has(workspaceId)) {
          return Err("Cannot clear history while the workspace is being removed.");
        }
        const clearToken = await this.bashMonitorWakeReconciler.beginFullHistoryClear(workspaceId);
        this.notifyBashMonitorWakeStateChanged(workspaceId);
        const result = await clear();
        if (result.success) {
          await this.bashMonitorWakeReconciler.finishFullHistoryClear(clearToken);
          this.notifyBashMonitorWakeStateChanged(workspaceId);
        }
        return result;
      })
    );
  }

  /**
   * Admission for truncateHistory, taken before the scope preflight and held across every
   * await of the truncation. Returns the context-mutation admission guard, or null for a
   * percentage <= 0 request, which only refuses while a turn is active.
   */
  private acquireTruncateHistoryAdmission(
    workspaceId: string,
    effectivePercentage: number
  ): Result<Disposable | null> {
    // The admission guard is acquired BEFORE the scope preflight and held across every await
    // below: a turn admitted during any of them could snapshot the pre-truncation transcript
    // and stream across the mutation, and one admitted during the preflight itself could
    // launch a kernel workflow whose sidecar reference the wholesale retirement below would
    // delete while its launch turn's rows survive the prefix cut, permanently suppressing
    // that run's wake. The preflight cannot yet prove scope "none", so every request that
    // may remove rows (percentage > 0) pays the guard; percentage <= 0 is a deterministic
    // no-op that retires nothing and keeps the plain busy pre-check.
    if (effectivePercentage > 0) {
      return this.contextMutationGate.acquireContextMutationAdmissionGuard(
        workspaceId,
        "truncate history"
      );
    }
    if (this.sessions.get(workspaceId)?.isBusy() || this.aiService.isStreaming(workspaceId)) {
      return Err(
        "Cannot truncate history while a turn is active. Press Esc to stop the stream first."
      );
    }
    return Ok(null);
  }

  /** Which rows a truncation removes, decided up front; null when history cannot be read. */
  private async classifyTruncationScope(
    workspaceId: string,
    effectivePercentage: number
  ): Promise<"all" | "partial" | "none" | null> {
    // A token-proportional truncation below 100% can remove nothing (budget rounds to zero),
    // a proper prefix, or everything (historyService's full-delete fast path), and each scope
    // carries different obligations: an emptied transcript needs every full-clear guard, a
    // prefix cut still needs kernel workflow reference retirement (it can delete the launch
    // turn's restriction rows without a supersession decision), and a no-op must retire
    // nothing, or active runs' wakes would settle superseded under an unchanged transcript.
    // Decide up front; historyService revalidates the dangerous drift directions under the
    // history write lock (refuseFullDelete / refuseRowRemoval / requireFullDelete below).
    if (effectivePercentage >= 1.0) {
      return "all";
    }
    if (effectivePercentage <= 0) {
      return "none";
    }
    return await this.historyService
      .classifyTruncationRemoval(workspaceId, effectivePercentage)
      .catch((error: unknown) => {
        log.warn("History truncation scope preflight failed; refusing truncation", {
          workspaceId,
          error,
        });
        return null;
      });
  }

  /**
   * Full-clear precondition, run under the admission guard: refuse while a
   * turn is active, and discard any pending auto-retry so it cannot replay the cleared context.
   */
  private async settleTurnWorkBeforeFullClear(
    workspaceId: string,
    session: AgentSession | undefined
  ): Promise<Result<void>> {
    // Recheck under the guard: the admission block refuses ordinary turn
    // starts during truncateHistory's earlier awaits (scope preflight), but
    // in-turn compaction retries bypass admission gating when they cross a
    // transient idle gap.
    if (session?.hasActiveOrPendingTurnWork() || this.aiService.isStreaming(workspaceId)) {
      return Err(
        "Cannot truncate history while a turn is active. Press Esc to stop the stream first."
      );
    }
    // r41: a retry scheduled before this clear would replay the discarded
    // context after the guard releases — cancel it and drop the partial
    // durably before the transcript goes away.
    if (session) {
      const retryDiscard = await session.discardAutoRetryForContextMutation();
      if (!retryDiscard.success) {
        return Err(
          `Cannot clear history: pending retry state could not be discarded (${retryDiscard.error})`
        );
      }
    }
    return Ok(undefined);
  }

  /**
   * After a full clear: require goal acknowledgment and durably discard the context derived
   * from the cleared transcript (file state, post-compaction carryover, saved bash outputs).
   */
  private async discardContextStateAfterFullClear(workspaceId: string): Promise<Result<void>> {
    // A full chat clear removes the context the goal loop was using; require
    // one user re-engagement before later continuation slices resume it.
    try {
      await this.workspaceGoalService?.requireUserAcknowledgment(workspaceId);
    } catch (error) {
      return Err(getErrorMessage(error));
    }
    this.sessions.get(workspaceId)?.clearFileState();
    // Same new-segment invariant as resetContext: pre-clear read/skill
    // carryover must not be injected after the transcript is gone, and the
    // discard must be durable before the clear reports success (a stale
    // persisted file would re-inject pre-clear context after a restart).
    try {
      await this.getOrCreateSession(workspaceId).clearPostCompactionState();
    } catch (error) {
      return Err(
        `History was cleared, but the persisted post-compaction carryover could not be ` +
          `durably discarded (${getErrorMessage(error)}). Pre-clear read/skill context may ` +
          `be re-injected after a restart; retry once the session storage is writable.`
      );
    }
    // Saved bash outputs hold context DERIVED from the cleared transcript,
    // and the agent sandbox opens them to later calls. Same partial-failure
    // posture as resetContext.
    try {
      await discardDerivedContextState(path.join(this.config.sessionsDir, workspaceId));
    } catch (error) {
      log.error(
        `Failed to delete saved bash outputs for ${workspaceId} after history clear`,
        error
      );
      return Err(
        `History was cleared, but the saved bash outputs could not be deleted ` +
          `(${getErrorMessage(error)}). Later commands may still read output from the cleared ` +
          `context; retry once the session storage is writable.`
      );
    }
    return Ok(undefined);
  }

  async truncateHistory(workspaceId: string, percentage?: number): Promise<Result<void>> {
    // Perf harness replay mode (XUM_REPLAY_TAPES): real chat history stays untouched. Checked
    // before any session or history work (clear, truncate).
    if (isSessionTapeReplayMode()) {
      return Err(SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE);
    }
    const effectivePercentage = percentage ?? 1.0;
    const admission = this.acquireTruncateHistoryAdmission(workspaceId, effectivePercentage);
    if (!admission.success) {
      return Err(admission.error);
    }
    using _admissionGuard = admission.data;
    const truncationScope = await this.classifyTruncationScope(workspaceId, effectivePercentage);
    if (truncationScope == null) {
      // An unknown scope must not choose a side-effect set: labeling it a full clear would
      // discard goal/plan/retry state and advance the context epoch while rows may remain,
      // and labeling it smaller would skip full-clear guards. Nothing is mutated or retired
      // yet, so refusing is lossless and the user can simply retry.
      return Err("Failed to read history to classify the truncation scope. Try again.");
    }
    const isFullClear = truncationScope === "all";
    const session = this.sessions.get(workspaceId);

    if (isFullClear) {
      const ready = await this.settleTurnWorkBeforeFullClear(workspaceId, session);
      if (!ready.success) {
        return ready;
      }
    }
    // Kernel workflow run references belong to the conversation this truncation mutates: a
    // full clear leaves a verified-empty (null) boundary snapshot reading the fresh
    // conversation as current, and even a prefix truncation can delete the launch turn's
    // restriction-bearing rows without appending any supersession decision, letting the wake
    // recompose from unrestricted defaults. Retire the references on every row-removing
    // truncation, BEFORE it commits, so both fault directions fail safe: a failed retirement
    // aborts with the conversation intact, and a failed or refused truncation leaves
    // reference-less runs settling superseded (dropped wake, still retrievable via resume,
    // which re-records provenance under the surviving context).
    if (truncationScope !== "none") {
      try {
        await this.retireKernelWorkflowRunReferences(workspaceId);
      } catch (error) {
        return Err(
          `Cannot clear history: stale workflow run references could not be retired ` +
            `(${getErrorMessage(error)}). Retry once the session storage is writable.`
        );
      }
      // In-turn compaction retries bypass admission gating across a transient idle gap (see
      // the full-clear recheck in settleTurnWorkBeforeFullClear), and this retirement is the
      // last await before the rewrite for BOTH row-removing scopes: revalidate here or a retry
      // admitted during it would have its history truncated underneath the stream. Refusing
      // after retirement is the documented fail-safe direction (dropped wake, retrievable via
      // resume).
      if (session?.hasActiveOrPendingTurnWork() || this.aiService.isStreaming(workspaceId)) {
        return Err(
          "Cannot truncate history while a turn is active. Press Esc to stop the stream first."
        );
      }
    }
    if (effectivePercentage > 0) {
      session?.clearUsageState();
    }
    // historyService revalidates the scope preflight under the history write lock: an
    // overlapping mutation can shift this one across a scope boundary in any dangerous
    // direction (a partial cut becoming a full delete skips the full-clear guards; a no-op
    // becoming a real cut skips reference retirement; a full clear leaving survivors would
    // apply full-clear-only discards while rows remain).
    let cancellationError: string | undefined;
    const truncate = async (): Promise<Result<number[]>> => {
      if (!isFullClear) {
        return this.historyService.truncateHistory(workspaceId, effectivePercentage, {
          refuseFullDelete: truncationScope === "partial",
          refuseRowRemoval: truncationScope === "none",
        });
      }
      // After every refusal check above, right before the commit (#4420): see
      // deletePlanFilesForWorkspace. A failed deletion refuses the clear with nothing committed.
      const deleted = await this.deletePlanFilesForWorkspace(workspaceId);
      if (!deleted.success) return Err(deleted.error.message);
      return this.clearHistoryThroughCompactionCancellation(
        workspaceId,
        effectivePercentage,
        (error) => {
          cancellationError = error;
        }
      );
    };
    const truncateResult =
      effectivePercentage > 0
        ? await this.clearHistoryWithRetiredBashMonitorWakes(workspaceId, truncate, {
            discardUnacceptedOnSuccess: isFullClear,
          })
        : await truncate();
    if (!truncateResult.success) {
      return Err(truncateResult.error);
    }

    // r41: the discard is durable — sends that entered before it must not be
    // admitted afterwards (their content references the discarded context).
    if (isFullClear) {
      this.contextMutationGate.advanceContextMutationEpoch(workspaceId);
      this.emit("history-reset", { workspaceId });
    }
    // The first rows of the prompt changed (or all of it went): the old prefix is stale.
    this.forgetPromptCachePrefix(workspaceId);
    const deletedSequences = truncateResult.data;
    if (deletedSequences.length > 0) {
      const deleteMessage: DeleteMessage = {
        type: "delete",
        historySequences: deletedSequences,
      };
      // Emit through the session so ORPC subscriptions receive the event
      this.publishChatEvent(workspaceId, session, deleteMessage);
    }

    // On full clear (the plan file is already deleted), also clear file change tracking
    if (isFullClear) {
      const discarded = await this.discardContextStateAfterFullClear(workspaceId);
      if (!discarded.success) {
        return discarded;
      }
    }

    return cancellationError ? Err(cancellationError) : Ok(undefined);
  }

  async resetContext(workspaceId: string): Promise<Result<"reset" | "noop">> {
    // Perf harness replay mode (XUM_REPLAY_TAPES): see truncateHistory.
    if (isSessionTapeReplayMode()) {
      return Err(SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE);
    }
    // Admission guard (r40): rejects duplicate mutations and new sends at the
    // door, blocks turn admission inside the session, and verifies idleness —
    // held across the awaits below so a send admitted mid-reset cannot
    // snapshot the pre-reset transcript and stream across the boundary.
    const guardResult = this.contextMutationGate.acquireContextMutationAdmissionGuard(
      workspaceId,
      "reset context"
    );
    if (!guardResult.success) {
      return Err(guardResult.error);
    }
    const admissionGuard = guardResult.data;
    try {
      const session = this.sessions.get(workspaceId);

      if (this.hasPendingQueuedOrPreparingTurn(workspaceId)) {
        return Err(
          "Cannot reset context while queued user input is pending. Send or clear the queued message first."
        );
      }

      // r41: a retry scheduled before this reset would commit the pre-reset
      // partial past the boundary and replay the discarded context after the
      // guard releases — cancel it and drop the partial durably first.
      if (session) {
        const retryDiscard = await session.discardAutoRetryForContextMutation();
        if (!retryDiscard.success) {
          return Err(
            `Cannot reset context: pending retry state could not be discarded (${retryDiscard.error})`
          );
        }
      }
      const captured = await this.historyService.fenceEmptyContext(workspaceId);
      if (!captured.success) return captured;

      const activeContextMessages = sliceMessagesForProviderFromLatestContextBoundary(
        captured.data
      );
      if (!hasProviderEligibleMessages(activeContextMessages)) {
        // The provider-empty view was already fenced under the history locks. Retrying cleanup
        // retires compatible legacy bytes without invalidating a post-reset successor.
        try {
          await this.getOrCreateSession(workspaceId).clearPostCompactionState();
        } catch (error) {
          return Err(
            `Nothing to reset, but persisted post-compaction carryover from an earlier partial ` +
              `reset could not be durably discarded (${getErrorMessage(error)}). Pre-reset ` +
              `read/skill context may be re-injected after a restart; retry once the session ` +
              `storage is writable.`
          );
        }
        try {
          await discardDerivedContextState(path.join(this.config.sessionsDir, workspaceId));
        } catch (error) {
          return Err(
            `Nothing to reset, but the saved bash outputs could not be deleted ` +
              `(${getErrorMessage(error)}). Later commands may still read output from the ` +
              `cleared context; retry once the session storage is writable.`
          );
        }
        return Ok("noop");
      }

      const boundaryMessage = createMuxMessage(
        createContextResetBoundaryMessageId(),
        "assistant",
        "",
        {
          timestamp: Date.now(),
          contextBoundaryKind: CONTEXT_BOUNDARY_KINDS.RESET,
        }
      );

      const appendResult = await this.historyService.appendToHistory(workspaceId, boundaryMessage);
      if (!appendResult.success) {
        return Err(`Failed to append context reset boundary: ${appendResult.error}`);
      }
      this.emit("history-reset", { workspaceId });
      // r41: the boundary is durable — sends that entered before it must not
      // be admitted afterwards (their content references the discarded
      // context).
      this.contextMutationGate.advanceContextMutationEpoch(workspaceId);
      this.forgetPromptCachePrefix(workspaceId);
      session?.clearUsageState();

      const typedBoundaryMessage = { ...boundaryMessage, type: "message" as const };
      this.publishChatEvent(workspaceId, session, typedBoundaryMessage);

      try {
        await this.workspaceGoalService?.requireUserAcknowledgment(workspaceId);
      } catch (error) {
        log.error("Failed to require goal acknowledgment after context reset:", error);
      }
      this.sessions.get(workspaceId)?.clearFileState();
      // A reset starts a NEW context segment: cumulative post-compaction
      // carryover (read-file paths, loaded skills, pending diff snapshot)
      // summarizes PRE-reset epochs and must not be injected into later
      // turns. getOrCreateSession so the persisted pending state is
      // discarded even when no session exists yet (e.g. reset right after
      // an app restart).
      try {
        await this.getOrCreateSession(workspaceId).applyContextResetSideEffects();
      } catch (error) {
        // The boundary is durable, but success must wait for both persisted
        // carryover and sandbox invalidation. Preserve the failing stage's diagnosis.
        log.error(`Failed to durably discard context state for ${workspaceId}`, error);
        return Err(
          `Context was reset, but ${getErrorMessage(error)} Retry once the session storage is writable.`
        );
      }

      return Ok("reset");
    } finally {
      admissionGuard[Symbol.dispose]();
    }
  }

  async replaceHistory(
    workspaceId: string,
    summaryMessage: MuxMessage,
    options?: {
      mode?: "destructive" | "append-compaction-boundary" | null;
      deletePlanFile?: boolean;
    }
  ): Promise<Result<void>> {
    // Perf harness replay mode (XUM_REPLAY_TAPES): see truncateHistory. Checked first: compaction
    // replaces (Start Here) skip the admission guard below.
    if (isSessionTapeReplayMode()) {
      return Err(SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE);
    }
    // History reads promote a legacy `cmuxMetadata` to `muxMetadata` (normalizeLegacyMuxMetadata),
    // so every check below must see the row as recovery will read it: otherwise a forged receipt
    // or plan-review envelope under `cmuxMetadata` passes them (Codex PRRT_kwDOPxxmWM6r2iIo).
    summaryMessage = normalizeLegacyMuxMetadata(summaryMessage);
    // The row is client-supplied (workspace.replaceChatHistory). Plan-review rows may only come
    // from the dedicated endpoints; with a matching envelope this row would otherwise persist an
    // authentic record that skipped their validation, directly or as a compaction summary's
    // pending follow-up that recovery dispatches. Refused before anything is cleared.
    if (carriesPlanReviewMetadata(summaryMessage.metadata?.muxMetadata)) {
      return Err(PLAN_REVIEW_METADATA_RESERVED_MESSAGE);
    }
    // A pending follow-up that is itself a compaction request is refused, as sendMessage refuses
    // it (isNestedCompactionFollowUp): the strip below covers one level only.
    if (isNestedCompactionPendingFollowUp(summaryMessage.metadata?.muxMetadata)) {
      return Err(NESTED_COMPACTION_FOLLOW_UP_MESSAGE);
    }
    // Hook markers on a summary's pending follow-up say its message.send hooks already ran.
    // Only Xum's own compaction may set them: a client-supplied row would make recovery skip
    // the hooks (or forge their context) after a restart. Copy-on-write.
    const clientMuxMetadata = summaryMessage.metadata?.muxMetadata;
    const sanitizedMuxMetadata = stripClientPluginSendHookFields(clientMuxMetadata);
    if (sanitizedMuxMetadata !== clientMuxMetadata) {
      summaryMessage = {
        ...summaryMessage,
        metadata: { ...summaryMessage.metadata, muxMetadata: sanitizedMuxMetadata },
      };
    }
    // Support both new enum ("user"|"idle") and legacy boolean (true)
    const isCompaction = !!summaryMessage.metadata?.compacted;
    // Non-compaction replaces hold the admission guard (r40): the destructive
    // path awaits before it commits, and a send admitted during those awaits
    // could snapshot the pre-replace transcript and stream across the
    // mutation. Compaction replaces preserve context and run
    // inside an active turn, so they stay unguarded.
    let admissionGuard: Disposable | null = null;
    if (!isCompaction) {
      const guardResult = this.contextMutationGate.acquireContextMutationAdmissionGuard(
        workspaceId,
        "replace history"
      );
      if (!guardResult.success) {
        return Err(guardResult.error);
      }
      admissionGuard = guardResult.data;
    }
    using _admissionGuard = admissionGuard;

    const replaceMode = options?.mode ?? "destructive";
    // deletePlanFile deletes the plan right before this replacement's history commit, after its
    // refusal checks (see deletePlanFilesForWorkspace); a failed deletion refuses it with nothing
    // committed. Where the replacement keeps the context generation (compaction-boundary mode, or
    // a compaction clear of empty history), this deletion plus ensurePlanSnapshot's existence
    // check is the whole fence against an earlier plan read landing in the new history.
    const deletePlanBeforeCommit = (): Promise<Result<void, PlanFileDeletionError>> =>
      options?.deletePlanFile === true
        ? this.deletePlanFilesForWorkspace(workspaceId)
        : Promise.resolve(Ok(undefined));

    try {
      let messageToAppend = summaryMessage;
      let deletedSequences: number[] = [];

      if (replaceMode === "append-compaction-boundary") {
        assert(
          summaryMessage.role === "assistant",
          "append-compaction-boundary replace mode requires an assistant summary message"
        );

        // Only need the current epoch's messages — the latest boundary marker holds
        // the max compaction epoch, and epochs are monotonically increasing with
        // append-only compaction. Falls back to full history for uncompacted workspaces.
        const historyResult = await this.historyService.getHistoryFromLatestBoundary(workspaceId);
        if (!historyResult.success) {
          return Err(
            `Failed to read history for append-compaction-boundary mode: ${historyResult.error}`
          );
        }

        const nextCompactionEpoch = getNextCompactionEpochForAppendBoundary(
          workspaceId,
          historyResult.data
        );
        assert(
          isPositiveInteger(nextCompactionEpoch),
          "append-compaction-boundary replace mode must compute a positive compaction epoch"
        );

        const compactedMarker = isDurableCompactedMarker(summaryMessage.metadata?.compacted)
          ? summaryMessage.metadata.compacted
          : "user";

        messageToAppend = {
          ...summaryMessage,
          metadata: {
            ...(summaryMessage.metadata ?? {}),
            compacted: compactedMarker,
            compactionBoundary: true,
            compactionEpoch: nextCompactionEpoch,
          },
        };

        assert(
          isDurableCompactedMarker(messageToAppend.metadata?.compacted),
          "append-compaction-boundary replace mode requires a durable compacted marker"
        );
        assert(
          messageToAppend.metadata?.compactionBoundary === true,
          "append-compaction-boundary replace mode must persist compactionBoundary=true"
        );
        assert(
          isPositiveInteger(messageToAppend.metadata?.compactionEpoch),
          "append-compaction-boundary replace mode must persist a positive compactionEpoch"
        );
        // This mode's commit is the boundary append below.
        const deleted = await deletePlanBeforeCommit();
        if (!deleted.success) return Err(deleted.error.message);
      } else {
        assert(
          replaceMode === "destructive",
          `replaceHistory received unsupported replace mode: ${String(replaceMode)}`
        );

        // r41: same retry hygiene as full clear — a pending retry would
        // replay the replaced context after the guard releases.
        const replaceSession = this.sessions.get(workspaceId);
        if (!isCompaction && replaceSession) {
          const retryDiscard = await replaceSession.discardAutoRetryForContextMutation();
          if (!retryDiscard.success) {
            return Err(
              `Cannot replace history: pending retry state could not be discarded (${retryDiscard.error})`
            );
          }
        }
        // A destructive non-compaction replacement discards the conversation the kernel
        // workflow references belong to, exactly like a full clear: a verified-empty (null)
        // boundary snapshot reads the decision-free replacement history as current and would
        // inject a pre-replacement workflow result into it. Same ordering and failure posture
        // as truncateHistory: retire before the clear commits, abort when retirement fails.
        // Compaction replaces preserve conversation identity, so their references stay live.
        if (!isCompaction) {
          try {
            await this.retireKernelWorkflowRunReferences(workspaceId);
          } catch (error) {
            return Err(
              `Cannot replace history: stale workflow run references could not be retired ` +
                `(${getErrorMessage(error)}). Retry once the session storage is writable.`
            );
          }
        }
        this.sessions.get(workspaceId)?.clearUsageState();
        let cancellationError: string | undefined;
        const clearResult = await this.clearHistoryWithRetiredBashMonitorWakes(
          workspaceId,
          async () => {
            const deleted = await deletePlanBeforeCommit();
            if (!deleted.success) return Err(deleted.error.message);
            return isCompaction
              ? this.historyService.clearHistory(workspaceId, { fenceEmptyHistory: false })
              : this.clearHistoryThroughCompactionCancellation(workspaceId, 1, (error) => {
                  cancellationError = error;
                });
          },
          { discardUnacceptedOnSuccess: true }
        );
        if (!clearResult.success) {
          return Err(`Failed to clear history: ${clearResult.error}`);
        }
        this.forgetPromptCachePrefix(workspaceId);
        if (!isCompaction) {
          // r41: the destructive replacement is durable — refuse sends that
          // entered before it (see ContextMutationGate.contextMutationEpochs).
          this.contextMutationGate.advanceContextMutationEpoch(workspaceId);
          this.emit("history-reset", { workspaceId });
          // A destructive non-compaction replace (e.g. "start here") begins a
          // new context segment: discard pre-boundary post-compaction
          // carryover like resetContext does, durable-or-fail for the same
          // reason (a stale persisted file re-injects after a restart).
          // Compaction summaries instead RELY on the pending post-compaction
          // state persisted for them.
          try {
            await this.getOrCreateSession(workspaceId).clearPostCompactionState();
          } catch (error) {
            return Err(
              `History was cleared, but the persisted post-compaction carryover could not be ` +
                `durably discarded (${getErrorMessage(error)}). Pre-boundary read/skill context ` +
                `may be re-injected after a restart; retry once the session storage is writable.`
            );
          }
          // Same boundary as the full-clear path above: a destructive
          // non-compaction replace discards the transcript, so outputs saved
          // from it must not stay readable afterwards.
          try {
            await discardDerivedContextState(path.join(this.config.sessionsDir, workspaceId));
          } catch (error) {
            log.error(
              `Failed to delete saved bash outputs for ${workspaceId} after destructive ` +
                `history replace`,
              error
            );
            return Err(
              `History was replaced, but the saved bash outputs could not be deleted ` +
                `(${getErrorMessage(error)}). Later commands may still read output from the ` +
                `cleared context; retry once the session storage is writable.`
            );
          }
        }
        this.timelineRecorder.record(workspaceId, {
          kind: "history.cleared",
          source: { system: "chat" },
          status: "completed",
        });
        deletedSequences = clearResult.data;
        if (cancellationError) {
          if (deletedSequences.length > 0) {
            const deleted: DeleteMessage = { type: "delete", historySequences: deletedSequences };
            this.publishChatEvent(workspaceId, this.sessions.get(workspaceId), deleted);
          }
          return Err(cancellationError);
        }
      }

      const appendResult = await this.historyService.appendToHistory(workspaceId, messageToAppend);
      if (!appendResult.success) {
        return Err(`Failed to append summary message: ${appendResult.error}`);
      }

      this.forgetPromptCachePrefix(workspaceId);
      this.sessions.get(workspaceId)?.clearUsageState();

      // Emit through the session so ORPC subscriptions receive the events
      const session = this.sessions.get(workspaceId);
      if (deletedSequences.length > 0) {
        const deleteMessage: DeleteMessage = {
          type: "delete",
          historySequences: deletedSequences,
        };
        this.publishChatEvent(workspaceId, session, deleteMessage);
      }

      // Add type: "message" for discriminated union (XumMessage doesn't have it)
      const typedSummaryMessage = { ...messageToAppend, type: "message" as const };
      this.publishChatEvent(workspaceId, session, typedSummaryMessage);

      // Optional cleanup when the caller explicitly requests it (the plan file itself was
      // deleted before the commit). Note: the propose_plan UI keeps the plan file on disk; this
      // flag is reserved for explicit reset flows and backwards compatibility.
      if (options?.deletePlanFile === true) {
        this.sessions.get(workspaceId)?.clearFileState();
      }

      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to replace history: ${message}`);
    }
  }

  /**
   * Best-effort removal of a deregistered workspace's activity/status entry
   * from extensionMetadata.json. Used by remove() and by rollback paths that
   * deregister via config.removeWorkspace directly (e.g. TaskService's failed
   * task-create rollback, where a send that failed mid-create may already
   * have scheduled metadata writes that would recreate the entry after
   * deregistration). A missed delete is reclaimed by the one-time
   * pruneStaleExtensionMetadataOnce pass on a later process start.
   */
  async discardExtensionMetadataEntry(workspaceId: string): Promise<void> {
    try {
      // Deleting also write-tombstones the id for the rest of this process,
      // so verify deregistration actually landed before publishing it:
      // config.removeWorkspace can resolve while another writer has put the
      // workspace back in config.json —
      // tombstoning a still-live id would suppress all of its future
      // activity writes. A failed verification (unreadable config) skips the
      // delete too; like a missed delete, the entry is reclaimed by a later
      // process start's prune, which re-checks against config.
      //
      // Deliberately NOT getAllWorkspaceMetadata here: that walks every
      // configured workspace with per-workspace fs probes — an O(n)
      // traversal just to check one id. The raw persisted superset (which
      // throws on an unreadable config, also making findWorkspace's lenient
      // internal load safe below) covers entries normalization would drop,
      // and the targeted findWorkspace lookup covers normalized/legacy ids
      // (metadata.json / generated legacy ids) the raw scan cannot see.
      const knownIds = this.config.readPersistedWorkspaceIdSuperset();
      // throwOnError: a lenient findWorkspace swallows unreadable legacy
      // metadata.json files, and "identity unknowable" must fail closed here
      // (skip the delete) rather than read as "not registered".
      if (
        knownIds.has(workspaceId) ||
        this.config.findWorkspace(workspaceId, { throwOnError: true }) != null
      ) {
        log.debug("Skipping extension metadata discard: workspace still persisted in config", {
          workspaceId,
        });
        return;
      }
      await this.extensionMetadata.deleteWorkspace(workspaceId);
      // Removal-side counterpart of the tombstone-cleared eviction: drop the
      // process-local workflow/bash-monitor caches for the removed id so a
      // later re-registration never inherits activity bootstrapped from
      // session state that removal deleted.
      this.evictWorkspaceActivityCaches(workspaceId);
    } catch (error) {
      log.debug("Failed to prune extension metadata after workspace deregistration", {
        workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Strict authoritative enumeration for destructive/identity decisions:
   * every primary workspace id PLUS legacy alias identities (a second
   * resolvable compatibility file findWorkspace still vouches for — see
   * Config.getAllWorkspaceMetadata's legacyAliasIds). Known-id sets built
   * without the aliases would prune or drop live alias-keyed activity.
   */
  private async enumerateAuthoritativeWorkspaceIds(): Promise<Set<string>> {
    const legacyAliasIds = new Set<string>();
    const ids = new Set(
      (
        await this.config.getAllWorkspaceMetadata({
          throwOnError: true,
          legacyAliasIds,
          probeCheckouts: false,
        })
      ).map((metadata) => metadata.id)
    );
    for (const aliasId of legacyAliasIds) {
      ids.add(aliasId);
    }
    return ids;
  }

  /**
   * Every workspace id this backend knows, for the renderer's startup GC of orphaned
   * workspace-scoped localStorage keys (see src/browser/utils/workspaceStorageGc.ts).
   *
   * Same union as pruneStaleExtensionMetadataOnce's destructive known-id set: the raw persisted
   * superset covers entries normalization would drop or hide (malformed entries, multi-project
   * workspaces), and the strict enumeration covers in-memory migrated ids and legacy aliases.
   *
   * Deliberately no catch: the renderer deletes every key whose id is absent, so a partial answer
   * would delete live workspaces' drafts. Failing the call makes the renderer skip GC. A missing
   * config file is a healthy empty set.
   *
   * Not strictly read-only: like workspace.list (which the renderer calls first at startup), the
   * strict build persists idempotent read-time migrations such as assigning ids to id-less legacy
   * entries. Opting out (persistMigrations: false) would need its own Config memo slot.
   */
  async listKnownIdsForStorageGc(): Promise<string[]> {
    const knownIds = this.config.readPersistedWorkspaceIdSuperset();
    for (const workspaceId of await this.enumerateAuthoritativeWorkspaceIds()) {
      knownIds.add(workspaceId);
    }
    return [...knownIds];
  }

  /**
   * Evict process-local activity caches for a removed (or removed-then-
   * revived) workspace id. The caches re-bootstrap from disk on next access;
   * an in-flight bootstrap keeps populating its orphaned Set harmlessly.
   */
  private evictWorkspaceActivityCaches(workspaceId: string): void {
    this.workflowRuns.evictWorkflowRunCaches(workspaceId);
    this.bashMonitorActivity.evictSeenWorkspace(workspaceId);
  }

  /**
   * One-time lazy cleanup for pre-existing deployments: drop
   * extensionMetadata.json entries whose workspace no longer exists in
   * config. remove() prunes going forward, but entries that leaked before
   * that hook existed (issue #3959) would otherwise bloat the file — and
   * every serialized rewrite of it — forever. Runs at most once per process
   * from the activity bootstrap path; never a per-read scan.
   */
  private prunedStaleExtensionMetadata = false;
  /**
   * Returns the config-known workspace ids captured during the prune so the
   * first activity bootstrap can reuse them for scoping —
   * getAllWorkspaceMetadata walks every workspace, so avoid repeating that work during
   * latency-sensitive bootstrap. `knownIds` is the FULL raw-plus-normalized
   * union the prune spared from deletion: scoping to anything narrower (the
   * normalized view alone) would drop raw-registered ids the normalized
   * view cannot see (e.g. a project pair shadowed by a duplicate path key),
   * and if the bootstrap's later raw refreshes then failed transiently, the
   * authoritative response would omit a live workspace whose id this READ
   * already loaded successfully — clearing its renderer state with no event
   * to correct it. `enumeratedIds` is what the strict enumeration itself
   * vouched for (see scopeEnumerationIds: only those ids may treat
   * enumeration absence as removal evidence). Null when the prune was
   * skipped or failed.
   */
  private async pruneStaleExtensionMetadataOnce(): Promise<{
    knownIds: Set<string>;
    enumeratedIds: ReadonlySet<string>;
  } | null> {
    if (this.prunedStaleExtensionMetadata) {
      return null;
    }
    // Latch before awaiting so concurrent bootstraps don't queue redundant
    // prunes; a failed attempt is retried on the next process start rather
    // than on every read.
    this.prunedStaleExtensionMetadata = true;
    try {
      let prunedScope: { knownIds: Set<string>; enumeratedIds: ReadonlySet<string> } | null = null;
      const prunedCount = await this.extensionMetadata.pruneMissingWorkspaces(
        async () => {
          // Invoked inside the file's serialized mutation AFTER the file load,
          // reading config fresh from disk (see pruneMissingWorkspaces), so a
          // concurrently created workspace — even in another backend process —
          // cannot lose its just-written entry.
          //
          // Union of two views, both of which throw (aborting the prune, caught
          // below) rather than resolving with a silently lossy id set:
          // - the raw persisted superset covers entries loadConfigOrDefault's
          //   validation/normalization would filter or discard (see
          //   readPersistedWorkspaceIdSuperset), so a live workspace with a
          //   malformed config entry is never treated as removed;
          // - the strict normalized view covers ids produced by in-memory
          //   config migrations that are not yet persisted verbatim.
          // A missing config file resolves as a healthy empty set in both.
          const knownIds = this.config.readPersistedWorkspaceIdSuperset();
          const enumeratedIds = await this.enumerateAuthoritativeWorkspaceIds();
          for (const workspaceId of enumeratedIds) {
            knownIds.add(workspaceId);
          }
          prunedScope = { knownIds, enumeratedIds };
          return knownIds;
        },
        async () => {
          // Mid-prune re-registration recheck. The first callback's strict
          // enumeration walks a session lookup per configured workspace;
          // rerunning it doubles that cost on exactly the stale-heavy
          // deployments this prune exists to fix, while the serialized
          // metadata queue blocks live recency/status writes. The raw id view
          // is complete registration evidence whenever every persisted
          // workspace entry carries its id inline — only id-less legacy
          // entries (whose stable id lives in session metadata.json) can be
          // registered raw-invisibly, so the enumeration is repeated only
          // when such entries exist. Both reads throw on failure, aborting
          // the prune rather than deleting on lossy evidence.
          const evidence = this.config.readPersistedWorkspaceIdEvidence();
          if (!evidence.hasWorkspaceEntriesWithoutIds) {
            return evidence.ids;
          }
          for (const workspaceId of await this.enumerateAuthoritativeWorkspaceIds()) {
            evidence.ids.add(workspaceId);
          }
          return evidence.ids;
        }
      );
      if (prunedCount > 0) {
        log.info(`Pruned ${prunedCount} stale extension metadata entries`);
      }
      return prunedScope;
    } catch (error) {
      log.debug("Failed to prune stale extension metadata entries", { error });
      return null;
    }
  }

  async getActivityList(): Promise<Record<string, WorkspaceActivitySnapshot> | null> {
    try {
      // On the first bootstrap the prune already enumerated the config; reuse
      // that id set instead of paying the per-workspace disk walk twice.
      // Baseline for the post-await cross-process removal revalidation at
      // the end of this method: captured before ANY await (including the
      // first-bootstrap prune, whose enumeration another backend's removal
      // could otherwise outdate before this baseline is read) so ids
      // deregistered from the shared config while this list computes can be
      // told apart from ids the raw scan can never see.
      let initialConfigIds: ReadonlySet<string> | null = null;
      try {
        initialConfigIds = this.config.readPersistedWorkspaceIdSuperset();
      } catch {
        initialConfigIds = null;
      }
      const prefetchedScope = await this.pruneStaleExtensionMetadataOnce();
      // throwOnError: the default load self-heals an unreadable/malformed
      // metadata file into an empty one, which this list would then present
      // as an authoritative "no activity anywhere" answer — the renderer
      // applies that by wiping every cached streaming/status/goal snapshot
      // with no retry (the subscription stays connected). Throwing to the
      // null-returning catch below instead keeps last-known renderer state
      // and lets the bootstrap retry read the real list later.
      const snapshots = await this.extensionMetadata.getAllSnapshots({ throwOnError: true });
      // Scope the list to config-known workspaces. extensionMetadata.json was
      // historically never pruned, so long-lived deployments accumulate stale
      // entries for removed workspaces/sub-agents by the thousands (issue
      // #3959: 13,901 entries / 2.89 MB / ~59 s per bootstrap while the
      // sidebar needed ~246). Stale ids must neither inflate the payload nor
      // trigger the per-id workflow-run bootstrap disk probe below. Known ids
      // WITHOUT a snapshot still flow through the tombstone logic below —
      // scoping only drops ids that are not in config at all.
      let workspaceIds: Set<string>;
      // Whether scoping ended up on the fail-open legacy union (config
      // unreadable): only that availability path may serve a response with
      // the cross-process removal guards disabled.
      let scopedFailOpen = false;
      // Ids the SCOPE's strict enumeration itself vouched for, captured
      // before raw-view additions: the authoritative-removal fallback below
      // may treat mid-list enumeration absence as removal evidence only for
      // these ids — raw-registered ids the normalized view cannot see
      // (invalid project path) are legitimately absent from every
      // enumeration and must not read that absence as removal.
      let scopeEnumerationIds: ReadonlySet<string> | null = null;
      if (prefetchedScope != null) {
        scopeEnumerationIds = prefetchedScope.enumeratedIds;
        // Scope to the FULL known-id union the prune spared (raw +
        // normalized), not the enumeration alone: a raw-registered id the
        // normalized view cannot see was already loaded successfully by the
        // prune's raw read, and relying solely on the refresh below to
        // re-admit it would let a transient refresh failure turn into an
        // authoritative response that omits the live workspace.
        workspaceIds = prefetchedScope.knownIds;
        // The prune enumerated config BEFORE the snapshot read above, so a
        // workspace registered in between would be missing here — and an
        // authoritative list omitting it would clear its live-arrived
        // renderer state with no retry. Admit every id a fresh raw config
        // view now knows, NOT just ids with a persisted snapshot: a
        // concurrently registered workspace with workflow- or bash-monitor-
        // only activity has no extensionMetadata entry, and its on-disk
        // workflow runs are only discovered by the per-id probe below.
        // (Cheap sync read; on failure the prefetched view stands and the
        // miss is a transient one.)
        try {
          const refreshedConfigIds = this.config.readPersistedWorkspaceIdSuperset();
          for (const workspaceId of refreshedConfigIds) {
            workspaceIds.add(workspaceId);
          }
        } catch (error) {
          log.debug("Failed to refresh config ids for first-bootstrap scoping", { error });
        }
      } else {
        try {
          // throwOnError so a corrupted config.json actually reaches the
          // fail-open fallback below instead of silently resolving as the
          // empty default and dropping every live entry from the list.
          workspaceIds = await this.enumerateAuthoritativeWorkspaceIds();
          scopeEnumerationIds = workspaceIds;
        } catch (error) {
          // Fail open: without the config view, stale ids cannot be told apart
          // from live ones, and dropping live entries would strand renderer
          // activity state. Fall back to the legacy unscoped union.
          log.debug("Failed to scope activity list to known workspaces", { error });
          scopedFailOpen = true;
          workspaceIds = new Set(snapshots.keys());
          for (const workspaceId of this.workflowRuns.cachedWorkspaceIds()) {
            workspaceIds.add(workspaceId);
          }
          for (const workspaceId of this.bashMonitorActivity.seenWorkspaceIds()) {
            workspaceIds.add(workspaceId);
          }
          for (const workspaceId of this.workflowRuns.seenWorkspaceIds()) {
            workspaceIds.add(workspaceId);
          }
        }
      }

      // Re-establish the raw baseline when the pre-await read failed: with a
      // null baseline BOTH cross-process removal guards stay disabled while
      // the response is still authoritative — a workspace another backend
      // removes during the probes below would ride back into the renderer
      // with no event to correct it. This retry still precedes every per-id
      // probe await, so it remains a valid "registered at list start"
      // baseline; ids it cannot see flow through the authoritative-identity
      // path instead. If it fails again the config is genuinely unreadable
      // and the fail-open scoping above already chose availability.
      if (initialConfigIds == null) {
        try {
          initialConfigIds = this.config.readPersistedWorkspaceIdSuperset();
        } catch (error) {
          // Authoritative scope but NO raw baseline even on retry: both
          // cross-process removal guards would silently stay disabled on a
          // response the renderer applies as authoritative — a workspace
          // another backend deregisters during the probes below would ride
          // back with no event to correct it. Fail the list instead (null →
          // renderer keeps last-known state and retries). The fail-open
          // scope keeps its availability contract: config is unreadable
          // there by definition, and no baseline exists by design.
          if (!scopedFailOpen) {
            throw error;
          }
          initialConfigIds = null;
        }
      }
      const entries = await Promise.all(
        Array.from(
          workspaceIds,
          async (workspaceId): Promise<readonly [string, WorkspaceActivitySnapshot] | null> => {
            const snapshot = snapshots.get(workspaceId) ?? null;
            // Nonzero-observation signal, NOT cache presence: the probe below
            // installs an empty cache for every scoped id, which would turn
            // every idle config-known workspace into a fabricated recency:0
            // entry on the next list.
            const hadWorkflowActivity = this.workflowRuns.hasSeenWorkflowRuns(workspaceId);
            // Bash-monitor counterpart of the workflow tombstone: a monitor that stopped
            // while the renderer was disconnected (or whose stop emit failed) must still
            // surface a zero-count entry here, otherwise the renderer's last-known
            // "watching" state survives reconnect. The seen-set is used instead of the
            // dedupe map because dedupe entries are dropped around in-flight/failed emits.
            const hadBashMonitorActivityCache = this.bashMonitorActivity.hasSeen(workspaceId);
            const activeWorkflowRunIds =
              await this.workflowRuns.getActiveWorkflowRunIds(workspaceId);
            const activeWorkflowRunCount = activeWorkflowRunIds.size;
            const bashWakeCounts = this.getBashWakeCounts(workspaceId);
            if (hasBashWakes(bashWakeCounts)) {
              // A list-delivered non-zero count is a renderer-visible observation too:
              // remember it so the eventual stop always yields a tombstone entry.
              this.bashMonitorActivity.markSeen(workspaceId);
            }
            // Keep a zero-count tombstone for workspaces whose workflow- or monitor-only
            // activity was cleared while a frontend activity subscription was disconnected.
            if (
              snapshot == null &&
              activeWorkflowRunCount === 0 &&
              !hadWorkflowActivity &&
              !hasBashWakes(bashWakeCounts) &&
              !hadBashMonitorActivityCache
            ) {
              return null;
            }
            return [
              workspaceId,
              // Overlay the optimistic mid-stream goal here too: the renderer
              // bootstraps via this list (the subscription does not replay
              // historical snapshots), and `getAllSnapshots()` returns the
              // still-pre-stream persisted goal. Without this, a reconnect/reload
              // during a mid-stream goal set would seed the UI with the stale
              // goal until the next live emit or goal read.
              mergeBashWakeCounts(
                mergeActiveWorkflowRuns(
                  this.overlayPendingGoal(workspaceId, snapshot),
                  activeWorkflowRunIds
                ),
                bashWakeCounts
              ),
            ] as const;
          }
        )
      );
      // Cross-process counterparts of the in-process tombstone check below:
      // with XUM_ALLOW_MULTIPLE_INSTANCES another backend can remove a
      // workspace while this list computes, invisible to this process's
      // deletedWorkspaceIds. Re-read the (post-prune bounded) metadata file
      // and the raw persisted config id superset once. Best-effort: an
      // unreadable re-read skips its revalidation instead of failing an
      // otherwise complete response.
      let freshSnapshots: ReadonlyMap<string, WorkspaceActivitySnapshot> | null = null;
      try {
        freshSnapshots = await this.extensionMetadata.getAllSnapshots({ throwOnError: true });
      } catch {
        freshSnapshots = null;
      }
      const freshPersistedIds: ReadonlySet<string> | null =
        freshSnapshots != null ? new Set(freshSnapshots.keys()) : null;
      // Tombstones the registration evidence below may legitimately clear:
      // only ones that already exist HERE, before the evidence is captured
      // (the raw superset read is synchronous with this snapshot, and the
      // authoritative enumeration runs later still). A same-process removal
      // landing during the enumeration await publishes its tombstone after
      // the evidence reads began — stale evidence still showing the id
      // registered must not clear that fresh tombstone, or the pre-removal
      // snapshot rides back into the renderer and late producers persist the
      // entry again. Such a tombstone stays clearable by the NEXT list's
      // fresh evidence if the id really is re-registered.
      const clearableTombstoneIds = this.extensionMetadata.getTombstonedIds();
      let freshConfigIds: ReadonlySet<string> | null = null;
      // Whether the fresh raw view is COMPLETE registration evidence: id-less
      // legacy entries register raw-invisibly (their stable id lives in
      // session metadata.json), so their presence — or an unreadable raw
      // view — forces the authoritative enumeration below for admission and
      // removal decisions the raw comparison cannot make.
      let freshConfigHasRawInvisibleEntries = false;
      try {
        const evidence = this.config.readPersistedWorkspaceIdEvidence();
        freshConfigIds = evidence.ids;
        freshConfigHasRawInvisibleEntries = evidence.hasWorkspaceEntriesWithoutIds;
      } catch {
        freshConfigIds = null;
        freshConfigHasRawInvisibleEntries = true;
      }
      // Like-for-like raw-superset comparison only: an id that WAS persisted
      // in config before the awaits and is gone from the fresh raw view was
      // verifiably deregistered. Ids the raw scan cannot see (legacy entries
      // whose stable id lives in a session metadata.json, in-memory migration
      // ids) never appear in either view — dropping them on a cheap fresh
      // view would misclassify identity-lookup gaps as removals, so they are
      // revalidated through the authoritative identity path below instead.
      // Skipped when either superset read fails.
      const isRemovedFromConfig = (workspaceId: string): boolean =>
        initialConfigIds != null &&
        freshConfigIds != null &&
        initialConfigIds.has(workspaceId) &&
        !freshConfigIds.has(workspaceId);
      // Raw-invisible ids (legacy stable ids resolved from session
      // metadata.json during enumeration) need their own removal
      // revalidation: the raw baseline can never contain them, so the
      // comparison above is blind to their cross-process removal — a
      // snapshotless (workflow/bash-monitor-only) legacy entry removed
      // mid-list would otherwise ride the delayed authoritative response
      // back into the renderer. Revalidate against ONE fresh authoritative
      // enumeration (per-id findWorkspace lookups would re-read and scan the
      // whole config per entry — O(n²) on legacy-heavy first bootstraps,
      // recreating the very stall this scoping removes): a verified "not
      // registered" drops the entry, while an unknowable identity anywhere
      // (unreadable/id-less metadata.json throws in strict mode) skips the
      // recheck and conservatively retains every raw-invisible id. Computed
      // only when a retained entry is actually missing from the raw
      // baseline (or a raw-invisible late snapshot needs admission below),
      // so modern deployments (every workspace id persisted in config)
      // never pay the extra walk.
      // Second trigger: a fresh-snapshot id outside the per-id scope that
      // the raw view cannot vouch for. It is either a raw-invisible legacy
      // id a downgraded backend registered mid-list — which the merge below
      // must ADMIT, and only the authoritative enumeration can prove
      // registered — or noise the merge must keep excluding; either way the
      // enumeration is the only view that can tell.
      const hasRawInvisibleLateSnapshotId =
        freshSnapshots != null &&
        Array.from(freshSnapshots.keys()).some(
          (workspaceId) =>
            !workspaceIds.has(workspaceId) && !(freshConfigIds?.has(workspaceId) ?? false)
        );
      let authoritativeIds: ReadonlySet<string> | null = null;
      if (
        initialConfigIds != null &&
        (entries.some((entry) => entry != null && !initialConfigIds.has(entry[0])) ||
          hasRawInvisibleLateSnapshotId ||
          // Third trigger: id-less legacy entries exist, so a downgraded
          // backend may have registered a raw-invisible workspace with
          // workflow-only activity (no snapshot) mid-list — only the
          // enumeration can discover it for the merge admission below.
          // Modern deployments (every id inline) never pay this walk.
          freshConfigHasRawInvisibleEntries)
      ) {
        try {
          authoritativeIds = await this.enumerateAuthoritativeWorkspaceIds();
        } catch (error) {
          log.debug("Failed to enumerate authoritative ids for removal revalidation", { error });
          authoritativeIds = null;
        }
        // The enumeration awaited disk: refresh the raw view so the
        // like-for-like removal comparison below never compares two
        // pre-removal reads. An inline-id workspace removed by another
        // backend DURING the enumeration is invisible to the pre-await
        // freshConfigIds (and deliberately exempt from the authoritative
        // check, which skips ids present in the initial baseline), so its
        // stale entry would otherwise pass the retained-entry filter with no
        // cross-process event to correct it. Fresher raw evidence is
        // strictly better for every downstream consumer; the tombstone-clear
        // eligibility snapshot was captured before ALL evidence reads, so
        // ordering stays sound.
        try {
          const refreshedEvidence = this.config.readPersistedWorkspaceIdEvidence();
          freshConfigIds = refreshedEvidence.ids;
          freshConfigHasRawInvisibleEntries = refreshedEvidence.hasWorkspaceEntriesWithoutIds;
        } catch {
          freshConfigIds = null;
          freshConfigHasRawInvisibleEntries = true;
        }
        if (freshConfigHasRawInvisibleEntries) {
          // The refresh postdates the enumeration and reveals id-less
          // entries, so the enumeration's DENIALS may already be stale: an
          // id removed before the enumeration can have been re-registered
          // id-less (with fresh cross-process activity) in the gap, and
          // trusting the stale denial would drop the revived workspace and
          // tombstone it. Re-enumerate ONCE so the enumeration-backed
          // removal arms use the freshest capable view; a revival landing
          // after this last read is the contract's out-of-scope window
          // (the next list's evidence clears any republished tombstone).
          // The raw view deliberately stays at its pre-re-enumeration
          // read: staleness there errs toward retention (an id present in
          // the older view is kept), never toward a wrong drop. On failure
          // fall back to retention, not the stale denial set.
          try {
            authoritativeIds = await this.enumerateAuthoritativeWorkspaceIds();
          } catch (error) {
            log.debug("Failed to re-enumerate authoritative ids after raw refresh", { error });
            authoritativeIds = null;
          }
        }
      }
      const isRemovedPerAuthoritativeIdentity = (workspaceId: string): boolean =>
        (initialConfigIds != null &&
          !initialConfigIds.has(workspaceId) &&
          // An id visible in the FRESH raw view is verifiably registered
          // regardless of what the (possibly earlier) authoritative
          // enumeration saw — e.g. a workspace registered after that
          // enumeration ran must not read as removed.
          !(freshConfigIds?.has(workspaceId) ?? false) &&
          authoritativeIds != null &&
          !authoritativeIds.has(workspaceId)) ||
        // Raw view unavailable (initial evidence read or post-enumeration
        // refresh failed): the mid-list authoritative enumeration is the
        // only usable post-removal view — without this arm an inline-id
        // workspace removed during that enumeration would ride the
        // authoritative response with every raw guard disabled and no
        // cross-process event to repair the renderer. Confined to ids the
        // scope enumeration itself vouched for (see scopeEnumerationIds).
        (freshConfigIds == null &&
          authoritativeIds != null &&
          (scopeEnumerationIds?.has(workspaceId) ?? false) &&
          !authoritativeIds.has(workspaceId));
      // Raw-visible→raw-invisible is verifiable removal only while the
      // fresh raw view is COMPLETE registration evidence. With id-less
      // legacy entries present, the id may have been removed and
      // RE-REGISTERED by a downgraded backend as an id-less entry during
      // the awaits (raw-invisible from then on) — the raw comparison alone
      // would drop the revived workspace and republish the very tombstone
      // the authoritative evidence just cleared, suppressing its activity
      // again. In that case the authoritative enumeration (which resolves
      // id-less identities, and is attempted whenever id-less entries
      // exist — see the third trigger above) must DENY the id before the
      // transition counts as removal; an affirmation or a failed
      // enumeration retains the entry (keeping a stale entry briefly is
      // recoverable, wrongly suppressing a live workspace is not). The
      // enumeration consulted here postdates the raw refresh whenever that
      // refresh reports id-less entries (see the re-enumeration above), so
      // a stale pre-refresh denial can never veto a revived id; a revival
      // landing after that last enumeration is the contract's out-of-scope
      // window — the next list's initial baseline no longer contains the
      // id, so the raw arm cannot re-fire and its fresh evidence clears
      // the republished tombstone.
      const isVerifiablyRemovedFromRawConfig = (workspaceId: string): boolean =>
        isRemovedFromConfig(workspaceId) &&
        (!freshConfigHasRawInvisibleEntries ||
          (authoritativeIds != null && !authoritativeIds.has(workspaceId)));
      // Tombstones are process-local removal knowledge; the shared config is
      // the authority. A downgraded concurrent backend can legitimately
      // re-register a deterministic legacy id this process pruned earlier —
      // observing the id in a FRESH config-derived view (raw superset or the
      // strict authoritative enumeration above; never snapshot/cache keys,
      // which do not prove registration) makes the tombstone stale, so its
      // write suppression and list filtering must end. Cleared before the
      // revalidation filter below so a re-registered id's entry survives.
      if (freshConfigIds != null || authoritativeIds != null) {
        const registeredIds = new Set<string>();
        for (const workspaceId of freshConfigIds ?? []) {
          registeredIds.add(workspaceId);
        }
        for (const workspaceId of authoritativeIds ?? []) {
          registeredIds.add(workspaceId);
        }
        this.extensionMetadata.clearTombstonesForRegisteredIds(
          registeredIds,
          clearableTombstoneIds
        );
      }
      const activityById = Object.fromEntries(
        entries.filter((entry): entry is readonly [string, WorkspaceActivitySnapshot] => {
          if (entry == null) {
            return false;
          }
          const workspaceId = entry[0];
          // Revalidate after the per-workspace awaits above: a workspace
          // removed while this list was computing would otherwise ride the
          // delayed response past emitWorkspaceActivity's tombstone
          // suppression — a renderer that already processed the removal
          // event would re-insert the deleted id until the next reconnect.
          if (this.extensionMetadata.isWorkspaceDeleted(workspaceId)) {
            return false;
          }
          const foreignRemoved =
            // Persisted snapshot vanished from the shared file mid-list.
            // Metadata keys normally only disappear through removal, but
            // NOT always: a deterministically corrupt file self-heals into
            // a valid (possibly EMPTY) one on the strict re-read, so a
            // mid-list quarantine makes every earlier key vanish while the
            // workspaces stay registered. Disappearance therefore counts as
            // removal evidence only when a fresh config-derived view
            // CAPABLE of seeing the id corroborates the deregistration:
            // raw-visible ids need the fresh raw view to deny them,
            // raw-invisible (legacy) ids the authoritative enumeration.
            // With neither view available the entry is retained — keeping a
            // stale entry briefly is recoverable, wiping live renderer
            // state on a corruption reset is not. Entries that never had a
            // persisted snapshot are covered by the config check.
            (freshPersistedIds != null &&
              snapshots.has(workspaceId) &&
              !freshPersistedIds.has(workspaceId) &&
              !(authoritativeIds?.has(workspaceId) ?? false) &&
              ((initialConfigIds?.has(workspaceId) ?? false) ||
              (freshConfigIds?.has(workspaceId) ?? false)
                ? freshConfigIds != null && !freshConfigIds.has(workspaceId)
                : authoritativeIds != null)) ||
            // Deregistered from the shared config mid-list — also covers
            // workflow/bash-monitor-only entries with no persisted snapshot.
            isVerifiablyRemovedFromRawConfig(workspaceId) ||
            // Raw-invisible (legacy stable) ids: authoritative-lookup
            // counterpart of the raw-superset comparison above.
            isRemovedPerAuthoritativeIdentity(workspaceId);
          if (foreignRemoved) {
            // A cross-process removal publishes no local tombstone, so the
            // tombstone-cleared eviction listener never fires for it. Stale
            // workflow-run/monitor caches would then survive the removal —
            // and if a downgraded backend re-registers the same
            // deterministic legacy id later, getActiveWorkflowRunIds would
            // serve the REMOVED incarnation's cached runs as ghost activity
            // instead of probing the recreated session.
            this.evictWorkspaceActivityCaches(workspaceId);
            // Eviction alone cannot stop a LATE local producer (workflow-run
            // or bash-monitor completion) from repopulating the caches and
            // re-emitting the removed incarnation's activity right after
            // this authoritative response dropped it — publish a local
            // tombstone so emits and writes stay suppressed until fresh
            // config evidence proves a revival.
            this.extensionMetadata.suppressForeignRemoval(workspaceId);
            return false;
          }
          return true;
        })
      );
      // Addition-side counterpart of the fresh re-read: another backend can
      // register a workspace AND persist its first activity after this
      // process's initial snapshot read. The refreshed config admits the id
      // into scope, but its per-id computation saw a null snapshot (and no
      // local workflow/monitor caches, which are process-local), so the
      // entry was omitted — and the activity subscription cannot heal that
      // (it is backed by this process's EventEmitter, so cross-process
      // writes produce no delta). Merge in-scope additions from the fresh
      // re-read, subject to the same removal guards as retained entries.
      // NOT gated on the snapshot re-read succeeding: config-proven late ids
      // (workflow-only registrations) must be probed even when the metadata
      // re-read transiently failed — the method still returns an
      // authoritative (non-null) response in that case, and the
      // process-local subscription can never supply the foreign workflow
      // event, so skipping the probe would hide that activity until
      // reconnect. Snapshot-derived candidates and snapshot guards simply
      // degrade to the views that ARE available.
      {
        // Merge scope: the (possibly stale) per-id scope PLUS fresh-snapshot
        // ids a fresh config-derived view proves registered — a workspace
        // registered and written between the scope reads and the fresh
        // re-read is in both fresh views but in neither stale one. Raw-
        // invisible ids (legacy stable ids resolved from session
        // metadata.json) can never appear in the raw view, so they are
        // admitted through the authoritative enumeration instead — without
        // that, a legacy workspace registered by a downgraded backend
        // mid-list would stay absent until reconnect (the process-local
        // subscription cannot deliver the cross-process snapshot).
        const mergeCandidateIds = new Set(workspaceIds);
        for (const workspaceId of freshSnapshots?.keys() ?? []) {
          if (
            (freshConfigIds?.has(workspaceId) ?? false) ||
            (authoritativeIds?.has(workspaceId) ?? false)
          ) {
            mergeCandidateIds.add(workspaceId);
          }
        }
        // Workflow-only late registrations: a workspace registered after the
        // scope reads can have active workflow runs but no metadata snapshot
        // at all, so admission cannot come from fresh-snapshot keys alone —
        // every fresh config-derived id outside the stale per-id scope is a
        // candidate. The authoritative enumeration contributes the ids the
        // raw view can never carry (id-less legacy registrations by a
        // downgraded backend). Ids with neither a snapshot nor live activity
        // cost one workflow probe and are dropped by the emptiness check
        // below.
        for (const lateIdSource of [freshConfigIds, authoritativeIds]) {
          for (const workspaceId of lateIdSource ?? []) {
            if (!workspaceIds.has(workspaceId)) {
              mergeCandidateIds.add(workspaceId);
            }
          }
        }
        // Workflow-run bootstrap for candidates the per-id loop never saw:
        // their on-disk active runs are not in the process-local cache, and
        // a cached-only merge would omit activeWorkflowRunCount for exactly
        // the cross-process registrations this merge exists to bootstrap.
        // Probed BEFORE the final guard views below so no await separates
        // guard evaluation from insertion (ids the per-id loop already
        // probed resolve synchronously from the shared cached Set).
        const probedWorkflowRunIds = new Map<string, ReadonlySet<string>>();
        for (const workspaceId of mergeCandidateIds) {
          if (
            workspaceId in activityById ||
            // In-scope ids without a late snapshot were fully decided by the
            // per-id loop (probe + zero-tombstone logic); re-probing them
            // would only trigger the final re-reads below on every list.
            (workspaceIds.has(workspaceId) && !(freshSnapshots?.has(workspaceId) ?? false))
          ) {
            continue;
          }
          probedWorkflowRunIds.set(
            workspaceId,
            await this.workflowRuns.getActiveWorkflowRunIds(workspaceId)
          );
        }
        const isRawInvisible = (workspaceId: string): boolean =>
          !(initialConfigIds?.has(workspaceId) ?? false) &&
          !(freshConfigIds?.has(workspaceId) ?? false);
        // The final revalidation must ALSO run when a retained entry is
        // raw-invisible even with zero late candidates: the mid-list
        // authoritative enumeration can observe a legacy stable id right
        // before another backend deregisters it and deletes its metadata
        // later in the same await. Every view the retained filter used
        // (pre-enumeration freshSnapshots, raw scans blind to stable ids,
        // the stale enumeration itself) then still shows the workspace, and
        // with no candidates to probe nothing else would re-read — the
        // deleted workspace would ride every authoritative response
        // indefinitely because cross-process removals emit no local event.
        // Modern deployments (all ids raw-visible) never pay this path.
        if (probedWorkflowRunIds.size > 0 || Object.keys(activityById).some(isRawInvisible)) {
          // Final post-probe views: the probes awaited disk, so a removal
          // landing during them is invisible to every view captured above —
          // inserting on those alone would ride the deleted id back into the
          // renderer. Re-read the (post-prune bounded) metadata file and the
          // raw config superset once more, then evaluate every guard with no
          // awaits before insertion. A removed workspace's metadata key is
          // deleted on removal, so the snapshot re-read also covers legacy
          // ids the raw view cannot see; same-process removals are covered
          // by the tombstone check. Best-effort like the other fresh
          // re-reads: an unreadable view falls back to the pre-probe one.
          let finalSnapshots: ReadonlyMap<string, WorkspaceActivitySnapshot> | null = null;
          try {
            finalSnapshots = await this.extensionMetadata.getAllSnapshots({ throwOnError: true });
          } catch {
            finalSnapshots = null;
          }
          // Post-probe authoritative recheck, only when a probed candidate is
          // raw-invisible (in no raw view): the raw deregistration guard
          // below is blind to a legacy workspace removed during the probes,
          // and in the normal gap between config deregistration and metadata
          // cleanup its snapshot still exists — the pre-probe authoritative
          // set is the view that ADMITTED it, so only a fresh enumeration
          // can prove the removal. Modern deployments never pay this walk.
          let finalAuthoritativeIds: ReadonlySet<string> | null = null;
          let finalConfigIds: ReadonlySet<string> | null = null;
          // Completeness of the final raw view, mirroring the mid-list
          // fresh read: id-less legacy entries make raw denial insufficient
          // removal evidence (see isVerifiablyRemovedFromRawConfig).
          let finalConfigHasRawInvisibleEntries = false;
          try {
            const finalEvidence = this.config.readPersistedWorkspaceIdEvidence();
            finalConfigIds = finalEvidence.ids;
            finalConfigHasRawInvisibleEntries = finalEvidence.hasWorkspaceEntriesWithoutIds;
          } catch {
            finalConfigIds = null;
            finalConfigHasRawInvisibleEntries = true;
          }
          if (
            Array.from(probedWorkflowRunIds.keys()).some(isRawInvisible) ||
            // Retained entries are re-filtered with the final views below
            // (they were admitted before the probes awaited), and a
            // raw-invisible retained id's removal is provable only through
            // the same fresh enumeration.
            Object.keys(activityById).some(isRawInvisible) ||
            // A transiently unreadable post-probe raw view would otherwise
            // disable the raw deregistration guards below entirely: an
            // inline-id workspace deregistered during the probes (its
            // metadata key not yet cleaned up) would ride the response with
            // no cross-process event to repair it. The enumeration
            // substitutes as removal evidence for ids the scope enumeration
            // vouched for.
            finalConfigIds == null ||
            // Id-less legacy entries in the final raw view: a raw-visible
            // id deregistered during the probes is indistinguishable from
            // one removed-and-revived as an id-less entry by a downgraded
            // backend, so the raw deregistration guards below need the
            // enumeration to tell them apart (same rule as the mid-list
            // isVerifiablyRemovedFromRawConfig). Modern deployments (every
            // id inline) never pay this walk.
            finalConfigHasRawInvisibleEntries
          ) {
            try {
              finalAuthoritativeIds = await this.enumerateAuthoritativeWorkspaceIds();
            } catch (error) {
              log.debug("Failed to re-enumerate authoritative ids after workflow probes", {
                error,
              });
              finalAuthoritativeIds = null;
            }
            // The enumeration is itself an await: a raw-invisible legacy
            // workspace can be admitted by it and then removed (metadata
            // key deleted) before it finishes — invisible to the snapshot
            // view captured before it and to every raw view. Re-read the
            // snapshot evidence after the enumeration so the vanish guard
            // sees the removal; on failure keep the pre-enumeration view
            // (still a post-probe view).
            try {
              finalSnapshots = await this.extensionMetadata.getAllSnapshots({
                throwOnError: true,
              });
            } catch {
              // Keep the pre-enumeration re-read (possibly null).
            }
            // Re-read the raw view after the awaits above so the raw
            // deregistration guards see the freshest possible view; on a
            // repeat failure keep the earlier successful read (still a
            // valid post-probe view) rather than degrading to null.
            try {
              const refreshedFinalEvidence = this.config.readPersistedWorkspaceIdEvidence();
              finalConfigIds = refreshedFinalEvidence.ids;
              finalConfigHasRawInvisibleEntries =
                refreshedFinalEvidence.hasWorkspaceEntriesWithoutIds;
            } catch {
              // Keep the pre-enumeration read (possibly null).
            }
            if (finalConfigHasRawInvisibleEntries) {
              // Same staleness rule as the mid-list re-enumeration: the
              // refresh revealed id-less entries, so the enumeration's
              // denials may predate an id-less re-registration — the
              // enumeration-backed drops below must use the freshest
              // capable view (a revival after this last read is the
              // contract's out-of-scope window). The raw and snapshot
              // views deliberately stay at their earlier reads: their
              // staleness errs toward retention, never a wrong drop. On
              // failure retain rather than trust the stale denial set.
              try {
                finalAuthoritativeIds = await this.enumerateAuthoritativeWorkspaceIds();
              } catch (error) {
                log.debug("Failed to re-enumerate authoritative ids after final raw refresh", {
                  error,
                });
                finalAuthoritativeIds = null;
              }
            }
          }
          // The retained-entry filter above ran BEFORE the workflow probes,
          // so a removal landing during those awaits is invisible to every
          // view it used — the removed workspace would ride the response
          // back into the renderer with no cross-process event to correct
          // it. Re-apply the removal guards to retained entries with the
          // post-probe views (final filtering must follow the last await).
          // Removal guards only: zero-count tombstone entries legitimately
          // have no snapshot and no live counts, so the probed candidates'
          // emptiness check must not run here.
          for (const workspaceId of Object.keys(activityById)) {
            const foreignRemoved =
              // Persisted snapshot vanished during the probes — also covers
              // legacy ids the raw views cannot see. Corroborated like the
              // mid-list filter's vanish arm: a strict re-read self-heals
              // deterministic corruption into a valid (possibly EMPTY)
              // file, so disappearance alone is not removal evidence — a
              // post-probe config-derived view capable of seeing the id
              // must also deny it.
              (finalSnapshots != null &&
                (snapshots.has(workspaceId) || (freshSnapshots?.has(workspaceId) ?? false)) &&
                !finalSnapshots.has(workspaceId) &&
                !(finalConfigIds?.has(workspaceId) ?? false) &&
                !(finalAuthoritativeIds?.has(workspaceId) ?? false) &&
                (isRawInvisible(workspaceId)
                  ? finalAuthoritativeIds != null
                  : finalConfigIds != null)) ||
              // Verifiably deregistered from the raw config during the
              // probes: visible in an earlier raw view, gone from the
              // post-probe one. With id-less entries in the final raw view
              // the id may instead have been removed-and-revived id-less,
              // so the final enumeration must deny it (same completeness
              // rule as isVerifiablyRemovedFromRawConfig).
              (finalConfigIds != null &&
                !finalConfigIds.has(workspaceId) &&
                ((initialConfigIds?.has(workspaceId) ?? false) ||
                  (freshConfigIds?.has(workspaceId) ?? false)) &&
                (!finalConfigHasRawInvisibleEntries ||
                  (finalAuthoritativeIds != null && !finalAuthoritativeIds.has(workspaceId)))) ||
              // Raw-invisible retained ids: post-probe authoritative
              // counterpart of the raw guard above.
              (isRawInvisible(workspaceId) &&
                !(finalConfigIds?.has(workspaceId) ?? false) &&
                finalAuthoritativeIds != null &&
                !finalAuthoritativeIds.has(workspaceId)) ||
              // Raw view unreadable post-probe: the fallback enumeration
              // substitutes as removal evidence, but only for ids the scope
              // enumeration itself vouched for — raw-only ids are
              // enumeration-invisible by design and stay retained on
              // transient read failures.
              (finalConfigIds == null &&
                finalAuthoritativeIds != null &&
                (scopeEnumerationIds?.has(workspaceId) ?? false) &&
                !finalAuthoritativeIds.has(workspaceId));
            if (foreignRemoved) {
              // Cross-process removals publish no local tombstone, so the
              // tombstone-cleared eviction listener never fires — see the
              // mid-list filter above (including the late-producer
              // suppression rationale).
              this.evictWorkspaceActivityCaches(workspaceId);
              this.extensionMetadata.suppressForeignRemoval(workspaceId);
              delete activityById[workspaceId];
            } else if (this.extensionMetadata.isWorkspaceDeleted(workspaceId)) {
              delete activityById[workspaceId];
            }
          }
          for (const [workspaceId, activeWorkflowRunIds] of probedWorkflowRunIds) {
            // Freshest available view, degrading to the INITIAL read: a raw-
            // registered id outside the normalized scope (e.g. invalid
            // project path) is admitted here, and when both re-reads failed
            // transiently its already-loaded initial snapshot must still
            // supply goal/status/recency — omitting it from an authoritative
            // response would clear that renderer state with no repair event.
            const lateSnapshot =
              finalSnapshots != null
                ? (finalSnapshots.get(workspaceId) ?? null)
                : freshSnapshots != null
                  ? (freshSnapshots.get(workspaceId) ?? null)
                  : (snapshots.get(workspaceId) ?? null);
            const lateForeignRemoved =
              isVerifiablyRemovedFromRawConfig(workspaceId) ||
              isRemovedPerAuthoritativeIdentity(workspaceId) ||
              // Persisted snapshot vanished during the probes — also covers
              // legacy ids the raw views cannot see. Same corruption-reset
              // corroboration as the retained-entry vanish arms: a
              // self-healed (possibly empty) re-read is not removal
              // evidence on its own.
              (finalSnapshots != null &&
                (freshSnapshots?.has(workspaceId) ?? false) &&
                !finalSnapshots.has(workspaceId) &&
                !(finalConfigIds?.has(workspaceId) ?? false) &&
                !(finalAuthoritativeIds?.has(workspaceId) ?? false) &&
                (isRawInvisible(workspaceId)
                  ? finalAuthoritativeIds != null
                  : finalConfigIds != null)) ||
              // Verifiably deregistered from the raw config during the
              // probes: the id was visible in an EARLIER raw view — the
              // initial baseline or the fresh re-read that admitted it (a
              // late registration is absent from the initial baseline by
              // definition) — and is gone from the post-probe view. During
              // the normal gap between config deregistration and metadata
              // cleanup the snapshot still exists, so the vanish check
              // above cannot catch this. Same raw-view completeness rule as
              // the retained-entry arm: with id-less entries present the
              // final enumeration must deny a possibly-revived id.
              (finalConfigIds != null &&
                !finalConfigIds.has(workspaceId) &&
                ((initialConfigIds?.has(workspaceId) ?? false) ||
                  (freshConfigIds?.has(workspaceId) ?? false)) &&
                (!finalConfigHasRawInvisibleEntries ||
                  (finalAuthoritativeIds != null && !finalAuthoritativeIds.has(workspaceId)))) ||
              // Raw-invisible candidates: post-probe authoritative
              // counterpart of the raw guard above — a legacy workspace
              // deregistered during the probes is invisible to every raw
              // view, and its snapshot may outlive the deregistration.
              (!(initialConfigIds?.has(workspaceId) ?? false) &&
                !(freshConfigIds?.has(workspaceId) ?? false) &&
                !(finalConfigIds?.has(workspaceId) ?? false) &&
                finalAuthoritativeIds != null &&
                !finalAuthoritativeIds.has(workspaceId)) ||
              // Raw view unreadable post-probe: same enumeration fallback
              // as the retained-entry filter, scoped to ids the scope
              // enumeration vouched for (raw-only ids stay admitted on
              // transient read failures — see lateSnapshot above).
              (finalConfigIds == null &&
                finalAuthoritativeIds != null &&
                (scopeEnumerationIds?.has(workspaceId) ?? false) &&
                !finalAuthoritativeIds.has(workspaceId));
            if (lateForeignRemoved) {
              // Same cross-process eviction + late-producer suppression
              // rationale as the mid-list filter: no local tombstone means
              // no listener-driven eviction, and the probes above may have
              // installed caches for the removed incarnation.
              this.evictWorkspaceActivityCaches(workspaceId);
              this.extensionMetadata.suppressForeignRemoval(workspaceId);
              continue;
            }
            if (
              // Nothing to contribute: no persisted snapshot and no live
              // counts (a workflow-only candidate legitimately has no
              // snapshot, so its absence alone is not removal evidence) —
              // never removal proof, so no cache eviction.
              (lateSnapshot == null &&
                activeWorkflowRunIds.size === 0 &&
                !hasBashWakes(this.getBashWakeCounts(workspaceId))) ||
              this.extensionMetadata.isWorkspaceDeleted(workspaceId)
            ) {
              continue;
            }
            // Same overlay path emitWorkspaceActivity uses.
            const merged = this.mergeCurrentBashWakeCounts(
              workspaceId,
              mergeActiveWorkflowRuns(
                this.overlayPendingGoal(workspaceId, lateSnapshot),
                activeWorkflowRunIds
              )
            );
            if (merged != null) {
              activityById[workspaceId] = merged;
            }
          }
        }
      }
      // LAST step, no awaits below: converge every scoped row on the live workflow-run cache.
      // Rows were built from a per-id copy of the Set inside Promise.all, and the archived
      // read path resolves a DETACHED empty Set (installing one per idle archived workspace
      // is the memory cost this list avoids). A workflow event landing during the awaits
      // above installs or mutates the shared Set after that copy was taken, and an
      // authoritative response built from the copy would clear the run the event just
      // delivered to the renderer. Removed ids cannot re-enter: eviction deletes their
      // cache entry and the local tombstone is re-checked.
      for (const workspaceId of new Set([...workspaceIds, ...Object.keys(activityById)])) {
        const installed = this.workflowRuns.installedActiveWorkflowRunIds(workspaceId);
        if (installed == null) continue;
        const row = activityById[workspaceId];
        if (row != null) {
          activityById[workspaceId] = mergeActiveWorkflowRuns(row, installed);
          continue;
        }
        if (
          installed.size === 0 ||
          !workspaceIds.has(workspaceId) ||
          this.extensionMetadata.isWorkspaceDeleted(workspaceId)
        ) {
          continue;
        }
        const merged = this.mergeCurrentBashWakeCounts(
          workspaceId,
          mergeActiveWorkflowRuns(
            this.overlayPendingGoal(workspaceId, snapshots.get(workspaceId) ?? null),
            installed
          )
        );
        if (merged != null) {
          activityById[workspaceId] = merged;
        }
      }
      return activityById;
    } catch (error) {
      log.error("Failed to list activity:", error);
      // null (not {}) so the renderer can tell a read failure from a legitimately
      // idle deployment — with scoping, {} is a valid authoritative answer (no
      // known workspace has activity) that the renderer must apply to clear
      // stale entries after a disconnected removal. On null the renderer keeps
      // last-known state and retries in the background.
      return null;
    }
  }
  async getChatHistory(workspaceId: string): Promise<MuxMessage[]> {
    try {
      // Only return messages from the latest compaction boundary onward.
      // Pre-boundary messages are summarized in the boundary marker.
      // TODO: allow users to opt in to viewing full pre-boundary history.
      const history = await this.historyService.getHistoryFromLatestBoundary(workspaceId);
      return history.success ? history.data : [];
    } catch (error) {
      log.error("Failed to get chat history:", error);
      return [];
    }
  }

  /** Full history is required because compaction removes older prompts from replay. */
  async getLastUserPrompt(
    workspaceId: string
  ): Promise<{ text: string; messageId: string } | null> {
    assert(
      typeof workspaceId === "string" && workspaceId.trim().length > 0,
      "workspaceId is required"
    );

    let found: { text: string; messageId: string } | null = null;
    const result = await this.historyService.iterateFullHistory(
      workspaceId,
      "backward",
      (chunk) => {
        // Each backward chunk is newest-first; reversing it can return an older prompt.
        for (const message of chunk) {
          if (message.role !== "user" || message.metadata?.synthetic === true) {
            continue;
          }
          const text = extractUserPromptText(message);
          if (text.length > 0) {
            found = { text, messageId: message.id };
            return false;
          }
        }
      }
    );

    if (!result.success) {
      log.warn("workspace.history.lastUserPrompt: failed to read history", {
        workspaceId,
        error: result.error,
      });
      return null;
    }

    return found;
  }

  /**
   * getHistoryLoadMore with the side-log records of the page's bash-only rows, so the bash cards
   * an older page loads show the files their `xum tool attach_file` calls attached. A page with no
   * bash-only row reads
   * no side log; an unreadable side log gives the page without records.
   */
  async getHistoryLoadMoreWithBridgeCalls(
    workspaceId: string,
    cursor: WorkspaceHistoryLoadMoreCursor | null | undefined,
    options?: { windowed?: boolean }
  ): Promise<WorkspaceHistoryLoadMoreResult> {
    const page = await this.getHistoryLoadMore(workspaceId, cursor, options);
    const bashOnlyRows = new Set(
      page.messages.flatMap((row) =>
        row.type === "message" && row.metadata?.toolMode === "bashOnly" ? [row.id] : []
      )
    );
    if (bashOnlyRows.size === 0) return page;
    const records = await readBridgeCalls(path.join(this.config.sessionsDir, workspaceId)).catch(
      (error: unknown) => {
        log.warn("workspace.history.loadMore: could not read the xum tool side log", {
          workspaceId,
          error: getErrorMessage(error),
        });
        return [];
      }
    );
    const bridgeCalls = records.filter((record) => bashOnlyRows.has(record.messageId));
    return bridgeCalls.length === 0 ? page : { ...page, bridgeCalls };
  }

  async getHistoryLoadMore(
    workspaceId: string,
    cursor: WorkspaceHistoryLoadMoreCursor | null | undefined,
    options?: { windowed?: boolean }
  ): Promise<WorkspaceHistoryLoadMoreResult> {
    assert(
      typeof workspaceId === "string" && workspaceId.trim().length > 0,
      "workspaceId is required"
    );

    if (cursor !== null && cursor !== undefined) {
      assert(
        isNonNegativeInteger(cursor.beforeHistorySequence),
        "cursor.beforeHistorySequence must be a non-negative integer"
      );
      assert(
        cursor.beforeMessageId === null ||
          cursor.beforeMessageId === undefined ||
          typeof cursor.beforeMessageId === "string",
        "cursor.beforeMessageId must be a string, null, or undefined"
      );
      if (typeof cursor.beforeMessageId === "string") {
        assert(
          cursor.beforeMessageId.trim().length > 0,
          "cursor.beforeMessageId must be non-empty when provided"
        );
      }
    }

    const emptyResult: WorkspaceHistoryLoadMoreResult = {
      messages: [],
      nextCursor: null,
      hasOlder: false,
    };

    // A failed read is reported as a failure, never as an empty page with `hasOlder: false`:
    // the client treats that shape as authoritative exhaustion (edit-conflict recovery would
    // report the edited row gone while it still sits on disk), whereas a rejection keeps its
    // pagination cursor so the page can be retried.
    try {
      let beforeHistorySequence: number | undefined = cursor?.beforeHistorySequence;

      if (beforeHistorySequence === undefined) {
        // Initial load-more request (no cursor) should page one epoch older than startup replay.
        const latestBoundaryResult =
          await this.historyService.getHistoryFromLatestBoundary(workspaceId);
        if (!latestBoundaryResult.success) {
          throw new Error(
            `workspace.history.loadMore: failed to read latest boundary: ${latestBoundaryResult.error}`
          );
        }

        const oldestFromLatestBoundary = getOldestSequencedMessage(latestBoundaryResult.data);
        if (!oldestFromLatestBoundary) {
          return emptyResult;
        }

        beforeHistorySequence = oldestFromLatestBoundary.historySequence;
      }

      assert(
        isNonNegativeInteger(beforeHistorySequence),
        "resolved beforeHistorySequence must be a non-negative integer"
      );

      // A windowed client (#4961) pages inside the active epoch: a bounded page right before its
      // oldest row (contract at readProviderHistoryPage). "before-epoch" continues below with
      // today's older-epoch pages; "not-pageable" tells the client to do a full replay.
      if (options?.windowed === true && cursor) {
        const pageResult = await this.historyService.getHistoryPageFromLatestBoundary(
          workspaceId,
          { maxRows: HISTORY_PAGE_MAX_ROWS, maxBytes: HISTORY_PAGE_MAX_BYTES },
          beforeHistorySequence
        );
        if (!pageResult.success) {
          throw new Error(`workspace.history.loadMore: ${pageResult.error}`);
        }
        const page = pageResult.data;
        if (page.kind === "not-pageable") return { ...emptyResult, notPageable: true };
        if (page.kind === "page") {
          // A partial page begins at a sequenced clean turn start and the next page ends right
          // before it; at the epoch start, the next request pages older epochs as today.
          const next = getOldestSequencedMessage(
            page.reachedEpochStart ? page.messages : page.messages.slice(0, 1)
          );
          const hasOlder =
            next !== null &&
            (!page.reachedEpochStart ||
              (await this.historyService.hasHistoryBeforeSequence(
                workspaceId,
                next.historySequence
              )));
          return {
            messages: page.messages.map((message) => ({ ...message, type: "message" })),
            nextCursor: next && {
              beforeHistorySequence: next.historySequence,
              beforeMessageId: next.message.id,
            },
            hasOlder,
          };
        }
      }

      const historyWindowResult = await this.historyService.getHistoryBoundaryWindow(
        workspaceId,
        beforeHistorySequence
      );
      if (!historyWindowResult.success) {
        throw new Error(
          `workspace.history.loadMore: failed to read boundary window before ${beforeHistorySequence}: ${historyWindowResult.error}`
        );
      }

      const messages: WorkspaceChatMessage[] = historyWindowResult.data.messages.map((message) => ({
        ...message,
        type: "message",
      }));

      if (!historyWindowResult.data.hasOlder) {
        return {
          messages,
          nextCursor: null,
          hasOlder: false,
        };
      }

      const oldestInWindow = getOldestSequencedMessage(historyWindowResult.data.messages);
      if (!oldestInWindow) {
        // Defensive fallback: if we cannot build a stable cursor, stop paging instead of looping.
        log.warn("workspace.history.loadMore: cannot compute next cursor despite hasOlder=true", {
          workspaceId,
          beforeHistorySequence,
        });
        return {
          messages,
          nextCursor: null,
          hasOlder: false,
        };
      }

      return {
        messages,
        nextCursor: {
          beforeHistorySequence: oldestInWindow.historySequence,
          beforeMessageId: oldestInWindow.message.id,
        },
        hasOlder: true,
      };
    } catch (error) {
      log.error("Failed to load more workspace history:", {
        workspaceId,
        error: getErrorMessage(error),
      });
      throw error;
    }
  }

  private async listGitPathsForFileCompletions(
    runtime: Parameters<typeof execBuffered>[0],
    cwd: string
  ): Promise<string[] | null> {
    assert(cwd.trim().length > 0, "File completion git listing requires a workspace cwd");

    const result = await execBuffered(runtime, "git ls-files -co --exclude-standard", {
      cwd,
      timeout: 5,
    });

    if (result.exitCode !== 0) {
      return null;
    }

    return parseFileCompletionPaths(result.stdout);
  }

  private async listWorkspacePathsForFileCompletions(
    metadata: FrontendWorkspaceMetadata,
    workspacePath?: string
  ): Promise<string[] | null> {
    if (!isMultiProject(metadata)) {
      const { runtime, workspacePath } = createRuntimeContextForWorkspace(metadata);
      return this.listGitPathsForFileCompletions(runtime, workspacePath);
    }

    const projectFiles = await Promise.all(
      getProjects(metadata).map(async (project) => {
        assert(
          project.projectName.trim().length > 0,
          `Workspace ${metadata.id} has a project without a projectName`
        );

        const projectRuntime = createRuntime(metadata.runtimeConfig, {
          projectPath: project.projectPath,
          workspaceName: metadata.name,
          workspacePath:
            isSSHRuntime(metadata.runtimeConfig) && workspacePath != null
              ? getWorkspacePathHintForProject(
                  {
                    workspaceId: metadata.id,
                    workspaceName: metadata.name,
                    workspacePath,
                    runtimeConfig: metadata.runtimeConfig,
                    projectPath: metadata.projectPath,
                    projectName: metadata.projectName,
                    projects: metadata.projects,
                  },
                  project.projectPath
                )
              : undefined,
        });
        const projectWorkspacePath = projectRuntime.getWorkspacePath(
          project.projectPath,
          metadata.name
        );
        assert(
          projectWorkspacePath.trim().length > 0,
          `Workspace ${metadata.id} project ${project.projectName} resolved to an empty workspace path`
        );

        const repoFiles = await this.listGitPathsForFileCompletions(
          projectRuntime,
          projectWorkspacePath
        );
        if (repoFiles === null) {
          return null;
        }

        return repoFiles.map((filePath) => path.posix.join(project.projectName, filePath));
      })
    );

    const validProjectFiles = projectFiles.filter((files): files is string[] => files !== null);
    if (validProjectFiles.length !== projectFiles.length) {
      return null;
    }

    return validProjectFiles.flat();
  }

  async getFileCompletions(
    workspaceId: string,
    query: string,
    limit = 20
  ): Promise<{ paths: string[] }> {
    assert(workspaceId, "workspaceId is required");
    assert(typeof query === "string", "query must be a string");

    const resolvedLimit = Math.min(Math.max(1, Math.trunc(limit)), 50);

    // Archive admission pairing (same synchronous block, mirroring executeBash): the refresh
    // below runs git through the target runtime, which can re-wake a Coder workspace the
    // archive hook just stopped. Completions degrade gracefully to empty instead of erroring.
    if (this.archivingWorkspaces.has(workspaceId)) {
      return { paths: [] };
    }
    using _preflightCompletions = this.operationAdmission.fileCompletion.acquire(workspaceId);

    const metadata = await this.getInfo(workspaceId);
    if (!metadata) {
      return { paths: [] };
    }
    if (isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)) {
      return { paths: [] };
    }

    const now = Date.now();
    const CACHE_TTL_MS = 10_000;

    let cached = this.fileCompletionsCache.get(workspaceId);
    if (!cached) {
      cached = { index: EMPTY_FILE_COMPLETIONS_INDEX, fetchedAt: 0 };
      this.fileCompletionsCache.set(workspaceId, cached);
    }

    const cacheEntry = cached;

    const isStale = cacheEntry.fetchedAt === 0 || now - cacheEntry.fetchedAt > CACHE_TTL_MS;
    if (isStale && !cacheEntry.refreshing) {
      // The refresh can outlive this call, so it holds its own admission: acquired here
      // while the outer admission is still held (no unguarded gap) and released when the
      // refresh settles, keeping the archive gate closed for the runtime work's duration.
      const refreshAdmission = this.operationAdmission.fileCompletion.acquire(workspaceId);
      cacheEntry.refreshing = (async () => {
        const previousIndex = cacheEntry.index;

        try {
          const workspace = this.config.findWorkspace(workspaceId);
          const files = await this.listWorkspacePathsForFileCompletions(
            metadata,
            workspace?.workspacePath
          );
          cacheEntry.index = files === null ? previousIndex : buildFileCompletionsIndex(files);
          cacheEntry.fetchedAt = Date.now();
        } catch (error) {
          log.debug("getFileCompletions: failed to list files", {
            workspaceId,
            error: getErrorMessage(error),
          });

          // Keep any previously indexed data, but avoid retrying in a tight loop.
          cacheEntry.index = previousIndex;
          cacheEntry.fetchedAt = Date.now();
        }
      })().finally(() => {
        cacheEntry.refreshing = undefined;
        refreshAdmission[Symbol.dispose]();
      });
    }

    if (cacheEntry.fetchedAt === 0 && cacheEntry.refreshing) {
      await cacheEntry.refreshing;
    }

    return { paths: searchFileCompletions(cacheEntry.index, query, resolvedLimit) };
  }
  async getFullReplay(workspaceId: string): Promise<WorkspaceChatMessage[]> {
    try {
      const session = this.getOrCreateSession(workspaceId);
      const events: WorkspaceChatMessage[] = [];
      await session.replayHistory(({ message }) => {
        events.push(message);
      });
      return events;
    } catch (error) {
      log.error("Failed to get full replay:", error);
      return [];
    }
  }

  async executeBash(
    workspaceId: string,
    script: string,
    options?: ExecuteBashOptions,
    command?: string,
    args?: string[]
  ): Promise<Result<BashToolResult>> {
    if (this.shuttingDown) return Err("Server is shutting down");
    // Block bash execution while workspace is being removed to prevent races with directory deletion.
    // A common case: subagent calls agent_report → frontend's GitStatusStore triggers a git status
    // refresh → executeBash arrives while remove() is deleting the directory → spawn fails with ENOENT.
    // removingWorkspaces is set for the entire duration of remove(), covering the window between
    // disk deletion and metadata invalidation.
    if (this.removingWorkspaces.has(workspaceId)) {
      return Err(`Workspace ${workspaceId} is being removed`);
    }

    // NOTE: This guard must run before any init/runtime operations that could wake a stopped SSH
    // runtime (e.g., Coder workspaces started via `coder ssh --wait=yes`).
    if (this.archivingWorkspaces.has(workspaceId)) {
      return Err(`Workspace ${workspaceId} is being archived; cannot execute bash`);
    }
    // Archive admission pairing (same synchronous block as the guard above, mirroring
    // sendMessage's sendPreflight.sends): the metadata/init awaits below would otherwise
    // hide this in-flight exec from the archive gate, letting an archive capture/remove the
    // checkout (or stop a dedicated Coder workspace) while the admitted command resumes
    // against it — on Coder even waking the workspace the archive hook just stopped. Held
    // until the command settles; an archive arming later observes the count, and an exec
    // entering after the gate armed is refused above.
    using _preflightExec = this.operationAdmission.exec.acquire(workspaceId);
    // #4857: one "exec" use lease per call, until the command settles, so another backend
    // sharing this Xum root refuses to rename or remove the checkout under it. Taken before the
    // metadata read, so a mutation that finished first is seen by the reads below. While another
    // backend mutates the workspace, the command does not run.
    let useLease: WorkspaceUseLease;
    try {
      useLease = await workspaceUseLeasesFor(this.config).hold(workspaceId, "exec");
    } catch (error) {
      return Err(getErrorMessage(error));
    }
    await using _useLease = {
      [Symbol.asyncDispose]: () =>
        useLease.release().catch((error: unknown) => {
          log.warn("Failed to release the exec use lease", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }),
    };

    const metadataResult = await this.aiService.getWorkspaceMetadata(workspaceId);
    if (!metadataResult.success) {
      return Err(`Failed to get workspace metadata: ${metadataResult.error}`);
    }

    const metadata = metadataResult.data;
    if (isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)) {
      return Err(`Workspace ${workspaceId} is archived; cannot execute bash`);
    }

    // Wait for workspace initialization (container creation, code sync, etc.)
    // Same behavior as AI tools - 5 min timeout, then proceeds anyway
    await this.initStateManager.waitForInit(workspaceId);

    try {
      // Get the persisted workspace entry from config. Multi-project git command mode needs the
      // workspace checkout path rather than metadata.projectPath, and other path-addressable
      // runtimes also reuse the persisted workspace root shown in the Explorer.
      const workspace = this.config.findWorkspace(workspaceId);
      if (!workspace) {
        return Err(`Workspace ${workspaceId} not found in config`);
      }

      const multiProjectRuntimes = isMultiProject(metadata)
        ? getProjects(metadata).map((project) => ({
            projectPath: project.projectPath,
            projectName: project.projectName,
            runtime: createRuntime(metadata.runtimeConfig, {
              projectPath: project.projectPath,
              workspaceName: metadata.name,
              workspacePath: isSSHRuntime(metadata.runtimeConfig)
                ? getWorkspacePathHintForProject(
                    {
                      workspaceId,
                      workspaceName: metadata.name,
                      workspacePath: workspace.workspacePath,
                      runtimeConfig: metadata.runtimeConfig,
                      projectPath: metadata.projectPath,
                      projectName: metadata.projectName,
                      projects: metadata.projects,
                    },
                    project.projectPath
                  )
                : undefined,
            }),
          }))
        : undefined;

      // Multi-project workspaces execute bash from the container root so sibling repos are addressable.
      // Single-project workspaces use the persisted workspacePath so devcontainer Docker labels
      // resolve to the correct container even if the path diverges from canonical reconstruction.
      const runtime = multiProjectRuntimes
        ? new MultiProjectRuntime(
            new ContainerManager(getSrcBaseDir(metadata.runtimeConfig) ?? this.config.srcDir),
            multiProjectRuntimes,
            metadata.name
          )
        : createRuntime(metadata.runtimeConfig, {
            projectPath: metadata.projectPath,
            workspaceName: metadata.name,
            workspacePath: workspace.workspacePath,
          });

      // Ensure runtime is ready (e.g., start Docker container if stopped)
      const readyResult = await runtime.ensureReady();
      if (!readyResult.ready) {
        return Err(readyResult.error ?? "Runtime not ready");
      }

      const singleProjectMetadataWithPath = {
        ...metadata,
        namedWorkspacePath: workspace.workspacePath,
      };
      const workspaceRootPath = multiProjectRuntimes
        ? undefined
        : resolveWorkspaceRootPath(singleProjectMetadataWithPath, runtime);
      const workspacePath = multiProjectRuntimes
        ? undefined
        : resolveWorkspaceExecutionPath(singleProjectMetadataWithPath, runtime);
      const multiProjectContainerPath = multiProjectRuntimes
        ? runtime.getWorkspacePath(metadata.projectPath, metadata.name)
        : undefined;
      if (multiProjectContainerPath != null) {
        assert(
          multiProjectContainerPath.length > 0,
          "Multi-project executeBash requires a shared container cwd"
        );
      }

      // Read trust state so tool_env is sourced only when the shared execution environment is trusted.
      const configSnapshot = this.config.loadConfigOrDefault();

      const scriptResult = resolveExecuteBashScript(script, command, args);
      if (!scriptResult.success) {
        return Err(scriptResult.error);
      }
      const scriptToExecute = scriptResult.data;

      // Multi-project script mode must stay at the shared container root so sibling repos remain
      // addressable even when task/child workspaces persist their primary-project checkout path.
      // Repo-context UI can opt scripts back into a repo checkout, and path-targeted callers can
      // point repo-root execution at the project that owns the referenced workspace-relative path.
      // Bare git command mode still defaults to the primary repo checkout so git always runs inside
      // a repo even when no caller hint is provided.
      let cwdForExecution = multiProjectContainerPath ?? workspacePath;
      assert(cwdForExecution?.length, "executeBash requires a resolved execution cwd");
      const requiresRepoRootCwd = command === "git" || options?.cwdMode === "repo-root";
      const requestedRepoRootProjectPath = normalizeRepoRootProjectPath(
        options?.repoRootProjectPath
      );
      if (!multiProjectRuntimes && requiresRepoRootCwd) {
        // Sub-project workspaces normally execute tools from their scoped cwd, but repo-context
        // commands (Review, Git status, bare git command mode) need the checkout root so git
        // pathspecs and diff output share the same repo-root coordinate system.
        cwdForExecution = workspaceRootPath;
        assert(cwdForExecution?.length, "Single-project repo-root execution requires a repo cwd");
      }
      if (multiProjectRuntimes && requiresRepoRootCwd) {
        const repoRootRuntime = selectRepoRootProject(
          multiProjectRuntimes,
          requestedRepoRootProjectPath,
          metadata.projectPath
        );
        if (!repoRootRuntime) {
          return Err(
            requestedRepoRootProjectPath
              ? `Unknown repo-root project for workspace ${workspaceId}: ${requestedRepoRootProjectPath}`
              : `Missing primary project runtime for workspace ${workspaceId}`
          );
        }
        cwdForExecution = repoRootRuntime.runtime.getWorkspacePath(
          repoRootRuntime.projectPath,
          metadata.name
        );
        assert(cwdForExecution.length > 0, "Multi-project repo-root execution requires a repo cwd");
      }

      // Multi-project bash shares one execution environment, so inject the union of repo secrets.
      const projectSecrets = isMultiProject(metadata)
        ? mergeMultiProjectSecrets(metadata, this.secretsStore)
        : secretsForWorkspace(
            this.secretsStore,
            this.config,
            metadata.projectPath,
            metadata.runtimeConfig
          );

      // Create scoped temp directory for this IPC call
      using tempDir = new DisposableTempDir("mux-ipc-bash");

      const bashTool = createBashTool({
        cwd: cwdForExecution,
        runtime,
        secrets: await secretsToRecord(projectSecrets),
        runtimeTempDir: tempDir.path,
        overflow_policy: "truncate",
        trusted: isWorkspaceTrustedForSharedExecution(metadata, configSnapshot.projects),
        sessionLocks: this.historyService.locks,
      });

      // Execute the script
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      const result = (await bashTool.execute!(
        {
          script: scriptToExecute,
          timeout_secs: options?.timeout_secs ?? 120,
        },
        {
          toolCallId: `bash-${Date.now()}`,
          messages: [],
          context: undefined,
        }
      )) as BashToolResult;

      return Ok(result);
    } catch (error) {
      // bashTool.execute returns error results instead of throwing, so this only catches
      // failures from setup code (getWorkspaceMetadata, findWorkspace, createRuntime, etc.)
      const message = getErrorMessage(error);
      return Err(`Failed to execute bash command: ${message}`);
    }
  }

  /**
   * List background processes for a workspace.
   * Returns process info suitable for UI display (excludes handle).
   * Typed against the shared IPC schema so the service and schema cannot drift.
   */
  async listBackgroundProcesses(workspaceId: string): Promise<BackgroundProcessInfo[]> {
    const processes = await this.backgroundProcessManager.list(workspaceId);
    let wakeState: {
      snapshot: BashMonitorWakeReconcilerSnapshot;
      registryRows: readonly BashMonitorRegistryRecord[];
    };
    try {
      const [snapshot, registryRows] = await Promise.all([
        this.bashMonitorWakeReconciler.snapshot(workspaceId),
        this.bashMonitorRegistryStore.listAll(workspaceId),
      ]);
      wakeState = { snapshot, registryRows };
      this.lastGoodPendingWakesByWorkspace.set(workspaceId, wakeState);
    } catch (error) {
      log.debug("Failed to read pending bash monitor wakes for process listing", {
        workspaceId,
        error,
      });
      wakeState = this.lastGoodPendingWakesByWorkspace.get(workspaceId) ?? {
        snapshot: { ownerWorkspaceId: workspaceId, pendingWakeKinds: new Map() },
        registryRows: [],
      };
      this.schedulePendingWakeReadRetry(workspaceId);
    }

    const rows: BackgroundProcessInfo[] = processes.map((process) => {
      const monitor = this.backgroundProcessManager.getMonitorSnapshot(process);
      const pendingWakeKind = this.bashMonitorWakeReconciler.pendingWakeKind(
        wakeState.snapshot,
        process.id
      );
      return {
        id: process.id,
        pid: process.pid,
        script: process.script,
        displayName: process.displayName,
        startTime: process.startTime,
        status: process.status,
        ...(monitor != null
          ? { monitor: pendingWakeKind != null ? { ...monitor, pendingWakeKind } : monitor }
          : {}),
        exitCode: process.exitCode,
      };
    });

    const liveProcessIds = new Set(processes.map((process) => process.id));
    const usedRowIds = new Set(rows.map((row) => row.id));
    for (const record of wakeState.registryRows) {
      const pendingWakeKind = this.bashMonitorWakeReconciler.pendingWakeKind(
        wakeState.snapshot,
        record.processId
      );
      if (pendingWakeKind == null || liveProcessIds.has(record.processId)) continue;
      let rowId = record.processId;
      while (usedRowIds.has(rowId)) rowId = rowId + "#pending-wake";
      usedRowIds.add(rowId);
      const startTime = Date.parse(record.createdAt);
      rows.push({
        id: rowId,
        pid: 0,
        script: record.script,
        displayName: record.displayName ?? record.processId,
        synthesized: true,
        startTime: Number.isNaN(startTime) ? Date.now() : startTime,
        status: "exited",
        monitor: {
          filter: record.filter,
          filter_exclude: record.filterExclude,
          cooldown_ms: 0,
          totalMatches: 0,
          droppedLines: 0,
          lastLines: [],
          stopped: true,
          pendingWakeKind,
        },
        exitCode: record.terminal?.exitCode,
      });
    }
    return rows;
  }

  /**
   * Terminate a background process by ID.
   * Verifies the process belongs to the specified workspace.
   */
  async terminateBackgroundProcess(workspaceId: string, processId: string): Promise<Result<void>> {
    // Get process to verify workspace ownership
    const proc = await this.backgroundProcessManager.getProcess(processId);
    if (!proc) {
      return Err(`Process not found: ${processId}`);
    }
    if (proc.workspaceId !== workspaceId) {
      return Err(`Process ${processId} does not belong to workspace ${workspaceId}`);
    }

    // The banner's Terminate is the user's per-call stop: it ends that call's bridge token too.
    this.xumToolBridge.revokeProcess(workspaceId, processId);
    // Xum restarts a killed watcher run, so stopping it ends its watcher (which kills the run).
    if ((await endWatcherOfRun(this.durableWatchers, proc)) != null) return Ok(undefined);
    const result = await this.backgroundProcessManager.terminate(processId, {
      monitorDisposition: "discard",
    });
    if (!result.success) {
      return Err(result.error);
    }
    return Ok(undefined);
  }

  /**
   * Peek output for a background bash process.
   *
   * This must not consume the output cursor used by bash_output/task_await.
   */
  async getBackgroundProcessOutput(
    workspaceId: string,
    processId: string,
    options?: { fromOffset?: number; tailBytes?: number }
  ): Promise<
    Result<{
      status: "running" | "exited" | "killed" | "failed";
      output: string;
      nextOffset: number;
      truncatedStart: boolean;
    }>
  > {
    const proc = await this.backgroundProcessManager.getProcess(processId);
    if (!proc) {
      return Err(`Process not found: ${processId}`);
    }
    if (proc.workspaceId !== workspaceId) {
      return Err(`Process ${processId} does not belong to workspace ${workspaceId}`);
    }

    const result = await this.backgroundProcessManager.peekOutput(processId, options);
    if (!result.success) {
      return Err(result.error);
    }

    return Ok({
      status: result.status,
      output: result.output,
      nextOffset: result.nextOffset,
      truncatedStart: result.truncatedStart,
    });
  }

  /**
   * Get the tool call IDs of foreground bash processes for a workspace.
   * Returns empty array if no foreground bashes are running.
   */
  getForegroundToolCallIds(workspaceId: string): string[] {
    return this.backgroundProcessManager.getForegroundToolCallIds(workspaceId);
  }

  /**
   * Send a foreground bash process to background by its tool call ID.
   * The process continues running but the agent stops waiting for it.
   */
  sendToBackground(toolCallId: string): Result<void> {
    const result = this.backgroundProcessManager.sendToBackground(toolCallId);
    if (!result.success) {
      return Err(result.error);
    }
    return Ok(undefined);
  }

  /**
   * Subscribe to background bash state changes.
   */
  onBackgroundBashChange(callback: (workspaceId: string) => void): void {
    this.backgroundProcessManager.on("change", callback);
  }

  /**
   * Unsubscribe from background bash state changes.
   */
  offBackgroundBashChange(callback: (workspaceId: string) => void): void {
    this.backgroundProcessManager.off("change", callback);
  }

  getGoalContinuationRuntimeState(workspaceId: string): GoalContinuationRuntimeState {
    assert(workspaceId.trim().length > 0, "getGoalContinuationRuntimeState requires workspaceId");
    const session =
      this.sessions.get(workspaceId) ?? this.transientStartupRecoverySessions.get(workspaceId);
    const initState = this.initStateManager.getInitState(workspaceId);
    return {
      // Finished init states remain cached; only "running" should block continuations.
      isInitializing: initState?.status === "running",
      isRuntimeCompatible: true,
      // Codex P1 (PRRT_kwDOPxxmWM6cECpR): a direct send does not set PREPARING
      // until late in AgentSession.sendMessage, so goal-continuation
      // eligibility must also treat in-preflight sends as busy. Otherwise a
      // kickoff candidate restored while a pre-goal manual send is mid-flight
      // (row already durable, session still phase-idle) can be consumed and
      // dispatched concurrently with — or ahead of — the user's turn.
      // `sendPreflight.sends` is incremented synchronously at sendMessage
      // entry and held until the send settles; admitted sends have set
      // PREPARING (busy) by the time it releases. Queue-dispatched sends set
      // PREPARING synchronously before dispatch and are covered by isBusy().
      isBusy: session?.isBusy() === true || this.sendPreflight.hasSendInPreflight(workspaceId),
      // Held user input (a manual send refused at dispatch or restored after an interrupt) counts
      // as queued user input: an automatic goal turn never runs over input the user must resend
      // or discard, whichever candidate (kickoff, stream end, error resume) is pending (G4).
      hasQueuedMessages:
        session?.hasPendingManualFollowUp() === true || session?.hasPendingUserInput() === true,
      hasPendingFollowUp: false,
    };
  }

  getWorkflowContinuationSendOptions(workspaceId: string): Promise<SendMessageOptions | null> {
    return this.getGoalContinuationKickoffSendOptions(workspaceId);
  }

  /**
   * Send options for a turn that continues a background job's work: the saved selection, or the
   * selection of the one-shot turn that started the job (findOneShotJobTurnSelection).
   */
  private async getJobContinuationSendOptions(
    workspaceId: string,
    jobStartedAtMs: number | undefined
  ): Promise<SendMessageOptions | null> {
    const saved = await this.getWorkflowContinuationSendOptions(workspaceId);
    if (saved == null || jobStartedAtMs == null) return saved;
    const oneShot = await findOneShotJobTurnSelection(
      this.historyService,
      workspaceId,
      jobStartedAtMs,
      saved.agentId
    );
    if (oneShot == null) return saved;
    // The wake's row keeps the one-shot mark, so a job the wake itself starts continues on it.
    return { agentId: saved.agentId, ...oneShot, skipAiSettingsPersistence: true };
  }

  /**
   * Send options for continuing a STILL-OPEN delegated workspace turn. The delegated
   * prompt's persisted retrySendOptions carry the turn's own settings — including
   * per-turn overrides (agentId, model, strictAgentResolution) that are deliberately NOT
   * in the workspace's persisted defaults when the launch used skipAiSettingsPersistence —
   * so resolving from workspace defaults would continue the turn under the wrong
   * agent. Openness is decided by the same rule as workspace-turn correlation
   * (inheritOpenWorkspaceTurnMetadata): only a correlated assistant cut with
   * finishReason "tool-calls" leaves the turn open. Once a terminal assistant
   * response closed the turn (or any other user send took over the conversation),
   * this returns null and a late monitor match is a NEW synthetic turn
   * (getJobContinuationSendOptions): its agent comes from the target's saved
   * selection, so a closed turn's agent override and strictAgentResolution never come
   * back, while its model, thinking level, reasoning mode and speed follow the turn
   * that started the job, this delegated turn included, unless a later send saved a
   * selection.
   *
   * Carrier rows for the open turn's options, newest first: the correlated
   * workspace-turn user row itself, and this mechanism's own wake continuations
   * (their sends were dispatched with the delegated options and re-stamped them) —
   * after an on-send compaction consumed a wake, the follow-up wake-typed row is
   * the only carrier left inside the boundary while the summary still proves the
   * turn is open. Persisted options are rebuilt through a canonical schema
   * whitelist (history is untrusted at rest; a tampered row must not inject fields
   * like editMessageId into an internal send). Continuations never persist these
   * options as workspace defaults.
   */
  private async getDelegatedTurnContinuationSendOptions(
    workspaceId: string
  ): Promise<SendMessageOptions | null> {
    const history = await this.historyService.getHistoryFromLatestBoundary(workspaceId);
    if (!history.success) {
      return null;
    }
    const openTurn = inheritOpenWorkspaceTurnMetadata(history.data);
    if (openTurn == null) {
      return null;
    }
    for (let i = history.data.length - 1; i >= 0; i--) {
      const message = history.data[i];
      if (message.role !== "user") {
        continue;
      }
      const muxMetadata = message.metadata?.muxMetadata;
      const isOpenTurnRow =
        muxMetadata?.type === "workspace-turn-task" &&
        muxMetadata.taskHandleId === openTurn.taskHandleId &&
        muxMetadata.turnId === openTurn.turnId;
      const isWakeContinuationRow = muxMetadata?.type === "bash-monitor-wake";
      if (!isOpenTurnRow && !isWakeContinuationRow) {
        continue;
      }
      const parsed = DELEGATED_TURN_CONTINUATION_OPTIONS_SCHEMA.safeParse(
        message.metadata?.retrySendOptions
      );
      if (parsed.success) {
        return {
          ...parsed.data,
          // Per-turn continuation settings must not become workspace defaults.
          skipAiSettingsPersistence: true,
        };
      }
      if (isOpenTurnRow) {
        // The anchor row itself has no usable options; nothing older can be more
        // authoritative for this turn.
        return null;
      }
      // A wake row without valid options: keep walking toward the anchor row.
    }
    return null;
  }

  /**
   * Checkout context for reading agent definitions (definition `ai` defaults
   * and declared base chains). Undefined when the workspace cannot be
   * resolved; the unified resolver then uses its implicit fallback ancestor.
   */
  private async getAgentDefinitionContext(
    workspaceId: string,
    /** #7216: the caller's config snapshot, so trust comes from the config it resolves with. */
    config: ProjectsConfig
  ): Promise<NodeAgentDefinitionContext | undefined> {
    try {
      const metadata = await this.getInfo(workspaceId);
      if (!metadata) {
        return undefined;
      }
      const runtime = createRuntimeForWorkspace(metadata);
      return {
        runtime,
        workspacePath: resolveWorkspaceRootPath(metadata, runtime),
        workspaceId,
        projectPluginsTrusted: isWorkspaceProjectTrustedIn(config.projects, metadata),
        runtimeFactory: nodeRuntimeFactory,
      };
    } catch {
      return undefined;
    }
  }

  /** Cancel the workspace session's scheduled auto-retry of this goal's automatic turn. */
  abandonGoalAutoRetry(workspaceId: string, goalId: string): void {
    this.sessions.get(workspaceId)?.abandonGoalAutoRetry(goalId);
  }

  abandonAutoRetry(workspaceId: string, reason: string): void {
    // Stop paths call this right before their stream stop: a throw must not skip that stop.
    // A session still in its startup recovery is not registered yet, and that recovery can arm
    // the stopped turn again.
    try {
      (
        this.sessions.get(workspaceId) ?? this.transientStartupRecoverySessions.get(workspaceId)
      )?.abandonAutoRetry(reason);
    } catch (error: unknown) {
      log.warn("abandonAutoRetry failed", { workspaceId, reason, error: getErrorMessage(error) });
    }
  }

  async getGoalContinuationKickoffSendOptions(
    workspaceId: string
  ): Promise<SendMessageOptions | null> {
    assert(
      workspaceId.trim().length > 0,
      "getGoalContinuationKickoffSendOptions requires workspaceId"
    );
    const config = this.config.loadConfigOrDefault();
    const workspaceMatch = this.config.findWorkspace(workspaceId);
    if (!workspaceMatch) {
      return null;
    }
    const project = config.projects.get(workspaceMatch.projectPath);
    const workspaceEntry =
      project?.workspaces.find((w) => w.id === workspaceId) ??
      project?.workspaces.find((w) => w.path === workspaceMatch.workspacePath);

    // Initial workspace `/goal` creation can arm a continuation before any normal
    // sendMessage call runs, so resolve kickoff options from the persisted selected
    // agent instead of assuming the default exec agent. Plan/compact are UI modes,
    // not continuation-capable agents, so fall back to exec for the actual kickoff.
    // Goals carry no owner agent: every automatic turn (kickoff, restart recovery,
    // budget wrap-up) runs on the workspace's CURRENT selection, so a user who
    // explicitly switches agents also switches which agent continues existing goals.
    // That is why model-created goals require the setting turn's agent to be the
    // selection (SetGoalInput.requireSelectedAgentId), and why plan/compact turns
    // cannot set one (canAgentDriveGoal): this mapping would run it as exec.
    const persistedAgentId = normalizeAgentId(workspaceEntry?.agentId, WORKSPACE_DEFAULTS.agentId);
    const agentId =
      persistedAgentId === "plan" || persistedAgentId === "compact"
        ? WORKSPACE_DEFAULTS.agentId
        : persistedAgentId;
    const selectedAgentSettings = workspaceEntry?.aiSettingsByAgent?.[agentId];

    // Unified interactive resolution: the workspace's own bucket, then
    // configured/definition defaults and the declared base chain, then the
    // legacy workspace settings as a fallback layer.
    const resolved = await resolveNodeAgentAiSettings({
      agentId,
      profile: "interactive",
      cfg: config,
      providersConfig: this.aiService.getProvidersConfig(),
      targetWorkspaceSettings: selectedAgentSettings
        ? targetWorkspaceBucketToLayer(selectedAgentSettings)
        : undefined,
      fallbacks: workspaceEntry?.aiSettings
        ? [
            {
              model: workspaceEntry.aiSettings.model,
              thinkingLevel: coerceThinkingLevel(workspaceEntry.aiSettings.thinkingLevel),
              reasoningMode: coerceOpenAIReasoningMode(workspaceEntry.aiSettings.reasoningMode),
              serviceTier: ServiceTierSchema.safeParse(workspaceEntry.aiSettings.serviceTier).data,
            },
          ]
        : undefined,
      // A `/goal` sent before any chat message leaves the workspace without AI settings: the
      // kickoff must then use the user's configured default model, as the composer does, not
      // the built-in one (bug bash: the kickoff ran on a model the user had not picked).
      defaultModel: config.defaultModel,
      definitionContext: await this.getAgentDefinitionContext(workspaceId, config),
    });

    // Selected values: the send path persists them and re-clamps at request time.
    return {
      model: resolved.selected.model,
      agentId,
      thinkingLevel: resolved.selected.thinkingLevel,
      ...(resolved.selected.reasoningMode != null
        ? { reasoningMode: resolved.selected.reasoningMode }
        : {}),
      ...(resolved.selected.serviceTier != null
        ? { serviceTier: resolved.selected.serviceTier }
        : {}),
    };
  }

  /**
   * Fail-closed gate the goal dispatchers call before an automatic goal turn (#5402): why its
   * agent cannot run, or null. A refusal is also shown in the chat, since no turn shows it,
   * unless the caller's dispatch went stale during the check.
   */
  async refuseUnavailableGoalTurnAgent(
    workspaceId: string,
    options: Pick<SendMessageOptions, "agentId" | "disableWorkspaceAgents">,
    isCurrent: () => boolean | Promise<boolean> = () => true
  ): Promise<string | null> {
    const refusal = await this.aiService.getAutomaticGoalTurnAgentRefusal(workspaceId, options);
    if (refusal == null) return null;
    // A synchronous probe stays adjacent to the emission (no await, so no microtask yield).
    const current = isCurrent();
    if (!(typeof current === "boolean" ? current : await current)) return refusal;
    this.sessions.get(workspaceId)?.emitChatEvent(
      createStreamErrorMessage({
        messageId: createAssistantMessageId(),
        error: refusal,
        errorType: "agent_resolution",
      })
    );
    return refusal;
  }

  async executeGoalContinuation(input: {
    workspaceId: string;
    message: string;
    startStreamInBackground?: boolean;
    kind?: GoalSyntheticMessageKind;
    goalId?: string;
    options: SendMessageOptions;
    admissionStale?: () => boolean;
  }): Promise<boolean> {
    assert(input.workspaceId.trim().length > 0, "executeGoalContinuation requires workspaceId");
    assert(input.message.trim().length > 0, "executeGoalContinuation requires message");

    const goalKind = input.kind ?? GOAL_CONTINUATION_KIND;
    const startStreamInBackground =
      input.startStreamInBackground === true && goalKind !== GOAL_BUDGET_LIMIT_KIND;
    // Set once the send returns, so its failure callback can tell whether it runs inside it.
    let sendSettled = false;
    let failedBeforeStreamInSend = false;
    const sendResult = await this.sendMessage(
      input.workspaceId,
      input.message,
      {
        ...input.options,
        editMessageId: undefined,
      },
      {
        acceptanceOrigin: "automatic",
        skipAutoResumeReset: true,
        synthetic: true,
        agentInitiated: true,
        startStreamInBackground,
        onAcceptedPreStreamFailure: startStreamInBackground
          ? async () => {
              // A failure inside this send runs while the idle dispatcher is still dispatching
              // this continuation. The dispatcher never starts a workspace it is dispatching,
              // so awaiting a re-dispatch here deadlocked the send (and session disposal,
              // which drains it, hung workspace removal: #5029). Report it as not dispatched
              // below instead; the dispatching caller then retries with its own backoff.
              if (!sendSettled) {
                failedBeforeStreamInSend = true;
                return;
              }
              await this.workspaceGoalService?.requestPendingGoalContinuationDispatch(
                input.workspaceId
              );
            }
          : undefined,
        requireIdle: true,
        goalKind,
        goalId: input.goalId,
        goalContinuation: true,
        // Composed with the requireIdle preflight probe (see the requireIdle
        // admission section in sendMessage).
        admissionStale: input.admissionStale,
      }
    );
    sendSettled = true;

    if (!sendResult.success) {
      log.info("WorkspaceService: goal continuation send skipped", {
        workspaceId: input.workspaceId,
        error: sendResult.error,
      });
      return false;
    }
    // Accepted, then canceled before streaming, yet the send returned Ok: no stream runs.
    if (failedBeforeStreamInSend) {
      log.info("WorkspaceService: goal continuation failed before streaming", {
        workspaceId: input.workspaceId,
      });
      return false;
    }
    return true;
  }

  /**
   * Register the callback that receives terminal idle-compaction outcomes.
   * Wired by ServiceContainer to forward outcomes to IdleCompactionService so the
   * idle loop can stop re-attempting a persistently failing workspace.
   */
  setIdleCompactionOutcomeListener(
    listener: (workspaceId: string, outcome: IdleCompactionOutcome) => void
  ): void {
    this.idleCompactionOutcomeListener = listener;
  }

  private reportIdleCompactionOutcome(workspaceId: string, outcome: IdleCompactionOutcome): void {
    this.idleCompactionOutcomeListener?.(workspaceId, outcome);
  }

  /**
   * Execute idle compaction for a workspace directly from the backend.
   *
   * This path is frontend-independent: compaction still runs even if no UI is open.
   * Throws on failure so IdleCompactionService can log and continue with the next workspace.
   */
  async executeIdleCompaction(workspaceId: string): Promise<void> {
    assert(workspaceId.trim().length > 0, "executeIdleCompaction requires a non-empty workspaceId");

    const sendOptions = await this.buildIdleCompactionSendOptions(workspaceId);

    const muxMetadata: MuxMessageMetadata = {
      type: "compaction-request",
      rawCommand: "/compact",
      commandPrefix: "/compact",
      parsed: {
        model: sendOptions.model,
      },
      requestedModel: sendOptions.model,
      source: "idle-compaction",
      displayStatus: { emoji: "💤", message: "Compacting idle workspace..." },
    };

    const session = this.getOrCreateSession(workspaceId);
    if (session.isBusy()) {
      // Expected race (workspace became active), not a failure — do not report an outcome.
      throw new Error(`Failed to execute idle compaction: ${IDLE_ONLY_BUSY_SKIP_MESSAGE}`);
    }

    const sendResult = await this.sendMessage(
      workspaceId,
      buildCompactionMessageText({}),
      {
        ...sendOptions,
        muxMetadata,
      },
      {
        acceptanceOrigin: "automatic",
        // Idle compaction runs in background; avoid mutating auto-resume counters.
        skipAutoResumeReset: true,
        // Backend-initiated maintenance turn: do not treat as explicit user re-engagement.
        synthetic: true,
        // If the workspace became active after eligibility checks, skip instead of queueing
        // stale maintenance work for later.
        requireIdle: true,
      }
    );

    if (!sendResult.success) {
      const rawError = sendResult.error;
      const formattedError =
        typeof rawError === "object" && rawError !== null
          ? "raw" in rawError && typeof rawError.raw === "string"
            ? rawError.raw
            : "message" in rawError && typeof rawError.message === "string"
              ? rawError.message
              : "type" in rawError && typeof rawError.type === "string"
                ? rawError.type
                : JSON.stringify(rawError)
          : String(rawError);
      // Report genuine pre-stream failures (e.g. invalid/unavailable compaction model) so the
      // idle loop can stop re-attempting this workspace. Mid-stream failures are reported
      // separately from the stream error/completion listeners. The requireIdle busy-skip is an
      // expected race (workspace became active), so it must NOT count toward suppression.
      const isBusySkip =
        sendResult.error.type === "unknown" && sendResult.error.raw === IDLE_ONLY_BUSY_SKIP_MESSAGE;
      if (!isBusySkip) {
        this.reportIdleCompactionOutcome(workspaceId, {
          success: false,
          modelNotFound: classifySendMessageError(sendResult.error).errorType === "model_not_found",
        });
      }
      throw new Error(`Failed to execute idle compaction: ${formattedError}`);
    }

    // Mark idle compaction only while a stream is actually active.
    // sendMessage can succeed on startup-abort paths where no stream is running,
    // and leaking this marker into the next user stream would suppress real notifications.
    if (session.isBusy()) {
      // Marker is added after dispatch to avoid races with concurrent user sends.
      // The streaming=true snapshot was already emitted without the flag, but the
      // streaming=false snapshot (on stream end) picks up the marker.
      this.idleCompactingWorkspaces.add(workspaceId);
      return;
    }

    // Defensive cleanup for startup-abort paths or extremely fast completions that
    // finish before executeIdleCompaction regains control.
    this.idleCompactingWorkspaces.delete(workspaceId);
  }

  private async buildIdleCompactionSendOptions(workspaceId: string): Promise<SendMessageOptions> {
    const config = this.config.loadConfigOrDefault();
    const workspaceMatch = this.config.findWorkspace(workspaceId);

    const workspaceEntry = workspaceMatch
      ? (() => {
          const project = config.projects.get(workspaceMatch.projectPath);
          return (
            project?.workspaces.find((workspace) => workspace.id === workspaceId) ??
            project?.workspaces.find((workspace) => workspace.path === workspaceMatch.workspacePath)
          );
        })()
      : undefined;

    const activity = await this.extensionMetadata.getSnapshot(workspaceId);

    const compactAgentSettings = workspaceEntry?.aiSettingsByAgent?.compact;
    const execAgentSettings =
      workspaceEntry?.aiSettingsByAgent?.[WORKSPACE_DEFAULTS.agentId] ?? workspaceEntry?.aiSettings;

    // Unified resolution for agent "compact": the compact bucket, configured
    // compact defaults, then the declared base chain (so a saved Exec pro
    // default reaches compaction), then the workspace's exec/legacy settings
    // and activity snapshot as fallback layers.
    const resolved = await resolveNodeAgentAiSettings({
      agentId: "compact",
      profile: "interactive",
      cfg: config,
      providersConfig: this.aiService.getProvidersConfig(),
      targetWorkspaceSettings: compactAgentSettings
        ? targetWorkspaceBucketToLayer(compactAgentSettings)
        : undefined,
      fallbacks: [
        ...(execAgentSettings
          ? [
              {
                model: execAgentSettings.model,
                thinkingLevel: coerceThinkingLevel(execAgentSettings.thinkingLevel),
                reasoningMode: coerceOpenAIReasoningMode(execAgentSettings.reasoningMode),
                serviceTier: ServiceTierSchema.safeParse(execAgentSettings.serviceTier).data,
              },
            ]
          : []),
        // Activity snapshots do not carry reasoningMode.
        {
          model: activity?.lastModel ?? undefined,
          thinkingLevel: coerceThinkingLevel(activity?.lastThinkingLevel),
        },
      ],
      defaultModel: WORKSPACE_DEFAULTS.model,
      definitionContext: await this.getAgentDefinitionContext(workspaceId, config),
    });

    return {
      model: resolved.selected.model,
      agentId: "compact",
      // Effective (clamped) thinking: this internal request skips persistence,
      // so there is no user preference to preserve.
      thinkingLevel: resolved.effective.thinkingLevel,
      ...(resolved.selected.reasoningMode != null
        ? { reasoningMode: resolved.selected.reasoningMode }
        : {}),
      ...(resolved.selected.serviceTier != null
        ? { serviceTier: resolved.selected.serviceTier }
        : {}),
      maxOutputTokens: undefined,
      // Disable all tools during compaction - regex .* matches all tool names.
      toolPolicy: [{ regex_match: ".*", action: "disable" }],
      // Compaction should not mutate persisted workspace AI defaults.
      skipAiSettingsPersistence: true,
    };
  }

  /**
   * Execute a synthetic heartbeat turn for an idle workspace.
   *
   * This path is frontend-independent: heartbeats still run even if no UI is open.
   * Throws on failure so HeartbeatService can log and continue with the next workspace.
   *
   * A heartbeat unset or disabled after HeartbeatService's
   * eligibility check starts nothing: its probe refuses it at every
   * delivery branch's admission gates, and the timeline records it as skipped. The timeline
   * records heartbeat.dispatched when the send is accepted (for a queued heartbeat, at its drain).
   * A slot that HeartbeatService reports stale (`slotStale`, a cadence edit after it fired) is
   * refused the same way until it is sent or handed to the session queue (#5519). A failure before acceptance is recorded as skipped with reason
   * `delivery_failed` (#5552).
   */
  async executeHeartbeat(
    workspaceId: string,
    options?: { slotStale?: () => boolean }
  ): Promise<void> {
    assert(workspaceId.trim().length > 0, "executeHeartbeat requires a non-empty workspaceId");

    // Set when an admission gate refused the firing: the reason of the first refusal.
    let refusedReason: "heartbeat_disabled" | "schedule_changed" | undefined;
    // Set once this method returns: a queued heartbeat's drain refuses it later.
    let returned = false;
    let accepted = false;
    let skipRecorded = false;
    const recordSkippedIfRefused = (): boolean => {
      if (accepted || refusedReason == null) return false;
      if (!skipRecorded) {
        skipRecorded = true;
        this.recordHeartbeatSkip(workspaceId, refusedReason);
      }
      return true;
    };
    const firingStale = () => {
      const reason = this.isHeartbeatOff(workspaceId)
        ? "heartbeat_disabled"
        : // Only before acceptance, and only until this method returns: a heartbeat it left in
          // the session queue was handed over, and a refusal at a tool-end drain would cut the
          // running turn for nothing.
          !accepted && !returned && options?.slotStale?.() === true
          ? "schedule_changed"
          : undefined;
      if (reason != null) {
        refusedReason ??= reason;
        // The drain of a queued heartbeat refuses it after this method returned (for example
        // after another backend disabled it); the probe is the only code that sees that refusal.
        if (returned) recordSkippedIfRefused();
      }
      return reason != null;
    };
    const onAccepted = () => {
      if (accepted) return;
      accepted = true;
      this.timelineRecorder.record(workspaceId, {
        kind: "heartbeat.dispatched",
        source: { system: "heartbeat" },
        status: "started",
      });
    };
    try {
      // Stale already: skip the request preflight, which can itself fail.
      if (firingStale()) {
        recordSkippedIfRefused();
        return;
      }
      let quietSkipReason: string | undefined;
      try {
        const heartbeatRequest = await this.buildHeartbeatRequest(workspaceId, {
          firingStale,
          onAccepted,
        });
        quietSkipReason = await this.deliverHeartbeat(workspaceId, heartbeatRequest);
      } catch (error) {
        // A refusal before acceptance by the stale probe is a skip with its reason. Any other
        // failure still propagates. Before acceptance nothing started, so the timeline records a
        // failed delivery (#5552); after acceptance the dispatched record stands.
        if (recordSkippedIfRefused()) return;
        if (!accepted) this.recordHeartbeatSkip(workspaceId, "delivery_failed");
        throw error;
      }
      // A refusal at the enqueue point returns quietly.
      if (accepted || recordSkippedIfRefused()) return;
      // Queued for its drain, which records the outcome.
      if (
        quietSkipReason == null &&
        this.sessions.get(workspaceId)?.hasQueuedDedupeKey(HEARTBEAT_QUEUE_DEDUPE_KEY) === true
      ) {
        return;
      }
      // Consumed the slot without a turn: the queue owns the next turn (also a send that
      // yielded to input queued during its awaits), or a quiet skip reported its reason.
      this.recordHeartbeatSkip(workspaceId, quietSkipReason ?? "queued_messages");
    } finally {
      returned = true;
    }
  }

  /**
   * Timeline record of a heartbeat firing that started nothing. `heartbeat_disabled`: it was
   * turned off after it fired; `schedule_changed`: its cadence was edited after it fired;
   * `delivery_failed`: it failed before its send was accepted; other reasons: it consumed its
   * slot quietly.
   */
  private recordHeartbeatSkip(workspaceId: string, reason: string): void {
    log.info("Skipped heartbeat", { workspaceId, reason });
    this.timelineRecorder.record(workspaceId, {
      kind: "heartbeat.skipped",
      source: { system: "heartbeat" },
      status: "skipped",
      data: { reason },
    });
  }

  /** Returns the reason when the firing consumed its slot quietly without a send. */
  private async deliverHeartbeat(
    workspaceId: string,
    heartbeatRequest: HeartbeatExecutionRequest
  ): Promise<string | undefined> {
    const session = this.getOrCreateSession(workspaceId);
    if (heartbeatRequest.schedulePolicy.whenBusy === "skip") {
      // Idle-only delivery (default): a busy workspace misses this slot entirely.
      if (session.isBusy()) {
        throw new Error(
          "Failed to execute heartbeat: Workspace is busy; idle-only send was skipped."
        );
      }
      if (session.hasQueuedMessages()) {
        throw new Error(
          "Failed to execute heartbeat: Workspace has queued user input; idle-only send was skipped."
        );
      }
    } else {
      // Queue modes deliver through the message queue only while a turn is actively
      // streaming. A non-empty queue instead wins the slot outright: merging a heartbeat
      // into queued user input would clobber that queue's send options (MessageQueue
      // dispatches with the latest options, so the user's queued turn could run with the
      // heartbeat's model/agent), and parking a heartbeat in an idle session's queue
      // deadlocks descendant-task terminal wake-ups — they defer while the owner has
      // queued messages, and an idle queue only drains at the next turn boundary, which
      // would then never come. This also coalesces: a still-pending queued heartbeat is
      // itself a queued message, so the next firing consumes its slot quietly here.
      if (session.hasQueuedMessages()) {
        log.info("Skipped heartbeat enqueue: queued messages own the next turn", {
          workspaceId,
          hadQueuedHeartbeat: session.hasQueuedDedupeKey(HEARTBEAT_QUEUE_DEDUPE_KEY),
        });
        return "queued_messages";
      }
      if (session.isBusy()) {
        return this.queueHeartbeatMessage(workspaceId, heartbeatRequest);
      }
      // Active descendant tasks alone leave the session idle — fall through to immediate
      // dispatch: the child's terminal wake defers during the heartbeat turn and delivers
      // right after it, so nothing is preempted and nothing deadlocks.
    }

    log.info("Executing heartbeat", {
      workspaceId,
      contextMode: heartbeatRequest.contextMode,
      model: heartbeatRequest.sendOptions.model,
      agentId: heartbeatRequest.sendOptions.agentId,
    });

    if (heartbeatRequest.contextMode === "normal") {
      await this.dispatchHeartbeatMessage(workspaceId, heartbeatRequest);
      return;
    }
    await this.dispatchWithContextMode(workspaceId, heartbeatRequest.contextMode, {
      label: "heartbeat",
      followUp: heartbeatRequest.followUp,
      resetBoundaryText: HEARTBEAT_RESET_BOUNDARY_MESSAGE,
      compactingStatus: { emoji: "💓", message: "Compacting before heartbeat..." },
      // The compaction or the reset boundary is the heartbeat's work: refuse it once the
      // heartbeat is off. A compaction's follow-up turn is re-checked at its own dispatch.
      admissionStale: heartbeatRequest.firingStale,
      onAccepted: heartbeatRequest.onAccepted,
    });
  }

  /**
   * Sends a follow-up after shrinking the context: "compact" summarizes the history first,
   * "reset" appends a boundary the model sees as the start of the context. Shared by
   * heartbeats and durable watcher wakes; both refuse a busy workspace and never queue.
   */
  private async dispatchWithContextMode(
    workspaceId: string,
    mode: Exclude<HeartbeatContextMode, "normal">,
    dispatch: ContextModeDispatch
  ): Promise<void> {
    switch (mode) {
      case "compact":
        await this.dispatchCompactionBeforeFollowUp(workspaceId, dispatch);
        return;
      case "reset": {
        const session = this.getOrCreateSession(workspaceId);
        const appendResult = await session.appendHeartbeatContextResetBoundary({
          boundaryText: dispatch.resetBoundaryText,
          pendingFollowUp: dispatch.followUp,
          // Re-checked across the append's awaits, up to the boundary's publication.
          heartbeatOff: dispatch.admissionStale,
        });
        if (!appendResult.success) {
          throw new Error(`Failed to execute ${dispatch.label}: ${appendResult.error}`);
        }
        // The published boundary is the send's first effect.
        await dispatch.onAccepted();

        const dispatched = await session.dispatchPendingCompactionFollowUpIfNeeded(
          appendResult.data.summaryMessageId
        );
        if (!dispatched) {
          log.info(`Skipped ${dispatch.label} follow-up after reset boundary`, {
            workspaceId,
            contextMode: mode,
          });
        }
        return;
      }
      default: {
        const exhaustiveContextMode: never = mode;
        throw new Error(`Unhandled context mode: ${String(exhaustiveContextMode)}`);
      }
    }
  }

  private async buildHeartbeatRequest(
    workspaceId: string,
    hooks: Pick<HeartbeatExecutionRequest, "firingStale" | "onAccepted">
  ): Promise<HeartbeatExecutionRequest> {
    const { sendOptions, heartbeatMessage, contextMode, schedulePolicy, intervalMs } =
      await this.buildHeartbeatSendOptions(workspaceId);

    const activity = await this.extensionMetadata.getSnapshot(workspaceId);
    const idleMs =
      typeof activity?.recency === "number"
        ? Math.max(0, Date.now() - activity.recency)
        : HEARTBEAT_DEFAULT_INTERVAL_MS;
    const idleDuration = this.formatIdleDuration(idleMs);
    // Fixed-interval heartbeats are wall-clock scheduled, so "idle for approximately X"
    // would be wrong (the workspace may not have been idle at all). Only the lead varies by
    // trigger; the custom `message` override still replaces only the body, never the lead.
    const heartbeatLead =
      schedulePolicy.trigger === "interval"
        ? `[Scheduled heartbeat] This is a scheduled check-in that fires every ${formatHeartbeatInterval(intervalMs)}.`
        : `[Heartbeat] This workspace has been idle for approximately ${idleDuration}.`;
    const heartbeatBody = heartbeatMessage ?? HEARTBEAT_DEFAULT_MESSAGE_BODY;
    const heartbeatPrompt = `${heartbeatLead} ${heartbeatBody}`;

    assert(
      typeof sendOptions.agentId === "string" && sendOptions.agentId.trim().length > 0,
      "Heartbeat requests require a resolved agentId"
    );

    const muxMetadata: Extract<MuxMessageMetadata, { type: "heartbeat-request" }> = {
      type: "heartbeat-request",
      source: "heartbeat",
      requestedModel: sendOptions.model,
      displayStatus: { emoji: "💓", message: "Heartbeat check..." },
      // The slot's fire time. Queue-mode deliveries persist the history row after the
      // busy turn ends, so restart anchoring reads this instead of the row timestamp.
      firedAt: Date.now(),
    };

    return {
      contextMode,
      schedulePolicy,
      sendOptions,
      heartbeatPrompt,
      muxMetadata,
      ...hooks,
      followUp: {
        text: heartbeatPrompt,
        model: sendOptions.model,
        agentId: sendOptions.agentId,
        ...pickPreservedSendOptions(sendOptions),
        muxMetadata,
        dispatchOptions: { requireIdle: true },
      },
    };
  }

  /**
   * Deliver a heartbeat that fired while a turn was actively streaming through the message
   * queue. Only used for whenBusy queue modes ("tool-end" / "turn-end"); the caller has
   * already ruled out queued messages (a non-empty queue wins the slot instead). Returns the
   * reason when the firing consumed its slot quietly without a send.
   */
  private async queueHeartbeatMessage(
    workspaceId: string,
    heartbeatRequest: HeartbeatExecutionRequest
  ): Promise<string | undefined> {
    const whenBusy = heartbeatRequest.schedulePolicy.whenBusy;
    assert(whenBusy !== "skip", "queueHeartbeatMessage requires a queue whenBusy mode");

    // The awaiting_interactive_input eligibility gate only sees committed history, but a
    // mid-stream ask_user_question lives in partial.json until the turn commits — so the
    // delivery path must re-check the live manager. A scheduled check-in must never disturb
    // a user-facing prompt; consume the slot quietly instead (like the coalescing skip).
    if (askUserQuestionManager.getLatestPending(workspaceId) != null) {
      log.info("Skipped heartbeat enqueue: an interactive question is pending", {
        workspaceId,
      });
      return "awaiting_interactive_input";
    }

    // compact/reset boundaries cannot be applied mid-turn, so a busy firing downgrades to a
    // plain queued message for this slot. Idle firings keep honoring contextMode.
    if (heartbeatRequest.contextMode !== "normal") {
      log.info("Busy heartbeat delivery downgrades contextMode to normal for this firing", {
        workspaceId,
        contextMode: heartbeatRequest.contextMode,
      });
    }

    log.info("Queueing heartbeat for busy workspace", {
      workspaceId,
      queueDispatchMode: whenBusy,
    });

    const sendResult = await this.sendMessage(
      workspaceId,
      heartbeatRequest.heartbeatPrompt,
      {
        ...heartbeatRequest.sendOptions,
        muxMetadata: heartbeatRequest.muxMetadata,
        queueDispatchMode: whenBusy,
      },
      {
        acceptanceOrigin: "automatic",
        // Heartbeats run in background; avoid mutating auto-resume counters.
        skipAutoResumeReset: true,
        // Backend-initiated maintenance turn: do not treat as explicit user re-engagement.
        synthetic: true,
        // If the stream ends between the caller's isBusy check and this send, the message
        // dispatches immediately — the workspace is idle then, so that is the right outcome.
        // The dedupe key guards the opposite race: a heartbeat queued mid-flight coalesces
        // instead of double-queueing.
        queueDedupeKey: HEARTBEAT_QUEUE_DEDUPE_KEY,
        // And if a user send queued during this method's awaits, it owns the slot — the
        // caller's queue-emptiness check is re-verified at the enqueue point.
        yieldToQueuedMessages: true,
        // Re-checked at the enqueue point and again when the queue drains, so a heartbeat turned
        // off meanwhile (here, by another backend, or before dropQueuedHeartbeat ran) never
        // starts. A refusal at the drain re-runs the goal-advancement wake path (G4).
        admissionStale: heartbeatRequest.firingStale,
        onAccepted: heartbeatRequest.onAccepted,
      }
    );

    if (!sendResult.success) {
      throw new Error(
        `Failed to execute heartbeat: ${this.formatSendMessageError(sendResult.error)}`
      );
    }
  }

  private async dispatchHeartbeatMessage(
    workspaceId: string,
    heartbeatRequest: HeartbeatExecutionRequest
  ): Promise<void> {
    const whenBusy = heartbeatRequest.schedulePolicy.whenBusy;
    const sendResult = await this.sendMessage(
      workspaceId,
      heartbeatRequest.heartbeatPrompt,
      {
        ...heartbeatRequest.sendOptions,
        muxMetadata: heartbeatRequest.muxMetadata,
        // Queue whenBusy modes tolerate a busy race between the idle check and this send:
        // the heartbeat queues at the requested boundary instead of being dropped.
        ...(whenBusy !== "skip" ? { queueDispatchMode: whenBusy } : {}),
      },
      {
        acceptanceOrigin: "automatic",
        // Heartbeats run in background; avoid mutating auto-resume counters.
        skipAutoResumeReset: true,
        // Backend-initiated maintenance turn: do not treat as explicit user re-engagement.
        synthetic: true,
        // whenBusy "skip": if the workspace became active after eligibility checks, skip
        // instead of queueing stale maintenance work for later. Queue modes instead queue on
        // that race, deduped against an already-pending heartbeat and yielding to any user
        // input that queued first (queued messages own the slot).
        ...(whenBusy === "skip"
          ? { requireIdle: true }
          : { queueDedupeKey: HEARTBEAT_QUEUE_DEDUPE_KEY, yieldToQueuedMessages: true }),
        // Turned off during the send's own awaits, or while queued on a busy race.
        admissionStale: heartbeatRequest.firingStale,
        onAccepted: heartbeatRequest.onAccepted,
      }
    );

    if (!sendResult.success) {
      throw new Error(
        `Failed to execute heartbeat: ${this.formatSendMessageError(sendResult.error)}`
      );
    }
  }

  private async dispatchCompactionBeforeFollowUp(
    workspaceId: string,
    dispatch: ContextModeDispatch
  ): Promise<void> {
    const compactionSendOptions = await this.buildIdleCompactionSendOptions(workspaceId);
    const compactionMuxMetadata: MuxMessageMetadata = {
      type: "compaction-request",
      rawCommand: "/compact",
      commandPrefix: "/compact",
      parsed: {
        model: compactionSendOptions.model,
        followUpContent: dispatch.followUp,
      },
      requestedModel: compactionSendOptions.model,
      source: "idle-compaction",
      displayStatus: dispatch.compactingStatus,
    };

    const sendResult = await this.sendMessage(
      workspaceId,
      buildCompactionMessageText({ followUpContent: dispatch.followUp }),
      {
        ...compactionSendOptions,
        muxMetadata: compactionMuxMetadata,
      },
      {
        acceptanceOrigin: "automatic",
        skipAutoResumeReset: true,
        synthetic: true,
        requireIdle: true,
        admissionStale: dispatch.admissionStale,
        onAccepted: dispatch.onAccepted,
      }
    );

    if (!sendResult.success) {
      throw new Error(
        `Failed to execute ${dispatch.label}: ${this.formatSendMessageError(sendResult.error)}`
      );
    }
  }

  private formatSendMessageError(error: SendMessageError): string {
    return typeof error === "object" && error !== null
      ? "raw" in error && typeof error.raw === "string"
        ? error.raw
        : "message" in error && typeof error.message === "string"
          ? error.message
          : "type" in error && typeof error.type === "string"
            ? error.type
            : JSON.stringify(error)
      : String(error);
  }

  /**
   * Send options for internal, user-attributed sends that have no composer behind them (artifact
   * interactions): the workspace's selected agent and its resolved model, without persisting AI
   * settings. Same resolution as heartbeats.
   */
  async getDefaultSendOptions(
    workspaceId: string,
    defaults?: { agentId?: string; defaultModel?: string }
  ): Promise<SendMessageOptions> {
    return (await this.buildHeartbeatSendOptions(workspaceId, defaults)).sendOptions;
  }

  private async buildHeartbeatSendOptions(
    workspaceId: string,
    defaults?: { agentId?: string; defaultModel?: string }
  ): Promise<{
    sendOptions: SendMessageOptions;
    heartbeatMessage: string | undefined;
    contextMode: HeartbeatContextMode;
    schedulePolicy: HeartbeatSchedulePolicy;
    intervalMs: number;
  }> {
    const config = this.config.loadConfigOrDefault();
    const workspaceMatch = this.config.findWorkspace(workspaceId);

    const workspaceEntry = findWorkspaceByIdOrPath(config, workspaceId, workspaceMatch);

    const activity = await this.extensionMetadata.getSnapshot(workspaceId);

    const { agentId: requestedAgent, defaultModel } = defaults ?? {};
    const agentId = normalizeAgentId(
      requestedAgent ?? workspaceEntry?.agentId,
      WORKSPACE_DEFAULTS.agentId
    );
    const agentSettings = workspaceEntry?.aiSettingsByAgent?.[agentId];

    // Unified interactive resolution for the workspace's selected agent: its
    // bucket, configured/definition defaults and the declared base chain, then
    // the legacy workspace settings and activity snapshot as fallback layers.
    const resolved = await resolveNodeAgentAiSettings({
      agentId,
      profile: "interactive",
      cfg: config,
      providersConfig: this.aiService.getProvidersConfig(),
      targetWorkspaceSettings: agentSettings
        ? targetWorkspaceBucketToLayer(agentSettings)
        : undefined,
      fallbacks: [
        ...(workspaceEntry?.aiSettings
          ? [
              {
                model: workspaceEntry.aiSettings.model,
                thinkingLevel: coerceThinkingLevel(workspaceEntry.aiSettings.thinkingLevel),
                reasoningMode: coerceOpenAIReasoningMode(workspaceEntry.aiSettings.reasoningMode),
                serviceTier: ServiceTierSchema.safeParse(workspaceEntry.aiSettings.serviceTier)
                  .data,
              },
            ]
          : []),
        // Activity snapshots do not carry reasoningMode.
        {
          model: activity?.lastModel ?? undefined,
          thinkingLevel: coerceThinkingLevel(activity?.lastThinkingLevel),
        },
      ],
      defaultModel: defaultModel ?? WORKSPACE_DEFAULTS.model,
      definitionContext: await this.getAgentDefinitionContext(workspaceId, config),
    });

    return {
      sendOptions: {
        model: resolved.selected.model,
        agentId,
        // Effective (clamped) thinking: this internal request skips
        // persistence, so there is no user preference to preserve.
        thinkingLevel: resolved.effective.thinkingLevel,
        ...(resolved.selected.reasoningMode != null
          ? { reasoningMode: resolved.selected.reasoningMode }
          : {}),
        ...(resolved.selected.serviceTier != null
          ? { serviceTier: resolved.selected.serviceTier }
          : {}),
        maxOutputTokens: undefined,
        // Heartbeats should not mutate persisted workspace AI defaults.
        skipAiSettingsPersistence: true,
      },
      heartbeatMessage:
        sanitizeHeartbeatMessage(workspaceEntry?.heartbeat?.message) ??
        sanitizeHeartbeatMessage(config.heartbeatDefaultPrompt),
      contextMode: sanitizeHeartbeatContextMode(workspaceEntry?.heartbeat?.contextMode),
      schedulePolicy: resolveHeartbeatSchedulePolicy(workspaceEntry?.heartbeat),
      intervalMs: sanitizeHeartbeatIntervalMs(
        workspaceEntry?.heartbeat?.intervalMs,
        this.getHeartbeatDefaultIntervalMsFromConfig(config)
      ),
    };
  }

  private formatIdleDuration(ms: number): string {
    assert(Number.isFinite(ms) && ms >= 0, "formatIdleDuration requires a non-negative ms value");

    if (ms < 60_000) {
      return "less than a minute";
    }

    if (ms < 3_600_000) {
      const minutes = Math.round(ms / 60_000);
      return `${minutes} minute${minutes === 1 ? "" : "s"}`;
    }

    if (ms < 86_400_000) {
      const hours = Math.round(ms / 3_600_000);
      return `${hours} hour${hours === 1 ? "" : "s"}`;
    }

    const days = Math.round(ms / 86_400_000);
    return `${days} day${days === 1 ? "" : "s"}`;
  }
}
