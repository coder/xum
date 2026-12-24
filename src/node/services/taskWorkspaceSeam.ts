import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import { SUBAGENT_FAILURE_FOOTER } from "@/common/utils/subagentFailureEnvelope";
import type { StartupRecoveryState } from "./startupRecovery";
import type { CoderWorkspaceArchiveBehavior } from "@/common/config/coderArchiveBehavior";
import type { WorktreeArchiveBehavior } from "@/common/config/worktreeArchiveBehavior";
import type { ExperimentId } from "@/common/constants/experiments";
import type { GoalSyntheticMessageKind, TaskTurnKind } from "@/constants/goals";
import type { ArchivePreflightResult, ArchiveWorkspaceResponse } from "@/common/orpc/schemas/api";
import type { FilePart, SendMessageOptions, WorkspaceChatMessage } from "@/common/orpc/types";
import type { SendMessageAccepted, SendMessageError } from "@/common/types/errors";
import type {
  MuxMessage,
  MuxMessageMetadata,
  WorkspaceTurnTaskCorrelation,
} from "@/common/types/message";
import type { Result } from "@/common/types/result";
import type { LeftoverProcesses } from "@/node/runtime/leftoverProcesses";
import type {
  ExitWakeScope,
  RunningExitWakeProcess,
} from "@/node/services/backgroundProcessManager";
import type { JobActivity } from "@/node/utils/processGroupActivity";
import type { RetiredExitWake } from "@/node/services/bashMonitorWakeReconciler";
import type { StreamErrorRecoveryOutcome } from "@/node/services/agentSession";
import type { TurnId } from "@/node/services/turnCoordinator";
import type { TurnStreamHandle } from "./streamManager";
import type { SendIdentity } from "@/node/services/sendIds";
import type { RuntimeConfig } from "@/common/types/runtime";
import type {
  FrontendWorkspaceMetadata,
  WorkspaceMetadata,
  WorkspaceRemovalDescendant,
  WorkspaceRemoveWarning,
} from "@/common/types/workspace";
import type { AgentAiSettingsLayerValues } from "@/common/types/agentAiSettings";
import type {
  OpenAIReasoningMode,
  ParsedThinkingInput,
  ThinkingLevel,
} from "@/common/types/thinking";
import type {
  TerminalAttentionNotification,
  TerminalAttentionOutcome,
} from "@/node/services/terminalAttentionStore";
import assert from "@/common/utils/assert";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import type { QueueCutCutter } from "@/node/services/messageQueue";
import type { z } from "zod";
import strictAssert from "node:assert/strict";
import type { BackgroundWorkAttentionPolicy } from "@/common/types/backgroundWorkAttention";
import {
  SUBAGENT_FAILURE_ENVELOPE_TAG,
  formatSubagentReportEnvelope,
} from "@/common/utils/subagentReportEnvelope";
import { resolvePersistedAgentId } from "@/common/utils/agentIds";
import type { WorkflowRunStatus } from "@/common/types/workflow";
import type {
  TaskIsolation,
  TaskWorkspaceLifecycleToolTargetResultSchema,
} from "@/common/utils/tools/toolDefinitions";
import type {
  WorkspaceTurnTaskHandleRecord,
  WorkspaceTurnTaskStatus,
} from "@/node/services/taskHandleStore";

/**
 * One-directional service ports keep task and workspace orchestration from depending on each
 * other's concrete class. Host call placement intentionally stays at the race-hardened sinks and
 * admission gates; this seam is the leverage point for any later control-flow inversion.
 */

export type AgentTaskStatus = NonNullable<WorkspaceConfigEntry["taskStatus"]>;

export type TaskKind = "agent";

/**
 * Resolved per-agent AI settings (canonical model + optional thinking level).
 *
 * `thinkingLevel` is optional because internal callers read these settings off of
 * partial workspace metadata where the field may be missing on older entries.
 */
export interface ResolvedWorkspaceAiSettings {
  model: string;
  thinkingLevel?: ThinkingLevel;
  /** OpenAI pro reasoning mode; per-workspace choice inherited by spawned tasks. */
  reasoningMode?: OpenAIReasoningMode;
  serviceTier?: ServiceTier;
}

export type WorkspaceLifecycleResult = z.infer<typeof TaskWorkspaceLifecycleToolTargetResultSchema>;

export interface TaskCreateArgs {
  parentWorkspaceId: string;
  kind: TaskKind;
  /** Preferred identifier (matches agent definition id). */
  agentId?: string;
  /** @deprecated Legacy alias for agentId (kept for on-disk compatibility). */
  agentType?: string;
  prompt: string;
  /** Human-readable title for the task (displayed in sidebar) */
  title: string;
  modelString?: string;
  /**
   * Explicit thinking override. Named levels apply directly; a numeric index is
   * deferred (ParsedThinkingInput) and resolved against the chosen model's policy
   * in resolveTaskAISettings, mirroring the UI's `/model+level` semantics.
   */
  thinkingLevel?: ParsedThinkingInput;
  /** Explicit speed override (the task tool's `speed`, or a `-fast` model slug). */
  serviceTier?: ServiceTier;
  /**
   * Workspace isolation for this task. "none" runs the sub-agent directly in the parent
   * workspace's checkout (shared working tree, no fork) on runtimes that support it; defaults to
   * "fork" (isolated copy) when omitted. Ignored (treated as "fork") on unsupported runtimes.
   */
  isolation?: TaskIsolation;
  /** Desktop sharing is independent of checkout isolation. */
  desktop?: "shared" | "isolated";
  parentRuntimeAiSettings?: { modelString?: string; thinkingLevel?: ThinkingLevel };
  /**
   * Model-refusal policy persisted on the child workspace. "fail" opts the task
   * out of configured model-fallback chains so a refusal settles terminally
   * (workflow verifier steps demand honest failure). Defaults to "fallback".
   */
  onRefusal?: "fail" | "fallback";
  /** Shared grouping metadata when one tool call spawns multiple sibling tasks. */
  bestOf?: {
    groupId: string;
    index: number;
    total: number;
  };
  workflowTask?: {
    runId: string;
    stepId: string;
    workflowName?: string;
    outputSchema?: unknown;
  };
  /**
   * How the owner's stream-end treats this task while it is active. Derived from
   * launch intent: `run_in_background: true` -> "notify_on_terminal" (non-blocking
   * with terminal wake-up); foreground/default -> "blocking_until_terminal".
   * Defaults to blocking when omitted.
   */
  attentionPolicy?: BackgroundWorkAttentionPolicy;
  /**
   * The spawning turn's context carried project skill content (request rows
   * or a read earlier in its stream): stamped on the child's opening row so
   * the child's provenance tracking inherits it.
   */
  carriesProjectSkillContent?: boolean;
  /**
   * Direct create only (createMany takes its own): once aborted, the create refuses at its gate,
   * before it counts, forks or writes a row. A create past the gate finishes as before.
   */
  abortSignal?: AbortSignal;
}

