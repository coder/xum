import { RuntimeConfigSchema } from "@/common/orpc/schemas/runtime";
import { AgentResourceLimitsSchema } from "@/common/config/schemas/agentResourceLimits";
import {
  AgentSandboxConfigSchema,
  salvageAgentSandbox,
} from "@/common/config/schemas/agentSandbox";
import { WorkspaceMCPOverridesSchema } from "@/common/orpc/schemas/mcp";
import { ToolPolicySchema } from "@/common/orpc/schemas/stream";
import {
  AGENT_MESSAGE_DISPATCH_MODE_DESCRIPTION,
  AgentMessageDispatchModeSchema,
  BestOfGroupSchema,
  CREATOR_WORKSPACE_ID_DESCRIPTION,
  MESSAGING_TAG_DESCRIPTION,
  ProjectRefSchema,
  UNRELATED_WORKSPACE_CONSENT_DESCRIPTION,
  TaskOutputSchemaFieldSchema,
  WorkflowTaskMetadataSchema,
  WorkspaceCleanupStatusSchema,
  WorkspaceGoalDefaultsOverrideSchema,
  WorkspaceHeartbeatSettingsSchema,
} from "@/common/orpc/schemas/workspace";
import {
  WorkspaceAISettingsByAgentSchema,
  WorkspaceAISettingsSchema,
} from "@/common/orpc/schemas/workspaceAiSettings";
import { OpenAIReasoningModeSchema, ThinkingLevelSchema } from "@/common/types/thinking";
import { BackgroundWorkAttentionPolicySchema } from "@/common/types/backgroundWorkAttention";
import { z } from "zod";
import {
  MAX_IDLE_CLEANUP_HOURS,
  WORKTREE_CLEANUP_MODES,
} from "@/common/config/worktreeCleanupMode";
import { ServiceTierSchema } from "../config/schemas/providersConfig";

import { RuntimeEnablementIdSchema } from "./ids";
import { IsolationChoiceSchema } from "./isolation";
import { RuntimeEnablementOverridesSchema } from "./runtimeEnablement";

export const WorktreeArchiveSnapshotProjectSchema = z.object({
  projectPath: z.string().meta({
    description: "Absolute path to the project repo that this archive snapshot entry restores.",
  }),
  projectName: z.string().meta({ description: "Display name for the project repo." }),
  storageKey: z.string().meta({
    description: "Filesystem-safe per-project storage key for archive artifacts.",
  }),
  branchName: z.string().meta({ description: "Workspace branch name captured for this project." }),
  trunkBranch: z
    .string()
    .meta({ description: "Trunk branch used to compute merge-base fallback." }),
  baseSha: z.string().meta({ description: "Commit used as the restore base for patch replay." }),
  headSha: z.string().meta({ description: "HEAD commit SHA captured at archive time." }),
  committedPatchPath: z.string().optional().meta({
    description: "Session-dir-relative path to the git-format-patch mailbox for committed history.",
  }),
  stagedPatchPath: z.string().optional().meta({
    description: "Session-dir-relative path to the staged tracked diff artifact.",
  }),
  unstagedPatchPath: z.string().optional().meta({
    description: "Session-dir-relative path to the unstaged tracked diff artifact.",
  }),
});

export const WorktreeArchiveSnapshotSchema = z.object({
  version: z.literal(1).meta({ description: "Snapshot metadata schema version." }),
  capturedAt: z
    .string()
    .meta({ description: "ISO 8601 timestamp when the snapshot was captured." }),
  stateDirPath: z.string().meta({
    description: "Session-dir-relative path to the directory that stores snapshot artifacts.",
  }),
  projects: z.array(WorktreeArchiveSnapshotProjectSchema).min(1).meta({
    description: "Per-project restore metadata for the archived workspace snapshot.",
  }),
});

/** A backend's in-flight workspace removal (#4478); see WorkspaceConfigSchema.pendingRemoval. */
export const PendingRemovalSchema = z.object({
  removalId: z.string(),
  // The owning WorkspaceService instance and its process, judged by processLiveness's
  // judgeHolder so a crashed removal's marker can be taken over.
  instanceId: z.string(),
  // A pid judgeHolder can probe; anything else is dropped as malformed at load.
  pid: z.number().int().positive(),
  // Non-empty or null (#4782): parseProcessIdentity reads "" as unknown, which judgeHolder treats
  // as an unknown PID domain that never dies, so such a marker is dropped at load instead.
  identity: z.object({
    birth: z.string().min(1).nullable(),
    bootId: z.string().min(1).nullable(),
    pidNs: z.string().min(1).nullable(),
    machineId: z.string().min(1).nullable(),
    platform: z.string().min(1).nullable(),
    hostname: z.string().min(1).nullable(),
  }),
  at: z.string(),
});

