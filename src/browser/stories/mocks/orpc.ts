/**
 * Mock ORPC client factory for Storybook stories.
 *
 * Creates a client that matches the AppRouter interface with configurable mock data.
 */
import { isolationFromRuntimeId, type IsolationChoice } from "@/common/types/isolation";
import { DEFAULT_GOAL_DEFAULTS, normalizeGoalDefaults, type GoalDefaults } from "@/constants/goals";
import type { GoalBoardSnapshot } from "@/common/types/goal";
import type { MCPSettingValue, MCPSettingsSnapshot } from "@/common/utils/mcpSettings";
import type { TimelineEvent } from "@/common/orpc/schemas/timeline";
import type { CredentialStatus } from "@/common/orpc/schemas/credentials";
import type { AgentResourceLimitsState } from "@/common/orpc/schemas/agentResourceLimits";
import type { AgentResourceLimits } from "@/common/config/schemas/agentResourceLimits";
import { patchAgentSandbox, type AgentSandboxPatch } from "@/common/config/schemas/agentSandbox";
import type { AgentSandboxState } from "@/common/orpc/schemas/agentSandbox";
import type { ExperimentId } from "@/common/constants/experiments";
import type {
  MemoryConsolidationRecordPayload,
  MemoryConsolidationStatusPayload,
  MemoryFileInfo,
} from "@/common/orpc/schemas/memory";
import type {
  ArtifactListing,
  ArtifactReadResult,
  ArtifactShelfListing,
  PinnedArtifactFile,
} from "@/common/orpc/schemas/artifacts";
import { EMPTY_BACKUP_PLUGIN_REPORT, type BackupPluginReport } from "@/common/orpc/schemas/backup";
import type { MCPPromptDescriptor } from "@/common/orpc/schemas/mcp";
import type { McpAppToolCallResult, McpAppView } from "@/common/orpc/schemas/mcpApps";
import type { APIClient } from "@/browser/contexts/API";
import { createMockReviewStateApi } from "./reviewState";
import { createMockDraftsApi } from "./drafts";
import type {
  AgentDefinitionDescriptor,
  AgentDefinitionPackage,
} from "@/common/types/agentDefinition";
import type {
  AgentSkillDescriptor,
  AgentSkillIssue,
  AgentSkillUnavailableSource,
} from "@/common/types/agentSkill";
import type {
  FrontendWorkspaceMetadata,
  WorkspaceActivitySnapshot,
} from "@/common/types/workspace";
import type { ProjectConfig } from "@/node/config";
import type {
  ModelCatalogSearchInput,
  WorkspaceChatMessage,
  ProvidersConfigMap,
  WorkspaceStatsSnapshot,
  ServerAuthSession,
  ApiServerStatus,
  UpdateStatus,
} from "@/common/orpc/types";
import type { UpdateChannel } from "@/common/types/project";
import type {
  ProjectGitStatusResult as ApiProjectGitStatusResult,
  WatcherListItem,
} from "@/common/orpc/schemas/api";
import type { MuxMessage } from "@/common/types/message";
import type { ThinkingLevel } from "@/common/types/thinking";
import type { DebugLlmRequestSnapshot } from "@/common/types/debugLlmRequest";
import type { NameGenerationError } from "@/common/types/errors";
import type { Secret } from "@/common/types/secrets";
import type { MCPHttpServerInfo, MCPServerIdentity, MCPServerInfo } from "@/common/types/mcp";
import type {
  AgentPluginInstallMethod,
  AgentPluginInstallPreview,
  AgentPluginMarketplaceListing,
  AgentPluginListItem,
  AgentPluginUpdateCheck,
  AgentPluginUpdateReview,
  AgentPluginHooks,
  AgentPluginPendingSignOuts,
} from "@/common/orpc/schemas/agentPlugins";
import type { MCPOAuthAuthStatus } from "@/common/types/mcpOauth";
import type { ChatStats } from "@/common/types/chatStats";
import {
  normalizeRuntimeEnablement,
  RUNTIME_ENABLEMENT_IDS,
  type RuntimeEnablementId,
} from "@/common/types/runtime";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import {
  DEFAULT_TASK_SETTINGS,
  normalizeTaskSettings,
  type TaskSettings,
} from "@/common/types/tasks";
import { normalizeAgentAiDefaults, type AgentAiDefaults } from "@/common/types/agentAiDefaults";
import { createAsyncMessageQueue } from "@/common/utils/asyncMessageQueue";
import type {
  CoderInfo,
  CoderListPresetsResult,
  CoderListTemplatesResult,
  CoderListWorkspacesResult,
  CoderPreset,
  CoderTemplate,
  CoderWorkspace,
} from "@/common/orpc/schemas/coder";
import type { CoderWorkspaceArchiveBehavior } from "@/common/config/coderArchiveBehavior";
import { resolveWorktreeCleanupMode } from "@/common/config/worktreeCleanupMode";
import type { WorktreeArchiveBehavior } from "@/common/config/worktreeArchiveBehavior";
import {
  normalizeUserPreferences,
  type UserPreferences,
} from "@/common/config/schemas/userPreferences";
import { applyMergePatch } from "@/common/utils/applyMergePatch";
import { isWorkspaceArchived } from "@/common/utils/archive";
import {
  parseSshDirectoryTrustTarget,
  TRUST_PROJECT_FIRST_ERROR,
  withSshDirectoryTrust,
} from "@/common/utils/sshDirectoryTrust";
import { searchModelCatalog } from "@/common/utils/tokens/modelCatalogSearch";
import {
  normalizeAutoModelRoutingConfig,
  type AutoModelRoutingConfig,
} from "@/common/types/autoModelRouting";
import { getProjectWorkspaceCounts } from "@/common/utils/projectRemoval";

/** Session usage data structure matching SessionUsageFileSchema */
export interface MockSessionUsage {
  byModel: Record<
    string,
    {
      input: { tokens: number; cost_usd?: number };
      cached: { tokens: number; cost_usd?: number };
      cacheCreate: { tokens: number; cost_usd?: number };
      output: { tokens: number; cost_usd?: number };
      reasoning: { tokens: number; cost_usd?: number };
      model?: string;
    }
  >;
  lastRequest?: {
    model: string;
    usage: {
      input: { tokens: number; cost_usd?: number };
      cached: { tokens: number; cost_usd?: number };
      cacheCreate: { tokens: number; cost_usd?: number };
      output: { tokens: number; cost_usd?: number };
      reasoning: { tokens: number; cost_usd?: number };
      model?: string;
    };
    timestamp: number;
  };
  version: 1;
}

export interface MockTerminalSession {
  sessionId: string;
  workspaceId: string;
  cols: number;
  rows: number;
  /** Initial snapshot returned by terminal.attach ({ type: "screenState" }). */
  screenState: string;
  /** Optional live output chunks yielded after screenState ({ type: "output" }). */
  outputChunks?: string[];
}

type MockBackupRoute = keyof APIClient["backup"];
type MockBackupRouteOutput<Route extends MockBackupRoute> = Awaited<
  ReturnType<APIClient["backup"][Route]>
>;
type MockBackupData<Route extends Exclude<MockBackupRoute, "getSettings">> = Extract<
  MockBackupRouteOutput<Route>,
  { success: true }
>["data"];
/** A fixture may leave out the plugin report: the mock then reports a backup with no plugin list. */
type MockBackupFixture<Route extends "preview" | "restore"> = Omit<
  MockBackupData<Route>,
  "plugins"
> & { plugins?: BackupPluginReport };
type MockBackupSettings = NonNullable<MockBackupRouteOutput<"getSettings">>;