export function formatSubagentReportUserMessage(params: {
  childWorkspaceId: string;
  agentType: string;
  title: string;
  reportMarkdown: string;
  status: "in_progress" | "completed";
  lateAfter?: string;
  executionVersion?: string;
  executionId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  structuredOutput?: unknown;
}): string {
  strictAssert(params.childWorkspaceId.length > 0, "subagent report message requires child id");
  strictAssert(params.agentType.length > 0, "subagent report message requires agent type");
  strictAssert(params.title.length > 0, "subagent report message requires title");
  strictAssert(params.reportMarkdown.length > 0, "subagent report message requires markdown");

  return formatSubagentReportEnvelope({
    taskId: params.childWorkspaceId,
    agentType: params.agentType,
    status: params.status,
    title: params.title,
    reportMarkdown: params.reportMarkdown,
    ...(params.lateAfter != null ? { lateAfter: params.lateAfter } : {}),
    ...(params.executionVersion != null ? { executionVersion: params.executionVersion } : {}),
    ...(params.executionId != null ? { executionId: params.executionId } : {}),
    ...(params.model != null ? { model: params.model } : {}),
    ...(params.thinkingLevel != null ? { thinkingLevel: params.thinkingLevel } : {}),
    ...(params.structuredOutput !== undefined ? { structuredOutput: params.structuredOutput } : {}),
  });
}

// Failure twin of formatSubagentReportUserMessage: terminal child failures are
// delivered into the parent context as an explicit failure block (never as a
// report) so a later wake-up — by ANY sibling's settlement — cannot present the
// fanout as fully successful.
export function formatSubagentFailureUserMessage(params: {
  childWorkspaceId: string;
  agentType: string;
  executionVersion?: string;
  executionId?: string;
  errorType: string;
  errorMessage: string;
}): string {
  strictAssert(params.childWorkspaceId.length > 0, "subagent failure message requires child id");
  strictAssert(params.agentType.length > 0, "subagent failure message requires agent type");
  strictAssert(params.errorMessage.length > 0, "subagent failure message requires error message");

  return [
    SUBAGENT_FAILURE_ENVELOPE_TAG,
    `<task_id>${params.childWorkspaceId}</task_id>`,
    ...(params.executionVersion != null
      ? [`<execution_version>${params.executionVersion}</execution_version>`]
      : []),
    ...(params.executionId != null ? [`<execution_id>${params.executionId}</execution_id>`] : []),
    `<agent_type>${params.agentType}</agent_type>`,
    `<error_type>${params.errorType}</error_type>`,
    "<error_message>",
    params.errorMessage,
    "</error_message>",
    // Older clients require this exact terminator to render persisted failures.
    SUBAGENT_FAILURE_FOOTER,
    "</mux_subagent_failure>",
  ].join("\n");
}

export function terminalAttentionOutcome(
  status: WorkflowRunStatus | WorkspaceTurnTaskStatus
): TerminalAttentionOutcome {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return "error";
  }
}

export interface BackgroundableForegroundWaiter {
  taskId: string;
  reject: (error: Error) => void;
  cleanup: () => void;
  requestingWorkspaceId?: string;
  backgroundOnMessageQueued: boolean;
}

// Task-recovery paths must stay deterministic and editing-capable even when
// workspace/default agent preferences evolve (e.g., auto router defaults).
export const TASK_RECOVERY_FALLBACK_AGENT_ID = "exec";

export function resolveTaskAgentIdForResume(workspace: {
  agentId?: string;
  agentType?: string;
  parentWorkspaceId?: string | null;
}): string {
  return resolvePersistedAgentId(workspace, TASK_RECOVERY_FALLBACK_AGENT_ID);
}

/**
 * In-memory cut-attribution state captured synchronously when a stream-end
 * event is handled, BEFORE any awaits. handleStreamEnd performs async
 * persistence and attention work ahead of settlement, during which the child
 * session can dispatch further queued turns; classifying from live state at
 * that later point could attribute the cut to an input that engaged only
 * after the real cutter (e.g. a same-owner follow-up dispatched after a
 * manual message's turn failed instantly), wrongly suppressing the
 * notification for the real manual/cross-owner supersede. The snapshot pins
 * attribution to the state observed at the ended stream's own event.
 */
export interface QueueCutAttributionSnapshot {
  /** Session turn observed at emission, not after the task event lock is acquired. */
  turnGeneration?: symbol;
  activeStream: { messageId: string; muxMetadata: unknown } | undefined;
  cutter: QueueCutCutter | undefined;
  hasPendingQueuedOrPreparingTurn: boolean;
}

export function getIsoNow(): string {
  return new Date().toISOString();
}

/**
 * A removal bound to the task attempt its caller confirmed (#4478): WorkspaceService.remove
 * refuses when the row names another attempt by the time it closes admission.
 */
export interface RemovalAttemptBinding {
  expectedAttemptId: string | undefined;
}

/** keepBranch: remove only the checkout, e.g. undoing a creation that reused a branch (#4819). */
export interface RemovalCheckoutOptions {
  keepBranch?: boolean;
  /** Exact unknown record paths the user accepts for this removal only. */
  acknowledgedUnknownProcessRecords?: string[];
  /**
   * The caller already holds this workspace's structural mutation gate: a parent removal gates
   * its whole sub-agent tree before removing any of it (#4477).
   */
  mutationGateHeld?: boolean;
  /**
   * A sub-agent removal (task_remove, the user's sub-agent removal): after the background
   * cleanup and before the checkout deletion, list the processes the workspace left running,
   * without stopping them (leftoverProcesses.ts). A root workspace's removal does not set it.
   */
  checkLeftoverProcesses?: boolean;
}

/**
 * What a model-facing archive would lose across the tree it cascades over (#4930): the untracked
 * paths of the target itself and of each sub-agent whose snapshot archive cannot preserve them.
 */
export interface ArchiveCascadePreflight {
  targetPaths: string[];
  subagents: Array<{ workspaceId: string; title: string; paths: string[] }>;
  /**
   * Sub-agents whose checkout the "delete" policy deletes, with the branch that keeps their
   * commits. Present only for a forced archive: otherwise the preflight refuses instead.
   */
  deletedCheckouts?: Array<{ workspaceId: string; title: string; branch: string }>;
}

