import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { DesktopInputCoordinator } from "@/node/services/desktop/DesktopInputCoordinator";
import {
  CrossProcessLockTimeoutError,
  type SessionLocks,
} from "@/node/services/sessionLocks/sessionLocks";
import assert from "node:assert/strict";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import { type Config, type Workspace as WorkspaceConfigEntry } from "@/node/config";
import { isNameableCreator, workspaceIdsOf } from "@/node/config/creatorWorkspaceIds";
import type { AIService } from "@/node/services/aiService";
import type { StreamManager } from "@/node/services/streamManager";
import {
  formatSubagentFailureUserMessage,
  formatSubagentReportUserMessage,
  getIsoNow,
  resolveTaskAgentIdForResume,
  TASK_RECOVERY_FALLBACK_AGENT_ID,
  terminalAttentionOutcome,
  type BackgroundableForegroundWaiter,
  type QueueCutAttributionSnapshot,
  type ResolvedWorkspaceAiSettings,
  type WorkspaceHost,
  type WorkspaceLifecycleResult,
  type WorkspaceTurnHost,
  type WorkspaceTurnManagerHost,
} from "@/node/services/taskWorkspaceSeam";
import type { HistoryService } from "@/node/services/historyService";
import type { HistoryControlRow } from "@/node/services/historyScanner";
import { findLastRetryUserMessage, retriedWorkspaceTurn } from "@/node/services/retryUserMessage";
import type { SendIdentity } from "@/node/services/sendIds";
import { isPlainObject } from "@/common/utils/isPlainObject";
import type { InitStateManager } from "@/node/services/initStateManager";
import {
  SUBAGENT_FAILURE_ENVELOPE_TAG,
  parseSubagentReportEnvelope,
} from "@/common/utils/subagentReportEnvelope";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { WORKSPACE_TURN_TASK_TAGS } from "@/constants/workspaceTags";
import { log } from "@/node/services/log";
// Outside the agent loop: WorkspaceTurnManager passes the host's runtimes (nodeRuntimeFactory) to agent and skill reads.
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";
import {
  readAgentDefinition,
  resolveAgentFrontmatter,
} from "@/node/services/agentDefinitions/agentDefinitionsService";
import {
  formatPluginAgentRefusal,
  PluginAgentRefusalError,
} from "@/node/services/agentDefinitions/pluginAgentRefusal";
import { resolveAgentInheritanceChain } from "@/node/services/agentDefinitions/resolveAgentInheritanceChain";
import { isAgentEffectivelyDisabled } from "@/node/services/agentDefinitions/agentEnablement";
import { resolveAgentVisibility } from "@/node/services/agentDefinitions/agentVisibility";
import { isWorkspaceProjectTrustedIn } from "@/node/utils/projectTrust";
import {
  createRuntimeContextForWorkspace,
  createRuntimeForWorkspace,
  type WorkspaceMetadataForRuntime,
} from "@/node/runtime/runtimeHelpers";
import {
  formatRuntimeUnreachableError,
  isRuntimeTransportError,
  type Runtime,
} from "@/node/runtime/Runtime";
import {
  coerceNonEmptyString,
  readWorkspaceBranch,
  runsInSharedCheckout,
  tryReadGitBranchMatchesOrigin,
  tryReadGitCurrentBranch,
  tryReadGitHeadCommitSha,
  tryReadGitPathsClean,
  findWorkspaceEntry,
  getTaskDepthFromConfig,
} from "@/node/services/taskUtils";
import { listProjectMetadataRelativePaths } from "@/common/compat/legacyMux";
import { stripTrailingSlashes } from "@/node/utils/pathUtils";
import { Ok, Err, type Result } from "@/common/types/result";
import { DEFAULT_TASK_SETTINGS } from "@/common/types/tasks";
import {
  resolveBackgroundWorkAttentionPolicy,
  type BackgroundWorkAttentionPolicy,
} from "@/common/types/backgroundWorkAttention";
import {
  createMuxMessage,
  isContextBudgetWarningMessage,
  isSameWorkspaceTurnTaskCorrelation,
  parseWorkspaceTurnTaskCorrelation,
  type MuxMessage,
  type StartupRetrySendOptions,
  type MuxMessageMetadata,
  type WorkspaceTurnTaskCorrelation,
} from "@/common/types/message";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS } from "@/constants/terminationTimeouts";
import { STARTUP_RECOVERY_PROBE_TIMEOUT_MS } from "@/constants/startupRecovery";
import {
  createTaskFailureMessageId,
  createTaskReportMessageId,
} from "@/node/services/utils/messageIds";
import { defaultModel } from "@/common/utils/ai/models";
import { SCRATCH_PROJECT_CONFIG_KEY } from "@/common/constants/scratch";
import {
  RUNTIME_MODE,
  runtimeModeSupportsSharedTaskWorkspace,
  type RuntimeConfig,
  type RuntimeMode,
} from "@/common/types/runtime";
import type { TaskIsolation } from "@/common/utils/tools/toolDefinitions";
import { findInitHookRelativePath, getRuntimeType } from "@/node/runtime/initHook";
import { listLocalBranches } from "@/node/git";
import { countActiveAgentTasks } from "@/node/services/agentTaskIndex";
import type {
  FrontendWorkspaceMetadata,
  WorkspaceMetadata,
  WorkspaceRemoveWarning,
} from "@/common/types/workspace";
import type { ProjectsConfig } from "@/common/types/project";
import { AgentIdSchema } from "@/common/orpc/schemas";
import type { AgentDefinitionScope } from "@/common/types/agentDefinition";
import { normalizeAgentId } from "@/common/utils/agentIds";
import {
  type OpenAIReasoningMode,
  type ParsedThinkingInput,
  type ThinkingLevel,
} from "@/common/types/thinking";
import {
  targetWorkspaceBucketToLayer,
  type AgentAiSettingsLayerValues,
} from "@/common/types/agentAiSettings";
import { InvalidExplicitAiSettingError } from "@/common/utils/ai/resolveAgentAiSettings";
import {
  resolveNodeAgentAiSettings,
  type NodeAgentDefinitionContext,
} from "@/node/services/agentDefinitions/resolveNodeAgentAiSettings";
import {
  AgentTaskAiInputsChangedError,
  applyAgentTaskTurnAiSnapshot,
  buildReawakenContextKey,
  computeReawakenInputsKey,
  type AgentTaskTurnAi,
} from "@/node/services/agentTaskReawakenAi";
import { formatReawakenChangedMessage } from "@/constants/taskMessages";
import type { AgentPeerMessageMeta } from "@/common/utils/agentMessageEnvelope";
import type {
  ErrorEvent,
  ParallelSlotWait,
  StreamAbortEvent,
  StreamEndEvent,
} from "@/common/types/stream";
import { formatSendMessageError } from "@/node/services/utils/sendMessageError";
import type { SendMessageError } from "@/common/types/errors";
import type { SendMessageOptions } from "@/common/orpc/types";
import { SendMessageOptionsSchema } from "@/common/orpc/schemas/stream";
import { taskRecoveryPromptDedupeKey } from "@/constants/agentMessaging";
import {
  findFinalAssistantResponseInParts,
  findProposePlanSuccessInParts,
} from "@/node/services/agentReportParts";
import {
  buildTaskCompletionRecoveryMessage,
  MAX_TASK_RECOVERY_ATTEMPTS,
  PROPOSED_PLAN_REPORT_TITLE,
  recoveryLimitErrorMessage,
  type CompletionKind,
} from "@/node/services/taskStructuredOutput";
import { getErrorMessage } from "@/common/utils/errors";
import { resolveWorkspaceTurnOwners } from "@/node/services/workspaceTurnOwners";
import { isNonRetryableStreamError } from "@/common/utils/messages/retryEligibility";
import type { StreamErrorType } from "@/common/types/errors";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR } from "@/common/config/worktreeArchiveBehavior";
import {
  DEFAULT_CODER_ARCHIVE_BEHAVIOR,
  type CoderWorkspaceArchiveBehavior,
} from "@/common/config/coderArchiveBehavior";
import { isSSHRuntime, isWorktreeRuntime } from "@/common/types/runtime";
import {
  TaskHandleStore,
  WORKSPACE_TURN_TASK_ID_PREFIX,
  isActiveWorkspaceTurnTaskStatus,
  isWorkspaceTurnTaskId,
  type WorkspaceTurnFinalMessageRef,
  type WorkspaceTurnTaskHandleRecord,
  type WorkspaceTurnTaskStatus,
} from "@/node/services/taskHandleStore";
import {
  TerminalAttentionStore,
  type TerminalAttentionNotification,
  type TerminalAttentionOutcome,
} from "@/node/services/terminalAttentionStore";

// Only the reversible verbs are restored; task_remove stays the sole irreversible verb
// (delete_worktree/remove remain in the result schema for historical-transcript parsing only).
type WorkspaceLifecycleAction = "archive" | "unarchive";

// Internal evidence only: future terminal transitions must name and justify their cause.
// An arbitrary synthetic stream-end is not completion; unknown history retains the existing
// conservative interruption policy rather than pretending that a manual input was observed.
type WorkspaceTurnSettlementCause =
  | {
      kind:
        | "creation-admission-failure"
        | "creation-validation-failure"
        | "launch-canceled"
        | "send-failure"
        | "pre-stream-failure"
        | "stale-history-recovery"
        | "stale-restart"
        | "correlated-stream-end"
        | "user-stream-abort"
        | "continuation-failure"
        | "terminal-stream-error"
        | "recovery-admission-failure"
        | "explicit-interrupt";
    }
  | { kind: "manual-supersession"; messageId: string }
  | {
      kind: "uncorrelated-conservative-fallback";
      reason:
        | "history-read-failed"
        | "missing-stream-end"
        | "missing-turn-anchor"
        | "invalid-manual-input-id";
    };

const WORKSPACE_TURN_SETTLEMENT_CAUSES: Record<WorkspaceTurnSettlementCause["kind"], true> = {
  "creation-admission-failure": true,
  "creation-validation-failure": true,
  "launch-canceled": true,
  "send-failure": true,
  "pre-stream-failure": true,
  "stale-history-recovery": true,
  "stale-restart": true,
  "correlated-stream-end": true,
  "user-stream-abort": true,
  "continuation-failure": true,
  "terminal-stream-error": true,
  "recovery-admission-failure": true,
  "explicit-interrupt": true,
  "manual-supersession": true,
  "uncorrelated-conservative-fallback": true,
};

/**
 * Settlements that run inside a callback of the target's own send: its acceptance or cancel, its
 * failure before the stream starts, or its continuation's failure. That send's preparation still
 * holds the target session's physical lease, and removing the session joins it, so the disposable
 * target is removed after the callback returns (deferWorkspaceCleanup), never inside it: a removal
 * there would wait on itself, so the send, the turn's creation and the task call that made it
 * would never return (#5029).
 */
const SETTLED_INSIDE_TARGET_SEND: ReadonlySet<WorkspaceTurnSettlementCause["kind"]> = new Set([
  "launch-canceled",
  "pre-stream-failure",
  "continuation-failure",
]);

interface WorkspaceLifecycleTarget {
  taskId?: string;
  workspaceId?: string;
}

// Deliberately no untracked-file acknowledgement option (#3950): any path list returned to the
// model can be echoed straight back, so a model-side "confirmation" is not user consent. Lossy
// snapshot archives are refused here; the user archives through the UI confirmation dialog.
interface WorkspaceLifecycleOptions {
  interruptActive?: boolean;
}

const LOSSY_SNAPSHOT_ARCHIVE_REFUSAL =
  "Archiving would permanently delete the untracked files listed in paths, because the snapshot archive behavior cannot preserve them. " +
  "This tool cannot approve that loss, and you must not delete the files to get around it. " +
  "Ask the user to archive this workspace manually; the archive dialog lists the files and asks for confirmation.";

interface ResolvedWorkspaceLifecycleTarget {
  action: WorkspaceLifecycleAction;
  taskId?: string;
  taskTitle?: string;
  workspaceId: string;
  metadata: WorkspaceMetadata | null;
}

type ExecutionMirror = Pick<WorkspaceConfigEntry, "taskExecutionId" | "taskExecutionStatus">;

function sameExecutionMirror(a: ExecutionMirror, b: ExecutionMirror): boolean {
  return a.taskExecutionId === b.taskExecutionId && a.taskExecutionStatus === b.taskExecutionStatus;
}

/** The direct parent's report row for a completed sub-agent continuation. */
function formatCompletedContinuationReport(
  record: WorkspaceTurnTaskHandleRecord,
  child: WorkspaceConfigEntry,
  agentType: string,
  deliveryVersion: string,
  lateAfter: string | undefined
): string {
  return formatSubagentReportUserMessage({
    executionVersion: deliveryVersion,
    executionId: record.handleId,
    childWorkspaceId: record.workspaceId,
    agentType,
    title:
      coerceNonEmptyString(child.title) ??
      coerceNonEmptyString(child.name) ??
      record.title ??
      "Subagent report",
    reportMarkdown: record.reportMarkdown ?? "Workspace turn completed without final text output.",
    status: "completed",
    ...(lateAfter != null ? { lateAfter } : {}),
    ...(record.modelString != null ? { model: record.modelString } : {}),
    ...(child.taskThinkingLevel != null ? { thinkingLevel: child.taskThinkingLevel } : {}),
  });
}

function parseTerminalSubagentExecutionVersion(content: string): string | null {
  const report = parseSubagentReportEnvelope(content);
  if (report?.executionVersion != null) return report.executionVersion;
  if (!content.startsWith(SUBAGENT_FAILURE_ENVELOPE_TAG)) return null;
  return /<execution_version>([^\n<]+)<\/execution_version>/.exec(content)?.[1] ?? null;
}

type WorkspaceTurnQueueDispatchMode = "tool-end" | "turn-end";

/**
 * Project-relative paths that contribute agent definitions to discovery
 * (project agent roots, project plugin containers). Owner-side vouching for a
 * freshly created checkout requires these to be clean in the owner: the child is
 * created from committed branch state, so uncommitted changes here make
 * owner-side agent resolution diverge from what the target will see.
 */
const AGENT_DEFINITION_PROJECT_PATHSPECS: readonly string[] = [
  ...listProjectMetadataRelativePaths("agents"),
  ...listProjectMetadataRelativePaths("plugins"),
  ".agents/plugins",
];

/** Provenance of one hop of a validated agent's base chain (strict-send pinning). */
interface WorkspaceTurnAgentChainEntry {
  id: string;
  scope: AgentDefinitionScope;
  source?: string;
}

/** An agent lookup in one workspace's checkout (see resolveWorkspaceTurnAgent). */
interface WorkspaceTurnAgentLookup extends WorkspaceTurnAgentContext {
  cfg: ReturnType<Config["loadConfigOrDefault"]>;
  agentId: string;
  /** Workspace the validation is for (log correlation in chain resolution). */
  workspaceId: string;
}

/** Where a validated agent's definition and its base chain came from (pinned at stream time). */
interface WorkspaceTurnAgentProvenance {
  scope: AgentDefinitionScope;
  source?: string;
  chain: WorkspaceTurnAgentChainEntry[];
}

/** The agent check in a turn's target (see validateWorkspaceTurnAgentIdForTarget). */
interface WorkspaceTurnTargetAgentCheck {
  cfg: ReturnType<Config["loadConfigOrDefault"]>;
  agentId: string;
  /** Target workspace id (log correlation in chain resolution). */
  workspaceId: string;
  target: WorkspaceTurnAgentContext;
  owner: WorkspaceTurnAgentContext;
  /**
   * Whether the target's init may still change its agent definitions, sampled before they are read
   * (see validateInReachableTarget; createdTargetInitPending for a target this call created).
   */
  targetInitPending: boolean;
  /**
   * Whether the owner's checkout is a sound predictor of the target's agent
   * definitions. Only true for workspaces this call just created from the branch
   * verified (via git) to be checked out in the owner right now. False for existing
   * targets (their checkout has unknown provenance — any branch, uncommitted shadows)
   * and for new workspaces whose base branch differs from or cannot be proven equal
   * to the owner's. When false, unreachable targets fail closed instead of trusting
   * owner-side resolution.
   */
  ownerResolutionPredictsTarget: boolean;
}

/** The agent a turn's target checks and runs: its definition's provenance and context. */
interface WorkspaceTurnTargetAgent extends WorkspaceTurnAgentProvenance {
  validatedContext: WorkspaceTurnAgentContext;
}

/**
 * Why a turn's target refuses the agent. `finalReason` is set when the target's own definition of
 * it refuses it (not selectable, or disabled) and its init can no longer change that definition:
 * no retry of the same turn can then succeed until the user changes the definition or settings.
 */
interface WorkspaceTurnTargetAgentRefusal {
  message: string;
  finalReason: WorkspaceTurnAgentRefusalReason | null;
}

/**
 * What a new turn target's background init can still write into its checkout once its creation
 * resolved (see createdTargetInitPending): nothing (a scratch chat and a shared checkout run no
 * init, and a local checkout whose hook the turn skips only ends it), only the .xum/init hook (a
 * local checkout, which create() materialized), or the runtime's own setup too (sync, provisioning).
 */
type CreatedTargetInitWrites = "nothing" | "hook" | "setup";

/** Runtimes whose checkout create() materializes, so that afterwards only the init hook writes it. */
const HOOK_ONLY_INIT_RUNTIME_MODES: readonly RuntimeMode[] = [
  RUNTIME_MODE.WORKTREE,
  RUNTIME_MODE.LOCAL,
];

/**
 * Runtimes whose checkouts are git worktrees of the local project, so their branches live in its
 * repository. Other runtimes keep a branch inside their checkout.
 */
const LOCAL_BRANCH_RUNTIME_MODES: readonly RuntimeMode[] = [
  RUNTIME_MODE.WORKTREE,
  RUNTIME_MODE.DEVCONTAINER,
];

/** The outcome of removing the workspace a failed creation made (removeFailedCreationTarget). */
type CreatedTargetRemoval = Result<void, string> & { warnings?: readonly WorkspaceRemoveWarning[] };

/** Agent-discovery context for a workspace involved in a workspace turn. */
interface WorkspaceTurnAgentContext {
  runtime: Runtime;
  workspacePath: string;
  /** Source config, kept so owner/target contexts can be compared for host identity. */
  runtimeConfig: RuntimeConfig;
  /**
   * #6426: whether this workspace's project plugin agents may load. Required so a caller
   * that builds a context cannot forget the trust gate.
   */
  projectPluginsTrusted: boolean;
}

export interface WorkspaceAgentContextParams {
  runtimeConfig: RuntimeConfig;
  projectPath: string;
  workspaceName: string;
  persistedWorkspacePath?: string;
  subProjectPath?: string;
}

/**
 * Agent-discovery context for a workspace checkout. Uses
 * createRuntimeContextForWorkspace — the same helper the stream uses in
 * aiService — so definitions resolve from the exact discovery path that will
 * stream (Docker container-side paths, subproject directories included).
 * Shared with TaskService, which reads a reawakened child's definition chain.
 */
export function buildWorkspaceAgentContext(
  params: WorkspaceAgentContextParams,
  /** #6426: from the config the caller already loaded (no config read here). */
  projectPluginsTrusted: boolean
): WorkspaceTurnAgentContext {
  const context = createRuntimeContextForWorkspace({
    runtimeConfig: params.runtimeConfig,
    projectPath: params.projectPath,
    name: params.workspaceName,
    namedWorkspacePath: coerceNonEmptyString(params.persistedWorkspacePath),
    subProjectPath: coerceNonEmptyString(params.subProjectPath),
  });
  return {
    ...context,
    runtimeConfig: params.runtimeConfig,
    projectPluginsTrusted,
  };
}

/**
 * Agent-discovery context for an existing target workspace's checkout. An entry without its own
 * runtimeConfig runs on its owner's runtime, and trust follows the runtime it really runs on: an
 * SSH+None directory needs its own trust (isWorkspaceProjectTrustedIn).
 */
export function buildTargetWorkspaceAgentContext(
  projects: ProjectsConfig["projects"],
  target: { projectPath: string; workspace: WorkspaceConfigEntry },
  owner: Pick<WorkspaceMetadata, "runtimeConfig" | "name">
): WorkspaceTurnAgentContext {
  const runtimeConfig = target.workspace.runtimeConfig ?? owner.runtimeConfig;
  return buildWorkspaceAgentContext(
    {
      runtimeConfig,
      projectPath: target.projectPath,
      // Entries created by workspaceService.create always carry a name; the fallback
      // only satisfies the optional persisted-config type.
      workspaceName: coerceNonEmptyString(target.workspace.name) ?? owner.name,
      persistedWorkspacePath: target.workspace.path,
      subProjectPath: target.workspace.subProjectPath,
    },
    isWorkspaceProjectTrustedIn(projects, {
      kind: target.workspace.kind,
      projectPath: target.projectPath,
      runtimeConfig,
    })
  );
}

/**
 * Whether agent discovery for both runtime configs reads the same host filesystem,
 * i.e. the owner's global/plugin agent roots are literally the target's roots.
 * Local-family runtimes (local/worktree) share the local machine. Plain SSH shares
 * the remote home only for an identical host/port with no Coder indirection —
 * CoderSSHRuntime.finalizeConfig derives a distinct per-workspace host, so a Coder
 * owner's ~/.xum/agents says nothing about the child's. Docker/devcontainer get
 * per-workspace containers and never share.
 */
function runtimeConfigsShareAgentHost(a: RuntimeConfig, b: RuntimeConfig): boolean {
  const isLocalFamily = (rc: RuntimeConfig): boolean =>
    rc.type === RUNTIME_MODE.LOCAL || rc.type === RUNTIME_MODE.WORKTREE;
  if (isLocalFamily(a) && isLocalFamily(b)) {
    return true;
  }
  if (a.type === RUNTIME_MODE.SSH && b.type === RUNTIME_MODE.SSH) {
    return (
      a.coder == null && b.coder == null && a.host === b.host && (a.port ?? 22) === (b.port ?? 22)
    );
  }
  return false;
}

export interface WorkspaceTurnCreateArgs {
  ownerWorkspaceId: string;
  prompt: string;
  title: string;
  /**
   * Agent mode for the launched turn (e.g. "plan"). Defaults to exec for new
   * workspaces and to the resumed identity for existing descendant agent
   * workspaces. For a new workspace the requested agent becomes its default;
   * on an existing normal workspace it is a per-turn override dispatched with
   * AI-settings persistence disabled, so the target's saved agent/settings are
   * untouched. Rejected for descendant agent workspaces, whose persisted
   * identity always wins at stream time.
   */
  agentId?: string;
  modelString?: string;
  thinkingLevel?: ParsedThinkingInput;
  /** Explicit speed override; like model and thinking it outranks the target's saved choice. */
  serviceTier?: ServiceTier;
  parentRuntimeAiSettings?: { modelString?: string; thinkingLevel?: ThinkingLevel };
  /**
   * Checkout of a new workspace. "none" shares the owner's checkout (worktree and SSH owners with
   * one project; elsewhere the default applies), "fork" and omitted create a new checkout. The
   * task schema refuses it with mode "existing" and, for "none", with a branch.
   */
  isolation?: TaskIsolation | null;
  /**
   * A caller that waits for a parallel slot (createWorkspaceTurnWhenSlotFree). The slot claim,
   * under the task-creation lock and before anything is persisted or provisioned, tells it when
   * the turn is refused over maxParallelAgentTasks, and refuses the turn once its signal aborted.
   */
  parallelSlotWaiter?: ParallelSlotWaiter;
  workspace?: {
    mode?: "new" | "fork" | "existing";
    workspaceId?: string;
    branchName?: string;
    trunkBranch?: string;
    queueDispatchMode?: WorkspaceTurnQueueDispatchMode;
    disposable?: boolean;
  };
  /**
   * How the owner's stream-end treats this workspace turn while active. Derived
   * from `run_in_background`: background -> "notify_on_terminal"; foreground/default
   * -> "blocking_until_terminal". Defaults to blocking when omitted.
   */
  /** Internal-only: allow a persistent descendant agent workspace as an existing target. */
  allowAgentWorkspace?: boolean;
  /**
   * Internal-only (ancestor reawakening of a new-style sub-agent): AI settings TaskService
   * already planned for this turn. Replaces this manager's frozen resolution, dispatches
   * without send-time AI-settings persistence, and commits the snapshot inside the same
   * config write that claims the execution at acceptance, only if its inputs are unchanged.
   */
  agentTaskAi?: AgentTaskTurnAi;
  attentionPolicy?: BackgroundWorkAttentionPolicy;
  /**
   * The best-of group this turn is a candidate of (task(kind: "workspace", n)). It goes on the
   * created workspace's row, as on a sub-agent candidate's, never on the handle record: the
   * previous release parses records strictly (WorkspaceTurnSnapshot). workspace.mode "new" only.
   */
  bestOf?: WorkspaceTurnGroupSlot;
  /** "shared": the created workspace borrows its creator's desktop. workspace.mode "new" only. */
  desktop?: "shared" | "isolated";
  /**
   * The creating call's hold on the turn's wake (holdWorkspaceTurnWakes): the handle joins it the
   * moment it exists, before the turn can settle.
   */
  wakeHold?: WorkspaceTurnWakeHold;
  /**
   * Internal-only: dispatch the prompt through this sender instead of
   * workspaceService.sendMessage. A bash-monitor wake that reactivates an inactive
   * sub-agent keeps the wake row's own metadata and acceptance callbacks while the
   * handle lifecycle around the send stays this manager's.
   */
  sendMessage?: WorkspaceTurnHost["sendMessage"];
  /**
   * Internal-only: send ids the row that accepts the prompt carries (a sub-agent reactivation
   * that prepends its kept initial brief, #5544). The send skips on-send compaction, which would
   * fold the prompt into a follow-up dispatched later without these ids.
   */
  sendIdentities?: SendIdentity[];
  /**
   * Internal-only: the prompt triggers agent-message payload rows already appended to the
   * target's history (an agent message that reawakens an inactive sub-agent). The send skips
   * on-send compaction, as AgentSession does for pre-turn rows: the summary would replace the
   * payload, and the turn would answer a trigger whose message is gone. Mid-stream forcing
   * still guards the context limit.
   */
  followsPayloadRows?: true;
  /**
   * Internal-only: the prompt is that agent message's trigger. Its attribution rides on the
   * turn's correlation, as a live send's does, so the transcript folds the trigger into the
   * payload card it names instead of showing it as a user message.
   */
  agentPeerMessageTrigger?: AgentPeerMessageMeta;
  /**
   * Internal-only: a reported sub-agent's own background monitor, or the user's answer to its
   * question, started this turn, after the final report at this time. The turn's reports reach
   * the parent marked late.
   */
  lateAfter?: string;
  /**
   * Internal-only, with lateAfter: the parent runs bash-only, so the late turn's end (its final
   * text, failure or interruption) reaches the parent as nothing at all. Only the messages the
   * child sends its creator with task_send_message reach it, and the child's prompt says so.
   */
  silentLate?: true;
}

/**
 * The send ids of a workspace turn's prompt, and whether its send skips on-send compaction:
 * the compaction follow-up would carry the prompt without those ids, and it would summarize
 * away payload rows the prompt triggers (see sendIdentities and followsPayloadRows).
 */
function workspaceTurnSendFields(
  args: Pick<WorkspaceTurnCreateArgs, "sendIdentities" | "followsPayloadRows">
): { sendIdentities?: SendIdentity[]; skipOnSendCompaction?: true } {
  return {
    ...(args.sendIdentities != null ? { sendIdentities: args.sendIdentities } : {}),
    ...(args.sendIdentities != null || args.followsPayloadRows === true
      ? { skipOnSendCompaction: true as const }
      : {}),
  };
}

/**
 * A handle record plus what this process keeps about the turn in memory only (lateAfter). The
 * record keeps the previous release's fields: that release parses records with a strict schema,
 * and an unknown field makes it read the record as missing and drop an in-flight continuation.
 */
export interface WorkspaceTurnSnapshot extends WorkspaceTurnTaskHandleRecord {
  lateAfter?: string;
}

/** A call's hold on the wakes of the turns it prints itself (holdWorkspaceTurnWakes). */
export interface WorkspaceTurnWakeHold extends Disposable {
  /** Holds this handle's wake from now on; createWorkspaceTurn calls it as it mints the handle. */
  add(handleId: string): void;
}

/** interruptWorkspaceTurn's answer. */
export interface WorkspaceTurnInterruptResult {
  workspaceId: string;
  /**
   * Set only when this call ended the turn. ownerWaited: the owner itself awaited the turn, so it
   * heard the interrupt there.
   */
  stopped?: { ownerWaited: boolean };
}

/** A candidate's place in its best-of group: the row field `bestOf`. */
export interface WorkspaceTurnGroupSlot {
  groupId: string;
  index: number;
  total: number;
}

/**
 * The candidate turns of one task(kind: "workspace", n) call. Its members are the creator's
 * handle records that created a workspace whose row carries the group: the row's handle tag names
 * the record, and the record names the row back, so a row that copied the tags joins nothing. A
 * later mode="existing" turn on a candidate is another record and never a member. Keyed by the
 * creator (the records' owner) and the group ID; sub-agent groups are keyed by their parent.
 */
export interface WorkspaceTurnGroup {
  ownerWorkspaceId: string;
  groupId: string;
  total: number;
  /**
   * A candidate's create has not settled (beginWorkspaceTurnGroupCreate): that candidate is no
   * member yet, so the group is not whole.
   */
  creating: boolean;
  /** In candidate order. */
  members: ReadonlyArray<{
    handleId: string;
    workspaceId: string;
    index: number;
    status: WorkspaceTurnTaskStatus;
  }>;
}

/** Whether a workspace target names a git branch: its own (branchName) or its base (trunkBranch). */
function namesGitBranch(target: WorkspaceTurnCreateArgs["workspace"]): boolean {
  return (
    coerceNonEmptyString(target?.branchName) != null ||
    coerceNonEmptyString(target?.trunkBranch) != null
  );
}

/** Why a turn's workspace cannot take the best-of slot or desktop it asks for, or null. */
function createdWorkspaceBindingRefusal(
  args: Pick<WorkspaceTurnCreateArgs, "bestOf" | "desktop" | "workspace">,
  mode: "new" | "fork" | "existing"
): string | null {
  if (mode !== "new") {
    return args.bestOf == null && args.desktop == null
      ? null
      : "bestOf and desktop need workspace.mode new";
  }
  // A disposable row goes with its settled turn, and with it the candidate's group membership.
  return args.bestOf != null && args.workspace?.disposable === true
    ? "a best-of candidate cannot be disposable: omit workspace.disposable, or set n to 1"
    : null;
}

/** The row fields a created workspace gets before its turn's record persists. */
interface CreatedWorkspaceBinding {
  bestOf?: WorkspaceTurnGroupSlot;
  desktopOwnerWorkspaceId?: string;
}

/**
 * Whether a target row mirrors its turn's status (taskExecutionStatus): a sub-agent's row, and a
 * created workspace's on a borrowed desktop, whose active status is the desktop's ledger.
 */
function mirrorsTurnExecution(row: WorkspaceConfigEntry | undefined): boolean {
  return row?.parentWorkspaceId != null || row?.taskDesktopOwnerWorkspaceId !== undefined;
}

/**
 * Whether a row borrows a desktop for one delegated turn only: a created workspace on a shared
 * desktop. A sub-agent's binding lasts, since each reawakening marks its row active again. Nothing
 * marks a created row active for a turn the user starts there, so its loan ends with the turn it
 * was lent for (endDesktopLoan), and later turns use the workspace's own desktop.
 */
function lendsDesktopForOneTurn(row: WorkspaceConfigEntry): boolean {
  return row.parentWorkspaceId == null && row.taskDesktopOwnerWorkspaceId !== undefined;
}

/** The end of a created workspace's desktop loan: its binding goes with the mirror that held it. */
function endDesktopLoan(row: WorkspaceConfigEntry): void {
  delete row.taskDesktopOwnerWorkspaceId;
  delete row.taskExecutionId;
  delete row.taskExecutionStatus;
}

type LentDesktopRow = ExecutionMirror & { id: string };

/** The created rows on a lent desktop, which startup reconciliation visits as it does sub-agents. */
function listLentDesktopRows(cfg: ProjectsConfig): LentDesktopRow[] {
  return [...cfg.projects.values()]
    .flatMap((project) => project.workspaces)
    .filter((row): row is WorkspaceConfigEntry & LentDesktopRow => {
      return row.id != null && lendsDesktopForOneTurn(row);
    });
}

interface TimestampedWorkspaceTurn {
  record: WorkspaceTurnTaskHandleRecord;
  updatedAtMs: number;
}

/**
 * The record a row's execution mirror stands for at startup: the one it names, unless a record of
 * its workspace is newer. That recovers the crash window where the handle record became durable
 * before the row's pointer. Records with invalid timestamps are left out by the caller, so a
 * corrupt record cannot outrank active work.
 */
function selectExecutionRecord(
  row: LentDesktopRow,
  records: {
    byWorkspaceId: ReadonlyMap<string, TimestampedWorkspaceTurn[]>;
    byHandleId: ReadonlyMap<string, TimestampedWorkspaceTurn>;
  }
): WorkspaceTurnTaskHandleRecord | undefined {
  const referenced =
    row.taskExecutionId != null ? records.byHandleId.get(row.taskExecutionId) : undefined;
  let selected = referenced;
  for (const candidate of records.byWorkspaceId.get(row.id) ?? []) {
    if (selected == null || candidate.updatedAtMs > selected.updatedAtMs) selected = candidate;
  }
  return selected?.record;
}

/** A settled turn's terminal mirror, or the end of the loan the turn was lent, in one write. */
function recordTerminalMirror(row: WorkspaceConfigEntry, status: WorkspaceTurnTaskStatus): void {
  if (lendsDesktopForOneTurn(row)) endDesktopLoan(row);
  else row.taskExecutionStatus = status;
}

interface WorkspaceTurnGroupRow {
  workspaceId: string;
  index: number;
  handleId: string;
}

/** The rows that carry a best-of group and name a workspace-turn handle, in candidate order. */
function listWorkspaceTurnGroupRows(cfg: ProjectsConfig, groupId: string): WorkspaceTurnGroupRow[] {
  const rows = [...cfg.projects.values()].flatMap((project) =>
    project.workspaces.flatMap((row) => {
      const handleId: unknown = row.tags?.[WORKSPACE_TURN_TASK_TAGS.handle];
      return row.id != null && row.bestOf?.groupId === groupId && isWorkspaceTurnTaskId(handleId)
        ? [{ workspaceId: row.id, index: row.bestOf.index, handleId }]
        : [];
    })
  );
  return rows.sort((left, right) => left.index - right.index);
}

/** Whether a candidate is still created or still runs, so its group holds every result. */
export function isWorkspaceTurnGroupHeld(group: WorkspaceTurnGroup): boolean {
  return (
    group.creating || group.members.some((member) => isActiveWorkspaceTurnTaskStatus(member.status))
  );
}

/** The key of a best-of group's pending creates: the creator and the group. */
function workspaceTurnGroupKey(ownerWorkspaceId: string, groupId: string): string {
  return `${ownerWorkspaceId}\u0000${groupId}`;
}

export interface WorkspaceTurnCreateResult {
  taskId: string;
  kind: "workspace_turn";
  status: "queued" | "starting" | "running";
  workspaceId: string;
  /**
   * Active same-owner handle on the target that this tool-end follow-up may
   * supersede at the target's next tool boundary (that handle then settles
   * interrupted quietly). In-memory result only, never persisted.
   */
  maySupersedeTaskId?: string;
}

export interface WorkspaceTurnWaitResult {
  taskId: string;
  workspaceId: string;
  updatedAt: string;
  reportMarkdown: string;
  title?: string;
  messageId?: string;
  finalMessageRef?: WorkspaceTurnFinalMessageRef;
  lateAfter?: string;
}

type WorkspaceTurnMuxMetadata = Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;

/**
 * A correlated stream end that may let its live turn go on (see
 * WorkspaceTurnManager.classifyTurnEnding): whether it ended with a final response, and the
 * successful propose_plan it ended with.
 */
interface OpenTurnEnding {
  finished: boolean;
  proposedPlan: { planPath: string } | null;
}

/** The prompt that asks a live turn's work to finish (WorkspaceTurnManager.askTurnToFinish). */
interface TurnRecoveryPrompt {
  completionKind: CompletionKind;
  /** The agent the ended stream ran; the prompt runs it again. */
  agentId: string | undefined;
  /** Runs after the attempt is charged, before the prompt is sent (beforeRecoveryPrompt). */
  beforeSend: (() => void) | undefined;
}

/**
 * Whether a stream ended with its work's outcome: a required-tool stop, or an explicit "stop" with
 * text after its last tool part (the final response a sub-agent's report needs too).
 */
function endsWithFinalResponse(event: StreamEndEvent): boolean {
  return (
    event.metadata.stopCause?.kind === "required-tool" ||
    (event.metadata.finishReason === "stop" &&
      findFinalAssistantResponseInParts(event.parts) != null)
  );
}

/**
 * How a stream end leaves its turn by the stream's own ending: null when the ending settles the
 * turn as before (a final response, a required-tool stop, or a tool-boundary stop, which keeps
 * its own cut or continuation-failure outcome), or the ending that may let the turn go on. As for
 * a sub-agent (TaskService.readChildStreamEndReport), only an explicit "stop" with text after the
 * last tool part is a final response: a missing finish reason is no proof of a clean stop. A
 * successful propose_plan may be a plan turn's report, whatever the finish.
 */
function classifyStreamEnding(event: StreamEndEvent): OpenTurnEnding | null {
  const proposedPlan = findProposePlanSuccessInParts(event.parts);
  const finished = endsWithFinalResponse(event);
  if (isIntermediateToolStopMetadata(event.metadata) || (finished && proposedPlan == null)) {
    return null;
  }
  return { finished, proposedPlan };
}

/** A tool-boundary stop: finish reason "tool-calls" without a required-tool stop. */
function isIntermediateToolStopMetadata(
  metadata: Pick<StreamEndEvent["metadata"], "finishReason" | "stopCause"> | undefined
): boolean {
  return metadata?.finishReason === "tool-calls" && metadata.stopCause?.kind !== "required-tool";
}

/** True when both history sequences are known and `later` comes after `earlier`. */
function isLaterHistorySequence(later: unknown, earlier: unknown): boolean {
  return typeof later === "number" && typeof earlier === "number" && later > earlier;
}

/** How a target's stream end settles its delegated turn (see finalizeWorkspaceTurnFromStreamEnd). */
export interface WorkspaceTurnStreamEndOptions {
  /**
   * Runs when the stream end would settle the turn (`turn`) as `status`: true keeps the turn open.
   * The caller then defers the stream end it passed (markWorkspaceTurnStreamEndDeferred), so a
   * later stream end of the turn decides again, or settles the turn itself (TaskService holds a
   * sub-agent's reply while its own background jobs run, and a later turn of the hold sends the
   * reply it held, even when that turn failed).
   */
  readonly holdSettlement?: (
    turn: WorkspaceTurnMuxMetadata,
    status: "completed" | "error",
    /** The stream end it would settle with: a tool step's final reply when history has it. */
    settledBy: StreamEndEvent
  ) => boolean;
  /**
   * Runs as the stream end completes the turn, before the settlement: what it returns is appended
   * to the turn's report (TaskService ends the target's exit wakes here and notes the owed ones).
   */
  readonly beforeCompletion?: () => string | undefined;
  /** Settle a stream end that was deferred: a report hold's release of the reply it kept. */
  readonly settleDeferred?: true;
  /**
   * Runs once the stream end asks the turn's work to finish, before the prompt is sent. An agent
   * task's stream end owes its attempt a decision, and WorkspaceService refuses a send under that
   * attempt while the decision is pending, so TaskService decides the stream a nonreport here.
   */
  readonly beforeRecoveryPrompt?: () => void;
}

interface WorkspaceTurnWaiter extends BackgroundableForegroundWaiter {
  handleId: string;
  resolve: (result: WorkspaceTurnWaitResult) => void;
}

/** Maximum consecutive auto-resumes before stopping. Prevents infinite loops when descendants are stuck. */

/**
 * Stream errors classified non-retryable by RetryManager that nevertheless have
 * in-session recovery paths for workspace turns (queued continuation after a
 * soft abort, compaction retry on context overflow). All auto-retryable errors
 * (e.g. stream_truncated, network, server_error) are additionally treated as
 * recoverable by isWorkspaceTurnRecoverableStreamError below, because the child
 * session schedules an in-session auto-retry for them.
 */
const WORKSPACE_TURN_RECOVERABLE_STREAM_ERRORS: ReadonlySet<StreamErrorType> = new Set([
  "aborted",
  "context_exceeded",
]);

/**
 * The branch a new workspace turn starts from. An omitted trunkBranch is the owner's branch: for
 * a worktree owner, the branch its checkout is on now, which an auto-named owner's workspace name
 * does not name. Where the checkout is not read, an isolation "none" owner falls back to the
 * branch its shared checkout was on when it was created, since its synthetic name names none.
 */
async function resolveWorkspaceTurnTrunkBranch(
  requested: string | null | undefined,
  owner: { workspace: WorkspaceConfigEntry } | null,
  ownerMeta: { name: string; runtimeConfig: RuntimeConfig },
  checkout: () => { runtime: Runtime; workspacePath: string }
): Promise<string> {
  const sharedBranch =
    owner?.workspace.taskIsolation === "none"
      ? coerceNonEmptyString(owner.workspace.taskTrunkBranch)
      : undefined;
  return (
    coerceNonEmptyString(requested) ??
    (await readWorkspaceBranch(ownerMeta.runtimeConfig, sharedBranch ?? ownerMeta.name, checkout))
  );
}

/** A createWorkspaceTurn caller that waits for a parallel slot instead of failing. */
interface ParallelSlotWaiter {
  /** The calls ahead of it in this backend's line: each will take a slot that frees before it. */
  callsAhead: () => number;
  onLimitReached: (running: number, maxParallel: number) => void;
  abortSignal?: AbortSignal;
}

/**
 * Passes on only a wait that differs from the last one: a call that every change to the line
 * tells its place, or that rejoins the line after it was woken, hears no repeat.
 */
function changedSlotWaits(
  onSlotWait: (wait: ParallelSlotWait) => void
): (wait: ParallelSlotWait) => void {
  let last: ParallelSlotWait | undefined;
  return (wait) => {
    if (
      last?.place === wait.place &&
      last.running === wait.running &&
      last.maxParallel === wait.maxParallel
    ) {
      return;
    }
    last = wait;
    onSlotWait(wait);
  };
}

/**
 * A createWorkspaceTurnWhenSlotFree call's place in this backend's line for a parallel slot, held
 * from its first try to its last, so a new call queues behind the calls already in line and a
 * woken call that another creation beats to its slot keeps its place.
 */
interface ParallelSlotTicket {
  /** Set while the call waits: resolves that wait. */
  wake?: () => void;
  /** Whether the call has waited, so it hears its place in line. */
  waited: boolean;
  /** Its 1-based place in the line, after each change to the line. */
  placed: (place: number) => void;
}

const PARALLEL_SLOT_WAIT_INTERRUPTED =
  "Task.createWorkspaceTurn: interrupted while waiting for a parallel slot; no workspace was created";

/**
 * Refuses a turn while maxParallelAgentTasks turns are active, telling a caller that waits. A
 * waiting caller also leaves a free slot to each call ahead of it in line. A waiting caller
 * interrupted after it was woken is refused too, so no stopped call starts work.
 */
function claimParallelSlot(
  activeCount: number,
  maxParallel: number,
  waiter: ParallelSlotWaiter | undefined
): Result<void, string> {
  if (waiter?.abortSignal?.aborted === true) return Err(PARALLEL_SLOT_WAIT_INTERRUPTED);
  if (activeCount + (waiter?.callsAhead() ?? 0) < maxParallel) return Ok(undefined);
  waiter?.onLimitReached(activeCount, maxParallel);
  return Err(
    `Task.createWorkspaceTurn: maxParallelAgentTasks exceeded (active=${activeCount}, max=${maxParallel})`
  );
}

/**
 * The prompt that continues a disposable target's turn after a restart, as a running sub-agent's
 * restart prompt does (TaskService.sendStartupRestartNudge).
 */
const WORKSPACE_TURN_RESTART_PROMPT =
  "Xum restarted while this turn was running. Continue where you left off. " +
  "When you have a final answer, return it in your final assistant message.";

/** The model, agent and thinking level a turn's launch ran with: its last anchor row's. */
function restartLaunchOf(
  anchors: readonly MuxMessage[]
): Partial<Pick<StartupRetrySendOptions, "model" | "agentId" | "thinkingLevel">> {
  const launch = anchors.at(-1)?.metadata?.retrySendOptions;
  return {
    model: coerceNonEmptyString(launch?.model),
    agentId: coerceNonEmptyString(launch?.agentId),
    thinkingLevel: launch?.thinkingLevel,
  };
}

/** How many creators restartStopScope walks above a turn's owner; a deeper chain stops there. */
const RESTART_STOP_SCOPE_MAX_CREATORS = 64;

/**
 * The workspaces whose hard Stop holds a restarted turn: its target, its owner, and the owner's
 * creators up to a root (creatorWorkspaceId), ending at a cycle or past
 * RESTART_STOP_SCOPE_MAX_CREATORS.
 */
function restartStopScope(cfg: ProjectsConfig, record: WorkspaceTurnTaskHandleRecord): string[] {
  const scope = [record.workspaceId];
  let workspaceId: string | undefined = record.ownerWorkspaceId;
  while (
    workspaceId != null &&
    !scope.includes(workspaceId) &&
    scope.length <= RESTART_STOP_SCOPE_MAX_CREATORS + 1
  ) {
    scope.push(workspaceId);
    workspaceId = findWorkspaceEntry(cfg, workspaceId)?.workspace.creatorWorkspaceId ?? undefined;
  }
  return scope;
}

/** Marker persisted by settleStaleWorkspaceTurn when restart recovery interrupts a handle. */
const WORKSPACE_TURN_STALE_RESTART_ERROR = "Workspace turn interrupted after restart";
/** Statuses that occupy a task slot; the global turn counts read only these. */
const COUNTED_WORKSPACE_TURN_STATUSES: readonly WorkspaceTurnTaskStatus[] = [
  "queued",
  "starting",
  "running",
];

/**
 * Live-owner lock of one workspace turn (#4446). A handle's liveness lives in the memory of the
 * backend that runs it, so with several backends on one Xum root (desktop beside `xum server`,
 * XUM_ALLOW_MULTIPLE_INSTANCES=1) no other backend may judge it stale from its own memory. The
 * running backend holds this lock while the handle is active and releases it when the handle
 * settles; the lock kit never reclaims it from a live holder (#4461), so another backend can take
 * it only once the owner has died (restart recovery) or never took it (records from older builds).
 */
export function workspaceTurnOwnerLockPath(rootDir: string, handleId: string): string {
  return path.join(rootDir, "locks", "workspace-turns", `${handleId}.lock`);
}
/** Renewal cadence for the lock kit only (a new lock: no older build reclaims it by age). */
const WORKSPACE_TURN_OWNER_LOCK_STALE_MS = 5 * 60 * 1000;

/** Handle store whose writes release the live-owner lock once a handle is no longer active. */
class OwnedWorkspaceTurnHandleStore extends TaskHandleStore {
  constructor(
    config: Config,
    private readonly afterUpsert: (record: WorkspaceTurnTaskHandleRecord) => Promise<void>,
    locks: SessionLocks
  ) {
    super(config, locks);
  }

  override async upsertWorkspaceTurn(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    await super.upsertWorkspaceTurn(record);
    await this.afterUpsert(record);
  }
}

/**
 * Reason persisted when other queued input (a manual user message, /compact)
 * cut a delegated turn at a tool boundary and superseded it. The target
 * workspace continues under the new input, so the owner sees an interruption
 * with this explanation rather than a task failure.
 */
const WORKSPACE_TURN_SUPERSEDED_BY_NEW_INPUT_ERROR =
  "Workspace turn superseded by new input in the target workspace; the workspace continues under that input and this delegated turn will not report";

/** A human-authored child input that redirects the delegated turn. */
function isManualChildWorkspaceInput(message: HistoryControlRow): boolean {
  if (message.role !== "user") {
    return false;
  }
  if (message.metadata?.synthetic !== true) {
    return true;
  }
  const muxMetadata = message.metadata.muxMetadata;
  if (
    !isPlainObject(muxMetadata) ||
    muxMetadata.type !== "compaction-request" ||
    muxMetadata.source !== "auto-compaction"
  )
    return false;
  // Control rows need not be valid MuxMessages. Read only the guarded dispatch
  // source, including the legacy continuation field, instead of casting payloads.
  const parsed = isPlainObject(muxMetadata.parsed) ? muxMetadata.parsed : undefined;
  const followUp = parsed?.followUpContent ?? parsed?.continueMessage;
  return !(
    isPlainObject(followUp) &&
    isPlainObject(followUp.dispatchOptions) &&
    followUp.dispatchOptions.source === "internal-resume"
  );
}

/**
 * Reason prefix persisted when the owner's OWN follow-up turn (task
 * kind="workspace", mode="existing", tool-end dispatch) cut its active
 * delegated turn at a tool boundary. The full reason names the successor
 * handle. Wording stays neutral third-person: the persisted error can surface
 * to a direct parent that did NOT initiate the successor (parent ≠ owner
 * envelope case) and to any awaiting workspace — second-person phrasing
 * belongs only in the initiating task tool's creation note. This flavor
 * settles quietly for the owner (no terminal-attention wake, no direct-parent
 * envelope when the parent IS the owner): an agent should not be woken merely
 * to learn the expected consequence of a follow-up it just initiated.
 */
const WORKSPACE_TURN_SUPERSEDED_BY_OWNER_FOLLOW_UP_ERROR_PREFIX =
  "Workspace turn superseded by follow-up turn ";

function buildOwnerFollowUpSupersededError(successorHandleId: string): string {
  return (
    `${WORKSPACE_TURN_SUPERSEDED_BY_OWNER_FOLLOW_UP_ERROR_PREFIX}${successorHandleId} from the ` +
    "same owner workspace; the workspace continues under that turn and will report there. " +
    "This supersede is the expected consequence of that follow-up."
  );
}

/**
 * The error string is the durable flavor marker (no schema field): prefix
 * matching keeps old records parseable on downgrade while letting suppression
 * decisions derive purely from the persisted record.
 */
function isOwnerFollowUpSupersededWorkspaceTurnInterrupt(
  record: Pick<WorkspaceTurnTaskHandleRecord, "status" | "error">
): boolean {
  return (
    record.status === "interrupted" &&
    record.error?.startsWith(WORKSPACE_TURN_SUPERSEDED_BY_OWNER_FOLLOW_UP_ERROR_PREFIX) === true
  );
}

/**
 * Distinguishes queue-cut supersede interrupts (both flavors: generic new
 * input and owner follow-up) from explicit cancellations (user Esc,
 * task_stop): supersedes still deliver a terminal continuation to a
 * persistent child's direct parent, while explicit cancels stay silent because
 * the canceller already knows the outcome. Only notification decisions consult
 * the owner-follow-up sub-flavor.
 */
function isSupersededWorkspaceTurnInterrupt(
  record: Pick<WorkspaceTurnTaskHandleRecord, "status" | "error">
): boolean {
  return (
    (record.status === "interrupted" &&
      record.error === WORKSPACE_TURN_SUPERSEDED_BY_NEW_INPUT_ERROR) ||
    isOwnerFollowUpSupersededWorkspaceTurnInterrupt(record)
  );
}

/** A copy of the record that cannot enqueue a terminal wake when it settles. */
function withoutAttentionPolicy(
  record: WorkspaceTurnTaskHandleRecord
): WorkspaceTurnTaskHandleRecord {
  const quiet = { ...record };
  delete quiet.attentionPolicy;
  return quiet;
}

/**
 * Terminal settlements whose owner terminal-attention wake is suppressed. A
 * pure function of the settled record so live settlement, startup recovery,
 * and resettle agree — restarts must not resurrect a suppressed wake.
 * Deliberately NOT recorded via terminalAttentionNotifiedAt (which means "a
 * notification was delivered"): deriving from the record keeps the audit trail
 * clean and stays downgrade-safe with no schema change.
 */
export function workspaceTurnTerminalAttentionSuppressed(
  record: Pick<WorkspaceTurnTaskHandleRecord, "status" | "error">
): boolean {
  return isOwnerFollowUpSupersededWorkspaceTurnInterrupt(record);
}

/**
 * A terminal outcome's version. A handle can self-heal from an error into a corrected completion,
 * so a wake names the exact outcome it announces and an in-flight stale drain cannot transition
 * the replacement's notification.
 */
function workspaceTurnTerminalOutcomeGenerationId(
  record: Pick<WorkspaceTurnTaskHandleRecord, "handleId" | "status" | "updatedAt">
): string {
  return `${record.handleId}:${record.status}:${record.updatedAt}`;
}

/**
 * Whether a pending wake announces an outcome that an explicit Stop replaced (a restart
 * recovery outcome). The Stop is quiet, and its delete of that wake cannot retract a drain's
 * listPending snapshot, so the drain's reread of the record decides. A wake for the Stop's own
 * outcome still notifies. A legacy wake names no generation: it counts as replaced when it is
 * older than the Stop's write, the timestamp test that
 * recoverTerminalWorkspaceTurnAttentionNotifications applies to legacy wakes.
 */
export function workspaceTurnWakeReplacedByStop(
  notification: Pick<TerminalAttentionNotification, "generationId" | "createdAt">,
  record: WorkspaceTurnTaskHandleRecord
): boolean {
  if (record.status !== "interrupted" || record.error != null) return false;
  // An unparsable time compares false, so that wake still notifies.
  return notification.generationId == null
    ? Date.parse(notification.createdAt) < Date.parse(record.updatedAt)
    : notification.generationId !== workspaceTurnTerminalOutcomeGenerationId(record);
}

/**
 * True when the direct parent initiated the superseding follow-up and needs no
 * failure envelope: the outcome is the expected consequence of its own
 * follow-up (announced in that follow-up's task tool result). When parent ≠
 * owner (descendant-agent case: an ancestor-owned handle on a persistent
 * child), delivery proceeds — the direct parent did not cause the cut.
 */
function ownerFollowUpSupersedeSkipsDirectParent(
  record: Pick<WorkspaceTurnTaskHandleRecord, "status" | "error" | "ownerWorkspaceId">,
  directParentWorkspaceId: string | null | undefined
): boolean {
  return (
    isOwnerFollowUpSupersededWorkspaceTurnInterrupt(record) &&
    directParentWorkspaceId === record.ownerWorkspaceId
  );
}

/**
 * Attribution of the queued/engaged input that cut a delegated turn at a tool
 * boundary. Replaces a boolean so settlement can distinguish the owner's own
 * follow-up (settles quietly) from other input (notifies as today). `null`
 * means no live cut evidence (the tool-calls finish falls through to the
 * truncation branch). "preserved" carries a persisted supersede classification
 * verbatim through the repair path (never invents or downgrades a flavor).
 */
type QueueCutSupersedeEvidence =
  | { kind: "same_owner_follow_up"; successorHandleId: string }
  | { kind: "other_input" }
  | { kind: "preserved"; error: string }
  | null;

/**
 * Settled workspace-turn records eligible for self-heal correction (resettle from a
 * correlated stream-end, or read-time repair/revive): transient stream-error settlements
 * (status "error"), stale restart-recovery interrupts, and queue-cut supersedes (late
 * correlated evidence of the same turn proves it actually continued). Explicit interrupts —
 * user Esc, task_terminate, cancel reasons — must stay terminal even if a late correlated
 * stream-end or same-turn retry evidence arrives, so canceled work never resurfaces as
 * completed.
 */
function isSelfHealEligibleSettledWorkspaceTurn(
  record: Pick<WorkspaceTurnTaskHandleRecord, "status" | "error">
): boolean {
  if (record.status === "error") {
    return true;
  }
  return (
    (record.status === "interrupted" && record.error === WORKSPACE_TURN_STALE_RESTART_ERROR) ||
    // Both supersede flavors (generic new input and owner follow-up) stay
    // self-heal eligible: late correlated evidence proves the turn continued.
    isSupersededWorkspaceTurnInterrupt(record)
  );
}

/** The error and delivery markers of a settled outcome that `next` replaces. */
function retireSettledOutcomeFields(next: WorkspaceTurnTaskHandleRecord): void {
  delete next.error;
  delete next.directParentResultDeliveryRequiredAt;
  delete next.directParentResultDeliveredAt;
  delete next.terminalAttentionNotifiedAt;
}

/**
 * The interrupt's answer when a handle has nothing left to stop: an error for a finished turn,
 * and an idempotent no-op for an explicit Stop or a supersede. Proceeding would stopStream the
 * target workspace's *current* stream, e.g. the manual message or /compact that superseded the
 * delegated turn. A restart-recovery interrupt gets no answer here (isSupersededRestartInterrupt).
 */
/** interruptWorkspaceTurn's afterInterruptPersisted, for a record this call interrupted. */
async function runAfterInterruptPersisted(
  record: WorkspaceTurnTaskHandleRecord | undefined,
  options:
    | { afterInterruptPersisted?: (record: WorkspaceTurnTaskHandleRecord) => Promise<void> }
    | undefined
): Promise<void> {
  const hook = options?.afterInterruptPersisted;
  if (record == null || hook == null) return;
  try {
    await hook(record);
  } catch (error: unknown) {
    log.warn("interruptWorkspaceTurn: afterInterruptPersisted failed", {
      handleId: record.handleId,
      error: getErrorMessage(error),
    });
  }
}

function settledInterruptResult(
  record: WorkspaceTurnTaskHandleRecord
): Result<{ workspaceId: string }, string> | undefined {
  if (record.status === "completed" || record.status === "error") {
    return Err(`Workspace turn is already ${record.status} and cannot be interrupted.`);
  }
  if (record.status === "interrupted" && record.error !== WORKSPACE_TURN_STALE_RESTART_ERROR) {
    return Ok({ workspaceId: record.workspaceId });
  }
  return undefined;
}

/**
 * A workspace-turn stream error may resolve without parent intervention when
 * the child can still make progress on its own. The caller must still confirm
 * a retry/continuation is actually in flight
 * (hasRecoverableWorkspaceTurnRetryInFlight) before leaving the handle running;
 * exhausted or user-disabled auto-retry settles the handle terminally.
 *
 * Gating on isNonRetryableStreamError (instead of a narrow allowlist) keeps
 * this aligned with RetryManager: previously a transient provider drop
 * (stream_truncated) terminally settled the handle and falsely reported the
 * turn as failed to the parent, even though the child auto-retried and
 * continued the same turn seconds later.
 */
function isWorkspaceTurnRecoverableStreamError(errorType: StreamErrorType): boolean {
  return (
    WORKSPACE_TURN_RECOVERABLE_STREAM_ERRORS.has(errorType) ||
    !isNonRetryableStreamError({ type: errorType })
  );
}

async function runtimePathExists(runtime: Runtime, path: string): Promise<boolean> {
  assert(path.length > 0, "runtimePathExists: path must be non-empty");
  try {
    await runtime.stat(path);
    return true;
  } catch {
    return false;
  }
}

interface LiveWorkspaceTurnRegistration {
  handleId: string;
  ownerWorkspaceId: string;
  accepted: boolean;
  /**
   * The turn record's createdAt: a sub-agent the target created at or after it is the turn's
   * work, so its messages continue the turn (TaskService continuesDelegatedTurn).
   */
  createdAt: string;
}

/**
 * Live delegated-turn registrations keyed by target workspace. Releasing one is the settlement
 * signal for peer messages that wait for the delegated turn to finish (#4997). Every settle,
 * recovery and stale-cleanup path releases through delete(), so hooking delete() here cannot miss
 * a path. Replacing a registration with set() is not a release: the next turn is still running.
 * Every registration goes through set(), so hooking it reports each new turn even when that turn
 * also settles before anyone looks (#5271).
 */
class LiveWorkspaceTurnRegistrations extends Map<string, LiveWorkspaceTurnRegistration> {
  constructor(
    private readonly onRegistered: (workspaceId: string, replacedHandleId?: string) => void,
    private readonly onReleased: (workspaceId: string, handleId: string) => void
  ) {
    super();
  }

  override set(workspaceId: string, registration: LiveWorkspaceTurnRegistration): this {
    // An update of the live turn (e.g. marking it accepted) is not a new turn.
    const replaced = super.get(workspaceId)?.handleId;
    super.set(workspaceId, registration);
    if (replaced !== registration.handleId) this.onRegistered(workspaceId, replaced);
    return this;
  }

  override delete(workspaceId: string): boolean {
    const released = super.get(workspaceId);
    const deleted = super.delete(workspaceId);
    if (released != null) this.onReleased(workspaceId, released.handleId);
    return deleted;
  }
}

/**
 * Why an agent-driven archive must refuse a permanent remote deletion: a dedicated Coder
 * workspace under the Coder "delete" policy, which unarchive cannot recreate.
 */
function remoteBoxDeletionRefusal(
  isDedicatedCoderWorkspace: boolean,
  coderArchiveBehavior: CoderWorkspaceArchiveBehavior
): string | undefined {
  if (isDedicatedCoderWorkspace && coderArchiveBehavior === "delete") {
    return 'Coder workspace archive behavior is set to "Delete", which would permanently delete the dedicated remote Coder workspace without user confirmation (unarchive cannot recreate it). Ask the user to archive this workspace manually or change the Coder archive behavior to "Keep" or "Stop".';
  }
  return undefined;
}

/**
 * The runtime and checkout a turn target's base is read through: its config row's, on the runtime
 * create() returned when the turn made it (a later edit of the row does not redirect the read).
 */
function baseReadTarget(
  row: NonNullable<ReturnType<typeof findWorkspaceEntry>>,
  createdRuntimeConfig: RuntimeConfig | undefined
): (WorkspaceMetadataForRuntime & { namedWorkspacePath: string }) | undefined {
  const name = coerceNonEmptyString(row.workspace.name);
  const namedWorkspacePath = coerceNonEmptyString(row.workspace.path);
  if (name == null || namedWorkspacePath == null) return undefined;
  return {
    id: row.workspace.id,
    runtimeConfig: createdRuntimeConfig ?? row.workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
    projectPath: row.projectPath,
    name,
    namedWorkspacePath,
  };
}

/**
 * A plugin agent that Xum loads but refuses is not an unknown agent (RFC A4): its reason is named.
 */
function agentLookupFailure(error: unknown, agentId: string): string {
  return error instanceof PluginAgentRefusalError
    ? `Task.createWorkspaceTurn: ${formatPluginAgentRefusal(error)}`
    : `Task.createWorkspaceTurn: unknown agentId (${agentId})`;
}

/** Why an agent's definition could not be read: an unreachable host (#4831), else a lookup miss. */
function agentReadFailure(error: unknown, agentId: string): string {
  return isRuntimeTransportError(error)
    ? formatRuntimeUnreachableError(
        `Task.createWorkspaceTurn: could not verify agentId (${agentId})`,
        error
      )
    : agentLookupFailure(error, agentId);
}

type ResolvedAgentFrontmatter = Awaited<ReturnType<typeof resolveAgentFrontmatter>>;

/**
 * The caller's error when a new turn's target refuses its agent, not finally: the created
 * workspace stays, owned by the caller, for a retry with workspace.mode="existing" once the target
 * is ready. A disposable one goes in the settlement's best-effort cleanup, so the wording does not
 * promise its removal.
 */
function createdTargetAgentRefusalError(
  message: string,
  disposable: boolean,
  targetWorkspaceId: string
): string {
  return disposable
    ? `${message} — no turn was dispatched; automatic cleanup of the disposable workspace (${targetWorkspaceId}) was scheduled (if cleanup fails, it remains owned by this caller and retryable via workspace.mode="existing")`
    : `${message} — no turn was dispatched; the created workspace (${targetWorkspaceId}) is owned by this caller and can be retried via workspace.mode="existing" once ready`;
}

/** What the removal of a finally refused target left behind (removeFinallyRefusedTarget). */
function createdTargetRemovalOutcome(removal: CreatedTargetRemoval, checkoutPath: string): string {
  if (!removal.success) {
    return `could not be removed (${removal.error}): it may remain at ${checkoutPath}.`;
  }
  const leftovers = (removal.warnings ?? []).map((warning) => warning.description);
  return leftovers.length > 0 ? `was only partly removed: ${leftovers.join(" ")}` : "was removed.";
}

/**
 * A branch a removed creation made that the local project repository still lists. A listing that
 * fails cannot show the branch is gone, so it is named. On other runtimes the branch lives in the
 * checkout, which the removal outcome names if it remains.
 */
async function remainingCreatedBranch(
  metadata: FrontendWorkspaceMetadata,
  branchName: string | undefined
): Promise<string | undefined> {
  const runtimeMode = getRuntimeType(metadata.runtimeConfig);
  if (branchName == null || !LOCAL_BRANCH_RUNTIME_MODES.includes(runtimeMode)) return undefined;
  const branches = await listLocalBranches(metadata.projectPath).catch(() => [branchName]);
  return branches.includes(branchName) ? branchName : undefined;
}

/** A new turn target's creation result, with what its init can still write (see the type). */
function withInitWrites<T extends object>(
  result: Result<T, string>,
  initWrites: CreatedTargetInitWrites
): Result<T & { initWrites: CreatedTargetInitWrites }, string> {
  return result.success ? Ok({ ...result.data, initWrites }) : result;
}

/** What a new checkout's init can still write once create() resolved (CreatedTargetInitWrites). */
function newCheckoutInitWrites(
  runtimeConfig: RuntimeConfig | undefined,
  skipInitHook: boolean
): CreatedTargetInitWrites {
  if (!HOOK_ONLY_INIT_RUNTIME_MODES.includes(getRuntimeType(runtimeConfig))) return "setup";
  return skipInitHook ? "nothing" : "hook";
}

/** An owner-side agent verdict that post-create validation of the target decides instead. */
function deferAgentCheckToTarget(
  agentId: string,
  error: string,
  skipInitHook: boolean
): Result<{ skipInitHook: boolean }, string> {
  log.debug(
    "Task.createWorkspaceTurn: owner-side agent validation failed; deferring to the target checkout",
    { agentId, error }
  );
  return Ok({ skipInitHook });
}

/** Why a workspace turn may not use an agent whose definition it read. */
type WorkspaceTurnAgentRefusalReason = "not-selectable" | "disabled";

/**
 * Each refusal's text, and what the user can do once it is final in a turn's created workspace.
 * The settings override wins over a definition's own `disabled`, so enabling it there is enough.
 */
const WORKSPACE_TURN_AGENT_REFUSALS: Record<
  WorkspaceTurnAgentRefusalReason,
  { text: (agentId: string) => string; remedy: string }
> = {
  "not-selectable": {
    text: (agentId) =>
      `Task.createWorkspaceTurn: agentId is not selectable for workspace turns (${agentId})`,
    remedy: "it cannot be selected for this turn",
  },
  disabled: {
    text: (agentId) => `Task.createWorkspaceTurn: agentId is disabled (${agentId})`,
    remedy: "enable it in settings and run the turn again",
  },
};

function workspaceTurnAgentRefusalReason(
  cfg: ReturnType<Config["loadConfigOrDefault"]>,
  agentId: string,
  frontmatter: ResolvedAgentFrontmatter
): WorkspaceTurnAgentRefusalReason | null {
  if (!resolveAgentVisibility(frontmatter.ui).selectable) return "not-selectable";
  return isAgentEffectivelyDisabled({ cfg, agentId, resolvedFrontmatter: frontmatter })
    ? "disabled"
    : null;
}

/** Why a workspace turn may not use an agent whose definition it read; null when it may. */
function workspaceTurnAgentRefusal(
  cfg: ReturnType<Config["loadConfigOrDefault"]>,
  agentId: string,
  frontmatter: ResolvedAgentFrontmatter
): string | null {
  const reason = workspaceTurnAgentRefusalReason(cfg, agentId, frontmatter);
  return reason == null ? null : WORKSPACE_TURN_AGENT_REFUSALS[reason].text(agentId);
}

/**
 * A failed agent check in a reachable target. While the target's init may still change its agent
 * definitions, no verdict there is trustworthy, a refusal included: the hook may still be
 * installing or rewriting them, so the failure is explicitly transient instead of definitive.
 */
function targetAgentRefusal(
  agentId: string,
  failure: string,
  reason: WorkspaceTurnAgentRefusalReason | null,
  targetInitPending: boolean
): WorkspaceTurnTargetAgentRefusal {
  return targetInitPending
    ? {
        message: `Task.createWorkspaceTurn: the target workspace is still initializing, so agentId (${agentId}) could not be verified yet (${failure})`,
        finalReason: null,
      }
    : { message: failure, finalReason: reason };
}

/**
 * An uncorrelated stream-end that never supersedes the workspace's running turn: one that carries
 * other mux metadata, or a compaction's. Compaction turns are mechanical context operations, not
 * new delegated or user work: on-send compaction can consume a monitor-wake continuation mid-turn,
 * and its stream-end must not supersede the still-running workspace turn (the wake continuation
 * re-inherits the correlation from the compaction summary afterwards). A sub-agent's compaction
 * keeps its task agent's agentId, so its mode names it.
 */
function isExemptFromUncorrelatedSupersede(event: StreamEndEvent): boolean {
  if (event.metadata.muxMetadata != null) return true;
  return event.metadata.agentId === "compact" || event.metadata.mode === "compact";
}

/** A row with no creator link that is not a sub-agent (config load names a sub-agent's). */
function awaitsDelegatedCreator(row: WorkspaceConfigEntry): row is WorkspaceConfigEntry & {
  id: string;
} {
  return row.id != null && row.creatorWorkspaceId == null && row.parentWorkspaceId == null;
}

/**
 * A row with no creator link whose tags claim a creating handle and an owner that still exists.
 * Config loading keeps tag values as written, so a hand-edited tag can be a non-string.
 */
function claimedDelegatedCreator(
  row: WorkspaceConfigEntry,
  workspaceIds: ReadonlySet<string>
): { workspaceId: string; handleId: string; ownerId: string } | null {
  if (!awaitsDelegatedCreator(row)) return null;
  const handleId: unknown = row.tags?.[WORKSPACE_TURN_TASK_TAGS.handle];
  const ownerId: unknown = row.tags?.[WORKSPACE_TURN_TASK_TAGS.ownerWorkspaceId];
  if (typeof handleId !== "string" || !isWorkspaceTurnTaskId(handleId)) return null;
  if (typeof ownerId !== "string" || !isNameableCreator(row, ownerId, workspaceIds)) return null;
  return { workspaceId: row.id, handleId, ownerId };
}

/**
 * Why a workspace turn may not start, or null. Its project must be trusted. A new workspace sits
 * one level below its owner (R7 walks the creator chain, as Task.create's maxTaskNestingDepth
 * check does), so a workspace turn no longer starts the depth again at 0.
 */
function refuseWorkspaceTurnCreation(
  cfg: ReturnType<Config["loadConfigOrDefault"]>,
  taskProjectConfig: { trusted?: boolean } | undefined,
  ownerWorkspaceId: string,
  mode: string
): string | null {
  if (!taskProjectConfig?.trusted) {
    return "This project must be trusted before creating workspaces. Trust the project in Settings → Project trust, or create a workspace from the project page.";
  }
  if (mode !== "new") return null;
  const { maxTaskNestingDepth } = cfg.taskSettings ?? DEFAULT_TASK_SETTINGS;
  const requestedDepth = getTaskDepthFromConfig(cfg, ownerWorkspaceId) + 1;
  return requestedDepth > maxTaskNestingDepth
    ? `Task.createWorkspaceTurn: maxTaskNestingDepth exceeded (requestedDepth=${requestedDepth}, max=${maxTaskNestingDepth})`
    : null;
}

/** Store each confirmed creator that still exists on a row that still has no link; returns their IDs. */
function storeDelegatedTargetCreators(
  config: ProjectsConfig,
  creatorById: ReadonlyMap<string, string>
): string[] {
  const rows = [...config.projects.values()].flatMap((project) => project.workspaces);
  const workspaceIds = workspaceIdsOf(rows);
  const filledIds: string[] = [];
  for (const row of rows) {
    if (!awaitsDelegatedCreator(row)) continue;
    const creatorId = creatorById.get(row.id);
    if (!isNameableCreator(row, creatorId, workspaceIds)) continue;
    row.creatorWorkspaceId = creatorId;
    filledIds.push(row.id);
  }
  return filledIds;
}

/**
 * The pin a turn's prompt to finish resolves its agent with, from the retry snapshots of the turn's
 * anchor rows, oldest first. Every user row of the session gets a snapshot, and a later row of the
 * turn (a peer message) never sets the pin, so the pin comes from the newest snapshot that pins
 * strictly (isStrictPin), and it fails closed (a strict pin by ID) wherever that pin is unknown:
 * - that pin does not parse;
 * - no snapshot pins strictly, and the newest is missing or not an object.
 * Otherwise the newest snapshot pins nothing (no pin) or false.
 */
function turnLaunchAgentPin(
  snapshots: ReadonlyArray<{ strictAgentResolution?: unknown } | undefined>
): Pick<SendMessageOptions, "strictAgentResolution"> {
  const newest = snapshots.findLast((snapshot) => snapshot != null);
  const launch =
    snapshots.findLast(
      (snapshot) => isPlainObject(snapshot) && isStrictPin(snapshot.strictAgentResolution)
    ) ?? newest;
  // A snapshot that is not an object cannot show what the launch pinned.
  if (!isPlainObject(launch)) return { strictAgentResolution: true };
  const parsed = SendMessageOptionsSchema.shape.strictAgentResolution.safeParse(
    launch.strictAgentResolution
  );
  if (!parsed.success) return { strictAgentResolution: true };
  return parsed.data == null ? {} : { strictAgentResolution: parsed.data };
}

/** Any pin other than none or an explicit false, malformed ones included, counts as strict. */
function isStrictPin(pin: unknown): boolean {
  return pin != null && pin !== false;
}

export class WorkspaceTurnManager {
  private readonly workspaceTurnSettlementLocks = new MutexMap<string>();
  /**
   * WorkspaceTurnCreateArgs.lateAfter by handle, in memory only (see WorkspaceTurnSnapshot). A
   * restart loses it; the restart also ends the turn, so only a later task_await of a completed
   * late turn reads it unmarked. One short entry per late monitor wake, kept for task_await.
   */
  private readonly lateAfterByHandleId = new Map<string, string>();
  /** The late turns among them whose end the parent never hears of (WorkspaceTurnCreateArgs.silentLate). */
  private readonly silentLateHandleIds = new Set<string>();
  private readonly workspaceLifecycleLocks = new MutexMap<string>();
  private readonly pendingWorkspaceTurnWaitersByHandleId = new Map<string, WorkspaceTurnWaiter[]>();
  /** Handles whose wakes a call holds (holdWorkspaceTurnWakes), by how many holds name each. */
  private readonly wakeHoldCountByHandleId = new Map<string, number>();
  /** Best-of creates not settled yet (beginWorkspaceTurnGroupCreate), by workspaceTurnGroupKey. */
  private readonly pendingGroupCreateCounts = new Map<string, number>();
  /**
   * This backend's createWorkspaceTurnWhenSlotFree calls, oldest first, from their first try to
   * their last. Nothing of a waiting call is persisted or provisioned yet, so a restart only ends
   * its tool call.
   */
  private readonly parallelSlotLine: ParallelSlotTicket[] = [];
  /**
   * How often waiting calls recheck capacity while any wait. A slot another backend frees sends
   * this backend no signal, so its waiters would otherwise wait for an unrelated local event.
   */
  parallelSlotRecheckMs = 10_000;
  private parallelSlotRecheck: ReturnType<typeof setInterval> | undefined;
  /** When this backend started: a turn record written before it is a restart's. */
  private readonly startedAtMs = Date.now();
  /** This backend's one pass over the turns a restart left running in disposable targets. */
  private restartRedrives: Promise<void> | undefined;
  /**
   * How long the restart pass waits for one candidate's decision. A target whose history read
   * never answers (a FIFO chat.jsonl) would otherwise hold that candidate and every later one.
   */
  restartRedriveDecisionMs = STARTUP_RECOVERY_PROBE_TIMEOUT_MS;
  /** Handles of the pass's candidates it has decided (they went on, or it settled them). */
  private readonly restartRedrivesDecided = new Set<string>();
  /** The pass has ended: it decided every candidate it listed. */
  private restartRedrivesDone = false;
  /** Handles of the candidates the pass listed; a charge rewrites a record's updatedAt. */
  private readonly restartRedriveCandidates = new Set<string>();
  /** Task recovery's signal, aborted once shutdown begins. */
  private restartRedriveSignal: AbortSignal | undefined;
  private readonly activeWorkspaceTurnHandleByWorkspaceId = new LiveWorkspaceTurnRegistrations(
    (workspaceId, replacedHandleId) =>
      this.taskHost.onWorkspaceTurnRegistered(workspaceId, replacedHandleId),
    (workspaceId, handleId) =>
      this.taskHost.onWorkspaceTurnRegistrationReleased(workspaceId, handleId)
  );
  private lastWorkspaceTurnCreatedAtMs = 0;
  private readonly taskHandleStore: TaskHandleStore;

  constructor(
    private readonly config: Config,
    private readonly historyService: HistoryService,
    private readonly aiService: AIService,
    private readonly workspaceService: WorkspaceHost,
    private readonly initStateManager: InitStateManager,
    private readonly taskHost: WorkspaceTurnManagerHost,
    private readonly terminalAttentionStore: TerminalAttentionStore,
    private readonly streamManager?: StreamManager,
    private readonly desktopInputCoordinator = new DesktopInputCoordinator(config)
  ) {
    // Phase 4: every lock of this manager (publication, live owner, its probe) comes from the
    // history service's SessionLocks, so a test layer can play another backend's owner.
    this.taskHandleStore = new OwnedWorkspaceTurnHandleStore(
      config,
      (record) => this.afterHandleWrite(record),
      historyService.locks
    );
  }

  /**
   * Handles whose target this process created and whose default unrelated-messaging consent is
   * still to be granted (#4453): added once create() returned Ok, removed at the first terminal
   * write (see afterHandleWrite). In memory on purpose: a restart empties it, so every later
   * settlement clears the default instead of granting it.
   */
  private readonly creationConsentFinalizers = new Set<string>();

  /** Live-owner locks this manager holds, by handle id (see workspaceTurnOwnerLockPath). */
  private readonly turnOwnerLocks = new Map<string, () => Promise<void>>();

  /**
   * Hold the handle's live-owner lock: "held" when this manager holds it now (already, or taken
   * just now because nobody live held it), "foreign-live" when a live holder (another backend)
   * owns the turn, or its state cannot be read (fail closed: never act on another's handle).
   */
  private async acquireTurnOwnerLock(handleId: string): Promise<"held" | "foreign-live"> {
    if (this.turnOwnerLocks.has(handleId)) return "held";
    try {
      const release = await this.historyService.locks.acquireCrossProcessLock({
        lockPath: workspaceTurnOwnerLockPath(this.config.rootDir, handleId),
        acquireTimeoutMs: 0,
        staleMs: WORKSPACE_TURN_OWNER_LOCK_STALE_MS,
        timeoutMessage: `Workspace turn ${handleId} is owned by another live Xum backend.`,
      });
      if (this.turnOwnerLocks.has(handleId)) {
        await release(); // A concurrent caller in this manager took it first.
      } else {
        this.turnOwnerLocks.set(handleId, release);
      }
      return "held";
    } catch (error: unknown) {
      if (!(error instanceof CrossProcessLockTimeoutError)) {
        log.warn("Workspace turn live-owner lock unreadable; leaving the handle alone", {
          handleId,
          error: getErrorMessage(error),
        });
      }
      return "foreign-live";
    }
  }

  /**
   * Settlements still publishing, by handle id (#4801): a terminal handle write inside one of
   * them leaves the live-owner lock held (the release becomes owed) until the execution mirror is
   * written too. Releasing between the two writes lets another backend revive the handle (mirror
   * "running", handle "running"), after which this settlement's terminal mirror write pairs an
   * active handle with an inactive mirror.
   */
  private readonly turnOwnerLockReleaseDeferrals = new Map<string, number>();
  private readonly turnOwnerLockReleasesOwed = new Set<string>();

  /** Holds the handle's lock until disposal, even across a terminal handle write (see above). */
  private deferTurnOwnerLockRelease(handleId: string): AsyncDisposable {
    this.turnOwnerLockReleaseDeferrals.set(
      handleId,
      (this.turnOwnerLockReleaseDeferrals.get(handleId) ?? 0) + 1
    );
    return {
      [Symbol.asyncDispose]: async () => {
        const remaining = (this.turnOwnerLockReleaseDeferrals.get(handleId) ?? 1) - 1;
        if (remaining > 0) {
          this.turnOwnerLockReleaseDeferrals.set(handleId, remaining);
          return;
        }
        this.turnOwnerLockReleaseDeferrals.delete(handleId);
        // Still owed only if no active write (a revival in this process) followed the terminal one.
        if (this.turnOwnerLockReleasesOwed.delete(handleId)) {
          await this.releaseTurnOwnerLock(handleId);
        }
      },
    };
  }

  private async releaseTurnOwnerLock(handleId: string): Promise<void> {
    const release = this.turnOwnerLocks.get(handleId);
    if (release == null) return;
    this.turnOwnerLocks.delete(handleId);
    await release();
  }

  /**
   * Every handle write lands here. A terminal one finalizes a created target's default consent,
   * then releases the live-owner lock. Default consent of a delegated target (#4453):
   *
   * | Event (any backend)                                  | Action                            |
   * | ---------------------------------------------------- | --------------------------------- |
   * | mode "new", not disposable: lock taken, create()     | row written with the pending mark |
   * | create() Err                                         | create()'s finally clears it      |
   * | exit before the handle record persists               | creation finalizer clears it      |
   * | explicit toggle (any backend)                        | the toggle deletes the mark       |
   * | first terminal write in the creating process         | Set.delete, then grant (mark CAS) |
   * | any other terminal write (other backend, restart,    | clear                             |
   * |   stale settlement, later rewrite)                   |                                   |
   * | the grant's config write fails                       | logged; stays off                 |
   * | mode "existing" follow-up                            | createdWorkspace false: no hook   |
   * | disposable target                                    | create() "none": never marked     |
   * | row pending removal at grant time                    | the grant clears the mark instead |
   *
   * The grant needs the mark, so a toggle always wins. Granting only in the creating process
   * keeps an older build's opt-out (which leaves the mark in place) from being overridden after a
   * restart. The grant runs after the terminal write and before the reservation is dropped;
   * consent means reachability, and in-process admission still refuses while it exists.
   */
  private async afterHandleWrite(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    if (isActiveWorkspaceTurnTaskStatus(record.status)) {
      this.turnOwnerLockReleasesOwed.delete(record.handleId);
      return;
    }
    try {
      if (record.createdWorkspace && !record.disposableWorkspace) {
        await (this.creationConsentFinalizers.delete(record.handleId)
          ? this.workspaceService.grantPendingDefaultUnrelatedWorkspaceConsent(record.workspaceId)
          : this.workspaceService.clearPendingDefaultUnrelatedConsent(record.workspaceId));
      }
    } finally {
      if (this.turnOwnerLockReleaseDeferrals.has(record.handleId)) {
        this.turnOwnerLockReleasesOwed.add(record.handleId);
      } else {
        await this.releaseTurnOwnerLock(record.handleId);
      }
    }
  }

  /**
   * Startup resolver for delegated targets whose creator died. Never throws: startup must not
   * fail. A handle whose live-owner lock has a live holder, here or in another backend, is still
   * being created and is left alone.
   * - #4453: a creator that died before settling its creating turn (crash between create() and
   *   the handle record, or between the terminal write and the grant) leaves the pending mark.
   *   Clear such marks; never grant.
   * - #4983: a crash between create() and the handle record also leaves the target itself, which
   *   its owner can no longer reach (a mode "existing" retry is invalid_scope). Flag it for the
   *   user (flagInterruptedDelegatedCreation). Nothing is removed automatically: a wrong
   *   automatic removal costs more than a visible, clean workspace the user can remove.
   */
  async resolveOrphanedDelegatedTargets(): Promise<void> {
    for (const project of this.config.loadConfigOrDefault().projects.values()) {
      for (const workspace of project.workspaces) {
        const tags = workspace.tags ?? {};
        // The creator's own mark, which the public create API cannot write, outranks the tags.
        // A flagged mark still binds the row (a later pass may owe it a consent clear); only an
        // unconfirmed one is flagged.
        const bindingMark = workspace.delegatedCreation;
        const creationMark = bindingMark?.interruptedAt == null ? bindingMark : undefined;
        const handleId = bindingMark?.handleId ?? tags[WORKSPACE_TURN_TASK_TAGS.handle] ?? "";
        const ownerId =
          bindingMark?.ownerWorkspaceId ?? tags[WORKSPACE_TURN_TASK_TAGS.ownerWorkspaceId] ?? "";
        const workspaceId = workspace.id;
        const pending = workspace.unrelatedWorkspaceConsentPending === true;
        if ((!pending && creationMark == null) || workspaceId == null) continue;
        if (!isWorkspaceTurnTaskId(handleId) || ownerId === "") continue;
        try {
          await this.workspaceTurnSettlementLocks.withLock(handleId, async () => {
            // Checked first: acquireTurnOwnerLock also answers "held" for this manager's own.
            if (this.turnOwnerLocks.has(handleId) || this.creationConsentFinalizers.has(handleId)) {
              return;
            }
            // Tags are caller-supplied (workspace.create accepts any), so without the creator's
            // mark the handle must be real: its creator locked it before create(), and the lock
            // outlives the creator until the record settles. Without a lock only a record that
            // created this target counts.
            if (bindingMark == null) {
              const lockPath = workspaceTurnOwnerLockPath(this.config.rootDir, handleId);
              const locked = await fsPromises.access(lockPath).then(
                () => true,
                () => false
              );
              if (!locked) {
                const record = await this.taskHandleStore.getWorkspaceTurn(ownerId, handleId);
                if (record?.createdWorkspace !== true || record.workspaceId !== workspaceId) return;
              }
            }
            if ((await this.acquireTurnOwnerLock(handleId)) !== "held") return;
            try {
              if (pending) {
                await this.workspaceService.clearPendingDefaultUnrelatedConsent(workspaceId);
              }
              if (creationMark != null) {
                await this.flagInterruptedDelegatedCreation(workspaceId, ownerId, handleId);
              }
            } finally {
              await this.releaseTurnOwnerLock(handleId);
            }
          });
        } catch (error: unknown) {
          log.warn("Failed to resolve an orphaned delegated target", {
            workspaceId,
            error: getErrorMessage(error),
          });
        }
      }
    }
  }

  /**
   * Startup backfill of `creatorWorkspaceId` for task(kind: workspace) targets that an older build
   * created: their creation mark is gone, so config load (backfillCreatorWorkspaceIds) cannot name
   * the creator. Tags are caller-editable, so only the tagged owner's record of the tagged handle
   * counts, and only when it created this target. A creator whose row no longer exists is never
   * named, and a row that has the field keeps it, so a second run changes nothing. Never throws:
   * startup must not fail.
   */
  async backfillDelegatedTargetCreators(): Promise<void> {
    try {
      const rows = [...this.config.loadConfigOrDefault().projects.values()].flatMap(
        (project) => project.workspaces
      );
      const creatorById = await this.confirmDelegatedTargetCreators(rows);
      if (creatorById.size === 0) return;
      let filledIds: string[] = [];
      await this.config.editConfig((config) => {
        filledIds = storeDelegatedTargetCreators(config, creatorById);
        return config;
      });
      // Clients that already listed these rows learn their new creator now, not at the next load.
      for (const workspaceId of filledIds) await this.taskHost.emitWorkspaceMetadata(workspaceId);
    } catch (error: unknown) {
      log.warn("Failed to backfill the creators of delegated targets", {
        error: getErrorMessage(error),
      });
    }
  }

  /** Each claimed creator that the claimed handle's record confirms, by target workspace ID. */
  private async confirmDelegatedTargetCreators(
    rows: readonly WorkspaceConfigEntry[]
  ): Promise<Map<string, string>> {
    const workspaceIds = workspaceIdsOf(rows);
    const creatorById = new Map<string, string>();
    for (const row of rows) {
      const claim = claimedDelegatedCreator(row, workspaceIds);
      if (claim == null) continue;
      const record = await this.taskHandleStore
        .getWorkspaceTurn(claim.ownerId, claim.handleId)
        .catch(() => null);
      if (record?.createdWorkspace === true && record.workspaceId === claim.workspaceId) {
        creatorById.set(claim.workspaceId, claim.ownerId);
      }
    }
    return creatorById;
  }

  /**
   * #4983: flag a delegated target whose creator died before its handle record persisted. The
   * caller holds the handle's live-owner lock, so no live backend is creating or settling it.
   * Reads only config and file metadata, never the target's runtime: an unreachable SSH host or a
   * stopped Coder workspace must not slow startup or be started by it.
   */
  private async flagInterruptedDelegatedCreation(
    workspaceId: string,
    ownerId: string,
    handleId: string
  ): Promise<void> {
    // Any record file, even one that reads as null (corrupt, or a newer build's schema), means the
    // handle persisted: the target is not an orphan. Drop the leftover mark (the creator died
    // before clearing it) only when the record itself binds this target; an unreadable record
    // cannot, so the mark stays as the remaining evidence of the binding.
    if (await this.taskHandleStore.hasWorkspaceTurnFile(ownerId, handleId)) {
      const record = await this.taskHandleStore.getWorkspaceTurn(ownerId, handleId);
      if (record?.createdWorkspace === true && record.workspaceId === workspaceId) {
        await this.workspaceService.clearDelegatedCreationMark(workspaceId, handleId);
      }
      return;
    }
    // Records live in the owner's session dir and are deleted only with it, so a removed owner
    // explains a missing record without a crash.
    const ownerSessionDirExists = await fsPromises
      .stat(path.join(this.config.sessionsDir, ownerId))
      .then(
        (stat) => stat.isDirectory(),
        () => false
      );
    if (
      !ownerSessionDirExists ||
      findWorkspaceEntry(this.config.loadConfigOrDefault(), ownerId) == null
    ) {
      log.info("Leaving an unflagged delegated target: its owner workspace is gone", {
        workspaceId,
        handleId,
      });
      return;
    }
    if (await this.workspaceService.markDelegatedCreationInterrupted(workspaceId, handleId)) {
      log.info("Flagged a delegated target whose setup did not finish", { workspaceId, handleId });
    }
  }

  /**
   * Strictly increasing createdAt for workspace-turn handles issued by this
   * process: listAllWorkspaceTurns() orders records by createdAt, and the
   * immediate-predecessor announcement in createWorkspaceTurn (newest-first
   * scan in findActiveWorkspaceTurnForWorkspace) must be deterministic even
   * when two follow-ups are created within the same millisecond — an equal
   * ISO timestamp would otherwise fall back to filesystem readdir order.
   */

  getLiveWorkspaceTurnRegistration(workspaceId: string): LiveWorkspaceTurnRegistration | undefined {
    return this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
  }

  async markWorkspaceTurnBackgroundWorkNotifyOnTerminal(
    taskId: string,
    ownerWorkspaceId: string
  ): Promise<void> {
    if (ownerWorkspaceId == null) return;
    const pendingNotification = await this.workspaceTurnSettlementLocks.withLock(
      taskId,
      async (): Promise<{
        handleId: string;
        generationId: string;
        terminalOutcome: TerminalAttentionOutcome;
      } | null> => {
        const current = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, taskId);
        if (current == null) return null;

        const updatedRecord: WorkspaceTurnTaskHandleRecord =
          current.attentionPolicy === "notify_on_terminal"
            ? current
            : {
                ...current,
                attentionPolicy: "notify_on_terminal",
                // Policy-only writes after settlement must not mint a new terminal outcome
                // generation or invalidate direct-parent delivery keyed by status + updatedAt.
                ...(this.isTerminalWorkspaceTurnStatus(current.status)
                  ? {}
                  : { updatedAt: getIsoNow() }),
              };
        if (updatedRecord !== current) {
          await this.taskHandleStore.upsertWorkspaceTurn(updatedRecord);
        }

        // A queued-message/timeout detach can race with child stream-end settlement: the waiter is
        // gone before notify_on_terminal is durably persisted, so settleWorkspaceTurn may have seen a
        // blocking policy and skipped the terminal wake-up. If the handle is already terminal here,
        // enqueue the missing wake-up after releasing the settlement lock.
        if (
          this.isTerminalWorkspaceTurnStatus(updatedRecord.status) &&
          updatedRecord.terminalAttentionNotifiedAt == null
        ) {
          return {
            handleId: updatedRecord.handleId,
            generationId: this.workspaceTurnTerminalAttentionGenerationId(updatedRecord),
            terminalOutcome: terminalAttentionOutcome(updatedRecord.status),
          };
        }
        return null;
      }
    );
    if (pendingNotification != null) {
      await this.taskHost.enqueueTerminalAttention({
        ownerWorkspaceId,
        sourceKind: "workspace_turn",
        sourceId: pendingNotification.handleId,
        generationId: pendingNotification.generationId,
        terminalOutcome: pendingNotification.terminalOutcome,
      });
      await this.workspaceTurnSettlementLocks.withLock(taskId, async () => {
        const terminal = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, taskId);
        if (terminal != null && terminal.terminalAttentionNotifiedAt == null) {
          await this.taskHandleStore.upsertWorkspaceTurn({
            ...terminal,
            terminalAttentionNotifiedAt: getIsoNow(),
          });
        }
      });
    }
  }

  async listAllWorkspaceTurns(options?: {
    statuses?: WorkspaceTurnTaskStatus[];
  }): Promise<WorkspaceTurnTaskHandleRecord[]> {
    return await this.taskHandleStore.listAllWorkspaceTurns(options);
  }

  async getWorkspaceTurnRecord(
    ownerWorkspaceId: string,
    handleId: string
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    return await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
  }

  /**
   * Whether an explicit Stop ended this workspace turn: interruptWorkspaceTurn and a user abort
   * write the handle `interrupted` without an error, before they stop anything. Restart recovery
   * and supersedes interrupt with an error, and those turns may continue. A missing, corrupt or
   * newer-schema record reads as stopped; other read errors reject.
   */
  async isWorkspaceTurnStopped(
    workspaceId: string,
    correlation: WorkspaceTurnTaskCorrelation
  ): Promise<boolean> {
    const record = await this.taskHandleStore.getWorkspaceTurn(
      correlation.ownerWorkspaceId,
      correlation.taskHandleId
    );
    // No readable record: removing the owner deletes its session folder, which holds the handles,
    // or the record is corrupt or from a newer schema. Nothing shows that the turn may go on, so
    // its tail stays stopped.
    if (record == null) return true;
    return (
      record.workspaceId === workspaceId &&
      record.turnId === correlation.turnId &&
      record.status === "interrupted" &&
      record.error == null
    );
  }

  /**
   * A restart-recovery interrupt is not a Stop: auto-retry and startup recovery resume that turn
   * while it owns the row they replay. Once another row is the one they replay, such as a newer
   * user message, the interrupt has nothing of the turn's to stop.
   */
  private async isSupersededRestartInterrupt(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<boolean> {
    return record.status === "interrupted" && !(await this.ownsRetryRow(record));
  }

  /**
   * The interrupt's stop latch, or undefined when a restart-recovery interrupt finds its turn
   * superseded. The first read runs before the latch: a superseding turn must never see a stop
   * in progress (stoppedSince, goal advancement) for a no-op. The second read runs under the
   * latch: a send writes its row before its final admission, which the latch refuses, so that
   * read sees every send that can still start a stream, and a later send is refused, never
   * aborted.
   */
  private async latchUnlessSuperseded(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<(() => void) | undefined> {
    if (await this.isSupersededRestartInterrupt(record)) return undefined;
    const release = this.taskHost.latchWorkspaceStopsInProgress([record.workspaceId]);
    // A rejected read must not leave the workspace latched: nothing else holds this release.
    let superseded = true;
    try {
      superseded = await this.isSupersededRestartInterrupt(record);
    } finally {
      if (superseded) release();
    }
    return superseded ? undefined : release;
  }

  /**
   * Whether a resume of the row that auto-retry and startup recovery replay continues this turn
   * (retriedWorkspaceTurn, which startup recovery's Stop check reads too). Unreadable history:
   * the Stop wins.
   */
  private async ownsRetryRow(record: WorkspaceTurnTaskHandleRecord): Promise<boolean> {
    const history = await this.historyService.getHistoryFromLatestBoundary(record.workspaceId);
    if (!history.success) return true;
    const turn = retriedWorkspaceTurn(findLastRetryUserMessage(history.data));
    return (
      turn != null &&
      isSameWorkspaceTurnTaskCorrelation(turn, {
        taskHandleId: record.handleId,
        ownerWorkspaceId: record.ownerWorkspaceId,
        turnId: record.turnId,
      })
    );
  }

  private nextWorkspaceTurnCreatedAt(): string {
    const nowMs = Math.max(Date.now(), this.lastWorkspaceTurnCreatedAtMs + 1);
    this.lastWorkspaceTurnCreatedAtMs = nowMs;
    return new Date(nowMs).toISOString();
  }

  /**
   * Fail-fast eligibility check for an explicit workspace-turn agentId.
   * resolveAgentForStream silently falls back to exec for top-level workspaces,
   * which would hide a caller's mistake — so unknown, internal (ui.hidden), and
   * disabled agents are rejected here before any turn is dispatched. Mirrors
   * the UI agent picker rule set (including Agent Plugins roots), so custom
   * user-visible agents pass without a hardcoded allowlist.
   */
  private async validateWorkspaceTurnAgentId(
    params: WorkspaceTurnAgentLookup
  ): Promise<Result<WorkspaceTurnAgentProvenance, string>> {
    const resolved = await this.resolveWorkspaceTurnAgent(params);
    if (!resolved.success) return resolved;
    const refusal = workspaceTurnAgentRefusal(
      params.cfg,
      params.agentId,
      resolved.data.frontmatter
    );
    return refusal != null ? Err(refusal) : Ok(resolved.data.provenance);
  }

  /**
   * An agent's definition in a workspace's checkout, as a turn there would run it: the provenance
   * its dispatch pins, and the resolved frontmatter that says whether the turn may use it. Err
   * when it cannot be read: an invalid or unknown id, or an unreachable host.
   */
  private async resolveWorkspaceTurnAgent(
    params: WorkspaceTurnAgentLookup
  ): Promise<
    Result<
      { provenance: WorkspaceTurnAgentProvenance; frontmatter: ResolvedAgentFrontmatter },
      string
    >
  > {
    assert(params.agentId.length > 0, "resolveWorkspaceTurnAgent: agentId must be non-empty");
    const parsedAgentId = AgentIdSchema.safeParse(params.agentId);
    if (!parsedAgentId.success) {
      return Err(`Task.createWorkspaceTurn: invalid agentId (${params.agentId})`);
    }
    const readOptions = {
      projectPluginsTrusted: params.projectPluginsTrusted,
      runtimeFactory: nodeRuntimeFactory,
    };
    // The winning definition's provenance (scope + exact source) AND the resolved
    // base chain's provenance are captured so the dispatched turn can pin them at
    // stream time (strictAgentResolution): a validated definition or base shadow
    // vanishing must not let a different candidate with the same id run under a
    // strict send.
    try {
      const definition = await readAgentDefinition(
        params.runtime,
        params.workspacePath,
        parsedAgentId.data,
        readOptions
      );
      const resolvedChain = await resolveAgentInheritanceChain({
        runtime: params.runtime,
        workspacePath: params.workspacePath,
        agentId: parsedAgentId.data,
        agentDefinition: definition,
        workspaceId: params.workspaceId,
        ...readOptions,
      });
      const frontmatter = await resolveAgentFrontmatter(
        params.runtime,
        params.workspacePath,
        params.agentId,
        readOptions
      );
      const chain = resolvedChain.map((entry) => ({
        id: entry.id,
        scope: entry.scope,
        ...(entry.source != null ? { source: entry.source } : {}),
      }));
      const source = definition.source;
      return Ok({
        provenance: { scope: definition.scope, ...(source != null ? { source } : {}), chain },
        frontmatter,
      });
    } catch (error) {
      return Err(agentReadFailure(error, params.agentId));
    }
  }

  /**
   * The agent check against the OWNER's checkout before a new turn creates its workspace. When
   * the owner's checkout predicts the target's (`ownerPredictsTarget`, the vouch in
   * createWorkspaceTurn), an agent it resolves but the turn may not use (hidden from selection,
   * or disabled) is refused here, before any workspace, checkout or init hook exists: the hook
   * runs a trusted project's code with the workspace's secrets, which a turn that cannot run
   * must never cause.
   *
   * Everything else stays advisory, and post-create validation of the target decides: an
   * unknown or unreadable agent may resolve in the created checkout, and an owner that cannot
   * vouch (another base, uncommitted agent changes) may read another definition than the target.
   * The agent's subagent.skip_init_hook decides whether the new workspace runs the hook, read
   * from the owner's checkout as a sub-agent reads it from its parent's.
   */
  private async checkWorkspaceTurnAgentInOwner(params: {
    cfg: ReturnType<Config["loadConfigOrDefault"]>;
    agentId: string;
    ownerWorkspaceId: string;
    owner: WorkspaceTurnAgentContext;
    ownerPredictsTarget: boolean;
  }): Promise<
    Result<{ agentDefinitionContext?: NodeAgentDefinitionContext; skipInitHook: boolean }, string>
  > {
    const { cfg, agentId, ownerWorkspaceId, owner } = params;
    const resolved = await this.resolveWorkspaceTurnAgent({
      cfg,
      agentId,
      workspaceId: ownerWorkspaceId,
      ...owner,
    });
    if (!resolved.success) return deferAgentCheckToTarget(agentId, resolved.error, false);
    const { frontmatter } = resolved.data;
    const skipInitHook = frontmatter.subagent?.skip_init_hook === true;
    const refusal = workspaceTurnAgentRefusal(cfg, agentId, frontmatter);
    if (refusal == null) {
      return Ok({
        agentDefinitionContext: {
          ...owner,
          workspaceId: ownerWorkspaceId,
          runtimeFactory: nodeRuntimeFactory,
        },
        skipInitHook,
      });
    }
    return params.ownerPredictsTarget
      ? Err(refusal)
      : deferAgentCheckToTarget(agentId, refusal, skipInitHook);
  }

  /**
   * Validate an explicit agentId against the TARGET workspace's checkout, tolerating
   * targets that are not reachable yet (deferred provisioning, stopped containers)
   * without permitting a silent exec fallback later:
   * - reachable checkout: strict validation against the target (validateInReachableTarget).
   *   While the target's init may still change its agent definitions, every failure there is
   *   an explicitly transient error; afterwards a definition that refuses the agent is final;
   * - unreachable checkout: resolve the definition via the OWNER's context, but only
   *   when the owner and target run agent discovery on the same host filesystem
   *   (runtimeConfigsShareAgentHost) — cross-host (Coder per-workspace hosts, per-
   *   workspace containers), the owner's global roots say nothing about the target's,
   *   and even a built-in could be shadowed by a target-host global definition, so
   *   everything fails closed. Same-host, project shadows and global roots are
   *   visible through the owner: a checkout-dependent (project-scope) winner still
   *   fails with a reachability error — it cannot be verified in the target and
   *   dispatching anyway would let resolveAgentForStream silently fall back to exec
   *   (wrong prompt/tool policy) — while host-side definitions (built-in, global,
   *   plugin) are validated against the owner context and the launch proceeds.
   * Waiting for provisioning/init here is not an option: createWorkspaceTurn holds
   * the service-wide task mutex for its whole body. Failures in these windows settle
   * as retryable errors (mode="existing" once the target is ready) rather than
   * dispatching an unverified id.
   */
  private async validateWorkspaceTurnAgentIdForTarget(
    params: WorkspaceTurnTargetAgentCheck
  ): Promise<Result<WorkspaceTurnTargetAgent, WorkspaceTurnTargetAgentRefusal>> {
    if (await runtimePathExists(params.target.runtime, params.target.workspacePath)) {
      return await this.validateInReachableTarget(params);
    }
    const throughOwner = await this.validateUnreachableTargetInOwner(params);
    return throughOwner.success
      ? throughOwner
      : Err({ message: throughOwner.error, finalReason: null });
  }

  /**
   * The agent check in a reachable target checkout. While the target's init may still change its
   * agent definitions (targetInitPending), any failure is transient (targetAgentRefusal): a hook
   * that installs or rewrites them can still turn an unknown, hidden or disabled agent usable.
   * Afterwards a definition that refuses the agent (not selectable, disabled) is final.
   */
  private async validateInReachableTarget(
    params: WorkspaceTurnTargetAgentCheck
  ): Promise<Result<WorkspaceTurnTargetAgent, WorkspaceTurnTargetAgentRefusal>> {
    const { cfg, agentId, workspaceId, target, targetInitPending } = params;
    const resolved = await this.resolveWorkspaceTurnAgent({ cfg, agentId, workspaceId, ...target });
    if (!resolved.success) {
      return Err(targetAgentRefusal(agentId, resolved.error, null, targetInitPending));
    }
    const reason = workspaceTurnAgentRefusalReason(cfg, agentId, resolved.data.frontmatter);
    if (reason == null) return Ok({ validatedContext: target, ...resolved.data.provenance });
    const refusal = WORKSPACE_TURN_AGENT_REFUSALS[reason].text(agentId);
    return Err(targetAgentRefusal(agentId, refusal, reason, targetInitPending));
  }

  /**
   * Whether a created target's init may still change its agent definitions (targetInitPending).
   * The caller samples it before the definitions are read: an init that ends after that read may
   * have changed them. A local checkout without an executable hook is settled even while its init
   * still reports running, which it does when create() resolves.
   */
  private async createdTargetInitPending(
    workspaceId: string,
    runtime: Runtime,
    checkoutPath: string,
    initWrites: CreatedTargetInitWrites
  ): Promise<boolean> {
    if (initWrites === "nothing") return false;
    if (this.initStateManager.getInitState(workspaceId)?.status !== "running") return false;
    if (initWrites === "setup") return true;
    // A lookup that fails cannot rule a hook out.
    const hook = await findInitHookRelativePath(runtime, checkoutPath).catch(() => "unknown");
    return hook != null;
  }

  /**
   * Removes the workspace a failed creation made (#4819), keeping a branch it only reused, then
   * clears its pending default. A failure is logged; the outcome names what the removal left.
   */
  private async removeFailedCreationTarget(
    ownerWorkspaceId: string,
    targetWorkspaceId: string,
    keepBranch: boolean
  ): Promise<CreatedTargetRemoval> {
    // Forced removal runs `branch -D`: keepBranch keeps a branch this creation only reused.
    const removal: CreatedTargetRemoval = await this.workspaceService
      .removeWhileTaskTreeLocked(targetWorkspaceId, true, undefined, { keepBranch })
      .catch((error: unknown) => Err(getErrorMessage(error)));
    if (!removal.success) {
      log.error("createWorkspaceTurn: failed to remove the workspace of a failed creation", {
        ownerWorkspaceId,
        targetWorkspaceId,
        error: removal.error,
      });
    }
    // A no-op once the row is gone; fails closed if the removal did not complete.
    await this.workspaceService.clearPendingDefaultUnrelatedConsent(targetWorkspaceId);
    return removal;
  }

  /**
   * The error of a turn whose created target finally refuses its agent. The workspace was made
   * only for this turn, so it is removed first; the error says what the user can do and what the
   * removal left behind (the checkout, the branch), since a removal can stop partway.
   */
  private async removeFinallyRefusedTarget(
    message: string,
    reason: WorkspaceTurnAgentRefusalReason,
    ownerWorkspaceId: string,
    created: { metadata: FrontendWorkspaceMetadata; createdBranch?: boolean; branchName?: string }
  ): Promise<string> {
    const { metadata } = created;
    const createdBranch = created.createdBranch === true;
    const removal = await this.removeFailedCreationTarget(
      ownerWorkspaceId,
      metadata.id,
      !createdBranch
    );
    const branch = await remainingCreatedBranch(
      metadata,
      createdBranch ? created.branchName : undefined
    );
    const outcome = createdTargetRemovalOutcome(removal, metadata.namedWorkspacePath);
    const branchNote = branch == null ? "" : ` Its branch ${branch} remains.`;
    return `${message} — ${WORKSPACE_TURN_AGENT_REFUSALS[reason].remedy}; no turn was dispatched, and the workspace created for it (${metadata.id}) ${outcome}${branchNote}`;
  }

  /** The agent check for a target checkout that is not reachable yet (see the doc above). */
  private async validateUnreachableTargetInOwner(
    params: WorkspaceTurnTargetAgentCheck
  ): Promise<Result<WorkspaceTurnTargetAgent, string>> {
    if (!params.ownerResolutionPredictsTarget) {
      return Err(
        `Task.createWorkspaceTurn: target checkout is not reachable (provisioning, stopped runtime, or unknown checkout state), so agentId (${params.agentId}) cannot be verified there`
      );
    }
    if (!runtimeConfigsShareAgentHost(params.owner.runtimeConfig, params.target.runtimeConfig)) {
      return Err(
        `Task.createWorkspaceTurn: target checkout is not reachable and runs on a different host than the owner, so agentId (${params.agentId}) cannot be verified there`
      );
    }
    const parsedAgentId = AgentIdSchema.safeParse(params.agentId);
    if (!parsedAgentId.success) {
      return Err(`Task.createWorkspaceTurn: invalid agentId (${params.agentId})`);
    }
    let resolvedScope: AgentDefinitionScope;
    try {
      const definition = await readAgentDefinition(
        params.owner.runtime,
        params.owner.workspacePath,
        parsedAgentId.data,
        // #6426: read in the owner, but the target streams it, so the target's trust decides
        // which candidate wins (owner and target share the agent host here).
        {
          projectPluginsTrusted: params.target.projectPluginsTrusted,
          runtimeFactory: nodeRuntimeFactory,
        }
      );
      resolvedScope = definition.scope;
    } catch (error) {
      return Err(agentReadFailure(error, params.agentId));
    }
    if (resolvedScope === "project") {
      return Err(
        `Task.createWorkspaceTurn: target checkout is not reachable yet (provisioning or stopped runtime), so project-local agentId (${params.agentId}) cannot be verified there`
      );
    }
    // #7216: the owner's checkout, but the target's trust (the target streams the agent).
    const ownerCheckoutContext = {
      ...params.owner,
      projectPluginsTrusted: params.target.projectPluginsTrusted,
    };
    const validation = await this.validateWorkspaceTurnAgentId({
      cfg: params.cfg,
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      ...ownerCheckoutContext,
    });
    return validation.success
      ? Ok({ validatedContext: ownerCheckoutContext, ...validation.data })
      : validation;
  }

  /**
   * createWorkspaceTurn for a caller that queues over maxParallelAgentTasks, as a sub-agent does
   * (the task tool). The call takes its place in this backend's line at once. With no slot free
   * for it (claimParallelSlot leaves one to each call ahead), it waits, persisting and
   * provisioning nothing, until the task queue drain wakes it (wakeParallelSlotWaiters), and then
   * tries again from the same place. `onSlotWait` hears its place in line when it starts to wait
   * and each time the place changes.
   */
  async createWorkspaceTurnWhenSlotFree(
    args: WorkspaceTurnCreateArgs & {
      abortSignal?: AbortSignal;
      onSlotWait?: (wait: ParallelSlotWait) => void;
    }
  ): Promise<Result<WorkspaceTurnCreateResult, string>> {
    const { abortSignal, onSlotWait, ...turnArgs } = args;
    const tellSlotWait = onSlotWait != null ? changedSlotWaits(onSlotWait) : undefined;
    const limit = { running: 0, maxParallel: 0 };
    const ticket: ParallelSlotTicket = {
      waited: false,
      placed: (place) => tellSlotWait?.({ place, ...limit }),
    };
    this.parallelSlotLine.push(ticket);
    try {
      return await this.createWorkspaceTurnInLine(turnArgs, { ticket, limit, abortSignal });
    } finally {
      this.leaveParallelSlotLine(ticket);
    }
  }

  private async createWorkspaceTurnInLine(
    turnArgs: WorkspaceTurnCreateArgs,
    place: {
      ticket: ParallelSlotTicket;
      limit: { running: number; maxParallel: number };
      abortSignal: AbortSignal | undefined;
    }
  ): Promise<Result<WorkspaceTurnCreateResult, string>> {
    const { ticket, limit, abortSignal } = place;
    // An owner whose own turn holds a slot cannot wait (below), so the line never holds it back.
    let ownerHoldsSlot = false;
    for (;;) {
      let limitReached = false;
      const created = await this.createWorkspaceTurn({
        ...turnArgs,
        parallelSlotWaiter: {
          callsAhead: () => (ownerHoldsSlot ? 0 : this.parallelSlotLine.indexOf(ticket)),
          onLimitReached: (running, maxParallel) => {
            limitReached = true;
            Object.assign(limit, { running, maxParallel });
          },
          abortSignal,
        },
      });
      if (!limitReached || ownerHoldsSlot) return created;
      // An owner whose own turn holds a slot is refused when no slot is free, as before waiting
      // existed: waiting while holding it can deadlock a tree, and lending it lets each nested
      // level add a turn. A slot free but left to the calls in line is its to take.
      if (await this.ownerHoldsParallelSlot(turnArgs.ownerWorkspaceId)) {
        ownerHoldsSlot = true;
        if (limit.running < limit.maxParallel) continue;
        return created;
      }
      const waited = await this.waitForParallelSlot(ticket, abortSignal);
      if (!waited.success) return waited;
    }
  }

  /**
   * Takes a call out of the line once it has started its turn or given up. The calls behind it
   * counted it as ahead of them, so a slot it left (one it was woken for and could not use, or one
   * held back for it) may be theirs now: the drain wakes them.
   */
  private leaveParallelSlotLine(ticket: ParallelSlotTicket): void {
    const index = this.parallelSlotLine.indexOf(ticket);
    if (index !== -1) this.parallelSlotLine.splice(index, 1);
    if (this.parallelSlotLine.length === 0) {
      clearInterval(this.parallelSlotRecheck);
      this.parallelSlotRecheck = undefined;
      return;
    }
    this.reportParallelSlotPlaces();
    this.taskHost.scheduleMaybeStartQueuedTasks();
  }

  /**
   * Whether the owner's own turn counts toward maxParallelAgentTasks: it is a sub-agent the agent
   * count includes, or the target of a workspace turn the turn count includes. Read without
   * touching foreground-await state, which every concurrent count reads.
   */
  private async ownerHoldsParallelSlot(ownerWorkspaceId: string): Promise<boolean> {
    const owner = findWorkspaceEntry(this.config.loadConfigOrDefault(), ownerWorkspaceId);
    const ownerAsTask = owner?.workspace.parentWorkspaceId != null ? [owner.workspace] : [];
    const countsAsTask =
      countActiveAgentTasks(ownerAsTask, {
        isStreaming: (workspaceId) => this.aiService.isStreaming(workspaceId),
        isForegroundAwaiting: (workspaceId) => this.taskHost.isForegroundAwaiting(workspaceId),
      }) > 0;
    if (countsAsTask) return true;
    const ownerTurns = (
      await this.taskHandleStore.listAllWorkspaceTurns({
        statuses: COUNTED_WORKSPACE_TURN_STATUSES,
      })
    ).filter((record) => record.workspaceId === ownerWorkspaceId);
    return (await this.countActiveWorkspaceTurns(ownerTurns)) > 0;
  }

  /**
   * Waits until wakeParallelSlotWaiters wakes this call or the caller aborts. The call keeps its
   * place in line; it hears that place when it first waits and after each change to the line.
   */
  private async waitForParallelSlot(
    ticket: ParallelSlotTicket,
    abortSignal: AbortSignal | undefined
  ): Promise<Result<void, string>> {
    const interrupted = Err(PARALLEL_SLOT_WAIT_INTERRUPTED);
    if (abortSignal?.aborted) return interrupted;
    const wake = Promise.withResolvers<boolean>();
    const onAbort = () => wake.resolve(false);
    ticket.wake = () => wake.resolve(true);
    ticket.waited = true;
    ticket.placed(this.parallelSlotLine.indexOf(ticket) + 1);
    this.parallelSlotRecheck ??= setInterval(
      () => this.taskHost.scheduleMaybeStartQueuedTasks(),
      this.parallelSlotRecheckMs
    );
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    // The slot this owner gave up, or one that freed before this call waited, may be free now.
    this.taskHost.scheduleMaybeStartQueuedTasks();
    try {
      return (await wake.promise) ? Ok(undefined) : interrupted;
    } finally {
      abortSignal?.removeEventListener("abort", onAbort);
      ticket.wake = undefined;
    }
  }

  /**
   * Wakes the waiting calls among the first in line, one per free slot: claimParallelSlot admits
   * exactly those. TaskService's queue drain calls it after queued sub-agents took their slots. A
   * woken call claims its slot under the task-creation lock, and waits again, in the same place,
   * if another creation took it.
   */
  async wakeParallelSlotWaiters(): Promise<void> {
    if (this.parallelSlotLine.length === 0) return;
    const cfg = this.config.loadConfigOrDefault();
    const freeSlots =
      (cfg.taskSettings ?? DEFAULT_TASK_SETTINGS).maxParallelAgentTasks -
      this.taskHost.countActiveAgentTasks(cfg) -
      (await this.countActiveWorkspaceTurns());
    for (const ticket of this.parallelSlotLine.slice(0, Math.max(0, freeSlots))) ticket.wake?.();
  }

  /** Tells each call that has waited its place in line (changedSlotWaits drops a repeat). */
  private reportParallelSlotPlaces(): void {
    this.parallelSlotLine.forEach((ticket, index) => {
      if (ticket.waited) ticket.placed(index + 1);
    });
  }

  async createWorkspaceTurn(
    args: WorkspaceTurnCreateArgs
  ): Promise<Result<WorkspaceTurnCreateResult, string>> {
    const ownerWorkspaceId = coerceNonEmptyString(args.ownerWorkspaceId);
    if (!ownerWorkspaceId) {
      return Err("Task.createWorkspaceTurn: ownerWorkspaceId is required");
    }
    const prompt = coerceNonEmptyString(args.prompt);
    if (!prompt) {
      return Err("Task.createWorkspaceTurn: prompt is required");
    }
    const title = coerceNonEmptyString(args.title) ?? "Workspace task";
    const mode = args.workspace?.mode ?? "new";
    if (mode !== "new" && mode !== "fork" && mode !== "existing") {
      return Err("Task.createWorkspaceTurn: unsupported workspace mode");
    }
    const queueDispatchMode = args.workspace?.queueDispatchMode ?? "tool-end";
    if (queueDispatchMode !== "tool-end" && queueDispatchMode !== "turn-end") {
      return Err("Task.createWorkspaceTurn: unsupported queueDispatchMode");
    }
    // Explicit agent override: validate syntax up front; eligibility (existence,
    // selectability, enablement) is checked below against the workspace whose turn will run.
    let requestedAgentId: string | undefined;
    const rawAgentId = coerceNonEmptyString(args.agentId);
    if (rawAgentId != null) {
      const parsedAgentId = AgentIdSchema.safeParse(normalizeAgentId(rawAgentId, ""));
      if (!parsedAgentId.success) {
        return Err(`Task.createWorkspaceTurn: invalid agentId (${rawAgentId})`);
      }
      requestedAgentId = parsedAgentId.data;
    }

    await using _lock = await this.taskHost.acquireTaskCreationLock();

    const parentMetaResult = await this.aiService.getWorkspaceMetadata(ownerWorkspaceId);
    if (!parentMetaResult.success) {
      return Err(`Task.createWorkspaceTurn: owner workspace not found (${parentMetaResult.error})`);
    }
    const parentMeta = parentMetaResult.data;
    const cfg = this.config.loadConfigOrDefault();
    const taskSettings = cfg.taskSettings ?? DEFAULT_TASK_SETTINGS;
    const parentEntry = findWorkspaceEntry(cfg, ownerWorkspaceId);
    // Scratch (project-less) owners have no project or branch: mode="new" creates a fresh
    // scratch chat (createScratch) and mode="existing" continues their own targets, including
    // reawakening inactive sub-agents. Their trust lives in the scratch config bucket
    // (parentMeta.projectPath is the scratch workdir), as in Task.create.
    const ownerIsScratch = parentEntry?.workspace.kind === "scratch";
    if (ownerIsScratch && mode === "new" && namesGitBranch(args.workspace)) {
      return Err(
        "Task.createWorkspaceTurn: workspace.branchName/trunkBranch are not supported from a scratch workspace (scratch chats have no git branch)"
      );
    }
    const binding = this.planCreatedWorkspaceBinding(args, mode);
    if (!binding.success) return Err(binding.error);
    const taskProjectConfig = cfg.projects.get(
      ownerIsScratch ? SCRATCH_PROJECT_CONFIG_KEY : stripTrailingSlashes(parentMeta.projectPath)
    );
    if ((parentMeta.projects?.length ?? 0) > 1) {
      // The host's create() only materializes one project checkout; fail loudly instead of
      // silently dropping secondary repos from a multi-project caller's task context.
      return Err("Task.createWorkspaceTurn: multi-project workspace turns are not supported yet");
    }
    const creationRefusal = refuseWorkspaceTurnCreation(
      cfg,
      taskProjectConfig,
      ownerWorkspaceId,
      mode
    );
    if (creationRefusal != null) return Err(creationRefusal);

    // Closures in this function share one scope, and callbacks handed to sendMessage (onCanceled)
    // can outlive the turn. Capturing every owner's records pinned ~82 MB per copy in a long-lived
    // server (F29). Read only the records with an active status: the count and the active-turn
    // lookup skip every other record, and the scan reads only these files.
    const statusActiveWorkspaceTurns = await this.taskHandleStore.listAllWorkspaceTurns({
      statuses: COUNTED_WORKSPACE_TURN_STATUSES,
    });
    const activeAgentCount = this.taskHost.countActiveAgentTasks(cfg);
    const ensureParallelSlot = async (): Promise<Result<void, string>> =>
      claimParallelSlot(
        activeAgentCount + (await this.countActiveWorkspaceTurns(statusActiveWorkspaceTurns)),
        taskSettings.maxParallelAgentTasks,
        args.parallelSlotWaiter
      );

    const handleId = this.mintWorkspaceTurnHandleId(args.wakeHold);
    const turnId = this.config.generateStableId();
    const createdAt = this.nextWorkspaceTurnCreatedAt();
    // New workspace turns use exec. Follow-ups in a persistent agent-task workspace preserve that
    // child's original agent identity and task-level model settings. An explicit args.agentId
    // (validated above/below) overrides either default for this turn only.
    let workspaceTurnAgentId = "exec";
    // Definition context of the checkout the explicit agent was validated against, so
    // agent-authored frontmatter `ai` defaults participate in AI-settings resolution
    // (mirrors the sub-agent creation path). Left unset for default exec/resume turns.
    let agentDefinitionContext: NodeAgentDefinitionContext | undefined;
    // Provenance (scope + exact source + base chain) of the definition that
    // authorized the dispatch; pinned at stream time via strictAgentResolution so a
    // vanished definition or base shadow cannot silently hand any hop to a
    // different candidate.
    let validatedAgentProvenance:
      | { scope: AgentDefinitionScope; source?: string; chain: WorkspaceTurnAgentChainEntry[] }
      | undefined;
    // Post-create target validation failure. Deferred (not returned immediately) so the
    // workspace-turn record is still written first: the record marks the created workspace
    // as owner-owned and retryable via mode="existing", and the failure settles through the
    // normal handle machinery instead of stranding an unowned workspace.
    let agentValidationError: string | undefined;
    let targetWorkspaceId: string;
    let targetAiSettings: ResolvedWorkspaceAiSettings | undefined;
    let targetTaskModelString: string | undefined;
    let targetTaskThinkingLevel: ThinkingLevel | undefined;
    let targetIsAgentWorkspace = false;
    let createdWorkspace = false;
    let createdTargetBranch = false;
    let queuedForExistingWorkspace = false;
    let maySupersedeTaskId: string | undefined;
    let persistedHandle = false;
    // Until the handle record persists, this call owns the created target's pending default
    // (#4453, see afterHandleWrite): every earlier exit clears it and releases the lock.
    // It also owns the target itself (#4819): no record means the parent never learns its id and a
    // mode="existing" retry is invalid_scope, so every such exit removes it. It was created moments
    // ago and its turn never started, so a forced removal is lossless. Bypass the task-tree
    // lifecycle lock: we hold this.mutex and the established order is tree lock → this.mutex
    // (createMany), so acquiring the tree lock here would invert it; removeUnlocked stays safe
    // regardless via its own idempotency guard and fail-closed descendant check.
    await using _creationFinalizer = {
      [Symbol.asyncDispose]: async () => {
        if (persistedHandle) return;
        this.creationConsentFinalizers.delete(handleId);
        if (createdWorkspace) {
          await this.removeFailedCreationTarget(
            ownerWorkspaceId,
            targetWorkspaceId,
            !createdTargetBranch
          );
        }
        await this.releaseTurnOwnerLock(handleId);
      },
    };

    if (mode === "fork") {
      return Err('Task.createWorkspaceTurn: workspace.mode="fork" is not supported yet');
    }

    if (mode === "existing") {
      const existingWorkspaceId = coerceNonEmptyString(args.workspace?.workspaceId);
      if (!existingWorkspaceId) {
        return Err("Task.createWorkspaceTurn: workspace.workspaceId is required for existing mode");
      }
      const targetEntry = findWorkspaceEntry(cfg, existingWorkspaceId);

      // The owner rule. The active-turn lookup reads only the owners it admits
      // (workspaceTurnOwners.ts), so changing it must update that module.
      const ownsDescendantAgentWorkspace =
        args.allowAgentWorkspace === true &&
        targetEntry?.workspace.parentWorkspaceId != null &&
        this.taskHost.isDescendantAgentTaskInConfig(cfg, ownerWorkspaceId, existingWorkspaceId);
      if (
        !ownsDescendantAgentWorkspace &&
        !(await this.createdThroughWorkspaceTurn(ownerWorkspaceId, existingWorkspaceId))
      ) {
        return Err("Task.createWorkspaceTurn: invalid_scope for existing workspace");
      }
      if (
        targetEntry != null &&
        isWorkspaceArchived(targetEntry.workspace.archivedAt, targetEntry.workspace.unarchivedAt)
      ) {
        return Err("Task.createWorkspaceTurn: existing workspace is archived");
      }
      targetWorkspaceId = existingWorkspaceId;
      if (ownsDescendantAgentWorkspace && targetEntry != null) {
        targetIsAgentWorkspace = true;
        workspaceTurnAgentId = resolveTaskAgentIdForResume(targetEntry.workspace);
        targetTaskModelString = coerceNonEmptyString(targetEntry.workspace.taskModelString);
        targetTaskThinkingLevel = targetEntry.workspace.taskThinkingLevel;
      }
      if (requestedAgentId != null) {
        // Persistent agent-task children are pinned to their persisted identity:
        // resolveAgentForStream ignores the per-send agentId whenever metadata has
        // parentWorkspaceId, so an override could never actually run — reject instead of
        // resolving settings for an agent that will not stream.
        if (targetIsAgentWorkspace) {
          return Err(
            `Task.createWorkspaceTurn: explicit agentId is not supported for descendant agent workspaces (${targetWorkspaceId} keeps its persisted agent identity)`
          );
        }
        // Per-turn override for a normal owner-created workspace: wins for this turn but
        // never mutates the target workspace's saved agent/settings (the dispatch below
        // skips AI-settings persistence). Validate against the TARGET workspace's checkout
        // (project-local agent definitions can diverge across branches).
        const ownerContext = buildWorkspaceAgentContext(
          {
            runtimeConfig: parentMeta.runtimeConfig,
            projectPath: parentMeta.projectPath,
            workspaceName: parentMeta.name,
            persistedWorkspacePath: parentEntry?.workspace.path,
            subProjectPath: parentMeta.subProjectPath,
          },
          isWorkspaceProjectTrustedIn(cfg.projects, parentMeta)
        );
        const targetContext =
          targetEntry != null
            ? buildTargetWorkspaceAgentContext(cfg.projects, targetEntry, parentMeta)
            : ownerContext;
        const validation = await this.validateWorkspaceTurnAgentIdForTarget({
          cfg,
          agentId: requestedAgentId,
          workspaceId: existingWorkspaceId,
          target: targetContext,
          owner: ownerContext,
          targetInitPending:
            this.initStateManager.getInitState(existingWorkspaceId)?.status === "running",
          // Existing targets have unknown checkout provenance (any branch, uncommitted
          // shadows), so an unreachable checkout fails closed rather than trusting the
          // owner's resolution. Omitting agentId still works (default identity).
          ownerResolutionPredictsTarget: false,
        });
        if (!validation.success) return Err(validation.error.message);
        workspaceTurnAgentId = requestedAgentId;
        validatedAgentProvenance = {
          scope: validation.data.scope,
          ...(validation.data.source != null ? { source: validation.data.source } : {}),
          chain: validation.data.chain,
        };
        agentDefinitionContext = {
          ...validation.data.validatedContext,
          workspaceId: targetWorkspaceId,
          runtimeFactory: nodeRuntimeFactory,
        };
      }
      // Follow-up sends continue the target workspace's own last-used settings
      // (persisted on every send, or manually changed by the user in that
      // workspace) instead of re-inheriting the owner's live settings on each
      // message — the owner changing its model/thinking must not drag
      // already-created children along.
      targetAiSettings = targetEntry
        ? this.taskHost.resolveWorkspaceAISettings(targetEntry.workspace, workspaceTurnAgentId)
        : undefined;
      queuedForExistingWorkspace = this.workspaceService.isBusyForMessage(existingWorkspaceId);
      const activeWorkspaceTurn = await this.findActiveWorkspaceTurnForWorkspace(
        statusActiveWorkspaceTurns,
        existingWorkspaceId
      );
      if (!queuedForExistingWorkspace || activeWorkspaceTurn == null) {
        const slot = await ensureParallelSlot();
        if (!slot.success) return Err(slot.error);
      }
      // Announce the probable quiet supersession in the creation result: with
      // tool-end dispatch this follow-up cuts the caller's own immediately
      // preceding delegated turn (the newest live handle — the queue tail, not
      // necessarily the currently streaming one) at that turn's next tool
      // boundary, and that handle then settles interrupted without a separate
      // wake (see buildOwnerFollowUpSupersededError). Only the caller's own
      // handle qualifies — a different owner's turn keeps its notify behavior.
      if (
        queuedForExistingWorkspace &&
        activeWorkspaceTurn?.ownerWorkspaceId === ownerWorkspaceId &&
        queueDispatchMode === "tool-end"
      ) {
        maySupersedeTaskId = activeWorkspaceTurn.handleId;
      }
      // A target created before turns recorded their base: without one its patch would reach back
      // to where it branched, past work its owner already took. Its HEAD now is this turn's base.
      await this.recordTargetBase(ownerWorkspaceId, existingWorkspaceId);
    } else {
      let ownerContext: WorkspaceTurnAgentContext | undefined;
      // The requested agent's subagent.skip_init_hook (checkWorkspaceTurnAgentInOwner).
      let skipInitHook = false;
      const buildOwnerContext = () =>
        buildWorkspaceAgentContext(
          {
            runtimeConfig: parentMeta.runtimeConfig,
            projectPath: parentMeta.projectPath,
            workspaceName: parentMeta.name,
            persistedWorkspacePath: parentEntry?.workspace.path,
            subProjectPath: parentMeta.subProjectPath,
          },
          isWorkspaceProjectTrustedIn(cfg.projects, parentMeta)
        );
      const trunkBranch = await resolveWorkspaceTurnTrunkBranch(
        args.workspace?.trunkBranch,
        parentEntry,
        parentMeta,
        buildOwnerContext
      );
      // Owner-side vouching for the created checkout's agent definitions requires proof
      // that the target's base IS the branch actually checked out in the owner. The
      // workspace name cannot prove it: branch→name sanitization is not injective
      // (feature/foo and feature-foo both map to feature-foo) in BOTH directions — a
      // request naming the owner's workspace name may be a distinct colliding branch, and
      // the omitted-arg default (the workspace name, for owners other than worktrees) may
      // itself differ from a slash-branch owner's real branch. A different/unproven
      // base means agents may exist only on the target branch (owner-side misses must not
      // fail-fast) and the target branch may shadow ANY id (unreachable targets fail
      // closed in validateWorkspaceTurnAgentIdForTarget).
      let ownerVouchesForTargetBase = false;
      if (requestedAgentId != null) {
        ownerContext = buildOwnerContext();
        const ownerBranch = await tryReadGitCurrentBranch(
          ownerContext.runtime,
          ownerContext.workspacePath
        );
        const ownerBranchMatchesTargetBase = ownerBranch != null && ownerBranch === trunkBranch;
        // Branch equality is not checkout equality: the child is created from COMMITTED
        // branch state, so uncommitted agent-definition changes in the owner (a shadow
        // added or removed) make owner-side resolution diverge from what the target will
        // actually see. Vouching therefore also requires the agent-definition paths to
        // be clean; unknown cleanliness (no git output) fails the vouch.
        const ownerAgentDirsClean = ownerBranchMatchesTargetBase
          ? await tryReadGitPathsClean(
              ownerContext.runtime,
              ownerContext.workspacePath,
              AGENT_DEFINITION_PROJECT_PATHSPECS
            )
          : undefined;
        // Nor is the owner's HEAD necessarily the target's base COMMIT: worktree
        // creation may branch from origin/<trunkBranch> when the local branch can
        // fast-forward, so a stale (or diverged) owner cannot vouch for definitions
        // added or removed in the newer remote commit.
        const ownerCommitMatchesOrigin =
          ownerBranchMatchesTargetBase && ownerAgentDirsClean === true
            ? await tryReadGitBranchMatchesOrigin(
                ownerContext.runtime,
                ownerContext.workspacePath,
                trunkBranch
              )
            : undefined;
        // An explicit branchName can attach the worktree to an EXISTING branch of that
        // name (WorktreeManager detects and reuses it), making the trunk comparison
        // above meaningless for the actual base — never vouch in that case.
        const requestedBranchName = coerceNonEmptyString(args.workspace?.branchName);
        ownerVouchesForTargetBase =
          requestedBranchName == null &&
          ownerBranchMatchesTargetBase &&
          ownerAgentDirsClean === true &&
          ownerCommitMatchesOrigin === true;
        // Pre-create stage: an agent the turn may not use (hidden, disabled) is refused against
        // the OWNER's checkout before any workspace exists, but only when the owner's
        // checked-out branch provably IS the target's base (an omitted trunkBranch of an owner
        // other than a worktree still resolves to parentMeta.name, which may be a DIFFERENT
        // branch than a slash-branch owner's). An unknown id stays advisory even then: the
        // created checkout may still bring it (a fetched origin commit, submodules, an init
        // hook that installs it), so post-create validation decides.
        const ownerCheck = await this.checkWorkspaceTurnAgentInOwner({
          cfg,
          agentId: requestedAgentId,
          ownerWorkspaceId,
          owner: ownerContext,
          ownerPredictsTarget: ownerVouchesForTargetBase,
        });
        if (!ownerCheck.success) return ownerCheck;
        agentDefinitionContext = ownerCheck.data.agentDefinitionContext;
        skipInitHook = ownerCheck.data.skipInitHook;
      }
      const slot = await ensureParallelSlot();
      if (!slot.success) return Err(slot.error);
      // Held from before the row exists, so no other backend can settle this handle while its
      // target carries the pending mark. The id is fresh: only an unreadable lock state refuses.
      if ((await this.acquireTurnOwnerLock(handleId)) !== "held") {
        return Err("Task.createWorkspaceTurn: could not take the workspace turn's live-owner lock");
      }
      const tags = {
        [WORKSPACE_TURN_TASK_TAGS.handle]: handleId,
        [WORKSPACE_TURN_TASK_TAGS.ownerWorkspaceId]: ownerWorkspaceId,
        [WORKSPACE_TURN_TASK_TAGS.turn]: turnId,
      };
      const delegatedCreation = { handleId, ownerWorkspaceId };
      const defaultUnrelatedConsent =
        args.workspace?.disposable === true ? ("none" as const) : ("caller-finalizes" as const);
      const createResult = await this.createWorkspaceTurnTarget({
        ownerWorkspaceId,
        owner: parentMeta,
        ownerIsScratch,
        isolation: args.isolation,
        branchName: args.workspace?.branchName,
        trunkBranch,
        title,
        tags,
        defaultUnrelatedConsent,
        delegatedCreation,
        skipInitHook,
      });
      if (!createResult.success) {
        return Err(`Task.createWorkspaceTurn: workspace create failed (${createResult.error})`);
      }
      targetWorkspaceId = createResult.data.metadata.id;
      // The only creating record (#5569): create() just wrote this row with its mark, never with
      // the bornWithoutDelegation stamp that lets the active-turn lookup skip all owner dirs.
      createdWorkspace = true;
      createdTargetBranch = createResult.data.createdBranch === true;
      if (args.workspace?.disposable !== true) this.creationConsentFinalizers.add(handleId);
      await this.recordTargetBase(ownerWorkspaceId, targetWorkspaceId, createResult.data.metadata);
      if (requestedAgentId != null && ownerContext != null) {
        // Post-create stage: re-validate against the TARGET checkout — project-local agent
        // definitions can diverge across branches/worktrees, so owner-path resolution is not
        // an invariant. A final refusal (the target's own definition refuses the agent, and its
        // init can no longer change that) removes the workspace made only for this turn and
        // returns before the workspace-turn record exists. Any other failure waits for the
        // record: it marks the created workspace as owner-owned, so a mode="existing" retry
        // (once the checkout is ready) passes the ownership check instead of hitting
        // invalid_scope, and the failure settles through the normal handle machinery below.
        const createdMeta = createResult.data.metadata;
        const targetContext = buildWorkspaceAgentContext(
          {
            runtimeConfig: createdMeta.runtimeConfig,
            projectPath: createdMeta.projectPath,
            workspaceName: createdMeta.name,
            persistedWorkspacePath: createdMeta.namedWorkspacePath,
            subProjectPath: createdMeta.subProjectPath,
          },
          isWorkspaceProjectTrustedIn(cfg.projects, createdMeta)
        );
        const validation = await this.validateWorkspaceTurnAgentIdForTarget({
          cfg,
          agentId: requestedAgentId,
          workspaceId: targetWorkspaceId,
          target: targetContext,
          owner: ownerContext,
          // create() starts its init in the background: sampled before the target's
          // definitions are read (see createdTargetInitPending).
          targetInitPending: await this.createdTargetInitPending(
            targetWorkspaceId,
            targetContext.runtime,
            createdMeta.namedWorkspacePath,
            createResult.data.initWrites
          ),
          ownerResolutionPredictsTarget: ownerVouchesForTargetBase,
        });
        if (!validation.success) {
          const { message, finalReason } = validation.error;
          if (finalReason != null) {
            // Removed here rather than by _creationFinalizer, so the error can say what the
            // removal left behind.
            createdWorkspace = false;
            return Err(
              await this.removeFinallyRefusedTarget(
                message,
                finalReason,
                ownerWorkspaceId,
                createResult.data
              )
            );
          }
          agentValidationError = createdTargetAgentRefusalError(
            message,
            args.workspace?.disposable === true,
            targetWorkspaceId
          );
        } else {
          validatedAgentProvenance = {
            scope: validation.data.scope,
            ...(validation.data.source != null ? { source: validation.data.source } : {}),
            chain: validation.data.chain,
          };
          agentDefinitionContext = {
            ...validation.data.validatedContext,
            workspaceId: targetWorkspaceId,
            runtimeFactory: nodeRuntimeFactory,
          };
        }
      }
      workspaceTurnAgentId = requestedAgentId ?? workspaceTurnAgentId;
      // Before the record persists, so whoever finds the record also finds its group and its
      // desktop. The admission below checks the borrower rule once the row is bound.
      if (!(await this.bindCreatedWorkspace(targetWorkspaceId, binding.data))) {
        return Err("Task.createWorkspaceTurn: the created workspace disappeared before its turn");
      }
    }

    const mirrorsExecution = this.turnMirrorsExecution(targetIsAgentWorkspace, targetWorkspaceId);

    const agentTaskAi = args.agentTaskAi;
    if (agentTaskAi != null) {
      assert(
        requestedAgentId == null,
        "createWorkspaceTurn: agentTaskAi excludes agentId overrides"
      );
      // The planned snapshot belongs to the agent identity TaskService read; any other
      // target (or identity) means the child changed meanwhile: refuse retryably.
      if (!targetIsAgentWorkspace || agentTaskAi.snapshot.agentId !== workspaceTurnAgentId) {
        return Err(formatReawakenChangedMessage(targetWorkspaceId));
      }
    }

    // Unified per-field precedence (see resolveAgentAiSettings): explicit
    // per-launch override → target workspace's own persisted settings
    // (mode="existing" follow-ups, plus task-frozen settings for resumed agent
    // workspaces) → configured agent defaults → owner's live runtime settings
    // → owner's persisted settings → app default.
    const targetLayer: AgentAiSettingsLayerValues | undefined =
      targetAiSettings != null
        ? {
            ...targetWorkspaceBucketToLayer(targetAiSettings),
            // Resumed agent workspaces prefer the bucket, then task-frozen settings.
            model: coerceNonEmptyString(targetAiSettings.model) ?? targetTaskModelString,
            thinkingLevel: targetAiSettings.thinkingLevel ?? targetTaskThinkingLevel,
          }
        : targetTaskModelString != null || targetTaskThinkingLevel != null
          ? { model: targetTaskModelString, thinkingLevel: targetTaskThinkingLevel }
          : undefined;
    let model: string;
    let thinkingLevel: ThinkingLevel;
    let reasoningMode: OpenAIReasoningMode | undefined;
    let serviceTier: ServiceTier | undefined;
    try {
      if (agentTaskAi != null) {
        // Reawakening: TaskService resolved current defaults + pins; do not re-freeze here.
        model = agentTaskAi.snapshot.taskModelString;
        thinkingLevel = agentTaskAi.snapshot.thinkingLevel;
        reasoningMode = agentTaskAi.snapshot.reasoningMode;
        serviceTier = agentTaskAi.snapshot.serviceTier;
      } else {
        const resolved = await resolveNodeAgentAiSettings({
          agentId: workspaceTurnAgentId,
          profile: "interactive",
          cfg,
          providersConfig: this.aiService.getProvidersConfig(),
          explicit: {
            model: coerceNonEmptyString(args.modelString) ?? undefined,
            thinkingLevel: args.thinkingLevel ?? undefined,
            serviceTier: args.serviceTier,
          },
          targetWorkspaceSettings: targetLayer,
          parentRuntime: args.parentRuntimeAiSettings
            ? {
                model: coerceNonEmptyString(args.parentRuntimeAiSettings.modelString) ?? undefined,
                thinkingLevel: args.parentRuntimeAiSettings.thinkingLevel,
              }
            : undefined,
          fallbacks: this.taskHost.buildParentAiSettingsFallbacks(parentMeta, workspaceTurnAgentId),
          // Explicit agent overrides resolve the agent's own frontmatter `ai` defaults from the
          // checkout they were validated against (mirrors resolveTaskAISettings' definitionContext).
          // Known tradeoff: these launch AI defaults are a snapshot — an init hook that later
          // rewrites the agent's `ai` frontmatter does not retroactively change the model/thinking
          // already selected here (waiting for init is not an option under the service-wide mutex).
          // This is bounded to convenience defaults: callers wanting determinism pass explicit
          // model/thinking, the send path re-clamps thinking and re-gates reasoning per model at
          // request time, and the authoritative prompt/tool policy is always resolved at stream
          // time (after init) with strictAgentResolution guarding agent identity.
          ...(agentDefinitionContext != null ? { definitionContext: agentDefinitionContext } : {}),
        });
        // Selected (not effective) values: sendMessage persists what it
        // receives, and the send path re-clamps thinking and re-gates reasoning
        // per model/route at request time.
        model = resolved.selected.model;
        thinkingLevel = resolved.selected.thinkingLevel;
        reasoningMode = resolved.selected.reasoningMode;
        serviceTier = resolved.selected.serviceTier;
      }
    } catch (error) {
      if (error instanceof InvalidExplicitAiSettingError) {
        return Err(`Task.createWorkspaceTurn: ${error.message}`);
      }
      // The agent's definition defaults could not be read (#4829): fail retryably
      // instead of dispatching with default AI settings.
      if (isRuntimeTransportError(error)) {
        return Err(formatRuntimeUnreachableError("Task.createWorkspaceTurn", error));
      }
      throw error;
    }

    const record: WorkspaceTurnTaskHandleRecord = {
      kind: "workspace_turn",
      handleId,
      ownerWorkspaceId,
      workspaceId: targetWorkspaceId,
      turnId,
      status: queuedForExistingWorkspace ? "queued" : "running",
      createdAt,
      updatedAt: createdAt,
      createdWorkspace,
      disposableWorkspace: createdWorkspace && args.workspace?.disposable === true,
      title,
      prompt,
      modelString: model,
      ...(thinkingLevel != null ? { thinkingLevel } : {}),
      // Synchronous validation failure below returns the error directly to the caller, so
      // never persist notify_on_terminal for it: settleWorkspaceTurn derives the terminal
      // wake from the PERSISTED record's attentionPolicy, which would enqueue a duplicate
      // notification on top of the synchronous Err.
      ...(args.attentionPolicy != null && agentValidationError == null
        ? { attentionPolicy: args.attentionPolicy }
        : {}),
    };
    this.rememberLateAfter(handleId, args.lateAfter, args.silentLate === true);
    // Serialize handle persistence with owned-workspace lifecycle mutations: archive holds the
    // same per-workspace locks for its active-turn check + archive call, so either this handle
    // is visible to that check (archive refuses/interrupts explicitly) or the archive completed
    // first and the re-checks below refuse this turn. Both the TARGET (a follow-up racing the
    // target's archive would be silently stream-stopped) and the OWNER (a nested turn racing
    // the owner's archive would orphan its eventual result) must be covered. This is the
    // mutex → lifecycle edge of the global lock order (task-tree → this.mutex →
    // workspaceLifecycleLocks; see the workspaceLifecycleLocks declaration), with sorted keys
    // preventing lifecycle-key cycles between concurrent owner/target pairs.
    const isArchivedInConfig = (workspaceId: string): boolean => {
      const entry = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId);
      return (
        entry != null &&
        isWorkspaceArchived(entry.workspace.archivedAt, entry.workspace.unarchivedAt)
      );
    };
    const lifecycleLockKeys =
      ownerWorkspaceId === targetWorkspaceId
        ? [targetWorkspaceId]
        : [ownerWorkspaceId, targetWorkspaceId].sort();
    const persisted = await this.withWorkspaceLifecycleLockKeys(
      lifecycleLockKeys,
      async (): Promise<"persisted" | "target_archived" | "owner_archived" | "target_busy"> => {
        if (isArchivedInConfig(targetWorkspaceId)) return "target_archived";
        if (isArchivedInConfig(ownerWorkspaceId)) return "owner_archived";
        return await this.desktopInputCoordinator.withAdmission(targetWorkspaceId, async () => {
          // The handle id is fresh, so only an unreadable lock state can refuse this.
          if ((await this.acquireTurnOwnerLock(handleId)) !== "held") {
            throw new Error("could not take the workspace turn's live-owner lock");
          }
          await this.taskHandleStore.upsertWorkspaceTurn(record);
          persistedHandle = true;
          if (record.status !== "queued") {
            // Finding F2: the busy check above ran before several awaits, so two concurrent calls
            // can both take the reserve path, and the other turn may be running by now. Recheck
            // in the same synchronous block as the reservation: replacing a running turn's
            // registration would let this call's requireIdle send fail and release that
            // registration while the turn runs. An idle target keeps the old replacement: the
            // other turn is not running (its stream ended, or its send has not started, and its
            // acceptance registers it again). An accepted registration does not read idle before
            // its stream: this call holds the task-creation lock across its own send, which
            // returns only after PREPARING, and a queued dispatch claims PREPARING before
            // onAccepted runs.
            if (
              this.activeWorkspaceTurnHandleByWorkspaceId.get(targetWorkspaceId) != null &&
              this.workspaceService.isBusyForMessage(targetWorkspaceId)
            ) {
              // The caller gets this refusal synchronously. Persist the handle without
              // attentionPolicy first, as for a synchronous validation failure, so settling it
              // enqueues no duplicate terminal wake. Only this call knows the fresh handle.
              await this.taskHandleStore.upsertWorkspaceTurn(withoutAttentionPolicy(record));
              return "target_busy" as const;
            }
            this.activeWorkspaceTurnHandleByWorkspaceId.set(targetWorkspaceId, {
              handleId,
              ownerWorkspaceId,
              createdAt: record.createdAt,
              // Reservation only: the sendMessage below may still fail requireIdle or be canceled
              // pre-admission. Peer-send admission must not treat this entry as live until
              // markWorkspaceTurnAccepted flips it.
              accepted: false,
            });
          }
          if (mirrorsExecution) {
            await this.persistAgentTaskExecutionState(
              targetWorkspaceId,
              handleId,
              record.status,
              true
            );
          }
          return "persisted" as const;
        });
      }
    ).catch((error: unknown) => ({ error: getErrorMessage(error) }));
    // The record now binds the target (#4983); its creation mark is only hygiene from here on.
    if (persistedHandle && createdWorkspace) {
      await this.workspaceService.clearDelegatedCreationMark(targetWorkspaceId, handleId);
    }
    if (typeof persisted === "object") {
      if (persistedHandle) {
        await this.settleWorkspaceTurn({
          cause: { kind: "creation-admission-failure" },
          record,
          next: { ...record, status: "error", updatedAt: getIsoNow(), error: persisted.error },
          waiterSettlement: { status: "error", error: new Error(persisted.error) },
        });
      }
      return Err(persisted.error);
    }
    if (persisted === "target_archived") {
      return Err("Task.createWorkspaceTurn: target workspace was archived during turn creation");
    }
    if (persisted === "target_busy") {
      const error =
        "Task.createWorkspaceTurn: target workspace became busy during turn creation; retry after its current turn finishes";
      const quietRecord = withoutAttentionPolicy(record);
      await this.settleWorkspaceTurn({
        cause: { kind: "creation-admission-failure" },
        record: quietRecord,
        next: { ...quietRecord, status: "error", updatedAt: getIsoNow(), error },
        waiterSettlement: { status: "error", error: new Error(error) },
      });
      return Err(error);
    }
    if (persisted === "owner_archived") {
      // A workspace created in this call is removed by _creationFinalizer (the archived owner
      // could never reach it through the lifecycle API).
      return Err("Task.createWorkspaceTurn: owner workspace was archived during turn creation");
    }
    if (agentValidationError != null) {
      // Deferred post-create validation failure: the record above keeps the created
      // workspace owner-owned (retryable via mode="existing"); settle the handle as a
      // normal error instead of dispatching the turn. The record was persisted without
      // attentionPolicy (see above), so settlement cannot enqueue a terminal wake on
      // top of the synchronous Err returned below.
      const next: WorkspaceTurnTaskHandleRecord = {
        ...record,
        status: "error",
        updatedAt: getIsoNow(),
        error: agentValidationError,
      };
      await this.settleWorkspaceTurn({
        cause: { kind: "creation-validation-failure" },
        record,
        next,
        waiterSettlement: { status: "error", error: new Error(agentValidationError) },
      });
      return Err(agentValidationError);
    }

    const markWorkspaceTurnAccepted = async () => {
      const superseded = await this.workspaceTurnSettlementLocks.withLock(handleId, async () => {
        const current = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
        if (current?.workspaceId !== targetWorkspaceId) {
          throw new Error("Workspace turn was canceled before stream start");
        }
        if (current.turnId !== turnId) {
          throw new Error("Workspace turn correlation changed before stream start");
        }
        if (this.isTerminalWorkspaceTurnStatus(current.status)) {
          throw new Error(current.error ?? "Workspace turn was canceled before stream start");
        }
        // #5362: check, claim and publish under the handle's publication lock. Another backend's
        // explicit interrupt writes under the same lock, so it lands either before the check (this
        // acceptance refuses without claiming anything) or after the publication (an interrupt of
        // the accepted turn). Without the lock A overwrote B's terminal record, and A's mirror
        // claim could land over B's terminal mirror.
        const superseding = await this.taskHandleStore.withWorkspaceTurnPublicationLock(
          handleId,
          async (lock) => {
            const held = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
            // Refuse only a record that replaced this turn's outcome. Active same-turn writes
            // (attention policy, which mints a new updatedAt) are rebased below. A record that
            // vanished or no longer parses keeps the previous behavior: publish from `current`.
            if (held != null && held.turnId !== current.turnId) {
              throw new Error("Workspace turn correlation changed before stream start");
            }
            if (held != null && this.isTerminalWorkspaceTurnStatus(held.status)) return held;
            const base = held ?? current;
            // Read again: a created row's loan may have ended since this turn was planned under it.
            if (this.turnMirrorsExecution(targetIsAgentWorkspace, targetWorkspaceId)) {
              const claimed = await this.desktopInputCoordinator.withAdmission(
                targetWorkspaceId,
                () =>
                  this.persistAgentTaskExecutionState(
                    targetWorkspaceId,
                    handleId,
                    "running",
                    true,
                    undefined,
                    agentTaskAi
                  )
              );
              if (!claimed) throw new Error("Workspace turn was superseded before stream start");
            }
            if (base.status !== "running") {
              await lock.assertStillOwned();
              await this.taskHandleStore.upsertWorkspaceTurn({
                ...base,
                status: "running",
                updatedAt: getIsoNow(),
              });
            }
            return undefined;
          }
        );
        if (superseding !== undefined) return superseding;
        if (targetIsAgentWorkspace) {
          // A stopped queued child keeps its only copy of the initial brief in taskPrompt. Once the
          // continuation accepts the replayed prompt, history owns that brief and the config copy can go.
          await this.taskHost.editWorkspaceEntry(
            targetWorkspaceId,
            (workspace) => {
              delete workspace.taskPrompt;
              delete workspace.taskPromptSendId;
            },
            { allowMissing: true }
          );
        }
        this.activeWorkspaceTurnHandleByWorkspaceId.set(targetWorkspaceId, {
          handleId,
          ownerWorkspaceId,
          accepted: true,
          createdAt: record.createdAt,
        });
        if (agentTaskAi != null) {
          // The claim write skipped its own publication (see persistAgentTaskExecutionState).
          // Publication is the only post-commit step whose failure must not fail the turn.
          try {
            await this.taskHost.emitWorkspaceMetadata(targetWorkspaceId);
          } catch (error) {
            log.warn("createWorkspaceTurn: failed to publish reawakened sub-agent metadata", {
              workspaceId: targetWorkspaceId,
              error: getErrorMessage(error),
            });
          }
        }
        return undefined;
      });
      if (superseded == null) return;
      // Another backend settled the turn after this acceptance's first read (#5362). Settlement
      // keeps that terminal record and clears this backend's registration, waiters and live-owner
      // lock, and moves a mirror still naming this handle to the terminal status. Throwing makes
      // the send fail before the stream starts.
      const error = "Workspace turn was interrupted before stream start";
      await this.settleWorkspaceTurn({
        cause: { kind: "launch-canceled" },
        record: superseded,
        next: { ...superseded, status: "interrupted", updatedAt: getIsoNow(), error },
        waiterSettlement: { status: "error", error: new Error(error) },
      });
      throw new Error(superseded.error ?? error);
    };

    const sendMessage =
      args.sendMessage ?? this.workspaceService.sendMessage.bind(this.workspaceService);
    const sendResult = await sendMessage(
      targetWorkspaceId,
      prompt,
      {
        model,
        agentId: workspaceTurnAgentId,
        ...(thinkingLevel != null ? { thinkingLevel } : {}),
        ...(reasoningMode != null ? { reasoningMode } : {}),
        ...(serviceTier != null ? { serviceTier } : {}),
        muxMetadata: {
          ...this.buildWorkspaceTurnMuxMetadata(record),
          ...(args.agentPeerMessageTrigger != null
            ? { agentPeerMessageTrigger: args.agentPeerMessageTrigger }
            : {}),
        },
        ...(mode === "existing" ? { queueDispatchMode } : {}),
        // A per-turn agent override on an existing workspace must not overwrite the target's
        // saved agent/settings (maybePersistAISettingsFromOptions persists them on every
        // ordinary send). New workspaces still persist: the requested agent IS their default.
        // A reawakening snapshot persists only at acceptance, with the execution claim.
        ...((mode === "existing" && requestedAgentId != null) || agentTaskAi != null
          ? { skipAiSettingsPersistence: true }
          : {}),
        // Explicit overrides were validated pre-dispatch, but that validation races init
        // hooks and later edits; stream-time resolution runs after initialization and must
        // fail loudly rather than silently swap in exec — and, when the validated scope is
        // known, must not run a different-provenance definition for the same id (see
        // strictAgentResolution docs).
        ...(requestedAgentId != null
          ? {
              strictAgentResolution:
                validatedAgentProvenance != null
                  ? {
                      expectedScope: validatedAgentProvenance.scope,
                      ...(validatedAgentProvenance.source != null
                        ? { expectedSource: validatedAgentProvenance.source }
                        : {}),
                      expectedChain: validatedAgentProvenance.chain,
                    }
                  : true,
            }
          : {}),
      },
      {
        acceptanceOrigin: "automatic",
        startStreamInBackground: true,
        requireIdle: !queuedForExistingWorkspace,
        ...workspaceTurnSendFields(args),
        onCanceled: async (reason) => {
          const current = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
          if (
            current == null ||
            (current.status !== "queued" &&
              current.status !== "starting" &&
              current.status !== "running")
          ) {
            return;
          }
          const next: WorkspaceTurnTaskHandleRecord = {
            ...current,
            status: "interrupted",
            updatedAt: getIsoNow(),
            error: reason,
          };
          await this.settleWorkspaceTurn({
            cause: { kind: "launch-canceled" },
            record: current,
            next,
            waiterSettlement: { status: "error", error: new Error(reason) },
          });
        },
        onAccepted: markWorkspaceTurnAccepted,
        onAcceptedPreStreamFailure: async (sendError) => {
          const error = formatSendMessageError(sendError).message;
          const current = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
          if (
            current == null ||
            (current.status !== "queued" &&
              current.status !== "starting" &&
              current.status !== "running")
          ) {
            return;
          }
          const next: WorkspaceTurnTaskHandleRecord = {
            ...current,
            status: "error",
            updatedAt: getIsoNow(),
            error,
          };
          await this.settleWorkspaceTurn({
            cause: { kind: "pre-stream-failure" },
            record: current,
            next,
            waiterSettlement: { status: "error", error: new Error(error) },
          });
        },
        agentInitiated: true,
      }
    );

    if (!sendResult.success) {
      const error = formatSendMessageError(sendResult.error).message;
      const next: WorkspaceTurnTaskHandleRecord = {
        ...record,
        status: "error",
        updatedAt: getIsoNow(),
        error,
      };
      await this.settleWorkspaceTurn({
        cause: { kind: "send-failure" },
        record,
        next,
        waiterSettlement: { status: "error", error: new Error(error) },
      });
      return Err(`Task.createWorkspaceTurn: send failed (${error})`);
    }

    const acceptedRecord = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
    const acceptedStatus = acceptedRecord?.status === "running" ? "running" : record.status;
    return Ok({
      taskId: handleId,
      kind: "workspace_turn",
      status: acceptedStatus === "queued" ? "queued" : "running",
      workspaceId: targetWorkspaceId,
      ...(maySupersedeTaskId != null ? { maySupersedeTaskId } : {}),
    });
  }

  async recoverTerminalWorkspaceTurnAttentionNotifications(): Promise<number> {
    const terminalRecords = await this.taskHandleStore.listAllWorkspaceTurns({
      statuses: ["completed", "interrupted", "error"],
    });
    let recoveredCount = 0;
    for (const record of terminalRecords) {
      if (
        record.directParentResultDeliveryRequiredAt != null &&
        record.directParentResultDeliveredAt == null
      ) {
        try {
          await this.deliverPersistentChildWorkspaceTurnResult(record, new Set());
        } catch (error: unknown) {
          // Startup recovery is best-effort: one read-only/corrupt session must not block the app.
          log.warn("Failed to recover direct-parent continuation delivery", {
            ownerWorkspaceId: record.ownerWorkspaceId,
            workspaceId: record.workspaceId,
            handleId: record.handleId,
            error: getErrorMessage(error),
          });
        }
      }
      if (
        resolveBackgroundWorkAttentionPolicy(record.attentionPolicy) !== "notify_on_terminal" ||
        record.terminalAttentionNotifiedAt != null ||
        // Owner-follow-up supersedes never notified in the first place; a
        // restart must not resurrect the suppressed wake.
        workspaceTurnTerminalAttentionSuppressed(record)
      ) {
        continue;
      }
      try {
        const outcome = terminalAttentionOutcome(record.status);
        const legacyAttention = await this.terminalAttentionStore.get(
          record.ownerWorkspaceId,
          TerminalAttentionStore.notificationId("workspace_turn", record.handleId)
        );
        const legacyCreatedAt =
          legacyAttention != null ? Date.parse(legacyAttention.createdAt) : Number.NaN;
        const recordUpdatedAt = Date.parse(record.updatedAt);
        const legacyRepresentsCurrentOutcome =
          legacyAttention?.terminalOutcome === outcome &&
          Number.isFinite(legacyCreatedAt) &&
          Number.isFinite(recordUpdatedAt) &&
          legacyCreatedAt >= recordUpdatedAt;
        if (!legacyRepresentsCurrentOutcome) {
          // Corrected outcomes must bypass a stale legacy tombstone. New settlements use this same
          // versioned ID, while the timestamp check preserves old ordinary-settlement dedupe.
          await this.taskHost.enqueueTerminalAttention({
            ownerWorkspaceId: record.ownerWorkspaceId,
            sourceKind: "workspace_turn",
            terminalOutcome: outcome,
            sourceId: record.handleId,
            generationId: this.workspaceTurnTerminalAttentionGenerationId(record),
          });
        }
        await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
          const current = await this.taskHandleStore.getWorkspaceTurn(
            record.ownerWorkspaceId,
            record.handleId
          );
          if (
            current != null &&
            current.status === record.status &&
            current.updatedAt === record.updatedAt &&
            resolveBackgroundWorkAttentionPolicy(current.attentionPolicy) ===
              "notify_on_terminal" &&
            current.terminalAttentionNotifiedAt == null
          ) {
            await this.taskHandleStore.upsertWorkspaceTurn({
              ...current,
              terminalAttentionNotifiedAt: getIsoNow(),
            });
          }
        });
        recoveredCount += 1;
      } catch (error: unknown) {
        // Startup recovery is best-effort: one read-only/corrupt owner session must not block the app.
        log.warn("Failed to recover workspace-turn terminal attention", {
          ownerWorkspaceId: record.ownerWorkspaceId,
          workspaceId: record.workspaceId,
          handleId: record.handleId,
          error: getErrorMessage(error),
        });
      }
    }
    return recoveredCount;
  }

  async markWorkspaceTurnTerminalAttentionConsumed(params: {
    ownerWorkspaceId: string;
    consumingWorkspaceId: string;
    handleId: string;
    status: WorkspaceTurnTaskStatus;
    updatedAt: string;
    /** The consumer returned every candidate of the handle's best-of group. */
    returnedWholeGroup?: boolean;
  }): Promise<void> {
    assert(
      params.ownerWorkspaceId.length > 0,
      "markWorkspaceTurnTerminalAttentionConsumed requires ownerWorkspaceId"
    );
    assert(
      params.handleId.length > 0,
      "markWorkspaceTurnTerminalAttentionConsumed requires handleId"
    );
    assert(
      params.consumingWorkspaceId.length > 0,
      "markWorkspaceTurnTerminalAttentionConsumed requires consumingWorkspaceId"
    );
    assert(
      params.updatedAt.length > 0,
      "markWorkspaceTurnTerminalAttentionConsumed requires updatedAt"
    );
    // A nested continuation's owner and direct parent can differ. Returning the result to the
    // direct parent must not consume the owner-scoped workspace-turn wake for the ancestor that
    // initiated the continuation.
    if (
      params.consumingWorkspaceId !== params.ownerWorkspaceId ||
      !this.isTerminalWorkspaceTurnStatus(params.status)
    ) {
      return;
    }
    // A best-of candidate's wake is the group's: only a call that returned the whole group (the
    // group's task_await, its bash-only call) retires it. A task_await of a held group shows the
    // candidate as running and returned nothing of it.
    if (
      params.returnedWholeGroup !== true &&
      (await this.getWorkspaceTurnGroup(params.ownerWorkspaceId, params.handleId)) != null
    ) {
      return;
    }
    await this.workspaceTurnSettlementLocks.withLock(params.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        params.ownerWorkspaceId,
        params.handleId
      );
      if (
        current == null ||
        current.status !== params.status ||
        current.updatedAt !== params.updatedAt
      ) {
        return;
      }
      await this.markWorkspaceTurnTerminalAttentionConsumedUnlocked(current);
    });
  }

  private buildWorkspaceTurnWaitResult(
    record: WorkspaceTurnTaskHandleRecord
  ): WorkspaceTurnWaitResult {
    assert(record.handleId.length > 0, "workspace turn record requires handleId");
    assert(record.workspaceId.length > 0, "workspace turn record requires workspaceId");
    return {
      taskId: record.handleId,
      workspaceId: record.workspaceId,
      updatedAt: record.updatedAt,
      reportMarkdown:
        record.reportMarkdown ?? "Workspace turn completed without final text output.",
      title: record.title,
      messageId: record.messageId,
      finalMessageRef: record.finalMessageRef,
      ...this.lateAfterFields(record.handleId),
    };
  }

  /** The owner's own message joined the turn, which now answers it: the turn is not late. */
  clearWorkspaceTurnLateAfter(handleId: string): void {
    this.lateAfterByHandleId.delete(handleId);
    this.silentLateHandleIds.delete(handleId);
  }

  private rememberLateAfter(
    handleId: string,
    lateAfter: string | undefined,
    silent: boolean
  ): void {
    if (lateAfter == null) return;
    this.lateAfterByHandleId.set(handleId, lateAfter);
    if (silent) this.silentLateHandleIds.add(handleId);
  }

  private lateAfterFields(handleId: string): { lateAfter?: string } {
    const lateAfter = this.lateAfterByHandleId.get(handleId);
    return lateAfter != null ? { lateAfter } : {};
  }

  /** Settle pending workspace-turn waiters and return the workspaces that consumed the result. */
  private settleWorkspaceTurnWaiters(
    handleId: string,
    settlement:
      | { status: "completed"; result: WorkspaceTurnWaitResult }
      | { status: "error"; error: Error }
  ): Set<string> {
    assert(handleId.length > 0, "settleWorkspaceTurnWaiters requires handleId");
    const waiters = this.pendingWorkspaceTurnWaitersByHandleId.get(handleId) ?? [];
    this.pendingWorkspaceTurnWaitersByHandleId.delete(handleId);
    const requestingWorkspaceIds = new Set<string>();
    for (const waiter of waiters) {
      if (waiter.requestingWorkspaceId != null) {
        requestingWorkspaceIds.add(waiter.requestingWorkspaceId);
      }
      if (settlement.status === "completed") {
        waiter.resolve(settlement.result);
      } else {
        waiter.reject(settlement.error);
      }
    }
    return requestingWorkspaceIds;
  }

  /**
   * Move disposable-workspace ownership from a quietly superseded handle to
   * its successor. Returns false when the successor is missing, targets a
   * different workspace, or already settled terminally (its own cleanup
   * chance is gone) — the caller then keeps disposable ownership on the old
   * record. Holds the successor's settlement lock so its own settlement
   * cannot interleave with the ownership flip.
   */
  private async transferDisposableWorkspaceToSuccessor(
    record: WorkspaceTurnTaskHandleRecord,
    successorHandleId: string
  ): Promise<boolean> {
    return await this.workspaceTurnSettlementLocks.withLock(successorHandleId, async () => {
      const successor = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        successorHandleId
      );
      if (
        successor == null ||
        successor.workspaceId !== record.workspaceId ||
        this.isTerminalWorkspaceTurnStatus(successor.status)
      ) {
        return false;
      }
      if (!successor.disposableWorkspace) {
        // Metadata-only flip: updatedAt stays unchanged so terminal-attention
        // generation ids and settlement staleness comparisons are unaffected.
        await this.taskHandleStore.upsertWorkspaceTurn({
          ...successor,
          disposableWorkspace: true,
        });
      }
      return true;
    });
  }

  /**
   * Forward disposable-workspace ownership from a terminally settled handle to
   * the oldest live same-owner turn still targeting the same workspace, if
   * any. Covers settlement paths with no queue-cut attribution (cancellation,
   * accepted pre-stream failures, stale-handle recovery) and three-handle
   * chains where the announced successor itself failed while another follow-up
   * remains queued. Returns true when ownership moved.
   */
  private async forwardDisposableOwnershipToLiveSuccessor(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<boolean> {
    // createdAt-ascending: prefer the next turn in line; if it settles too,
    // its own cleanup forwards again, so the cascade always terminates at a
    // live successor or actual removal.
    const candidates = await this.taskHandleStore.listWorkspaceTurns(record.ownerWorkspaceId);
    for (const candidate of candidates) {
      if (
        candidate.handleId === record.handleId ||
        candidate.workspaceId !== record.workspaceId ||
        !isActiveWorkspaceTurnTaskStatus(candidate.status)
      ) {
        continue;
      }
      if (await this.transferDisposableWorkspaceToSuccessor(record, candidate.handleId)) {
        return true;
      }
    }
    return false;
  }

  private async cleanupDisposableWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<void> {
    if (!record.disposableWorkspace) return;
    // Forward instead of deleting while another live same-owner turn still
    // targets this workspace. Every caller invokes cleanup only after
    // persisting this record's terminal status, which makes the candidate
    // scan deadlock-free: a concurrently settling candidate scanning back at
    // this record sees it terminal on disk and skips it (and transfer
    // re-validates the successor under its settlement lock), so two
    // settlements can never wait on each other's locks.
    if (await this.forwardDisposableOwnershipToLiveSuccessor(record)) {
      // Metadata-only flip off a fresh read (updatedAt unchanged), mirroring
      // transferDisposableWorkspaceToSuccessor, so terminal-attention
      // generation ids and staleness comparisons are unaffected.
      const current = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        record.handleId
      );
      await this.taskHandleStore.upsertWorkspaceTurn({
        ...(current ?? record),
        disposableWorkspace: false,
      });
      return;
    }
    try {
      // generate() reads the target's row and checkout: removing it mid-generation fails the patch.
      await this.taskHost.waitForPatchGeneration(record.workspaceId);
      const removeResult = await this.workspaceService.remove(record.workspaceId, true);
      if (!removeResult.success) {
        log.error("Workspace turn cleanup: failed to remove disposable workspace", {
          handleId: record.handleId,
          workspaceId: record.workspaceId,
          error: removeResult.error,
        });
      }
    } catch (error: unknown) {
      log.error("Workspace turn cleanup: workspaceService.remove threw", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  isTerminalWorkspaceTurnStatus(status: WorkspaceTurnTaskStatus): boolean {
    return status === "completed" || status === "interrupted" || status === "error";
  }

  private workspaceTurnRequiresDirectParentDelivery(
    record: WorkspaceTurnTaskHandleRecord
  ): boolean {
    // Queue-cut supersedes count as terminal outcomes the direct parent must
    // learn about (the old error settlement delivered them); explicit
    // cancellations stay silent.
    if (
      record.status !== "completed" &&
      record.status !== "error" &&
      !isSupersededWorkspaceTurnInterrupt(record)
    ) {
      return false;
    }
    const childEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
    if (ownerFollowUpSupersedeSkipsDirectParent(record, childEntry?.workspace.parentWorkspaceId)) {
      return false;
    }
    return (
      childEntry?.workspace.parentWorkspaceId != null && childEntry.workspace.workflowTask == null
    );
  }

  workspaceTurnTerminalAttentionGenerationId(
    record: Pick<WorkspaceTurnTaskHandleRecord, "handleId" | "status" | "updatedAt">
  ): string {
    return workspaceTurnTerminalOutcomeGenerationId(record);
  }

  private workspaceTurnTerminalAttentionIds(
    record: Pick<WorkspaceTurnTaskHandleRecord, "handleId" | "status" | "updatedAt">
  ): [legacyId: string, versionedId: string] {
    return [
      TerminalAttentionStore.notificationId("workspace_turn", record.handleId),
      TerminalAttentionStore.notificationId(
        "workspace_turn",
        record.handleId,
        this.workspaceTurnTerminalAttentionGenerationId(record)
      ),
    ];
  }

  private async deleteWorkspaceTurnTerminalAttention(
    record: Pick<
      WorkspaceTurnTaskHandleRecord,
      "ownerWorkspaceId" | "handleId" | "status" | "updatedAt"
    >
  ): Promise<void> {
    for (const id of this.workspaceTurnTerminalAttentionIds(record)) {
      await this.terminalAttentionStore.delete(record.ownerWorkspaceId, id);
    }
  }

  /** Caller must hold workspaceTurnSettlementLocks for this handle. */
  private async markWorkspaceTurnTerminalAttentionConsumedUnlocked(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<WorkspaceTurnTaskHandleRecord> {
    if (
      !this.isTerminalWorkspaceTurnStatus(record.status) ||
      resolveBackgroundWorkAttentionPolicy(record.attentionPolicy) !== "notify_on_terminal"
    ) {
      return record;
    }

    const generationId = this.workspaceTurnTerminalAttentionGenerationId(record);
    await this.terminalAttentionStore.enqueueIfAbsent({
      ownerWorkspaceId: record.ownerWorkspaceId,
      sourceKind: "workspace_turn",
      sourceId: record.handleId,
      terminalOutcome: terminalAttentionOutcome(record.status),
    });
    await this.terminalAttentionStore.enqueueIfAbsent({
      ownerWorkspaceId: record.ownerWorkspaceId,
      sourceKind: "workspace_turn",
      sourceId: record.handleId,
      generationId,
      terminalOutcome: terminalAttentionOutcome(record.status),
    });
    for (const id of this.workspaceTurnTerminalAttentionIds(record)) {
      await this.terminalAttentionStore.markDelivered(record.ownerWorkspaceId, id);
    }

    const consumedAt = getIsoNow();
    const consumed = {
      ...record,
      terminalAttentionNotifiedAt: record.terminalAttentionNotifiedAt ?? consumedAt,
    };
    await this.taskHandleStore.upsertWorkspaceTurn(consumed);
    return consumed;
  }

  private async deletePersistentChildWorkspaceTurnAttention(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<void> {
    const childEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
    if (childEntry == null || childEntry.workspace.workflowTask != null) {
      return;
    }
    const directParentWorkspaceId = childEntry.workspace.parentWorkspaceId;
    if (directParentWorkspaceId == null) {
      return;
    }
    await this.terminalAttentionStore.delete(
      directParentWorkspaceId,
      TerminalAttentionStore.notificationId(
        "agent_task",
        record.workspaceId,
        this.workspaceTurnTerminalAttentionGenerationId(record)
      )
    );
  }

  private async deliverPersistentChildWorkspaceTurnResult(
    record: WorkspaceTurnTaskHandleRecord,
    foregroundWaiterWorkspaceIds: ReadonlySet<string>
  ): Promise<void> {
    await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        record.handleId
      );
      if (
        current == null ||
        current.status !== record.status ||
        current.updatedAt !== record.updatedAt
      ) {
        return;
      }
      await this.deliverPersistentChildWorkspaceTurnResultUnlocked(
        current,
        foregroundWaiterWorkspaceIds
      );
    });
  }

  private async deliverPersistentChildWorkspaceTurnResultUnlocked(
    record: WorkspaceTurnTaskHandleRecord,
    foregroundWaiterWorkspaceIds: ReadonlySet<string>
  ): Promise<void> {
    if (
      record.status !== "completed" &&
      record.status !== "error" &&
      !isSupersededWorkspaceTurnInterrupt(record)
    ) {
      return;
    }

    if (
      record.directParentResultDeliveryRequiredAt == null ||
      record.directParentResultDeliveredAt != null
    ) {
      return;
    }
    const childEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
    if (childEntry == null || childEntry.workspace.workflowTask != null) {
      return;
    }
    const directParentWorkspaceId = childEntry.workspace.parentWorkspaceId;
    if (directParentWorkspaceId == null) {
      return;
    }
    // Consulted here as well as in workspaceTurnRequiresDirectParentDelivery so
    // live delivery AND startup recovery agree (delivery-required markers from
    // older settlements must not resurrect a skipped envelope).
    if (ownerFollowUpSupersedeSkipsDirectParent(record, directParentWorkspaceId)) {
      return;
    }
    const markDirectParentResultDelivered = async () => {
      record.directParentResultDeliveredAt = record.directParentResultDeliveredAt ?? getIsoNow();
      await this.taskHandleStore.upsertWorkspaceTurn(record);
    };
    if (foregroundWaiterWorkspaceIds.has(directParentWorkspaceId)) {
      await markDirectParentResultDelivered();
      // The direct parent's in-flight tool result already carries this output.
      return;
    }

    const deliveryVersion = this.workspaceTurnTerminalAttentionGenerationId(record);
    const historyResult =
      await this.historyService.getHistoryFromLatestBoundary(directParentWorkspaceId);
    const alreadyDelivered =
      historyResult.success &&
      historyResult.data.some((message) => {
        if (message.role !== "user" || message.metadata?.synthetic !== true) {
          return false;
        }
        const content = message.parts
          .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        return parseTerminalSubagentExecutionVersion(content) === deliveryVersion;
      });

    const content = this.persistentChildContinuationResultContent(record, childEntry.workspace);
    if (!alreadyDelivered) {
      const message = createMuxMessage(
        record.status === "completed" ? createTaskReportMessageId() : createTaskFailureMessageId(),
        "user",
        content,
        { timestamp: Date.now(), synthetic: true, uiVisible: true }
      );
      const appendResult = await this.historyService.appendToHistory(
        directParentWorkspaceId,
        message
      );
      if (!appendResult.success) {
        log.error("Failed to append persistent child continuation result to direct parent", {
          directParentWorkspaceId,
          childWorkspaceId: record.workspaceId,
          handleId: record.handleId,
          error: appendResult.error,
        });
        return;
      }
      this.workspaceService.emitChatEvent(directParentWorkspaceId, { ...message, type: "message" });
    }
    await this.taskHost.enqueueTerminalAttention({
      ownerWorkspaceId: directParentWorkspaceId,
      sourceKind: "agent_task",
      sourceId: record.workspaceId,
      generationId: this.workspaceTurnTerminalAttentionGenerationId(record),
      terminalOutcome: terminalAttentionOutcome(record.status),
    });
    await markDirectParentResultDelivered();
  }

  /**
   * The direct parent's report row (or failure row) for a terminal continuation of `child`. The
   * terminal drain posts the same text again when that row is missing from the parent's history.
   */
  persistentChildContinuationResultContent(
    record: WorkspaceTurnTaskHandleRecord,
    child: WorkspaceConfigEntry
  ): string {
    const agentType = coerceNonEmptyString(child.agentType) ?? "agent";
    const deliveryVersion = this.workspaceTurnTerminalAttentionGenerationId(record);
    return record.status === "completed"
      ? formatCompletedContinuationReport(
          record,
          child,
          agentType,
          deliveryVersion,
          this.lateAfterByHandleId.get(record.handleId)
        )
      : formatSubagentFailureUserMessage({
          childWorkspaceId: record.workspaceId,
          agentType,
          executionVersion: deliveryVersion,
          executionId: record.handleId,
          errorType: isSupersededWorkspaceTurnInterrupt(record)
            ? "workspace_turn_superseded"
            : record.finalMessage?.metadata?.finishReason === "tool-calls"
              ? "workspace_turn_incomplete"
              : "workspace_turn_error",
          errorMessage: record.error ?? "Workspace turn failed",
        });
  }

  /**
   * Whether a terminal turn's result is owed to the child's direct parent: every settlement path
   * (normal settlement and history repair) asks this. A silent late turn owes nothing: its parent
   * hears of it only through the messages the child sends it with task_send_message
   * (WorkspaceTurnCreateArgs.silentLate).
   */
  private owesDirectParentDelivery(record: WorkspaceTurnTaskHandleRecord): boolean {
    return (
      this.workspaceTurnRequiresDirectParentDelivery(record) &&
      !this.silentLateHandleIds.has(record.handleId)
    );
  }

  /**
   * A settling turn whose result the child's direct parent must get: marks the delivery owed, so
   * deliverPersistentChildWorkspaceTurnResult (live or at startup recovery) delivers it, and
   * refreshes the child's patch artifact. A silent late turn owes no delivery.
   */
  private async markDirectParentDeliveryOwed(
    nextRecord: WorkspaceTurnTaskHandleRecord,
    current: WorkspaceTurnTaskHandleRecord,
    resettleStaleTerminal: boolean
  ): Promise<void> {
    if (!this.workspaceTurnRequiresDirectParentDelivery(nextRecord)) return;
    if (this.owesDirectParentDelivery(nextRecord)) {
      nextRecord.directParentResultDeliveryRequiredAt = getIsoNow();
      if (resettleStaleTerminal) {
        await this.deletePersistentChildWorkspaceTurnAttention(current);
        delete nextRecord.directParentResultDeliveredAt;
      }
    }
    if (nextRecord.status === "completed") {
      // Persistent exec children reuse one stable task ID. Refresh their artifact before the
      // continuation becomes inactive so task_remove cannot race the background format-patch.
      await this.taskHost.maybeStartPatchGenerationForReportedTask(nextRecord.workspaceId, {
        refreshForContinuation: true,
      });
    }
  }

  /**
   * Whether a turn's target runs in its owner's checkout, so its commits are already there and it
   * has no patch: it runs in a shared checkout (isolation "none", or a project directory, as a new
   * workspace on the local runtime is; runsInSharedCheckout) that is the owner's, since the target
   * is the owner's own (a turn's, with no parent, or its child). A grandchild with isolation "none"
   * runs in its parent's checkout instead.
   */
  workspaceTurnTargetSharesOwnerCheckout(workspaceId: string, ownerWorkspaceId: string): boolean {
    const target = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace;
    return (
      target != null &&
      (target.parentWorkspaceId == null || target.parentWorkspaceId === ownerWorkspaceId) &&
      runsInSharedCheckout(target)
    );
  }

  /**
   * Whether a turn's target has had no turn but the owner's one turn that created it, so the
   * target's patch in the owner's store (every commit since the base that turn recorded) is that
   * turn's alone. It counts the owner's records: the owner rule admits a turn on a parentless
   * target only when the owner's record of its creating turn exists, so another owner's turn never
   * runs there, and no record is ever pruned while its owner lives. A record file the store cannot
   * read, or a listing of the owner's records that fails, may hide another turn there, so either
   * fails the check closed. A target with a parent (a sub-agent a turn continued) has had its own
   * runs.
   */
  async workspaceTurnTargetHadOneTurn(
    workspaceId: string,
    ownerWorkspaceId: string
  ): Promise<boolean> {
    const target = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace;
    if (target?.parentWorkspaceId != null) return false;
    const turns = await this.taskHandleStore
      .scanWorkspaceTurns(ownerWorkspaceId)
      .catch((error: unknown) => {
        log.warn("Counting a turn target's turns failed; it hands back no patch", {
          ownerWorkspaceId,
          workspaceId,
          error: getErrorMessage(error),
        });
        return { records: [], complete: false };
      });
    return (
      turns.complete &&
      turns.records.filter((turn) => turn.workspaceId === workspaceId).length === 1
    );
  }

  /**
   * A completed turn on a target with no parent (one a workspace turn created) refreshes that
   * target's running patch in its owner's store, as a sub-agent's continuation refreshes its patch
   * in its parent's (markDirectParentDeliveryOwed). Called before the terminal record is written,
   * so a reader that sees the turn completed also sees the patch, pending or settled.
   */
  private async startOwnerPatchGeneration(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    if (record.status !== "completed") return;
    const target = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
    if (
      target == null ||
      target.workspace.parentWorkspaceId != null ||
      this.workspaceTurnTargetSharesOwnerCheckout(record.workspaceId, record.ownerWorkspaceId)
    ) {
      return;
    }
    await this.taskHost.maybeStartPatchGenerationForReportedTask(record.workspaceId, {
      refreshForContinuation: true,
      ownerWorkspaceId: record.ownerWorkspaceId,
      agentId: record.finalMessageRef?.agentId,
    });
  }

  /**
   * Each target whose patch a completed workspace turn keeps in its owner's store, once per owner
   * and target: startup recovery resumes a patch left pending. A sub-agent target's patch is its
   * parent's (its own recovery), and one on its owner's checkout has none. A target that is gone
   * stays, so its pending patch can fail.
   */
  async listCompletedTurnPatchTargets(): Promise<
    Array<{ ownerWorkspaceId: string; workspaceId: string; archived: boolean }>
  > {
    const cfg = this.config.loadConfigOrDefault();
    const records = await this.taskHandleStore.listAllWorkspaceTurns({ statuses: ["completed"] });
    const targets = new Map<
      string,
      { ownerWorkspaceId: string; workspaceId: string; archived: boolean }
    >();
    for (const record of records) {
      const target = findWorkspaceEntry(cfg, record.workspaceId)?.workspace;
      if (
        target?.parentWorkspaceId != null ||
        this.workspaceTurnTargetSharesOwnerCheckout(record.workspaceId, record.ownerWorkspaceId)
      ) {
        continue;
      }
      targets.set(`${record.ownerWorkspaceId}/${record.workspaceId}`, {
        ownerWorkspaceId: record.ownerWorkspaceId,
        workspaceId: record.workspaceId,
        archived: target != null && isWorkspaceArchived(target.archivedAt, target.unarchivedAt),
      });
    }
    return [...targets.values()];
  }

  /**
   * The key of the patch a task ID names in its owner's store. A workspace turn's patch is kept
   * under its target workspace, so the handle ID a turn's result shows applies as given, but only
   * when that patch is the turn's alone (workspaceTurnTargetHadOneTurn), as task_await hands it
   * back; else the handle names its target, whose ID applies the patch. Any other ID (and a handle
   * this owner does not own) names itself. So does a handle whose record cannot be read: as on
   * main, where an apply never reads it, no patch is kept under that ID, so the apply refuses.
   */
  async resolveWorkspaceTurnPatchKey(
    ownerWorkspaceId: string,
    taskId: string
  ): Promise<{ patchKey: string } | { sharedTargetWorkspaceId: string }> {
    if (!isWorkspaceTurnTaskId(taskId)) return { patchKey: taskId };
    const record = await this.taskHandleStore
      .getWorkspaceTurn(ownerWorkspaceId, taskId)
      .catch((error: unknown) => {
        log.warn("Reading a workspace turn handle to apply its patch failed", {
          ownerWorkspaceId,
          taskId,
          error: getErrorMessage(error),
        });
        return null;
      });
    if (record == null) return { patchKey: taskId };
    return (await this.workspaceTurnTargetHadOneTurn(record.workspaceId, ownerWorkspaceId))
      ? { patchKey: record.workspaceId }
      : { sharedTargetWorkspaceId: record.workspaceId };
  }

  private assertWorkspaceTurnSettlementCause(cause: WorkspaceTurnSettlementCause): void {
    assert(
      cause != null &&
        typeof cause.kind === "string" &&
        Object.hasOwn(WORKSPACE_TURN_SETTLEMENT_CAUSES, cause.kind),
      "Workspace turn settlement requires a recognized cause"
    );
    if (cause.kind === "manual-supersession") {
      assert(
        typeof cause.messageId === "string" && cause.messageId.trim().length > 0,
        "Manual supersession requires the superseding input messageId"
      );
    } else if (cause.kind === "uncorrelated-conservative-fallback") {
      assert(
        cause.reason === "history-read-failed" ||
          cause.reason === "missing-stream-end" ||
          cause.reason === "missing-turn-anchor" ||
          cause.reason === "invalid-manual-input-id",
        "Uncorrelated conservative fallback requires a recognized reason"
      );
    }
  }

  private async settleWorkspaceTurn(params: {
    cause: WorkspaceTurnSettlementCause;
    record: WorkspaceTurnTaskHandleRecord;
    next: WorkspaceTurnTaskHandleRecord;
    waiterSettlement:
      | { status: "completed"; result: WorkspaceTurnWaitResult }
      | { status: "error"; error: Error };
    /**
     * Allow replacing an already-settled interrupted/error record (never completed).
     * Only the strictly turn-correlated stream-end path may set this: a handle that
     * settled from a transient failure can self-heal when the child auto-retries the
     * same turn, and the correlated stream-end proves the turn's real outcome.
     */
    allowTerminalResettle?: boolean;
    /** Release startup exclusion after persistence, before cleanup can join pending sends. */
    releaseRecoveryLock?: () => Promise<void>;
    /**
     * Only the settlement that itself moved disposable ownership to a
     * successor (transferDisposableWorkspaceToSuccessor) may clear
     * disposableWorkspace. Every other settlement may hold a snapshot read
     * before a concurrent transfer flipped the bit on disk, so the
     * lock-reloaded record's ownership is merged back in by default — dropping
     * it would leak the disposable checkout with no owner left to clean it up.
     */
    disposableOwnershipTransferred?: boolean;
  }): Promise<void> {
    assert(
      params.next.handleId === params.record.handleId,
      "settleWorkspaceTurn requires stable handleId"
    );
    assert(
      params.next.workspaceId === params.record.workspaceId,
      "settleWorkspaceTurn requires stable workspaceId"
    );

    // The settlement lock persists the handle and its stable-child status mirror, then resolves
    // waiters. The terminal wake-up is enqueued AFTER release (no sendMessage/notifier work here).
    const settlementResult = await this.workspaceTurnSettlementLocks.withLock(
      params.record.handleId,
      async (): Promise<{
        pendingNotify:
          | {
              kind: "notify";
              resettled: boolean;
              staleAttentionRecord?: WorkspaceTurnTaskHandleRecord;
            }
          | { kind: "drain_pending" }
          | null;
        winningStatus: WorkspaceTurnTaskStatus;
        settledRecord?: WorkspaceTurnTaskHandleRecord;
        foregroundWaiterWorkspaceIds?: Set<string>;
      } | null> => {
        this.assertWorkspaceTurnSettlementCause(params.cause);
        const current = await this.taskHandleStore.getWorkspaceTurn(
          params.record.ownerWorkspaceId,
          params.record.handleId
        );
        if (current == null) {
          return null;
        }
        assert(
          current.workspaceId === params.record.workspaceId,
          "settleWorkspaceTurn requires current record to match workspaceId"
        );

        // A completed record is immutable; a self-heal-eligible settled record (transient
        // error / stale restart interrupt — never an explicit user interrupt) may be
        // corrected once by an explicitly allowed resettle, but only when the new settlement
        // actually changes the outcome (duplicate stream-end replays must stay idempotent).
        const resettleStaleTerminal =
          params.allowTerminalResettle === true &&
          (!this.isIntermediateToolStop(params.next.finalMessage?.metadata) ||
            (current.status === params.record.status &&
              current.messageId === params.record.messageId &&
              current.updatedAt === params.record.updatedAt)) &&
          this.isTerminalWorkspaceTurnStatus(current.status) &&
          current.status !== "completed" &&
          isSelfHealEligibleSettledWorkspaceTurn(current) &&
          (params.next.status !== current.status || params.next.messageId !== current.messageId);
        if (this.isTerminalWorkspaceTurnStatus(current.status) && !resettleStaleTerminal) {
          const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(params.record.workspaceId);
          if (
            active?.handleId === params.record.handleId &&
            active.ownerWorkspaceId === params.record.ownerWorkspaceId
          ) {
            this.activeWorkspaceTurnHandleByWorkspaceId.delete(params.record.workspaceId);
          }
          this.settleWorkspaceTurnWaiters(
            current.handleId,
            current.status === "completed"
              ? { status: "completed", result: this.buildWorkspaceTurnWaitResult(current) }
              : {
                  status: "error",
                  error: new Error(
                    current.error ??
                      (current.status === "interrupted"
                        ? "Workspace turn interrupted"
                        : "Workspace turn failed")
                  ),
                }
          );
          try {
            await this.updateAgentTaskExecutionState(
              current.workspaceId,
              current.handleId,
              current.status
            );
          } finally {
            // Another backend's settlement won and could not release this backend's lock (#4446).
            // Released only after the mirror publishes (#4801, see deferTurnOwnerLockRelease).
            await this.releaseTurnOwnerLock(current.handleId);
          }
          this.taskHost.markTaskForegroundRelevant(current.handleId);
          return { pendingNotify: null, winningStatus: current.status };
        }

        // Decide the terminal wake-up using persisted policy + the restart-safe dedupe marker.
        // A resettle corrects a previously reported outcome, so it re-arms the wake-up even if
        // the stale settlement was already notified/consumed. Owner-follow-up supersedes settle
        // quietly (a pure function of the settled record, so startup recovery agrees); a later
        // self-heal resettle to completed is non-suppressed and re-arms the corrected wake.
        const policy = resolveBackgroundWorkAttentionPolicy(current.attentionPolicy);
        // A silent late turn settles quietly too: its end tells its owner (the child's parent)
        // nothing, neither a wake nor a report row. Only the messages the child sent its creator
        // with task_send_message reached the parent.
        const suppressedQuietSettlement =
          workspaceTurnTerminalAttentionSuppressed(params.next) ||
          this.silentLateHandleIds.has(params.record.handleId);
        const shouldNotify =
          policy === "notify_on_terminal" &&
          (current.terminalAttentionNotifiedAt == null || resettleStaleTerminal) &&
          !suppressedQuietSettlement;
        // A stale pending wake enqueued by the superseded settlement (error or
        // generic supersede) must not outlive a quiet resettle: the terminal
        // attention drain does not generation-check workspace-turn
        // notifications, so delete the prior generation here just as the
        // corrected-notification path does for non-suppressed resettles. Safe
        // under this settlement lock, which direct-parent consumption shares.
        if (resettleStaleTerminal && suppressedQuietSettlement) {
          await this.deleteWorkspaceTurnTerminalAttention(current);
          // When the direct parent is the owner, the quiet flavor also skips
          // the direct-parent envelope, so the requiresDirectParentDelivery
          // block below never runs for it — the stale direct-parent generation
          // enqueued by the superseded settlement must be invalidated here
          // too, or the parent retains and wakes on the corrected-away
          // failure. (Idempotent with the non-skip resettle path's delete.)
          await this.deletePersistentChildWorkspaceTurnAttention(current);
        }

        const nextRecord = { ...params.next };
        if (
          current.disposableWorkspace &&
          !nextRecord.disposableWorkspace &&
          params.disposableOwnershipTransferred !== true
        ) {
          // See disposableOwnershipTransferred: a transfer that landed while
          // this settlement's snapshot was waiting on the lock is
          // authoritative for ownership.
          nextRecord.disposableWorkspace = true;
        }
        if (resettleStaleTerminal) {
          log.debug("Workspace turn resettled from stale terminal status", {
            handleId: current.handleId,
            workspaceId: current.workspaceId,
            staleStatus: current.status,
            nextStatus: nextRecord.status,
          });
          delete nextRecord.terminalAttentionNotifiedAt;
        }
        if (suppressedQuietSettlement) {
          // Downgrade-compatible suppression marker (upgrade↔downgrade rule):
          // older builds' startup recovery knows only terminalAttentionNotifiedAt,
          // not the quiet error prefix, and would otherwise resurrect exactly
          // the wake this flavor suppresses. Nothing was actually delivered —
          // on this build the pure suppression predicate governs the
          // settle/recovery/drain paths, and a self-heal resettle deletes the
          // marker above to re-arm the corrected wake. A silent late turn's silence lives only
          // in memory, so for it this marker is what keeps startup recovery quiet.
          nextRecord.terminalAttentionNotifiedAt ??= getIsoNow();
        }
        await this.markDirectParentDeliveryOwed(nextRecord, current, resettleStaleTerminal);
        await this.startOwnerPatchGeneration(nextRecord);
        await using _publishing = this.deferTurnOwnerLockRelease(nextRecord.handleId);
        await this.taskHandleStore.upsertWorkspaceTurn(nextRecord);
        await this.updateAgentTaskExecutionState(
          nextRecord.workspaceId,
          nextRecord.handleId,
          nextRecord.status
        );
        const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(params.record.workspaceId);
        if (
          active?.handleId === params.record.handleId &&
          active.ownerWorkspaceId === params.record.ownerWorkspaceId
        ) {
          this.activeWorkspaceTurnHandleByWorkspaceId.delete(params.record.workspaceId);
        }
        await params.releaseRecoveryLock?.();
        const foregroundWaiterWorkspaceIds = this.settleWorkspaceTurnWaiters(
          params.record.handleId,
          params.waiterSettlement
        );
        const ownerHadForegroundWaiter = foregroundWaiterWorkspaceIds.has(
          params.record.ownerWorkspaceId
        );
        this.taskHost.markTaskForegroundRelevant(params.record.handleId);
        // See SETTLED_INSIDE_TARGET_SEND: such a settlement removes the target after the lock.
        if (!SETTLED_INSIDE_TARGET_SEND.has(params.cause.kind)) {
          await this.cleanupDisposableWorkspaceTurn(nextRecord);
        }
        this.taskHost.scheduleMaybeStartQueuedTasks();

        // Suppress the owner-scoped wake only when the owner itself received this terminal result.
        // Another workspace (for example the persistent child's direct parent) can await the same
        // handle without consuming the continuation owner's notification.
        if (ownerHadForegroundWaiter) {
          return {
            pendingNotify: { kind: "drain_pending" },
            winningStatus: nextRecord.status,
            settledRecord: nextRecord,
            foregroundWaiterWorkspaceIds,
          };
        }
        if (!shouldNotify) {
          return {
            pendingNotify: null,
            winningStatus: nextRecord.status,
            settledRecord: nextRecord,
            foregroundWaiterWorkspaceIds,
          };
        }
        return {
          pendingNotify: {
            kind: "notify",
            resettled: resettleStaleTerminal,
            ...(resettleStaleTerminal ? { staleAttentionRecord: current } : {}),
          },
          winningStatus: nextRecord.status,
          settledRecord: nextRecord,
          foregroundWaiterWorkspaceIds,
        };
      }
    );

    if (settlementResult == null) {
      return;
    }
    const {
      pendingNotify,
      settledRecord,
      foregroundWaiterWorkspaceIds = new Set<string>(),
    } = settlementResult;
    try {
      if (settledRecord != null) {
        await this.deliverPersistentChildWorkspaceTurnResult(
          settledRecord,
          foregroundWaiterWorkspaceIds
        );
      }
      if (pendingNotify == null) {
        return;
      }
      if (pendingNotify.kind === "drain_pending") {
        this.taskHost.scheduleTerminalAttentionDrain(params.record.ownerWorkspaceId);
        return;
      }

      // Enqueue the terminal wake-up outside the lock. The persisted notification is the restart-safe
      // record of intent; only after it is accepted do we set terminalAttentionNotifiedAt on the
      // handle so a duplicate settlement / stale recovery cannot double-wake.
      if (pendingNotify.resettled) {
        const shouldEnqueueCorrectedAttention =
          settledRecord != null &&
          (await this.workspaceTurnSettlementLocks.withLock(params.record.handleId, async () => {
            const current = await this.taskHandleStore.getWorkspaceTurn(
              params.record.ownerWorkspaceId,
              params.record.handleId
            );
            if (
              current == null ||
              current.status !== settledRecord.status ||
              current.updatedAt !== settledRecord.updatedAt ||
              current.terminalAttentionNotifiedAt != null
            ) {
              return false;
            }
            // Delete the stale generation while holding the same lock used by direct-parent
            // consumption. If consumption wins next, it installs a delivered tombstone before this
            // method's enqueueIfAbsent; if it already won, the marker above prevents this deletion.
            if (pendingNotify.staleAttentionRecord != null) {
              await this.deleteWorkspaceTurnTerminalAttention(pendingNotify.staleAttentionRecord);
            }
            return true;
          }));
        if (!shouldEnqueueCorrectedAttention) {
          return;
        }
      }
      await this.taskHost.enqueueTerminalAttention({
        ownerWorkspaceId: params.record.ownerWorkspaceId,
        sourceKind: "workspace_turn",
        terminalOutcome: terminalAttentionOutcome(settlementResult.winningStatus),
        sourceId: params.record.handleId,
        ...(settledRecord != null
          ? { generationId: this.workspaceTurnTerminalAttentionGenerationId(settledRecord) }
          : {}),
      });
      await this.workspaceTurnSettlementLocks.withLock(params.record.handleId, async () => {
        const terminal = await this.taskHandleStore.getWorkspaceTurn(
          params.record.ownerWorkspaceId,
          params.record.handleId
        );
        if (
          terminal != null &&
          (settledRecord == null ||
            (terminal.status === settledRecord.status &&
              terminal.updatedAt === settledRecord.updatedAt)) &&
          terminal.terminalAttentionNotifiedAt == null
        ) {
          await this.taskHandleStore.upsertWorkspaceTurn({
            ...terminal,
            terminalAttentionNotifiedAt: getIsoNow(),
          });
        }
      });
    } finally {
      // Register after lock release even when notification bookkeeping throws. The service
      // owns the original job independently; cleanup rechecks live successor ownership.
      if (SETTLED_INSIDE_TARGET_SEND.has(params.cause.kind) && settledRecord?.disposableWorkspace) {
        this.workspaceService.deferWorkspaceCleanup(() =>
          this.cleanupDisposableWorkspaceTurn(settledRecord)
        );
      }
    }
  }

  async waitForWorkspaceTurn(
    handleId: string,
    options: {
      timeoutMs?: number;
      abortSignal?: AbortSignal;
      requestingWorkspaceId: string;
      ownerWorkspaceId?: string;
      backgroundOnMessageQueued?: boolean;
    }
  ): Promise<WorkspaceTurnWaitResult> {
    assert(handleId.length > 0, "waitForWorkspaceTurn: handleId must be non-empty");
    assert(
      options.requestingWorkspaceId.length > 0,
      "waitForWorkspaceTurn: requestingWorkspaceId must be non-empty"
    );
    const timeoutMs = options.timeoutMs ?? 120_000;
    assert(Number.isFinite(timeoutMs) && timeoutMs > 0, "waitForWorkspaceTurn: timeoutMs invalid");
    const ownerWorkspaceId = options.ownerWorkspaceId ?? options.requestingWorkspaceId;
    assert(ownerWorkspaceId.length > 0, "waitForWorkspaceTurn: ownerWorkspaceId must be non-empty");

    this.taskHost.markTaskForegroundRelevant(handleId);

    return await new Promise<WorkspaceTurnWaitResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: (() => void) | null = null;
      let stopBlockingRequester: (() => void) | null = this.taskHost.startForegroundAwait(
        options.requestingWorkspaceId
      );
      // A requester waiting in the foreground holds no slot, which a call waiting for one can take.
      this.taskHost.scheduleMaybeStartQueuedTasks();
      const shouldBackgroundOnQueuedMessage = options.backgroundOnMessageQueued ?? true;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (abortListener) {
          options.abortSignal?.removeEventListener("abort", abortListener);
          abortListener = null;
        }
        if (waiterEntry.backgroundOnMessageQueued && waiterEntry.requestingWorkspaceId) {
          this.taskHost.unregisterBackgroundableForegroundWaiter(
            waiterEntry.requestingWorkspaceId,
            waiterEntry
          );
        }
        const waiters = this.pendingWorkspaceTurnWaitersByHandleId.get(handleId) ?? [];
        const nextWaiters = waiters.filter((waiter) => waiter !== waiterEntry);
        if (nextWaiters.length === 0) {
          this.pendingWorkspaceTurnWaitersByHandleId.delete(handleId);
        } else {
          this.pendingWorkspaceTurnWaitersByHandleId.set(handleId, nextWaiters);
        }
        if (stopBlockingRequester) {
          try {
            stopBlockingRequester();
          } finally {
            stopBlockingRequester = null;
          }
        }
      };
      const waiterEntry: WorkspaceTurnWaiter = {
        taskId: handleId,
        handleId,
        requestingWorkspaceId: options.requestingWorkspaceId,
        backgroundOnMessageQueued: shouldBackgroundOnQueuedMessage,
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        cleanup,
      };

      const waiters = this.pendingWorkspaceTurnWaitersByHandleId.get(handleId) ?? [];
      waiters.push(waiterEntry);
      this.pendingWorkspaceTurnWaitersByHandleId.set(handleId, waiters);
      if (shouldBackgroundOnQueuedMessage) {
        this.taskHost.registerBackgroundableForegroundWaiter(
          options.requestingWorkspaceId,
          waiterEntry
        );
      }

      if (options.abortSignal?.aborted) {
        waiterEntry.reject(new Error("Interrupted"));
        return;
      }
      abortListener = () => waiterEntry.reject(new Error("Interrupted"));
      options.abortSignal?.addEventListener("abort", abortListener, { once: true });
      timer = setTimeout(
        () => waiterEntry.reject(new Error("Timed out waiting for workspace turn")),
        timeoutMs
      );

      this.taskHost.backgroundForegroundWaitIfQueued(
        shouldBackgroundOnQueuedMessage,
        options.requestingWorkspaceId
      );

      void (async () => {
        const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
        if (settled) return;
        if (record == null) {
          waiterEntry.reject(new Error("Workspace turn not found or out of scope"));
          return;
        }
        if (record.status === "completed") {
          waiterEntry.resolve(this.buildWorkspaceTurnWaitResult(record));
          return;
        }
        if (record.status === "error") {
          waiterEntry.reject(new Error(record.error ?? "Workspace turn failed"));
          return;
        }
        if (record.status === "interrupted") {
          // Preserve the persisted reason like the live settlement path does:
          // a handle that settled quietly before this waiter's initial read
          // must still surface the successor handle id to the awaiting caller.
          waiterEntry.reject(new Error(record.error ?? "Workspace turn interrupted"));
        }
      })().catch((error: unknown) => {
        waiterEntry.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async normalizeWorkspaceTurnRecord(
    record: WorkspaceTurnTaskHandleRecord,
    options: {
      /**
       * Also reconcile settled interrupted/error records against the child's durable
       * history (one history read per record). Enabled for single-handle snapshot reads
       * (task_await) but not for list paths, which would pay that read for every
       * historical terminal handle on each call.
       */
      repairSettledTurnsFromHistory?: boolean;
      /** Direct parent whose task_await will return this snapshot, if any. */
      consumingWorkspaceId?: string;
    } = {}
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    assert(record.ownerWorkspaceId.length > 0, "normalizeWorkspaceTurnRecord requires owner id");
    assert(record.handleId.length > 0, "normalizeWorkspaceTurnRecord requires handle id");

    // Older recovery skipped deferred stream-end history and could mark a completed workspace turn
    // interrupted. Re-check the durable child history anywhere handles are observed so task_list and
    // task_await agree on the self-healed terminal status.
    if (
      record.status === "interrupted" &&
      record.error === WORKSPACE_TURN_STALE_RESTART_ERROR &&
      (record.deferredMessageIds?.length ?? 0) > 0
    ) {
      const recovered = await this.recoverTerminalWorkspaceTurnFromHistory(record);
      if (recovered != null) {
        // Before the record, as in settleWorkspaceTurn: a reader that sees it completed sees its patch.
        await this.startOwnerPatchGeneration(recovered);
        await this.taskHandleStore.upsertWorkspaceTurn(recovered);
        await this.cleanupDisposableWorkspaceTurn(recovered);
        const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId);
        if (
          active?.handleId === record.handleId &&
          active.ownerWorkspaceId === record.ownerWorkspaceId
        ) {
          this.activeWorkspaceTurnHandleByWorkspaceId.delete(record.workspaceId);
        }
        return await this.taskHandleStore.getWorkspaceTurn(
          record.ownerWorkspaceId,
          record.handleId
        );
      }
    }

    if (
      isActiveWorkspaceTurnTaskStatus(record.status) &&
      !(await this.isLiveWorkspaceTurn(record))
    ) {
      await this.settleStaleWorkspaceTurn(record);
      return await this.taskHandleStore.getWorkspaceTurn(record.ownerWorkspaceId, record.handleId);
    }

    if (
      (record.status === "interrupted" || record.status === "error") &&
      isSelfHealEligibleSettledWorkspaceTurn(record)
    ) {
      return await this.reconcileSettledWorkspaceTurn(record, {
        repairFromHistory: options.repairSettledTurnsFromHistory === true,
        consumingWorkspaceId: options.consumingWorkspaceId,
      });
    }

    return record;
  }

  /**
   * Settled interrupted/error handles can go stale: a stream error or restart can settle
   * the handle even though the child workspace self-heals by auto-retrying the same turn
   * (retries replay the turn's synthetic prompt, so their output still correlates via
   * muxMetadata). Reconcile against the child's live state at read time so task_await and
   * task_list report reality instead of the stale settlement.
   */
  private async reconcileSettledWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord,
    options: { repairFromHistory: boolean; consumingWorkspaceId?: string }
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    assert(
      record.status === "interrupted" || record.status === "error",
      "reconcileSettledWorkspaceTurn requires a settled interrupted/error record"
    );
    // Lazily computed and cached: whether the child still has active descendant/workflow/
    // nested-turn work. A settled record cannot accumulate deferredMessageIds (the deferral
    // path skips inactive handles), so the repair/deferred decisions below must consult
    // these blockers — otherwise a retried turn could be reported completed while its
    // background work is still running.
    let blockersActive: boolean | null = null;
    const deferredBlockersActive = async (): Promise<boolean> => {
      blockersActive ??= await this.hasActiveWorkspaceTurnDeferredBlockers(record);
      return blockersActive;
    };
    // Evidence the turn is still live. All checks are in-memory so historical terminal
    // handles stay cheap on list/blocker-scan paths (no history reads). Queued/preparing
    // turns are deliberately excluded: ordinary queued manual input is not yet in history,
    // so it would defeat the newest-correlated-prompt guard below and revive unrelated
    // work. The synthetic background-await continuation between retry streams is instead
    // covered by the descendant hint — it is only queued while such blockers are active.
    const turnLive =
      this.aiService.isStreaming(record.workspaceId) ||
      this.workspaceService.hasPendingAutoRetry(record.workspaceId) ||
      this.taskHost.hasActiveDescendantAgentTasks(
        this.config.loadConfigOrDefault(),
        record.workspaceId
      );
    if (!turnLive && !options.repairFromHistory) {
      return record;
    }

    const historyResult = await this.historyService.getHistoryFromLatestBoundary(
      record.workspaceId
    );
    if (!historyResult.success) {
      return record;
    }
    // Auto-retry replays the newest accepted user message, so live child activity belongs
    // to this turn only while its prompt is still that newest message. Any newer user
    // message disables the revive — but only the revive: a correlated final assistant
    // message older than that unrelated prompt still proves the turn completed, so the
    // durable-history repair scan must continue past it.
    let reviveAllowed = turnLive;
    for (const message of historyResult.data.toReversed()) {
      if (
        this.isDeferredWorkspaceTurnMessage(record, message.id) &&
        (await deferredBlockersActive())
      ) {
        continue;
      }
      const event = this.buildWorkspaceTurnStreamEndEventFromHistory(record, message);
      if (event != null) {
        // The turn produced a correlated final assistant message after settlement, so the
        // child self-healed. While its background work is still running, revive the handle
        // with the final recorded as deferred: the parent stays blocked, and the standard
        // deferred-recovery machinery settles the true outcome once blockers finish.
        if (reviveAllowed && (await deferredBlockersActive())) {
          return await this.reviveRetryingWorkspaceTurn(record, {
            deferredMessageIds: [event.messageId],
          });
        }
        const recovered = await this.repairFromHistoryEnding(record, event, {
          // Explicit stop causes survive recovery. Without one, preserve only the same final's
          // existing supersession; later unrelated history cannot prove a queue stop.
          supersedeEvidence:
            event.metadata.stopCause != null
              ? this.getQueueCutSupersedeEvidence(event, record, {
                  activeStream: undefined,
                  cutter: undefined,
                  hasPendingQueuedOrPreparingTurn: false,
                })
              : isSupersededWorkspaceTurnInterrupt(record) &&
                  event.messageId === record.messageId &&
                  record.error != null
                ? { kind: "preserved", error: record.error }
                : null,
        });
        if (
          !options.repairFromHistory ||
          (recovered.status === record.status && recovered.messageId === record.messageId)
        ) {
          return record;
        }
        if (await deferredBlockersActive()) {
          return record;
        }
        return await this.persistRepairedSettledWorkspaceTurn(record, recovered, {
          consumingWorkspaceId: options.consumingWorkspaceId,
        });
      }
      // Model-hidden user rows (plan-review snapshot/resolve/reopen records) are UI state, not
      // prompts: they must not read as a newer, superseding prompt that disables revival.
      if (
        message.role !== "user" ||
        isModelHiddenMessage(message) ||
        isContextBudgetWarningMessage(message)
      ) {
        continue;
      }
      const metadata = this.getWorkspaceTurnMetadataFromValue(message.metadata?.muxMetadata);
      const correlatedPrompt =
        metadata != null &&
        metadata.taskHandleId === record.handleId &&
        metadata.ownerWorkspaceId === record.ownerWorkspaceId &&
        metadata.turnId === record.turnId;
      if (correlatedPrompt) {
        if (reviveAllowed) {
          return await this.reviveRetryingWorkspaceTurn(record);
        }
        // A correlated final must be newer than the prompt; nothing older can repair.
        return record;
      }
      reviveAllowed = false;
      if (!options.repairFromHistory) {
        return record;
      }
    }
    return record;
  }

  /**
   * Record that a terminal snapshot is being returned directly to the persistent child's parent.
   * Caller must hold workspaceTurnSettlementLocks for the handle so post-settlement delivery cannot
   * append the same outcome between this marker write and the consuming task_await snapshot.
   */
  private async markDirectParentWorkspaceTurnResultConsumedUnlocked(
    record: WorkspaceTurnTaskHandleRecord | null,
    consumingWorkspaceId: string | undefined
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    if (
      record == null ||
      consumingWorkspaceId == null ||
      record.directParentResultDeliveryRequiredAt == null ||
      !this.workspaceTurnRequiresDirectParentDelivery(record)
    ) {
      return record;
    }

    const childEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
    if (childEntry?.workspace.parentWorkspaceId !== consumingWorkspaceId) {
      return record;
    }

    const consumed = {
      ...record,
      directParentResultDeliveredAt: record.directParentResultDeliveredAt ?? getIsoNow(),
    };
    if (
      consumingWorkspaceId === record.ownerWorkspaceId &&
      resolveBackgroundWorkAttentionPolicy(record.attentionPolicy) === "notify_on_terminal"
    ) {
      return await this.markWorkspaceTurnTerminalAttentionConsumedUnlocked(consumed);
    }
    await this.taskHandleStore.upsertWorkspaceTurn(consumed);
    return consumed;
  }

  private async persistRepairedSettledWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord,
    recovered: WorkspaceTurnTaskHandleRecord,
    options: { consumingWorkspaceId?: string } = {}
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const next = await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        record.handleId
      );
      // A concurrent settlement/repair wins; only replace the exact record we reconciled.
      // Comparing updatedAt (not just status) matters: a concurrent settlement can produce
      // a NEWER record with the same status that must not be clobbered by our stale read.
      if (
        current == null ||
        current.status !== record.status ||
        current.updatedAt !== record.updatedAt
      ) {
        // If this direct parent's task_await will return that concurrent terminal winner,
        // consume it here so its post-lock delivery cannot append the same outcome too.
        return await this.markDirectParentWorkspaceTurnResultConsumedUnlocked(
          current,
          options.consumingWorkspaceId
        );
      }
      if (this.owesDirectParentDelivery(recovered)) {
        await this.deletePersistentChildWorkspaceTurnAttention(current);
        recovered.directParentResultDeliveryRequiredAt = getIsoNow();
        const childEntry = findWorkspaceEntry(
          this.config.loadConfigOrDefault(),
          recovered.workspaceId
        );
        if (childEntry?.workspace.parentWorkspaceId === options.consumingWorkspaceId) {
          // History repair discovered the corrected result for this direct parent's task_await.
          // Mark that corrected generation consumed before post-lock replay can append it too.
          recovered.directParentResultDeliveredAt = getIsoNow();
        } else {
          delete recovered.directParentResultDeliveredAt;
        }
      }
      if (
        recovered.status === "completed" &&
        this.workspaceTurnRequiresDirectParentDelivery(recovered)
      ) {
        // History repair can be the only terminal path after a crash/restart. Refresh the stable
        // child's patch before persisting the recovered inactive handle, matching normal settlement.
        await this.taskHost.maybeStartPatchGenerationForReportedTask(recovered.workspaceId, {
          refreshForContinuation: true,
        });
      }
      await this.startOwnerPatchGeneration(recovered);
      log.debug("Workspace turn repaired from self-healed child history", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        staleStatus: record.status,
        nextStatus: recovered.status,
      });
      await this.taskHandleStore.upsertWorkspaceTurn(recovered);
      return recovered;
    });
    if (next === recovered) {
      await this.deliverPersistentChildWorkspaceTurnResult(recovered, new Set());
      await this.cleanupDisposableWorkspaceTurn(recovered);
      const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId);
      if (
        active?.handleId === record.handleId &&
        active.ownerWorkspaceId === record.ownerWorkspaceId
      ) {
        this.activeWorkspaceTurnHandleByWorkspaceId.delete(record.workspaceId);
      }
    }
    return next;
  }

  /**
   * Retire a settled outcome that `next` replaces (a revive, or a Stop of a turn that restart
   * recovery settled): its error, its delivery markers and its stored notifications. Its next
   * terminal transition is a new outcome, and no drain delivers the old one. The notification
   * tombstone must go too: enqueueIfAbsent would otherwise treat the stale settlement's delivered
   * wake-up as "already notified" and swallow the new one.
   */
  private async retireSettledOutcome(
    settled: WorkspaceTurnTaskHandleRecord,
    next: WorkspaceTurnTaskHandleRecord
  ): Promise<void> {
    retireSettledOutcomeFields(next);
    await this.deleteSettledOutcomeWakes(settled);
  }

  /**
   * After a Stop's record replaced a restart recovery outcome: that outcome's stored wake, so it
   * does not wake the owner. Only once the record is written, so a failed write keeps the outcome
   * and its wake together. Best effort: the Stop is already written and must still stop the turn.
   */
  private async deleteReplacedRestartWakes(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    if (record.status !== "interrupted") return;
    try {
      await this.deleteSettledOutcomeWakes(record);
    } catch (error: unknown) {
      log.warn("interruptWorkspaceTurn: could not delete the restart outcome's wake", {
        handleId: record.handleId,
        error: getErrorMessage(error),
      });
    }
  }

  /** The stored notifications of a settled outcome (see retireSettledOutcome). */
  private async deleteSettledOutcomeWakes(settled: WorkspaceTurnTaskHandleRecord): Promise<void> {
    await this.deleteWorkspaceTurnTerminalAttention(settled);
    await this.deletePersistentChildWorkspaceTurnAttention(settled);
  }

  private async reviveRetryingWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord,
    options: { deferredMessageIds?: string[] } = {}
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    return await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        record.handleId
      );
      // A concurrent transition wins; only revive the exact record we reconciled against.
      // Comparing updatedAt (not just status) matters: the live retry itself can fail and
      // settle a NEWER record with the same status (e.g. error → error) between our read
      // and this lock — reviving that fresh terminal failure would strand task_await.
      if (
        current == null ||
        current.status !== record.status ||
        current.updatedAt !== record.updatedAt
      ) {
        return current;
      }
      // Another turn already owns the child workspace; the activity is not this turn's retry.
      const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId);
      if (
        active != null &&
        (active.handleId !== record.handleId || active.ownerWorkspaceId !== record.ownerWorkspaceId)
      ) {
        return current;
      }
      const next: WorkspaceTurnTaskHandleRecord = {
        ...current,
        status: "running",
        updatedAt: getIsoNow(),
        // An already-observed correlated final (blocked on child background work) rides
        // along as deferred so standard deferred recovery settles it once blockers finish.
        ...(options.deferredMessageIds != null
          ? { deferredMessageIds: options.deferredMessageIds }
          : {}),
      };
      // The settlement released the live-owner lock; the revived turn is this backend's again.
      // Take it before any durable mutation: a live backend that holds it owns the handle.
      const lockHeldBefore = this.turnOwnerLocks.has(record.handleId);
      if ((await this.acquireTurnOwnerLock(record.handleId)) !== "held") return current;
      // Re-admission can fail if another child now controls this desktop. Do not revive the
      // handle, erase terminal attention, or register it live until its durable mirror reserves it.
      const taskEntry = findWorkspaceEntry(this.config.loadConfigOrDefault(), record.workspaceId);
      if (mirrorsTurnExecution(taskEntry?.workspace)) {
        const claimed = await this.desktopInputCoordinator.withAdmission(record.workspaceId, () =>
          this.persistAgentTaskExecutionState(record.workspaceId, record.handleId, "running", true)
        );
        if (!claimed) {
          if (!lockHeldBefore) await this.releaseTurnOwnerLock(record.handleId);
          return current;
        }
      }
      await this.retireSettledOutcome(current, next);
      await this.taskHandleStore.upsertWorkspaceTurn(next);
      // Re-register so stream-end/abort/error settlement paths own the handle again. The
      // revived turn is a retry of an already-admitted turn, so the registration is accepted.
      this.activeWorkspaceTurnHandleByWorkspaceId.set(record.workspaceId, {
        handleId: record.handleId,
        ownerWorkspaceId: record.ownerWorkspaceId,
        accepted: true,
        createdAt: record.createdAt,
      });
      log.debug("Workspace turn revived: child is retrying the same turn", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        staleStatus: record.status,
      });
      return next;
    });
  }

  async getWorkspaceTurnSnapshot(
    ownerWorkspaceId: string,
    handleId: string,
    options: { consumingWorkspaceId?: string } = {}
  ): Promise<WorkspaceTurnSnapshot | null> {
    if (!isWorkspaceTurnTaskId(handleId)) {
      return null;
    }
    const record = await this.workspaceTurnSettlementLocks.withLock(handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
      // A terminal task_await by the direct parent owns this result. Persist that fact while
      // holding the same lock as continuation delivery, before returning the snapshot, so a
      // late await cannot race the post-settlement history append and receive the output twice.
      return await this.markDirectParentWorkspaceTurnResultConsumedUnlocked(
        current,
        options.consumingWorkspaceId
      );
    });
    if (record == null) {
      return null;
    }
    // Snapshot reads back task_await, which must report the child's live state even when
    // a stale settlement (interrupted/error) was later corrected by a self-healed retry.
    const normalized = await this.normalizeWorkspaceTurnRecord(record, {
      repairSettledTurnsFromHistory: true,
      consumingWorkspaceId: options.consumingWorkspaceId,
    });
    return normalized != null
      ? { ...normalized, ...this.lateAfterFields(normalized.handleId) }
      : null;
  }

  async listWorkspaceTurnTasks(
    ownerWorkspaceId: string,
    options: { statuses?: readonly WorkspaceTurnTaskStatus[] } = {}
  ): Promise<WorkspaceTurnTaskHandleRecord[]> {
    const records = await this.taskHandleStore.listWorkspaceTurns(ownerWorkspaceId);
    const statuses = options.statuses != null ? new Set(options.statuses) : null;
    const result: WorkspaceTurnTaskHandleRecord[] = [];
    for (const record of records) {
      const latest = await this.normalizeWorkspaceTurnRecord(record);
      if (latest != null && (statuses == null || statuses.has(latest.status))) {
        result.push(latest);
      }
    }
    return result;
  }

  async interruptWorkspaceTurn(
    ownerWorkspaceId: string,
    handleId: string,
    options?: {
      /** Task-tree stops drain once after the complete batch, not once per handle. */
      scheduleQueueDrain?: boolean;
      /**
       * Skip the disposable-workspace removal that normally follows interruption. The archive
       * lifecycle path sets this: it interrupts turns in order to ARCHIVE (retain) the target,
       * so the default cleanup would irreversibly delete the checkout out from under the
       * subsequent archive call.
       */
      suppressDisposableCleanup?: boolean;
      /**
       * Runs once this call persisted the interrupt, before the stream stop and the disposable
       * cleanup, which may not settle: what must hold once the record reads interrupted (a
       * suppressed wake) holds even when the stop never returns.
       */
      afterInterruptPersisted?: (record: WorkspaceTurnTaskHandleRecord) => Promise<void>;
    }
  ): Promise<Result<WorkspaceTurnInterruptResult, string>> {
    let workspaceId: string | undefined;
    let shouldClearQueuedPrompt = false;
    let shouldStopStream = false;
    let interruptedRecord: WorkspaceTurnTaskHandleRecord | undefined;
    let releaseStopLatch: (() => void) | undefined;

    try {
      const result = await this.workspaceTurnSettlementLocks.withLock(handleId, async () => {
        // Keep explicit stop's latch/mirror ordering in this lock, not the central helper.
        this.assertWorkspaceTurnSettlementCause({ kind: "explicit-interrupt" });
        await using _publishing = this.deferTurnOwnerLockRelease(handleId);
        // #5362: read and write the handle under its publication lock, which the owner's
        // acceptance also takes, so neither overwrites a record the other wrote after its read.
        const published = await this.taskHandleStore.withWorkspaceTurnPublicationLock(
          handleId,
          async (
            lock
          ): Promise<
            Result<{ workspaceId: string; next?: WorkspaceTurnTaskHandleRecord }, string>
          > => {
            const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
            if (record == null) {
              return Err("Workspace turn not found or out of scope");
            }
            const settled = settledInterruptResult(record);
            if (settled != null) return settled;

            // F4: latch before the write, inside the lock, so an owner send at its final
            // admission gate is refused until the record reads `interrupted` and stale after;
            // latching after the lock's release let it be accepted as a continuation of the
            // interrupted turn. The level latch stays held through stopStream (the method-level
            // finally releases it): ROOT targets have no task status to refuse on, so a send
            // admitted during the wind-down would queue behind the dying stream and auto-dispatch
            // when it ends, defeating the stop.
            releaseStopLatch = await this.latchUnlessSuperseded(record);
            if (releaseStopLatch == null) return Ok({ workspaceId: record.workspaceId });

            workspaceId = record.workspaceId;
            shouldClearQueuedPrompt =
              record.status === "queued" &&
              this.workspaceService.hasQueuedWorkspaceTurn(record.workspaceId, record.handleId);
            shouldStopStream = record.status !== "queued";

            const next: WorkspaceTurnTaskHandleRecord = {
              ...record,
              status: "interrupted",
              updatedAt: getIsoNow(),
            };
            // An explicit Stop's record carries no error (isWorkspaceTurnStopped) and no delivery
            // markers of an outcome it replaces.
            retireSettledOutcomeFields(next);
            await lock.assertStillOwned();
            await this.taskHandleStore.upsertWorkspaceTurn(next);
            // A turn admitted before the latch fails its start fence after this bump.
            this.taskHost.bumpWorkspaceStopEpoch(record.workspaceId);
            await this.deleteReplacedRestartWakes(record);
            return Ok({ workspaceId: record.workspaceId, next });
          }
        );
        if (!published.success) return published;
        if (published.data.next == null) return Ok({ workspaceId: published.data.workspaceId });
        const record = published.data.next;
        const next = record;
        interruptedRecord = next;
        // Persist the execution mirror terminal within the same settlement boundary as the
        // handle transition, so config readers (peer admission, task_list) never observe an
        // interrupted handle with a still-running mirror.
        // #4926: only while the handle still holds `next`'s outcome. When another backend owns this turn,
        // neither lock above serializes its writes against ours: its settlement can replace our
        // record and its self-heal revival can publish "running" (mirror, then handle) before
        // this write lands, which would pair a live handle with a dead mirror. The owner's later
        // writes are its to publish; ours is stale once the handle no longer holds it.
        await this.updateAgentTaskExecutionState(
          record.workspaceId,
          record.handleId,
          "interrupted",
          next
        );

        const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId);
        if (
          active?.handleId === record.handleId &&
          active.ownerWorkspaceId === record.ownerWorkspaceId
        ) {
          this.activeWorkspaceTurnHandleByWorkspaceId.delete(record.workspaceId);
        }
        const waitingWorkspaceIds = this.settleWorkspaceTurnWaiters(record.handleId, {
          status: "error",
          error: new Error("Workspace turn interrupted"),
        });
        this.taskHost.markTaskForegroundRelevant(record.handleId);
        return Ok({
          workspaceId: record.workspaceId,
          stopped: { ownerWaited: waitingWorkspaceIds.has(record.ownerWorkspaceId) },
        });
      });

      if (!result.success) {
        return result;
      }
      await runAfterInterruptPersisted(interruptedRecord, options);

      if (shouldClearQueuedPrompt && workspaceId != null) {
        // Targeted removal: the queue can hold unrelated user messages before/behind
        // this turn's entry, so clearing the whole queue would drop real input.
        const removeResult = this.workspaceService.removeQueuedWorkspaceTurn(
          workspaceId,
          handleId,
          {
            cancelReason: "Workspace turn interrupted",
          }
        );
        if (!removeResult.success) {
          return Err(`Failed to clear queued workspace turn: ${removeResult.error}`);
        }
      }
      if (shouldStopStream && workspaceId != null) {
        // A backoff left armed would restart the interrupted turn once the latch drops. A queued
        // handle owns no turn, so the target's running turn keeps its retry.
        this.workspaceService.abandonAutoRetry(workspaceId, "task_stopped");
        try {
          await this.aiService.stopStream(workspaceId, { abandonPartial: false });
        } catch (error: unknown) {
          log.debug("interruptWorkspaceTurn: stopStream threw", { handleId, error });
        }
      }
      if (interruptedRecord != null && options?.suppressDisposableCleanup !== true) {
        await this.cleanupDisposableWorkspaceTurn(interruptedRecord);
      }
      if (options?.scheduleQueueDrain !== false) this.taskHost.scheduleMaybeStartQueuedTasks();
      return result;
    } finally {
      releaseStopLatch?.();
    }
  }

  /**
   * What a created workspace's row carries before its turn's record persists: its best-of slot,
   * and the desktop it borrows when shared (its creator's own, or the one its creator borrows).
   */
  private planCreatedWorkspaceBinding(
    args: WorkspaceTurnCreateArgs,
    mode: "new" | "fork" | "existing"
  ): Result<CreatedWorkspaceBinding, string> {
    const refused = createdWorkspaceBindingRefusal(args, mode);
    if (refused != null) return Err(`Task.createWorkspaceTurn: ${refused}`);
    if (mode !== "new") return Ok({});
    if (args.desktop !== "shared") return Ok({ bestOf: args.bestOf });
    try {
      const desktop = this.desktopInputCoordinator.resolveTarget(args.ownerWorkspaceId);
      return Ok({ bestOf: args.bestOf, desktopOwnerWorkspaceId: desktop.ownerWorkspaceId });
    } catch (error) {
      return Err(`Task.createWorkspaceTurn: ${getErrorMessage(error)}`);
    }
  }

  /** Writes a CreatedWorkspaceBinding on the row; false when the row is gone. */
  private async bindCreatedWorkspace(
    workspaceId: string,
    binding: CreatedWorkspaceBinding
  ): Promise<boolean> {
    const { bestOf, desktopOwnerWorkspaceId } = binding;
    if (bestOf == null && desktopOwnerWorkspaceId == null) return true;
    return await this.taskHost.editWorkspaceEntry(
      workspaceId,
      (workspace) => {
        if (bestOf != null) workspace.bestOf = { ...bestOf };
        if (desktopOwnerWorkspaceId != null) {
          workspace.taskDesktopOwnerWorkspaceId = desktopOwnerWorkspaceId;
        }
      },
      { allowMissing: true }
    );
  }

  private mirrorsTurnExecution(workspaceId: string): boolean {
    return mirrorsTurnExecution(
      findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace
    );
  }

  /** Whether a turn on the target mirrors its status: a sub-agent's, or as its row reads now. */
  private turnMirrorsExecution(targetIsAgentWorkspace: boolean, workspaceId: string): boolean {
    return targetIsAgentWorkspace || this.mirrorsTurnExecution(workspaceId);
  }

  /**
   * An archive of a created workspace ends its creator's turns there as interrupted, as task_stop
   * does, so whoever waits on them hears that once. A streaming turn would also end with its
   * stream, but a turn between two streams has none to abort. The caller archives the workspace
   * and holds its task-tree lock, as the lifecycle archive does around interruptWorkspaceTurn.
   */
  async interruptCreatorTurnsForArchive(workspaceId: string): Promise<void> {
    const row = findWorkspaceEntry(this.config.loadConfigOrDefault(), workspaceId)?.workspace;
    const creatorId = row?.creatorWorkspaceId;
    if (row == null || row.parentWorkspaceId != null || creatorId == null) return;
    const turns = await this.listWorkspaceTurnTasks(creatorId, {
      statuses: ["queued", "starting", "running"],
    });
    // The interrupt writes an explicit Stop, which owes no wake, and the wake follows it: held in
    // between, so a drain cannot release the turn's group without that wake.
    using wakeHold = this.holdWorkspaceTurnWakes(creatorId);
    for (const turn of turns.filter((record) => record.workspaceId === workspaceId)) {
      wakeHold.add(turn.handleId);
      const interrupted = await this.interruptWorkspaceTurn(creatorId, turn.handleId, {
        suppressDisposableCleanup: true,
      });
      if (!interrupted.success) {
        log.warn("Failed to interrupt a workspace turn of an archived workspace", {
          workspaceId,
          handleId: turn.handleId,
          error: interrupted.error,
        });
        continue;
      }
      await this.wakeOwnerOfArchivedTurn(creatorId, turn.handleId, interrupted.data.stopped);
    }
  }

  /**
   * An archive ends a turn its owner did not stop, so the owner hears it as it hears any
   * settlement (settleWorkspaceTurn): a background turn wakes it once, and a turn the owner
   * awaited wakes nobody. A streaming turn whose stream the archive stops first settles through
   * settleWorkspaceTurn itself; then this interrupt stopped nothing and adds no wake.
   */
  private async wakeOwnerOfArchivedTurn(
    ownerWorkspaceId: string,
    handleId: string,
    stopped: WorkspaceTurnInterruptResult["stopped"]
  ): Promise<void> {
    if (stopped == null) return;
    if (stopped.ownerWaited) {
      this.taskHost.scheduleTerminalAttentionDrain(ownerWorkspaceId);
      return;
    }
    const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
    if (record?.attentionPolicy !== "notify_on_terminal") return;
    // Enqueues the wake once: it marks the record notified (terminalAttentionNotifiedAt).
    await this.markWorkspaceTurnBackgroundWorkNotifyOnTerminal(handleId, ownerWorkspaceId);
  }

  /**
   * The best-of group of a workspace-turn handle (WorkspaceTurnGroup), or null when the handle
   * is no candidate. Reads the config once and the members' records from the creator's store.
   */
  async getWorkspaceTurnGroup(
    ownerWorkspaceId: string,
    handleId: string
  ): Promise<WorkspaceTurnGroup | null> {
    const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
    if (record == null) return null;
    const cfg = this.config.loadConfigOrDefault();
    const slot = findWorkspaceEntry(cfg, record.workspaceId)?.workspace.bestOf;
    if (slot == null || slot.total < 2) return null;
    const members = (
      await Promise.all(
        listWorkspaceTurnGroupRows(cfg, slot.groupId).map((row) =>
          this.readWorkspaceTurnGroupMember(ownerWorkspaceId, row, record)
        )
      )
    ).filter((member) => member != null);
    // The asked record must be a member itself: a record whose row names another handle is none.
    if (!members.some((member) => member.handleId === handleId)) return null;
    const creating = this.pendingGroupCreateCounts.has(
      workspaceTurnGroupKey(ownerWorkspaceId, slot.groupId)
    );
    return { ownerWorkspaceId, groupId: slot.groupId, total: slot.total, creating, members };
  }

  /** A group row's member: the creator's record that created the row and that the row names. */
  private async readWorkspaceTurnGroupMember(
    ownerWorkspaceId: string,
    row: WorkspaceTurnGroupRow,
    known: WorkspaceTurnSnapshot
  ): Promise<WorkspaceTurnGroup["members"][number] | null> {
    const record =
      row.handleId === known.handleId
        ? known
        : await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, row.handleId);
    if (record?.createdWorkspace !== true || record.workspaceId !== row.workspaceId) return null;
    return {
      handleId: record.handleId,
      workspaceId: row.workspaceId,
      index: row.index,
      status: record.status,
    };
  }

  /**
   * A call that prints its turns' results itself (a bash-only call) holds their wakes from the
   * moment each handle exists until it recorded them delivered. A turn that settles before the
   * call waits on it queues a wake (notify_on_terminal, so a restart still wakes the owner), and no
   * drain may send it while the call runs. The hold lives in memory, as the call does. Disposing it
   * drains the owner once, so a wake the call did not record goes out then.
   */
  holdWorkspaceTurnWakes(ownerWorkspaceId: string): WorkspaceTurnWakeHold {
    const held = new Set<string>();
    return {
      add: (handleId) => {
        if (held.has(handleId)) return;
        held.add(handleId);
        this.wakeHoldCountByHandleId.set(
          handleId,
          (this.wakeHoldCountByHandleId.get(handleId) ?? 0) + 1
        );
      },
      [Symbol.dispose]: () => {
        for (const handleId of held) this.releaseWakeHold(handleId);
        held.clear();
        this.taskHost.scheduleTerminalAttentionDrain(ownerWorkspaceId);
      },
    };
  }

  private releaseWakeHold(handleId: string): void {
    const count = (this.wakeHoldCountByHandleId.get(handleId) ?? 1) - 1;
    if (count > 0) this.wakeHoldCountByHandleId.set(handleId, count);
    else this.wakeHoldCountByHandleId.delete(handleId);
  }

  /**
   * The handles among a drain's batch (`batchHandleIds`, the handles of the wakes it read) whose
   * wakes it leaves pending. Decided once per best-of group, so one drain sends a group's wakes
   * together or not at all: a hold let go while the drain reads cannot split a group across two
   * wakes. A wake waits while a call holds it (holdWorkspaceTurnWakes) or its group holds.
   */
  async listHeldWorkspaceTurnWakes(
    ownerWorkspaceId: string,
    batchHandleIds: ReadonlySet<string>
  ): Promise<Set<string>> {
    const held = new Set<string>();
    const decided = new Set<string>();
    for (const handleId of batchHandleIds) {
      if (decided.has(handleId)) continue;
      const group = await this.getWorkspaceTurnGroup(ownerWorkspaceId, handleId);
      const handleIds = group?.members.map((member) => member.handleId) ?? [handleId];
      for (const id of handleIds) decided.add(id);
      if (await this.areWakesHeld(ownerWorkspaceId, handleIds, group, batchHandleIds)) {
        for (const id of handleIds) held.add(id);
      }
    }
    return held;
  }

  /**
   * Whether these wakes (a lone turn's, or every member's of `group`) wait: a call holds one, or
   * the group holds until its one wake can name every member that owes one. It holds while a
   * candidate is created or runs, or while a settled member owes a wake missing from the batch:
   * one not written yet, or written after the drain read the pending wakes.
   */
  private async areWakesHeld(
    ownerWorkspaceId: string,
    handleIds: readonly string[],
    group: WorkspaceTurnGroup | null,
    batchHandleIds: ReadonlySet<string>
  ): Promise<boolean> {
    if (handleIds.some((handleId) => this.wakeHoldCountByHandleId.has(handleId))) return true;
    if (group == null) return false;
    if (isWorkspaceTurnGroupHeld(group)) return true;
    const outside = handleIds.filter((handleId) => !batchHandleIds.has(handleId));
    const owes = await Promise.all(
      outside.map((handleId) => this.owesWakeOutsideBatch(ownerWorkspaceId, handleId))
    );
    return owes.includes(true);
  }

  /**
   * Whether a settled turn owes its owner a wake that a drain's batch did not contain. A wake of its
   * outcome that is written decides: pending, it is owed (written after the drain's read); delivered
   * or superseded, it is not. With none written, it is owed when its settlement queues one
   * (settlementQueuesWake) and none was recorded yet. An archive writes its wake after an explicit
   * Stop, which queues none, so only the written wake can tell.
   */
  private async owesWakeOutsideBatch(ownerWorkspaceId: string, handleId: string): Promise<boolean> {
    const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
    if (record == null || !this.isTerminalWorkspaceTurnStatus(record.status)) return false;
    const [, versionedId] = this.workspaceTurnTerminalAttentionIds(record);
    const wake = await this.terminalAttentionStore.get(ownerWorkspaceId, versionedId);
    if (wake != null) return wake.status === "pending";
    return this.settlementQueuesWake(record) && record.terminalAttentionNotifiedAt == null;
  }

  /** Whether this settled record's settlement queues a wake for its owner (settleWorkspaceTurn). */
  private settlementQueuesWake(record: WorkspaceTurnTaskHandleRecord): boolean {
    return (
      resolveBackgroundWorkAttentionPolicy(record.attentionPolicy) === "notify_on_terminal" &&
      !workspaceTurnTerminalAttentionSuppressed(record) &&
      !this.silentLateHandleIds.has(record.handleId) &&
      // An explicit Stop's record carries no error, and the Stop wakes nobody.
      !(record.status === "interrupted" && record.error == null)
    );
  }

  /**
   * One best-of candidate's create, held until it settles (success or failure): until then the
   * candidate is no member, so its group holds (WorkspaceTurnGroup.creating). In memory, as the
   * creating call is: after a restart nothing still creates. When the group's last create settles,
   * the creator's drain runs once, so the wakes the group held go out together.
   */
  beginWorkspaceTurnGroupCreate(ownerWorkspaceId: string, groupId: string): Disposable {
    const key = workspaceTurnGroupKey(ownerWorkspaceId, groupId);
    this.pendingGroupCreateCounts.set(key, (this.pendingGroupCreateCounts.get(key) ?? 0) + 1);
    let settled = false;
    return {
      [Symbol.dispose]: () => {
        if (settled) return;
        settled = true;
        const count = (this.pendingGroupCreateCounts.get(key) ?? 1) - 1;
        if (count > 0) {
          this.pendingGroupCreateCounts.set(key, count);
          return;
        }
        this.pendingGroupCreateCounts.delete(key);
        this.taskHost.scheduleTerminalAttentionDrain(ownerWorkspaceId);
      },
    };
  }

  /** A fresh handle ID, joined at once to the creating call's wake hold, before it can settle. */
  private mintWorkspaceTurnHandleId(wakeHold: WorkspaceTurnWakeHold | undefined): string {
    const handleId = `${WORKSPACE_TURN_TASK_ID_PREFIX}${this.config.generateStableId()}`;
    wakeHold?.add(handleId);
    return handleId;
  }

  async archiveOwnedWorkspaceTurnWorkspace(
    ownerWorkspaceId: string,
    target: WorkspaceLifecycleTarget,
    options: WorkspaceLifecycleOptions = {}
  ): Promise<Result<WorkspaceLifecycleResult, string>> {
    assert(ownerWorkspaceId.trim().length > 0, "archive lifecycle requires ownerWorkspaceId");
    const resolved = await this.resolveOwnedWorkspaceLifecycleTarget(
      ownerWorkspaceId,
      "archive",
      target
    );
    if ("status" in resolved) return Ok(resolved);

    // Global lock order: task-tree → task-creation mutex → workspace lifecycle (see the
    // workspaceLifecycleLocks declaration). Pre-acquire the target's task-tree lock here and
    // call the *WhileTaskTreeLocked archive sink so no path holds a lifecycle lock while
    // acquiring a tree lock — that edge closed a three-way cycle with createMany
    // (tree → mutex) and createWorkspaceTurn's persist section (mutex → lifecycle).
    const lifecycleResult: Result<WorkspaceLifecycleResult, string> =
      await this.taskHost.withTaskTreeLifecycleLock(resolved.workspaceId, async () =>
        this.withWorkspaceLifecycleLock(resolved, async (resolved) => {
          if (resolved.metadata == null) {
            return Ok({
              status: "not_found",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              note: "Owned workspace metadata is already absent.",
            });
          }
          if (isWorkspaceArchived(resolved.metadata.archivedAt, resolved.metadata.unarchivedAt)) {
            return Ok({
              status: "already_archived",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
            });
          }

          // Model-facing safety: with the "delete" worktree archive behavior, archiving runs
          // `git worktree remove --force` with no snapshot and no user confirmation, so an
          // agent-driven archive could erase uncommitted work. Fail closed and route that
          // policy through user-mediated archive instead. This early check gives a friendly
          // refusal before any turn interruption; workspaceService.archive re-enforces it at
          // the sink (forbidWorktreeCheckoutDeletion) against the same read that drives the
          // snapshot/deletion decisions, closing the settings-flip race.
          // This single read is pinned through the whole operation: it drives the delete refusal,
          // the mutation-sensitivity check, the preflight, and (via worktreeArchiveBehaviorOverride)
          // every snapshot/deletion decision at the sink, so a concurrent settings flip cannot
          // change archive eligibility after turns were interrupted.
          const worktreeArchiveBehavior =
            this.config.loadConfigOrDefault().worktreeArchiveBehavior ??
            DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR;
          // The delete policy can only destroy work when the archive would actually run
          // managed-worktree deletion: non-worktree runtimes (SSH/Coder, Docker, project-dir
          // local) and isolation:none tasks (which point at an ancestor's checkout) are skipped
          // by the worktree archive hook, so an unrelated global worktree setting must not make
          // reversible archive unavailable for those targets. Mirrored at the sink.
          const runsManagedWorktreeDeletion =
            isWorktreeRuntime(resolved.metadata.runtimeConfig) &&
            resolved.metadata.taskIsolation !== "none";
          if (worktreeArchiveBehavior === "delete" && runsManagedWorktreeDeletion) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              error:
                'Worktree archive behavior is set to "Delete checkout", which would irreversibly delete the workspace checkout without user confirmation. Ask the user to archive this workspace manually or switch the archive behavior to "Keep" or "Snapshot".',
            });
          }

          // Same fail-closed rule for the Coder policy: under "delete", the before-archive hook
          // permanently deletes a dedicated (mux-created) remote Coder workspace and unarchive
          // cannot recreate it, so a nominally reversible agent-driven archive must refuse.
          // Re-enforced at the sink (forbidCoderWorkspaceDeletion) against the same read passed
          // to the hook, closing the settings-flip race.
          const targetRuntimeConfig = resolved.metadata.runtimeConfig;
          const coderArchiveBehavior =
            this.config.loadConfigOrDefault().coderWorkspaceArchiveBehavior ??
            DEFAULT_CODER_ARCHIVE_BEHAVIOR;
          const isDedicatedCoderWorkspace =
            isSSHRuntime(targetRuntimeConfig) &&
            targetRuntimeConfig.coder != null &&
            targetRuntimeConfig.coder.existingWorkspace !== true &&
            (targetRuntimeConfig.coder.workspaceName?.trim() ?? "") !== "";
          const remoteDeletion = remoteBoxDeletionRefusal(
            isDedicatedCoderWorkspace,
            coderArchiveBehavior
          );
          if (remoteDeletion) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              error: remoteDeletion,
            });
          }

          // Native terminals and external editors spawn detached apps that never register
          // session activity and whose lifetime cannot be tracked (they daemonize or are deep
          // links, so process exit is meaningless). When the snapshot policy would remove this
          // managed worktree's checkout — or the pinned Coder policy would stop the dedicated
          // remote workspace the user's shell/editor may still be connected to ("delete" is
          // refused above, so non-"keep" here means stop) — archiving could pull the
          // environment out from under the user's live app — fail closed and route through
          // user-mediated archive. Sticky (durable markers) because closure is undetectable.
          // Re-enforced at the sink.
          const untrackableAppArchiveHazard =
            this.workspaceService.isSnapshotArchiveEligibilityMutationSensitive(
              resolved.workspaceId,
              worktreeArchiveBehavior,
              resolved.metadata
            ) ||
            (isDedicatedCoderWorkspace && coderArchiveBehavior !== "keep");
          if (
            untrackableAppArchiveHazard &&
            (await this.workspaceService.hasUntrackableExternalAppOpen(resolved.workspaceId))
          ) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              error:
                "A native terminal or external editor was opened for this workspace and its lifetime cannot be tracked; the archive policy would remove the checkout or stop the dedicated remote Coder workspace under it. Ask the user to archive this workspace manually.",
            });
          }

          const activeTurns = await this.collectActiveWorkspaceLifecycleTurns(
            ownerWorkspaceId,
            resolved
          );

          // An active top-level workflow run owned by the target is active owned work even when
          // no descendant agent or workspace turn is running at this instant (workflows idle
          // between steps): archiving would break its next step and mark its terminal
          // notification superseded. Refuse regardless of interrupt_active — workflows are not
          // interruptible through this API. Strict scan: an unreadable run store cannot prove
          // the absence of active runs, so scan failures refuse instead of reading as none.
          let activeWorkflowRunIds: string[];
          try {
            activeWorkflowRunIds = await this.taskHost.listActiveWorkflowRunIdsForWorkspaceStrict(
              resolved.workspaceId
            );
          } catch (error: unknown) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              error: `Could not verify that this workspace has no active workflow runs (${getErrorMessage(error)}); refusing to archive. Ask the user to archive this workspace manually.`,
            });
          }
          if (activeWorkflowRunIds.length > 0) {
            return Ok({
              status: "active",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              activeTaskIds: [...activeTurns.map((turn) => turn.handleId), ...activeWorkflowRunIds],
              note: `Workspace owns active workflow runs (${activeWorkflowRunIds.join(
                ", "
              )}). interrupt_active does not apply to workflow runs; wait for them to finish or stop them first.`,
            });
          }

          // Live activity with no delegated workspace-turn handle (a user-initiated stream,
          // queued messages, terminal PTYs, or an attached desktop viewer/popout) is user work:
          // the archive path would silently terminate it, so refuse — interrupt_active covers
          // delegated turns only. An idle desktop process with nobody attached is not user
          // work; the sink closes it like the user-driven archive does.
          const liveActivity = this.workspaceService.listLiveWorkspaceActivity(
            resolved.workspaceId
          );
          const targetTurns = activeTurns.filter(
            (turn) => turn.workspaceId === resolved.workspaceId
          );
          const hasRunningDelegatedStream = targetTurns.some((turn) => turn.status === "running");
          // A queued delegated follow-up also surfaces as a queued message, and so does a
          // delegated turn whose send is still PREPARING (its handle already reads running);
          // only unexplained queue entries are treated as user work. The PREPARING exemption
          // is bound to the exact correlation of a collected non-queued turn, so a user send
          // preparing behind an ended delegated turn stays user work. Mixed queues (user +
          // delegated entries) conservatively fail closed at the sink's admission-hold
          // recheck instead.
          const hasQueuedDelegatedTurn = targetTurns.some((turn) => turn.status === "queued");
          const preparingTurn = this.workspaceService.getStoppablePreparingWorkspaceTurn(
            resolved.workspaceId
          );
          const hasPreparingDelegatedTurn =
            preparingTurn != null &&
            targetTurns.some(
              (turn) =>
                turn.status !== "queued" &&
                isSameWorkspaceTurnTaskCorrelation(
                  {
                    taskHandleId: turn.handleId,
                    ownerWorkspaceId: turn.ownerWorkspaceId,
                    turnId: turn.turnId,
                  },
                  preparingTurn
                )
            );
          const nonTurnActivity: string[] = [];
          if (liveActivity.streaming && !hasRunningDelegatedStream) {
            nonTurnActivity.push("an active stream");
          }
          if (
            liveActivity.queuedMessages &&
            !hasQueuedDelegatedTurn &&
            !hasPreparingDelegatedTurn
          ) {
            nonTurnActivity.push("queued messages");
          }
          // Detached background bash outlives its spawning turn: interruption does not stop it,
          // and a snapshot archive could remove the worktree under a process still writing.
          // Fresh check (refreshes exit statuses) so a long-exited process cannot hold the
          // refusal open; the sink's synchronous snapshot covers races after this gate.
          if (await this.workspaceService.hasRunningBackgroundBashProcesses(resolved.workspaceId)) {
            nonTurnActivity.push("running background bash processes");
          }
          if (liveActivity.terminalSessions) nonTurnActivity.push("open terminal sessions");
          if (liveActivity.desktopViewers) nonTurnActivity.push("an open desktop viewer or popout");
          if (nonTurnActivity.length > 0) {
            return Ok({
              status: "active",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              ...(activeTurns.length > 0
                ? { activeTaskIds: activeTurns.map((turn) => turn.handleId) }
                : {}),
              note: `Workspace has live activity outside delegated workspace turns (${nonTurnActivity.join(
                ", "
              )}). interrupt_active does not apply to user activity; ask the user to close it or archive manually.`,
            });
          }

          // #4930: the archive cascades over the target's unarchived sub-agents. Refuse before
          // anything is interrupted or archived when a sub-agent is active, the delete policy
          // would delete its checkout, or its (or the target's) snapshot archive would lose
          // untracked files: no tool acknowledgement can approve that loss (#3950), so list the
          // paths instead.
          const cascadePreflight = await this.workspaceService.preflightArchiveCascade(
            resolved.workspaceId,
            worktreeArchiveBehavior
          );
          if (!cascadePreflight.success) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              error: cascadePreflight.error,
            });
          }
          const { subagents, targetPaths } = cascadePreflight.data;
          if (subagents.length > 0) {
            return Ok({
              status: "error",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
              // Prefixed with the sub-agent's workspace ID: each path is relative to its checkout.
              paths: subagents.flatMap((subagent) =>
                subagent.paths.map((p) => `${subagent.workspaceId}: ${p}`)
              ),
              error:
                `Archiving this workspace also archives its sub-agents, and that would permanently delete the untracked files listed in paths from sub-agent(s) ${subagents
                  .map((subagent) => `${subagent.title} (${subagent.workspaceId})`)
                  .join(", ")}, because the snapshot archive behavior cannot preserve them. ` +
                "This tool cannot approve that loss, and you must not delete the files to get around it. " +
                "Ask the user to archive this workspace manually; the archive dialog lists the sub-agents' files and asks for confirmation.",
            });
          }
          if (targetPaths.length > 0) {
            return Ok(this.lossySnapshotArchiveRefusal(resolved, targetPaths));
          }

          // Held (when interrupting) from before the first turn interruption through the
          // archive sink so user activity cannot be admitted between turn destruction and
          // the sink's refuseLiveUserActivity gate (see acquirePreInterruptionArchiveHold).
          let preInterruptionHold: Disposable | undefined;
          try {
            if (activeTurns.length > 0) {
              if (options.interruptActive !== true) {
                return Ok({
                  status: "active",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                });
              }
              // interrupt_active does not cascade into turns running in OTHER workspaces
              // (the target's own nested workspace turns): interrupting one triggers the
              // nested disposable workspace's force-removal, which would terminate any user
              // terminals/editors/queued work there and delete its checkout without the
              // activity checks and admission holds the target itself gets. Refuse instead;
              // the caller stops those turns explicitly (task_stop), which is the same
              // user-visible cleanup path as normal turn settlement.
              const nestedTurnWorkspaceIds = [
                ...new Set(
                  activeTurns
                    .filter((turn) => turn.workspaceId !== resolved.workspaceId)
                    .map((turn) => turn.workspaceId)
                ),
              ];
              if (nestedTurnWorkspaceIds.length > 0) {
                return Ok({
                  status: "active",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                  note: `interrupt_active was not honored: some active turns run in nested workspaces (${nestedTurnWorkspaceIds.join(
                    ", "
                  )}) whose cleanup cannot be safely combined with this archive. Stop the listed turns (task_stop) or wait for them to finish, then archive again.`,
                });
              }
              // Snapshot-behavior archives are eligibility-mutation-sensitive: the running turns
              // being interrupted can create untracked files between any preflight scan and the
              // sink's recheck, so interruption could destroy in-flight work and STILL end in the
              // lossy-archive refusal, stranding the workspace interrupted-but-unarchived. No
              // worktree-freeze mechanism exists, so refuse to interrupt here: the caller stops the
              // listed turns explicitly (task_stop / await), after which the untracked set is
              // stable and the archive outcome is deterministic.
              if (
                this.workspaceService.isSnapshotArchiveEligibilityMutationSensitive(
                  resolved.workspaceId,
                  worktreeArchiveBehavior,
                  resolved.metadata
                )
              ) {
                return Ok({
                  status: "active",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                  note:
                    "interrupt_active was not honored: under the snapshot archive behavior, an interrupted turn can leave untracked files that would make the archive refuse after the interruption. " +
                    "Stop the listed turns (task_stop) or wait for them to finish, then archive again.",
                });
              }
              // Same interrupted-but-unarchived hazard from a different source: for a dedicated
              // Coder workspace under the "stop" policy, the sink's before-archive hook stops the
              // remote workspace and can fail or time out AFTER turns were already destroyed —
              // preflightArchive cannot exercise that hook without side effects, and interrupted
              // streams cannot be restored. Refuse to interrupt; the caller stops the turns
              // explicitly, after which a failed archive is retryable without further loss.
              if (isDedicatedCoderWorkspace && coderArchiveBehavior !== "keep") {
                return Ok({
                  status: "active",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                  note:
                    "interrupt_active was not honored: archiving this dedicated Coder workspace runs a fallible remote stop step after interruption, which could destroy the turns and still fail the archive. " +
                    "Stop the listed turns (task_stop) or wait for them to finish, then archive again.",
                });
              }
              // Interruption destroys in-flight work, so surface every archive blocker BEFORE
              // stopping anything: a lossy-untracked-files refusal or archive-blocking errors
              // (e.g. active descendant sub-agents) must leave the active turns running.
              const preflight = await this.workspaceService.preflightArchive(resolved.workspaceId, {
                worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
              });
              if (!preflight.success) {
                return Ok({
                  status: "error",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  error: preflight.error,
                });
              }
              if (preflight.data.kind === "confirm-lossy-untracked-files") {
                return Ok(this.lossySnapshotArchiveRefusal(resolved, preflight.data.paths));
              }
              // Arm the sink's admission gate BEFORE destroying anything: in-flight user
              // activity the earlier snapshot cannot see (admission counters, workflow
              // admissions, user queue entries beyond the delegated turns) must refuse the
              // archive while the turns are still running, and the armed gate keeps new
              // activity out until the sink completes.
              const holdResult = this.workspaceService.acquirePreInterruptionArchiveHold(
                resolved.workspaceId,
                {
                  queuedDelegatedTurnCount: activeTurns.filter(
                    (turn) => turn.workspaceId === resolved.workspaceId && turn.status === "queued"
                  ).length,
                  // The workspace's one active stream is expected (and interruptible) only
                  // when it correlates to a collected delegated turn active on the target
                  // itself; any other stream (e.g. a user stream that replaced an ended
                  // delegated stream since collection) is user work the hold must refuse on.
                  expectedDelegatedTurnCorrelations: activeTurns
                    .filter(
                      (turn) =>
                        turn.workspaceId === resolved.workspaceId && turn.status !== "queued"
                    )
                    .map((turn) => ({
                      taskHandleId: turn.handleId,
                      ownerWorkspaceId: turn.ownerWorkspaceId,
                      turnId: turn.turnId,
                    })),
                }
              );
              if (!holdResult.success) {
                return Ok({
                  status: "active",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                  note: `interrupt_active was not honored: ${holdResult.error}`,
                });
              }
              preInterruptionHold = holdResult.data;
              const interruptFailure = await this.interruptActiveWorkspaceLifecycleTurns(
                resolved,
                activeTurns
              );
              if (interruptFailure != null) return Ok(interruptFailure);
              // stopStream resolves once the engine has aborted, but the target session's turn
              // unwinds asynchronously: a canceled PREPARING send still reads PREPARING until
              // its aborted handle reaches turn policy, and the sink's synchronous live-activity
              // gate would refuse on that residue with the turns already destroyed. Wait for the
              // session to settle first; the hold keeps admission frozen meanwhile, so nothing
              // new can claim the session. The bound is a hang guard for a turn whose abort
              // never lands, not a grace period.
              const settled = await raceWithAbortAndTimeout(
                this.workspaceService.waitForIdle(resolved.workspaceId),
                { timeoutMs: TASK_TERMINATION_STOP_STREAM_TIMEOUT_MS }
              );
              if (settled.kind !== "ok") {
                return Ok({
                  status: "error",
                  action: "archive",
                  ...this.lifecycleTargetFields(resolved),
                  activeTaskIds: activeTurns.map((turn) => turn.handleId),
                  error:
                    "The interrupted turns did not settle in time, so the workspace was not archived. Wait for them to stop, then archive again.",
                });
              }
            }

            // WhileTaskTreeLocked: the tree lock is already held for the whole lifecycle operation
            // (see the lock-order comment above), so the plain archive() wrapper would self-deadlock.
            const result = await this.workspaceService.archiveWhileTaskTreeLocked(
              resolved.workspaceId,
              // Never an acknowledgement (#3950): with none, the sink's own rechecks refuse any
              // lossy untracked files, including ones that appeared after the preflight above.
              undefined,
              // Enforced at the sink: forbidWorktreeCheckoutDeletion / forbidCoderWorkspaceDeletion
              // close the settings-flip races the early behavior checks above cannot cover,
              // refuseLiveUserActivity fails closed (and holds turn admission) if user activity was
              // admitted after the earlier live-activity snapshot, and the behavior override pins
              // every sink decision to the same read that drove interruption eligibility.
              {
                forbidWorktreeCheckoutDeletion: true,
                forbidCoderWorkspaceDeletion: true,
                refuseLiveUserActivity: true,
                worktreeArchiveBehaviorOverride: worktreeArchiveBehavior,
                coderWorkspaceArchiveBehaviorOverride: coderArchiveBehavior,
              }
            );
            if (!result.success) {
              return Ok({
                status: "error",
                action: "archive",
                ...this.lifecycleTargetFields(resolved),
                error: result.error,
              });
            }
            if (result.data.kind === "confirm-lossy-untracked-files") {
              return Ok(this.lossySnapshotArchiveRefusal(resolved, result.data.paths));
            }
            return Ok({
              status: "archived",
              action: "archive",
              ...this.lifecycleTargetFields(resolved),
            });
          } finally {
            preInterruptionHold?.[Symbol.dispose]();
          }
        })
      );
    return lifecycleResult;
  }

  async unarchiveOwnedWorkspaceTurnWorkspace(
    ownerWorkspaceId: string,
    target: WorkspaceLifecycleTarget
  ): Promise<Result<WorkspaceLifecycleResult, string>> {
    assert(ownerWorkspaceId.trim().length > 0, "unarchive lifecycle requires ownerWorkspaceId");
    const resolved = await this.resolveOwnedWorkspaceLifecycleTarget(
      ownerWorkspaceId,
      "unarchive",
      target
    );
    if ("status" in resolved) return Ok(resolved);

    // Same lock order as archive (task-tree → workspace lifecycle): unarchive shares the
    // task-tree lock with archive so it cannot interleave with an archive's post-persist
    // cleanup, and pre-acquiring it before the lifecycle lock preserves the global order.
    return await this.taskHost.withTaskTreeLifecycleLock(resolved.workspaceId, async () =>
      this.withWorkspaceLifecycleLock(resolved, async (resolved) => {
        if (resolved.metadata == null) {
          return Ok({
            status: "not_found",
            action: "unarchive",
            ...this.lifecycleTargetFields(resolved),
            note: "Owned workspace metadata is already absent.",
          });
        }
        if (!isWorkspaceArchived(resolved.metadata.archivedAt, resolved.metadata.unarchivedAt)) {
          return Ok({
            status: "already_unarchived",
            action: "unarchive",
            ...this.lifecycleTargetFields(resolved),
          });
        }

        // Defense-in-depth: an archived workspace should never have active turns (archive refuses
        // while active; createWorkspaceTurn refuses archived targets). If a race/corruption
        // surfaces one anyway, report it — never interrupt on unarchive, regardless of caller
        // options (interruptActive intentionally not supported here).
        const activeTurns = await this.collectActiveWorkspaceLifecycleTurns(
          ownerWorkspaceId,
          resolved
        );
        if (activeTurns.length > 0) {
          return Ok({
            status: "active",
            action: "unarchive",
            ...this.lifecycleTargetFields(resolved),
            activeTaskIds: activeTurns.map((turn) => turn.handleId),
          });
        }

        // WhileTaskTreeLocked: the tree lock is already held for this lifecycle operation, so the
        // plain unarchive() wrapper would self-deadlock.
        const result = await this.workspaceService.unarchiveWhileTaskTreeLocked(
          resolved.workspaceId
        );
        if (!result.success) {
          return Ok({
            status: "error",
            action: "unarchive",
            ...this.lifecycleTargetFields(resolved),
            error: result.error,
          });
        }
        return Ok({
          status: "unarchived",
          action: "unarchive",
          ...this.lifecycleTargetFields(resolved),
        });
      })
    );
  }

  /** Acquire workspace lifecycle locks for multiple keys; callers must pass sorted keys. */
  private async withWorkspaceLifecycleLockKeys<T>(
    keys: readonly string[],
    operation: () => Promise<T>
  ): Promise<T> {
    if (keys.length === 0) {
      return await operation();
    }
    return await this.workspaceLifecycleLocks.withLock(keys[0], () =>
      this.withWorkspaceLifecycleLockKeys(keys.slice(1), operation)
    );
  }

  private async withWorkspaceLifecycleLock<T>(
    resolved: ResolvedWorkspaceLifecycleTarget,
    operation: (lockedResolved: ResolvedWorkspaceLifecycleTarget) => Promise<T>
  ): Promise<T> {
    return await this.workspaceLifecycleLocks.withLock(resolved.workspaceId, async () => {
      // Re-read metadata under the lock: a concurrent lifecycle mutation may have archived or
      // unarchived the target between resolution and lock acquisition.
      const lockedResolved = {
        ...resolved,
        metadata: await this.findWorkspaceLifecycleMetadata(resolved.workspaceId),
      };
      return await operation(lockedResolved);
    });
  }

  private async resolveOwnedWorkspaceLifecycleTarget(
    ownerWorkspaceId: string,
    action: WorkspaceLifecycleAction,
    target: WorkspaceLifecycleTarget
  ): Promise<ResolvedWorkspaceLifecycleTarget | WorkspaceLifecycleResult> {
    assert(
      ownerWorkspaceId.trim().length > 0,
      "workspace lifecycle target resolution requires owner"
    );
    const hasTaskId = target.taskId != null && target.taskId.trim().length > 0;
    const hasWorkspaceId = target.workspaceId != null && target.workspaceId.trim().length > 0;
    assert(hasTaskId !== hasWorkspaceId, "workspace lifecycle target must have exactly one ID");

    let taskId: string | undefined;
    let taskTitle: string | undefined;
    let workspaceId: string;
    if (hasTaskId) {
      taskId = target.taskId;
      assert(taskId != null, "workspace lifecycle taskId must be resolved");
      if (!isWorkspaceTurnTaskId(taskId)) {
        return { status: "invalid_scope", action, taskId };
      }
      const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, taskId);
      if (record == null) {
        return { status: "invalid_scope", action, taskId };
      }
      taskTitle = record.title;
      workspaceId = record.workspaceId;
    } else {
      assert(target.workspaceId != null, "workspace lifecycle workspaceId must be resolved");
      workspaceId = target.workspaceId;
    }

    // Authorization uses durable workspace-turn ownership records (createdWorkspace flags in the
    // owner's session dir) as the sole source of truth; workspace config tags are hints only.
    const owned = await this.taskHandleStore.isWorkspaceOwnedBy(ownerWorkspaceId, workspaceId);
    if (!owned) {
      return {
        status: "invalid_scope",
        action,
        ...(taskId != null ? { taskId } : {}),
        workspaceId,
      };
    }

    const metadata = await this.findWorkspaceLifecycleMetadata(workspaceId);
    return {
      action,
      ...(taskId != null ? { taskId } : {}),
      ...(taskTitle != null ? { taskTitle } : {}),
      workspaceId,
      metadata,
    };
  }

  /**
   * Active workspace turns that block a lifecycle mutation of the resolved target:
   * - turns owned by the caller that target the workspace (in-flight delegated work), and
   * - turns the target workspace itself owns (nested delegation): archiving the owner would
   *   orphan those results, because terminal attention draining supersedes handles whose
   *   owner is archived.
   */
  // Same "error" shape as the other refusals that need a human (e.g. the Delete checkout policy),
  // plus the lossy paths so the model can tell the user which files block the archive.
  private lossySnapshotArchiveRefusal(
    resolved: ResolvedWorkspaceLifecycleTarget,
    paths: string[]
  ): WorkspaceLifecycleResult {
    assert(paths.length > 0, "a lossy snapshot archive refusal must list the untracked paths");
    return {
      status: "error",
      action: "archive",
      ...this.lifecycleTargetFields(resolved),
      paths,
      error: LOSSY_SNAPSHOT_ARCHIVE_REFUSAL,
    };
  }

  private lifecycleTargetFields(resolved: ResolvedWorkspaceLifecycleTarget): {
    taskId?: string;
    workspaceId: string;
    displayName?: string;
  } {
    // Match the sidebar label so completed lifecycle tool rows remain understandable after
    // archive hides the child workspace from the active list.
    const displayName =
      coerceNonEmptyString(resolved.metadata?.title) ??
      coerceNonEmptyString(resolved.metadata?.name) ??
      coerceNonEmptyString(resolved.taskTitle);
    return {
      ...(resolved.taskId != null ? { taskId: resolved.taskId } : {}),
      workspaceId: resolved.workspaceId,
      ...(displayName != null ? { displayName } : {}),
    };
  }

  private async findWorkspaceLifecycleMetadata(
    workspaceId: string
  ): Promise<WorkspaceMetadata | null> {
    assert(
      workspaceId.trim().length > 0,
      "workspace lifecycle metadata lookup requires workspaceId"
    );
    try {
      const allMetadata = await this.config.getAllWorkspaceMetadata();
      return allMetadata.find((metadata) => metadata.id === workspaceId) ?? null;
    } catch (error: unknown) {
      log.debug("Failed to load workspace metadata for workspace lifecycle", {
        workspaceId,
        error: getErrorMessage(error),
      });
      return null;
    }
  }

  private async collectActiveWorkspaceLifecycleTurns(
    ownerWorkspaceId: string,
    resolved: ResolvedWorkspaceLifecycleTarget
  ): Promise<
    Array<{
      ownerWorkspaceId: string;
      handleId: string;
      workspaceId: string;
      turnId: string;
      status: WorkspaceTurnTaskStatus;
    }>
  > {
    const statuses = ["queued", "starting", "running"] as const;
    const callerOwned = (await this.listWorkspaceTurnTasks(ownerWorkspaceId, { statuses })).filter(
      (record) => record.workspaceId === resolved.workspaceId
    );
    const targetOwned = await this.listWorkspaceTurnTasks(resolved.workspaceId, { statuses });
    return [...callerOwned, ...targetOwned].map((record) => ({
      ownerWorkspaceId: record.ownerWorkspaceId,
      handleId: record.handleId,
      workspaceId: record.workspaceId,
      turnId: record.turnId,
      status: record.status,
    }));
  }

  private async interruptActiveWorkspaceLifecycleTurns(
    resolved: ResolvedWorkspaceLifecycleTarget,
    activeTurns: ReadonlyArray<{ ownerWorkspaceId: string; handleId: string; workspaceId: string }>
  ): Promise<WorkspaceLifecycleResult | null> {
    for (const turn of activeTurns) {
      // Every turn reaching this loop targets the archived workspace itself (nested turn
      // workspaces refuse interrupt_active earlier), so suppressDisposableCleanup only has
      // to protect the target's checkout: the disposable auto-removal that normally follows
      // interruption must not delete the checkout the archive is about to keep.
      assert(
        turn.workspaceId === resolved.workspaceId,
        "interruptActiveWorkspaceLifecycleTurns requires turns targeting the archived workspace"
      );
      const interruptResult = await this.interruptWorkspaceTurn(
        turn.ownerWorkspaceId,
        turn.handleId,
        { suppressDisposableCleanup: true }
      );
      if (!interruptResult.success) {
        // Turns can settle between collection and interruption (e.g. during the archive
        // preflight). A now-terminal handle needs no interruption and must not abort the
        // remaining set mid-way, leaving work partially interrupted but unarchived.
        const current = await this.taskHandleStore.getWorkspaceTurn(
          turn.ownerWorkspaceId,
          turn.handleId
        );
        if (current == null || this.isTerminalWorkspaceTurnStatus(current.status)) {
          continue;
        }
        return {
          status: "error",
          action: resolved.action,
          ...this.lifecycleTargetFields(resolved),
          activeTaskIds: activeTurns.map((entry) => entry.handleId),
          error: interruptResult.error,
        };
      }
    }
    return null;
  }

  private isActiveWorkspaceTurn(record: WorkspaceTurnTaskHandleRecord): boolean {
    if (record.status === "running" && this.taskHost.isForegroundAwaiting(record.workspaceId)) {
      return false;
    }
    return isActiveWorkspaceTurnTaskStatus(record.status);
  }

  /** An unreadable handle directory reads as no records, as it does in the global scan. */
  private async createdThroughWorkspaceTurn(
    ownerWorkspaceId: string,
    workspaceId: string
  ): Promise<boolean> {
    try {
      return await this.taskHandleStore.isWorkspaceOwnedBy(ownerWorkspaceId, workspaceId);
    } catch (error: unknown) {
      log.warn("Skipping unreadable workspace-turn handle directory", { ownerWorkspaceId, error });
      return false;
    }
  }

  private async findActiveWorkspaceTurnForWorkspace(
    records: readonly WorkspaceTurnTaskHandleRecord[],
    workspaceId: string
  ): Promise<WorkspaceTurnTaskHandleRecord | undefined> {
    assert(workspaceId.length > 0, "findActiveWorkspaceTurnForWorkspace requires workspaceId");
    // Newest-first (records arrive createdAt-ascending): the supersede
    // announcement in createWorkspaceTurn must name the IMMEDIATE predecessor.
    // With A active and same-owner follow-ups B and C queued, C supersedes B
    // (not A) at B's first boundary — and B's own settlement wake is
    // suppressed, so naming A for both B and C would leave B's interruption
    // unreported anywhere. Existence checks are order-independent.
    for (const record of [...records].reverse()) {
      if (record.workspaceId !== workspaceId || !this.isActiveWorkspaceTurn(record)) {
        continue;
      }
      if (
        !(await this.isLiveWorkspaceTurn(record)) &&
        (await this.settleStaleWorkspaceTurn(record)) !== "keep"
      ) {
        continue;
      }
      return record;
    }
    return undefined;
  }

  private async hasActiveWorkspaceTurnDeferredBlockers(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<boolean> {
    // A report hold keeps the reply while the target's own background jobs run (TaskService).
    if (
      this.taskHost.heldWorkspaceTurnCorrelation(record.workspaceId)?.taskHandleId ===
      record.handleId
    ) {
      return true;
    }
    if (
      this.taskHost.hasActiveDescendantAgentTasks(
        this.config.loadConfigOrDefault(),
        record.workspaceId
      )
    ) {
      return true;
    }

    const referencedWorkflowRunIds = await this.taskHost.listAgentReferencedWorkflowRunIds(
      record.workspaceId,
      []
    );
    if (
      (
        await this.taskHost.listActiveBackgroundWorkflowRunIds(
          record.workspaceId,
          referencedWorkflowRunIds
        )
      ).length > 0
    ) {
      return true;
    }

    return (await this.listActiveWorkspaceTurnTaskIdsForOwner(record.workspaceId)).length > 0;
  }

  private async isLiveWorkspaceTurn(record: WorkspaceTurnTaskHandleRecord): Promise<boolean> {
    const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId);
    const hasRuntimeActivity =
      this.aiService.isStreaming(record.workspaceId) ||
      this.workspaceService.hasPendingQueuedOrPreparingTurn(record.workspaceId) ||
      this.workspaceService.hasPendingBashMonitorWakeContinuation(record.workspaceId) ||
      this.hasSameTurnContinuation(
        {
          workspaceId: record.workspaceId,
          messageId: record.deferredMessageIds?.at(-1) ?? record.messageId ?? "",
        },
        {
          taskHandleId: record.handleId,
          ownerWorkspaceId: record.ownerWorkspaceId,
          turnId: record.turnId,
        }
      );
    if (hasRuntimeActivity) {
      return true;
    }

    const isActiveHandle =
      active?.handleId === record.handleId && active.ownerWorkspaceId === record.ownerWorkspaceId;
    if (!isActiveHandle) {
      return false;
    }

    if ((record.deferredMessageIds?.length ?? 0) === 0) {
      return true;
    }

    // A deferred workspace-turn stream-end was waiting for background work. Once there is no
    // live stream/queued retry and no active descendant/workflow/nested turn left, the in-memory
    // handle is stale and should be recovered from the deferred history instead of blocking forever.
    return await this.hasActiveWorkspaceTurnDeferredBlockers(record);
  }

  /**
   * "keep": callers must keep the record active. It is live in this backend, the restart pass
   * has yet to decide it (restartRedrivePending), or another live backend holds its live-owner
   * lock (#4446), including when this backend returns early before settling anything: dropping
   * it there undercounted another backend's live turn (#4801).
   * undefined: this call settled the record, it is inactive, or an early return found its lock
   * held by this backend, absent or dead. Those keep the old skip, so a stale handle never counts
   * as active (a new turn would otherwise queue behind it until a later call settles it).
   */
  private async settleStaleWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord,
    options: { historyStalled?: boolean } = {}
  ): Promise<"keep" | undefined> {
    if (!isActiveWorkspaceTurnTaskStatus(record.status)) return;
    if (this.restartRedrivePending(record)) return "keep";
    // Admission exclusion also covers sends whose user row is not durable yet.
    const admission = this.workspaceService.acquireIdleTurnExclusion(record.workspaceId);
    if (!admission.success) return await this.keepIfOwnedElsewhere(record.handleId);
    let admissionHold: Disposable | undefined = admission.data;
    let recoveryLock: AsyncDisposable | undefined;
    await using recoveryScope = {
      [Symbol.asyncDispose]: () => {
        admissionHold?.[Symbol.dispose]();
        admissionHold = undefined;
        const lock = recoveryLock;
        recoveryLock = undefined;
        return Promise.resolve(lock?.[Symbol.asyncDispose]());
      },
    };
    const releaseRecoveryLock = () => recoveryScope[Symbol.asyncDispose]();
    // Lock order: admission, stream start, then handle settlement.
    recoveryLock = await this.streamManager?.acquireStreamStartLock(record.workspaceId);
    // Preparing input stays visible until registration. Existing streams include finalization.
    if (this.streamManager?.getStreamInfo(record.workspaceId, true) != null) {
      return await this.keepIfOwnedElsewhere(record.handleId);
    }
    if (await this.isLiveWorkspaceTurn(record)) return "keep";
    // Not live in THIS backend's memory proves nothing about another backend that runs the turn
    // (#4446): settle only a handle whose live-owner lock this manager holds or can take now.
    if ((await this.acquireTurnOwnerLock(record.handleId)) !== "held") return "keep";
    // historyStalled: the restart pass timed out on this target's history read; reading it again
    // would wait on the same read.
    const recovered =
      options.historyStalled === true
        ? null
        : await this.recoverTerminalWorkspaceTurnFromHistory(record);
    if (recovered != null) {
      await this.settleRecoveredWorkspaceTurn(record, recovered, releaseRecoveryLock);
      return;
    }

    // Recovery reads can overlap a continuation start. Check live work again before the fallback.
    if (await this.isLiveWorkspaceTurn(record)) return "keep";
    // No runtime work remains. A missing history row must not keep a deferred handle active forever.
    const next: WorkspaceTurnTaskHandleRecord = {
      ...record,
      status: "interrupted",
      updatedAt: getIsoNow(),
      error: WORKSPACE_TURN_STALE_RESTART_ERROR,
    };
    await this.settleWorkspaceTurn({
      cause: { kind: "stale-restart" },
      releaseRecoveryLock,
      record,
      next,
      waiterSettlement: {
        status: "error",
        error: new Error(WORKSPACE_TURN_STALE_RESTART_ERROR),
      },
    });
  }

  /** Settles a stale turn with the ending its target's history holds. */
  private async settleRecoveredWorkspaceTurn(
    record: WorkspaceTurnTaskHandleRecord,
    recovered: WorkspaceTurnTaskHandleRecord,
    releaseRecoveryLock: () => Promise<void>
  ): Promise<void> {
    await this.settleWorkspaceTurn({
      cause: { kind: "stale-history-recovery" },
      releaseRecoveryLock,
      record,
      next: recovered,
      waiterSettlement:
        recovered.status === "completed"
          ? { status: "completed", result: this.buildWorkspaceTurnWaitResult(recovered) }
          : { status: "error", error: new Error(recovered.error ?? "Workspace turn failed") },
    });
  }

  /**
   * Whether the restart pass for disposable targets (redriveRestartedDisposableTurns) has yet to
   * decide this turn. Until it has, every reader counts the turn as live ("keep"): a drain or a
   * read can reach settleStaleWorkspaceTurn before task recovery runs (startup starts durable
   * watchers first), and only the pass may decide the turn. The reader starts the pass and never
   * awaits it: the pass itself reads turns through settleStaleWorkspaceTurn (deciding a turn
   * lists its target's own active turns) and takes the locks a reader may hold, so a reader that
   * awaited it could wait on itself. A kept target's turn keeps the stale path: the sweep settles
   * it interrupted, and the target's own startup auto-retry continues it.
   */
  private restartRedrivePending(record: WorkspaceTurnTaskHandleRecord): boolean {
    if (this.restartRedrivesDone || this.restartRedrivesDecided.has(record.handleId)) return false;
    const listed = this.restartRedriveCandidates.has(record.handleId);
    if (!listed && !this.isRestartedDisposableTurn(record)) return false;
    // Not awaited (see above). Task recovery awaits the same pass, bounded.
    void this.redriveRestartedDisposableTurns();
    return true;
  }

  /**
   * A turn running in a disposable target (the handle's disposableWorkspace marker) whose record
   * was last written before this backend started. The pass's own charge rewrites the record, so a
   * turn is a candidate once.
   */
  private isRestartedDisposableTurn(record: WorkspaceTurnTaskHandleRecord): boolean {
    return (
      record.disposableWorkspace === true &&
      record.status === "running" &&
      Date.parse(record.updatedAt) <= this.startedAtMs
    );
  }

  /**
   * Task recovery's re-drive of the turns a restart left running in disposable targets, run once
   * per backend by whichever comes first: task recovery, or a stale settlement of one of those
   * turns. The pass decides each itself: it goes on in place on its handle, as a running
   * sub-agent does, or the pass settles it through the stale settlement (interrupted) when
   * nothing can continue it. Never rejects; only task recovery awaits it.
   */
  redriveRestartedDisposableTurns(signal?: AbortSignal): Promise<void> {
    // Read at each candidate, so it applies when a reader started the pass before recovery.
    this.restartRedriveSignal ??= signal;
    this.restartRedrives ??= this.redriveRestartedTurns().catch((error: unknown) => {
      log.warn("Workspace turn restart re-drive failed", { error: getErrorMessage(error) });
    });
    return this.restartRedrives;
  }

  private async redriveRestartedTurns(): Promise<void> {
    let shutDown = false;
    try {
      const listed = await this.taskHandleStore.listAllWorkspaceTurns({ statuses: ["running"] });
      const records = listed.filter((record) => this.isRestartedDisposableTurn(record));
      for (const record of records) this.restartRedriveCandidates.add(record.handleId);
      for (const record of records) {
        // Shutdown began: the turns not decided yet stay running, and readers keep counting
        // them live, for the next startup's pass.
        shutDown = this.restartRedriveSignal?.aborted === true;
        if (shutDown) return;
        await this.decideRestartedTurn(record);
      }
    } finally {
      this.restartRedrivesDone = !shutDown;
    }
  }

  /**
   * Re-drives one candidate, or marks it decided and settles it as any stale turn is, so its
   * outcome never waits for a later sweep.
   */
  private async decideRestartedTurn(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    const outcome = await this.boundedRestartRedrive(record);
    // A turn left once shutdown began (its send failed for the shutdown) stays running and
    // undecided, so the next startup's pass re-drives it.
    if (outcome === "left" && this.restartRedriveSignal?.aborted === true) return;
    this.restartRedrivesDecided.add(record.handleId);
    if (outcome === "decided") return;
    if (outcome === "timeout") return await this.settleStalledRestartRedrive(record);
    // The pass's own record may be older than the store's (a failed send wrote its charge).
    const current = await this.taskHandleStore.getWorkspaceTurn(
      record.ownerWorkspaceId,
      record.handleId
    );
    if (current == null || !isActiveWorkspaceTurnTaskStatus(current.status)) return;
    await this.settleStaleWorkspaceTurn(current);
  }

  /**
   * The candidate's re-drive, bounded by restartRedriveDecisionMs. A decision that times out goes
   * on in the background, but once the candidate is decided it can no longer charge or take the
   * turn's owner lock (restartRedriveAnchors, chargeRestartRedrive), so it neither sends nor
   * writes the record.
   */
  private async boundedRestartRedrive(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<"decided" | "left" | "timeout"> {
    try {
      const raced = await raceWithAbortAndTimeout(this.redriveRestartedTurn(record), {
        timeoutMs: this.restartRedriveDecisionMs,
      });
      return raced.kind === "ok" ? raced.value : "timeout";
    } catch (error: unknown) {
      log.warn("Workspace turn restart re-drive failed", {
        handleId: record.handleId,
        error: getErrorMessage(error),
      });
      return "left";
    }
  }

  /**
   * A candidate whose decision timed out settles interrupted as a stale restart, without reading
   * its target's history again (that read is what stalled), when the record is still the pass's
   * snapshot. A changed record means its charge landed: the turn is registered and its send
   * goes on, as any send does.
   */
  private async settleStalledRestartRedrive(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    log.warn("Workspace turn restart re-drive timed out; settling the turn", {
      handleId: record.handleId,
      workspaceId: record.workspaceId,
      timeoutMs: this.restartRedriveDecisionMs,
    });
    // Under the settlement lock, so a charge already under way lands first and is seen.
    const unchanged = await this.workspaceTurnSettlementLocks.withLock(
      record.handleId,
      async () => {
        const current = await this.taskHandleStore.getWorkspaceTurn(
          record.ownerWorkspaceId,
          record.handleId
        );
        return current?.turnId === record.turnId && current.updatedAt === record.updatedAt;
      }
    );
    if (unchanged) await this.settleStaleWorkspaceTurn(record, { historyStalled: true });
  }

  /**
   * One restarted turn. Live work in the target (a watcher's wake turn inherits the open turn's
   * correlation) and a deferred turn already continue it: the handle is registered and nothing
   * is sent. Left to the stale settlement: a gone or archived target, a gone owner, a target or
   * owner a hard Stop holds, no anchor row of the turn, an ending history already holds, another
   * backend's turn, or a send that fails. A spent recovery budget settles the turn error.
   */
  private async redriveRestartedTurn(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<"decided" | "left"> {
    // Before any registration: a turn under a stopped workspace is left to the stale settlement.
    if (!(await this.restartRedriveAllowed(record))) return "left";
    if (await this.restartedTurnGoesOn(record)) {
      await this.registerIfTurnOwner(record);
      return "decided";
    }
    const anchors = await this.restartRedriveAnchors(record);
    if (anchors == null) return "left";
    const charge = await this.chargeRestartRedrive(record);
    if (charge === "stale") return "left";
    if (charge === "exhausted") {
      await this.settleSpentRestartRedrive(record);
      return "decided";
    }
    this.registerRestartedTurn(record);
    const sent = await this.sendRestartPrompt(record, anchors, charge);
    if (sent.success) return "decided";
    this.unregisterRestartedTurn(record);
    return "left";
  }

  /**
   * Whether the turn goes on without a restart prompt: live work in its target continues it, or
   * it is deferred. A deferred turn's stream has ended and it waits on background work (nested
   * turns, descendants), with its ending in history: the stale path settles it from that ending
   * once nothing blocks it (isLiveWorkspaceTurn).
   */
  private async restartedTurnGoesOn(record: WorkspaceTurnTaskHandleRecord): Promise<boolean> {
    if ((record.deferredMessageIds?.length ?? 0) > 0) return true;
    return await this.isLiveWorkspaceTurn(record);
  }

  /**
   * The turn's anchor rows, when history holds no ending of it yet and this backend owns it;
   * else null.
   */
  private async restartRedriveAnchors(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<MuxMessage[] | null> {
    const anchors = await this.readTurnAnchors(record);
    if (anchors.length === 0) return null;
    if ((await this.recoverTerminalWorkspaceTurnFromHistory(record)) != null) return null;
    // Decided already: this decision timed out, and the pass settled the turn without it.
    if (this.restartRedrivesDecided.has(record.handleId)) return null;
    return (await this.acquireTurnOwnerLock(record.handleId)) === "held" ? anchors : null;
  }

  /**
   * The target is there and not archived, the owner is there, and no hard Stop holds the target,
   * the owner or any of the owner's creators: a workspace stopped before a restart stays
   * stopped, with every turn under it. The Stop of a creator may not have reached the turns
   * under it when the previous run ended.
   */
  private async restartRedriveAllowed(record: WorkspaceTurnTaskHandleRecord): Promise<boolean> {
    const cfg = this.config.loadConfigOrDefault();
    const target = findWorkspaceEntry(cfg, record.workspaceId)?.workspace;
    if (target == null || isWorkspaceArchived(target.archivedAt, target.unarchivedAt)) return false;
    if (findWorkspaceEntry(cfg, record.ownerWorkspaceId) == null) return false;
    for (const workspaceId of restartStopScope(cfg, record)) {
      if (await this.taskHost.isWorkspaceHardStopped(workspaceId)) return false;
    }
    return true;
  }

  /** The turn's anchor rows in its target's history (isWorkspaceTurnAnchorForRecord). */
  private async readTurnAnchors(record: WorkspaceTurnTaskHandleRecord): Promise<MuxMessage[]> {
    const history = await this.historyService.getHistoryFromLatestBoundary(record.workspaceId);
    if (!history.success) return [];
    return history.data.filter(
      (message) =>
        message.role === "user" &&
        this.isWorkspaceTurnAnchorForRecord(record, {
          role: message.role,
          metadata: message.metadata as Record<string, unknown> | undefined,
        })
    );
  }

  /** A turn whose restarts spent its recovery budget ends with an error. */
  private async settleSpentRestartRedrive(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    const error = recoveryLimitErrorMessage("final_response", undefined);
    await this.settleWorkspaceTurn({
      cause: { kind: "stale-restart" },
      record,
      next: { ...record, status: "error", updatedAt: getIsoNow(), error },
      waiterSettlement: { status: "error", error: new Error(error) },
    });
  }

  /** Charges the re-drive to the turn's recovery budget before the send (as askTurnToFinish does). */
  private async chargeRestartRedrive(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<{ stopEpoch: number } | "exhausted" | "stale"> {
    return await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
      // A decision that timed out never charges: the pass has settled the turn or will.
      if (this.restartRedrivesDecided.has(record.handleId)) return "stale";
      // #5362: read, check and write under the handle's publication lock, which another
      // backend's Stop (interruptWorkspaceTurn) also takes, so the charge never writes `running`
      // over a Stop persisted after its read.
      return await this.taskHandleStore.withWorkspaceTurnPublicationLock(
        record.handleId,
        async (lock) => {
          const current = await this.taskHandleStore.getWorkspaceTurn(
            record.ownerWorkspaceId,
            record.handleId
          );
          if (current?.turnId !== record.turnId || current.updatedAt !== record.updatedAt) {
            return "stale";
          }
          const attempts = current.recoveryAttempts ?? 0;
          if (attempts >= MAX_TASK_RECOVERY_ATTEMPTS) return "exhausted";
          await lock.assertStillOwned();
          await this.taskHandleStore.upsertWorkspaceTurn({
            ...current,
            updatedAt: getIsoNow(),
            recoveryAttempts: attempts + 1,
          });
          return { stopEpoch: this.taskHost.getWorkspaceStopEpoch(record.workspaceId) };
        }
      );
    });
  }

  private unregisterRestartedTurn(record: WorkspaceTurnTaskHandleRecord): void {
    if (
      this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId)?.handleId ===
      record.handleId
    ) {
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(record.workspaceId);
    }
  }

  /**
   * Registers a turn that goes on without a prompt once this backend holds its live-owner lock,
   * kept as restartRedriveAnchors keeps it: another backend's pass cannot see this backend's
   * live work, and the lock is what leaves the turn to it. Held elsewhere: that backend runs the
   * turn, so this one neither registers, sends nor settles it ("decided"); readers keep it
   * through keepIfOwnedElsewhere.
   */
  private async registerIfTurnOwner(record: WorkspaceTurnTaskHandleRecord): Promise<void> {
    if ((await this.acquireTurnOwnerLock(record.handleId)) === "held") {
      this.registerRestartedTurn(record);
    }
  }

  private registerRestartedTurn(record: WorkspaceTurnTaskHandleRecord): void {
    this.activeWorkspaceTurnHandleByWorkspaceId.set(record.workspaceId, {
      handleId: record.handleId,
      ownerWorkspaceId: record.ownerWorkspaceId,
      accepted: true,
      createdAt: record.createdAt,
    });
  }

  /**
   * The restart prompt, sent into the turn as its recovery prompt is
   * (sendWorkspaceTurnRecoveryPrompt): the turn's correlation, the launch's agent pin, model,
   * agent and thinking level, hidden (synthetic, not uiVisible), and accepted before its stream
   * starts, so startup is not held by it.
   */
  private async sendRestartPrompt(
    record: WorkspaceTurnTaskHandleRecord,
    anchors: readonly MuxMessage[],
    charge: { stopEpoch: number }
  ): Promise<Result<void, SendMessageError>> {
    const launch = restartLaunchOf(anchors);
    const result = await this.workspaceService.sendMessage(
      record.workspaceId,
      WORKSPACE_TURN_RESTART_PROMPT,
      {
        ...turnLaunchAgentPin(anchors.map((anchor) => anchor.metadata?.retrySendOptions)),
        model: launch.model ?? record.modelString ?? defaultModel,
        agentId: launch.agentId ?? TASK_RECOVERY_FALLBACK_AGENT_ID,
        ...(launch.thinkingLevel != null ? { thinkingLevel: launch.thinkingLevel } : {}),
        muxMetadata: this.buildWorkspaceTurnMuxMetadata(record),
        // The prompt continues the turn: it must not save the turn's agent on its target.
        skipAiSettingsPersistence: true,
        queueDispatchMode: "turn-end",
      },
      {
        acceptanceOrigin: "automatic",
        synthetic: true,
        agentInitiated: true,
        workspaceTurnContinuation: true,
        startStreamInBackground: true,
        admissionStale: this.recoveryPromptAdmissionStale(record, charge.stopEpoch),
        // An automatic send is not the user's attention: resetAutoResumeCount would clear the
        // target's auto-resume budget and its Stop latch, which a hard Stop restored at startup
        // refills. Only the user or the owner may lift a Stop.
        skipAutoResumeReset: true,
        onAcceptedPreStreamFailure: (sendError) =>
          this.settleRestartStreamStartFailure(record, sendError),
      }
    );
    if (!result.success) {
      log.warn("Workspace turn restart prompt was not sent", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        error: formatSendMessageError(result.error).message,
      });
    }
    return result;
  }

  /**
   * The restart prompt was accepted, then its stream could not start: the turn ends as a launch
   * that fails there does (createWorkspaceTurn's onAcceptedPreStreamFailure), which also drops
   * its registration and tells its owner.
   */
  private async settleRestartStreamStartFailure(
    record: WorkspaceTurnTaskHandleRecord,
    sendError: SendMessageError
  ): Promise<void> {
    const current = await this.taskHandleStore.getWorkspaceTurn(
      record.ownerWorkspaceId,
      record.handleId
    );
    if (current?.turnId !== record.turnId || !isActiveWorkspaceTurnTaskStatus(current.status)) {
      return;
    }
    const error = formatSendMessageError(sendError).message;
    await this.settleWorkspaceTurn({
      cause: { kind: "pre-stream-failure" },
      record: current,
      next: { ...current, status: "error", updatedAt: getIsoNow(), error },
      waiterSettlement: { status: "error", error: new Error(error) },
    });
  }

  /**
   * Read-only: "keep" when another live backend holds the handle's live-owner lock (an unreadable
   * lock counts as held, fail closed). Never takes the lock: the caller is not settling.
   */
  private async keepIfOwnedElsewhere(handleId: string): Promise<"keep" | undefined> {
    if (this.turnOwnerLocks.has(handleId)) return undefined;
    const lock = await this.historyService.locks.inspectCrossProcessLock(
      workspaceTurnOwnerLockPath(this.config.rootDir, handleId)
    );
    return lock.state === "held" ? "keep" : undefined;
  }

  /**
   * A withdrawn owner/peer continuation (#5261) can orphan a stream end that deferred to it.
   * Callers run this once the target is idle; "retry" means other session turn work is still
   * pending, so the caller should wait for idle again before retrying.
   */
  async reconcileWithdrawnWorkspaceTurnContinuation(
    workspaceId: string,
    muxMetadata: WorkspaceTurnMuxMetadata
  ): Promise<"retry" | "done"> {
    assert(workspaceId.length > 0, "reconcileWithdrawnWorkspaceTurnContinuation requires id");
    const readDeferredRecord = async () => {
      const record = await this.taskHandleStore.getWorkspaceTurn(
        muxMetadata.ownerWorkspaceId,
        muxMetadata.taskHandleId
      );
      return record?.workspaceId === workspaceId &&
        record.turnId === muxMetadata.turnId &&
        isActiveWorkspaceTurnTaskStatus(record.status) &&
        (record.deferredMessageIds?.length ?? 0) > 0
        ? record
        : undefined;
    };
    const record = await readDeferredRecord();
    if (record == null) return "done";
    await this.settleStaleWorkspaceTurn(record);
    // Non-runtime blockers (descendants, workflows, nested turns) keep the turn live and continue
    // it through their own correlated continuations, so only runtime work warrants a retry.
    const hasSessionTurnWork =
      this.aiService.isStreaming(workspaceId) ||
      this.workspaceService.hasPendingQueuedOrPreparingTurn(workspaceId);
    return hasSessionTurnWork && (await readDeferredRecord()) != null ? "retry" : "done";
  }

  /**
   * countActiveWorkspaceTurns over one global scan, plus whether that scan read every owner
   * directory (see TaskHandleStore.scanAllWorkspaceTurns).
   */
  async countActiveWorkspaceTurnsInGlobalScan(): Promise<{ count: number; complete: boolean }> {
    const scan = await this.taskHandleStore.scanAllWorkspaceTurns({
      statuses: COUNTED_WORKSPACE_TURN_STATUSES,
    });
    return { count: await this.countActiveWorkspaceTurns(scan.records), complete: scan.complete };
  }

  /**
   * A new turn's workspace: a scratch chat, the owner's checkout (isolation "none") or a new one,
   * with what its init can still write into its checkout (CreatedTargetInitWrites).
   */
  private async createWorkspaceTurnTarget(params: {
    ownerWorkspaceId: string;
    owner: WorkspaceMetadata;
    ownerIsScratch: boolean;
    isolation: TaskIsolation | null | undefined;
    branchName: string | null | undefined;
    trunkBranch: string;
    title: string;
    tags: Record<string, string>;
    defaultUnrelatedConsent: "caller-finalizes" | "none";
    delegatedCreation: { handleId: string; ownerWorkspaceId: string };
    /**
     * The turn's agent asks for no .xum/init hook (subagent.skip_init_hook). Only a new checkout
     * runs the hook: a shared checkout and a scratch chat never run one.
     */
    skipInitHook: boolean;
  }): Promise<
    Result<
      {
        metadata: FrontendWorkspaceMetadata;
        createdBranch?: boolean;
        branchName?: string;
        initWrites: CreatedTargetInitWrites;
      },
      string
    >
  > {
    const { owner, title, tags, trunkBranch, defaultUnrelatedConsent, delegatedCreation } = params;
    if (params.ownerIsScratch) {
      // A scratch chat is materialized once createScratch resolves (plain directory, no init).
      const scratch = await this.workspaceService.createScratch(title, tags, {
        defaultUnrelatedConsent,
        delegatedCreation,
      });
      return withInitWrites(scratch, "nothing");
    }
    // Shared where a sub-agent's isolation "none" is: worktree and SSH owners (multi-project
    // owners were refused). Elsewhere the default applies, as for a sub-agent.
    if (
      params.isolation === "none" &&
      runtimeModeSupportsSharedTaskWorkspace(getRuntimeType(owner.runtimeConfig))
    ) {
      const shared = await this.workspaceService.createSharedCheckout(params.ownerWorkspaceId, {
        title,
        tags,
        trunkBranch,
        defaultUnrelatedConsent,
        delegatedCreation,
      });
      return withInitWrites(shared, "nothing");
    }
    const created = await this.workspaceService.create(
      owner.projectPath,
      params.branchName ?? undefined,
      trunkBranch,
      title,
      owner.runtimeConfig,
      owner.subProjectPath,
      false,
      tags,
      // The agentId validation below reads the target checkout under the task mutex, so
      // a local worktree must be populated before create() resolves. The default consent is
      // granted when this turn settles (afterHandleWrite); disposable targets never get it.
      {
        awaitMaterialization: true,
        defaultUnrelatedConsent,
        // Binds the row to this handle and owner until the record below persists (#4983).
        delegatedCreation,
        skipInitHook: params.skipInitHook,
      }
    );
    return withInitWrites(created, newCheckoutInitWrites(owner.runtimeConfig, params.skipInitHook));
  }

  /**
   * Records a target's HEAD as the base of its running patch (taskBaseCommitSha), as a sub-agent's
   * launch reads it once its fork made the checkout: before the first prompt can commit. SSH and
   * Docker make a created target's checkout in the init create() started, so the read waits for
   * that checkout and every tool waits for the read (InitStateManager.runWhenCheckoutReady). A
   * read that fails records nothing, and a target with no base makes no patch. One on its owner's
   * checkout has no patch, and a scratch chat no HEAD.
   */
  private async recordTargetBase(
    ownerWorkspaceId: string,
    targetWorkspaceId: string,
    created?: FrontendWorkspaceMetadata
  ): Promise<void> {
    if (!this.targetLacksBase(ownerWorkspaceId, targetWorkspaceId)) return;
    const readBase = () => this.readTargetBase(targetWorkspaceId, created);
    if (!this.initStateManager.runWhenCheckoutReady(targetWorkspaceId, readBase)) await readBase();
  }

  /** A turn's own target (no parent) off its owner's checkout, with no base recorded yet. */
  private targetLacksBase(ownerWorkspaceId: string, targetWorkspaceId: string): boolean {
    const target = findWorkspaceEntry(this.config.loadConfigOrDefault(), targetWorkspaceId);
    return (
      target != null &&
      target.workspace.parentWorkspaceId == null &&
      coerceNonEmptyString(target.workspace.taskBaseCommitSha) == null &&
      !this.workspaceTurnTargetSharesOwnerCheckout(targetWorkspaceId, ownerWorkspaceId)
    );
  }

  private async readTargetBase(
    targetWorkspaceId: string,
    created: FrontendWorkspaceMetadata | undefined
  ): Promise<void> {
    const row = findWorkspaceEntry(this.config.loadConfigOrDefault(), targetWorkspaceId);
    const target = row != null ? baseReadTarget(row, created?.runtimeConfig) : undefined;
    if (target == null) return;
    const base = await tryReadGitHeadCommitSha(
      createRuntimeForWorkspace(target),
      target.namedWorkspacePath
    );
    if (base == null) return;
    await this.taskHost.editWorkspaceEntry(
      targetWorkspaceId,
      (workspace) => {
        workspace.taskBaseCommitSha = base;
      },
      { allowMissing: true }
    );
  }

  async countActiveWorkspaceTurns(
    records?: readonly WorkspaceTurnTaskHandleRecord[]
  ): Promise<number> {
    const candidateWorkspaceTurns =
      records ??
      (await this.taskHandleStore.listAllWorkspaceTurns({
        statuses: COUNTED_WORKSPACE_TURN_STATUSES,
      }));
    let count = 0;
    const countedWorkspaceIds = new Set<string>();
    const queuedRecords: WorkspaceTurnTaskHandleRecord[] = [];
    for (const record of candidateWorkspaceTurns) {
      if (!this.isActiveWorkspaceTurn(record)) {
        continue;
      }
      if (
        !(await this.isLiveWorkspaceTurn(record)) &&
        (await this.settleStaleWorkspaceTurn(record)) !== "keep"
      ) {
        continue;
      }
      if (record.status === "queued") {
        queuedRecords.push(record);
        continue;
      }
      count += 1;
      countedWorkspaceIds.add(record.workspaceId);
    }
    for (const record of queuedRecords) {
      if (countedWorkspaceIds.has(record.workspaceId)) {
        continue;
      }
      count += 1;
      countedWorkspaceIds.add(record.workspaceId);
    }
    return count;
  }

  async listActiveWorkspaceTurnTaskIdsForOwner(ownerWorkspaceId: string): Promise<string[]> {
    const records = await this.taskHandleStore.listWorkspaceTurns(ownerWorkspaceId);
    const taskIds: string[] = [];
    for (const record of records) {
      if (isActiveWorkspaceTurnTaskStatus(record.status)) {
        if (
          !(await this.isLiveWorkspaceTurn(record)) &&
          (await this.settleStaleWorkspaceTurn(record)) !== "keep"
        ) {
          continue;
        }
        taskIds.push(record.handleId);
        continue;
      }
      // A stale settled handle whose child is actively retrying the same turn is live
      // delegated work: revive it here too, so the parent's turn-end blocker scan cannot
      // finish while the child is still running. Cheap for historical handles — reconcile
      // short-circuits on in-memory runtime checks before touching history.
      if (
        (record.status === "interrupted" || record.status === "error") &&
        isSelfHealEligibleSettledWorkspaceTurn(record)
      ) {
        const latest = await this.reconcileSettledWorkspaceTurn(record, {
          repairFromHistory: false,
        });
        if (latest != null && isActiveWorkspaceTurnTaskStatus(latest.status)) {
          taskIds.push(latest.handleId);
        }
      }
    }
    return taskIds;
  }

  /**
   * Filter active workspace-turn handle IDs down to those whose persisted
   * attention policy still blocks the owner's turn-end. `notify_on_terminal`
   * handles are non-blocking; their terminal output is delivered via wake-up.
   */
  async listBlockingWorkspaceTurnTaskIds(
    ownerWorkspaceId: string,
    handleIds: string[]
  ): Promise<string[]> {
    if (handleIds.length === 0) {
      return [];
    }
    const blocking: string[] = [];
    for (const handleId of handleIds) {
      const record = await this.taskHandleStore.getWorkspaceTurn(ownerWorkspaceId, handleId);
      if (resolveBackgroundWorkAttentionPolicy(record?.attentionPolicy) !== "notify_on_terminal") {
        blocking.push(handleId);
      }
    }
    return blocking;
  }

  private buildWorkspaceTurnMuxMetadata(
    record: Pick<WorkspaceTurnTaskHandleRecord, "handleId" | "ownerWorkspaceId" | "turnId">
  ): WorkspaceTurnMuxMetadata {
    return {
      type: "workspace-turn-task",
      taskHandleId: record.handleId,
      ownerWorkspaceId: record.ownerWorkspaceId,
      turnId: record.turnId,
    };
  }

  getWorkspaceTurnMetadataFromValue(
    muxMetadata: unknown
  ): { taskHandleId: string; ownerWorkspaceId: string; turnId: string } | null {
    return parseWorkspaceTurnTaskCorrelation(muxMetadata);
  }

  private getWorkspaceTurnMetadata(
    event: StreamEndEvent
  ): { taskHandleId: string; ownerWorkspaceId: string; turnId: string } | null {
    return this.getWorkspaceTurnMetadataFromValue(event.metadata.muxMetadata);
  }

  private buildWorkspaceTurnReportMarkdown(event: StreamEndEvent): string {
    const textRuns: string[] = [];
    let currentTextRun: string[] = [];
    const flushTextRun = () => {
      const text = currentTextRun.join("");
      if (text.length > 0) {
        textRuns.push(text);
      }
      currentTextRun = [];
    };

    for (const part of event.parts) {
      if (part.type === "text") {
        // Adjacent text parts are provider stream deltas; concatenate them exactly so token
        // boundaries do not become arbitrary Markdown line breaks.
        currentTextRun.push(part.text);
      } else {
        // A tool or reasoning part separates rendered text blocks. Preserve that boundary when
        // projecting the turn into one report body instead of running the blocks together.
        flushTextRun();
      }
    }
    flushTextRun();

    const text = textRuns.join("\n\n").trim();
    return text.length > 0 ? text : "Workspace turn completed without final text output.";
  }

  private buildWorkspaceTurnFinalMessageRef(event: StreamEndEvent): WorkspaceTurnFinalMessageRef {
    const textCharCount = event.parts
      .filter(
        (part): part is Extract<(typeof event.parts)[number], { type: "text" }> =>
          part.type === "text"
      )
      .reduce((sum, part) => sum + part.text.length, 0);
    const usage = event.metadata.usage;
    return {
      messageId: event.messageId,
      model: event.metadata.model,
      agentId: event.metadata.agentId,
      finishReason: event.metadata.finishReason,
      ...(usage != null
        ? {
            usageSummary: {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.totalTokens,
            },
          }
        : {}),
      partCount: event.parts.length,
      textCharCount,
    };
  }

  private buildWorkspaceTurnStreamEndEventFromHistory(
    record: WorkspaceTurnTaskHandleRecord,
    message: MuxMessage
  ): StreamEndEvent | null {
    if (message.role !== "assistant" || message.metadata?.partial === true) {
      return null;
    }
    const metadata = this.getWorkspaceTurnMetadataFromValue(message.metadata?.muxMetadata);
    if (
      metadata == null ||
      metadata.taskHandleId !== record.handleId ||
      metadata.ownerWorkspaceId !== record.ownerWorkspaceId ||
      metadata.turnId !== record.turnId
    ) {
      return null;
    }
    return {
      type: "stream-end",
      workspaceId: record.workspaceId,
      messageId: message.id,
      metadata: {
        ...message.metadata,
        model: coerceNonEmptyString(message.metadata?.model) ?? record.modelString ?? defaultModel,
      },
      parts: message.parts as StreamEndEvent["parts"],
    };
  }

  private buildTerminalWorkspaceTurnRecordFromEvent(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    options: { supersedeEvidence: QueueCutSupersedeEvidence }
  ): WorkspaceTurnTaskHandleRecord {
    const baseRecord = { ...record };
    delete baseRecord.error;
    delete baseRecord.deferredMessageIds;
    // Persisted queue decisions remain authoritative after the cutter leaves the queue.
    if (event.metadata.finishReason === "tool-calls" && options.supersedeEvidence != null) {
      const evidence = options.supersedeEvidence;
      const error =
        evidence.kind === "same_owner_follow_up"
          ? buildOwnerFollowUpSupersededError(evidence.successorHandleId)
          : evidence.kind === "preserved"
            ? evidence.error
            : WORKSPACE_TURN_SUPERSEDED_BY_NEW_INPUT_ERROR;
      return {
        ...baseRecord,
        status: "interrupted",
        updatedAt: getIsoNow(),
        messageId: event.messageId,
        error,
        finalMessageRef: this.buildWorkspaceTurnFinalMessageRef(event),
        finalMessage: {
          messageId: event.messageId,
          metadata: event.metadata,
        },
      };
    }
    // Truncated/non-stop provider finishes are partial output, not a completed delegated turn.
    if (
      event.metadata.finishReason != null &&
      event.metadata.finishReason !== "stop" &&
      event.metadata.stopCause?.kind !== "required-tool"
    ) {
      return {
        ...baseRecord,
        status: "error",
        updatedAt: getIsoNow(),
        messageId: event.messageId,
        error:
          event.metadata.finishReason === "tool-calls"
            ? this.describeIncompleteToolStop(event)
            : `Workspace turn ended before completion (finishReason: ${event.metadata.finishReason})`,
        finalMessageRef: this.buildWorkspaceTurnFinalMessageRef(event),
        finalMessage: {
          messageId: event.messageId,
          metadata: event.metadata,
        },
      };
    }
    return this.buildCompletedWorkspaceTurnRecord(
      baseRecord,
      event,
      this.buildWorkspaceTurnReportMarkdown(event)
    );
  }

  /** The record of a turn this stream end completes with `reportMarkdown`. */
  private buildCompletedWorkspaceTurnRecord(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    reportMarkdown: string
  ): WorkspaceTurnTaskHandleRecord {
    const baseRecord = { ...record };
    delete baseRecord.error;
    delete baseRecord.deferredMessageIds;
    return {
      ...baseRecord,
      status: "completed",
      updatedAt: getIsoNow(),
      messageId: event.messageId,
      reportMarkdown,
      finalMessageRef: this.buildWorkspaceTurnFinalMessageRef(event),
      finalMessage: {
        messageId: event.messageId,
        metadata: event.metadata,
      },
    };
  }

  /** The record of a turn this stream end fails with `error`. */
  private buildErroredWorkspaceTurnRecord(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    error: string
  ): WorkspaceTurnTaskHandleRecord {
    const baseRecord = { ...record };
    delete baseRecord.deferredMessageIds;
    return {
      ...baseRecord,
      status: "error",
      updatedAt: getIsoNow(),
      messageId: event.messageId,
      error,
      finalMessageRef: this.buildWorkspaceTurnFinalMessageRef(event),
      finalMessage: {
        messageId: event.messageId,
        metadata: event.metadata,
      },
    };
  }

  private isIntermediateToolStop(
    metadata: Pick<StreamEndEvent["metadata"], "finishReason" | "stopCause"> | undefined
  ): boolean {
    return isIntermediateToolStopMetadata(metadata);
  }

  private describeIncompleteToolStop(event: StreamEndEvent): string {
    const cause = event.metadata.stopCause;
    if (cause == null) {
      log.warn("Workspace turn tool-calls stop has unknown cause", {
        workspaceId: event.workspaceId,
        messageId: event.messageId,
        muxMetadata: event.metadata.muxMetadata,
      });
      return "Workspace turn incomplete: unknown stop cause; no correlated continuation found.";
    }
    if (cause.kind === "queued-input") {
      return `Workspace turn continuation unavailable after queue stop (entryId: ${cause.entryId}).`;
    }
    if (cause.kind === "context-budget") {
      return `Workspace turn incomplete: context budget ${cause.decision}; no continuation remains.`;
    }
    return "Workspace turn incomplete: step limit reached.";
  }

  private isDeferredWorkspaceTurnMessage(
    record: WorkspaceTurnTaskHandleRecord,
    messageId: string
  ): boolean {
    assert(messageId.length > 0, "isDeferredWorkspaceTurnMessage requires messageId");
    return record.deferredMessageIds?.includes(messageId) === true;
  }

  private async recoverTerminalWorkspaceTurnFromHistory(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const historyResult = await this.historyService.getHistoryFromLatestBoundary(
      record.workspaceId
    );
    if (!historyResult.success) {
      log.warn("Workspace turn stale recovery could not read history", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        error: historyResult.error,
      });
      return null;
    }

    const allowDeferredMessages = !(await this.hasActiveWorkspaceTurnDeferredBlockers(record));
    for (const message of historyResult.data.toReversed()) {
      if (this.isDeferredWorkspaceTurnMessage(record, message.id) && !allowDeferredMessages) {
        continue;
      }
      const event = this.buildWorkspaceTurnStreamEndEventFromHistory(record, message);
      if (event != null) {
        const supersedeEvidence = this.getQueueCutSupersedeEvidence(event, record, {
          activeStream: undefined,
          cutter: undefined,
          hasPendingQueuedOrPreparingTurn: false,
        });
        const correlation = this.getWorkspaceTurnMetadata(event);
        if (
          supersedeEvidence == null &&
          correlation != null &&
          this.hasSameTurnContinuation(event, correlation)
        )
          return null;
        // An unfinished ending recovers nothing: the caller settles the turn interrupted.
        return await this.buildTerminalRecordFromHistoryEnding(record, event, {
          supersedeEvidence,
        });
      }
    }
    return null;
  }

  async markWorkspaceTurnStreamEndDeferred(event: StreamEndEvent): Promise<void> {
    const metadata = this.getWorkspaceTurnMetadata(event);
    if (metadata == null) {
      return;
    }
    await this.workspaceTurnSettlementLocks.withLock(metadata.taskHandleId, async () => {
      const record = await this.taskHandleStore.getWorkspaceTurn(
        metadata.ownerWorkspaceId,
        metadata.taskHandleId
      );
      if (
        record == null ||
        record.workspaceId !== event.workspaceId ||
        record.turnId !== metadata.turnId ||
        !this.isActiveWorkspaceTurn(record) ||
        this.isDeferredWorkspaceTurnMessage(record, event.messageId)
      ) {
        return;
      }
      await this.taskHandleStore.upsertWorkspaceTurn({
        ...record,
        updatedAt: getIsoNow(),
        deferredMessageIds: [...(record.deferredMessageIds ?? []), event.messageId],
      });
    });
  }

  resolveWorkspaceTurnMuxMetadataForStreamEnd(
    event: StreamEndEvent
  ): WorkspaceTurnMuxMetadata | undefined {
    const metadata = this.getWorkspaceTurnMetadata(event);
    if (metadata == null) {
      return undefined;
    }
    return {
      type: "workspace-turn-task",
      ...metadata,
    };
  }

  private isWorkspaceTurnAnchorForRecord(
    record: WorkspaceTurnTaskHandleRecord,
    message: HistoryControlRow
  ): boolean {
    const muxMetadata = message.metadata?.muxMetadata;
    if (!isPlainObject(muxMetadata)) return false;
    // A workspace-turn-task row, or the wake row that reactivated an inactive sub-agent.
    const correlation = parseWorkspaceTurnTaskCorrelation(muxMetadata);
    if (correlation != null) {
      return (
        correlation.taskHandleId === record.handleId &&
        correlation.ownerWorkspaceId === record.ownerWorkspaceId &&
        correlation.turnId === record.turnId
      );
    }
    if (muxMetadata.type === "compaction-summary" && isPlainObject(muxMetadata.pendingFollowUp)) {
      const preserved = muxMetadata.pendingFollowUp?.workspaceTurnMetadata;
      return (
        isPlainObject(preserved) &&
        preserved.taskHandleId === record.handleId &&
        preserved.ownerWorkspaceId === record.ownerWorkspaceId &&
        preserved.turnId === record.turnId
      );
    }
    return false;
  }

  private async interruptWorkspaceTurnFromUncorrelatedStreamEnd(
    event: StreamEndEvent
  ): Promise<boolean> {
    const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(event.workspaceId);
    if (active == null) {
      return false;
    }
    const record = await this.taskHandleStore.getWorkspaceTurn(
      active.ownerWorkspaceId,
      active.handleId
    );
    if (record == null) {
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(event.workspaceId);
      log.warn("Ignoring missing uncorrelated workspace turn stream-end handle", {
        workspaceId: event.workspaceId,
        taskHandleId: active.handleId,
      });
      return true;
    }
    if (record.workspaceId !== event.workspaceId) {
      log.warn("Ignoring out-of-scope uncorrelated workspace turn stream-end", {
        workspaceId: event.workspaceId,
        taskHandleId: record.handleId,
      });
      return false;
    }
    if (record.status !== "starting" && record.status !== "running") {
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(event.workspaceId);
      return true;
    }

    const historyResult = await this.historyService.getControlEvidenceFromLatestBoundary(
      event.workspaceId
    );
    if (!historyResult.success) {
      log.warn("Could not compare uncorrelated stream-end history for workspace turn", {
        workspaceId: event.workspaceId,
        handleId: record.handleId,
        error: historyResult.error,
      });
      await this.settleWorkspaceTurnSupersededFromUncorrelatedStreamEnd(record, event, {
        kind: "uncorrelated-conservative-fallback",
        reason: "history-read-failed",
      });
      return true;
    }

    let streamEndIndex = -1;
    let turnAnchorIndex = -1;
    for (const [index, message] of historyResult.data.entries()) {
      if (message.id === event.messageId) {
        streamEndIndex = index;
      }
      if (this.isWorkspaceTurnAnchorForRecord(record, message)) {
        turnAnchorIndex = index;
      }
    }

    if (streamEndIndex === -1 || turnAnchorIndex === -1) {
      await this.settleWorkspaceTurnSupersededFromUncorrelatedStreamEnd(record, event, {
        kind: "uncorrelated-conservative-fallback",
        reason: streamEndIndex === -1 ? "missing-stream-end" : "missing-turn-anchor",
      });
      return true;
    }
    if (streamEndIndex < turnAnchorIndex) {
      log.debug("Ignoring stale uncorrelated stream-end before queued workspace turn prompt", {
        workspaceId: event.workspaceId,
        taskHandleId: record.handleId,
        streamEndMessageId: event.messageId,
      });
      return true;
    }

    const manualSupersessionInput = historyResult.data
      .slice(turnAnchorIndex + 1, streamEndIndex)
      .find(isManualChildWorkspaceInput);
    if (manualSupersessionInput) {
      // Readable JSON can still contain a malformed message ID. Preserve conservative
      // interruption without inventing manual evidence or letting corrupt history strand waiters.
      const messageId = manualSupersessionInput.id;
      await this.settleWorkspaceTurnSupersededFromUncorrelatedStreamEnd(
        record,
        event,
        typeof messageId === "string" && coerceNonEmptyString(messageId) != null
          ? { kind: "manual-supersession", messageId }
          : { kind: "uncorrelated-conservative-fallback", reason: "invalid-manual-input-id" }
      );
    }
    return true;
  }

  private async settleWorkspaceTurnSupersededFromUncorrelatedStreamEnd(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    cause: Extract<
      WorkspaceTurnSettlementCause,
      { kind: "manual-supersession" | "uncorrelated-conservative-fallback" }
    >
  ): Promise<void> {
    const error = "Workspace turn superseded by an uncorrelated workspace stream-end";
    const next: WorkspaceTurnTaskHandleRecord = {
      ...record,
      status: "interrupted",
      updatedAt: getIsoNow(),
      messageId: event.messageId,
      error,
    };
    delete next.deferredMessageIds;
    await this.settleWorkspaceTurn({
      cause,
      record,
      next,
      waiterSettlement: { status: "error", error: new Error(error) },
    });
  }

  private matchesWorkspaceTurnRecord(
    record: WorkspaceTurnTaskHandleRecord,
    value: unknown
  ): boolean {
    const correlation = this.getWorkspaceTurnMetadataFromValue(value);
    return (
      correlation?.taskHandleId === record.handleId &&
      correlation.ownerWorkspaceId === record.ownerWorkspaceId &&
      correlation.turnId === record.turnId
    );
  }

  /**
   * Whether a continuation of this exact delegated turn is pending or streaming.
   * Pending entries must carry the same correlation metadata as the ended stream.
   */
  private hasSameTurnContinuation(
    event: Pick<StreamEndEvent, "workspaceId" | "messageId">,
    correlation: { taskHandleId: string; ownerWorkspaceId: string; turnId: string }
  ): boolean {
    if (
      this.workspaceService.hasPendingWorkspaceTurnContinuation(event.workspaceId, {
        type: "workspace-turn-task",
        ...correlation,
      })
    ) {
      return true;
    }
    const activeStream = this.streamManager?.getStreamInfo(event.workspaceId, true);
    if (activeStream == null || activeStream.messageId === event.messageId) {
      return false;
    }
    const activeCorrelation = this.getWorkspaceTurnMetadataFromValue(activeStream.muxMetadata);
    return (
      activeCorrelation != null &&
      activeCorrelation.taskHandleId === correlation.taskHandleId &&
      activeCorrelation.ownerWorkspaceId === correlation.ownerWorkspaceId &&
      activeCorrelation.turnId === correlation.turnId
    );
  }

  /**
   * Attribution of the superseding queued input that cut this stream, when it
   * is still visible live: queued/preparing/dispatching/auto-retrying in the
   * child session, or already streaming as a different (uncorrelated) message.
   * Same-turn continuations were ruled out by the caller via
   * hasSameTurnContinuation.
   *
   * Fail toward notify: only a positively identified, causally engaged (or
   * tool-end queue-head) same-owner follow-up classifies as
   * "same_owner_follow_up"; every ambiguous source (no metadata, cross-owner
   * ancestor cutter, same-handle metadata, post-restart with in-memory queue
   * state gone) classifies as "other_input" and keeps today's notify behavior.
   *
   * Attribution reads come from a QueueCutAttributionSnapshot captured
   * synchronously with the stream-end event (see
   * captureQueueCutAttributionSnapshot) so inputs engaging during
   * handleStreamEnd's awaits cannot steal attribution from the real cutter.
   */
  captureQueueCutAttributionSnapshot(workspaceId: string): QueueCutAttributionSnapshot {
    const activeStream = this.streamManager?.getStreamInfo(workspaceId);
    return {
      turnGeneration: this.workspaceService.getTurnGeneration(workspaceId),
      activeStream:
        activeStream != null
          ? { messageId: activeStream.messageId, muxMetadata: activeStream.muxMetadata }
          : undefined,
      cutter: this.workspaceService.getQueueCutCutter(workspaceId),
      hasPendingQueuedOrPreparingTurn:
        this.workspaceService.hasPendingQueuedOrPreparingTurn(workspaceId),
    };
  }

  private getQueueCutSupersedeEvidence(
    event: StreamEndEvent,
    record: WorkspaceTurnTaskHandleRecord,
    snapshot: QueueCutAttributionSnapshot
  ): QueueCutSupersedeEvidence {
    const classifyMetadata = (muxMetadata: unknown): QueueCutSupersedeEvidence => {
      const successorHandleId = this.sameOwnerFollowUpHandleIdFromMetadata(record, muxMetadata);
      return successorHandleId != null
        ? { kind: "same_owner_follow_up", successorHandleId }
        : { kind: "other_input" };
    };
    const cause = event.metadata.stopCause;
    if (cause != null) {
      if (cause.kind !== "queued-input") return null;
      if (this.matchesWorkspaceTurnRecord(record, cause.muxMetadata)) return null;
      return classifyMetadata(cause.muxMetadata);
    }
    // Already streaming at the cut: the uncorrelated active stream is the
    // engaged cutter.
    const { activeStream, cutter } = snapshot;
    if (activeStream != null && activeStream.messageId !== event.messageId) {
      return classifyMetadata(activeStream.muxMetadata);
    }
    if (cutter?.stage === "preparing" || cutter?.stage === "dispatching") {
      // Engaged stages report even with undefined metadata (manual message) so
      // a same-owner follow-up queued BEHIND the engaged cutter cannot be
      // misattributed as the cause of this cut.
      return classifyMetadata(cutter.muxMetadata);
    }
    if (cutter?.stage === "queued") {
      // Only tool-end dispatch is the documented "cut the active turn now"
      // choice; a turn-end head did not cause this cut, so it stays generic.
      return cutter.dispatchMode === "tool-end"
        ? classifyMetadata(cutter.muxMetadata)
        : { kind: "other_input" };
    }
    // Residual legacy positives (e.g. hasPendingAutoRetry with an empty queue)
    // stay generic supersede evidence.
    return snapshot.hasPendingQueuedOrPreparingTurn ? { kind: "other_input" } : null;
  }

  /** Successor handle id when metadata correlates to a DIFFERENT handle of the same owner. */
  private sameOwnerFollowUpHandleIdFromMetadata(
    record: WorkspaceTurnTaskHandleRecord,
    muxMetadata: unknown
  ): string | undefined {
    const correlation = parseWorkspaceTurnTaskCorrelation(muxMetadata);
    return correlation != null &&
      correlation.ownerWorkspaceId === record.ownerWorkspaceId &&
      correlation.taskHandleId !== record.handleId
      ? correlation.taskHandleId
      : undefined;
  }

  /**
   * Same-owner follow-up that continues on this workspace at this stream end,
   * for disposable-ownership transfer. Unlike cut attribution
   * (getQueueCutSupersedeEvidence), dispatch mode is irrelevant here: a
   * turn-end follow-up never cuts, but it still dispatches once the
   * predecessor's stream ends naturally, so a completed predecessor's cleanup
   * would otherwise delete the workspace out from under it.
   */
  private findSameOwnerFollowUpForDisposableTransfer(
    event: StreamEndEvent,
    record: WorkspaceTurnTaskHandleRecord,
    snapshot: QueueCutAttributionSnapshot
  ): string | undefined {
    const { activeStream, cutter } = snapshot;
    if (activeStream != null && activeStream.messageId !== event.messageId) {
      return this.sameOwnerFollowUpHandleIdFromMetadata(record, activeStream.muxMetadata);
    }
    return cutter != null
      ? this.sameOwnerFollowUpHandleIdFromMetadata(record, cutter.muxMetadata)
      : undefined;
  }

  /** A stream end deferred before is skipped, unless the caller settles it now (settleDeferred). */
  private skipsDeferredStreamEnd(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    options: WorkspaceTurnStreamEndOptions
  ): boolean {
    return (
      options.settleDeferred !== true &&
      this.isDeferredWorkspaceTurnMessage(record, event.messageId)
    );
  }

  /**
   * A stream end that completes or fails the turn: true when the caller holds its settlement
   * (WorkspaceTurnStreamEndOptions.holdSettlement), else a completion's report takes the caller's
   * note.
   */
  private holdsSettlement(
    next: WorkspaceTurnTaskHandleRecord,
    turn: WorkspaceTurnTaskCorrelation,
    event: StreamEndEvent,
    options: WorkspaceTurnStreamEndOptions
  ): boolean {
    if (next.status !== "completed" && next.status !== "error") return false;
    const correlation = { type: "workspace-turn-task" as const, ...turn };
    if (options.holdSettlement?.(correlation, next.status, event) === true) return true;
    if (next.status === "completed") this.appendCompletionNote(next, options);
    return false;
  }

  /** The caller's note joins a completed turn's report (see beforeCompletion). */
  private appendCompletionNote(
    next: WorkspaceTurnTaskHandleRecord,
    options: WorkspaceTurnStreamEndOptions
  ): void {
    next.reportMarkdown = `${next.reportMarkdown ?? ""}${options.beforeCompletion?.() ?? ""}`;
  }

  /**
   * A same-owner follow-up continues on this workspace after this stream end: transfer
   * disposable ownership to the successor handle, so the workspace is removed when the successor
   * itself settles terminally. This covers the quiet supersede (evidence-classified cut) AND a
   * natural completion with a follow-up queued in any dispatch mode — a turn-end follow-up never
   * cuts (deliberately not supersede evidence) but still dispatches at this stream end and must
   * not lose its workspace to this settlement's cleanup. When the transfer fails (successor
   * missing, different workspace, or already terminal), the old record keeps disposable
   * ownership and today's settlement cleanup runs rather than leaking the checkout.
   */
  private async transferDisposableWorkspaceAtStreamEnd(
    record: WorkspaceTurnTaskHandleRecord,
    next: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    supersedeEvidence: QueueCutSupersedeEvidence,
    queueCutSnapshot: QueueCutAttributionSnapshot
  ): Promise<boolean> {
    if (!record.disposableWorkspace) return false;
    const disposableSuccessorHandleId =
      supersedeEvidence?.kind === "same_owner_follow_up"
        ? supersedeEvidence.successorHandleId
        : this.findSameOwnerFollowUpForDisposableTransfer(event, record, queueCutSnapshot);
    if (disposableSuccessorHandleId == null) return false;
    const transferred = await this.transferDisposableWorkspaceToSuccessor(
      record,
      disposableSuccessorHandleId
    );
    if (transferred) {
      next.disposableWorkspace = false;
    }
    return transferred;
  }

  async finalizeWorkspaceTurnFromStreamEnd(
    event: StreamEndEvent,
    queueCutSnapshot: QueueCutAttributionSnapshot,
    options: WorkspaceTurnStreamEndOptions = {}
  ): Promise<boolean> {
    const metadata = this.getWorkspaceTurnMetadata(event);
    if (metadata == null) {
      if (isExemptFromUncorrelatedSupersede(event)) {
        return false;
      }
      return await this.interruptWorkspaceTurnFromUncorrelatedStreamEnd(event);
    }
    const record = await this.taskHandleStore.getWorkspaceTurn(
      metadata.ownerWorkspaceId,
      metadata.taskHandleId
    );
    if (record == null) {
      log.warn("Ignoring missing workspace turn stream-end handle", {
        workspaceId: event.workspaceId,
        taskHandleId: metadata.taskHandleId,
      });
      return true;
    }
    if (record.workspaceId !== event.workspaceId || record.turnId !== metadata.turnId) {
      log.warn("Ignoring out-of-scope workspace turn stream-end", {
        workspaceId: event.workspaceId,
        taskHandleId: metadata.taskHandleId,
      });
      return true;
    }
    if (this.skipsDeferredStreamEnd(record, event, options)) {
      return true;
    }
    // Check runtime state before history. A finishing successor commits history before it disappears.
    // Parent guidance and report wake-ups continue the exact delegated turn. This includes
    // turn-end guidance: don't publish an early report before the queued guidance runs.
    // Uncorrelated bash-monitor wakes inherit only an open tool-boundary continuation;
    // manual messages and /compact still supersede the old outcome.
    if (
      (event.metadata.finishReason === "tool-calls" ||
        event.metadata.finishReason === "stop" ||
        event.metadata.finishReason == null) &&
      (event.metadata.stopCause == null ||
        this.getQueueCutSupersedeEvidence(event, record, queueCutSnapshot) == null) &&
      (this.hasSameTurnContinuation(event, metadata) ||
        (event.metadata.finishReason === "tool-calls" &&
          this.workspaceService.hasPendingBashMonitorWakeContinuation(event.workspaceId)))
    ) {
      await this.markWorkspaceTurnStreamEndDeferred(event);
      return true;
    }

    if (
      event.metadata.finishReason === "tool-calls" &&
      (event.metadata.stopCause == null ||
        this.getQueueCutSupersedeEvidence(event, record, queueCutSnapshot) == null)
    ) {
      const history = await this.historyService.getHistoryFromLatestBoundary(event.workspaceId);
      // A continuation can start during the read before its assistant row reaches history.
      if (
        this.hasSameTurnContinuation(event, metadata) ||
        this.workspaceService.hasPendingBashMonitorWakeContinuation(event.workspaceId)
      ) {
        await this.markWorkspaceTurnStreamEndDeferred(event);
        return true;
      }
      if (history.success) {
        const index = history.data.findIndex((message) => message.id === event.messageId);
        if (index >= 0) {
          const successor = history.data
            .slice(index + 1)
            .findLast(
              (message) =>
                message.role === "assistant" &&
                this.matchesWorkspaceTurnRecord(record, message.metadata?.muxMetadata)
            );
          if (successor != null) {
            const successorEvent = this.buildWorkspaceTurnStreamEndEventFromHistory(
              record,
              successor
            );
            if (successorEvent != null) {
              return this.finalizeWorkspaceTurnFromStreamEnd(
                successorEvent,
                queueCutSnapshot,
                options
              );
            }
            await this.markWorkspaceTurnStreamEndDeferred(event);
            return true;
          }
        }
      }
    }

    return await this.settleCorrelatedStreamEnd(record, event, metadata, queueCutSnapshot, options);
  }

  /**
   * Settles a correlated stream end that no continuation defers, unless its live turn goes on: a
   * stream that ended without a final response asks the work to finish (see resolveTurnEnding).
   */
  private async settleCorrelatedStreamEnd(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    metadata: WorkspaceTurnTaskCorrelation,
    queueCutSnapshot: QueueCutAttributionSnapshot,
    options: WorkspaceTurnStreamEndOptions
  ): Promise<true> {
    const supersedeEvidence = this.getQueueCutSupersedeEvidence(event, record, queueCutSnapshot);
    const ending = this.classifyTurnEnding(record, event);
    // A final ending settles in this tick, as it did before turns could go on.
    const next =
      ending == null
        ? this.buildTerminalWorkspaceTurnRecordFromEvent(record, event, { supersedeEvidence })
        : await this.resolveTurnEnding(record, event, ending, options);
    if (next == null || this.holdsSettlement(next, metadata, event, options)) {
      return true;
    }
    const disposableOwnershipTransferred = await this.transferDisposableWorkspaceAtStreamEnd(
      record,
      next,
      event,
      supersedeEvidence,
      queueCutSnapshot
    );
    await this.settleWorkspaceTurn({
      cause: { kind: "correlated-stream-end" },
      record,
      next,
      waiterSettlement:
        next.status === "completed"
          ? { status: "completed", result: this.buildWorkspaceTurnWaitResult(next) }
          : { status: "error", error: new Error(next.error ?? "Workspace turn failed") },
      allowTerminalResettle: this.streamEndMayResettle(record, event),
      disposableOwnershipTransferred,
    });
    return true;
  }

  /**
   * This stream-end is strictly correlated (workspaceId + turnId), so it proves the delegated
   * turn's real outcome. A handle that settled interrupted/error from a transient failure
   * (provider error, restart) may have self-healed via auto-retry of the same turn; let this
   * settlement correct that stale record. An intermediate stop cannot replace a concrete
   * continuation failure.
   */
  private streamEndMayResettle(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent
  ): boolean {
    const settledEnd = record.finalMessage?.metadata;
    return (
      !this.isIntermediateToolStop(event.metadata) ||
      (record.messageId === event.messageId && settledEnd?.finishReason === "tool-calls") ||
      isLaterHistorySequence(event.metadata.historySequence, settledEnd?.historySequence)
    );
  }

  /**
   * How a correlated stream end that no continuation defers leaves a live turn: null when it
   * settles the turn as before (a final response, a required-tool stop, or a tool-boundary stop,
   * which keeps its own cut or continuation-failure outcome), or the ending that may let the turn
   * go on. As for a sub-agent (TaskService.readChildStreamEndReport), only an explicit "stop" with
   * text after the last tool part is a final response: a missing finish reason is no proof of a
   * clean stop. A successful propose_plan may be a plan turn's report, whatever the finish.
   */
  private classifyTurnEnding(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent
  ): OpenTurnEnding | null {
    return this.turnCanGoOn(record) ? classifyStreamEnding(event) : null;
  }

  /**
   * A live turn without a reply yet. A report hold that keeps the turn's reply while the target's
   * own jobs run (TaskService) already has its answer: a later stream end settles it as before,
   * which sends the kept reply.
   */
  private turnCanGoOn(record: WorkspaceTurnTaskHandleRecord): boolean {
    return (
      isActiveWorkspaceTurnTaskStatus(record.status) &&
      this.taskHost.heldWorkspaceTurnCorrelation(record.workspaceId)?.taskHandleId !==
        record.handleId
    );
  }

  /**
   * The record an open ending settles its turn with, or null when the work goes on. The agent is
   * the one the stream ran (its metadata.agentId, recorded by TurnRequestBuilder for every stream,
   * a recovery prompt's included): a turn's agent override is never saved on its target, and the
   * handle does not record it. A plan-like agent's propose_plan reports the workspace's own plan,
   * as a plan sub-agent's does; without a readable plan the work is asked for its plan again.
   */
  private async resolveTurnEnding(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    ending: OpenTurnEnding,
    options: WorkspaceTurnStreamEndOptions
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const planLike = await this.ranPlanLikeAgent(record, event);
    const prompt: TurnRecoveryPrompt = {
      completionKind: planLike ? "propose_plan" : "final_response",
      agentId: coerceNonEmptyString(event.metadata.agentId),
      beforeSend: options.beforeRecoveryPrompt,
    };
    if (planLike && ending.proposedPlan != null) {
      return (
        (await this.buildProposedPlanRecord(record, event, ending.proposedPlan)) ??
        (await this.askTurnToFinish(record, event, prompt))
      );
    }
    if (ending.finished) {
      return this.buildTerminalWorkspaceTurnRecordFromEvent(record, event, {
        supersedeEvidence: null,
      });
    }
    return this.askTurnToFinish(record, event, prompt);
  }

  /**
   * The record a correlated ending read back from history settles its turn with, by the rules of
   * a live stream end (classifyStreamEnding, resolveTurnEnding): an ending that is no final
   * response never reads as completed (null: it proves no outcome; a failure it proves, such as a
   * length finish, stands), and a plan-like agent's propose_plan reports the workspace's plan (null
   * without one). History repair and stale recovery read turns this way.
   */
  private async buildTerminalRecordFromHistoryEnding(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    options: { supersedeEvidence: QueueCutSupersedeEvidence }
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const ending = classifyStreamEnding(event);
    if (ending?.proposedPlan != null && (await this.ranPlanLikeAgent(record, event))) {
      return await this.buildProposedPlanRecord(record, event, ending.proposedPlan);
    }
    const terminal = this.buildTerminalWorkspaceTurnRecordFromEvent(record, event, options);
    return ending != null && !ending.finished && terminal.status === "completed" ? null : terminal;
  }

  /**
   * What a correlated history ending repairs a settled turn to: the settled record itself when the
   * ending is no final response, which proves no outcome (a turn that used up its recovery budget
   * stays failed).
   */
  private async repairFromHistoryEnding(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    options: { supersedeEvidence: QueueCutSupersedeEvidence }
  ): Promise<WorkspaceTurnTaskHandleRecord> {
    return (await this.buildTerminalRecordFromHistoryEnding(record, event, options)) ?? record;
  }

  /** Whether the agent the stream ran (its metadata.agentId) is plan-like in its workspace. */
  private async ranPlanLikeAgent(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent
  ): Promise<boolean> {
    const agentId = coerceNonEmptyString(event.metadata.agentId);
    return (
      agentId != null &&
      (await this.taskHost.isPlanLikeAgentInWorkspace(record.workspaceId, agentId))
    );
  }

  /** A plan turn's report: its workspace's plan file, titled as a sub-agent's, or null without. */
  private async buildProposedPlanRecord(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    proposedPlan: { planPath: string }
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const plan = await this.taskHost.readProposedPlan(record.workspaceId, proposedPlan.planPath);
    if (plan == null) return null;
    return {
      ...this.buildCompletedWorkspaceTurnRecord(record, event, plan.content),
      title: PROPOSED_PLAN_REPORT_TITLE,
    };
  }

  /**
   * Asks a live turn's work to finish on the same handle, as a sub-agent's recovery prompt does,
   * within the same budget (MAX_TASK_RECOVERY_ATTEMPTS). Null while the work goes on; the record
   * that fails the turn once the budget is spent, or when the prompt cannot be sent.
   */
  private async askTurnToFinish(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    prompt: TurnRecoveryPrompt
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const charge = await this.chargeWorkspaceTurnRecovery(record, event);
    if (charge === "exhausted") {
      return this.buildErroredWorkspaceTurnRecord(
        record,
        event,
        recoveryLimitErrorMessage(prompt.completionKind, undefined)
      );
    }
    if (charge === "stale") return null;
    prompt.beforeSend?.();
    const sent = await this.sendWorkspaceTurnRecoveryPrompt(record, event, prompt, charge);
    return sent.success
      ? null
      : this.buildErroredWorkspaceTurnRecord(
          record,
          event,
          formatSendMessageError(sent.error).message
        );
  }

  /**
   * Charges one recovery prompt to a live turn and defers the stream end that asked for it, under
   * the turn's settlement lock: `exhausted` once the budget is spent, `stale` when the turn moved
   * on (settled, or another turn), else the target's stop generation the charge saw, which the
   * prompt's admission checks (a Stop that ends between the charge and the send wins). A
   * redelivered stream end never gets here (skipsDeferredStreamEnd); a report hold's release of one
   * it held does, and is decided again.
   */
  private async chargeWorkspaceTurnRecovery(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent
  ): Promise<{ stopEpoch: number } | "exhausted" | "stale"> {
    return await this.workspaceTurnSettlementLocks.withLock(record.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        record.ownerWorkspaceId,
        record.handleId
      );
      if (current?.turnId !== record.turnId || !isActiveWorkspaceTurnTaskStatus(current.status)) {
        return "stale";
      }
      const attempts = current.recoveryAttempts ?? 0;
      if (attempts >= MAX_TASK_RECOVERY_ATTEMPTS) return "exhausted";
      // Charged before the send, so a crash mid-send still counts the attempt.
      await this.taskHandleStore.upsertWorkspaceTurn({
        ...current,
        updatedAt: getIsoNow(),
        recoveryAttempts: attempts + 1,
        deferredMessageIds: [...new Set([...(current.deferredMessageIds ?? []), event.messageId])],
      });
      return { stopEpoch: this.taskHost.getWorkspaceStopEpoch(record.workspaceId) };
    });
  }

  /**
   * The strict-agent pin the turn was launched with (turnLaunchAgentPin), from the turn's anchor
   * rows in the target's history: the prompt resolves its agent as strictly as the launch did, so a
   * changed or vanished definition fails loudly instead of widening to another definition or the
   * exec fallback.
   */
  private async readTurnLaunchAgentPin(
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<Pick<SendMessageOptions, "strictAgentResolution">> {
    const history = await this.historyService.getHistoryFromLatestBoundary(record.workspaceId);
    const anchors = history.success
      ? history.data.filter(
          (message) =>
            message.role === "user" &&
            this.isWorkspaceTurnAnchorForRecord(record, {
              role: message.role,
              metadata: message.metadata as Record<string, unknown> | undefined,
            })
        )
      : [];
    return turnLaunchAgentPin(anchors.map((anchor) => anchor.metadata?.retrySendOptions));
  }

  /**
   * The admission probe of a turn's prompt to finish, which WorkspaceService checks at every gate
   * before the turn starts: a Stop since the charge (its stop generation moved), or the end of the
   * turn's live registration, refuses the prompt.
   */
  private recoveryPromptAdmissionStale(
    record: WorkspaceTurnTaskHandleRecord,
    stopEpoch: number
  ): () => boolean {
    return () =>
      this.taskHost.getWorkspaceStopEpoch(record.workspaceId) !== stopEpoch ||
      this.activeWorkspaceTurnHandleByWorkspaceId.get(record.workspaceId)?.handleId !==
        record.handleId;
  }

  /**
   * The sub-agent's recovery prompt, sent into the turn: it carries the turn's correlation, so the
   * stream it starts continues this handle, and the model, thinking level and agent the ended
   * stream ran.
   */
  private async sendWorkspaceTurnRecoveryPrompt(
    record: WorkspaceTurnTaskHandleRecord,
    event: StreamEndEvent,
    prompt: TurnRecoveryPrompt,
    charge: { stopEpoch: number }
  ): Promise<Result<void, SendMessageError>> {
    const launchPin = await this.readTurnLaunchAgentPin(record);
    const result = await this.workspaceService.sendMessage(
      record.workspaceId,
      buildTaskCompletionRecoveryMessage(prompt.completionKind, false, { reason: "stream_end" }),
      {
        ...launchPin,
        model: coerceNonEmptyString(event.metadata.model) ?? record.modelString ?? defaultModel,
        agentId: prompt.agentId ?? TASK_RECOVERY_FALLBACK_AGENT_ID,
        ...(event.metadata.thinkingLevel != null
          ? { thinkingLevel: event.metadata.thinkingLevel }
          : {}),
        ...(prompt.completionKind === "propose_plan"
          ? { toolPolicy: [{ regex_match: "^propose_plan$", action: "require" as const }] }
          : {}),
        muxMetadata: this.buildWorkspaceTurnMuxMetadata(record),
        // The prompt continues the turn: it must not save the turn's agent on its target.
        skipAiSettingsPersistence: true,
        // A tool-end prompt would cut the next turn after one step and re-enter this path.
        queueDispatchMode: "turn-end",
      },
      {
        acceptanceOrigin: "automatic",
        synthetic: true,
        agentInitiated: true,
        queueDedupeKey: taskRecoveryPromptDedupeKey(record.workspaceId, "completion"),
        // Queued behind another turn, the prompt loses the correlation (MessageQueue), so its
        // reply cannot settle this turn after that turn changed the workspace.
        workspaceTurnContinuation: true,
        admissionStale: this.recoveryPromptAdmissionStale(record, charge.stopEpoch),
      }
    );
    if (!result.success) {
      log.warn("Workspace turn recovery prompt was not sent", {
        handleId: record.handleId,
        workspaceId: record.workspaceId,
        error: formatSendMessageError(result.error).message,
      });
    }
    return result;
  }

  async finalizeWorkspaceTurnFromStreamAbort(event: StreamAbortEvent): Promise<boolean> {
    const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(event.workspaceId);
    if (active == null) {
      return false;
    }
    const record = await this.taskHandleStore.getWorkspaceTurn(
      active.ownerWorkspaceId,
      active.handleId
    );
    if (record == null) {
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(event.workspaceId);
      return true;
    }
    if (!this.isActiveWorkspaceTurn(record)) {
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(event.workspaceId);
      return true;
    }
    if (event.abortReason !== "user") {
      return true;
    }
    const next: WorkspaceTurnTaskHandleRecord = {
      ...record,
      status: "interrupted",
      updatedAt: getIsoNow(),
    };
    await this.settleWorkspaceTurn({
      cause: { kind: "user-stream-abort" },
      record,
      next,
      waiterSettlement: { status: "error", error: new Error("Workspace turn interrupted") },
    });
    return true;
  }

  private async getActiveWorkspaceTurnRecordForWorkspace(
    workspaceId: string
  ): Promise<WorkspaceTurnTaskHandleRecord | null> {
    const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
    if (active != null) {
      const record = await this.taskHandleStore.getWorkspaceTurn(
        active.ownerWorkspaceId,
        active.handleId
      );
      if (record?.workspaceId === workspaceId && isActiveWorkspaceTurnTaskStatus(record.status)) {
        return record;
      }
      this.activeWorkspaceTurnHandleByWorkspaceId.delete(workspaceId);
    }

    // #5569: a root's confirmed creator, or an agent task's config ancestors, hold every record
    // of the target (see workspaceTurnOwners.ts), so read those directories instead of every owner's.
    // A root stamped at birth without delegation has no records at all.
    const fromOwners = await this.findActiveWorkspaceTurnInOwnerDirs(workspaceId);
    if (fromOwners.kind === "found") return fromOwners.record;
    log.debug("Active workspace-turn lookup fell back to a global scan", {
      workspaceId,
      reason: fromOwners.reason,
    });

    const records = await this.taskHandleStore.listAllWorkspaceTurns({
      statuses: ["starting", "running"],
    });
    return records.toReversed().find((record) => record.workspaceId === workspaceId) ?? null;
  }

  private async findActiveWorkspaceTurnInOwnerDirs(
    workspaceId: string
  ): Promise<
    | { kind: "found"; record: WorkspaceTurnTaskHandleRecord | null }
    | { kind: "fallback"; reason: string }
  > {
    const owners = resolveWorkspaceTurnOwners(this.config.loadConfigOrDefault(), workspaceId);
    if (owners.kind === "fallback") return owners;
    if (owners.kind === "none") return { kind: "found", record: null };
    if (owners.kind === "ancestors") {
      return await this.findActiveWorkspaceTurnInAncestorDirs(
        workspaceId,
        owners.ownerWorkspaceIds
      );
    }
    let records: WorkspaceTurnTaskHandleRecord[];
    try {
      // One unfiltered listing both confirms the claim and answers it, so the two cannot disagree.
      records = await this.taskHandleStore.listWorkspaceTurns(owners.ownerWorkspaceId);
    } catch (error) {
      return { kind: "fallback", reason: `creator listing failed: ${getErrorMessage(error)}` };
    }
    const forTarget = records.filter((record) => record.workspaceId === workspaceId);
    if (!forTarget.some((record) => record.createdWorkspace)) {
      return { kind: "fallback", reason: "creator claim not confirmed" };
    }
    // Same statuses as the caller's global scan (queued stays excluded).
    const record = forTarget.findLast(
      (candidate) => candidate.status === "starting" || candidate.status === "running"
    );
    return { kind: "found", record: record ?? null };
  }

  private async findActiveWorkspaceTurnInAncestorDirs(
    workspaceId: string,
    ownerWorkspaceIds: string[]
  ): Promise<
    | { kind: "found"; record: WorkspaceTurnTaskHandleRecord | null }
    | { kind: "fallback"; reason: string }
  > {
    let lists: WorkspaceTurnTaskHandleRecord[][];
    try {
      lists = await Promise.all(
        ownerWorkspaceIds.map((owner) =>
          this.taskHandleStore.listWorkspaceTurns(owner, { statuses: ["starting", "running"] })
        )
      );
    } catch (error) {
      return { kind: "fallback", reason: `ancestor listing failed: ${getErrorMessage(error)}` };
    }
    // The global scan's comparator, and its stable sort keeps each owner's own order.
    const forTarget = lists
      .flat()
      .filter((record) => record.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const newest = forTarget.at(-1);
    if (newest == null) return { kind: "found", record: null };
    // Across owners the global scan breaks a createdAt tie by the readdir order of sessions/,
    // which only that scan reproduces.
    const tiedAcrossOwners = forTarget.some(
      (record) =>
        record.ownerWorkspaceId !== newest.ownerWorkspaceId &&
        record.createdAt.localeCompare(newest.createdAt) === 0
    );
    if (tiedAcrossOwners) return { kind: "fallback", reason: "createdAt tie across owners" };
    return { kind: "found", record: newest };
  }

  async getActiveWorkspaceTurnMuxMetadataForWorkspace(
    workspaceId: string,
    options?: { requireAcceptedRegistration?: boolean }
  ): Promise<WorkspaceTurnMuxMetadata | undefined> {
    const candidate = await this.getActiveWorkspaceTurnRecordForWorkspace(workspaceId);
    if (candidate == null) {
      return undefined;
    }

    return await this.workspaceTurnSettlementLocks.withLock(candidate.handleId, async () => {
      const current = await this.taskHandleStore.getWorkspaceTurn(
        candidate.ownerWorkspaceId,
        candidate.handleId
      );
      const active = this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
      if (
        current?.workspaceId !== workspaceId ||
        !isActiveWorkspaceTurnTaskStatus(current?.status)
      ) {
        if (
          active?.handleId === candidate.handleId &&
          active.ownerWorkspaceId === candidate.ownerWorkspaceId
        ) {
          this.activeWorkspaceTurnHandleByWorkspaceId.delete(workspaceId);
        }
        return undefined;
      }

      // Peer sends must not correlate with a turn whose send has not passed admission (a
      // creation-time reservation's requireIdle send can still fail) or with a stale persisted
      // record left by failed startup reconciliation: an attached correlation makes the peer
      // trigger's stream-end settle that unaccepted/stale owner handle as if the peer response
      // were the delegated task result. Family wakes keep the legacy behavior (correlating a
      // recovered delegated turn is how child reports continue it after restart).
      if (options?.requireAcceptedRegistration === true) {
        if (
          active?.handleId !== candidate.handleId ||
          active.ownerWorkspaceId !== candidate.ownerWorkspaceId ||
          !active.accepted
        ) {
          return undefined;
        }
      }

      return this.buildWorkspaceTurnMuxMetadata(current);
    });
  }

  // A queued report can defer the preceding stream-end. If dispatch then fails, settle that
  // exact turn here because no replacement stream-end can arrive.
  async settleWorkspaceTurnContinuationFailure(
    workspaceId: string,
    muxMetadata: WorkspaceTurnMuxMetadata,
    status: "interrupted" | "error",
    error: string
  ): Promise<void> {
    const record = await this.taskHandleStore.getWorkspaceTurn(
      muxMetadata.ownerWorkspaceId,
      muxMetadata.taskHandleId
    );
    if (
      record?.workspaceId !== workspaceId ||
      record?.turnId !== muxMetadata.turnId ||
      !isActiveWorkspaceTurnTaskStatus(record?.status)
    ) {
      return;
    }

    const next: WorkspaceTurnTaskHandleRecord = {
      ...record,
      status,
      updatedAt: getIsoNow(),
      error,
    };
    delete next.deferredMessageIds;
    await this.settleWorkspaceTurn({
      cause: { kind: "continuation-failure" },
      record,
      next,
      waiterSettlement: { status: "error", error: new Error(error) },
    });
  }

  private async hasRecoverableWorkspaceTurnRetryInFlight(
    workspaceId: string,
    errorMessageId: string,
    options: { requireAutoRetry: boolean }
  ): Promise<boolean> {
    const recoveryOutcome = await this.workspaceService.waitForPendingStreamErrorRecoveryDecision(
      workspaceId,
      errorMessageId
    );
    // The recorded per-attempt outcome survives a fast retry that already
    // finished streaming by the time this waiter (queued behind the workspace
    // event lock) runs; isStreaming alone would misread that success as
    // terminal.
    if (recoveryOutcome === "retry-started") {
      return true;
    }
    if (this.aiService.isStreaming(workspaceId)) {
      return true;
    }
    // Auto-retryable stream errors recover only through an actual scheduled
    // auto-retry. Unrelated queued manual messages must not keep the handle
    // running: they would start a different turn, leaving the parent awaiting a
    // turn that already failed (or settling it from an uncorrelated
    // stream-end).
    return options.requireAutoRetry
      ? this.workspaceService.hasPendingAutoRetry(workspaceId)
      : this.workspaceService.hasPendingQueuedOrPreparingTurn(workspaceId);
  }

  /**
   * Whether the workspace's delegated turn goes on past this stream error: a recovery or retry of
   * it is in flight. Otherwise the error settles the turn as failed.
   */
  async streamErrorRecovers(event: ErrorEvent): Promise<boolean> {
    // Explicit in-session recovery cases (aborted, context_exceeded) may
    // continue through queued/preparing turns; auto-retryable errors require a
    // pending auto-retry of the same turn.
    const explicitRecovery =
      event.errorType != null && WORKSPACE_TURN_RECOVERABLE_STREAM_ERRORS.has(event.errorType);
    return (
      event.errorType != null &&
      isWorkspaceTurnRecoverableStreamError(event.errorType) &&
      (await this.hasRecoverableWorkspaceTurnRetryInFlight(event.workspaceId, event.messageId, {
        requireAutoRetry: !explicitRecovery,
      }))
    );
  }

  async finalizeWorkspaceTurnFromStreamError(event: ErrorEvent): Promise<boolean> {
    const record = await this.getActiveWorkspaceTurnRecordForWorkspace(event.workspaceId);
    if (record == null) {
      return false;
    }
    if (await this.streamErrorRecovers(event)) {
      return true;
    }
    const next: WorkspaceTurnTaskHandleRecord = {
      ...record,
      status: "error",
      updatedAt: getIsoNow(),
      error: event.error,
    };
    await this.settleWorkspaceTurn({
      cause: { kind: "terminal-stream-error" },
      record,
      next,
      waiterSettlement: { status: "error", error: new Error(event.error) },
    });
    return true;
  }

  async reconcileAgentTaskExecutionIds(): Promise<void> {
    const config = this.config.loadConfigOrDefault();
    let records: WorkspaceTurnTaskHandleRecord[];
    try {
      records = await this.taskHandleStore.listAllWorkspaceTurns();
    } catch (error: unknown) {
      // Startup initialization must be self-healing: inability to scan task handles should disable
      // this recovery pass, not prevent the application from starting.
      log.warn("Skipping persistent sub-agent execution reconciliation", { error });
      return;
    }

    const timestampedRecords: TimestampedWorkspaceTurn[] = [];
    for (const record of records) {
      const updatedAtMs = Date.parse(record.updatedAt);
      const canonicalUpdatedAt = Number.isFinite(updatedAtMs)
        ? new Date(updatedAtMs).toISOString()
        : null;
      if (canonicalUpdatedAt !== record.updatedAt) {
        log.warn("Ignoring persistent sub-agent execution with invalid updatedAt", {
          handleId: record.handleId,
          workspaceId: record.workspaceId,
          updatedAt: record.updatedAt,
        });
        continue;
      }
      timestampedRecords.push({ record, updatedAtMs });
    }
    const recordsByHandleId = new Map(
      timestampedRecords.map((candidate) => [candidate.record.handleId, candidate])
    );
    const recordsByWorkspaceId = new Map<string, TimestampedWorkspaceTurn[]>();
    for (const candidate of timestampedRecords) {
      const workspaceRecords = recordsByWorkspaceId.get(candidate.record.workspaceId) ?? [];
      workspaceRecords.push(candidate);
      recordsByWorkspaceId.set(candidate.record.workspaceId, workspaceRecords);
    }

    const indexed = { byWorkspaceId: recordsByWorkspaceId, byHandleId: recordsByHandleId };
    for (const task of this.taskHost.listAgentTaskExecutionEntries(config)) {
      if (task.id == null) continue;
      try {
        const record = selectExecutionRecord({ ...task, id: task.id }, indexed);
        if (record == null) {
          await this.clearUnbackedAgentTaskExecutionMirror(task.id, task.taskExecutionId, config);
          continue;
        }

        let normalized: WorkspaceTurnTaskHandleRecord | null;
        try {
          normalized = await this.normalizeWorkspaceTurnRecord(record);
        } catch (error: unknown) {
          log.warn("Failed to reconcile persistent sub-agent execution", {
            taskId: task.id,
            handleId: record.handleId,
            error,
          });
          continue;
        }
        if (normalized?.workspaceId !== task.id) {
          await this.clearUnbackedAgentTaskExecutionMirror(task.id, task.taskExecutionId, config);
          continue;
        }

        if (isActiveWorkspaceTurnTaskStatus(normalized.status)) {
          const taskId = task.id;
          // "The restart killed any live stream" holds only when no live backend owns the turn
          // (#4446). Two new backends may both adopt a dead owner's handle; the second settlement
          // then finds a terminal record and does nothing.
          const lockHeldBefore = this.turnOwnerLocks.has(normalized.handleId);
          if ((await this.acquireTurnOwnerLock(normalized.handleId)) !== "held") {
            log.info("Skipping a persistent sub-agent execution owned by a live backend", {
              taskId,
              handleId: normalized.handleId,
            });
            continue;
          }
          let claimed: boolean;
          try {
            claimed = await this.desktopInputCoordinator.withAdmission(taskId, () =>
              this.persistAgentTaskExecutionState(
                taskId,
                normalized.handleId,
                normalized.status,
                true,
                task.taskExecutionId
              )
            );
          } catch (error) {
            // Both durable activity sources must settle: leaving the pre-restart execution mirror
            // active would reserve the desktop even after TaskService interrupts the task.
            const message = getErrorMessage(error);
            await this.settleWorkspaceTurn({
              cause: { kind: "recovery-admission-failure" },
              record: normalized,
              next: { ...normalized, status: "error", updatedAt: getIsoNow(), error: message },
              waiterSettlement: { status: "error", error: new Error(message) },
            });
            continue;
          }
          if (!claimed) {
            // Another backend published a newer execution: this manager neither adopted nor
            // settled the handle, so it must not keep that handle's lock.
            if (!lockHeldBefore) await this.releaseTurnOwnerLock(normalized.handleId);
            continue;
          }
        } else {
          await this.persistRecoveredTerminalExecutionMirror(task.id, task, normalized);
        }
        if (isActiveWorkspaceTurnTaskStatus(normalized.status)) {
          this.registerRecoveredWorkspaceTurn(task.id, normalized);
        }
      } catch (error: unknown) {
        // Startup recovery is best-effort: one read-only/corrupt child must not prevent Xum startup
        // or block reconciliation of the remaining persistent children.
        log.warn("Failed to persist persistent sub-agent execution reconciliation", {
          taskId: task.id,
          handleId: task.taskExecutionId,
          error,
        });
      }
    }
    for (const row of listLentDesktopRows(config)) {
      try {
        await this.reconcileLentDesktopRow(row, selectExecutionRecord(row, indexed));
      } catch (error: unknown) {
        log.warn("Failed to end a created workspace's desktop loan at startup", {
          workspaceId: row.id,
          error,
        });
      }
    }
  }

  /**
   * Startup reconciliation of a created row on a lent desktop (lendsDesktopForOneTurn). Its mirror
   * can still read active: the process died between a settlement's handle write and its mirror
   * write, or mid-turn. A record still active settles as stale, as any later read of it would, and
   * that settlement ends the loan; a turn that another live backend runs keeps it. Otherwise the
   * turn is over and the loan ends here, unless a turn admitted since the snapshot owns the mirror.
   */
  private async reconcileLentDesktopRow(
    row: LentDesktopRow,
    record: WorkspaceTurnTaskHandleRecord | undefined
  ): Promise<void> {
    if (
      record != null &&
      isActiveWorkspaceTurnTaskStatus(record.status) &&
      (await this.settleStaleWorkspaceTurn(record)) === "keep"
    ) {
      return;
    }
    let ended = false;
    await this.taskHost.editWorkspaceEntry(
      row.id,
      (workspace) => {
        if (!lendsDesktopForOneTurn(workspace) || !sameExecutionMirror(workspace, row)) return;
        endDesktopLoan(workspace);
        ended = true;
      },
      { allowMissing: true }
    );
    if (ended) await this.taskHost.emitWorkspaceMetadata(row.id);
  }

  /**
   * Startup reconciliation's registration for an active handle. Fail closed: the restart killed any
   * live stream, so a recovered registration exists for settlement ownership, not peer admission.
   * A revival or a fresh acceptance re-marks it accepted. The exception is the same turn already
   * accepted in this process: a reawakening that lands between the pass's config read and its
   * handle scan puts its live handle in the scan, and downgrading it would make peers refuse the
   * running child. Startup ordering keeps clients out of that window today; this guards any later
   * caller that runs the pass while clients are connected.
   */
  private registerRecoveredWorkspaceTurn(
    workspaceId: string,
    record: WorkspaceTurnTaskHandleRecord
  ): void {
    const existing = this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
    const acceptedInThisProcess =
      existing?.handleId === record.handleId &&
      existing.ownerWorkspaceId === record.ownerWorkspaceId &&
      existing.accepted;
    this.activeWorkspaceTurnHandleByWorkspaceId.set(workspaceId, {
      handleId: record.handleId,
      ownerWorkspaceId: record.ownerWorkspaceId,
      accepted: acceptedInThisProcess,
      createdAt: record.createdAt,
    });
  }

  /**
   * Startup reconciliation's write for a terminal handle: a compare-and-set against the mirror
   * the startup snapshot read. With many tasks the pass outlives the startup step bound, so it
   * overlaps early clients: a parent can reawaken the child after the snapshot was read, and that
   * reawakening's mirror (new handle, `running`) must win. Rewriting the stale terminal pointer
   * over it made the live child read as idle-after-report, so its own task and workflow_run
   * spawns were refused with "cannot spawn new tasks after agent_report".
   */
  private async persistRecoveredTerminalExecutionMirror(
    workspaceId: string,
    snapshot: ExecutionMirror,
    record: WorkspaceTurnTaskHandleRecord
  ): Promise<void> {
    assert(
      !isActiveWorkspaceTurnTaskStatus(record.status),
      "persistRecoveredTerminalExecutionMirror: record must be terminal"
    );
    const target: ExecutionMirror = {
      taskExecutionId: record.handleId,
      taskExecutionStatus: record.status,
    };
    // The snapshot already holds this outcome, so the compare-and-set below could only leave the
    // row as it is. Skip the edit: each one rewrites the whole config file, and a large config has
    // hundreds of settled mirrors (#6511).
    if (sameExecutionMirror(snapshot, target)) return;
    await this.taskHost.editWorkspaceEntry(
      workspaceId,
      (workspace) => {
        if (!sameExecutionMirror(workspace, snapshot)) return;
        workspace.taskExecutionId = target.taskExecutionId;
        workspace.taskExecutionStatus = target.taskExecutionStatus;
      },
      { allowMissing: true }
    );
    await this.taskHost.emitWorkspaceMetadata(workspaceId);
  }

  /**
   * Startup repair for an execution mirror with no backing handle record. With an ID the normal
   * generation-guarded clear applies. Without one, the mirror is an orphan: every settlement path
   * matches on taskExecutionId, so a stray active taskExecutionStatus could never settle — yet the
   * desktop ledger reads it as live control of the owner's desktop. Only the mirror is dropped;
   * the stable taskStatus is a separate activity source owned by TaskService recovery.
   */
  private async clearUnbackedAgentTaskExecutionMirror(
    workspaceId: string,
    taskExecutionId: string | undefined,
    snapshot: ReturnType<Config["loadConfigOrDefault"]>
  ): Promise<void> {
    if (taskExecutionId != null) {
      await this.updateAgentTaskExecutionState(workspaceId, taskExecutionId, null);
      return;
    }
    // Decide from the startup snapshot so the common no-mirror case costs no config reload
    // (initialize must not re-read config.json per completed-report task).
    if (findWorkspaceEntry(snapshot, workspaceId)?.workspace.taskExecutionStatus == null) {
      return;
    }
    let clearedOrphan = false;
    await this.taskHost.editWorkspaceEntry(
      workspaceId,
      (workspace) => {
        if (workspace.taskExecutionId != null || workspace.taskExecutionStatus == null) return;
        delete workspace.taskExecutionStatus;
        clearedOrphan = true;
      },
      { allowMissing: true }
    );
    if (clearedOrphan) {
      await this.taskHost.emitWorkspaceMetadata(workspaceId);
    }
  }

  async updateAgentTaskExecutionState(
    workspaceId: string,
    handleId: string,
    status: WorkspaceTurnTaskStatus | null,
    /** Terminal writes only: skip the write unless the handle still holds this record's outcome. */
    publishedHandle?: WorkspaceTurnTaskHandleRecord
  ): Promise<void> {
    if (status != null && isActiveWorkspaceTurnTaskStatus(status)) {
      assert(
        publishedHandle == null,
        "updateAgentTaskExecutionState: fence is for terminal writes"
      );
      await this.desktopInputCoordinator.withAdmission(workspaceId, () =>
        this.persistAgentTaskExecutionState(workspaceId, handleId, status)
      );
    } else {
      assert(
        publishedHandle == null ||
          (publishedHandle.handleId === handleId && publishedHandle.status === status),
        "updateAgentTaskExecutionState: fence must be the terminal record being mirrored"
      );
      await this.persistAgentTaskExecutionState(
        workspaceId,
        handleId,
        status,
        false,
        undefined,
        undefined,
        publishedHandle
      );
    }
  }

  private async persistAgentTaskExecutionState(
    workspaceId: string,
    handleId: string,
    status: WorkspaceTurnTaskStatus | null,
    allowNewExecution = false,
    reconciledPreviousExecutionId?: string,
    /** Acceptance of a reawakening: commit these AI settings atomically with the claim. */
    agentTaskAi?: AgentTaskTurnAi,
    /** See updateAgentTaskExecutionState. */
    publishedHandle?: WorkspaceTurnTaskHandleRecord
  ): Promise<boolean> {
    assert(
      agentTaskAi == null || status === "running",
      "persistAgentTaskExecutionState: agentTaskAi commits only with a running claim"
    );
    // editWorkspaceEntry reports `updated` for a mere existing workspace, so a queued/stale
    // handle B settling must not count as settlement for the DIFFERENT live handle A the mirror
    // points at — track whether the matching mirror was actually mutated.
    let settledMatchingMirror = false;
    let claimedActiveMirror = false;
    const updated = await this.taskHost.editWorkspaceEntry(
      workspaceId,
      (workspace, config) => {
        if (status == null) {
          if (workspace.taskExecutionId === handleId) {
            delete workspace.taskExecutionId;
            delete workspace.taskExecutionStatus;
            settledMatchingMirror = true;
          }
          return;
        }
        if (isActiveWorkspaceTurnTaskStatus(status)) {
          const live = this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
          // A delayed acceptance/recovery callback must not steal a newer continuation's mirror.
          if (live != null && live.handleId !== handleId) return;
          if (live == null) {
            if (
              !allowNewExecution &&
              (workspace.taskExecutionId !== handleId ||
                !isActiveWorkspaceTurnTaskStatus(workspace.taskExecutionStatus))
            )
              return;
            if (
              workspace.taskExecutionId !== handleId &&
              isActiveWorkspaceTurnTaskStatus(workspace.taskExecutionStatus) &&
              // Startup's timestamp-selected successor may replace the pointer it actually read,
              // but never a different continuation published while reconciliation was suspended.
              (reconciledPreviousExecutionId == null ||
                workspace.taskExecutionId !== reconciledPreviousExecutionId)
            )
              return;
          }
          claimedActiveMirror = true;
          workspace.taskExecutionId = handleId;
          workspace.taskExecutionStatus = status;
          // Cross-process/independent writes can land between the desktop gate's admission check
          // and this transform. Re-validate against the config this transaction actually
          // commits so a competing controller published meanwhile rejects the active mirror
          // (terminal/clear branches stay ungated: releasing must always be allowed).
          this.desktopInputCoordinator.assertAdmission(config, workspaceId);
          if (agentTaskAi != null) {
            // Commit point of a reawakening: the planned settings land in this same write,
            // only if nothing they were derived from changed. Throwing aborts the whole
            // write, so a refusal persists neither the claim nor the settings.
            const freshEntry = findWorkspaceEntry(config, workspaceId);
            const freshContextKey = freshEntry != null ? buildReawakenContextKey(freshEntry) : null;
            if (
              freshContextKey !== agentTaskAi.contextKey ||
              computeReawakenInputsKey(config, workspaceId, freshContextKey) !==
                agentTaskAi.inputsKey
            ) {
              throw new AgentTaskAiInputsChangedError(workspaceId);
            }
            applyAgentTaskTurnAiSnapshot(workspace, agentTaskAi.snapshot);
          }
          return;
        }
        if (workspace.taskExecutionId === handleId) {
          // Checked under the config lock, which serializes this write with the owner's mirror
          // writes. An owner settlement writes its terminal handle before its mirror, and a
          // revival needs that terminal handle before it writes the mirror "running" and then the
          // handle. So while the handle still holds `publishedHandle`, any owner mirror write that
          // supersedes ours lands after it (#4926).
          if (
            publishedHandle != null &&
            !this.taskHandleStore.stillHoldsWorkspaceTurnGenerationSync(publishedHandle)
          ) {
            log.debug("Skipping a superseded terminal execution mirror write", {
              workspaceId,
              handleId,
              status,
            });
            return;
          }
          recordTerminalMirror(workspace, status);
          settledMatchingMirror = true;
        }
      },
      { allowMissing: true }
    );
    if (updated) {
      // A settled MATCHING execution mirror is authoritative settlement: any stop latch
      // retained for an unconfirmed stop of this workspace has been superseded and must be
      // released — holding it past settlement would bar the workspace from peer messaging
      // until restart. A non-matching handle settling leaves the live execution unrefuted, so
      // its latch must stay.
      //
      // Remove the matching live registration BEFORE releasing (synchronously, in the same tick):
      // `updated` alone does not prove the terminal mirror is what disk holds (another writer may
      // replace it; a failed save rejects, #4444) — a peer admission probe reading a stale running
      // mirror between this release and the caller's own guarded registration delete would
      // otherwise still find an accepted live handle and escape the stop. Without the registration,
      // hasLiveRunningExecution refuses regardless of what the on-disk mirror claims. Callers'
      // later guarded deletes simply no-op.
      if (settledMatchingMirror) {
        const live = this.activeWorkspaceTurnHandleByWorkspaceId.get(workspaceId);
        if (live?.handleId === handleId) {
          this.activeWorkspaceTurnHandleByWorkspaceId.delete(workspaceId);
        }
        this.taskHost.releaseRetainedStopLatches(workspaceId);
      }
      // A reawakening's acceptance hook publishes after its remaining steps, tolerating
      // publication failure (the settings are already committed).
      if (agentTaskAi == null) {
        await this.taskHost.emitWorkspaceMetadata(workspaceId);
      }
    }
    return claimedActiveMirror || settledMatchingMirror;
  }
}