export interface MockORPCClientOptions {
  /** Agent Plugin installer mock data (Settings → Plugins). */
  agentPlugins?: {
    items?: AgentPluginListItem[];
    updateChecks?: AgentPluginUpdateCheck[];
    /** Returned by agentPlugins.preview; omit to make preview fail. */
    preview?: AgentPluginInstallPreview;
    /** The error agentPlugins.preview returns when it fails. */
    previewError?: string;
    /** Returned by agentPlugins.preview for an "Install as" method; others get `preview`. */
    previewsByMethod?: Partial<Record<AgentPluginInstallMethod["kind"], AgentPluginInstallPreview>>;
    /** Returned by agentPlugins.preview without a method: a Claude Code marketplace listing. */
    marketplace?: AgentPluginMarketplaceListing;
    /** Returned by agentPlugins.preview for a marketplace entry, by entry name. */
    previewsByEntry?: Record<string, AgentPluginInstallPreview>;
    /** Returned by agentPlugins.previewUpdate for the named plugin; omit to make it fail. */
    updateReview?: AgentPluginUpdateReview;
    /** agentPlugins.getHooks data by plugin name; setHookTrust updates it in memory. */
    hooks?: Record<string, AgentPluginHooks>;
    /** Returned by agentPlugins.containerLocation; defaults to `~/.mux/plugins`. */
    containerLocation?: string;
    /** Returned by agentPlugins.pendingSignOuts; omit for no record. */
    pendingSignOuts?: AgentPluginPendingSignOuts;
    /**
     * Returned by agentPlugins.previewComponentReview for the named plugin. Confirming clears the
     * plugin's reviewRequiredCount in `items`, like the backend does.
     */
    componentReview?: AgentPluginUpdateReview;
  };
  projects?: Map<string, ProjectConfig>;
  workspaces?: FrontendWorkspaceMetadata[];
  /** Pre-seeded multi-project git status rows keyed by workspace ID. */
  projectGitStatusesByWorkspace?: Map<string, ApiProjectGitStatusResult[]>;
  /** Pre-seeded workspace activity snapshots for sidebar status/streaming stories. */
  workspaceActivitySnapshots?: Record<string, WorkspaceActivitySnapshot>;
  /** Initial backend-synced user preferences for config.getConfig. */
  userPreferences?: UserPreferences;
  /** Initial task settings for config.getConfig (e.g., Settings → Tasks section) */
  taskSettings?: Partial<TaskSettings>;
  /** Initial unified AI defaults for agents (plan/exec/compact + subagents) */
  agentAiDefaults?: AgentAiDefaults;
  /** Agent definitions to expose via agents.list */
  agentDefinitions?: AgentDefinitionDescriptor[];
  /** Coder lifecycle preferences for config.getConfig (e.g., Settings → Coder section) */
  coderWorkspaceArchiveBehavior?: CoderWorkspaceArchiveBehavior;
  /** What to do with xum-managed worktrees when archiving a chat. */
  worktreeArchiveBehavior?: WorktreeArchiveBehavior;
  /** Initial full-width transcript toggle for config.getConfig */
  chatTranscriptFullWidth?: boolean;
  /** Initial backend experiment values for config.getConfig; experiments.set updates them. */
  experiments?: Partial<Record<ExperimentId, boolean>>;
  /** Initial keep-screen-awake toggle for config.getConfig */
  keepScreenAwake?: boolean;
  /** Initial runtime enablement for config.getConfig */
  runtimeEnablement?: Record<string, boolean>;
  /** Initial default runtime for config.getConfig (global) */
  /** Legacy flat default runtime, converted to the served defaultIsolation (stories stay terse). */
  defaultRuntime?: RuntimeEnablementId | null;
  /** Initial global heartbeat default prompt for config.getConfig */
  heartbeatDefaultPrompt?: string;
  /** Initial global heartbeat default interval for config.getConfig */
  heartbeatDefaultIntervalMs?: number;
  /** Initial global goal defaults for config.getConfig */
  goalDefaults?: GoalDefaults;
  /** Agent resource limits and their status (Settings → Agents); off when omitted. */
  agentResourceLimits?: AgentResourceLimitsState;
  /** Settings > Providers > Key storage. */
  credentialStatus?: CredentialStatus;
  /** Agent sandbox setting and support (Settings → Agents); off and supported when omitted. */
  agentSandbox?: AgentSandboxState;
  /** Initial auto-model-routing tiers for config.getConfig (defaults when omitted). */
  autoModelRouting?: AutoModelRoutingConfig;
  /**
   * Pre-seeded goal-board snapshots per workspaceId. Stories that want
   * the GoalTab's Upcoming / Completed / Archived sections to render
   * populated (rather than the default empty board) pass a snapshot here
   * keyed by the workspace ID the story uses.
   */
  goalBoardSnapshots?: Map<string, GoalBoardSnapshot>;
  /** Pre-seeded timeline events served to workspace.timeline.list/subscribe for every workspace. */
  timelineEvents?: TimelineEvent[];
  /**
   * Pre-seeded memory files for memory.list (Memory tab / Settings → Memory
   * stories). read/save/delete/setPinned operate on this in-memory set.
   */
  memoryFiles?: MemoryFileInfo[];
  /** Initial dream consolidation status for memory.consolidationStatus. */
  memoryConsolidationStatus?: MemoryConsolidationStatusPayload;
  /** Optional file contents for memory.read keyed by virtual path. */
  memoryFileContents?: Map<string, string>;
  /** Artifacts tab: listing for artifacts.list and read results keyed by relative path. */
  artifacts?: {
    listing: ArtifactListing;
    files: Record<string, ArtifactReadResult>;
    /** artifacts.capabilities answer; omitted means unknown (null). */
    agentBrowserAvailable?: boolean | null;
    pinned?: PinnedArtifactFile[];
    pinnedFiles?: Record<string, ArtifactReadResult>;
    /** Shelf (M5c) listing and read results keyed by `${scope}:${name}`. */
    shelf?: ArtifactShelfListing;
    shelfFiles?: Record<string, ArtifactReadResult>;
    /** Persisted window.xum.state per artifact path (artifacts.getState); default null. */
    states?: Record<string, unknown>;
    /** When set, artifacts.sendInteraction fails with this error (the strip's error state). */
    sendInteractionError?: string;
    /** Gets every artifacts.setState call (window.xum.setState reached the host). */
    onSetState?: (input: { path: string; state: unknown }) => void;
  };
  /** MCP Apps views: mcpApps.getView by tool call ID, mcpApps.callTool per request. */
  /** When set, mcpApps.listViewDomains fails with this error (Settings' load error). */
  mcpAppViewDomainsListError?: string;
  mcpApps?: {
    views: Record<string, McpAppView>;
    callTool?: (input: { toolName: string; consented: boolean }) => McpAppToolCallResult;
    /** When set, every approveViewDomains call fails with this error. */
    approveViewDomainsError?: string;
  };
  /** Initial updater status for update.onStatus (About dialog stories). */
  updateStatus?: UpdateStatus;
  /** Release channel for update.getChannel. */
  updateChannel?: UpdateChannel;
  updateChannels?: UpdateChannel[];
  /** Initial route priority for config.getConfig */
  routePriority?: string[];
  /** Initial per-model route overrides for config.getConfig */
  routeOverrides?: Record<string, string>;
  /** Per-workspace chat callback. Return messages to emit, or use the callback for streaming. */
  onChat?: (workspaceId: string, emit: (msg: WorkspaceChatMessage) => void) => (() => void) | void;
  /** Mock for executeBash per workspace */
  executeBash?: (
    workspaceId: string,
    script: string
  ) => Promise<{ success: true; output: string; exitCode: number; wall_duration_ms: number }>;
  /** Provider configuration (API keys, base URLs, etc.) */
  providersConfig?: ProvidersConfigMap;
  /** List of available provider names */
  providersList?: string[];
  /** Splash screens already seen. Default: all of them, so no splash covers the story. */
  viewedSplashScreens?: string[];
  /** Server auth sessions for Settings → Server Access stories */
  serverAuthSessions?: ServerAuthSession[];
  /** Server status for Settings → Server Access → Pair device (default: not running). */
  apiServerStatus?: ApiServerStatus;
  /** Mock for projects.remove - return typed error to simulate failure */
  onProjectRemove?: (projectPath: string) => Awaited<ReturnType<APIClient["projects"]["remove"]>>;
  /** Override for nameGeneration.generate result (default: success) */
  nameGenerationResult?: { success: false; error: NameGenerationError };
  /** Durable watchers per workspace */
  watchers?: Map<string, WatcherListItem[]>;
  /** Background processes per workspace */
  backgroundProcesses?: Map<
    string,
    Array<{
      id: string;
      pid: number;
      script: string;
      displayName?: string;
      startTime: number;
      status: "running" | "exited" | "killed" | "failed";
      exitCode?: number;
    }>
  >;
  /** Chat Instructions scratchpads per workspace (Instructions tab / chat decoration). */
  additionalSystemContexts?: Map<string, { content: string; enabled: boolean }>;
  /** Session usage data per workspace (for Costs tab) */
  workspaceStatsSnapshots?: Map<string, WorkspaceStatsSnapshot>;
  /** Global secrets (Settings → Secrets → Global) */
  globalSecrets?: Secret[];
  /** Project secrets per project */
  projectSecrets?: Map<string, Secret[]>;
  /** Terminal sessions to expose via terminal.listSessions + terminal.attach */
  terminalSessions?: MockTerminalSession[];
  sessionUsage?: Map<string, MockSessionUsage>;
  /** Debug snapshot per workspace for the last LLM request modal */
  lastLlmRequestSnapshots?: Map<string, DebugLlmRequestSnapshot | null>;
  /** Mock transcripts for workspace.getSubagentTranscript (taskId -> persisted transcript response). */
  subagentTranscripts?: Map<
    string,
    { messages: MuxMessage[]; model?: string; thinkingLevel?: ThinkingLevel }
  >;
  /** Global MCP server configuration (Settings → MCP) */
  globalMcpServers?: Record<string, MCPServerInfo>;
  /** MCP server configuration per project */
  mcpServers?: Map<string, Record<string, MCPServerInfo>>;
  /** Optional OAuth auth status per MCP server URL (serverUrl -> status) */
  mcpOauthAuthStatus?: Map<string, MCPOAuthAuthStatus>;
  /** MCP workspace overrides per workspace */
  mcpOverrides?: Map<
    string,
    {
      disabledServers?: string[];
      enabledServers?: string[];
      toolAllowlist?: Record<string, string[]>;
    }
  >;
  /** MCP test results - maps server name to tools list (optionally with serverInfo) or error */
  mcpTestResults?: Map<string, MockMcpTestResult>;
  /** OpenAI structured settings per server name (mcp.settings.read; update merges `set`). */
  mcpSettings?: Map<string, MCPSettingsSnapshot>;
  /** Servers the workspace runs: `ifConnected` reads see only these; a plain read connects. */
  mcpSettingsConnected?: Set<string>;
  /** Every mcp.settings.read call's server names, in order (stories assert batching). */
  mcpSettingsReads?: string[][];
  /** Records the workspace of each settings read (the order of mcpSettingsReads). */
  mcpSettingsReadWorkspaces?: string[];
  /** Servers whose settings read fails with this message. */
  mcpSettingsReadErrors?: Map<string, string>;
  /**
   * When set, settings updates wait for this promise (stories hold a save in flight). A list
   * holds each update on its own gate, in call order.
   */
  mcpSettingsUpdateGate?: { promise: Promise<void> } | Array<{ promise: Promise<void> }>;
  /**
   * Per server: the snapshot the server shows after its next update (the update's values are
   * merged in). Stories use it for a schema that changes with the values.
   */
  mcpSettingsAfterUpdate?: Map<string, MCPSettingsSnapshot>;
  /** When set, the first settings read takes its values, then waits for this promise. */
  mcpSettingsFirstReadGate?: { promise: Promise<void> };
  /**
   * Per server: the snapshot its first read returns, instead of `mcpSettings` (a catalog the
   * server changed after the dialog read it). Runs and opens check `mcpSettings`, like the
   * backend's refreshed catalog: a tool without `readOnly` there needs `confirmed`.
   */
  mcpSettingsStaleFirstRead?: Map<string, MCPSettingsSnapshot>;
  /**
   * Records every settings tool action run or app open. A run returns "<tool> finished"; an app
   * opens the view `settings:<server>:<tool>` (`ui://<server>/<tool>`) of `mcpApps.views`.
   */
  mcpSettingsToolRuns?: Array<{ toolName: string; confirmed: boolean }>;
  /** When set, the first settings tool run waits for this promise (a run held in flight). */
  mcpSettingsToolRunGate?: { promise: Promise<void> };
  /** Per tool name: the setting values a run of it writes on the server (a reset, an import). */
  mcpSettingsToolRunSets?: Map<string, Record<string, MCPSettingValue>>;
  /** Tools whose runs report an MCP error (`isError`) after they wrote their values. */
  mcpSettingsToolRunErrors?: Set<string>;
  /** Tools whose runs fail (a disconnect after the dispatch) after they wrote their values. */
  mcpSettingsToolRunFailures?: Set<string>;
  /** Servers that restart after their first settings read: later reads have a new instanceToken. */
  mcpSettingsRestartAfterFirstRead?: Set<string>;
  /** When set, mcp.test waits for this promise (stories hold a Fetch Tools in flight). */
  mcpTestGate?: { promise: Promise<void> };
  /** Session icon registry for mcp.icon - maps iconRef to a PNG data URL (unknown refs resolve null) */
  mcpIcons?: Map<string, string>;
  /** Custom listBranches implementation (for testing non-git repos) */
  listBranches?: (input: {
    projectPath: string;
  }) => Promise<{ branches: string[]; recommendedTrunk: string | null }>;
  /** Custom runtimeAvailability response (for testing non-git repos) */
  runtimeAvailability?: {
    local: { available: true } | { available: false; reason: string };
    worktree: { available: true } | { available: false; reason: string };
    ssh: { available: true } | { available: false; reason: string };
    docker: { available: true } | { available: false; reason: string };
    devcontainer:
      | { available: true; configs: Array<{ path: string; label: string }>; cliVersion?: string }
      | { available: false; reason: string };
  };
  /** Custom gitInit implementation (for testing git init flow) */
  gitInit?: (input: {
    projectPath: string;
  }) => Promise<{ success: true } | { success: false; error: string }>;
  /** Idle compaction hours per project (null = disabled) */
  idleCompactionHours?: Map<string, number | null>;
  /** Coder CLI availability info */
  coderInfo?: CoderInfo;
  /** Coder templates available for workspace creation */
  coderTemplates?: CoderTemplate[];
  /** Coder presets per template name */
  coderPresets?: Map<string, CoderPreset[]>;
  /** Existing Coder workspaces */
  coderWorkspaces?: CoderWorkspace[];
  /** Override Coder template list result (including error states) */
  coderTemplatesResult?: CoderListTemplatesResult;
  /** Override Coder preset list result per template (including error states) */
  coderPresetsResult?: Map<string, CoderListPresetsResult>;
  /** Override Coder workspace list result (including error states) */
  coderWorkspacesResult?: CoderListWorkspacesResult;
  /** Available agent skills (descriptors) */
  agentSkills?: AgentSkillDescriptor[];
  /** Agent skills that were discovered but couldn't be loaded (SKILL.md parse errors, etc.) */
  invalidAgentSkills?: AgentSkillIssue[];
  /** Skills roots that could not be read (e.g. the SSH host did not answer) */
  unavailableAgentSkillSources?: AgentSkillUnavailableSource[];
  /** Mock log entries for Output tab (subscribeLogs snapshot) */
  logEntries?: Array<{
    timestamp: number;
    level: "error" | "warn" | "info" | "debug";
    message: string;
    location: string;
  }>;
  /** Mock clearLogs result (default: { success: true, error: null }) */
  clearLogsResult?: {
    success: boolean;
    error?: string | null;
  };
  backupSettings?: MockBackupSettings | null;
  backupValidation?: MockBackupData<"validate">;
  backupPreview?: MockBackupFixture<"preview">;
  backupPush?: MockBackupData<"push">;
  backupRestore?: MockBackupFixture<"restore">;
  /** Per-workspace runtime statuses for RuntimeStatusStore stories */
  runtimeStatuses?: Map<string, "running" | "stopped" | "unknown" | "unsupported">;
}

interface MockBackgroundProcess {
  id: string;
  pid: number;
  script: string;
  displayName?: string;
  startTime: number;
  status: "running" | "exited" | "killed" | "failed";
  exitCode?: number;
}

type MockMcpServers = Record<string, MCPServerInfo>;

interface MockMcpOverrides {
  disabledServers?: string[];
  enabledServers?: string[];
  toolAllowlist?: Record<string, string[]>;
}

type MockMcpTestResult =
  | { success: true; tools: string[]; serverInfo?: MCPServerIdentity; icon?: string }
  | { success: false; error: string };

// Backend commit revisions of the mock's view-domain approvals, shared by every mock client: the
// renderer's approval store outlives a story and keeps the list with the newest revision
// (mcpAppViewDomainsStore.ts). Not time-based, since .storybook/preview.tsx freezes Date.
let mockViewDomainsRevision = 0;

function mockCredentialStatus(storage: CredentialStatus["storage"]): CredentialStatus {
  return {
    platform: "macos",
    storage,
    protection:
      storage === "protected"
        ? { state: "protected" }
        : { state: "unprotected", reason: "the protection is turned off in Settings" },
    kept: [],
    leftovers: [],
  };
}

/**
 * Creates a mock ORPC client for Storybook.
 *
 * Usage:
 * ```tsx
 * const client = createMockORPCClient({
 *   projects: new Map([...]),
 *   workspaces: [...],
 *   onChat: (wsId, emit) => {
 *     emit({ type: "caught-up", historyReplayStatus: "complete" });
 *     // optionally return cleanup function
 *   },
 * });
 *
 * return <AppLoader client={client} />;
 * ```
 */