export interface ArchiveWorkspaceOptions {
  /** User-reviewed record paths only. Never supplied by automatic or model-facing archives. */
  acknowledgedUnknownProcessRecords?: string[];
  /** Refuse if archiving the named workspace would also archive descendants or discard side chats. */
  singleWorkspaceOnly?: boolean;
  /**
   * Stop the descendants that still run, then archive them with the workspace. Only the user's
   * archive sets it: an automatic or model-facing archive must refuse instead of ending work
   * nobody asked it to end.
   */
  stopActiveDescendants?: boolean;
  /**
   * Per sub-agent workspace ID, the untracked paths the user confirmed losing to its snapshot
   * archive. Only the user's archive sets it: no tool acknowledgement can approve losing a
   * sub-agent's work (#4930).
   */
  acknowledgedSubagentUntrackedPaths?: Record<string, string[]>;
  /**
   * The sub-agent workspace IDs whose checkout the "delete" behavior may delete although
   * forbidWorktreeCheckoutDeletion is off. A forced archive lists them under its locks, so a
   * sub-agent that appears later (another backend created it) is refused, like the untracked
   * files nobody acknowledged. Without a list, forbidWorktreeCheckoutDeletion alone decides.
   */
  acknowledgedSubagentCheckoutDeletions?: string[];
  /**
   * Refuse to archive when the effective worktree archive behavior would delete the checkout
   * ("delete"). Model-facing callers set this so a concurrent settings flip cannot turn an
   * agent-driven archive into an unconfirmed checkout deletion; enforced against the same
   * behavior read that drives the snapshot/deletion decisions.
   */
  forbidWorktreeCheckoutDeletion?: boolean;
  /**
   * Refuse to archive when live user activity exists at the sink (a stream, a send still in
   * its pre-admission window, queued/preparing turns, terminal sessions, or an attached
   * desktop viewer/popout). Model-facing callers set this so an agent-driven archive fails
   * closed instead of silently terminating user work that started after the caller's earlier
   * activity check.
   * Checked synchronously in the same block that marks the workspace as archiving, pairing
   * with sendMessage's synchronous entry guards: whichever side runs first is observed by the
   * other. Also holds the session's turn admission for the rest of the archive so a queued
   * entry cannot dispatch through AgentSession's internal send path (which bypasses
   * WorkspaceService.sendMessage) into the workspace mid-archive. The user-driven archive
   * path intentionally omits this and keeps its stop-activity semantics.
   */
  refuseLiveUserActivity?: boolean;
  /**
   * Behavior snapshot read by the caller before it committed to the archive (e.g. before
   * interrupting active turns). The sink uses it for every snapshot/deletion decision instead
   * of re-reading config, so a concurrent settings flip cannot change archive eligibility
   * between the caller's checks and the sink — e.g. flipping keep → snapshot after turns were
   * interrupted would otherwise bounce with requires_confirmation, stranding destroyed work.
   */
  worktreeArchiveBehaviorOverride?: WorktreeArchiveBehavior;
  /**
   * Refuse to archive when the Coder workspace-on-archive policy would permanently delete a
   * dedicated (mux-created) remote Coder workspace via the before-archive hook. Unarchive
   * does not recreate deleted Coder workspaces, so a model-facing "reversible" archive must
   * fail closed instead; route that policy through user-mediated archive.
   */
  forbidCoderWorkspaceDeletion?: boolean;
  /**
   * Coder archive-policy snapshot read by the caller before it committed to the archive (e.g.
   * before deciding interrupt_active eligibility and interrupting turns). Mirrors
   * worktreeArchiveBehaviorOverride: the sink's deletion guard and the before-archive hook honor
   * this same read, so a keep → stop/delete settings flip after the caller's checks cannot make
   * the sink run (or refuse on) a remote stop/deletion the caller never admitted — which would
   * otherwise strand already-interrupted turns behind a failed archive.
   */
  coderWorkspaceArchiveBehaviorOverride?: CoderWorkspaceArchiveBehavior;
  /**
   * The caller already holds this workspace's structural mutation gate: a parent archive gates
   * its sub-agent tree before archiving any of it (#4477).
   */
  mutationGateHeld?: boolean;
}

export interface WorkspaceLiveActivity {
  streaming: boolean;
  /** Queued or dispatching (PREPARING) messages that would start a stream after archive. */
  queuedMessages: boolean;
  /**
   * Detached background bash processes still running (sync snapshot; may briefly read
   * stale-running until the next lazy refresh — callers wanting freshness should await
   * hasRunningBackgroundBashProcesses first).
   */
  backgroundBashProcesses: boolean;
  terminalSessions: boolean;
  /**
   * A desktop startup, browser viewer, or popout window attached to this workspace's desktop.
   * A bare idle desktop process is intentionally excluded (see
   * DesktopSessionManager.hasAttachedViewers).
   */
  desktopViewers: boolean;
}

/** Who requested acceptance, independent of transcript visibility and provider billing. */
export type TurnAcceptanceOrigin = "manual" | "automatic";

export interface CliSendReceipt {
  requestId: string;
  /** Wait inside the accepted preparation, where a Stop or disposal can still cancel startup. */
  beforeStart?: (signal: AbortSignal) => Promise<void>;
  /** Legacy task guidance settles with the task. New sends follow their own engine turn. */
  onDispatch?: (handle: TurnStreamHandle) => Promise<void>;
}

export interface SendMessageInternalOptions {
  /** Recheck submission authority at handoff. A queued turn outlives its submitting connection. */
  assertSubmissionActive?: () => void;
  /** A receipted send owns one dispatch, never a composer draft. Observe its exact engine handle. */
  cliReceipt?: CliSendReceipt;
  /**
   * True when this send is a QUEUE-DISPATCHED entry (sendQueuedMessages):
   * pre-stream gate rejections preserve the user row only then — the
   * composer already cleared on queue accept, so the row is the only
   * record. A direct renderer send gets its Err back and restores the
   * draft; preserving would double-record the prompt.
   */
  dequeued?: boolean;
  /**
   * Set only by the artifact-interaction sender (Artifacts M5b). Generic sends refuse
   * `muxMetadata.artifactInteraction`, so the "from artifact" label cannot be spoofed.
   */
  artifactInteraction?: true;
  /**
   * Idempotent sends: the ids a re-send carries (a held Retry reuses its original ids). Absent on
   * a new manual send: WorkspaceService assigns its id at entry. An automatic send carries only
   * the ids set here (a task launch's brief id); nothing is minted for it.
   */
  sendIdentities?: SendIdentity[];
  /** This send re-sends a held input: queued, it is never batched with other input. */
  resendsHeldInput?: true;
  acceptanceOrigin?: TurnAcceptanceOrigin;
  allowQueuedAgentTask?: boolean;
  skipAutoResumeReset?: boolean;
  synthetic?: boolean;
  /** Marks a synthetic send as an active-goal continuation turn. */
  goalContinuation?: boolean;
  /** Specific active-goal synthetic turn kind to persist on the user message. */
  goalKind?: GoalSyntheticMessageKind;
  /** Goal identity persisted alongside goalKind so reconciliation can scope the row. */
  goalId?: string;
  /**
   * Provenance of an automatic TaskService turn in a sub-agent workspace, persisted on the
   * user row and every replay path; gates set_goal (see TaskTurnKind).
   */
  taskTurnKind?: TaskTurnKind;
  /** Force Copilot billing classification to "agent" for internal sends. */
  agentInitiated?: boolean;
  /**
   * This send launches its turn: a user's send, a task's start or a delegated turn's start, where
   * a principal chose the agent (launchToolPolicy.ts). Every other send runs with at most the
   * tools of the workspace's last launch.
   */
  launchesTurn?: boolean;
  onAccepted?: () => Promise<void> | void;
  onCanceled?: (reason: string) => Promise<void> | void;
  onAcceptedPreStreamFailure?: (error: SendMessageError) => Promise<void> | void;
  cancelState?: { canceledBeforeAcceptance: boolean };
  /** Cancels a synthetic send even after it has left MessageQueue for PREPARING. */
  cancelSignal?: AbortSignal;
  /** Let a late `cancelSignal` abort withdraw the send after its rows are durable (see AgentSession). */
  withdrawAcceptedOnCancel?: boolean;
  /**
   * Synchronous staleness probe from the caller, re-evaluated at the real admission points
   * (the enqueue block and the session's turn-admission gates) in addition to the
   * context-mutation epoch. Peer agent sends use it so a user Stop or task_stop landing
   * during this method's awaits refuses the send instead of queueing a wake or resurrecting
   * the stopped task via markInterruptedTaskRunning.
   */
  admissionStale?: () => boolean;
  /**
   * Synthetic wakes whose caller restrictions or in-memory guards a durable compaction follow-up
   * cannot preserve skip on-send compaction (see AgentSession SendMessageInternalOptions).
   */
  skipOnSendCompaction?: boolean;
  /**
   * Obligation minted by TaskService for a send it fenced itself (task launch). When absent on a
   * send into an agent-task workspace, WorkspaceService asks TaskService for one at the session
   * handoff (admitTaskWorkspaceTurn) so every task-workspace send is accounted for.
   */
  turnAdmission?: TurnAdmissionToken;
  /**
   * Synthetic assistant rows persisted just before the turn's user row
   * (agent message payloads). Delivered atomically with the message —
   * queued alongside it when the workspace is busy — so they never land
   * inside another turn's PREPARING window (see AgentSession.sendMessage).
   */
  preTurnMessages?: MuxMessage[];
  /** Stamp the turn's user row as carrying project skill content (see AgentSession). */
  userRowCarriesProjectSkillContent?: boolean;
  /** Return once the user message is accepted; stream startup continues asynchronously. */
  startStreamInBackground?: boolean;
  /** When true, reject instead of queueing if the workspace is busy. */
  requireIdle?: boolean;
  /**
   * Set only by WorkspaceService.planReviewSubmitFeedback, the one send allowed to carry
   * plan-review muxMetadata (see carriesPlanReviewMetadata). Internal-only: no oRPC schema maps
   * onto these options, so external callers cannot set it.
   */
  planReviewFeedback?: true;
  /** Preserve workspace-turn correlation only when this send is the next continuation. */
  workspaceTurnContinuation?: boolean;
  /**
   * Coalescing for queued sends: drop the message when the same key is already queued. A keyed
   * send owns its queue entry, so it can be selectively superseded by key prefix.
   */
  queueDedupeKey?: string;
  /** Restore durable guidance behind a restarted question without dispatching a turn. */
  restoreQueued?: boolean;
  /**
   * For queued tool-end sends: enqueue ahead of hidden (non-user-authored) turn-end entries so
   * a background turn-end predecessor cannot hold this send until the turn ends naturally.
   * Never overtakes a user-authored entry. See MessageQueue.promoteAheadOfHiddenTurnEnd.
   */
  promoteAheadOfHiddenTurnEnd?: boolean;
  /**
   * For queued sends: quietly drop the message (success) when other messages are already
   * queued at enqueue time. Scheduled heartbeats use this so a user send racing the awaits
   * in this method keeps queue ownership — MessageQueue dispatches with the latest queued
   * options, so merging a heartbeat in would run the user's queued turn with the
   * heartbeat's model/agent.
   */
  yieldToQueuedMessages?: boolean;
  /**
   * For opportunistic promoted tool-end wakes (busy-owner sub-agent report cuts): quietly drop
   * the send (success) when another send is in preflight, or when, at the enqueue point, the
   * promoted entry would not become the queue head. Unlike yieldToQueuedMessages, hidden
   * turn-end entries do not block it. A preflight manual send is invisible to the queue but may
   * carry stricter caller restrictions; queued behind it, this wake would run after it with the
   * older grants it captured. The in-preflight recheck also rides the entry to its dispatch
   * gates, like the other preflight-yielding sends.
   */
  yieldToPreflightSends?: boolean;
  /**
   * An agent message (#4804): apply the target's agent-message hold preference at the
   * synchronous enqueue point, so a hold turned on during this method's awaits still makes the
   * queued entry turn-end. Callers resolve the preference before sending as well.
   */
  honorRecipientHold?: boolean;
}

