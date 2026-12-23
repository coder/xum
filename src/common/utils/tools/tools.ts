import type { HistoryService } from "@/node/services/historyService";
import type { DurableWatchers } from "@/node/services/watchers/durableWatchers";
import type { HistoryIndexService } from "@/node/services/historyIndex/historyIndexService";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import { createSessionHistoryTool } from "@/node/services/tools/session_history";
import { createNewContextTool } from "@/node/services/tools/new_context";
import type { HostFiles, HostPaths } from "@/node/services/hostFiles/hostFiles";
import { nodeHostPaths } from "@/node/services/hostFiles/nodeHostFiles";
import { getSharedClutterScanner } from "@/node/runtime/homeClutterWatch";
import { xai } from "@ai-sdk/xai";
import type { Tool } from "ai";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import type { SendMessageOptions } from "@/common/orpc/types";
import { isGrokFrontierModel } from "@/common/types/thinking";
import type { BackgroundWorkAttentionPolicy } from "@/common/types/backgroundWorkAttention";
import type { AvailableModel } from "@/common/utils/ai/selectableModels";
import { cloneToolPreservingDescriptors } from "@/common/utils/tools/cloneToolPreservingDescriptors";
import { createFileReadTool } from "@/node/services/tools/file_read";
import { createAttachFileTool } from "@/node/services/tools/attach_file";
import { createBashTool } from "@/node/services/tools/bash";
import { createBashOutputTool } from "@/node/services/tools/bash_output";
import { createBashBackgroundListTool } from "@/node/services/tools/bash_background_list";
import { createBashBackgroundTerminateTool } from "@/node/services/tools/bash_background_terminate";
import { createFileEditReplaceStringTool } from "@/node/services/tools/file_edit_replace_string";
import { createFileEditInsertTool } from "@/node/services/tools/file_edit_insert";
import { createAskUserQuestionTool } from "@/node/services/tools/ask_user_question";
import { createProposePlanTool } from "@/node/services/tools/propose_plan";
import { createTodoWriteTool, createTodoReadTool } from "@/node/services/tools/todo";
import {
  createReviewPaneUpdateTool,
  createReviewPaneGetTool,
} from "@/node/services/tools/review_pane";
import { createHeartbeatTool } from "@/node/services/tools/heartbeat";
import { createSetBudgetTool } from "@/node/services/tools/set_budget";
import { createSetGoalTool } from "@/node/services/tools/set_goal";
import { createGetGoalTool } from "@/node/services/tools/get_goal";
import { createCompleteGoalTool } from "@/node/services/tools/complete_goal";
import { createNotifyTool } from "@/node/services/tools/notify";
import { createArtifactListTool } from "@/node/services/tools/artifact_list";
import { createArtifactTool } from "@/node/services/tools/artifact";
import { createArtifactReadTool } from "@/node/services/tools/artifact_read";
import { createTimelineEventTool } from "@/node/services/tools/timeline_event";
import {
  createStatusUpdateTools,
  isStatusUpdateEnabled,
} from "@/node/services/tools/status_update";
import { createToolSearchTool } from "@/node/services/tools/toolSearch";
import { createMcpPromptGetTool } from "@/node/services/tools/mcp_prompt_get";
import { createAnalyticsQueryTool } from "@/node/services/tools/analyticsQuery";
import { createDesktopTools } from "@/node/services/tools/desktopTools";
import { createComputerTool } from "@/node/services/tools/computerTool";
import type { XumToolScope } from "@/common/types/toolScope";
import { createTaskTool } from "@/node/services/tools/task";
import { createTaskApplyGitPatchTool } from "@/node/services/tools/task_apply_git_patch";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTaskSendMessageTool } from "@/node/services/tools/task_send_message";
import { createTaskRetitleTool } from "@/node/services/tools/task_retitle";
import { createTaskStopTool } from "@/node/services/tools/task_stop";
import { createTaskRemoveTool } from "@/node/services/tools/task_remove";
import { createTaskWorkspaceLifecycleTool } from "@/node/services/tools/task_workspace_lifecycle";
import { createTaskListTool } from "@/node/services/tools/task_list";
import { createAgentSkillReadTool } from "@/node/services/tools/agent_skill_read";
import { createAgentSkillReadFileTool } from "@/node/services/tools/agent_skill_read_file";
import { createAgentSkillListTool } from "@/node/services/tools/agent_skill_list";
import { createModelsListTool } from "@/node/services/tools/models_list";
import { createAgentSkillWriteTool } from "@/node/services/tools/agent_skill_write";
import { createAgentSkillDeleteTool } from "@/node/services/tools/agent_skill_delete";
import { createSkillsCatalogSearchTool } from "@/node/services/tools/skills_catalog_search";
import { createSkillsCatalogReadTool } from "@/node/services/tools/skills_catalog_read";
import { createWebFetchTool } from "@/node/services/tools/web_fetch";
import { createXumAgentsReadTool } from "@/node/services/tools/xum_agents_read";
import { createXumAgentsWriteTool } from "@/node/services/tools/xum_agents_write";
import { createXumConfigReadTool } from "@/node/services/tools/xum_config_read";
import { createXumConfigWriteTool } from "@/node/services/tools/xum_config_write";
import { createWorkflowRunTool } from "@/node/services/tools/workflow_run";
import { createWorkflowResumeTool } from "@/node/services/tools/workflow_resume";
import { createCheckedAgentReportTool } from "@/node/services/tools/agent_report";
import type { JsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { wrapWithInitWait } from "@/node/services/tools/wrapWithInitWait";
import type { HookTurn } from "@/node/services/events/eventSpine";
import { deriveToolHookConfig, withHooks } from "@/node/services/tools/withHooks";
import { log } from "@/node/services/log";
import {
  attachModelOnlyToolNotifications,
  canCarryModelOnlyToolNotifications,
} from "@/common/utils/tools/internalToolResultFields";
import { NotificationEngine } from "@/node/services/agentNotifications/NotificationEngine";
import { TodoListReminderSource } from "@/node/services/agentNotifications/sources/TodoListReminderSource";
import { HomeClutterReminderSource } from "@/node/services/agentNotifications/sources/HomeClutterReminderSource";
import { WorkBudgetSource } from "@/node/services/agentNotifications/sources/WorkBudgetSource";
import { bridgedCallOf } from "@/node/services/xumToolBridge/bridgedCall";
import { canSetWorkBudget, type WorkBudgetToolContext } from "@/node/services/workBudget";
import { BashOnlyBashArgsSchema, getAvailableTools } from "@/common/utils/tools/toolDefinitions";
import { bashInput } from "@/common/utils/tools/bashInput";
import assert from "@/common/utils/assert";
import { sanitizeMCPToolsForOpenAI } from "@/common/utils/tools/schemaSanitizer";
import type { ToolSearchRuntime } from "@/common/utils/tools/toolCatalog";
import type { MCPPromptDescriptor } from "@/common/orpc/schemas/mcp";

import type { Result } from "@/common/types/result";
import type { Runtime } from "@/node/runtime/Runtime";
import type { ForegroundWorkflowOptions } from "@/node/services/workflows/WorkflowService";
import type { InitStateManager } from "@/node/services/initStateManager";
import type { BashCallBridge } from "@/node/services/xumToolBridge/xumToolBridgeService";
import type { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import type { DesktopSessionManager } from "@/node/services/desktop/DesktopSessionManager";
import type { DesktopNotifications } from "@/node/services/desktopNotifications/desktopNotifications";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import type { RuntimeFactory } from "@/node/services/runtimeFactory/runtimeFactoryService";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import type { ComputerUseService } from "@/node/services/computerUse/computerUseService";
import type { TaskService } from "@/node/services/taskService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import type { MemoryIndexEntry, MemoryService } from "@/node/services/memoryService";
import type { MemoryScope, MemoryScopeAccess } from "@/common/constants/memory";
import { createMemoryTool } from "@/node/services/tools/memory";
import type { WorkspaceGoalService } from "@/node/services/workspaceGoalService";
import type { GoalToolContext } from "@/common/utils/tools/toolAvailability";
import type { TimelineService } from "@/node/services/timelineService";
import type { StatusPageAgentQueue } from "@/node/services/statusPageAgentService";
import type { WorkspaceChatMessage } from "@/common/orpc/types";
import type { FileState } from "@/node/services/agentSession";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import type { InvocableSkill } from "@/common/types/agentSkill";
import {
  FILE_EDIT_TOOL_NAMES,
  FILE_READ_TOOL_NAMES,
  PATH_SKILLS_RESULT_FIELD,
} from "@/common/types/tools";
import { extractToolFilePath } from "@/common/utils/tools/toolInputFilePath";
import {
  formatPathSkillsResultField,
  type PathSkillActivation,
} from "@/node/services/agentSkills/pathSkillActivation";
import type { GoalDefaults } from "@/constants/goals";
import type { ProjectRef, WorkspaceMetadata } from "@/common/types/workspace";

export type WorkspaceHeartbeatSettings = NonNullable<WorkspaceMetadata["heartbeat"]>;
export type WorkspaceHeartbeatSettingsUpdate = Partial<WorkspaceHeartbeatSettings>;

export interface WorkspaceHeartbeatToolService {
  getHeartbeatSettings(workspaceId: string): WorkspaceHeartbeatSettings | null;
  setHeartbeatSettings(
    workspaceId: string,
    settings: WorkspaceHeartbeatSettingsUpdate
  ): Promise<Result<WorkspaceHeartbeatSettings, string>>;
  unsetHeartbeatSettings(workspaceId: string): Promise<Result<void, string>>;
}

/**
 * Configuration for tools that need runtime context
 */
export interface WorkflowServiceScriptInput {
  requestedScriptPath: string;
  canonicalScriptPath: string;
  source: string;
  sourceHash: string;
  sourceKind: "skill" | "workspace-file" | "inline" | "plugin";
}

export interface WorkflowResumeServiceInput {
  workspaceId: string;
  runId: string;
  projectTrusted: boolean;
  /** A corrected script the run continues from in place of its stored one. */
  script?: WorkflowServiceScriptInput;
}

export type BashVariant = "flat" | "bashOnly";

export interface ToolConfiguration {
  /** Working directory for command execution - actual path in runtime's context (local or remote) */
  cwd: string;
  /** The HostClock of the session. Absent: nodeClock (configs that tests build by hand). */
  clock?: HostClock;
  /** The model turn plugin tool hooks report (Codex `turn_id`, `model`); see HookConfig.turn. */
  hookTurn?: HookTurn;
  /** Runtime environment for executing commands and file operations */
  runtime: Runtime;
  /** OS notifications for the notify tool. Absent: the Node layer (configs that tests build by hand). */
  desktopNotifications?: DesktopNotifications;
  /** Session locks of the todo, review pane and patch-applied watermark writes. */
  sessionLocks: SessionLocks;
  /** Session files of the todo and review pane state. Absent: the Node layer (configs that tests build by hand). */
  sessionFiles?: SessionFiles;
  /** Runtime builders of the skill tools. Absent: the Node layer (configs that tests build by hand). */
  runtimeFactory?: RuntimeFactory;
  /** Host files and paths of the home clutter scan. Absent: the Node layers (configs that tests build by hand). */
  hostFiles?: HostFiles;
  hostPaths?: HostPaths;
  /** Project roots in this workspace (single- or multi-project context for tool descriptions) */
  projects?: ProjectRef[];
  /** Environment secrets to inject (optional) */
  secrets?: Record<string, string>;
  /** MUX_ environment variables (MUX_PROJECT_PATH, MUX_RUNTIME) - set from init hook env */
  xumEnv?: Record<string, string>;
  /** Temporary directory for tool outputs in runtime's context (local or remote) */
  runtimeTempDir: string;
  /** Model used for capability checks when the runtime model is a configured alias. */
  capabilityModelString?: string;
  /** OpenAI wire format — webSearch requires "responses" */
  openaiWireFormat?: "responses" | "chatCompletions";
  /** Whether the resolved route supports xAI Responses-native tools. */
  xaiNativeToolsEnabled?: boolean;
  /**
   * Whether the resolved route runs Anthropic's native web_fetch (first-party API only, #2922).
   * false gives the model Xum's own web_fetch; unset keeps the model-based default.
   */
  anthropicNativeWebFetchEnabled?: boolean;
  /** Legacy xAI Live Search settings translated to Responses native search tools. */
  xaiSearchParameters?: NonNullable<NonNullable<MuxProviderOptions["xai"]>["searchParameters"]>;
  /** Overflow policy for bash tool output (optional, not exposed to AI) */
  overflow_policy?: "truncate" | "tmpfile";
  bashVariant?: BashVariant;
  /** Background process manager for bash tool (optional, AI-only) */
  backgroundProcessManager?: BackgroundProcessManager;
  /**
   * The `xum tool` bridge of this turn attempt (bash-only experiment on, local or worktree
   * runtime). Present: each bash call gets its own bridge token and the `xum` shim, and loses
   * the instance API token.
   */
  xumToolBridge?: BashCallBridge;
  /** Durable watchers (bash monitor.durable): list and end them by name. */
  watchers?: Pick<DurableWatchers, "list" | "stop" | "stopRun" | "saved" | "arming">;
  /** Live session queue decision, shared with stream boundaries; never cached by process managers. */
  hasQueuedMessages?: (dispatchMode?: "tool-end" | "turn-end") => boolean;
  /**
   * True when no user can answer an approval card this turn (headless `xum run`, ACP), so a bash
   * request to run outside the sandbox is denied at once instead of waiting forever.
   */
  noInteractiveUser?: boolean;
  /** When true, restrict edits to the plan file (plan agent behavior). */
  planFileOnly?: boolean;
  /** Plan file path - only this file can be edited when planFileOnly is true. */
  planFilePath?: string;
  /** Additional exact ancestor plan files surfaced in prompt context. */
  ancestorPlanFilePaths?: string[];
  /**
   * Optional callback for emitting UI-only workspace chat events.
   * Used for streaming bash stdout/stderr to the UI without sending it to the model.
   */
  emitChatEvent?: (event: WorkspaceChatMessage) => Promise<void> | void;
  /** Primary project path for workspace-scoped tools that need project-relative coordinates. */
  workspaceProjectPath?: string;
  /** Absolute cwd for workspace-scoped tools that accept execution-relative paths. */
  workspaceExecutionRootPath?: string;
  /** Workspace session directory (e.g. ~/.xum/sessions/<workspaceId>) for persistent tool state */
  workspaceSessionDir?: string;
  /** Host root of the cross-workspace artifact shelf (<xumRoot>/artifacts); see artifactShelf.ts. */
  artifactShelfRoot?: string;
  /** Workspace ID for tracking background processes and plan storage */
  workspaceId?: string;
  /** Resolved agent identity of the turn executing the tools (workflow wake provenance). */
  agentId?: string;
  /** The turn's strict-agent pin, persisted with workflow run provenance so wakes re-pin the launch agent. */
  strictAgentResolution?: SendMessageOptions["strictAgentResolution"];
  /** Pre-resolved mux-managed resource scope (global ~/.xum vs project root). */
  xumScope?: XumToolScope;
  /** Memory service for the memory tool (present only when the memory experiment is enabled). */
  historyService?: HistoryService;
  memoryService?: MemoryService;
  timelineService?: TimelineService;
  /** Status page agent queue; status_update is registered only with statusPageAgentActive. */
  statusPageAgent?: StatusPageAgentQueue;
  /**
   * Status page agent mode is active this turn: the Agent interface view is active (not a side
   * chat or compaction, scratch dir set) and the artifacts-status-page-agent experiment is on.
   */
  statusPageAgentActive?: boolean;
  /**
   * The turn's model as the user selected it (its route: a Coder instance, a custom provider),
   * which status_update queues for an Inherit Status Page model. The tools' model string is a
   * normalized identity that the model factory could route elsewhere.
   */
  statusUpdateFallbackModel?: string;
  /** Per-scope memory write policy for the current agent (defaults to read-only). */
  memoryAccess?: MemoryScopeAccess;
  /**
   * When set, every mutating memory command is limited to this exact virtual path
   * (context-budget flush turns may only write the workspace context notes).
   */
  memoryWritePath?: string;
  /**
   * Memory writes of this turn are made with project skill content in the
   * model's context; MemoryService records the provenance in its sidecar so
   * routed requests after a Project Trust revocation can withhold the files.
   */
  memoryWriteCarriesProjectSkillContent?: boolean;
  /**
   * Live per-stream counterpart of memoryWriteCarriesProjectSkillContent: true once a step of
   * THIS stream carried project skill content (a project skill read in an earlier step), so a
   * memory write in a later step records the provenance even though the pre-stream rows were clean.
   */
  projectSkillContentInContext?: () => boolean;
  /**
   * Routed turn without Project Trust: reads of project skill content are
   * refused or left out — `memory view` of a file carrying (or of unknown)
   * provenance, tainted entries of the intuition index and directory
   * listings, tainted session_history rows.
   */
  excludeProjectSkillContent?: boolean;
  /**
   * Routed turn under trust: re-reads Project Trust at a tool call (see
   * toolExcludesProjectSkillContent) — a revocation between request assembly
   * and a tool that dispatches to another provider or reads history cannot
   * wait for the next step's consent gate. Undefined for unrouted turns.
   */
  projectSkillContentStillReadable?: () => Promise<boolean>;
  /** Memory scopes the tool serves (see resolveMemoryScopes); defaults to no session scope. */
  memoryScopes?: readonly MemoryScope[];
  /** Callback to record file state for external edit detection (plan files) */
  recordFileState?: (filePath: string, state: FileState) => Promise<void>;
  /**
   * Hands the exact plan bytes a successful propose_plan read and validated to the session's
   * plan-review snapshot capture, keyed by the tool call. Backend-owned: tool results can come
   * from a delegated client, and the plan file can change after the tool read it.
   */
  recordProposedPlan?: (toolCallId: string, content: string) => void;
  /** Callback to notify that provider/config was written (triggers hot-reload). */
  onConfigChanged?: () => void;
  /** Task orchestration for sub-agent tasks */
  taskService?: TaskService;
  workspaceTurnManager?: WorkspaceTurnManager;
  /**
   * Catalog for the models_list tool, in task.model form; picker hiding does not apply.
   * Re-reads live config on every call — no cache. Absent in contexts without a
   * backend config (tests, refinement), where the tool reports unavailability.
   */
  listAvailableModels?: () => AvailableModel[];
  /** Durable workflow lifecycle service for dynamic workflow tools. */
  workflowService?: {
    getRun?(input: { workspaceId: string; runId: string }): Promise<unknown>;
    listRuns?(input: { workspaceId: string }): Promise<unknown[]>;
    startWorkflowInBackground?(input: {
      script: WorkflowServiceScriptInput;
      workspaceId: string;
      projectTrusted: boolean;
      args: unknown;
      attentionPolicy?: BackgroundWorkAttentionPolicy;
      onRunCreated?: (event: {
        runId: string;
        status: "pending";
        result: null;
        run: unknown;
      }) => Promise<void> | void;
    }): Promise<{ runId: string; status: string; result: unknown }>;
    startWorkflow?(input: {
      script: WorkflowServiceScriptInput;
      workspaceId: string;
      projectTrusted: boolean;
      args: unknown;
      abortSignal?: AbortSignal;
      backgroundOnMessageQueued?: boolean;
      onRunCreated?: (event: {
        runId: string;
        status: "pending";
        result: null;
        run: unknown;
      }) => Promise<void> | void;
    }): Promise<{ runId: string; status: string; result: unknown }>;
    interruptRun?(input: { workspaceId: string; runId: string }): Promise<unknown>;
    resumeRun?(
      input: WorkflowResumeServiceInput & ForegroundWorkflowOptions
    ): Promise<{ runId: string; status: string; result: unknown }>;
    resumeRunInBackground?(
      input: WorkflowResumeServiceInput
    ): Promise<{ runId: string; status: string; result: unknown }>;
    retryRunFromCheckpoint?(
      input: WorkflowResumeServiceInput & ForegroundWorkflowOptions
    ): Promise<{ runId: string; status: string; result: unknown }>;
    retryRunFromCheckpointInBackground?(
      input: WorkflowResumeServiceInput
    ): Promise<{ runId: string; status: string; result: unknown }>;
  };
  /** Workspace heartbeat settings service for model-facing heartbeat configuration. */
  workspaceHeartbeatService?: WorkspaceHeartbeatToolService;
  /** Workspace goal lifecycle service for model-facing goal tools. */
  goalService?: WorkspaceGoalService;
  /** Effective goal defaults for model-created goals in this workspace. */
  goalDefaults?: GoalDefaults;
  /**
   * Model running the turn that executes the tools. set_goal forwards it so a
   * model-created goal is priced against, and kicks off on, the model the user
   * is actually running — not the workspace's persisted default, which can
   * differ (one-shot model sends, delegated turns with per-turn overrides).
   */
  goalKickoffModel?: string;
  /**
   * Per-turn inputs to the goal tool gates (workspace kind,
   * agent chain). The goal tools are registered whenever goalService exists and
   * check these plus the live goal status at execution time (#5247).
   */
  goalToolContext?: GoalToolContext;
  /** Work budget (work-budget experiment): set_budget and its status line exist only with it. */
  workBudget?: WorkBudgetToolContext;
  /**
   * The JSON Schema subset of this workspace's structured result (resolveTaskOutputSchema: a
   * workflow step's, or `xum run --output-schema`'s on its run's root; the name predates the
   * second). Only a workspace with one gets agent_report, whose input schema it is.
   */
  workflowAgentOutputSchema?: unknown;
  /**
   * Checks agent_report's schema and each report: both are model-written for a workflow step.
   * Absent: the process's schema-check worker (jsonSchemaChecker()).
   */
  jsonSchemaChecker?: JsonSchemaChecker;
  /** A sub-agent (child task) workspace. */
  isSubagent?: boolean;
  /**
   * This stream runs work another agent delegated: a sub-agent's, a turn sent with
   * task(kind: "workspace"), the wake of a process such work spawned, or a send other than the
   * user's own in a workspace a sub-agent's work created. Unlike isSubagent it holds per stream,
   * so the user's own turns outside a sub-agent are never delegated work. Such work arms no
   * durable watcher.
   */
  delegatedWork?: boolean;
  /**
   * The handle of the delegated workspace turn this stream runs (its workspace-turn correlation):
   * the background processes it spawns are that turn's own (BackgroundProcess.workspaceTurnHandleId).
   */
  workspaceTurnHandleId?: string;
  /** A scratch chat (no repository). */
  scratchWorkspace?: boolean;
  /** Experiments inherited from parent (for subagent spawning) */
  experiments?: {
    tokenBudget?: boolean;
    /** Continuous compaction takes precedence over token-budget rollover (new_context). */
    continuousCompaction?: boolean;
    memory?: boolean;
    artifacts?: boolean;
    /** claude-skills-compat: discover skills from .claude/skills and ~/.claude/skills (read-only). */
    claudeSkillsCompat?: boolean;
  };
  /**
   * Stream-time knowledge of whether a token-budget rollover can be sealed (mode active,
   * automatic rollover enabled). Undefined for non-stream tool builds, which fall back to the
   * experiment gates alone.
   */
  contextBudgetRolloverAvailable?: boolean;
  /** Available sub-agents for the task tool description (dynamic context) */
  availableSubagents?: AgentDefinitionDescriptor[];
  /** Available skills for the agent_skill_read tool description (dynamic context) */
  availableSkills?: InvocableSkill[];
  /**
   * Path-scoped skill activation (`paths` frontmatter). Per-turn state shared by every
   * tool rebuild in the turn, so a skill surfaces once per context window. Absent when
   * no skill can activate: file tools then stay unwrapped.
   */
  pathSkillActivation?: PathSkillActivation;
  /**
   * Session-segment memory index for the memory tool description (dynamic
   * context, same disclosure mechanic as skills). Absent when no snapshot was
   * resolved (e.g. non-stream tool builds): the tool falls back to its base
   * description.
   */
  memoryIndexEntries?: Array<Pick<MemoryIndexEntry, "path" | "description">>;
  /** Whether the project is trusted for hook/script execution */
  trusted?: boolean;
  /** Project history index behind session_history's scope "project" actions. */
  historyIndexService?: Pick<
    HistoryIndexService,
    "projectScope" | "search" | "listSessions" | "read"
  >;
  /** Analytics service for raw SQL queries against DuckDB analytics data */
  analyticsService?: {
    executeRawQuery(sql: string): Promise<unknown>;
  };
  /**
   * Runtime holder for the tool_catalog_search tool (present only when tool
   * search is enabled and this stream may defer MCP or built-in tools).
   * `state` is assigned by aiService after policy filtering builds the catalog.
   */
  toolSearchRuntime?: ToolSearchRuntime;
  /**
   * Runtime for the mcp_prompt_get tool (present only when connected MCP
   * servers advertise prompts for this stream). `prompts` is the descriptor
   * snapshot advertised in the tool description; `getPrompt` dispatches
   * through MCPServerManager so trust and refresh gates apply.
   */
  mcpPromptRuntime?: MCPPromptRuntime;
  /** Desktop session manager for desktop automation tools */
  desktopSessionManager?: DesktopSessionManager;
  /** Native host computer use; the `computer` tool exists only for the owning workspace. */
  computerUseService?: ComputerUseService;
}

export interface MCPPromptRuntime {
  prompts: MCPPromptDescriptor[];
  /** Returned text is already UTF-8 byte-capped at the manager chokepoint. */
  getPrompt: (
    serverName: string,
    promptName: string,
    args: Record<string, string>,
    options?: { signal?: AbortSignal }
  ) => Promise<{ text: string; description?: string }>;
}

/**
 * Factory function interface for creating tools with configuration
 */
export type ToolFactory = (config: ToolConfiguration) => Tool;

/**
 * Augment a tool's description with additional instructions from "Tool: <name>" sections
 * Mutates the base tool in place to append the instructions to its description.
 * This preserves any provider-specific metadata or internal state on the tool object.
 * @param baseTool The original tool to augment
 * @param additionalInstructions Additional instructions to append to the description
 * @returns The same tool instance with the augmented description
 */
function augmentToolDescription(baseTool: Tool, additionalInstructions: string): Tool {
  // Access the tool as a record to get its properties
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
  const baseToolRecord = baseTool as any as Record<string, unknown>;
  const originalDescription =
    typeof baseToolRecord.description === "string" ? baseToolRecord.description : "";
  const augmentedDescription = `${originalDescription}\n\n${additionalInstructions}`;

  // Mutate the description in place to preserve other properties (e.g. provider metadata)
  baseToolRecord.description = augmentedDescription;

  return baseTool;
}

function wrapToolExecuteWithModelOnlyNotifications(
  toolName: string,
  baseTool: Tool,
  engine: NotificationEngine,
  // The session's clock, so a poll's `now` and the sources' own times read one clock (#7282).
  clock: HostClock
): Tool {
  // Access the tool as a record to get its properties.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
  const baseToolRecord = baseTool as any as Record<string, unknown>;
  const originalExecute = baseToolRecord.execute;

  if (typeof originalExecute !== "function") {
    return baseTool;
  }

  const executeFn = originalExecute as (this: unknown, args: unknown, options: unknown) => unknown;

  // Avoid mutating cached tools in place (e.g. MCP tools cached per workspace).
  // Repeated getToolsForModel() calls should not stack wrappers.
  const wrappedTool = cloneToolPreservingDescriptors(baseTool);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any, local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
  const wrappedToolRecord = wrappedTool as any as Record<string, unknown>;

  wrappedToolRecord.execute = async (args: unknown, options: unknown) => {
    const bridged = bridgedCallOf(options) !== undefined;
    try {
      const result: unknown = await executeFn.call(baseTool, args, options);

      let notifications: string[] = [];
      try {
        notifications = await engine.pollAfterToolCall({
          toolName,
          toolSucceeded: true,
          resultCanCarryNotifications: canCarryModelOnlyToolNotifications(result),
          bridged,
          now: clock.nowMs(),
        });
      } catch (error) {
        log.debug("[getToolsForModel] notification poll failed", { error, toolName });
      }

      return attachModelOnlyToolNotifications(result, notifications);
    } catch (error) {
      try {
        await engine.pollAfterToolCall({
          toolName,
          toolSucceeded: false,
          bridged,
          now: clock.nowMs(),
        });
      } catch (pollError) {
        log.debug("[getToolsForModel] notification poll failed", { pollError, toolName });
      }

      throw error;
    }
  };

  return wrappedTool;
}

/** The plain-object result of a tool call that reported `success: true`, else undefined. */
function asSuccessfulToolResult(result: unknown): Record<string, unknown> | undefined {
  if (result == null || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  return record.success === true ? record : undefined;
}

/**
 * Attach the persisted `path_skills` pointer to a successful direct file tool result
 * whose file matches a path-scoped skill.
 */
function attachPathSkills(
  result: unknown,
  args: unknown,
  activation: PathSkillActivation
): unknown {
  const record = asSuccessfulToolResult(result);
  const filePath = extractToolFilePath(args);
  if (record === undefined || filePath === undefined) {
    return result;
  }
  const matches = activation.takeMatches(filePath);
  if (matches.length === 0) {
    return result;
  }
  return { ...record, [PATH_SKILLS_RESULT_FIELD]: formatPathSkillsResultField(matches) };
}

/**
 * A skill the model reads mid-turn is already in context: later matching file calls
 * in the same turn must not point at it again. (Earlier turns are covered by the
 * history scan in createPathSkillActivation.)
 */
function markReadSkillSurfaced(
  result: unknown,
  args: unknown,
  activation: PathSkillActivation
): void {
  const name = args != null && typeof args === "object" ? (args as { name?: unknown }).name : null;
  if (asSuccessfulToolResult(result) !== undefined && typeof name === "string") {
    activation.markSurfaced(name);
  }
}

function workspaceTaskTools(
  config: ToolConfiguration,
  wrap: (tool: Tool) => Tool
): Record<string, Tool> {
  if (config.bashVariant === "bashOnly") return {};
  return {
    task: wrap(createTaskTool(config)),
    task_apply_git_patch: wrap(createTaskApplyGitPatchTool(config)),
    task_send_message: wrap(createTaskSendMessageTool(config)),
    task_retitle: wrap(createTaskRetitleTool(config)),
    task_remove: wrap(createTaskRemoveTool(config)),
    task_workspace_lifecycle: wrap(createTaskWorkspaceLifecycleTool(config)),
  };
}

/** The slice of an AI SDK tool this wrapper reads and replaces (no `any` casts). */
interface ExecutableTool {
  execute?: (args: unknown, options: unknown) => unknown;
}

function wrapToolExecuteWithPathSkills(
  toolName: string,
  baseTool: Tool,
  activation: PathSkillActivation
): Tool {
  const executeFn = (baseTool as ExecutableTool).execute;
  if (typeof executeFn !== "function") {
    return baseTool;
  }

  // Avoid mutating cached tools in place; repeated getToolsForModel() calls must not
  // stack wrappers.
  const wrappedTool = cloneToolPreservingDescriptors(baseTool);
  (wrappedTool as ExecutableTool).execute = async (args: unknown, options: unknown) => {
    const result: unknown = await executeFn.call(baseTool, args, options);
    // Matching never fails the tool call: on error the original result is returned.
    try {
      if (toolName === "agent_skill_read") {
        markReadSkillSurfaced(result, args, activation);
        return result;
      }
      return attachPathSkills(result, args, activation);
    } catch (error) {
      log.debug("[getToolsForModel] path skill activation failed", { error, toolName });
      return result;
    }
  };

  return wrappedTool;
}

function wrapFileToolsWithPathSkills(
  tools: Record<string, Tool>,
  config: ToolConfiguration
): Record<string, Tool> {
  const activation = config.pathSkillActivation;
  if (activation == null) {
    return tools;
  }

  const wrappedTools: Record<string, Tool> = { ...tools };
  for (const toolName of [...FILE_READ_TOOL_NAMES, ...FILE_EDIT_TOOL_NAMES, "agent_skill_read"]) {
    const baseTool = tools[toolName];
    if (baseTool != null) {
      wrappedTools[toolName] = wrapToolExecuteWithPathSkills(toolName, baseTool, activation);
    }
  }
  return wrappedTools;
}

/**
 * Always register all three goal tools when a goal service exists, whatever
 * the goal status or turn kind: adding or removing them per turn changes the
 * tool block and misses the provider prompt cache. The handlers enforce the
 * gates at execution time with typed refusals (#5247).
 */
function goalTools(config: ToolConfiguration): Record<string, Tool> {
  if (!config.goalService) return {};
  return {
    set_goal: createSetGoalTool(config),
    get_goal: createGetGoalTool(config),
    complete_goal: createCompleteGoalTool(config),
  };
}

function wrapToolsWithModelOnlyNotifications(
  tools: Record<string, Tool>,
  config: ToolConfiguration
): Record<string, Tool> {
  if (!config.workspaceSessionDir) {
    return tools;
  }

  const engine = new NotificationEngine([
    new TodoListReminderSource({
      workspaceSessionDir: config.workspaceSessionDir,
      // mutation-equivalent: sessionFiles is a SessionFiles object or undefined, so ?? and || agree
      sessionFiles: config.sessionFiles ?? nodeSessionFiles,
      bashOnly: config.bashVariant === "bashOnly",
    }),
    ...(cluttersThisHost(config) ? [homeClutterSource(config)] : []),
    ...(config.workBudget != null ? [new WorkBudgetSource(config.workBudget)] : []),
  ]);

  const wrappedTools: Record<string, Tool> = {};
  for (const [toolName, tool] of Object.entries(tools)) {
    wrappedTools[toolName] = wrapToolExecuteWithModelOnlyNotifications(
      toolName,
      tool,
      engine,
      // mutation-equivalent: clock is a HostClock object or undefined, so ?? and || agree
      config.clock ?? nodeClock
    );
  }

  return wrappedTools;
}

/**
 * Only commands on this host can clutter this host's home dir, so gate on the runtime type
 * (XUM_RUNTIME), not on XUM_SCRATCH_DIR, which SSH/Docker/devcontainer export too. The
 * env value also covers multi-project local workspaces, whose MultiProjectRuntime wrapper is
 * not a LocalBaseRuntime. The reminder points at $XUM_SCRATCH_DIR, so it must be set.
 */
function cluttersThisHost({ xumEnv }: ToolConfiguration): boolean {
  return (
    (xumEnv?.XUM_RUNTIME === "local" || xumEnv?.XUM_RUNTIME === "worktree") &&
    xumEnv.XUM_SCRATCH_DIR != null
  );
}

function homeClutterSource(config: ToolConfiguration): HomeClutterReminderSource {
  // The host user's real home is where clutter piles up. A HOME override (project
  // secret, .xum/tool_env) already sends writes elsewhere, so it is not tracked.
  // mutation-equivalent: hostPaths is a HostPaths object or undefined, so ?? and || agree
  const homeDir = (config.hostPaths ?? nodeHostPaths).userHome();
  return new HomeClutterReminderSource({
    homeDir,
    workspaceId: config.workspaceId,
    // The loop's HostFiles reads the home dir (phase 5).
    scanner: getSharedClutterScanner(homeDir, config.hostFiles),
    clock: config.clock,
  });
}

function wrapBashForBashOnly(
  tools: Record<string, Tool>,
  config: ToolConfiguration
): Record<string, Tool> {
  const internalBash = tools.bash;
  if (config.bashVariant !== "bashOnly" || internalBash?.execute == null) return tools;

  const internalExecute = internalBash.execute;
  const modelBash: Tool = Object.assign(cloneToolPreservingDescriptors(internalBash), {
    inputSchema: BashOnlyBashArgsSchema,
    execute: (modelArgs: unknown, options: Parameters<typeof internalExecute>[1]): unknown => {
      const view = bashInput(modelArgs);
      assert(view != null, "the bash-only schema admitted an input bashInput cannot read");
      return internalExecute.call(internalBash, view, options);
    },
  });
  return { ...tools, bash: modelBash };
}

/**
 * Wrap tools with hook support.
 *
 * If any of these exist, each tool execution is wrapped:
 * - `.xum/tool_pre` (pre-hook)
 * - `.xum/tool_post` (post-hook)
 * - `.xum/tool_hook` (legacy pre+post)
 */
function wrapToolsWithHooks(
  tools: Record<string, Tool>,
  config: ToolConfiguration
): Record<string, Tool> {
  const hookConfig = deriveToolHookConfig(config);
  if (hookConfig === null) {
    return tools;
  }

  const wrappedTools: Record<string, Tool> = {};
  for (const [toolName, tool] of Object.entries(tools)) {
    wrappedTools[toolName] = withHooks(toolName, tool, hookConfig);
  }

  return wrappedTools;
}

async function getDesktopTools(config: ToolConfiguration): Promise<Record<string, Tool>> {
  if (config.desktopSessionManager == null || config.workspaceId == null) {
    return {};
  }

  try {
    const capability = await config.desktopSessionManager.getCapability(config.workspaceId);
    if (!capability.available) {
      return {};
    }

    return createDesktopTools(config, config.desktopSessionManager);
  } catch (error) {
    log.warn("[getToolsForModel] failed to resolve desktop tool capability", {
      error,
      workspaceId: config.workspaceId,
    });
    return {};
  }
}

/**
 * Get tools available for a specific model with configuration
 *
 * Providers are lazy-loaded to reduce startup time. AI SDK providers are only
 * imported when actually needed for a specific model.
 *
 * @param modelString The model string in format "provider:model-id"
 * @param config Required configuration for tools
 * @param workspaceId Workspace ID for init state tracking (required for runtime tools)
 * @param initStateManager Init state manager for runtime tools to wait for initialization
 * @param toolInstructions Optional map of tool names to additional instructions from "Tool: <name>" sections
 * @returns Promise resolving to record of tools available for the model
 */
/**
 * Whether a Claude model id is at least version `major.minor`.
 *
 * Two-segment IDs:    claude-{variant}-{major}-{minor} (e.g. claude-sonnet-4-6, claude-opus-4-8)
 * Pinned two-segment: claude-{variant}-{major}-{minor}-{date} (e.g. claude-opus-4-6-20260201)
 * Date-based:        claude-{variant}-{major}-{date} (e.g. claude-sonnet-4-20250514)
 * Major-only IDs:     claude-{variant}-{major} (e.g. claude-sonnet-5, claude-fable-5,
 *                     claude-mythos-5) — the dateless naming adopted for the 5 generation.
 *
 * The minor segment is optional so major-only IDs (Sonnet 5, Fable 5, Mythos 5, future Opus 5+)
 * are recognized; those are all > 4 and qualify. The variant segment must be alphabetic so older
 * third-generation IDs like claude-3-5-sonnet-20241022 do not get misread as major=5. The \d{1,2}
 * constraint accepts 1-2 digit version numbers (1–99) while rejecting 8-digit date suffixes, so
 * date-based IDs like claude-sonnet-4-20250514 parse as major=4 / no minor and never meet a 4.x
 * minimum. The (?:-|$) lookahead allows an optional pinned date to follow.
 */
function isClaudeAtLeast(modelId: string, major: number, minor: number): boolean {
  const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(modelId);
  if (!match) return false;
  const modelMajor = parseInt(match[1], 10);
  const modelMinor = match[2] != null ? parseInt(match[2], 10) : undefined;
  return (
    modelMajor > major || (modelMajor === major && modelMinor !== undefined && modelMinor >= minor)
  );
}

/** Returns true when an Anthropic model supports webFetch_20250910 (Claude 4.6+). */
export function supportsAnthropicNativeWebFetch(modelId: string): boolean {
  return isClaudeAtLeast(modelId, 4, 6);
}

/**
 * Whether this request gets Anthropic's native web_fetch instead of Xum's: Claude 4.6+, no
 * tool hooks that must gate each fetch (#5840), and a route that runs it (#2922).
 */
function offersAnthropicNativeWebFetch(
  capabilityModelId: string,
  hooksCanRun: boolean,
  config: Pick<ToolConfiguration, "anthropicNativeWebFetchEnabled">
): boolean {
  return (
    supportsAnthropicNativeWebFetch(capabilityModelId) &&
    !hooksCanRun &&
    config.anthropicNativeWebFetchEnabled !== false
  );
}

/** Returns true when an Anthropic model accepts `defer_loading` and `tool_reference` (Claude 4.5+). */
export function supportsAnthropicToolSearch(modelId: string): boolean {
  return isClaudeAtLeast(modelId, 4, 5);
}

interface XaiWebSearchOptions {
  allowedDomains?: string[];
  excludedDomains?: string[];
}

interface XaiXSearchOptions {
  allowedXHandles?: string[];
  excludedXHandles?: string[];
  fromDate?: string;
  toDate?: string;
}

interface XaiSearchSourceRecord extends Record<string, unknown> {
  type: "web" | "x" | "news" | "rss";
}

function getXaiSearchSources(
  searchParameters: ToolConfiguration["xaiSearchParameters"]
): XaiSearchSourceRecord[] {
  const rawSources = (searchParameters as { sources?: unknown } | undefined)?.sources;
  if (!Array.isArray(rawSources)) {
    return [];
  }

  return rawSources.filter((source): source is XaiSearchSourceRecord => {
    if (typeof source !== "object" || source === null) return false;
    const type = (source as { type?: unknown }).type;
    return type === "web" || type === "x" || type === "news" || type === "rss";
  });
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function readIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return undefined;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value
    ? undefined
    : value;
}

function getXaiNativeSearchConfiguration(
  searchParameters: ToolConfiguration["xaiSearchParameters"]
): {
  webSearch?: XaiWebSearchOptions;
  xSearch?: XaiXSearchOptions;
} {
  if (searchParameters?.mode === "off") {
    return {};
  }

  const rawSearchParameters = searchParameters as Record<string, unknown> | undefined;
  const fromDate = readIsoDate(rawSearchParameters?.fromDate);
  const toDate = readIsoDate(rawSearchParameters?.toDate);
  const sources = getXaiSearchSources(searchParameters);
  const webSources = sources.filter((source) => source.type === "web");
  const newsSources = sources.filter((source) => source.type === "news");
  const xSources = sources.filter((source) => source.type === "x");
  const rssDomains = Array.from(
    new Set(
      sources
        .filter((source) => source.type === "rss")
        .flatMap((source) => readStringArray(source.links))
        .map((link) => {
          try {
            return new URL(link).hostname;
          } catch {
            return undefined;
          }
        })
        .filter((domain): domain is string => domain != null)
    )
  );
  const configuredAllowedDomains = Array.from(
    new Set([
      ...webSources.flatMap((source) => readStringArray(source.allowedWebsites)),
      ...rssDomains,
    ])
  );
  const configuredExcludedDomains = Array.from(
    new Set([
      ...webSources.flatMap((source) => readStringArray(source.excludedWebsites)),
      ...newsSources.flatMap((source) => readStringArray(source.excludedWebsites)),
    ])
  );
  const configuredAllowedXHandles = Array.from(
    new Set(
      xSources.flatMap((source) => {
        const included = readStringArray(source.includedXHandles);
        return included.length > 0 ? included : readStringArray(source.xHandles);
      })
    )
  );
  const configuredExcludedXHandles = Array.from(
    new Set(xSources.flatMap((source) => readStringArray(source.excludedXHandles)))
  );
  // Native search caps domain filters at five and X-handle filters at twenty. The
  // installed SDK is patched to match xAI's documented 20-handle limit. Allowed and
  // excluded filters are mutually exclusive, so an allowlist wins after subtracting
  // excluded entries. If a legacy config exceeds a cap, omit that restriction instead
  // of dropping only later source entries and creating a misleading partial translation.
  const effectiveAllowedDomains = configuredAllowedDomains.filter(
    (domain) => !configuredExcludedDomains.includes(domain)
  );
  const allowedDomains =
    effectiveAllowedDomains.length > 0 && effectiveAllowedDomains.length <= 5
      ? effectiveAllowedDomains
      : undefined;
  const excludedDomains =
    allowedDomains == null &&
    configuredExcludedDomains.length > 0 &&
    configuredExcludedDomains.length <= 5
      ? configuredExcludedDomains
      : undefined;
  const effectiveAllowedXHandles = configuredAllowedXHandles.filter(
    (handle) => !configuredExcludedXHandles.includes(handle)
  );
  const allowedXHandles =
    effectiveAllowedXHandles.length > 0 && effectiveAllowedXHandles.length <= 20
      ? effectiveAllowedXHandles
      : undefined;
  const excludedXHandles =
    allowedXHandles == null &&
    configuredExcludedXHandles.length > 0 &&
    configuredExcludedXHandles.length <= 20
      ? configuredExcludedXHandles
      : undefined;
  const hasExplicitSources = sources.length > 0;
  const enableWebSearch =
    !hasExplicitSources ||
    sources.some(
      (source) => source.type === "web" || source.type === "news" || source.type === "rss"
    );
  const enableXSearch = !hasExplicitSources || xSources.length > 0;

  return {
    ...(enableWebSearch && {
      webSearch: {
        ...(allowedDomains != null && { allowedDomains }),
        ...(excludedDomains != null && { excludedDomains }),
      },
    }),
    ...(enableXSearch && {
      xSearch: {
        ...(allowedXHandles != null && { allowedXHandles }),
        ...(excludedXHandles != null && { excludedXHandles }),
        ...(fromDate != null && { fromDate }),
        ...(toDate != null && { toDate }),
      },
    }),
  };
}

export function getForcedXaiSearchToolNames(
  modelString: string,
  searchParameters: ToolConfiguration["xaiSearchParameters"]
): string[] | undefined {
  if (!isGrokFrontierModel(modelString) || searchParameters?.mode !== "on") {
    return undefined;
  }

  const nativeSearch = getXaiNativeSearchConfiguration(searchParameters);
  const toolNames = [
    ...(nativeSearch.webSearch != null ? ["web_search"] : []),
    ...(nativeSearch.xSearch != null ? ["x_search"] : []),
  ];
  return toolNames.length > 0 ? toolNames : undefined;
}

/**
 * The provider-native web tools a model gets; a native web_fetch replaces Xum's. Bash-only mode
 * gets none: its model calls bash and attach_file alone, a native tool's schema would ride every
 * request's prompt prefix (Anthropic's web_search is about 2.4k tokens), and the bridge cannot run
 * one. Xum's web_fetch stays, so bash-only fetches pages with `xum tool web_fetch`. Provider SDKs
 * load lazily, so startup does not load them all.
 */
async function providerWebTools(
  provider: string,
  capabilityModelString: string,
  capabilityModelId: string,
  config: ToolConfiguration
): Promise<Record<string, Tool>> {
  if (config.bashVariant === "bashOnly") return {};
  switch (provider) {
    case "anthropic":
      return anthropicWebTools(capabilityModelId, config);
    case "openai":
      return openaiWebTools(capabilityModelId, config);
    case "xai":
      return xaiWebTools(capabilityModelString, config);
    // Gemini (google, google-vertex) gets no built-in tools: google_search broke Gemini's
    // implicit caching, and agents never called it or url_context.
    default:
      return {};
  }
}

async function anthropicWebTools(
  capabilityModelId: string,
  config: ToolConfiguration
): Promise<Record<string, Tool>> {
  const { anthropic } = await import("@ai-sdk/anthropic");
  // Tool hooks (.xum/tool_pre, .xum/tool_post) can run only here (trusted project). A
  // provider-native tool runs on the provider, so no hook can gate it. While hooks can run,
  // fetch goes through Xum's hook-wrapped client web_fetch instead of native fetch
  // (Anthropic web_fetch_20250910), so every fetch is gated, including
  // after a hook is added mid-turn: withHooks finds hook files again on each call. User
  // decision (#5840, Option A): trusted projects lose native fetch even with no hook file.
  // Native web search has no client version and stays unhooked.
  const hooksCanRun = deriveToolHookConfig(config) !== null;

  // webFetch_20250910 was introduced with the Claude 4.6 generation.
  // Sending it to an older model (e.g. claude-sonnet-4-5) causes an API error,
  // so only override web_fetch when the model is >= 4.6.
  //
  // Known limitations when the native override is active:
  // - Cannot reach private/localhost URLs (Anthropic's servers can't see workspace network).
  // - Tool hooks are skipped (no execute()), so it is used only where hooks cannot run.
  // - Only the first-party API runs it: proxies and Vertex/Bedrock reject the whole
  //   request on the unknown tool type, so those routes keep the client web_fetch.
  return {
    // Provider-specific tool types are compatible with Tool at runtime
    web_search: anthropic.tools.webSearch_20250305({ maxUses: 1000 }) as Tool,
    ...(offersAnthropicNativeWebFetch(capabilityModelId, hooksCanRun, config) && {
      web_fetch: anthropic.tools.webFetch_20250910({ maxUses: 1000 }) as Tool,
    }),
  };
}

async function openaiWebTools(
  capabilityModelId: string,
  config: ToolConfiguration
): Promise<Record<string, Tool>> {
  // Only the Responses API has web search, and only some models support it (not o1, o3, etc.).
  if (
    config.openaiWireFormat === "chatCompletions" ||
    !(capabilityModelId.includes("gpt-5") || capabilityModelId.includes("gpt-4"))
  ) {
    return {};
  }
  const { openai } = await import("@ai-sdk/openai");
  return { web_search: openai.tools.webSearch({ searchContextSize: "high" }) as Tool };
}

function xaiWebTools(
  capabilityModelString: string,
  config: ToolConfiguration
): Record<string, Tool> {
  if (!isGrokFrontierModel(capabilityModelString) || config.xaiNativeToolsEnabled === false) {
    return {};
  }
  const nativeSearch = getXaiNativeSearchConfiguration(config.xaiSearchParameters);
  return {
    ...(nativeSearch.webSearch != null && {
      web_search: xai.tools.webSearch(nativeSearch.webSearch) as Tool,
    }),
    ...(nativeSearch.xSearch != null && {
      x_search: xai.tools.xSearch(nativeSearch.xSearch) as Tool,
    }),
  };
}

/**
 * session_history reads sealed context windows (token budget) and, with Agent Memory, the
 * transcripts of every workspace in the project (scope "project"). new_context stays
 * token-budget only.
 */
function isSessionHistoryEnabled(config: ToolConfiguration): boolean {
  return config.experiments?.tokenBudget === true || config.experiments?.memory === true;
}

/**
 * Continuous compaction takes precedence over token-budget rollover
 * (AgentSession.isTokenBudgetActive), so new_context is not offered with them. A 100% threshold
 * also disables sealing, but that is a settings edit during the workspace's life: the tool stays
 * registered (stable tool block for prompt caching, #5249) and refuses at execution, so no stale
 * receipt is persisted.
 */
function isNewContextOffered(config: ToolConfiguration): boolean {
  const experiments = config.experiments;
  return experiments?.tokenBudget === true && experiments.continuousCompaction !== true;
}

function toolAllowlistOptions(
  config: ToolConfiguration
): NonNullable<Parameters<typeof getAvailableTools>[1]> {
  return {
    enableAgentReport: config.workflowAgentOutputSchema != null,
    enableAnalyticsQuery: Boolean(config.analyticsService),
    enableDynamicWorkflows: Boolean(config.workflowService),
    enableSessionHistory: isSessionHistoryEnabled(config),
    enableNewContext: config.experiments?.tokenBudget === true,
    enableMemory: Boolean(config.memoryService && config.experiments?.memory),
    enableTimelineEvent: Boolean(config.timelineService),
    enableArtifacts:
      config.experiments?.artifacts === true && config.xumEnv?.XUM_SCRATCH_DIR != null,
    enableStatusUpdate: isStatusUpdateEnabled(config),
    enableWorkBudget: canSetWorkBudget(config.workBudget),
    enableToolSearch: Boolean(config.toolSearchRuntime),
    enableMcpPromptGet: Boolean(config.mcpPromptRuntime),
    // Sub-agents do not get the parent's Review pane, which keeps the toolset in sync with the
    // system prompt, and scratch chats have no repository to review.
    enableReviewPane: !config.isSubagent && !config.scratchWorkspace,
    // Scratch sub-agents share the chat's folder and never produce patches.
    enableGitPatches: !config.scratchWorkspace,
  };
}

export async function getToolsForModel(
  modelString: string,
  config: ToolConfiguration,
  workspaceId: string,
  initStateManager: InitStateManager,
  toolInstructions?: Record<string, string>,
  mcpTools?: Record<string, Tool>
): Promise<Record<string, Tool>> {
  const capabilityModelString = config.capabilityModelString ?? modelString;
  const [provider, modelId] = modelString.split(":");
  // Provider-native tool availability keys on the RESOLVED capability
  // identity so mappedToModel aliases inherit their base model's native
  // tools (web_search/web_fetch); the raw alias id says nothing about them.
  const capabilityModelId = capabilityModelString.split(":")[1] ?? modelId;

  // Helper to reduce repetition when wrapping runtime tools
  const wrap = <TParameters, TResult>(tool: Tool<TParameters, TResult>) =>
    wrapWithInitWait(tool, workspaceId, initStateManager);

  // Runtime-dependent tools need to wait for workspace initialization
  // Wrap them to handle init waiting centrally instead of in each tool
  const runtimeTools: Record<string, Tool> = {
    file_read: wrap(createFileReadTool(config)),
    attach_file: wrap(createAttachFileTool(config)),
    agent_skill_read: wrap(createAgentSkillReadTool(config)),
    agent_skill_read_file: wrap(createAgentSkillReadFileTool(config)),
    file_edit_replace_string: wrap(createFileEditReplaceStringTool(config)),
    file_edit_insert: wrap(createFileEditInsertTool(config)),
    // file_edit_replace_lines was removed: it caused models (particularly GPT-5-Codex)
    // to leave repositories broken through concurrent edits and line-number
    // miscalculations. Its TOOL_DEFINITIONS entry and renderers stay so older
    // transcripts containing it still render.

    // In bash-only mode workspace operations are CLI commands, never model tools (even
    // for a custom agent that requires a task tool). The shared tools serve only jobs.
    ...workspaceTaskTools(config, wrap),
    task_await: wrap(createTaskAwaitTool(config)),
    task_stop: wrap(createTaskStopTool(config)),
    task_list: wrap(createTaskListTool(config)),

    // Bash execution (foreground/background). Manage background output via task_await/task_list/task_terminate.
    bash: wrap(createBashTool(config)),

    // Legacy bash process tools (deprecated)
    bash_output: wrap(createBashOutputTool(config)),
    bash_background_list: wrap(createBashBackgroundListTool(config)),
    bash_background_terminate: wrap(createBashBackgroundTerminateTool(config)),

    web_fetch: wrap(createWebFetchTool(config)),
    ...(isSessionHistoryEnabled(config)
      ? { session_history: wrap(createSessionHistoryTool(config)) }
      : {}),
    ...(isNewContextOffered(config) ? { new_context: wrap(createNewContextTool(config)) } : {}),

    // Agent memory (experiment-gated; off => no tool, no context cost)
    ...(config.memoryService && config.experiments?.memory
      ? { memory: wrap(createMemoryTool(config)) }
      : {}),
  };

  // HeartbeatService intentionally skips child task workspaces.
  const shouldExposeHeartbeatTool = config.workspaceHeartbeatService != null && !config.isSubagent;

  // Non-runtime tools execute immediately (no init wait needed)
  // Note: Tool availability is controlled by agent tool policy (allowlist), not mode checks here.
  const nonRuntimeTools: Record<string, Tool> = {
    mux_agents_read: createXumAgentsReadTool(config),
    mux_agents_write: createXumAgentsWriteTool(config),
    agent_skill_list: createAgentSkillListTool(config),
    models_list: createModelsListTool(config),
    agent_skill_write: createAgentSkillWriteTool(config),
    agent_skill_delete: createAgentSkillDeleteTool(config),
    mux_config_read: createXumConfigReadTool(config),
    mux_config_write: createXumConfigWriteTool(config),
    skills_catalog_search: createSkillsCatalogSearchTool(config),
    skills_catalog_read: createSkillsCatalogReadTool(config),
    ...(config.toolSearchRuntime ? { tool_catalog_search: createToolSearchTool(config) } : {}),
    ...(config.mcpPromptRuntime ? { mcp_prompt_get: createMcpPromptGetTool(config) } : {}),
    ...(config.timelineService ? { timeline_event: createTimelineEventTool(config) } : {}),
    ...createStatusUpdateTools(config, modelString),
    // Only where $XUM_SCRATCH_DIR exists: without it the description's
    // "$XUM_SCRATCH_DIR/artifacts/" would expand to "/artifacts/".
    ...(config.experiments?.artifacts && config.xumEnv?.XUM_SCRATCH_DIR != null
      ? { artifact_list: createArtifactListTool(config) }
      : {}),
    // Records live in the session dir, so publishing also needs one.
    ...(config.experiments?.artifacts &&
    config.xumEnv?.XUM_SCRATCH_DIR != null &&
    config.workspaceSessionDir != null
      ? { artifact: createArtifactTool(config) }
      : {}),
    // The shelf is host-local, so reading it needs no scratch dir.
    ...(config.experiments?.artifacts && config.artifactShelfRoot != null
      ? { artifact_read: createArtifactReadTool(config) }
      : {}),
    ask_user_question: createAskUserQuestionTool(config),
    propose_plan: createProposePlanTool(config),
    // propose_name and propose_status are intentionally NOT registered here —
    // they are only used by the internal workspace-naming path
    // (workspaceTitleGenerator.ts) and the sidebar agent-status path
    // (workspaceStatusGenerator.ts), which create the tool inline. Exposing
    // them in the default toolset would let exec-derived agents see their
    // "call me immediately" descriptions.
    ...(config.workflowService
      ? {
          workflow_run: createWorkflowRunTool(config),
          workflow_resume: createWorkflowResumeTool(config),
        }
      : {}),
    ...(config.workflowAgentOutputSchema != null
      ? {
          agent_report: await createCheckedAgentReportTool(config),
        }
      : {}),
    ...(shouldExposeHeartbeatTool ? { heartbeat: createHeartbeatTool(config) } : {}),
    ...goalTools(config),
    ...(canSetWorkBudget(config.workBudget) ? { set_budget: createSetBudgetTool(config) } : {}),
    todo_write: createTodoWriteTool(config),
    todo_read: createTodoReadTool(config),
    review_pane_update: createReviewPaneUpdateTool(config),
    review_pane_get: createReviewPaneGetTool(config),
    notify: createNotifyTool(config),
    ...(config.analyticsService
      ? {
          analytics_query: createAnalyticsQueryTool(config),
        }
      : {}),
  };

  const desktopTools = await getDesktopTools(config);
  // Each stream keeps the grant it starts with: turning computer use off takes effect
  // immediately, and turning it back on applies from the next stream.
  const computerUseGrant =
    config.workspaceId == null ? null : config.computerUseService?.grantFor(config.workspaceId);
  const computerUseTools: Record<string, Tool> =
    computerUseGrant != null ? { computer: createComputerTool(computerUseGrant) } : {};

  // Base tools available for all models
  const baseTools: Record<string, Tool> = {
    ...runtimeTools,
    ...nonRuntimeTools,
    ...desktopTools,
    ...computerUseTools,
  };

  let allTools = { ...baseTools, ...(mcpTools ?? {}) };
  try {
    // OpenAI's Responses API rejects JSON Schema keywords that MCP servers use (minLength,
    // maximum, default, ...), so OpenAI gets sanitized MCP schemas on either wire.
    const providerMcpTools =
      provider === "openai" && mcpTools ? sanitizeMCPToolsForOpenAI(mcpTools) : mcpTools;
    allTools = {
      ...baseTools,
      ...(providerMcpTools ?? {}),
      ...(await providerWebTools(provider, capabilityModelString, capabilityModelId, config)),
    };
  } catch (error) {
    // If tools aren't available, just use base tools
    log.error(`No web search tools available for ${provider}:`, error);
  }

  // Filter tools to the canonical allowlist so system prompt + toolset stay in sync.
  // Include MCP tools even if they're not in getAvailableTools().
  const allowlistedToolNames = new Set(
    getAvailableTools(capabilityModelString, toolAllowlistOptions(config))
  );
  for (const toolName of Object.keys(mcpTools ?? {})) {
    allowlistedToolNames.add(toolName);
  }

  allTools = Object.fromEntries(
    Object.entries(allTools).filter(([toolName]) => allowlistedToolNames.has(toolName))
  );

  let finalTools = allTools;
  // Apply tool-specific instructions if provided
  if (toolInstructions) {
    const augmentedTools: Record<string, Tool> = {};
    for (const [toolName, baseTool] of Object.entries(allTools)) {
      const instructions = toolInstructions[toolName];
      if (instructions) {
        augmentedTools[toolName] = augmentToolDescription(baseTool, instructions);
      } else {
        augmentedTools[toolName] = baseTool;
      }
    }
    finalTools = augmentedTools;
  }

  // Path-scoped skill pointers ride the file tool results and are persisted. Wrap
  // inside the hooks so matching sees the args a tool.execute hook may have rewritten.
  finalTools = wrapFileToolsWithPathSkills(finalTools, config);

  // Apply hook wrapping (hooks wrap each tool execution)
  finalTools = wrapToolsWithHooks(finalTools, config);

  // Outside the hooks, so they see the internal view the model's bash-only input maps to.
  finalTools = wrapBashForBashOnly(finalTools, config);

  // Then apply model-only notifications (adds notifications to results)
  finalTools = wrapToolsWithModelOnlyNotifications(finalTools, config);

  // Sort tool names so provider prompt cache prefixes stay byte-identical
  // across turns, even when tool composition sources are assembled in a
  // different order.
  return Object.fromEntries(Object.entries(finalTools).sort(([a], [b]) => a.localeCompare(b)));
}