export function createMockORPCClient(options: MockORPCClientOptions = {}): APIClient {
  const mockViewDomains = new Map<
    string,
    { projectPath: string; serverName: string; origins: string[] }
  >();
  const {
    projects: providedProjects = new Map<string, ProjectConfig>(),
    workspaces = [],
    projectGitStatusesByWorkspace = new Map<string, ApiProjectGitStatusResult[]>(),
    workspaceActivitySnapshots = {},
    onChat,
    executeBash,
    providersConfig = { anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true } },
    viewedSplashScreens = ["onboarding-wizard-v1"],
    providersList = [],
    serverAuthSessions: initialServerAuthSessions = [],
    apiServerStatus,
    onProjectRemove,
    nameGenerationResult,
    backgroundProcesses = new Map<string, MockBackgroundProcess[]>(),
    watchers = new Map<string, WatcherListItem[]>(),
    sessionUsage = new Map<string, MockSessionUsage>(),
    lastLlmRequestSnapshots = new Map<string, DebugLlmRequestSnapshot | null>(),
    subagentTranscripts = new Map<
      string,
      { messages: MuxMessage[]; model?: string; thinkingLevel?: ThinkingLevel }
    >(),
    additionalSystemContexts = new Map<string, { content: string; enabled: boolean }>(),
    workspaceStatsSnapshots = new Map<string, WorkspaceStatsSnapshot>(),
    globalSecrets = [],
    projectSecrets = new Map<string, Secret[]>(),
    terminalSessions: initialTerminalSessions = [],
    globalMcpServers = {},
    agentPlugins: agentPluginsMock,
    mcpServers = new Map<string, MockMcpServers>(),
    mcpOverrides = new Map<string, MockMcpOverrides>(),
    mcpTestResults = new Map<string, MockMcpTestResult>(),
    mcpSettings,
    mcpSettingsConnected = new Set<string>(),
    mcpSettingsReads,
    mcpSettingsReadWorkspaces,
    mcpSettingsReadErrors,
    mcpSettingsUpdateGate,
    mcpSettingsAfterUpdate,
    mcpSettingsFirstReadGate,
    mcpSettingsStaleFirstRead,
    mcpSettingsToolRuns,
    mcpSettingsToolRunGate,
    mcpSettingsToolRunSets,
    mcpSettingsToolRunErrors,
    mcpSettingsToolRunFailures,
    mcpSettingsRestartAfterFirstRead,
    mcpTestGate,
    mcpIcons = new Map<string, string>(),
    mcpOauthAuthStatus = new Map<string, MCPOAuthAuthStatus>(),
    userPreferences: initialUserPreferences,
    taskSettings: initialTaskSettings,
    agentAiDefaults: initialAgentAiDefaults,
    coderWorkspaceArchiveBehavior: initialCoderWorkspaceArchiveBehavior = "stop",
    worktreeArchiveBehavior: initialWorktreeArchiveBehavior = "keep",
    chatTranscriptFullWidth: initialChatTranscriptFullWidth = false,
    experiments: initialExperiments = {},
    keepScreenAwake: initialKeepScreenAwake = false,
    runtimeEnablement: initialRuntimeEnablement,
    defaultRuntime: initialDefaultRuntime,
    heartbeatDefaultPrompt: initialHeartbeatDefaultPrompt,
    heartbeatDefaultIntervalMs: initialHeartbeatDefaultIntervalMs,
    goalDefaults: initialGoalDefaults,
    agentResourceLimits: initialAgentResourceLimits,
    agentSandbox: initialAgentSandbox,
    autoModelRouting: initialAutoModelRouting,
    goalBoardSnapshots = new Map<string, GoalBoardSnapshot>(),
    timelineEvents = [],
    memoryFiles = [],
    memoryConsolidationStatus,
    memoryFileContents = new Map<string, string>(),
    artifacts = {
      listing: { available: true, dir: "/scratch/artifacts", entries: [], truncated: false },
      files: {},
    },
    mcpApps,
    updateStatus,
    updateChannel = "stable",
    updateChannels = ["stable", "nightly"],
    routePriority: initialRoutePriority = ["direct"],
    routeOverrides: initialRouteOverrides = {},
    agentDefinitions: initialAgentDefinitions,
    listBranches: customListBranches,
    gitInit: customGitInit,
    runtimeAvailability: customRuntimeAvailability,
    coderInfo = { state: "unavailable" as const, reason: "missing" as const },
    coderTemplates = [],
    coderPresets = new Map<string, CoderPreset[]>(),
    coderWorkspaces = [],
    coderTemplatesResult,
    coderPresetsResult = new Map<string, CoderListPresetsResult>(),
    coderWorkspacesResult,
    agentSkills = [],
    invalidAgentSkills = [],
    unavailableAgentSkillSources = [],
    logEntries = [],
    backupSettings: initialBackupSettings,
    backupValidation,
    backupPreview,
    backupPush,
    backupRestore,
    clearLogsResult = { success: true, error: null },
    runtimeStatuses = new Map<string, "running" | "stopped" | "unknown" | "unsupported">(),
  } = options;

  const projects = new Map(providedProjects);
  const workspaceMap = new Map(workspaces.map((w) => [w.id, w]));
  // Metadata pushes for handlers that change persisted workspace settings (mirrors the
  // backend's emitCurrentWorkspaceMetadata so metadata-driven controls update in stories).
  interface MetadataEvent {
    workspaceId: string;
    metadata: FrontendWorkspaceMetadata | null;
  }
  const metadataListeners = new Set<(event: MetadataEvent) => void>();
  const publishWorkspaceMetadata = (metadata: FrontendWorkspaceMetadata) => {
    workspaceMap.set(metadata.id, metadata);
    for (const listener of metadataListeners) {
      listener({ workspaceId: metadata.id, metadata });
    }
  };

  // Terminal sessions are used by RightSidebar and TerminalView.
  // Stories can seed deterministic sessions (with screenState) to make the embedded terminal look
  // data-rich, while still keeping the default mock (no sessions) lightweight.
  const terminalSessionsById = new Map<string, MockTerminalSession>();
  const terminalSessionIdsByWorkspace = new Map<string, string[]>();

  const registerTerminalSession = (session: MockTerminalSession) => {
    terminalSessionsById.set(session.sessionId, session);
    const existing = terminalSessionIdsByWorkspace.get(session.workspaceId) ?? [];
    if (!existing.includes(session.sessionId)) {
      terminalSessionIdsByWorkspace.set(session.workspaceId, [...existing, session.sessionId]);
    }
  };

  for (const session of initialTerminalSessions) {
    registerTerminalSession(session);
  }

  let terminalSessionCounter = initialTerminalSessions.reduce((max, session) => {
    const match = /^mock-terminal-(\d+)$/.exec(session.sessionId);
    if (!match) {
      return max;
    }
    const parsed = Number.parseInt(match[1] ?? "", 10);
    return Number.isFinite(parsed) ? Math.max(max, parsed) : max;
  }, 0);
  const allocTerminalSessionId = () => {
    let nextSessionId = "";
    do {
      terminalSessionCounter += 1;
      nextSessionId = `mock-terminal-${terminalSessionCounter}`;
    } while (terminalSessionsById.has(nextSessionId));
    return nextSessionId;
  };

  let createdWorkspaceCounter = 0;
  let mcpSettingsReadCount = 0;
  /** Servers read once already: a server in mcpSettingsRestartAfterFirstRead restarts after it. */
  const readSettingsServers = new Set<string>();
  const readToken = (serverName: string) => {
    const restarted =
      mcpSettingsRestartAfterFirstRead?.has(serverName) === true &&
      readSettingsServers.has(serverName);
    readSettingsServers.add(serverName);
    return restarted ? `mock-instance-2:${serverName}` : mockSettingsToken(serverName);
  };
  /** A settings tool action writes its mcpSettingsToolRunSets values on the server. */
  const applyMockSettingsToolRunSet = (input: { serverName: string; toolName: string }) => {
    const stored = mcpSettings?.get(input.serverName);
    const set = mcpSettingsToolRunSets?.get(input.toolName);
    if (stored !== undefined && set !== undefined) stored.values = { ...stored.values, ...set };
  };

  const agentDefinitions: AgentDefinitionDescriptor[] =
    initialAgentDefinitions ??
    ([
      {
        id: "plan",
        scope: "built-in",
        name: "Plan",
        description: "Create a plan before coding",
        uiSelectable: true,
        subagentRunnable: false,
        base: "plan",
        uiColor: "var(--color-plan-mode)",
      },
      {
        id: "exec",
        scope: "built-in",
        name: "Exec",
        description: "Implement changes in the repository",
        uiSelectable: true,
        subagentRunnable: true,
        uiColor: "var(--color-exec-mode)",
      },
      {
        id: "compact",
        scope: "built-in",
        name: "Compact",
        description: "History compaction (internal)",
        uiSelectable: false,
        subagentRunnable: false,
      },
      {
        id: "explore",
        scope: "built-in",
        name: "Explore",
        description: "Read-only repository exploration",
        uiSelectable: false,
        subagentRunnable: true,
        base: "exec",
      },
    ] satisfies AgentDefinitionDescriptor[]);

  // Stories paint dark by default, so the theme preference shown in Settings matches.
  // Tutorials are off so their overlays cannot cover a story.
  let userPreferences = normalizeUserPreferences(
    applyMergePatch(
      { appearance: { theme: "dark" }, ui: { tutorialState: { disabled: true } } },
      initialUserPreferences ?? {}
    )
  );
  let taskSettings = normalizeTaskSettings(initialTaskSettings ?? DEFAULT_TASK_SETTINGS);

  let agentAiDefaults = normalizeAgentAiDefaults(initialAgentAiDefaults ?? {});

  let coderWorkspaceArchiveBehavior = initialCoderWorkspaceArchiveBehavior;
  let worktreeArchiveBehavior = initialWorktreeArchiveBehavior;
  let chatTranscriptFullWidth = initialChatTranscriptFullWidth;
  let experiments = initialExperiments;
  let keepScreenAwake = initialKeepScreenAwake;
  let toolSearchEnabled = true;
  let bashAiProxyEnabled = false;
  let credentialStatus = options.credentialStatus ?? mockCredentialStatus("protected");
  let agentHeartbeatsEnabled = false;
  let runtimeEnablement: Record<string, boolean> = initialRuntimeEnablement ?? {
    local: true,
    worktree: true,
    ssh: true,
    coder: true,
    docker: true,
    devcontainer: true,
  };

  let defaultIsolation: IsolationChoice | null =
    initialDefaultRuntime != null ? isolationFromRuntimeId(initialDefaultRuntime) : null;
  let heartbeatDefaultPrompt = initialHeartbeatDefaultPrompt;
  let heartbeatDefaultIntervalMs = initialHeartbeatDefaultIntervalMs;
  let agentResourceLimitsState =
    initialAgentResourceLimits ?? mockAgentResourceLimitsState(false, {});
  let agentSandboxState: AgentSandboxState = initialAgentSandbox ?? {
    global: {},
    projects: {},
    support: { state: "supported" },
  };
  let goalDefaults = normalizeGoalDefaults(initialGoalDefaults ?? DEFAULT_GOAL_DEFAULTS);
  let autoModelRouting = normalizeAutoModelRoutingConfig(initialAutoModelRouting);
  let routePriority = [...initialRoutePriority];
  let routeOverrides = { ...initialRouteOverrides };
  const configChangeSubscribers = new Set<(value: void) => void>();
  const notifyConfigChanged = () => {
    for (const push of configChangeSubscribers) {
      push(undefined);
    }
  };
  let globalSecretsState: Secret[] = [...globalSecrets];
  // signOutPluginServers deletes the pending sign-out record, as the backend does.
  let pluginSignOutsCleared = false;
  const getInjectedGlobalSecretKeys = (projectPath: string): string[] => {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      return [];
    }

    const projectScopedSecrets = projectSecrets.get(normalizedProjectPath) ?? [];
    const projectScopedKeys = new Set(projectScopedSecrets.map((secret) => secret.key));

    // Match config semantics: for duplicate global keys, the latest entry decides injectAll.
    const latestGlobalByKey = new Map<string, Secret>();
    for (const secret of globalSecretsState) {
      latestGlobalByKey.set(secret.key, secret);
    }

    const injectedKeys: string[] = [];
    for (const [key, secret] of latestGlobalByKey) {
      if (secret.injectAll === true && !projectScopedKeys.has(key)) {
        injectedKeys.push(key);
      }
    }

    return injectedKeys;
  };

  const globalMcpServersState: MockMcpServers = { ...globalMcpServers };

  const defaultConsolidationRecord: MemoryConsolidationRecordPayload = {
    lastRunAt: Date.now() - 30 * 60 * 1000,
    trigger: "manual",
    summary: "Mock consolidation completed",
    ops: [],
  };
  let memoryConsolidationStatusState: MemoryConsolidationStatusPayload =
    memoryConsolidationStatus ?? {
      workspaceRecord: defaultConsolidationRecord,
      projectRecord: defaultConsolidationRecord,
      globalRecord: defaultConsolidationRecord,
      latestHarvestRecord: null,
      projectAvailable: true,
    };
  let memoryFilesState: MemoryFileInfo[] = memoryFiles.map((file) => ({ ...file }));
  const memoryContentsState = new Map<string, { content: string; sha256: string }>(
    [...memoryFileContents].map(([path, content]) => [path, { content, sha256: "mock-sha" }])
  );
  let serverAuthSessionsState: ServerAuthSession[] = initialServerAuthSessions.map((session) => ({
    ...session,
  }));

  let backupSettings: MockBackupSettings | null = initialBackupSettings ?? null;
  const backupValidationResult: MockBackupData<"validate"> = backupValidation ?? {
    reachable: true,
    empty: false,
    credential: "gh",
  };
  const backupPreviewResult: MockBackupData<"preview"> = {
    plugins: EMPTY_BACKUP_PLUGIN_REPORT,
    ...(backupPreview ?? {
      pushChanges: [],
      restoreChanges: [],
      localOnlyFiles: [],
      redactions: [],
      commandApprovals: [],
      projectImports: [],
      projectBundleSkipped: false,
      pushError: null,
    }),
  };
  const backupPushResult: MockBackupData<"push"> = backupPush ?? {
    commit: "abc1234",
    changed: true,
    credential: backupValidationResult.credential,
    redactions: [],
  };
  const backupRestoreResult: MockBackupData<"restore"> = {
    plugins: EMPTY_BACKUP_PLUGIN_REPORT,
    ...(backupRestore ?? {
      commit: "def5678",
      snapshotPath: "/tmp/mux-backup-snapshot",
      changedFiles: [],
      localOnlyFiles: [],
      projectImportResults: [],
      projectBundleSkipped: false,
      unapprovedProjectImports: [],
    }),
  };

  const mockStats: ChatStats = {
    consumers: [],
    totalTokens: 0,
    model: "mock-model",
    tokenizerName: "mock-tokenizer",
    usageHistory: [],
  };

  // MCP OAuth mock state (used by Settings → MCP OAuth UI)
  let mcpOauthFlowCounter = 0;
  const mcpOauthFlows = new Map<
    string,
    { projectPath: string; serverName: string; pendingServerUrl?: string }
  >();

  const getMcpServerUrl = (projectPath: string, serverName: string): string | undefined => {
    const server = mcpServers.get(projectPath)?.[serverName] ?? globalMcpServersState[serverName];
    if (!server || server.transport === "stdio") {
      return undefined;
    }
    return server.url;
  };

  const getMcpOauthStatus = (projectPath: string, serverName: string): MCPOAuthAuthStatus => {
    const serverUrl = getMcpServerUrl(projectPath, serverName);
    const status = serverUrl ? mcpOauthAuthStatus.get(serverUrl) : undefined;

    if (status) {
      return {
        ...status,
        // Prefer the stored serverUrl, but fall back to current config (helps stories stay minimal).
        serverUrl: status.serverUrl ?? serverUrl,
      };
    }

    return {
      serverUrl,
      isLoggedIn: false,
      hasRefreshToken: false,
    };
  };
  // Cast to ORPCClient - TypeScript can't fully validate the proxy structure
  return {
    tokenizer: {
      countTokens: () => Promise.resolve(0),
      countTokensBatch: (_input: { model: string; texts: string[] }) =>
        Promise.resolve(_input.texts.map(() => 0)),
      calculateStats: () => Promise.resolve(mockStats),
    },
    telemetry: {
      track: () => Promise.resolve(undefined),
      status: () => Promise.resolve({ enabled: true, explicit: false }),
    },
    splashScreens: {
      getViewedSplashScreens: () => Promise.resolve(viewedSplashScreens),
      markSplashScreenViewed: () => Promise.resolve(undefined),
    },
    server: {
      getLaunchProject: () => Promise.resolve(null),
      getSshHost: () => Promise.resolve(null),
      setSshHost: () => Promise.resolve(undefined),
      getApiServerStatus: () =>
        Promise.resolve(
          apiServerStatus ?? {
            running: false,
            baseUrl: null,
            bindHost: null,
            port: null,
            networkBaseUrls: [],
            tailscaleBindHosts: [],
            token: null,
            configuredBindHost: null,
            configuredPort: null,
            configuredServeWebUi: false,
          }
        ),
    },
    serverAuth: {
      listSessions: () =>
        Promise.resolve(
          [...serverAuthSessionsState]
            .map((session) => ({ ...session }))
            .sort((a, b) => b.lastUsedAtMs - a.lastUsedAtMs)
        ),
      revokeSession: (input: { sessionId: string }) => {
        const beforeCount = serverAuthSessionsState.length;
        serverAuthSessionsState = serverAuthSessionsState.filter(
          (session) => session.id !== input.sessionId
        );

        return Promise.resolve({ removed: serverAuthSessionsState.length < beforeCount });
      },
      revokeOtherSessions: () => {
        const currentSession = serverAuthSessionsState.find((session) => session.isCurrent);
        const beforeCount = serverAuthSessionsState.length;

        if (!currentSession) {
          return Promise.resolve({ revokedCount: 0 });
        }

        serverAuthSessionsState = serverAuthSessionsState.filter(
          (session) => session.id === currentSession.id
        );

        return Promise.resolve({ revokedCount: beforeCount - serverAuthSessionsState.length });
      },
    },
    backup: {
      getSettings: () => Promise.resolve(backupSettings),
      saveSettings: (input: Parameters<APIClient["backup"]["saveSettings"]>[0]) => {
        backupSettings = { ...input };
        notifyConfigChanged();
        return Promise.resolve({ success: true as const, data: backupSettings });
      },
      validate: (_input: Parameters<APIClient["backup"]["validate"]>[0]) =>
        Promise.resolve({ success: true as const, data: backupValidationResult }),
      preview: (_input: Parameters<APIClient["backup"]["preview"]>[0]) =>
        Promise.resolve({ success: true as const, data: backupPreviewResult }),
      push: (_input: Parameters<APIClient["backup"]["push"]>[0]) =>
        Promise.resolve({ success: true as const, data: backupPushResult }),
      restore: (_input: Parameters<APIClient["backup"]["restore"]>[0]) =>
        Promise.resolve({ success: true as const, data: backupRestoreResult }),
    },
    drafts: createMockDraftsApi(),
    experiments: {
      set: (input: { experimentId: ExperimentId; enabled?: boolean | null }) => {
        experiments = { ...experiments, [input.experimentId]: input.enabled === true };
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
    },
    config: {
      getConfig: () =>
        Promise.resolve({
          userPreferences,
          taskSettings,
          routePriority,
          routeOverrides,
          coderWorkspaceArchiveBehavior,
          worktreeArchiveBehavior,
          runtimeEnablement,
          defaultIsolation,
          agentAiDefaults,
          heartbeatDefaultPrompt,
          heartbeatDefaultIntervalMs,
          goalDefaults,
          autoModelRouting,
          chatTranscriptFullWidth,
          llmDebugLogs: false,
          keepScreenAwake,
          toolSearchEnabled,
          bashAiProxyEnabled,
          agentHeartbeatsEnabled,
          experiments,
        }),
      saveConfig: (input: { taskSettings?: unknown; agentAiDefaults?: unknown }) => {
        if (input.taskSettings != null) {
          taskSettings = normalizeTaskSettings(input.taskSettings);
        }

        if (input.agentAiDefaults !== undefined) {
          agentAiDefaults = normalizeAgentAiDefaults(input.agentAiDefaults);
        }

        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateUserPreferences: (input: { patches: unknown[] }) => {
        userPreferences = normalizeUserPreferences(
          input.patches.reduce<unknown>(
            (prefs, patch) => applyMergePatch(prefs, patch),
            userPreferences
          )
        );
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      onConfigChanged: async function* (_input: void, options?: { signal?: AbortSignal }) {
        const { push, iterate, end } = createAsyncMessageQueue<void>();
        configChangeSubscribers.add(push);

        try {
          if (options?.signal?.aborted) {
            return;
          }

          const abort = () => end();
          options?.signal?.addEventListener("abort", abort, { once: true });
          yield* iterate();
          options?.signal?.removeEventListener("abort", abort);
        } finally {
          configChangeSubscribers.delete(push);
          end();
        }
      },
      updateAgentAiDefaults: (input: { agentAiDefaults: unknown }) => {
        agentAiDefaults = normalizeAgentAiDefaults(input.agentAiDefaults);
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateAutoModelRouting: (input: { autoModelRouting: unknown }) => {
        autoModelRouting = normalizeAutoModelRoutingConfig(input.autoModelRouting);
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      getAutoModelRoutingEvaluationStatus: (input?: { evaluationModel?: string }) =>
        Promise.resolve({
          evaluationModel: input?.evaluationModel ?? autoModelRouting.evaluationModel,
          available: true,
        }),
      previewAutoModelRouting: (input: { prompt: string; config?: AutoModelRoutingConfig }) => {
        // Deterministic stand-in for the evaluation model: longer prompts land on later tiers.
        const { tiers } = input.config ?? autoModelRouting;
        const index = Math.min(tiers.length - 1, Math.floor(input.prompt.length / 40));
        const chosen = tiers[index];
        const probabilities = Object.fromEntries(
          tiers.map((tier, tierIndex) => [
            tier.id,
            tierIndex === index ? 0.7 : 0.3 / (tiers.length - 1),
          ])
        );
        return Promise.resolve({
          success: true as const,
          data: {
            tierId: chosen.id,
            tierLabel: chosen.label,
            confidence: 0.7,
            probabilities,
            evaluationModel: input.config?.evaluationModel ?? autoModelRouting.evaluationModel,
            ...(chosen.model != null ? { model: chosen.model } : {}),
            ...(chosen.thinkingLevel != null ? { thinkingLevel: chosen.thinkingLevel } : {}),
          },
        });
      },
      updateRoutePreferences: (input: {
        routePriority: string[];
        routeOverrides?: Record<string, string>;
      }) => {
        routePriority = [...input.routePriority];
        routeOverrides = { ...(input.routeOverrides ?? {}) };
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateChatTranscriptFullWidth: (input: { enabled: boolean }) => {
        chatTranscriptFullWidth = input.enabled;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateKeepScreenAwake: (input: { enabled: boolean }) => {
        keepScreenAwake = input.enabled;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateToolSearchEnabled: (input: { enabled: boolean }) => {
        toolSearchEnabled = input.enabled;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateBashAiProxyEnabled: (input: { enabled: boolean }) => {
        bashAiProxyEnabled = input.enabled;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateAgentHeartbeatsEnabled: (input: { enabled: boolean }) => {
        agentHeartbeatsEnabled = input.enabled;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateCoderPrefs: (input: {
        coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
        worktreeArchiveBehavior: WorktreeArchiveBehavior;
      }) => {
        coderWorkspaceArchiveBehavior = input.coderWorkspaceArchiveBehavior;
        worktreeArchiveBehavior = input.worktreeArchiveBehavior;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateHeartbeatDefaultPrompt: (input: { defaultPrompt?: string | null }) => {
        heartbeatDefaultPrompt = input.defaultPrompt?.trim()
          ? input.defaultPrompt.trim()
          : undefined;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateHeartbeatDefaultIntervalMs: (input: { intervalMs?: number | null }) => {
        heartbeatDefaultIntervalMs = input.intervalMs ?? undefined;
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateGoalDefaults: (input: { goalDefaults: GoalDefaults }) => {
        goalDefaults = normalizeGoalDefaults(input.goalDefaults);
        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
      updateRuntimeEnablement: (input: {
        projectPath?: string | null;
        runtimeEnablement?: Record<string, boolean> | null;
        defaultIsolation?: IsolationChoice | null;
        runtimeOverridesEnabled?: boolean | null;
      }) => {
        const shouldUpdateRuntimeEnablement = input.runtimeEnablement !== undefined;
        const shouldUpdateDefaultIsolation = input.defaultIsolation !== undefined;
        const shouldUpdateOverridesEnabled = input.runtimeOverridesEnabled !== undefined;
        const projectPath = input.projectPath?.trim();

        const runtimeEnablementOverrides =
          input.runtimeEnablement == null
            ? undefined
            : (() => {
                const normalized = normalizeRuntimeEnablement(input.runtimeEnablement);
                const disabled: Partial<Record<RuntimeEnablementId, false>> = {};

                for (const runtimeId of RUNTIME_ENABLEMENT_IDS) {
                  if (!normalized[runtimeId]) {
                    disabled[runtimeId] = false;
                  }
                }

                return Object.keys(disabled).length > 0 ? disabled : undefined;
              })();

        const runtimeOverridesEnabled = input.runtimeOverridesEnabled === true ? true : undefined;

        if (projectPath) {
          const project = projects.get(projectPath);
          if (project) {
            const nextProject = { ...project };
            if (shouldUpdateRuntimeEnablement) {
              if (runtimeEnablementOverrides) {
                nextProject.runtimeEnablement = runtimeEnablementOverrides;
              } else {
                delete nextProject.runtimeEnablement;
              }
            }

            if (shouldUpdateDefaultIsolation) {
              if (input.defaultIsolation != null) {
                nextProject.defaultIsolation = input.defaultIsolation;
              } else {
                delete nextProject.defaultIsolation;
              }
            }

            if (shouldUpdateOverridesEnabled) {
              if (runtimeOverridesEnabled) {
                nextProject.runtimeOverridesEnabled = true;
              } else {
                delete nextProject.runtimeOverridesEnabled;
              }
            }
            projects.set(projectPath, nextProject);
          }

          notifyConfigChanged();
          return Promise.resolve(undefined);
        }

        if (shouldUpdateRuntimeEnablement) {
          if (input.runtimeEnablement == null) {
            runtimeEnablement = normalizeRuntimeEnablement({});
          } else {
            runtimeEnablement = normalizeRuntimeEnablement(input.runtimeEnablement);
          }
        }

        if (shouldUpdateDefaultIsolation) {
          defaultIsolation = input.defaultIsolation ?? null;
        }

        notifyConfigChanged();
        return Promise.resolve(undefined);
      },
    },
    agents: {
      list: (_input: {
        projectPath?: string;
        workspaceId?: string;
        disableWorkspaceAgents?: boolean;
        includeDisabled?: boolean;
      }) => Promise.resolve(agentDefinitions),
      get: (input: {
        projectPath?: string;
        workspaceId?: string;
        disableWorkspaceAgents?: boolean;
        includeDisabled?: boolean;
        agentId: string;
      }) => {
        const descriptor =
          agentDefinitions.find((agent) => agent.id === input.agentId) ?? agentDefinitions[0];

        const agentPackage = {
          id: descriptor.id,
          scope: descriptor.scope,
          frontmatter: {
            name: descriptor.name,
            description: descriptor.description,
            base: descriptor.base,
            ui: { hidden: !descriptor.uiSelectable },
            subagent: { runnable: descriptor.subagentRunnable },
            ai: descriptor.aiDefaults,
            tools: descriptor.tools,
          },
          body: "",
        } satisfies AgentDefinitionPackage;

        return Promise.resolve(agentPackage);
      },
    },
    workflows: {
      // The tray's cold-mount discovery and nested-run liveness poll run in any
      // story that renders chat input; resolve empty so no groups are seeded.
      getRunStatuses: () => Promise.resolve([]),
      listActiveRuns: () => Promise.resolve([]),
      listRuns: () => Promise.resolve([]),
    },
    agentSkills: {
      list: () =>
        Promise.resolve({
          skills: agentSkills,
          invalidSkills: invalidAgentSkills,
          unavailableSources: unavailableAgentSkillSources,
        }),
      get: () =>
        Promise.resolve({
          scope: "built-in" as const,
          directoryName: "mock-skill",
          frontmatter: { name: "mock-skill", description: "Mock skill" },
          body: "",
        }),
    },
    providers: {
      list: () => Promise.resolve(providersList),
      getConfig: () => Promise.resolve(providersConfig),
      discoverModels: () => Promise.resolve({ status: "unsupported" }),
      searchModelCatalog: (input: ModelCatalogSearchInput) =>
        Promise.resolve(searchModelCatalog(input)),
      setProviderConfig: () => Promise.resolve({ success: true, data: undefined }),
      setModels: () => Promise.resolve({ success: true, data: undefined }),
    },
    analytics: {
      getDelegationSummary: (_input: {
        projectPath?: string | null;
        from?: Date | null;
        to?: Date | null;
      }) =>
        Promise.resolve({
          totalChildren: 142,
          totalTokensConsumed: 1_900_000,
          totalReportTokens: 210_000,
          compressionRatio: 9.05,
          totalCostDelegated: 37.42,
          byAgentType: [
            {
              agentType: "explore",
              count: 48,
              totalTokens: 640_000,
              inputTokens: 330_000,
              outputTokens: 220_000,
              reasoningTokens: 50_000,
              cachedTokens: 30_000,
              cacheCreateTokens: 10_000,
            },
            {
              agentType: "exec",
              count: 71,
              totalTokens: 1_010_000,
              inputTokens: 500_000,
              outputTokens: 350_000,
              reasoningTokens: 100_000,
              cachedTokens: 45_000,
              cacheCreateTokens: 15_000,
            },
            {
              agentType: "plan",
              count: 23,
              totalTokens: 250_000,
              inputTokens: 130_000,
              outputTokens: 75_000,
              reasoningTokens: 25_000,
              cachedTokens: 15_000,
              cacheCreateTokens: 5_000,
            },
          ],
        }),
    },
    general: {
      listDirectory: () => Promise.resolve({ entries: [], hasMore: false }),
      restartApp: () => Promise.resolve({ supported: true as const }),
      ping: (input: string) => Promise.resolve(`Pong: ${input}`),
      tick: async function* () {
        // No ticks in the mock, but keep the subscription open.
        yield* [];
        await new Promise<void>(() => undefined);
      },
      subscribeLogs: async function* (input: { level?: string | null }) {
        const LOG_LEVEL_PRIORITY: Record<string, number> = {
          error: 0,
          warn: 1,
          info: 2,
          debug: 3,
        };
        const minPriority = input.level != null ? (LOG_LEVEL_PRIORITY[input.level] ?? 3) : 3;
        const filtered = logEntries.filter(
          (entry) => (LOG_LEVEL_PRIORITY[entry.level] ?? 3) <= minPriority
        );
        yield { type: "snapshot" as const, epoch: 1, entries: filtered };
        await new Promise<void>(() => undefined);
      },
      clearLogs: () => Promise.resolve(clearLogsResult),
    },
    secrets: {
      get: (input?: { projectPath?: string }) => {
        const projectPath = typeof input?.projectPath === "string" ? input.projectPath.trim() : "";
        if (projectPath) {
          return Promise.resolve(projectSecrets.get(projectPath) ?? []);
        }

        return Promise.resolve(globalSecretsState);
      },
      getInjectedGlobals: (input: { projectPath: string }) =>
        Promise.resolve(getInjectedGlobalSecretKeys(input.projectPath)),
      update: (input: { projectPath?: string; secrets: Secret[] }) => {
        const projectPath = typeof input.projectPath === "string" ? input.projectPath.trim() : "";

        if (projectPath) {
          projectSecrets.set(projectPath, input.secrets);
        } else {
          globalSecretsState = input.secrets;
        }

        return Promise.resolve({ success: true, data: undefined });
      },
    },
    agentPlugins: {
      list: () => Promise.resolve({ success: true, data: agentPluginsMock?.items ?? [] }),
      containerLocation: () =>
        Promise.resolve(agentPluginsMock?.containerLocation ?? "~/.mux/plugins"),
      listForSettings: () =>
        Promise.resolve({
          list: { success: true as const, data: agentPluginsMock?.items ?? [] },
          pendingSignOuts: (pluginSignOutsCleared
            ? undefined
            : agentPluginsMock?.pendingSignOuts) ?? { kind: "none" as const },
        }),
      pendingSignOuts: () =>
        Promise.resolve(
          (pluginSignOutsCleared ? undefined : agentPluginsMock?.pendingSignOuts) ?? {
            kind: "none" as const,
          }
        ),
      signOutPluginServers: () => {
        pluginSignOutsCleared = true;
        return Promise.resolve({ success: true as const });
      },
      getComponents: () =>
        Promise.resolve({
          success: false,
          error: "No component inventory configured in this story",
        }),
      setComponents: () =>
        Promise.resolve({
          success: false,
          error: "No component selection configured in this story",
        }),
      getHooks: (input: { name: string }) => {
        const hooks = agentPluginsMock?.hooks?.[input.name];
        return Promise.resolve(
          hooks
            ? { success: true as const, data: hooks }
            : { success: false as const, error: `No hooks mock for '${input.name}'` }
        );
      },
      setHookTrust: (input: {
        name: string;
        key: string;
        state: "trusted" | "disabled" | null;
      }) => {
        const hooks = agentPluginsMock?.hooks?.[input.name];
        if (hooks) {
          hooks.hooks = hooks.hooks.map((hook) =>
            hook.key === input.key ? { ...hook, review: input.state ?? "new" } : hook
          );
          // As the backend: the first trust's file review is shown only until a hook is trusted.
          if (input.state === "trusted") delete hooks.fileReview;
        }
        return Promise.resolve({ success: true as const, data: undefined });
      },
      checkUpdates: () =>
        Promise.resolve({ success: true, data: agentPluginsMock?.updateChecks ?? [] }),
      preview: (input: { method?: AgentPluginInstallMethod | null }) => {
        const method = input.method;
        if (method == null && agentPluginsMock?.marketplace !== undefined) {
          return Promise.resolve({
            success: true as const,
            data: { kind: "marketplace" as const, marketplace: agentPluginsMock.marketplace },
          });
        }
        const preview =
          method?.kind === "claude-marketplace"
            ? agentPluginsMock?.previewsByEntry?.[method.entry]
            : ((method != null ? agentPluginsMock?.previewsByMethod?.[method.kind] : null) ??
              agentPluginsMock?.preview);
        return preview
          ? Promise.resolve({ success: true as const, data: { kind: "plugin" as const, preview } })
          : Promise.resolve({
              success: false as const,
              error: agentPluginsMock?.previewError ?? "No preview configured in this story",
            });
      },
      // Like the backend's command, from the typed source (the backend normalizes it first).
      skillsCliCommand: (input: { source: string; skills: string[] }) =>
        Promise.resolve({
          success: true as const,
          data: {
            command: [
              "cd ~ && npx --yes skills@1.7.4 add",
              input.source,
              ...input.skills.map((skill) => `--skill ${skill}`),
              "--global --agent codex --copy",
            ].join(" "),
          },
        }),
      install: (input: { source: AgentPluginInstallPreview["source"]; expectedSha: string }) =>
        Promise.resolve({
          success: true,
          data: {
            name: agentPluginsMock?.preview?.manifest.name ?? "plugin",
            scope: "global" as const,
            source: input.source,
            lockedSha: input.expectedSha,
            installedAt: new Date().toISOString(),
          },
        }),
      uninstall: () => Promise.resolve({ success: true, data: undefined }),
      previewUpdate: (input: { name: string }) =>
        agentPluginsMock?.updateReview && agentPluginsMock.updateReview.name === input.name
          ? Promise.resolve({ success: true, data: agentPluginsMock.updateReview })
          : Promise.resolve({ success: false, error: `No update review mock for '${input.name}'` }),
      update: (input: { name: string }) =>
        Promise.resolve({ success: false, error: `No update mock for '${input.name}'` }),
      previewComponentReview: (input: { name: string }) =>
        agentPluginsMock?.componentReview?.name === input.name
          ? Promise.resolve({ success: true, data: agentPluginsMock.componentReview })
          : Promise.resolve({
              success: false,
              error: `No component review mock for '${input.name}'`,
            }),
      confirmComponentReview: (input: { name: string; expectedLockedSha: string }) => {
        const item = agentPluginsMock?.items?.find((entry) => entry.name === input.name);
        if (item === undefined) {
          return Promise.resolve({ success: false, error: `No plugin '${input.name}'` });
        }
        item.reviewRequiredCount = 0;
        return Promise.resolve({
          success: true,
          data: {
            entry: {
              name: item.name,
              scope: "global" as const,
              source: item.source ?? {
                type: "git" as const,
                url: "",
                ref: "main",
                refType: "branch" as const,
              },
              lockedSha: input.expectedLockedSha,
              installedAt: item.installedAt ?? new Date().toISOString(),
            },
          },
        });
      },
    },
    mcp: {
      settings: {
        // A copy, like IPC: a dialog that keeps an old read must not see later updates.
        read: async (input: {
          workspaceId: string;
          serverNames: string[];
          ifConnected?: boolean;
        }) => {
          const first = (mcpSettingsReadCount += 1) === 1;
          mcpSettingsReads?.push(input.serverNames);
          mcpSettingsReadWorkspaces?.push(input.workspaceId);
          const readOne = (serverName: string) => {
            if (input.ifConnected === true && !mcpSettingsConnected.has(serverName))
              return { success: true, data: { notConnected: true } };
            mcpSettingsConnected.add(serverName);
            const readError = mcpSettingsReadErrors?.get(serverName);
            if (readError !== undefined) return { success: false, error: readError };
            const stale = mcpSettingsStaleFirstRead?.get(serverName);
            mcpSettingsStaleFirstRead?.delete(serverName);
            const snapshot = stale ?? mcpSettings?.get(serverName);
            return {
              success: true,
              data:
                snapshot === undefined
                  ? null
                  : {
                      ...structuredClone(snapshot),
                      instanceToken: readToken(serverName),
                      readId: `mock-read-${serverName}`,
                    },
            };
          };
          const result = Object.fromEntries(input.serverNames.map((name) => [name, readOne(name)]));
          if (first) await mcpSettingsFirstReadGate?.promise;
          return result;
        },
        update: async (input: {
          serverName: string;
          set: Record<string, MCPSettingValue>;
          instanceToken: string;
        }) => {
          await (Array.isArray(mcpSettingsUpdateGate)
            ? mcpSettingsUpdateGate.shift()?.promise
            : mcpSettingsUpdateGate?.promise);
          const stored = mcpSettings?.get(input.serverName);
          if (stored === undefined) return { success: false, error: "No settings mock" };
          if (input.instanceToken !== mockSettingsToken(input.serverName))
            return { success: false, error: "The server was replaced. Reopen the dialog." };
          const after = mcpSettingsAfterUpdate?.get(input.serverName);
          mcpSettingsAfterUpdate?.delete(input.serverName);
          const snapshot = after === undefined ? stored : structuredClone(after);
          snapshot.values = { ...stored.values, ...snapshot.values, ...input.set };
          mcpSettings?.set(input.serverName, snapshot);
          return {
            success: true,
            data: {
              ...structuredClone(snapshot),
              instanceToken: mockSettingsToken(input.serverName),
              readId: `mock-read-${input.serverName}`,
            },
          };
        },
        openApp: (input: { serverName: string; toolName: string; confirmed: boolean }) => {
          const refusal = mockSettingsToolRefusal(mcpSettings, input);
          if (refusal !== null) return Promise.resolve({ success: false, error: refusal });
          mcpSettingsToolRuns?.push({ toolName: input.toolName, confirmed: input.confirmed });
          applyMockSettingsToolRunSet(input);
          // The backend titles the view with the action's display name.
          const action = mockSettingsToolItem(mcpSettings, input);
          return Promise.resolve({
            success: true,
            data: {
              viewKey: `settings:${input.serverName}:${input.toolName}`,
              serverName: input.serverName,
              // A plugin server's label, as the backend gives one (it differs from the key).
              serverLabel: `cad-plugin · ${input.serverName}`,
              toolName: input.toolName,
              title: action?.action?.title ?? input.toolName,
              resourceUri: `ui://${input.serverName}/${input.toolName}`,
            },
          });
        },
        runTool: async (input: { serverName: string; toolName: string; confirmed: boolean }) => {
          const refusal = mockSettingsToolRefusal(mcpSettings, input);
          if (refusal !== null) return { success: false, error: refusal };
          const gated = mcpSettingsToolRuns?.length === 0 ? mcpSettingsToolRunGate : undefined;
          mcpSettingsToolRuns?.push({ toolName: input.toolName, confirmed: input.confirmed });
          await gated?.promise;
          applyMockSettingsToolRunSet(input);
          if (mcpSettingsToolRunFailures?.has(input.toolName) === true)
            return { success: false, error: `${input.toolName} disconnected` };
          return {
            success: true,
            data: {
              text: `${input.toolName} finished`,
              isError: mcpSettingsToolRunErrors?.has(input.toolName) === true,
            },
          };
        },
      },
      list: (input?: { projectPath?: string }) => {
        const projectPath = typeof input?.projectPath === "string" ? input.projectPath.trim() : "";
        if (projectPath) {
          return Promise.resolve(mcpServers.get(projectPath) ?? globalMcpServersState);
        }

        return Promise.resolve(globalMcpServersState);
      },
      add: (input: {
        name: string;
        transport?: "stdio" | "http" | "sse" | "auto";
        command?: string;
        url?: string;
        headers?: MCPHttpServerInfo["headers"];
      }) => {
        const transport = input.transport ?? "stdio";

        if (transport === "stdio") {
          globalMcpServersState[input.name] = {
            transport: "stdio",
            command: input.command ?? "",
            disabled: false,
          };
        } else {
          globalMcpServersState[input.name] = {
            transport,
            url: input.url ?? "",
            headers: input.headers,
            disabled: false,
          };
        }

        return Promise.resolve({ success: true, data: undefined });
      },
      remove: (input: { name: string }) => {
        delete globalMcpServersState[input.name];
        return Promise.resolve({ success: true, data: undefined });
      },
      test: async (input: { projectPath?: string; name?: string }) => {
        await mcpTestGate?.promise;
        if (input.name && mcpTestResults.has(input.name)) {
          return mcpTestResults.get(input.name)!;
        }

        // Default: return empty tools.
        return { success: true, tools: [] };
      },
      icon: (input: { iconRef: string }) => Promise.resolve(mcpIcons.get(input.iconRef) ?? null),
      icons: (input: { iconRefs: string[] }) =>
        Promise.resolve(
          Object.fromEntries(
            input.iconRefs.map((iconRef) => [iconRef, mcpIcons.get(iconRef) ?? null])
          )
        ),
      setEnabled: (input: { name: string; enabled: boolean }) => {
        const server = globalMcpServersState[input.name];
        if (server) {
          const disabled = !input.enabled;
          if (server.transport === "stdio") {
            globalMcpServersState[input.name] = { ...server, disabled };
          } else {
            globalMcpServersState[input.name] = { ...server, disabled };
          }
        }
        return Promise.resolve({ success: true, data: undefined });
      },
      setToolAllowlist: (input: { name: string; toolAllowlist: string[] }) => {
        const server = globalMcpServersState[input.name];
        if (server) {
          if (server.transport === "stdio") {
            globalMcpServersState[input.name] = { ...server, toolAllowlist: input.toolAllowlist };
          } else {
            globalMcpServersState[input.name] = { ...server, toolAllowlist: input.toolAllowlist };
          }
        }
        return Promise.resolve({ success: true, data: undefined });
      },
    },
    mcpOauth: {
      onInsufficientScope: async function* (): AsyncGenerator<string> {
        // Stories record no prompts at runtime.
      },
      getAuthStatus: (input: { serverUrl: string }) => {
        const status = mcpOauthAuthStatus.get(input.serverUrl);
        return Promise.resolve(
          status ?? {
            serverUrl: input.serverUrl,
            isLoggedIn: false,
            hasRefreshToken: false,
          }
        );
      },
      startDesktopFlow: (input: {
        projectPath?: string;
        serverName: string;
        pendingServer?: { transport: "http" | "sse" | "auto"; url: string };
      }) => {
        mcpOauthFlowCounter += 1;
        const flowId = `mock-mcp-oauth-flow-${mcpOauthFlowCounter}`;

        mcpOauthFlows.set(flowId, {
          projectPath: input.projectPath ?? "",
          serverName: input.serverName,
          pendingServerUrl: input.pendingServer?.url,
        });

        return Promise.resolve({
          success: true,
          data: {
            flowId,
            authorizeUrl: `https://example.com/oauth/authorize?flowId=${encodeURIComponent(flowId)}`,
            redirectUri: "mux://oauth/callback",
          },
        });
      },
      waitForDesktopFlow: (input: { flowId: string; timeoutMs?: number }) => {
        const flow = mcpOauthFlows.get(input.flowId);
        if (!flow) {
          return Promise.resolve({ success: false as const, error: "OAuth flow not found." });
        }

        mcpOauthFlows.delete(input.flowId);

        const serverUrl =
          flow.pendingServerUrl ?? getMcpServerUrl(flow.projectPath, flow.serverName);
        if (serverUrl) {
          mcpOauthAuthStatus.set(serverUrl, {
            serverUrl,
            isLoggedIn: true,
            hasRefreshToken: true,
            updatedAtMs: Date.now(),
          });
        }

        return Promise.resolve({ success: true as const, data: undefined });
      },
      cancelDesktopFlow: (input: { flowId: string }) => {
        mcpOauthFlows.delete(input.flowId);
        return Promise.resolve(undefined);
      },
      startServerFlow: (input: {
        projectPath?: string;
        serverName: string;
        pendingServer?: { transport: "http" | "sse" | "auto"; url: string };
      }) => {
        mcpOauthFlowCounter += 1;
        const flowId = `mock-mcp-oauth-flow-${mcpOauthFlowCounter}`;

        mcpOauthFlows.set(flowId, {
          projectPath: input.projectPath ?? "",
          serverName: input.serverName,
          pendingServerUrl: input.pendingServer?.url,
        });

        return Promise.resolve({
          success: true,
          data: {
            flowId,
            authorizeUrl: `https://example.com/oauth/authorize?flowId=${encodeURIComponent(flowId)}`,
            redirectUri: "mux://oauth/callback",
          },
        });
      },
      waitForServerFlow: (input: { flowId: string; timeoutMs?: number }) => {
        const flow = mcpOauthFlows.get(input.flowId);
        if (!flow) {
          return Promise.resolve({ success: false as const, error: "OAuth flow not found." });
        }

        mcpOauthFlows.delete(input.flowId);

        const serverUrl =
          flow.pendingServerUrl ?? getMcpServerUrl(flow.projectPath, flow.serverName);
        if (serverUrl) {
          mcpOauthAuthStatus.set(serverUrl, {
            serverUrl,
            isLoggedIn: true,
            hasRefreshToken: true,
            updatedAtMs: Date.now(),
          });
        }

        return Promise.resolve({ success: true as const, data: undefined });
      },
      cancelServerFlow: (input: { flowId: string }) => {
        mcpOauthFlows.delete(input.flowId);
        return Promise.resolve(undefined);
      },
      logout: (input: { serverUrl: string }) => {
        mcpOauthAuthStatus.set(input.serverUrl, {
          serverUrl: input.serverUrl,
          isLoggedIn: false,
          hasRefreshToken: false,
          updatedAtMs: Date.now(),
        });

        return Promise.resolve({ success: true as const, data: undefined });
      },
    },
    projects: {
      // Mirror the server-side read projection: projects.list excludes archived
      // workspaces (the UI loads them on demand via workspace.list({archived:true})).
      list: () =>
        Promise.resolve(
          Array.from(projects.entries()).map(([projectPath, project]): [string, ProjectConfig] => [
            projectPath,
            {
              ...project,
              workspaces: project.workspaces.filter(
                (workspace) => !isWorkspaceArchived(workspace.archivedAt, workspace.unarchivedAt)
              ),
            },
          ])
        ),
      create: () =>
        Promise.resolve({
          success: true,
          data: { projectConfig: { workspaces: [] }, normalizedPath: "/mock/project" },
        }),
      pickDirectory: () => Promise.resolve(null),
      getDefaultProjectDir: () => Promise.resolve("~/.xum/projects"),
      setDefaultProjectDir: () => Promise.resolve(),
      clone: () =>
        Promise.resolve(
          (function* () {
            yield {
              type: "progress" as const,
              line: "Cloning into '/mock/cloned-project'...\n",
            };
            yield {
              type: "success" as const,
              projectConfig: { workspaces: [] },
              normalizedPath: "/mock/cloned-project",
            };
          })()
        ),
      listBranches: (input: { projectPath: string }) => {
        if (customListBranches) {
          return customListBranches(input);
        }
        return Promise.resolve({
          branches: ["main", "develop", "feature/new-feature"],
          recommendedTrunk: "main",
          defaultBranch: "main",
        });
      },
      listSshConfigHosts: () => Promise.resolve({ hosts: ["devbox", "gpu-01"] }),
      runtimeAvailability: () =>
        Promise.resolve(
          customRuntimeAvailability ?? {
            local: { available: true },
            worktree: { available: true },
            ssh: { available: true },
            docker: { available: true },
            devcontainer: { available: false, reason: "No devcontainer.json found" },
          }
        ),
      gitInit: (input: { projectPath: string }) => {
        if (customGitInit) {
          return customGitInit(input);
        }
        return Promise.resolve({ success: true as const });
      },
      // Read-only preflight used by the delete confirmation dialog.
      getRemovalBlockers: (input: { projectPath: string }) => {
        const project = projects.get(input.projectPath);
        return Promise.resolve(getProjectWorkspaceCounts(project?.workspaces ?? []));
      },
      remove: (input: { projectPath: string; force?: boolean | null }) => {
        if (onProjectRemove) {
          return Promise.resolve(onProjectRemove(input.projectPath));
        }
        // Mirror the real backend: a non-forced removal of a project that still
        // has workspaces is rejected with authoritative blocker counts, which
        // the sidebar uses to populate the delete confirmation dialog.
        const project = projects.get(input.projectPath);
        const counts = getProjectWorkspaceCounts(project?.workspaces ?? []);
        if (input.force !== true && counts.activeCount + counts.archivedCount > 0) {
          return Promise.resolve({
            success: false,
            error: { type: "workspace_blockers", ...counts },
          });
        }
        return Promise.resolve({ success: true, data: { removedCreationDrafts: [] } });
      },
      setTrust: (input: { projectPath: string; trusted: boolean }) => {
        const project = projects.get(input.projectPath);
        if (project) {
          project.trusted = input.trusted;
        }
        return Promise.resolve();
      },
      // As the backend: the trust owner (the parent of a sub-project) stores the directory as
      // resolved on the host, where the mock's home is /home/mock.
      setSshDirectoryTrust: (input: {
        projectPath: string;
        host: string;
        port?: number | null;
        projectDir: string;
        trusted: boolean;
      }) => {
        const target = parseSshDirectoryTrustTarget(input);
        if (!target.success) return Promise.resolve(target);
        const ownerPath = projects.get(input.projectPath)?.parentProjectPath ?? input.projectPath;
        const owner = projects.get(ownerPath);
        if (input.trusted && owner?.trusted !== true) {
          return Promise.resolve({ success: false as const, error: TRUST_PROJECT_FIRST_ERROR });
        }
        const projectDir = target.data.projectDir.replace(/^~(?=\/|$)/, "/home/mock");
        if (owner) {
          owner.trustedSshDirectories = withSshDirectoryTrust(
            owner.trustedSshDirectories,
            { ...target.data, projectDir },
            input.trusted
          );
        }
        return Promise.resolve({ success: true as const, data: { projectDir } });
      },
      setDisplayName: (input: { projectPath: string; displayName?: string | null }) => {
        const project = projects.get(input.projectPath);
        if (project) {
          project.displayName = input.displayName ?? undefined;
        }
        return Promise.resolve();
      },
      setCustomInstructions: (input: {
        projectPath: string;
        customInstructions?: string | null;
      }) => {
        const project = projects.get(input.projectPath);
        if (project) {
          project.customInstructions = input.customInstructions?.trim()
            ? input.customInstructions
            : undefined;
        }
        return Promise.resolve();
      },
      secrets: {
        get: (input: { projectPath: string }) =>
          Promise.resolve(projectSecrets.get(input.projectPath) ?? []),
        update: (input: { projectPath: string; secrets: Secret[] }) => {
          projectSecrets.set(input.projectPath, input.secrets);
          return Promise.resolve({ success: true, data: undefined });
        },
      },
      mcp: {
        list: (input: { projectPath: string }) =>
          Promise.resolve(mcpServers.get(input.projectPath) ?? {}),
        add: () => Promise.resolve({ success: true, data: undefined }),
        remove: () => Promise.resolve({ success: true, data: undefined }),
        test: (input: { projectPath: string; name?: string }) => {
          if (input.name && mcpTestResults.has(input.name)) {
            return Promise.resolve(mcpTestResults.get(input.name)!);
          }
          // Default: return empty tools
          return Promise.resolve({ success: true, tools: [] });
        },
        setEnabled: () => Promise.resolve({ success: true, data: undefined }),
        setToolAllowlist: () => Promise.resolve({ success: true, data: undefined }),
      },
      mcpOauth: {
        getAuthStatus: (input: { projectPath: string; serverName: string }) =>
          Promise.resolve(getMcpOauthStatus(input.projectPath, input.serverName)),
        startDesktopFlow: (input: { projectPath: string; serverName: string }) => {
          mcpOauthFlowCounter += 1;
          const flowId = `mock-mcp-oauth-flow-${mcpOauthFlowCounter}`;

          mcpOauthFlows.set(flowId, {
            projectPath: input.projectPath,
            serverName: input.serverName,
          });

          return Promise.resolve({
            success: true,
            data: {
              flowId,
              authorizeUrl: `https://example.com/oauth/authorize?flowId=${encodeURIComponent(flowId)}`,
              redirectUri: "mux://oauth/callback",
            },
          });
        },
        waitForDesktopFlow: (input: { flowId: string; timeoutMs?: number }) => {
          const flow = mcpOauthFlows.get(input.flowId);
          if (!flow) {
            return Promise.resolve({ success: false as const, error: "OAuth flow not found." });
          }

          mcpOauthFlows.delete(input.flowId);

          const serverUrl = getMcpServerUrl(flow.projectPath, flow.serverName);
          if (serverUrl) {
            mcpOauthAuthStatus.set(serverUrl, {
              serverUrl,
              isLoggedIn: true,
              hasRefreshToken: true,
              updatedAtMs: Date.now(),
            });
          }

          return Promise.resolve({ success: true as const, data: undefined });
        },
        cancelDesktopFlow: (input: { flowId: string }) => {
          mcpOauthFlows.delete(input.flowId);
          return Promise.resolve(undefined);
        },
        logout: (input: { projectPath: string; serverName: string }) => {
          const serverUrl = getMcpServerUrl(input.projectPath, input.serverName);
          if (serverUrl) {
            mcpOauthAuthStatus.set(serverUrl, {
              serverUrl,
              isLoggedIn: false,
              hasRefreshToken: false,
              updatedAtMs: Date.now(),
            });
          }

          return Promise.resolve({ success: true as const, data: undefined });
        },
      },
      idleCleanup: {
        get: ({ projectPath }: { projectPath: string }) => {
          const project = projects.get(projectPath);
          return Promise.resolve({
            hours: project?.idleCleanupHours ?? null,
            mode: resolveWorktreeCleanupMode(project?.worktreeCleanupMode),
          });
        },
        set: (input: Parameters<APIClient["projects"]["idleCleanup"]["set"]>[0]) => {
          const project = projects.get(input.projectPath);
          if (!project) return Promise.resolve({ success: false, error: "Project not found" });
          project.idleCleanupHours = input.hours;
          project.worktreeCleanupMode = input.mode;
          return Promise.resolve({ success: true, data: undefined });
        },
      },
      idleCompaction: {
        get: (input: { projectPath: string }) =>
          Promise.resolve({ hours: options.idleCompactionHours?.get(input.projectPath) ?? null }),
        set: (input: { projectPath: string; hours: number | null }) => {
          if (options.idleCompactionHours) {
            options.idleCompactionHours.set(input.projectPath, input.hours);
          }
          return Promise.resolve({ success: true, data: undefined });
        },
      },
    },
    workspace: {
      list: (input?: { archived?: boolean }) => {
        if (input?.archived) {
          return Promise.resolve(
            workspaces.filter((w) => isWorkspaceArchived(w.archivedAt, w.unarchivedAt))
          );
        }
        return Promise.resolve(
          workspaces.filter((w) => !isWorkspaceArchived(w.archivedAt, w.unarchivedAt))
        );
      },
      listKnownIdsForStorageGc: () =>
        Promise.resolve({ workspaceIds: workspaces.map((workspace) => workspace.id) }),
      preflightArchive: () => Promise.resolve({ success: true, data: { kind: "ready" as const } }),
      archive: () => Promise.resolve({ success: true }),
      unarchive: () => Promise.resolve({ success: true }),
      runCleanup: () => Promise.resolve({ success: true, data: { ran: false, skipped: true } }),
      getStorageStatuses: () => Promise.resolve({}),
      // Goal mocks: storybook stories don't drive lifecycle, but mounted
      // settings/right-sidebar goal surfaces read current goal state.
      getGoal: () => Promise.resolve({ goal: null }),
      // Per-workspace goal-defaults override; stories don't drive it, but
      // the in-tab `GoalDefaultsSection` reads it on mount via api.workspace.goalDefaults.get.
      goalDefaults: {
        get: () => Promise.resolve(null),
        set: () => Promise.resolve({ success: true, data: undefined }),
      },
      plugins: {
        slashCommands: {
          list: () => Promise.resolve([]),
        },
      },
      timeline: {
        list: () => Promise.resolve({ events: timelineEvents, nextCursor: null, hasOlder: false }),
        subscribe: () =>
          Promise.resolve(
            (function* () {
              yield {
                type: "snapshot" as const,
                events: timelineEvents,
                nextCursor: null,
                hasOlder: false,
              };
            })()
          ),
        preview: () => Promise.resolve(null),
      },
      // Goal board (multi-goal queue) endpoints. Stories that want the
      // GoalTab's Upcoming / Completed / Archived sections populated
      // pass a snapshot via `goalBoardSnapshots` keyed by workspaceId;
      // everything else falls back to an empty board. The mutation
      // endpoints exist for stories that simulate user interactions
      // (currently none — they resolve voids).
      getGoalBoard: (input: { workspaceId: string }) =>
        Promise.resolve(goalBoardSnapshots.get(input.workspaceId) ?? { entries: [] }),
      addUpcomingGoal: () =>
        Promise.resolve({
          version: 1 as const,
          goalId: "00000000-0000-4000-8000-000000000000",
          objective: "stub",
          status: "paused" as const,
          budgetCents: null,
          turnCap: null,
          costCents: 0,
          turnsUsed: 0,
          attributedChildren: [],
          budgetLimitInjectedForGoalId: null,
          requireUserAcknowledgmentSinceMs: null,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        }),
      archiveGoal: () => Promise.resolve(undefined),
      reviveArchivedGoal: () => Promise.resolve(undefined),
      reorderUpcomingGoals: () => Promise.resolve(undefined),
      promoteUpcomingGoal: () => Promise.resolve(null),
      updateUpcomingGoal: () => Promise.resolve(null),
      create: (input: { projectPath: string; branchName: string }) => {
        createdWorkspaceCounter += 1;

        return Promise.resolve({
          success: true,
          metadata: {
            id: `ws-created-${createdWorkspaceCounter}`,
            name: input.branchName,
            projectPath: input.projectPath,
            projectName: input.projectPath.split("/").pop() ?? "project",
            namedWorkspacePath: `/mock/workspace/${input.branchName}`,
            runtimeConfig: DEFAULT_RUNTIME_CONFIG,
            // The frontend rejects created workspaces without createdAt as a contract violation.
            createdAt: new Date(Date.now()).toISOString(),
          },
        });
      },
      createMultiProject: (input: {
        projects: Array<{ projectPath: string; projectName: string }>;
        branchName: string;
      }) => {
        createdWorkspaceCounter += 1;
        const primaryProject = input.projects[0];
        const projectName = input.projects.map((project) => project.projectName).join("+");
        return Promise.resolve({
          id: `ws-created-${createdWorkspaceCounter}`,
          name: input.branchName,
          projectPath: primaryProject?.projectPath ?? "",
          projectName,
          projects: input.projects,
          namedWorkspacePath: `/mock/workspace/_workspaces/${input.branchName}`,
          runtimeConfig: DEFAULT_RUNTIME_CONFIG,
        });
      },
      remove: () => Promise.resolve({ success: true }),
      updateAgentAISettings: () => Promise.resolve({ success: true, data: undefined }),
      updateModeAISettings: () => Promise.resolve({ success: true, data: undefined }),
      updateTitle: () => Promise.resolve({ success: true, data: undefined }),
      rename: (input: { workspaceId: string }) =>
        Promise.resolve({
          success: true,
          data: { newWorkspaceId: input.workspaceId },
        }),
      fork: () => Promise.resolve({ success: false, error: "Not implemented in mock" }),
      sendMessage: () => Promise.resolve({ success: true, data: undefined }),
      // Idempotent sends: every story send is accepted at once.
      getSendStatus: (input: { sendIds: string[] }) =>
        Promise.resolve({
          success: true as const,
          data: {
            receiverId: "storybook-receiver",
            statuses: input.sendIds.map((sendId) => ({ sendId, status: "accepted" as const })),
          },
        }),
      resumeStream: () => Promise.resolve({ success: true, data: { started: true } }),
      setAutoRetryEnabled: () =>
        Promise.resolve({
          success: true,
          data: { previousEnabled: true, enabled: true },
        }),
      setUnrelatedWorkspaceConsent: (input: { workspaceId: string; enabled: boolean }) => {
        const current = workspaceMap.get(input.workspaceId);
        if (!current) {
          return Promise.resolve({ success: false as const, error: "Workspace not found" });
        }
        // Same generation rules as the backend: off deletes, off→on mints, on→on retains.
        const { unrelatedWorkspaceConsent: _previous, ...rest } = current;
        const next: FrontendWorkspaceMetadata = input.enabled
          ? {
              ...rest,
              unrelatedWorkspaceConsent:
                current.unrelatedWorkspaceConsent ??
                `mock-consent-${workspaceMap.size}-${Date.now()}`,
            }
          : rest;
        publishWorkspaceMetadata(next);
        return Promise.resolve({ success: true as const, data: undefined });
      },
      setAgentMessageDispatchMode: (input: {
        workspaceId: string;
        mode: "tool-end" | "turn-end";
      }) => {
        const current = workspaceMap.get(input.workspaceId);
        if (!current) {
          return Promise.resolve({ success: false as const, error: "Workspace not found" });
        }
        // Same storage rule as the backend: the tool-end default is an absent field.
        const { agentMessageDispatchMode: _previous, ...rest } = current;
        publishWorkspaceMetadata(
          input.mode === "turn-end" ? { ...rest, agentMessageDispatchMode: "turn-end" } : rest
        );
        return Promise.resolve({ success: true as const, data: undefined });
      },
      interruptStream: () => Promise.resolve({ success: true, data: undefined }),
      answerSandboxApproval: () => Promise.resolve({ success: true, data: undefined }),
      setQueuedMessageDispatchMode: () => Promise.resolve({ success: true, data: true }),
      clearQueue: () => Promise.resolve({ success: true, data: undefined }),
      truncateHistory: () => Promise.resolve({ success: true, data: undefined }),
      replaceChatHistory: () => Promise.resolve({ success: true, data: undefined }),
      getInfo: (input: { workspaceId: string }) =>
        Promise.resolve(workspaceMap.get(input.workspaceId) ?? null),
      getLastLlmRequest: (input: { workspaceId: string }) =>
        Promise.resolve({
          success: true,
          data: lastLlmRequestSnapshots.get(input.workspaceId) ?? null,
        }),
      getSubagentTranscript: (input: { workspaceId?: string; taskId: string }) =>
        Promise.resolve(subagentTranscripts.get(input.taskId) ?? { messages: [] }),
      getPostCompactionState: () =>
        Promise.resolve({ planPath: null, trackedFilePaths: [], excludedItems: [] }),
      getImportableLegacyPlan: () => Promise.resolve({ success: true as const, data: null }),
      importLegacyPlan: () =>
        Promise.resolve({
          success: true as const,
          data: { status: "nothing_to_import" as const, planPath: "" },
        }),
      setPostCompactionExclusion: () =>
        Promise.resolve({ success: true as const, data: undefined }),
      executeBash: async (input: { workspaceId: string; script: string }) => {
        if (executeBash) {
          const result = await executeBash(input.workspaceId, input.script);
          return { success: true, data: result };
        }
        return {
          success: true,
          data: { success: true, output: "", exitCode: 0, wall_duration_ms: 0 },
        };
      },
      getRuntimeStatuses: (input: { workspaceIds: string[] }) => {
        const statuses: Record<string, "running" | "stopped" | "unknown" | "unsupported"> = {};
        for (const id of input.workspaceIds) {
          statuses[id] = runtimeStatuses.get(id) ?? "unsupported";
        }
        return Promise.resolve(statuses);
      },
      getProjectGitStatuses: (input: { workspaceId: string; baseRef?: string | null }) =>
        Promise.resolve(
          (projectGitStatusesByWorkspace.get(input.workspaceId) ?? []).map((row) => ({
            ...row,
            gitStatus: row.gitStatus ? { ...row.gitStatus } : row.gitStatus,
          }))
        ),
      stopRuntime: () => Promise.resolve({ success: true as const, data: undefined }),
      onChat: async function* (input: { workspaceId: string }, options?: { signal?: AbortSignal }) {
        if (!onChat) {
          // Default mock behavior: subscriptions should remain open.
          // If this ends, WorkspaceStore will retry and reset state, which flakes stories.
          const caughtUp: WorkspaceChatMessage = {
            type: "caught-up",
            historyReplayStatus: "complete",
            hasOlderHistory: false,
          };
          yield caughtUp;

          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }

        const { push, iterate, end } = createAsyncMessageQueue<WorkspaceChatMessage>();

        // Call the user's onChat handler
        const cleanup = onChat(input.workspaceId, push);

        try {
          yield* iterate();
        } finally {
          end();
          cleanup?.();
        }
      },
      onMetadata: async function* (input?: { archived?: boolean }) {
        // Deliver pushes from settings handlers; otherwise keep the subscription open.
        const queue: MetadataEvent[] = [];
        let wake: (() => void) | null = null;
        const listener = (event: MetadataEvent) => {
          queue.push(event);
          wake?.();
        };
        metadataListeners.add(listener);
        try {
          // Like the server: a snapshot equal to workspace.list(input) first, then updates.
          yield {
            type: "snapshot" as const,
            workspaces: workspaces.filter(
              (w) =>
                isWorkspaceArchived(w.archivedAt, w.unarchivedAt) === (input?.archived === true)
            ),
          };
          while (true) {
            while (queue.length > 0) {
              yield queue.shift()!;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = null;
          }
        } finally {
          metadataListeners.delete(listener);
        }
      },
      activity: {
        list: () => Promise.resolve(workspaceActivitySnapshots),
        subscribe: async function* () {
          yield* [];
          await new Promise<void>(() => undefined);
        },
      },
      backgroundBashes: {
        subscribe: async function* (input: { workspaceId: string }) {
          // Yield initial state
          yield {
            processes: backgroundProcesses.get(input.workspaceId) ?? [],
            foregroundToolCallIds: [],
          };
          // Then hang forever (like a real subscription)
          await new Promise<void>(() => undefined);
        },
        terminate: () => Promise.resolve({ success: true, data: undefined }),
        getOutput: (input: { fromOffset?: number }) => {
          // Return sample output on the initial tail read only; follow-up polls
          // (fromOffset set) return nothing so the dialog doesn't grow forever.
          const sample =
            input.fromOffset === undefined
              ? Array.from({ length: 120 }, (_, i) => `[dev] GET /api/items/${i} 200 in 12ms`).join(
                  "\n"
                )
              : "";
          return Promise.resolve({
            success: true,
            data: {
              status: "running" as const,
              output: sample,
              nextOffset: sample.length,
              truncatedStart: false,
            },
          });
        },
        sendToBackground: () => Promise.resolve({ success: true, data: undefined }),
      },
      watchers: {
        subscribe: async function* (input: { workspaceId: string }) {
          yield { watchers: watchers.get(input.workspaceId) ?? [] };
          await new Promise<void>(() => undefined);
        },
        stop: () => Promise.resolve({ success: true, data: undefined }),
      },
      reviewState: createMockReviewStateApi(),
      stats: {
        subscribe: async function* (input: { workspaceId: string }) {
          const snapshot = workspaceStatsSnapshots.get(input.workspaceId);
          if (snapshot) {
            yield snapshot;
          }
          await new Promise<void>(() => undefined);
        },
        clear: (input: { workspaceId: string }) => {
          workspaceStatsSnapshots.delete(input.workspaceId);
          return Promise.resolve({ success: true, data: undefined });
        },
      },
      getSessionUsage: (input: { workspaceId: string }) =>
        Promise.resolve(sessionUsage.get(input.workspaceId)),
      getSubagentUsage: () => Promise.resolve({ children: {} }),
      getSessionUsageBatch: (input: { workspaceIds: string[] }) => {
        const result: Record<string, MockSessionUsage | undefined> = {};
        for (const id of input.workspaceIds) {
          result[id] = sessionUsage.get(id);
        }
        return Promise.resolve(result);
      },
      getInstructions: (input: { workspaceId: string; model?: string | null }) =>
        Promise.resolve({
          workspaceId: input.workspaceId,
          model: input.model ?? null,
          additionalSystemContext: additionalSystemContexts.get(input.workspaceId) ?? {
            content: "",
            enabled: true,
          },
          sources: { global: [], context: [] },
          files: [],
          totalTokens: null,
        }),
      getAdditionalSystemContext: (input: { workspaceId: string }) =>
        Promise.resolve(
          additionalSystemContexts.get(input.workspaceId) ?? { content: "", enabled: true }
        ),
      setAdditionalSystemContext: (input: {
        workspaceId: string;
        content: string;
        enabled: boolean;
      }) => {
        if (input.content.length === 0) {
          additionalSystemContexts.delete(input.workspaceId);
        } else {
          additionalSystemContexts.set(input.workspaceId, {
            content: input.content,
            enabled: input.enabled,
          });
        }
        return Promise.resolve({ content: input.content, enabled: input.enabled });
      },
      mcp: {
        get: (input: { workspaceId: string }) =>
          Promise.resolve({
            overrides: mcpOverrides.get(input.workspaceId) ?? {},
            revision: "mock-revision",
          }),
        set: (input: {
          workspaceId: string;
          overrides: MockMcpOverrides;
          expectedRevision: string;
        }) => {
          mcpOverrides.set(input.workspaceId, input.overrides);
          return Promise.resolve({ success: true, data: undefined });
        },
        // The composer lists MCP prompts for slash suggestions; without this, typing "/" in a
        // story crashed the chat pane (#5991). Stories configure no MCP servers, so none exist.
        prompts: {
          list: (_input: { workspaceId: string }) => Promise.resolve<MCPPromptDescriptor[]>([]),
        },
      },
      getFileCompletions: (input: { workspaceId: string; query: string; limit?: number }) => {
        // Mock file paths for storybook - simulate typical project structure
        const mockPaths = [
          "src/browser/features/ChatInput/index.tsx",
          "src/browser/features/ChatInput/CommandSuggestions.tsx",
          "src/browser/App.tsx",
          "src/browser/hooks/usePersistedState.ts",
          "src/browser/contexts/WorkspaceContext.tsx",
          "src/common/utils/atMentions.ts",
          "src/common/orpc/types.ts",
          "src/node/services/workspaceService.ts",
          "package.json",
          "tsconfig.json",
          "README.md",
        ];
        const query = input.query.toLowerCase();
        const filtered = mockPaths.filter((p) => p.toLowerCase().includes(query));
        return Promise.resolve({ paths: filtered.slice(0, input.limit ?? 20) });
      },
    },
    window: {
      setTitle: () => Promise.resolve(undefined),
    },
    coder: {
      getInfo: () => Promise.resolve(coderInfo),
      listTemplates: () =>
        Promise.resolve(coderTemplatesResult ?? { ok: true, templates: coderTemplates }),
      listPresets: (input: { template: string }) =>
        Promise.resolve(
          coderPresetsResult.get(input.template) ?? {
            ok: true,
            presets: coderPresets.get(input.template) ?? [],
          }
        ),
      listWorkspaces: () =>
        Promise.resolve(coderWorkspacesResult ?? { ok: true, workspaces: coderWorkspaces }),
    },
    nameGeneration: {
      generate: () => {
        if (nameGenerationResult) {
          return Promise.resolve(nameGenerationResult);
        }
        return Promise.resolve({
          success: true as const,
          data: { name: "generated-workspace", title: "Generated Workspace", modelUsed: "mock" },
        });
      },
    },
    terminal: {
      activity: {
        subscribe: async function* (_input?: void, opts?: { signal?: AbortSignal }) {
          yield { type: "snapshot" as const, workspaces: {} };
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) {
              resolve();
              return;
            }
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
      listSessions: (input: { workspaceId: string }) =>
        Promise.resolve(terminalSessionIdsByWorkspace.get(input.workspaceId) ?? []),
      create: (input: {
        workspaceId: string;
        cols: number;
        rows: number;
        initialCommand?: string;
      }) => {
        const sessionId = allocTerminalSessionId();
        registerTerminalSession({
          sessionId,
          workspaceId: input.workspaceId,
          cols: input.cols,
          rows: input.rows,
          // Leave the terminal visually empty by default; data-rich stories can override via
          // MockTerminalSession.screenState.
          screenState: "",
        });

        return Promise.resolve({
          sessionId,
          workspaceId: input.workspaceId,
          cols: input.cols,
          rows: input.rows,
        });
      },
      close: (input: { sessionId: string }) => {
        const session = terminalSessionsById.get(input.sessionId);
        if (session) {
          terminalSessionsById.delete(input.sessionId);
          const ids = terminalSessionIdsByWorkspace.get(session.workspaceId) ?? [];
          terminalSessionIdsByWorkspace.set(
            session.workspaceId,
            ids.filter((id) => id !== input.sessionId)
          );
        }
        return Promise.resolve(undefined);
      },
      resize: (input: { sessionId: string; cols: number; rows: number }) => {
        const session = terminalSessionsById.get(input.sessionId);
        if (session) {
          terminalSessionsById.set(input.sessionId, {
            ...session,
            cols: input.cols,
            rows: input.rows,
          });
        }
        return Promise.resolve(undefined);
      },
      sendInput: () => undefined,
      attach: async function* (input: { sessionId: string }, opts?: { signal?: AbortSignal }) {
        const session = terminalSessionsById.get(input.sessionId);
        yield { type: "screenState", data: session?.screenState ?? "" };

        for (const chunk of session?.outputChunks ?? []) {
          yield { type: "output", data: chunk };
        }

        // Keep the iterator alive until the caller aborts. The real backend streams output
        // indefinitely; Storybook uses abort to clean up on story change.
        if (opts?.signal) {
          if (opts.signal.aborted) {
            return;
          }
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }

        await new Promise<void>(() => undefined);
      },
      onExit: async function* (_input: { sessionId: string }, opts?: { signal?: AbortSignal }) {
        yield* [];
        if (opts?.signal) {
          if (opts.signal.aborted) {
            return;
          }
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }

        await new Promise<void>(() => undefined);
      },
      openWindow: () => Promise.resolve(undefined),
      closeWindow: () => Promise.resolve(undefined),
      openNative: () => Promise.resolve(undefined),
    },
    update: {
      check: () => Promise.resolve(undefined),
      download: () => Promise.resolve(undefined),
      install: () => Promise.resolve(undefined),
      onStatus: async function* () {
        if (updateStatus) yield updateStatus;
        await new Promise<void>(() => undefined);
      },
      getChannel: () =>
        Promise.resolve({ channel: updateChannel, supportedChannels: updateChannels }),
      setChannel: () => Promise.resolve(undefined),
    },
    artifacts: {
      list: () => Promise.resolve({ success: true as const, data: artifacts.listing }),
      read: (input: { workspaceId: string; path: string }) => {
        const file = artifacts.files[input.path];
        return Promise.resolve(
          file
            ? { success: true as const, data: file }
            : { success: false as const, error: `Artifact not found: ${input.path}` }
        );
      },
      capabilities: () =>
        Promise.resolve({ agentBrowserAvailable: artifacts.agentBrowserAvailable ?? null }),
      listPinned: () =>
        Promise.resolve({
          success: true as const,
          data: { available: true as const, files: artifacts.pinned ?? [] },
        }),
      readPinned: (input: { workspaceId: string; path: string }) => {
        const file = artifacts.pinnedFiles?.[input.path];
        return Promise.resolve(
          file
            ? { success: true as const, data: file }
            : { success: false as const, error: `Pinned file not found: ${input.path}` }
        );
      },
      pinFile: (input: { workspaceId: string; path: string }) =>
        Promise.resolve({ success: true as const, data: { path: input.path } }),
      unpinFile: () => Promise.resolve({ success: true as const, data: undefined }),
      listShelf: () =>
        Promise.resolve({
          success: true as const,
          data: artifacts.shelf ?? {
            project: { available: true as const, entries: [] },
            global: [],
          },
        }),
      readShelf: (input: { workspaceId: string; scope: string; name: string }) => {
        const file = artifacts.shelfFiles?.[`${input.scope}:${input.name}`];
        return Promise.resolve(
          file
            ? { success: true as const, data: file }
            : { success: false as const, error: `Shelf entry not found: ${input.name}` }
        );
      },
      pinToShelf: (input: { path: string }) =>
        Promise.resolve({ success: true as const, data: { name: input.path } }),
      unpinShelf: () => Promise.resolve({ success: true as const, data: undefined }),
      getState: (input: { workspaceId: string; path: string }) =>
        Promise.resolve({
          success: true as const,
          data: { state: artifacts.states?.[input.path] ?? null },
        }),
      setState: (input: { path: string; state: unknown }) => {
        artifacts.onSetState?.({ path: input.path, state: input.state });
        return Promise.resolve({ success: true as const, data: undefined });
      },
      sendInteraction: () =>
        Promise.resolve(
          artifacts.sendInteractionError != null
            ? { success: false as const, error: artifacts.sendInteractionError }
            : { success: true as const, data: { id: "story-interaction" } }
        ),
    },
    mcpApps: {
      getView: (input: { toolCallId: string }) => {
        const view = mcpApps?.views[input.toolCallId];
        return Promise.resolve(
          view
            ? {
                success: true as const,
                // Read now, like the backend: newer than every approval published so far.
                data: {
                  ...view,
                  approvedDomainsRevision:
                    view.approvedDomainsRevision ?? ++mockViewDomainsRevision,
                },
              }
            : { success: false as const, error: `No view for ${input.toolCallId}` }
        );
      },
      // Kept like the backend's project config, so listViewDomains (Settings' list) reports
      // what the story approved.
      approveViewDomains: (input: {
        toolCallId: string;
        serverName: string;
        origins: string[];
      }) => {
        if (mcpApps?.approveViewDomainsError != null) {
          return Promise.resolve({
            success: false as const,
            error: mcpApps.approveViewDomainsError,
          });
        }
        const view = mcpApps?.views[input.toolCallId];
        const entry = {
          projectPath: view?.approvalProjectPath ?? "",
          serverName: view?.invocation?.serverName ?? input.serverName,
          origins: [] as string[],
        };
        const key = JSON.stringify([entry.projectPath, entry.serverName]);
        entry.origins = [
          ...new Set([...(mockViewDomains.get(key)?.origins ?? []), ...input.origins]),
        ];
        mockViewDomains.set(key, entry);
        return Promise.resolve({
          success: true as const,
          data: { approvedDomains: entry.origins, revision: ++mockViewDomainsRevision },
        });
      },
      setWidgetState: () => Promise.resolve({ success: true as const, data: {} }),
      listViewDomains: () =>
        options.mcpAppViewDomainsListError != null
          ? Promise.reject(new Error(options.mcpAppViewDomainsListError))
          : Promise.resolve([...mockViewDomains.values()]),
      readViewDomains: () =>
        Promise.resolve({
          revision: ++mockViewDomainsRevision,
          approvals: [...mockViewDomains.values()],
        }),
      revokeViewDomains: (input: { projectPath: string; serverName: string }) => {
        mockViewDomains.delete(JSON.stringify([input.projectPath, input.serverName]));
        return Promise.resolve({ revision: ++mockViewDomainsRevision });
      },
      // Story views are always in the story transcript, so no record lookup finds one.
      getViewRecords: (input: { toolCallIds: string[] }) =>
        Promise.resolve({
          success: true as const,
          data: input.toolCallIds.map((toolCallId) => ({ toolCallId, view: null })),
        }),
      callTool: (input: { toolName: string; consented: boolean }) =>
        Promise.resolve({
          success: true as const,
          data: mcpApps?.callTool?.(input) ?? {
            status: "rejected" as const,
            reason: `Unknown tool: ${input.toolName}`,
          },
        }),
    },
    credentials: {
      status: () => Promise.resolve(credentialStatus),
      setStorage: (input: { storage: "protected" | "file" }) => {
        credentialStatus = mockCredentialStatus(input.storage);
        return Promise.resolve({ success: true as const, data: credentialStatus });
      },
    },
    agentResourceLimits: {
      get: () => Promise.resolve(agentResourceLimitsState),
      set: (limits: AgentResourceLimits) => {
        agentResourceLimitsState = mockAgentResourceLimitsState(
          agentResourceLimitsState.enabled,
          limits,
          agentResourceLimitsState.projects
        );
        return Promise.resolve(agentResourceLimitsState);
      },
      setEnabled: ({ enabled }: { enabled: boolean }) => {
        agentResourceLimitsState = mockAgentResourceLimitsState(
          enabled,
          agentResourceLimitsState.limits,
          agentResourceLimitsState.projects
        );
        return Promise.resolve(agentResourceLimitsState);
      },
      setProject: ({
        projectPath,
        limits,
      }: {
        projectPath: string;
        limits: AgentResourceLimits;
      }) => {
        const projects = { ...agentResourceLimitsState.projects };
        if (limits.cpuCores === undefined && limits.memoryGiB === undefined) {
          delete projects[projectPath];
        } else {
          projects[projectPath] = { limits };
        }
        agentResourceLimitsState = mockAgentResourceLimitsState(
          agentResourceLimitsState.enabled,
          agentResourceLimitsState.limits,
          projects
        );
        return Promise.resolve(agentResourceLimitsState);
      },
    },
    // Saves are field patches (null removes a field), applied as the backend does.
    agentSandbox: {
      get: () => Promise.resolve(agentSandboxState),
      set: (patch: AgentSandboxPatch) => {
        const global = patchAgentSandbox(agentSandboxState.global, patch) ?? {};
        agentSandboxState = { ...agentSandboxState, global };
        return Promise.resolve(agentSandboxState);
      },
      setProject: (input: { projectPath: string; sandbox: AgentSandboxPatch }) => {
        const projects = { ...agentSandboxState.projects };
        const next = patchAgentSandbox(projects[input.projectPath], input.sandbox);
        if (next === undefined) {
          delete projects[input.projectPath];
        } else {
          projects[input.projectPath] = next;
        }
        agentSandboxState = { ...agentSandboxState, projects };
        return Promise.resolve(agentSandboxState);
      },
    },
    // Memory curation surfaces (Memory tab / Settings → Memory). Backed by
    // the `memoryFiles` option; mutations update the in-memory set so
    // pin/delete/save interactions render plausibly in Storybook.
    memory: {
      list: () =>
        Promise.resolve({
          success: true as const,
          data: { files: memoryFilesState.map((file) => ({ ...file })) },
        }),
      read: (input: { path: string }) =>
        Promise.resolve({
          success: true as const,
          data: memoryContentsState.get(input.path) ?? {
            content: `Mock memory content for ${input.path}\n`,
            sha256: "mock-sha",
          },
        }),
      save: (input: { path: string; content: string }) => {
        memoryContentsState.set(input.path, {
          content: input.content,
          sha256: `mock-sha-${memoryContentsState.size + 1}`,
        });
        return Promise.resolve({
          success: true as const,
          data: { sha256: memoryContentsState.get(input.path)!.sha256 },
        });
      },
      delete: (input: { path: string }) => {
        memoryFilesState = memoryFilesState.filter((file) => file.path !== input.path);
        return Promise.resolve({ success: true as const, data: undefined });
      },
      setPinned: (input: { path: string; pinned: boolean }) => {
        memoryFilesState = memoryFilesState.map((file) =>
          file.path === input.path ? { ...file, pinned: input.pinned } : file
        );
        return Promise.resolve({ success: true as const, data: undefined });
      },
      consolidationStatus: () =>
        Promise.resolve({
          success: true as const,
          data: memoryConsolidationStatusState,
        }),
      consolidate: () => {
        const record: MemoryConsolidationRecordPayload = {
          lastRunAt: Date.now(),
          trigger: "manual",
          summary: "Mock manual consolidation completed",
          ops: [],
        };
        memoryConsolidationStatusState = {
          workspaceRecord: record,
          projectRecord: memoryConsolidationStatusState.projectAvailable ? record : null,
          globalRecord: record,
          latestHarvestRecord: memoryConsolidationStatusState.latestHarvestRecord,
          projectAvailable: memoryConsolidationStatusState.projectAvailable,
        };
        return Promise.resolve({ success: true as const, data: record });
      },
      onChange: async function* () {
        yield* [];
        await new Promise<void>(() => undefined);
      },
    },
  } as unknown as APIClient;
}

function mockAgentResourceLimitsState(
  enabled: boolean,
  limits: AgentResourceLimits,
  savedProjects: AgentResourceLimitsState["projects"] = {}
): AgentResourceLimitsState {
  const limited =
    enabled &&
    (limits.cpuCores !== undefined ||
      limits.memoryGiB !== undefined ||
      Object.keys(savedProjects).length > 0);
  // Like the backend: a project's cgroup shows only while the limits are active.
  const projects: AgentResourceLimitsState["projects"] = {};
  for (const [projectPath, project] of Object.entries(savedProjects)) {
    projects[projectPath] = limited
      ? { limits: project.limits, cgroup: `/xum/xum-agents/p-${projectPath.length}` }
      : { limits: project.limits };
  }
  return {
    enabled,
    limits,
    projects,
    status: limited ? { state: "active", cgroup: "/xum/xum-agents" } : { state: "off" },
    support: { state: "ready", cgroup: "/xum" },
  };
}

/** The layout tool item of a settings tool action, in the server's current mock settings. */
function mockSettingsToolItem(
  settings: Map<string, MCPSettingsSnapshot> | undefined,
  input: { serverName: string; toolName: string }
) {
  for (const group of settings?.get(input.serverName)?.layout ?? [])
    for (const item of group.items)
      if (item.kind === "tool" && item.tool === input.toolName) return item;
  return undefined;
}

/** The backend's confirmation rule: a tool that is not read-only runs only when confirmed. */
function mockSettingsToolRefusal(
  settings: Map<string, MCPSettingsSnapshot> | undefined,
  input: { serverName: string; toolName: string; confirmed: boolean }
): string | null {
  const action = mockSettingsToolItem(settings, input)?.action;
  if (action === undefined || action.readOnly || input.confirmed) return null;
  return `'${action.title}' runs only after a confirmation`;
}

/** The mock's settings servers never restart: one instance token per server name. */
function mockSettingsToken(serverName: string): string {
  return `mock-instance:${serverName}`;
}