export interface WorkspaceTurnHost {
  sendMessage(
    workspaceId: string,
    message: string,
    options: SendMessageOptions & { fileParts?: FilePart[] },
    internal?: SendMessageInternalOptions
  ): Promise<Result<SendMessageAccepted | undefined, SendMessageError>>;
  resumeStream(
    workspaceId: string,
    options: SendMessageOptions,
    internal?: {
      acceptanceOrigin?: TurnAcceptanceOrigin;
      allowQueuedAgentTask?: boolean;
      agentInitiated?: boolean;
      /** See SendMessageInternalOptions.turnAdmission. */
      turnAdmission?: TurnAdmissionToken;
      /** See SendMessageInternalOptions.taskTurnKind. */
      taskTurnKind?: TaskTurnKind;
    }
  ): Promise<Result<{ started: boolean }, SendMessageError>>;
  /**
   * `preserveUserInput`: hand queued manual sends back as held input (restore-to-input) instead
   * of discarding them; every entry still leaves the runnable queue.
   */
  clearQueue(
    workspaceId: string,
    options?: { cancelReason?: string; preserveUserInput?: boolean }
  ): Result<void>;
  /** Cancel the session's scheduled or starting auto-retry, as a user Stop does. Never throws. */
  abandonAutoRetry(workspaceId: string, reason: string): void;
  waitForIdleAndNoQueuedMessages(workspaceId: string): Promise<void>;
  /** See WorkspaceService.refuseUnavailableGoalTurnAgent (#5402). */
  refuseUnavailableGoalTurnAgent(
    workspaceId: string,
    options: Pick<SendMessageOptions, "agentId" | "disableWorkspaceAgents">,
    isCurrent?: () => boolean | Promise<boolean>
  ): Promise<string | null>;
  waitForPendingCompactionCompletionDecision(
    workspaceId: string,
    messageId: string
  ): Promise<boolean | undefined>;
  waitForPendingStreamErrorRecoveryDecision(
    workspaceId: string,
    messageId: string
  ): Promise<StreamErrorRecoveryOutcome | undefined>;
}