/** A backend's in-flight archive of a workspace and its sub-agents (#4928); see WorkspaceConfigSchema.pendingArchive. */
export const PendingArchiveSchema = PendingRemovalSchema.omit({ removalId: true }).extend({
  archiveId: z.string(),
});

/** A delegated target's creation mark (#4983); see WorkspaceConfigSchema.delegatedCreation. */
export const DelegatedCreationMarkSchema = z.object({
  handleId: z.string().min(1),
  ownerWorkspaceId: z.string().min(1),
  interruptedAt: z.string().min(1).optional(),
});

/**
 * Why task_send_message isolates a workspace: it or one of its creators is a workflow task
 * ("workflow") or a best-of candidate ("best-of"). See buildMessagingIsolation.
 */
export const MessagingIsolationSchema = z.enum(["workflow", "best-of"]);
export type MessagingIsolation = z.infer<typeof MessagingIsolationSchema>;

export const WorkspaceConfigSchema = z.object({
  path: z.string().meta({
    description: "Absolute path to workspace directory - REQUIRED for backward compatibility",
  }),
  kind: z.literal("scratch").optional().meta({
    description: "Marks an app-owned project-less scratch chat workspace.",
  }),
  id: z.string().optional().meta({
    description: "Stable workspace ID (10 hex chars for new workspaces) - optional for legacy",
  }),
  name: z.string().optional().meta({
    description: 'Git branch / directory name (e.g., "plan-a1b2") - optional for legacy',
  }),
  title: z.string().optional().meta({
    description:
      'Human-readable workspace title (e.g., "Fix plan mode over SSH") - optional for legacy',
  }),
  pendingAutoTitle: z.boolean().optional().meta({
    description:
      "True when a forked workspace is waiting to generate a title from its first accepted continue message.",
  }),
  forkFamilyBaseName: z.string().optional().meta({
    description:
      "Stable base workspace name used to continue auto-generated fork numbering without relying on title heuristics.",
  }),
  createdAt: z
    .string()
    .optional()
    .meta({ description: "ISO 8601 creation timestamp - optional for legacy" }),
  aiSettingsByAgent: WorkspaceAISettingsByAgentSchema.optional().meta({
    description: "Per-agent workspace-scoped AI settings",
  }),
  runtimeConfig: RuntimeConfigSchema.optional().meta({
    description: "Runtime configuration (local vs SSH) - optional, defaults to local",
  }),
  aiSettings: WorkspaceAISettingsSchema.optional().meta({
    description: "Workspace-scoped AI settings (model + thinking level)",
  }),
  heartbeat: WorkspaceHeartbeatSettingsSchema.optional().meta({
    description: "Persisted heartbeat settings for this workspace.",
  }),
  goalDefaults: WorkspaceGoalDefaultsOverrideSchema.optional().meta({
    description:
      "Per-workspace overrides for goal creation defaults. Sparse; each null field follows the global `goalDefaults`.",
  }),
  unrelatedWorkspaceConsent: z.string().optional().meta({
    description: UNRELATED_WORKSPACE_CONSENT_DESCRIPTION,
  }),
  messagingTag: z.string().optional().meta({
    description: MESSAGING_TAG_DESCRIPTION,
  }),
  workspaceCliGeneration: z.uuid().nullish().meta({
    description:
      "Server-owned workspace CLI generation. Absent before first use, null when retired. Never copied from workspace metadata.",
  }),
  messagingTagGeneration: z.string().optional().meta({
    description:
      "Revocation generation for messagingTag, re-minted on every tag change (set or clear). Tag-linked sends capture both endpoints' generations at admission and refuse if either changed, so a clear/re-tag cycle cannot revive queued input. Never published on metadata.",
  }),
  unrelatedWorkspaceConsentPending: z.literal(true).optional().meta({
    description:
      "Set in the same write that registers a new root workspace that gets default unrelated-messaging consent once its setup completes. The grant runs only while this is set and consumes it; an explicit consent toggle (from any backend sharing this root) clears it, so the default can never reverse a choice already made (#4446).",
  }),
  remotePlanMigrated: z.literal(true).optional().meta({
    description:
      "Monotone: set once this SSH workspace's one-shot plan migration (#5174) is done, after which it reads and writes only its installation-scoped plan path, never a legacy one. Set on every new row; set by the migration after the workspace's plans/<id>.md plan (if any) is durably copied into that path; set before a full clear or a removal deletes the plan. Never cleared. Legacy files are never moved or deleted.",
  }),
  delegatedCreation: DelegatedCreationMarkSchema.optional().meta({
    description:
      "Set by a delegated task(kind: workspace, mode: new) in the same write that registers this target, and dropped once the creating handle's record persists. Binds the row to its handle and owner: the public create API cannot write it (#4983). interruptedAt is added by the startup resolver when the creator died before the record persisted.",
  }),
  bornWithoutDelegation: z.literal(true).optional().meta({
    description:
      "Set by the public create and createScratch in the same write that registers a row without a delegatedCreation mark, and never added or cleared later. Only a mode new task creation writes a creating workspace-turn record, so a row with this stamp has no workspace turn (#5569). Rows from other paths, and older rows, lack it.",
  }),
  agentMessageDispatchMode: AgentMessageDispatchModeSchema.optional().meta({
    description: AGENT_MESSAGE_DISPATCH_MODE_DESCRIPTION,
  }),
  parentWorkspaceId: z.string().optional().meta({
    description:
      "If set, this workspace is a child workspace spawned from the parent workspaceId (enables nesting in UI and backend orchestration).",
  }),
  creatorWorkspaceId: z.string().optional().meta({
    description: CREATOR_WORKSPACE_ID_DESCRIPTION,
  }),
  sideChatParentWorkspaceId: z.string().optional().meta({
    description:
      'If set, this workspace is an ephemeral /side chat forked from the given workspace: its `path` points at that workspace\'s checkout (with taskIsolation "none"), and it is discarded when the user leaves it or the backend restarts.',
  }),
  createdByDelegatedWork: z.literal(true).optional().meta({
    description:
      "Monotone: this workspace was created by another agent's delegated work, a sub-agent's or a workspace below one in the creator tree, so a send in it that the user did not type and that carries no delegated-work answer of its own (a goal continuation, a peer message, a heartbeat turn, a wake whose process record predates that answer) runs as delegated work and may not arm a durable watcher or set a heartbeat. The user's own turns there may, as in any workspace; every delegated turn, and the wake of each process it spawned, may not wherever it runs. Written in the same config write that registers a delegated target whose owner runs delegated work, and by workspace removal on the workspaces such a removed workspace created, which removal moves up to a creator that may run none. Never cleared.",
  }),
  hardStoppedAt: z.string().optional().meta({
    description:
      "When the user last hard-Stopped this workspace (ISO time). Until a row the user typed lands in its history after this time, delegated work's results owed to it (a delegated turn's, a workflow run's) join its history quietly instead of starting a turn, after a restart too: startup reads it back into the stopped state that memory held. Written by a hard Stop, and deleted when that Stop or this write fails; a user send writes nothing, its row ends the stop. Older builds keep the key and ignore it.",
  }),
  inheritedMessagingIsolation: MessagingIsolationSchema.optional().meta({
    description:
      'Messaging isolation this workspace kept when the isolated task that created it, or one of that task\'s creators, was removed: a workflow task ("workflow") or a best-of candidate ("best-of"). Removal moves the workspace up to its creator\'s own creator, which carries no workflowTask or bestOf, so the isolation is written here in the same config write. task_send_message then refuses its peer messages as before. Set only by workspace removal.',
  }),
  memoryOwnerWorkspaceId: z.string().optional().meta({
    description:
      "Memory owner pinned when an intermediate ancestor was removed while this descendant stayed alive: the parentWorkspaceId chain no longer reaches the task-tree root, so this keeps /memories/workspace bound to the root's store (memoryWorkspaceOwner.ts). Set only by workspace removal.",
  }),
  agentType: z.string().optional().meta({
    description: 'If set, selects an agent preset for this workspace (e.g., "explore" or "exec").',
  }),
  agentId: z.string().optional().meta({
    description:
      'If set, selects an agent definition for this workspace (e.g., "explore" or "exec").',
  }),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .meta({
      description:
        "Programmatic key/value tags (e.g. workItemKey) set via API/CLI/workflows; " +
        "not rendered in the UI. Stable identity for orchestration loops, unlike title/name.",
    }),
  workflowTask: WorkflowTaskMetadataSchema.optional().meta({
    description: "Workflow run/step metadata for workflow-spawned child tasks.",
  }),
  taskOutputSchema: TaskOutputSchemaFieldSchema,
  bestOf: BestOfGroupSchema.optional().meta({
    description: "Grouping metadata for child tasks spawned from the same parent tool call.",
  }),
  taskStatus: z
    .enum(["queued", "starting", "running", "awaiting_report", "interrupted", "reported"])
    .optional()
    .meta({
      description:
        "Agent task lifecycle status for child workspaces (queued|starting|running|awaiting_report|interrupted|reported).",
    }),
  taskPendingGuidance: z
    .array(
      z.object({
        id: z.string().min(1),
        message: z.string().min(1),
        queueDispatchMode: z.enum(["tool-end", "turn-end"]),
        /** The sender of an agent message; a restart rebuilds its envelope from it. */
        fromWorkspaceId: z.string().min(1).optional(),
      })
    )
    .optional()
    .meta({
      description:
        "Agent messages from a sub-agent's creator queued for replacement task turns but not yet accepted into chat history. Persisted for restart recovery and stale-report suppression.",
    }),
  taskLaunchError: z.string().optional().meta({
    description: "Startup failure recorded before an agent task could begin streaming.",
  }),
  taskCheckoutUnsanitized: z.boolean().optional().meta({
    description:
      "The task's launch could not sanitize its checkout's plugin overrides and the checkout was retained. MCP and sends refuse the task until it is removed; persisted so a restart keeps refusing (#4674).",
  }),
  taskTimeoutFinalizationTokens: z.array(z.string().min(1)).optional().meta({
    description:
      "Idempotency tokens for workflow timeout finalization prompts already sent to this task.",
  }),
  taskRecoveryAttempts: z.number().int().nonnegative().optional().meta({
    description:
      "Completion-tool recovery prompts sent to this agent task since it last completed successfully. Persisted (not in-memory) so crash/restart recovery loops stay bounded; cleared on a successful report, on plan-to-exec handoff, and on user-initiated resume.",
  }),
  taskGoalPauseOwed: z.string().optional().meta({
    description:
      "Goal id ('*' when unreadable) whose explicit pause a terminated sub-agent attempt still owes. Written with the termination and cleared once the pause is durable; while set, no automatic goal turn is admitted for the task.",
  }),
  reportedAt: z.string().optional().meta({
    description: "ISO 8601 timestamp for when an agent task reported completion (optional).",
  }),
  launchToolPolicy: z
    .object({
      agentId: z.string(),
      toolPolicy: ToolPolicySchema,
      turnUserRowId: z.string().optional(),
    })
    .optional()
    .meta({
      description:
        "The agent tool policy of this workspace's last launched turn (a user's send, a task's start or a delegated turn's start) and that turn's user row. Every other send of the workspace (goal continuations, completion and finish prompts, retries) runs with at most these tools, so an edit to the agent definition cannot add tools to them.",
    }),
  taskModelString: z.string().optional().meta({
    description: "Model string used to run this agent task (used for restart-safe resumptions).",
  }),
  taskThinkingLevel: ThinkingLevelSchema.optional().meta({
    description: "Thinking level used for this agent task (used for restart-safe resumptions).",
  }),
  taskAiPins: z
    .object({
      model: z.string().optional(),
      thinkingLevel: ThinkingLevelSchema.optional(),
      reasoningMode: OpenAIReasoningModeSchema.optional(),
      serviceTier: ServiceTierSchema.optional(),
    })
    .optional()
    .meta({
      description:
        "Agent-task AI fields pinned by explicit task arguments or by deliberate user picks sent from the task's chat; cleared at plan-to-exec handoff. Unpinned fields re-resolve from current defaults when an ancestor reawakens the task. Absent on legacy tasks, which keep creation-time settings.",
    }),
  taskOnRefusal: z.enum(["fail", "fallback"]).optional().meta({
    description:
      "Model-refusal policy for this agent task: 'fail' opts out of configured model-fallback chains so refusals settle terminally (e.g. workflow verifier steps). Default behavior is 'fallback'.",
  }),
  // The destination belongs to the child. The IDs belong only to the execution that
  // consumes the brief, including any guidance incorporated before launch.
  taskCli: z
    .object({
      receiptOnly: z.boolean(),
      executionId: z.string().optional(),
      requestIds: z.array(z.string()),
      manual: z.boolean(),
      terminal: z
        .discriminatedUnion("state", [
          z.object({ state: z.literal("completed"), answer: z.string() }),
          z.object({ state: z.enum(["failed", "stopped", "superseded"]), error: z.string() }),
        ])
        .optional(),
    })
    .optional(),
  taskPrompt: z.string().optional().meta({
    description:
      "Initial prompt for a queued agent task (persisted only until the task actually starts).",
  }),
  taskPromptSendId: z.string().optional().meta({
    description:
      "Send id of the launch send that carries taskPrompt, written before that send. The history row that accepts the prompt carries the same id, so a reawakening sends a kept taskPrompt again only while no row does. Meaningful only while taskPrompt is set; absent on entries written before brief send ids.",
  }),
  taskBaseCommitSha: z.string().optional().meta({
    description:
      "Git commit SHA this agent task workspace started from (used for generating git-format-patch artifacts).",
  }),
  taskBaseCommitShaByProjectPath: z.record(z.string(), z.string()).optional().meta({
    description:
      "Per-project git HEAD SHAs captured when an agent task workspace starts (used for multi-project git-format-patch artifacts).",
  }),
  taskTrunkBranch: z.string().optional().meta({
    description:
      "Trunk branch used to create/init this agent task workspace (used for restart-safe init on queued tasks).",
  }),
  // Delegation changes the operator, not the computer; checkout isolation is independent.
  taskDesktopOwnerWorkspaceId: z.string().optional().meta({
    description:
      "Ancestor owning the shared desktop. Absent means this workspace owns its desktop.",
  }),
  taskIsolation: z
    .enum(["fork", "none"])
    .optional()
    .meta({
      description:
        'Workspace isolation for an agent task or a task(kind: "workspace") target. "none" means it ' +
        "shares its parent's (or, without a parent, its creator's) checkout (no fork): its `path` " +
        "points at that checkout, init is skipped, and removal must not delete that shared directory. " +
        'Absent/"fork" is the isolated default.',
    }),
  taskSticky: z
    .boolean()
    .optional()
    .meta({
      description:
        "Strong retention for an agent-task workspace. Ordinary user-spawned tasks persist after " +
        "reporting. This legacy field is ignored by modern task lifecycle logic and retained only " +
        "for downgrade compatibility.",
    }),
  taskExecutionId: z.string().optional().meta({
    description:
      "Latest internal execution handle for a persistent sub-agent reawakened through task_send_message.",
  }),
  taskExecutionStatus: z
    .enum(["queued", "starting", "running", "completed", "interrupted", "error"])
    .optional()
    .meta({ description: "Status of the latest internal reawakened sub-agent execution." }),
  // Attempt identity is owned by the backend's task admissions: every admission that can start
  // a publishing execution (reservation commit, queue launch, reawaken, reactivation, startup
  // re-drive) rotates it in the same config write. Identity only — no other code branches on it.
  taskAttemptId: z.string().optional().meta({
    description:
      "Opaque identity of the agent task's current execution attempt (att_ + 16 hex). Rotated by every admission and never reused; absent on entries written before attempt identity existed.",
  }),
  taskAttemptUnproven: z.literal(true).optional().meta({
    description:
      "Set when the attempt's lineage cannot be proven settled (startup re-drive, stale-starting relaunch, pre-upgrade entry, or reawakened from such an attempt). Inherited by every successor; cleared only by a new reservation.",
  }),
  taskAttemptRetiredBy: z
    .object({
      runId: z.string(),
      stepId: z.string(),
      inputHash: z.string(),
      childTaskId: z.string(),
      attemptId: z.string(),
      mode: z.enum(["no-report", "retire-reported"]),
      at: z.string(),
      // Single-use publication (G2): a fresh nonce per claim, and the one replacement the claim
      // published. createMany's publishing commit checks the nonce and sets replacementTaskId in
      // the same config write; a later claim may re-stamp the nonce only while it is unset.
      nonce: z.string().optional(),
      replacementTaskId: z.string().optional(),
    })
    .optional()
    .meta({
      description:
        "Monotonic workflow claim that retired this attempt for replacement. Never cleared; every later admission of the task refuses while it is set.",
    }),
  pendingRemoval: PendingRemovalSchema.optional().meta({
    description:
      "Set by a backend's workspace removal before any destructive effect. Every task admission refuses while it is set; a failed removal clears it, and a removal whose owner process is dead is taken over by the next removal.",
  }),
  pendingArchive: PendingArchiveSchema.optional().meta({
    description:
      "Set by a backend's archive of this workspace before it lists the sub-agents it cascades over or takes any destructive step. A sub-agent creation under it (or under any of its descendants) refuses while its owner process is live; the archive clears it when it commits or gives up.",
  }),
  taskReportAttemptId: z.string().optional().meta({
    description:
      "The attempt whose report the row carries (att_ + 16 hex), written with `reportedAt` by every report. Server-owned. Lets the stream-end decision tell an attempt's own report from one it inherited, even when a failure turned the reported row interrupted and a report turned it back. Absent on rows reported before it existed.",
  }),
  taskTerminalFailure: z.object({ attemptId: z.string(), errorType: z.string() }).optional().meta({
    description:
      "The attempt a terminal stream failure (e.g. model_refusal) ended, written with its interrupted status. Applies only while taskAttemptId still names that attempt.",
  }),
  // Kept on the PARENT row so the check and the publishing commit share one config write.
  taskReservationTombstones: z.array(z.string()).optional().meta({
    description:
      "Child task IDs a workflow runner abandoned before their publishing commit (a started checkpoint named the ID, no task row existed). createMany's commit refuses to publish any of them. Never cleared.",
  }),
  taskAttentionPolicy: BackgroundWorkAttentionPolicySchema.optional().meta({
    description:
      "How the owner workspace's stream-end treats this child task while it is active. " +
      '"notify_on_terminal" (background launches) does not force the owner to await; ' +
      '"blocking_until_terminal" (foreground/default, and missing/legacy records) does.',
  }),
  mcp: WorkspaceMCPOverridesSchema.optional().meta({
    description:
      "LEGACY: Per-workspace MCP overrides (migrated to <workspace>/.xum/mcp.local.jsonc)",
  }),
  archivedAt: z.string().optional().meta({
    description:
      "ISO 8601 timestamp when workspace was last archived. Workspace is considered archived if archivedAt > unarchivedAt (or unarchivedAt is absent).",
  }),
  unarchivedAt: z.string().optional().meta({
    description:
      "ISO 8601 timestamp when workspace was last unarchived. Used for recency calculation to bump restored workspaces to top.",
  }),
  pinnedAt: z.string().optional().meta({
    description:
      "ISO 8601 pin ordering key (not a reliable 'when pinned' record: reorderPinned re-deals existing values). Pinned workspaces sort to the top of their project in pinnedAt order (ascending). Cleared on archive.",
  }),
  pullRequestUrls: z.array(z.string()).optional().meta({
    description:
      "GitHub pull requests the agent linked to this chat, in the order it linked them. Shown with the pull request detected from the checked-out branch.",
  }),
  worktreeArchiveSnapshot: WorktreeArchiveSnapshotSchema.optional().meta({
    description:
      "Durable restore metadata captured before archive-time worktree deletion. Present only while an archived snapshot is awaiting restore.",
  }),
  cleanupStatus: WorkspaceCleanupStatusSchema,
  workspaceIdleCleanupMarkedAt: z.string().optional().meta({
    description:
      "ISO 8601 timestamp of the last idle-cleanup run for this archived kept worktree. Bounds the idle scheduler to one cleanup per idle period (restart-safe).",
  }),
  projects: z.array(ProjectRefSchema).optional(),
  subProjectPath: z.string().optional().meta({
    description:
      "Sub-project path that provides cwd and AGENTS.md context while sharing the parent project's worktree.",
  }),
});