export interface TurnAdmissionHost {
  /**
   * Whether shutdown has latched the sessions (WorkspaceService.beginShutdown). Set before any
   * session refuses work, so a send that failed against the latch always observes it.
   */
  isShuttingDown(): boolean;
  acquireIdleTurnExclusion(workspaceId: string): Result<Disposable>;
  getStartupRecoveryState(workspaceId: string): Promise<StartupRecoveryState>;
  /**
   * Startup re-drive of a pending compaction follow-up. `internal.turnAdmission` is the
   * task-attempt obligation the caller bound for it (admitTaskWorkspaceTurn): carried to the
   * session's send as its token and staleness probe, so the follow-up is admitted under exactly
   * that attempt or refused. The caller disposes a token that produced no turn.
   */
  dispatchPendingCompactionFollowUp(
    workspaceId: string,
    internal?: { turnAdmission?: TurnAdmissionToken }
  ): Promise<Result<boolean>>;
  isBusyForMessage(workspaceId: string): boolean;
  hasQueuedMessages(workspaceId: string, dispatchMode?: "tool-end" | "turn-end"): boolean;
  /**
   * The user's manual input is queued or held (refused, unsent) in the workspace's session. Both
   * live only in that session, so removing the workspace would silently lose them.
   */
  hasPendingUserInput(workspaceId: string): boolean;
  /**
   * Whether a promoteAheadOfHiddenTurnEnd tool-end send would become the next dispatchable entry
   * (only hidden withdrawn entries stay ahead of it), so it would cut the active stream. False
   * while a user-authored entry, or a live tool-end entry that already cuts, would stay ahead.
   */
  promotedToolEndWouldLeadQueue(workspaceId: string): boolean;
  hasPendingQueuedOrPreparingTurn(workspaceId: string): boolean;
  /**
   * Re-run the workspace's idle queue drain. Called by the task layer when a stream-end decision
   * that held a queued entry (see TurnAdmissionToken.resolveDispatch) resolves; a no-op while a
   * turn is active or nothing is queued.
   */
  drainQueuedMessagesIfIdle(workspaceId: string): void;
  hasPendingAutoRetry(workspaceId: string): boolean;
  hasExhaustedAutoRetryLimit(workspaceId: string, errorType: string): boolean;
  hasPendingBashMonitorWakeContinuation(workspaceId: string): boolean;
  hasPendingWorkspaceTurnContinuation(
    workspaceId: string,
    metadata: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>
  ): boolean;
  hasQueuedWorkspaceTurn(workspaceId: string, handleId: string): boolean;
  removeQueuedWorkspaceTurn(
    workspaceId: string,
    handleId: string,
    options: { cancelReason: string }
  ): Result<boolean>;
  removeQueuedMessagesByDedupeKeyPrefix(
    workspaceId: string,
    prefix: string,
    options?: {
      cancelReason?: string;
      /**
       * Drop the entries without invoking their onCanceled/onAcceptedPreStreamFailure callbacks.
       * For supersession (the entry's source produced a later, authoritative message) rather than
       * withdrawal: a workspace-turn continuation the entry carried must not be settled as failed.
       */
      skipCancelCallbacks?: boolean;
    }
  ): Result<number>;
  getQueueCutCutter(workspaceId: string): QueueCutCutter | undefined;
  countQueuedAgentPeerMessages(workspaceId: string): number;
  getTurnGeneration(workspaceId: string): symbol | undefined;
  /** Terminal task settlement releases receipts even if their source event has not arrived. */
  clearQueueCutReceipts(workspaceId: string): void;
  /** Receipt of a host-selected queue cut (see QueueCutReceipt); undefined once released. */
  getQueueCutReceipt(workspaceId: string, entryId: string): QueueCutReceipt | undefined;
  /** The cut stream's own stream-end has been classified; the receipt may now release. */
  markQueueCutSourceHandled(workspaceId: string, entryId: string): void;
  /**
   * Consume-once disposition for a successor that will never run. Returns true only for the
   * call that flipped `disposed`; a later caller must not run recovery again.
   */
  disposeQueueCut(workspaceId: string, entryId: string): boolean;
  /** Observe `queued-message-changed` for every session (successor outcomes are recorded there). */
  onQueuedMessageChanged(listener: (workspaceId: string) => void): () => void;
  /**
   * The session's admitted turn (TurnCoordinator generation) while one is preparing, streaming
   * or completing; undefined when idle or without a session. A stop cascade captures this to
   * know which owner must settle before its latch may drop.
   */
  getActiveTurnGeneration(workspaceId: string): symbol | undefined;
  /**
   * The workspace's context-mutation epoch: it advances on every reset, clear, destructive
   * replace or rollover, so text built from history before an advance names a context the
   * conversation no longer has.
   */
  getContextMutationEpoch(workspaceId: string): number;
  /**
   * A context-discarding mutation (reset, full clear, destructive replace) of the workspace is in
   * flight: a row written now could land in the context it is replacing.
   */
  isContextMutating(workspaceId: string): boolean;
  /**
   * Fires when an admitted turn generation ends for good (finished, preempted, or failed before
   * any stream), emitted by the owning session's coordinator transition — the authoritative
   * settlement of that turn, never inferred from an idle probe.
   */
  onWorkspaceTurnSettled(
    listener: (workspaceId: string, turnGeneration: symbol) => void
  ): () => void;
  /**
   * Fires when the coordinator replaced a live turn generation with a successor WITHOUT the
   * predecessor ever going idle (a queued entry dispatched at a step boundary, an auto-retry or
   * rollover handoff). The predecessor will never emit onWorkspaceTurnSettled; whatever waited
   * on it now waits on the successor.
   */
  onWorkspaceTurnSuperseded(
    listener: (workspaceId: string, previous: symbol, next: symbol) => void
  ): () => void;
}

/**
 * Obligation handle for one send into an agent-task workspace, minted by TaskService when the
 * send is admitted against the task's current attempt and carried with the send through
 * WorkspaceService, AgentSession and the MessageQueue. It is the only evidence of what became of
 * the send: the token's owner fires exactly one of the lifecycle events below at the seam where
 * that outcome is decided, never inferred from a return value. A pending or enqueued obligation
 * keeps the task's stop cascade from settling the attempt; an admitted one is discharged only when
 * the turn it names settles.
 */
export interface TurnAdmissionToken {
  /**
   * Refusal authority, evaluated synchronously at every admission gate before the coordinator
   * claims PREPARING: true once this send may no longer start work (its attempt was superseded,
   * closed or stopped, or the token was disposed). Inert once admitted.
   */
  admissionStale(): boolean;
  /** The send took a queue slot (actual insertion); the entry owns its disposition from here. */
  onEnqueued(): void;
  /**
   * The coordinator admitted this send's turn. Fired inside the synchronous admission callback,
   * before any observer can clear the queue; idempotent per turn (a dequeued entry is adopted by
   * a second sendMessage with the same id).
   */
  onAdmitted(turnId: TurnId): void;
  /**
   * No turn will exist for this send. Ignored once admitted (cancellation requests termination,
   * it does not prove settlement); terminal otherwise — a disposed token never admits.
   */
  onDisposed(kind: "no-work" | "refused" | "canceled-before-admission"): void;
  /**
   * Consulted by the queue's dequeue gate once per drain pass, BEFORE admissionStale and before
   * the coordinator claims a turn. `hold` keeps the entry queued without dispatching it — the
   * token's owner is still deciding whether the stream that just ended carried the task's
   * terminal report, and wakes the drain again (drainQueuedMessagesIfIdle) once it knows;
   * `proceed` continues to the ordinary gates; a refusal removes the entry with a recoverable
   * message. Never blocks: the drain returns immediately on `hold`.
   */
  resolveDispatch?(): QueuedDispatchDecision;
}

/** Outcome of {@link TurnAdmissionToken.resolveDispatch}. */
export type QueuedDispatchDecision = "hold" | "proceed" | { refuse: string };

/** Outcome of AgentTaskIntegration.reawakenInterruptedTask. */
export type TaskReawakenOutcome =
  | { kind: "not-applicable" }
  | { kind: "reawakened"; attemptId: string; statusChanged: boolean }
  | { kind: "refused"; message: string };

/** Result of asking TaskService to admit a send into a workspace (see admitTaskWorkspaceTurn). */
export type TaskTurnAdmission =
  | { kind: "not-a-task" }
  | { kind: "admitted"; token: TurnAdmissionToken }
  | { kind: "refused"; message: string };

/**
 * Outcome of the queue entry selected to continue a turn the host cut at a step boundary
 * (queued-input or context-budget stop). Recorded by AgentSession at the lifecycle points the
 * entry actually passes — withdrawal, turn admission, stream registration — never inferred from
 * an idle probe. `admitted` is a transfer that can still fail before streaming, so only
 * `streaming` hands completion to the successor; `canceled`/`prestream-failed` return it to the
 * cut stream's owner (TaskService recovery).
 */
export type QueueCutSuccessorState =
  | "pending"
  | "canceled"
  | "prestream-failed"
  | "streaming"
  | { kind: "admitted"; turnGeneration: symbol };

export interface QueueCutReceipt {
  /** TurnCoordinator turn of the stream the cut ended. */
  sourceTurnGeneration: symbol;
  successor: QueueCutSuccessorState;
  /** Set by the source stream-end classifier (markQueueCutSourceHandled). */
  sourceHandled: boolean;
  /** Set by the first disposeQueueCut caller; later callers perform no recovery. */
  disposed: boolean;
}

export interface WorkspaceLifecycleHost {
  archive(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<ArchiveWorkspaceResponse>;
  archiveWhileTaskTreeLocked(
    workspaceId: string,
    acknowledgedUntrackedPaths?: string[],
    options?: ArchiveWorkspaceOptions
  ): Promise<ArchiveWorkspaceResponse>;
  unarchiveWhileTaskTreeLocked(workspaceId: string): Promise<Result<void>>;
  preflightArchive(
    workspaceId: string,
    options?: { worktreeArchiveBehaviorOverride?: WorktreeArchiveBehavior }
  ): Promise<Result<ArchivePreflightResult>>;
  preflightArchiveCascade(
    workspaceId: string,
    worktreeArchiveBehavior: WorktreeArchiveBehavior,
    options?: { forced?: boolean }
  ): Promise<Result<ArchiveCascadePreflight>>;
  acquirePreInterruptionArchiveHold(
    workspaceId: string,
    options: {
      queuedDelegatedTurnCount: number;
      expectedDelegatedTurnCorrelations: readonly WorkspaceTurnTaskCorrelation[];
      operation?: "archive" | "remove";
    }
  ): Result<Disposable>;
  listLiveWorkspaceActivity(workspaceId: string): WorkspaceLiveActivity;
  getStoppablePreparingWorkspaceTurn(workspaceId: string): WorkspaceTurnTaskCorrelation | undefined;
  waitForIdle(workspaceId: string): Promise<void>;
  hasRunningBackgroundBashProcesses(workspaceId: string): Promise<boolean>;
  /**
   * Background processes that wake this workspace when they exit (bash-only `&` and moved calls),
   * only those in `scope` when given.
   */
  listRunningExitWakeProcesses(
    workspaceId: string,
    scope?: ExitWakeScope
  ): RunningExitWakeProcess[];
  /** What each of these processes shows now: CPU time and written files (processGroupActivity.ts). */
  readProcessActivity(
    workspaceId: string,
    processes: readonly RunningExitWakeProcess[]
  ): Promise<JobActivity[]>;
  /**
   * Ends every exit wake of this workspace's processes, running or exited with the wake
   * undelivered, as a Stop does. Called as a sub-agent reports: a wake after its report would only
   * start a stale late report. Returns the ended wakes of the processes that exited on their own,
   * whose result the report then names. With `scope`, only the wakes of the processes in it.
   */
  retireExitWakes(workspaceId: string, scope?: ExitWakeScope): RetiredExitWake[];
  hasUntrackableExternalAppOpen(workspaceId: string): Promise<boolean>;
  isSnapshotArchiveEligibilityMutationSensitive(
    workspaceId: string,
    worktreeArchiveBehavior?: WorktreeArchiveBehavior,
    metadata?: WorkspaceMetadata
  ): boolean;
  remove(
    workspaceId: string,
    force?: boolean,
    options?: { beforeRemove?: () => Promise<boolean | RemovalAttemptBinding> }
  ): Promise<Result<void>>;
  removeWhileTaskTreeLocked(
    workspaceId: string,
    force?: boolean,
    binding?: RemovalAttemptBinding,
    options?: RemovalCheckoutOptions
  ): Promise<
    Result<void> & { warnings?: WorkspaceRemoveWarning[]; leftoverProcesses?: LeftoverProcesses }
  >;
  /** Own cleanup outside the originating session callback and inside bounded app shutdown. */
  deferWorkspaceCleanup(run: () => Promise<void>): void;
}

export interface WorkspaceProvisioningHost {
  create(
    projectPath: string,
    branchName: string | undefined,
    trunkBranch: string | undefined,
    title?: string,
    runtimeConfig?: RuntimeConfig,
    subProjectPath?: string,
    pendingAutoTitle?: boolean,
    tags?: Record<string, string>,
    options?: {
      awaitMaterialization?: boolean;
      defaultUnrelatedConsent?: "after-setup" | "caller-finalizes" | "none";
      delegatedCreation?: { handleId: string; ownerWorkspaceId: string };
      /** Run no .xum/init hook (the turn's agent sets subagent.skip_init_hook). */
      skipInitHook?: boolean;
    }
  ): Promise<
    Result<{ metadata: FrontendWorkspaceMetadata; createdBranch?: boolean; branchName?: string }>
  >;
  /** Project-less create for scratch owners; same consent/crash-binding options as create(). */
  createScratch(
    title?: string,
    tags?: Record<string, string>,
    options?: {
      defaultUnrelatedConsent?: "caller-finalizes" | "none";
      delegatedCreation?: { handleId: string; ownerWorkspaceId: string };
    }
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata }>>;
  /**
   * A new workspace that shares the owner's checkout (isolation "none"): no checkout, no init,
   * and no removal path deletes that directory. Same consent/crash-binding options as create().
   */
  createSharedCheckout(
    ownerWorkspaceId: string,
    options: {
      title: string;
      tags: Record<string, string>;
      /** The owner's branch, which the shared checkout stays on. */
      trunkBranch: string;
      defaultUnrelatedConsent: "caller-finalizes" | "none";
      delegatedCreation: { handleId: string; ownerWorkspaceId: string };
    }
  ): Promise<Result<{ metadata: FrontendWorkspaceMetadata }>>;
  /** Grant or clear a "caller-finalizes" creation's pending default (#4453). Never throw. */
  grantPendingDefaultUnrelatedWorkspaceConsent(workspaceId: string): Promise<void>;
  clearPendingDefaultUnrelatedConsent(workspaceId: string): Promise<void>;
  /** A delegated target's creation mark (#4983): drop it (never throws) or flag it (CAS). */
  clearDelegatedCreationMark(workspaceId: string, handleId: string): Promise<void>;
  markDelegatedCreationInterrupted(workspaceId: string, handleId: string): Promise<boolean>;
  sanitizeMaterializedTaskWorkspace(
    workspaceId: string,
    workspacePath: string,
    runtimeConfig: RuntimeConfig | undefined,
    persistentSiblingConfig?: Pick<Config, "loadConfigOrDefault">
  ): Promise<string | undefined>;
  discardExtensionMetadataEntry(workspaceId: string): Promise<void>;
  registerExternalBackgroundInit(
    workspaceId: string,
    abortController: AbortController,
    settled: Promise<unknown>
  ): void;
}

export interface WorkspaceMetadataHost {
  getInfo(workspaceId: string): Promise<FrontendWorkspaceMetadata | null>;
  updateTitle(workspaceId: string, title: string): Promise<Result<void>>;
  emit(
    event: "metadata",
    payload: { workspaceId: string; metadata: FrontendWorkspaceMetadata | null }
  ): boolean;
  emit(event: "chat", payload: { workspaceId: string; message: WorkspaceChatMessage }): boolean;
  emitChatEvent(workspaceId: string, message: WorkspaceChatMessage): void;
  getWorkflowInvocationBoundaryMessageId(
    workspaceId: string,
    runId: string
  ): Promise<string | null>;
  getWorkflowInvocationCurrentness(
    workspaceId: string,
    runId: string
  ): Promise<"current" | "not_current" | "indeterminate">;
  isExperimentEnabled(experimentId: ExperimentId): boolean;
  isWorkflowInvocationCurrent(workspaceId: string, runId: string): Promise<boolean>;
}

export type WorkspaceHost = WorkspaceTurnHost &
  TurnAdmissionHost &
  WorkspaceLifecycleHost &
  WorkspaceProvisioningHost &
  WorkspaceMetadataHost;

export interface AgentTaskIntegration {
  acknowledgeAgentReports(workspaceId: string): Promise<ReadonlySet<string>>;
  withTaskTreeLifecycleLock<T>(workspaceId: string, operation: () => Promise<T>): Promise<T>;
  hasDescendantAgentTasks(workspaceId: string): boolean;
  listWorkspaceRemovalDescendants(workspaceId: string): WorkspaceRemovalDescendant[];
  /**
   * Every creator descendant an archive cascades over, deepest first: sub-agents and the
   * workspaces task(kind: "workspace") created, with theirs.
   */
  listArchiveCascadeDescendants(workspaceId: string): WorkspaceRemovalDescendant[];
  /** gatedIds: workspaces whose mutation gate the caller holds (#4477). */
  removeAcknowledgedDescendantsWhileTaskTreeLocked(
    workspaceId: string,
    acknowledgedIds: string[],
    gatedIds?: ReadonlySet<string>
  ): Promise<Result<void> & { warnings?: WorkspaceRemoveWarning[] }>;
  hasActiveDescendantAgentTasksForWorkspace(workspaceId: string): boolean;
  hasActiveTopLevelWorkflowRunsForWorkspace(workspaceId: string): Promise<boolean>;
  /** A running continuation has a matching accepted live registration, not only a persisted execution status. */
  hasLiveAgentTaskContinuation(workspaceId: string): boolean;
  getAgentTaskStatus(workspaceId: string): AgentTaskStatus | null | undefined;
  resetAutoResumeCount(workspaceId: string): void;
  /** The workspace left the config: drop the task's in-memory marks (#5028). */
  noteWorkspaceRemoved(workspaceId: string): void;
  /**
   * Resolves once this process's patch jobs that need the workspace settled: its own patch (a
   * workspace turn's target's, kept in its owner's store) and the patches generating into its
   * store (its own workspace turns' targets'). Never throws.
   */
  waitForPatchJobsOf(workspaceId: string): Promise<void>;
  backgroundForegroundWaitsForWorkspace(workspaceId: string): number;
  markInterruptedTaskRunning(workspaceId: string): Promise<boolean>;
  /**
   * The user-resume rescue a manual send/resume runs before binding its obligation, with its
   * outcome made explicit (markInterruptedTaskRunning reports only a status change):
   *  - `not-applicable`: nothing to reawaken (an active task, a stop in progress, a retired
   *    attempt, not a task); the send binds through the ordinary fence, which refuses what the
   *    fence refuses.
   *  - `reawakened`: this call committed a fresh owned attempt; the send must bind to exactly
   *    `attemptId` (`statusChanged`: the row moved to running and needs restoring on failure).
   *  - `refused`: this call decided to reawaken and lost — another writer (another backend's
   *    resume) moved the row first, or a Stop overtook it. The send must be refused: binding it
   *    generically would adopt the winner's attempt and stream it twice.
   */
  reawakenInterruptedTask(workspaceId: string): Promise<TaskReawakenOutcome>;
  /**
   * Synchronous admission fence for a send into a workspace, evaluated at the session handoff
   * (right before the queue insertion or the session's own admission awaits). Non-task workspaces
   * and pre-identity task entries carry no obligation; a task whose current attempt is closed,
   * stopping or retired refuses; otherwise the returned token must ride with the send.
   */
  admitTaskWorkspaceTurn(
    workspaceId: string,
    options: {
      acceptanceOrigin: TurnAcceptanceOrigin;
      /**
       * The attempt this send was decided for (a reservation's id, a startup rotation): refused
       * when the row names another attempt, so a decision never adopts a successor admitted by
       * another writer between its own admission and this handoff.
       */
      expectedAttemptId?: string;
    }
  ): TaskTurnAdmission;
  /**
   * Roll back a failed resume's status flip. `expectedAttemptId`: the attempt the resume's own
   * reawaken won; the rollback is a CAS on it (a row another writer re-admitted since is left
   * alone). Omitted when the resume reawakened nothing (today's unconditional rollback).
   */
  restoreInterruptedTaskAfterResumeFailure(
    workspaceId: string,
    previousStatus?: AgentTaskStatus | null,
    expectedAttemptId?: string
  ): Promise<void>;
  markParentWorkspaceInterrupted(workspaceId: string): void;
  /**
   * Writes a hard Stop on the workspace's row (Workspace.hardStoppedAt), after any earlier stamp
   * write of it; a write that fails deletes the key. Never rejects.
   */
  persistHardStop(workspaceId: string): Promise<void>;
  /** Deletes the row's hard Stop, after any earlier stamp write of it: the Stop failed. */
  liftHardStop(workspaceId: string): Promise<void>;
  latchHardInterruptCascade(workspaceId: string): (() => void) | undefined;
  terminateAllDescendantAgentTasks(
    workspaceId: string,
    options?: {
      workflowRunId?: string;
      /**
       * A user Stop's retirement of each stopped descendant's owed bash-monitor attention (#5377),
       * called synchronously as the cascade latches the descendant, before any await.
       */
      retireBashMonitorAttention?: (taskId: string) => void;
      /** A hard Stop: the owners it stops stay quiet as the root does (TaskService). */
      quietStoppedOwners?: boolean;
    }
  ): Promise<string[]>;
  noteWorkspaceUnarchived(workspaceId: string): Promise<void>;
  /**
   * An exit wake of this workspace's processes ended without waking it (a Terminate, a signal,
   * a cleanup): a sub-agent that holds its report for that wake must be resumed by Xum.
   */
  noteExitWakeEndedWithoutWake(workspaceId: string): void;
  /**
   * The delegated turn a sub-agent's report hold keeps open: its reply waits for the sub-agent's
   * own background jobs, so a wake of one continues that turn. Undefined when none is held.
   */
  heldWorkspaceTurnCorrelation(workspaceId: string): WorkspaceTurnTaskCorrelation | undefined;
  /**
   * Settle a child goal pause owed by a closing write made outside TaskService (the archive of a
   * shared-desktop child, #5411). A no-op when nothing is owed; never throws.
   */
  settleOwedChildGoalPause(workspaceId: string): Promise<void>;
  /**
   * The archive of an active sub-agent stops it as task_stop does: interrupted, its waiters
   * answered. A no-op for any other workspace. The caller holds the workspace's task-tree lock.
   */
  stopAgentTaskForArchiveWhileTaskTreeLocked(workspaceId: string): Promise<void>;
  /**
   * Admission barrier: true while a stop cascade holds this workspace's latch (from its epoch
   * bump until the stopped execution has authoritatively settled and cleanup finished). Every
   * path that could start or feed an execution refuses with
   * WORKSPACE_STOP_IN_PROGRESS_SEND_BLOCKED_MESSAGE while this is true.
   */
  isWorkspaceStopInProgress(workspaceId: string): boolean;
  /**
   * Whether an explicit Stop ended the workspace turn that a history row of `workspaceId`
   * correlates to: its handle is `interrupted` on disk. Startup recovery reads it to keep a
   * stopped tail stopped. Rejects when the handle cannot be read.
   */
  isWorkspaceTurnStopped(
    workspaceId: string,
    correlation: WorkspaceTurnTaskCorrelation
  ): Promise<boolean>;
  /** Monotonic stop generation; an accepted turn captures it at admission for the start fence. */
  getWorkspaceStopEpoch(workspaceId: string): number;
  /**
   * Run a bash-monitor wake aimed at an INACTIVE sub-agent (reported or interrupted with no
   * live continuation) as a fresh parent-owned continuation, the same way task_send_message
   * reawakens such a child: the parent sees the resumed work in task_list/task_await,
   * agent_report is accepted, and the turn's end delivers its result to the parent. A late
   * wake on an inactive child would otherwise run an unowned turn whose outcome nobody hears.
   * `send` performs the wake's own send and is invoked at most once. Resolves null when the
   * workspace is not such a child, so the caller dispatches the plain wake instead.
   */
  reactivateInactiveAgentTaskFromBashMonitorWake(
    workspaceId: string,
    prompt: string,
    send: WorkspaceTurnHost["sendMessage"]
  ): Promise<Result<void, string> | null>;
  /**
   * Run a user's answer to the question of a REPORTED sub-agent (no live continuation) as a
   * late parent-owned continuation, as a bash-monitor wake runs: the turn's reply reaches the
   * parent as a late report from the same child. `send` performs the answer's own send and is
   * invoked at most once. Resolves null when the workspace is not such a child, so the caller
   * sends the answer the plain way.
   */
  reactivateReportedAgentTaskForQuestionAnswer(
    workspaceId: string,
    prompt: string,
    send: WorkspaceTurnHost["sendMessage"]
  ): Promise<Result<void, string> | null>;
}

export interface WorkspaceTurnTaskHost {
  settleCliTaskTurn?(record: WorkspaceTurnTaskHandleRecord): Promise<void>;
  acquireTaskCreationLock(): Promise<AsyncDisposable>;
  backgroundForegroundWaitIfQueued(
    shouldBackgroundOnQueuedMessage: boolean,
    requestingWorkspaceId: string | undefined
  ): void;
  buildParentAiSettingsFallbacks(
    parentMeta: {
      agentId?: string;
      aiSettingsByAgent?: Record<string, ResolvedWorkspaceAiSettings>;
      aiSettings?: ResolvedWorkspaceAiSettings;
    },
    targetAgentId: string
  ): AgentAiSettingsLayerValues[];
  bumpWorkspaceStopEpoch(workspaceId: string): void;
  /**
   * The workspace's live delegated-turn registration was released (the turn settled, or recovery
   * or stale cleanup dropped it). TaskService then delivers peer messages that waited for that
   * turn to finish (#4997), and ends the report hold of that turn (`handleId`). Called
   * synchronously from the release; implementations only schedule or update memory.
   */
  onWorkspaceTurnRegistrationReleased(workspaceId: string, handleId?: string): void;
  /**
   * A new delegated turn registered on the workspace (not an update of the live one). TaskService
   * counts registrations so a peer message that waited for an earlier turn is dropped (#5271), and
   * ends the report hold of the turn it replaced (`replacedHandleId`). Synchronous.
   */
  onWorkspaceTurnRegistered(workspaceId: string, replacedHandleId?: string): void;
  countActiveAgentTasks(config: ReturnType<Config["loadConfigOrDefault"]>): number;
  editWorkspaceEntry(
    workspaceId: string,
    updater: (
      workspace: WorkspaceConfigEntry,
      config: ReturnType<Config["loadConfigOrDefault"]>
    ) => void,
    options?: { allowMissing?: boolean }
  ): Promise<boolean>;
  emitWorkspaceMetadata(workspaceId: string): Promise<void>;
  enqueueTerminalAttention(params: {
    ownerWorkspaceId: string;
    sourceKind: TerminalAttentionNotification["sourceKind"];
    terminalOutcome: TerminalAttentionOutcome;
    sourceId: string;
    generationId?: string;
  }): Promise<void>;
  hasActiveDescendantAgentTasks(
    config: ReturnType<Config["loadConfigOrDefault"]>,
    workspaceId: string
  ): boolean;
  isDescendantAgentTaskInConfig(
    config: ReturnType<Config["loadConfigOrDefault"]>,
    ancestorWorkspaceId: string,
    taskId: string
  ): boolean;
  isForegroundAwaiting(workspaceId: string): boolean;
  /**
   * Whether `agentId` is plan-like (has propose_plan in its chain) as the workspace resolves it:
   * the probe a sub-agent's stream end uses, applied to the agent a delegated turn's stream ran.
   */
  isPlanLikeAgentInWorkspace(workspaceId: string, agentId: string): Promise<boolean>;
  latchWorkspaceStopsInProgress(workspaceIds: readonly string[]): () => void;
  listActiveBackgroundWorkflowRunIds(
    workspaceId: string,
    referencedWorkflowRunIds: readonly string[]
  ): Promise<string[]>;
  listActiveWorkflowRunIdsForWorkspaceStrict(workspaceId: string): Promise<string[]>;
  listAgentReferencedWorkflowRunIds(
    workspaceId: string,
    currentParts: readonly unknown[],
    currentMessageId?: string
  ): Promise<string[]>;
  listAgentTaskExecutionEntries(
    config: ReturnType<Config["loadConfigOrDefault"]>
  ): Array<Pick<WorkspaceConfigEntry, "id" | "taskExecutionId" | "taskExecutionStatus">>;
  markTaskForegroundRelevant(taskId: string): void;
  maybeStartPatchGenerationForReportedTask(
    workspaceId: string,
    options?: {
      refreshForContinuation?: boolean;
      /**
       * The store a workspace with no parent (a target a workspace turn created) keeps its patch
       * in: its owner's. A sub-agent's patch stays in its parent's store.
       */
      ownerWorkspaceId?: string;
      /**
       * The agent the turn ran, which decides whether it makes a patch. A workspace turn's
       * per-turn agent is never saved on its target, so the target's saved one can differ.
       */
      agentId?: string;
    }
  ): Promise<void>;
  /** Resolves once the workspace's patch generation in this process settled (none: at once). */
  waitForPatchGeneration(workspaceId: string): Promise<void>;
  registerBackgroundableForegroundWaiter(
    workspaceId: string,
    waiter: BackgroundableForegroundWaiter
  ): void;
  /**
   * The workspace's plan for a successful propose_plan: the non-empty file at the workspace's own
   * canonical plan path (never `proposedPlanPath`, the model's claim), or null without one. The
   * read a plan sub-agent's report uses.
   */
  readProposedPlan(
    workspaceId: string,
    proposedPlanPath: string
  ): Promise<{ content: string; path: string } | null>;
  releaseRetainedStopLatches(workspaceId: string): void;
  resolveWorkspaceAISettings(
    workspace: {
      aiSettingsByAgent?: Record<string, ResolvedWorkspaceAiSettings>;
      aiSettings?: ResolvedWorkspaceAiSettings;
    },
    agentId: string | undefined
  ): ResolvedWorkspaceAiSettings | undefined;
  scheduleMaybeStartQueuedTasks(): void;
  scheduleTerminalAttentionDrain(ownerWorkspaceId: string): void;
  startForegroundAwait(workspaceId: string): () => void;
  unregisterBackgroundableForegroundWaiter(
    workspaceId: string,
    waiter: BackgroundableForegroundWaiter
  ): void;
}

export type WorkspaceTurnManagerHost = Pick<
  AgentTaskIntegration,
  "withTaskTreeLifecycleLock" | "heldWorkspaceTurnCorrelation" | "getWorkspaceStopEpoch"
> &
  WorkspaceTurnTaskHost;

export function normalizeArchiveUntrackedPaths(paths: readonly string[]): string[] {
  const normalizedPaths = paths.map((untrackedPath) => {
    const trimmedPath = untrackedPath.trim();
    assert(
      trimmedPath.length > 0,
      "normalizeArchiveUntrackedPaths: untracked paths must be non-empty"
    );
    return trimmedPath;
  });
  return [...new Set(normalizedPaths)].sort();
}

// Shared so the task-side pre-interruption archive preflight applies the exact
// acknowledgement semantics enforced at the archive sink (getArchiveUntrackedFilesConfirmation):
// a drifted acknowledged set (extra OR missing paths) must re-confirm before any
// destructive interruption, not after.
export function areArchiveUntrackedPathListsEqual(
  leftPaths: readonly string[],
  rightPaths: readonly string[]
): boolean {
  const normalizedLeftPaths = normalizeArchiveUntrackedPaths(leftPaths);
  const normalizedRightPaths = normalizeArchiveUntrackedPaths(rightPaths);
  if (normalizedLeftPaths.length !== normalizedRightPaths.length) {
    return false;
  }

  return normalizedLeftPaths.every((path, index) => path === normalizedRightPaths[index]);
}