/**
 * One SSH+None directory the user trusted for a project. Matched exactly against the workspace's
 * persisted runtimeConfig (host string, port, absolute projectDir); see sshDirectoryTrust.ts.
 */
export const TrustedSshDirectorySchema = z.object({
  host: z.string().meta({ description: "SSH host exactly as the workspace runtime stores it" }),
  port: z.number().optional().meta({ description: "SSH port; absent matches only an absent port" }),
  projectDir: z.string().meta({ description: "Absolute project directory on the host" }),
});

export const ProjectConfigSchema = z.object({
  displayName: z.string().nullish().meta({
    description: "Custom display name for the project",
  }),
  color: z.string().optional().meta({
    description: "Project folder accent color (hex value like #5a9bd4 or preset name)",
  }),
  // A plain string, not the picker enum, so an unknown name never fails the projects.list output.
  icon: z.string().optional().meta({
    description:
      'Lucide icon name shown instead of the project\'s initial in the flat sidebar (e.g. "rocket")',
  }),
  /**
   * Parent project path when this project is a one-level sub-project. Parentage is
   * re-derived from registered paths during project load/list so stale persisted
   * values never become the source of truth.
   */
  parentProjectPath: z.string().optional().meta({
    description: "Absolute path to the top-level parent project for one-level sub-projects",
  }),
  workspaces: z.array(WorkspaceConfigSchema),
  idleCompactionHours: z.number().min(1).nullable().optional().meta({
    description:
      "Hours of inactivity before auto-compacting workspaces. null/undefined = disabled.",
  }),
  idleCleanupHours: z.number().int().min(1).max(MAX_IDLE_CLEANUP_HOURS).nullable().optional().meta({
    description:
      "Hours of inactivity before running the project's .xum/cleanup hook on archived kept worktrees. null/undefined = disabled.",
  }),
  worktreeCleanupMode: z.enum(WORKTREE_CLEANUP_MODES).nullable().optional().meta({
    description:
      'When the project\'s .xum/cleanup hook runs on archived kept worktrees. null/undefined = "manual" (only the explicit action).',
  }),
  runtimeEnablement: RuntimeEnablementOverridesSchema.optional().meta({
    description: "Runtime enablement overrides (store `false` only to keep config.json minimal)",
  }),
  runtimeOverridesEnabled: z.boolean().optional().meta({
    description: "Whether this project uses runtime overrides, even if no overrides are set",
  }),
  defaultIsolation: IsolationChoiceSchema.optional().meta({
    description:
      "Default project × workspace isolation override for new workspaces in this project",
  }),
  /**
   * Legacy mirror of `defaultIsolation` for downgrade compatibility: older builds only read this
   * flat runtime id. Written as the nearest supported runtime on every save; read only as a
   * migration fallback when `defaultIsolation` is absent or malformed.
   */
  defaultRuntime: RuntimeEnablementIdSchema.optional().meta({
    description:
      "Legacy mirror of defaultIsolation (flat runtime id) kept so older builds can read it",
  }),
  projectKind: z.enum(["user", "system"]).optional().meta({
    description:
      "Project classification. System projects are hidden from user-facing project lists unless explicitly requested.",
  }),
  trusted: z.boolean().optional().meta({
    description:
      "Whether the user has confirmed trust for this project. Untrusted projects cannot run hooks or user scripts.",
  }),
  // An SSH+None workspace runs in an existing host directory that is not the local project, so
  // project trust alone cannot vouch for its contents. Each such directory needs its own trust,
  // scoped to this project (the trust owner), and it counts only while the project itself is
  // trusted: revoking project trust keeps these entries but they stop applying. Sparse (omitted
  // when empty); older builds ignore it.
  trustedSshDirectories: z.array(TrustedSshDirectorySchema).optional().meta({
    description:
      "SSH+None directories the user trusted for this project; they apply only while the project itself is trusted",
  }),
  customInstructions: z.string().optional().meta({
    description:
      "Custom system prompt appended for every workspace in this project (Settings → Instructions)",
  }),
  mcpAppViewDomains: z.record(z.string(), z.array(z.string())).optional().meta({
    description:
      "MCP Apps: https origins the user allowed each MCP server's views to reach (server key -> origins), for every workspace of this project",
  }),
  codeWorkspaceSyncPath: z.string().optional().meta({
    description:
      "Path to a VS Code .code-workspace file kept in sync with this project's active worktrees (relative paths resolve against the project root). Unset = sync disabled.",
  }),
  agentResourceLimits: AgentResourceLimitsSchema.optional().meta({
    description:
      "CPU and memory that the local agent commands of this project share (Linux cgroup v2), inside the limit that all projects share. Absent = no project limit.",
  }),
  agentSandbox: AgentSandboxConfigSchema.optional()
    .catch((ctx) => salvageAgentSandbox(ctx.input))
    .meta({
      description:
        "macOS sandbox for the local agent commands of this project. Each field it sets overrides the global agentSandbox.",
    }),
});

export type WorktreeArchiveSnapshotProject = z.infer<typeof WorktreeArchiveSnapshotProjectSchema>;
export type WorktreeArchiveSnapshot = z.infer<typeof WorktreeArchiveSnapshotSchema>;
