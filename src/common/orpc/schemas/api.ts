import { AgentPluginImportedComponentsSchema } from "@/common/config/schemas/agentPluginInstalls";
import { FlightRecorderStatusSchema } from "./perfFlightRecorder";
import { ComputerUsePermissionKindSchema, ComputerUseStatusSchema } from "./computerUse";
import { eventIterator } from "@orpc/server";
import { UIModeSchema } from "../../types/mode";
import { z } from "zod";
import { MCP_ICON_LIMITS } from "../../constants/mcpIcon";
import { CODER_ARCHIVE_BEHAVIORS } from "@/common/config/coderArchiveBehavior";
import { WORKTREE_ARCHIVE_BEHAVIORS } from "@/common/config/worktreeArchiveBehavior";
import {
  MAX_IDLE_CLEANUP_HOURS,
  WORKTREE_CLEANUP_MODES,
} from "@/common/config/worktreeCleanupMode";
import { HEARTBEAT_MAX_INTERVAL_MS, HEARTBEAT_MIN_INTERVAL_MS } from "@/constants/heartbeat";
import { DEFAULT_GOAL_DEFAULTS } from "@/constants/goals";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { MAX_RENDERED_MODELS } from "@/common/constants/ui";
import { PROJECT_ICON_NAMES } from "@/common/constants/projectIcons";
import {
  MAX_INLINE_STAGED_ATTACHMENT_BASE64_CHARS,
  MAX_STAGED_ATTACHMENT_SIZE_BYTES,
  STAGED_ATTACHMENT_CHUNK_BASE64_CHARS,
} from "@/common/constants/stagedAttachments";
import { CUSTOM_PROVIDER_TYPES } from "@/common/utils/providers/customProviders";
import { ChatStatsSchema, ChatUsageDisplaySchema, SessionUsageFileSchema } from "./chatStats";
import { AdditionalSystemContextSchema, WorkspaceInstructionsSchema } from "./instructions";
import {
  NameGenerationErrorSchema,
  PlanReviewErrorSchema,
  ProjectRemoveErrorSchema,
  SendMessageErrorSchema,
} from "./errors";
import { PlanReviewAnchorSchema } from "@/common/utils/planReview/planReviewRecord";
import {
  PLAN_REVIEW_MAX_BODY_CHARS,
  PLAN_REVIEW_MAX_COMMENTS_PER_FEEDBACK,
  PLAN_REVIEW_MAX_QUOTE_CHARS,
  PLAN_REVIEW_MAX_REPLIES_PER_FEEDBACK,
  PLAN_REVIEW_MAX_SUMMARY_CHARS,
} from "@/constants/planReview";
import { PlanReviewStateSchema } from "@/common/utils/planReview/planReviewState";
import { BranchListResultSchema, FilePartSchema, MuxMessageSchema } from "./message";
import {
  GoalClearInputSchema,
  GoalBoardAddUpcomingInputSchema,
  GoalBoardArchiveInputSchema,
  GoalBoardGetInputSchema,
  GoalBoardPromoteInputSchema,
  GoalBoardReorderInputSchema,
  GoalBoardReviveInputSchema,
  GoalBoardUpdateUpcomingInputSchema,
  GoalBoardSnapshotSchema,
  GoalGetInputSchema,
  GoalRecordV1Schema,
  GoalSetErrorSchema,
  GoalSetInputSchema,
} from "./goal";
import { ProjectConfigSchema } from "./project";
import { ProjectWorkspaceCountsSchema } from "@/common/utils/projectRemoval";
import {
  MemoryChangeEventSchema,
  MemoryConsolidationRecordSchema,
  MemoryConsolidationStatusSchema,
  MemoryFileInfoSchema,
  MemorySaveErrorSchema,
} from "./memory";
import {
  ArtifactCapabilitiesSchema,
  ArtifactListingSchema,
  ArtifactReadOutcomeSchema,
  ArtifactShelfListingSchema,
  ArtifactShelfScopeSchema,
  PinnedArtifactFilesSchema,
} from "./artifacts";
import { ResultSchema } from "./result";
import {
  McpAppToolCallRequestSchema,
  McpAppToolCallResultSchema,
  McpAppApproveDomainsRequestSchema,
  McpAppEntrypointSchema,
  McpAppModelContextRequestSchema,
  McpAppWidgetStateRequestSchema,
  McpAppOpenEntrypointRequestSchema,
  McpAppViewDomainsSchema,
  McpAppResourceReadRequestSchema,
  McpAppViewRecordsRequestSchema,
  McpAppViewRecordsSchema,
  McpAppViewRequestSchema,
  McpAppViewSchema,
} from "./mcpApps";
import { SshPromptEventSchema, SshPromptResponseInputSchema } from "./ssh";
import { RuntimeConfigSchema, RuntimeAvailabilitySchema } from "./runtime";
import { IsolationChoiceSchema } from "@/common/schemas/isolation";
import { SecretSchema } from "./secrets";
import {
  CompletedMessagePartSchema,
  HeartbeatEventSchema,
  ChatEventDetailSchema,
  HistoryEditPreconditionSchema,
  OnChatModeSchema,
  SendMessageOptionsSchema,
  AcpPromptCorrelationSchema,
  SendIdLookupSchema,
  hasExactlyOneEditFence,
  EDIT_FENCE_REQUIRED_MESSAGE,
  StreamEndEventSchema,
  ToolPolicySchema,
  UpdateStatusSchema,
  WorkspaceChatMessageSchema,
  OnChatEventSchema,
  BridgeCallRecordSchema,
} from "./stream";
import {
  TimelineListInputSchema,
  TimelinePageSchema,
  TimelinePreviewInputSchema,
  TimelinePreviewSchema,
  TimelineSubscriptionEventSchema,
} from "./timeline";
import {
  TerminalCreateParamsSchema,
  TerminalResizeParamsSchema,
  TerminalSessionSchema,
} from "./terminal";
import { BashToolResultSchema, FileTreeNodeSchema } from "./tools";
import { WorkspaceStatsSnapshotSchema } from "./workspaceStats";
import {
  ReviewStateDeltaSchema,
  ReviewStateEventSchema,
  ReviewStateImportLegacyOutputSchema,
  ReviewStateSectionsSchema,
  ReviewStateUpdateOutputSchema,
} from "./reviewState";
import {
  DraftBeginSendInputSchema,
  DraftEventSchema,
  DraftGetOutputSchema,
  DraftImportLegacyOutputSchema,
  DraftResolveSendsInputSchema,
  DraftResolveSendsOutputSchema,
  DraftRevisionOutputSchema,
  DraftScopeSchema,
  DraftSetSendReceiverInputSchema,
  DraftSetSendReceiverOutputSchema,
  DraftSummarySchema,
  DraftUpdateInputSchema,
  DraftWriteOutputSchema,
  RemovedCreationDraftSchema,
  CreationDraftDeleteInputSchema,
  CreationDraftImportLegacyInputSchema,
  CreationDraftListSchema,
  CreationDraftSchema,
  CreationDraftScopeSchema,
  CreationDraftUpdateInputSchema,
  CreationDraftUpdateOutputSchema,
} from "./drafts";
import {
  AgentMessageDispatchModeSchema,
  FrontendWorkspaceMetadataSchema,
  WorkspaceBackgroundProcessBlockerSchema,
  WorkspaceRemoveResultSchema,
  WorkspaceRemoveWarningSchema,
  GitStatusSchema,
  ProjectRefSchema,
  WorkspaceActivitySnapshotSchema,
  WorkspaceGoalDefaultsOverrideSchema,
  WorkspaceHeartbeatSettingsSchema,
  WorkspaceStorageInfoSchema,
} from "./workspace";
import { UserNotificationPollInputSchema, UserNotificationPollSchema } from "./userNotifications";
import { WorkspaceAgentAISettingsSchema, WorkspaceAISettingsSchema } from "./workspaceAiSettings";
import {
  AgentSkillListResultSchema,
  AgentSkillPackageSchema,
  SkillLookupNameSchema,
} from "./agentSkill";
import {
  AvailableWorkflowSchema,
  WorkflowRunIdSchema,
  WorkflowRunRecordSchema,
  WorkflowRunStatusSchema,
  WorkflowRunStreamEventSchema,
} from "./workflow";
import {
  AgentDefinitionDescriptorSchema,
  AgentDefinitionPackageSchema,
  AgentIdSchema,
} from "./agentDefinition";
import { PluginSlashCommandDescriptorSchema, WorkspaceCompositionSchema } from "./agentPlugins";
import { SkillsCliCommandInputSchema, SkillsCliCommandSchema } from "./skillsCli";
import {
  MCPAddGlobalParamsSchema,
  MCPAddParamsSchema,
  MCPListParamsSchema,
  MCPPromptDescriptorSchema,
  MCPRemoveGlobalParamsSchema,
  MCPRemoveParamsSchema,
  MCPServerMapSchema,
  MCPSettingsReadInputSchema,
  MCPSettingsReadSnapshotSchema,
  MCPSettingsUpdateParamsSchema,
  MCPSettingsRunToolParamsSchema,
  MCPSettingsRunToolResultSchema,
  MCPSettingsOpenAppResultSchema,
  MCPSetEnabledGlobalParamsSchema,
  MCPSetEnabledParamsSchema,
  MCPSetToolAllowlistGlobalParamsSchema,
  MCPSetToolAllowlistParamsSchema,
  MCPIconRefSchema,
  MCPTestGlobalParamsSchema,
  MCPTestParamsSchema,
  MCPTestResultSchema,
  PngDataUrlSchema,
  WorkspaceMCPOverridesSchema,
} from "./mcp";
import {
  AgentPluginGitSourceSchema,
  AgentPluginInstallEntrySchema,
  AgentPluginInstallMethodSchema,
  AgentPluginSourcePreviewSchema,
  AgentPluginComponentsSchema,
  AgentPluginComponentRefSchema,
  AgentPluginHooksSchema,
  AgentPluginListItemSchema,
  AgentPluginPendingSignOutsSchema,
  AgentPluginUpdateCheckSchema,
  AgentPluginUpdateConsentSchema,
  AgentPluginUpdateReviewSchema,
} from "./agentPlugins";
import {
  AgentAiDefaultsSchema,
  EvaluationDefaultsSchema,
  ModelFallbacksSchema,
  UpdateChannelSchema,
} from "../../config/schemas/appConfigOnDisk";
import {
  AnthropicSpeedSchema,
  CacheTtlSchema,
  CodexOauthDefaultAuthSchema,
  FastModePreviousServiceTierSchema,
  ServiceTierSchema,
} from "../../config/schemas/providersConfig";
import { ProviderModelEntrySchema } from "../../config/schemas/providerModelEntry";
import { UserPreferencesSchema } from "../../config/schemas/userPreferences";
import { TaskSettingsSchema } from "../../config/schemas/taskSettings";
import { ThinkingLevelSchema } from "../../types/thinking";
import { AutoModelRoutingConfigSchema } from "../../types/autoModelRouting";

// Native host computer use (desktop app only)
export const computerUse = {
  getStatus: {
    input: z.void(),
    output: ComputerUseStatusSchema,
  },
  setEnabled: {
    input: z.object({ workspaceId: z.string(), enabled: z.boolean() }),
    output: ComputerUseStatusSchema,
  },
  toggle: {
    input: z.object({ workspaceId: z.string() }),
    output: ComputerUseStatusSchema,
  },
  requestPermission: {
    input: z.object({ kind: ComputerUsePermissionKindSchema }),
    output: ComputerUseStatusSchema,
  },
  subscribe: {
    input: z.void(),
    output: eventIterator(ComputerUseStatusSchema),
  },
};

// Experiments
export const experiments = {
  // Experiment control for the perf flight recorder: pushes the backend-adopted
  // status so every renderer follows toggles made anywhere (Settings, CLI, reload).
  onPerfFlightRecorderChange: {
    input: z.void(),
    output: eventIterator(FlightRecorderStatusSchema),
  },
  set: {
    input: z.object({
      experimentId: z.enum(EXPERIMENT_IDS),
      enabled: z.boolean().nullish(),
    }),
    output: z.void(),
  },
};
// Re-export telemetry schemas
export { telemetry } from "./telemetry";

// Re-export analytics schemas
export { analytics } from "./analytics";

// Re-export perf flight recorder schemas
export { perf } from "./perfFlightRecorder";

// Re-export triggered CPU profile schemas
export { perfCaptures } from "./perfCaptures";

// Re-export agent resource limit schemas
export { agentResourceLimits } from "./agentResourceLimits";

// Re-export macOS agent sandbox schemas
export { agentSandbox } from "./agentSandbox";

// Re-export "Report slowness" bundle schemas
export { perfReports } from "./perfReports";

// Re-export session tape command schemas
export { sessionTapes } from "./sessionTapes";
export { ProviderModelEntrySchema } from "../../config/schemas/providerModelEntry";

// --- API Router Schemas ---

const BackgroundProcessStatusSchema = z.enum(["running", "exited", "killed", "failed"]);

export const ProjectGitStatusResultSchema = z.object({
  projectPath: z.string(),
  projectName: z.string(),
  gitStatus: GitStatusSchema.nullish(),
  error: z.string().nullish(),
});

export type ProjectGitStatusResult = z.infer<typeof ProjectGitStatusResultSchema>;

export const BackgroundProcessMonitorInfoSchema = z.object({
  filter: z.string(),
  filter_exclude: z.boolean(),
  cooldown_ms: z.number(),
  max_events: z.number().optional(),
  totalMatches: z.number(),
  droppedLines: z.number(),
  lastLines: z.array(z.string()),
  stopped: z.boolean(),
  /**
   * Set when a monitor wake is durably queued but its synthetic wake turn has not been
   * delivered yet. Without this, a one-shot watcher that matched and exited looks like a
   * lost wake in the UI (nothing running, no visible pending delivery). Carries the wake
   * kind so the UI does not claim a "match" for monitor-lost restart notices.
   */
  // "settled": the wake reports only process settlement (a monitored process that
  // exited without ever matching, or an earlier run's preserved settlement) — never
  // labeled as a match the filter did not produce.
  pendingWakeKind: z.enum(["match", "monitor-lost", "settled"]).optional(),
});

// Background process info (for UI display)
export const BackgroundProcessInfoSchema = z.object({
  id: z.string(),
  pid: z.number(),
  script: z.string(),
  displayName: z.string().optional(),
  /**
   * True for rows synthesized from a durable pending wake with no manager entry behind
   * them (e.g. after an app restart). Such rows have no queryable output or live process.
   * Deliberately not inferred from pid: migrated manager-backed processes also use pid 0.
   */
  synthesized: z.boolean().optional(),
  startTime: z.number(),
  status: BackgroundProcessStatusSchema,
  monitor: BackgroundProcessMonitorInfoSchema.optional(),
  exitCode: z.number().optional(),
});

export type BackgroundProcessInfo = z.infer<typeof BackgroundProcessInfoSchema>;

/** A durable watcher as the watchers list shows it (web, iOS). */
export const WatcherListItemSchema = z.object({
  name: z.string(),
  /** The `watch:<name>` task ID task_list and task_stop use. */
  taskId: z.string(),
  /** The latest run's process and its start. */
  processId: z.string(),
  createdAt: z.string(),
  running: z.boolean(),
  stopping: z.boolean().optional(),
  /** Runs in a row that exited on their own; above zero the watcher backs off. */
  failures: z.number(),
  nextRunAt: z.string().optional(),
  expiresAt: z.string().optional(),
});

export type WatcherListItem = z.infer<typeof WatcherListItemSchema>;

// Tokenizer
export const tokenizer = {
  countTokens: {
    input: z.object({ model: z.string(), text: z.string() }),
    output: z.number(),
  },
  countTokensBatch: {
    input: z.object({ model: z.string(), texts: z.array(z.string()) }),
    output: z.array(z.number()),
  },
  calculateStats: {
    // Backend reads the history itself; shipping the renderer's copy here cost ~36 KB/s per
    // tab during streaming (see TokenizerService.calculateWorkspaceStats).
    input: z.object({
      workspaceId: z.string(),
      model: z.string(),
    }),
    output: ChatStatsSchema.omit({ usageHistory: true }),
  },
};

// Providers
export const AWSCredentialStatusSchema = z.object({
  region: z.string().optional(),
  /** Optional AWS shared config profile name (equivalent to AWS_PROFILE). */
  profile: z.string().optional(),
  bearerTokenSet: z.boolean(),
  accessKeyIdSet: z.boolean(),
  secretAccessKeySet: z.boolean(),
});

export const GoogleVertexCredentialStatusSchema = z.object({
  project: z.string().optional(),
  location: z.string().optional(),
  /** Values from GOOGLE_VERTEX_* env vars, set only when the config value is unset. */
  envProject: z.string().optional(),
  envLocation: z.string().optional(),
  /** Service-account key file path is never sent to the frontend, only whether one is set. */
  keyFilenameSet: z.boolean(),
  /** Whether an env var supplies the key file; set only when the saved one is unset. */
  envKeyFilenameSet: z.boolean().optional(),
});

export const ProviderConfigInfoSchema = z.object({
  apiKeySet: z.boolean(),
  /** Whether this provider is enabled for model requests */
  isEnabled: z.boolean().default(true),
  /** Whether this provider is configured and ready to use */
  isConfigured: z.boolean(),
  apiKeyFile: z.string().optional(),
  /** Where the API key was actually resolved from (config, file, env, or keyless) */
  apiKeySource: z.enum(["config", "file", "env", "keyless"]).optional(),
  baseUrl: z.string().optional(),
  /** Where the active base URL was resolved from (config or env) */
  baseUrlSource: z.enum(["config", "env"]).nullish(),
  /** Active base URL for display only. Env values must not be persisted from this field. */
  baseUrlResolved: z.string().nullish(),
  /** Header name that carries the workspace id on chat requests (see sessionHeader.ts). */
  sessionHeader: z.string().optional(),
  providerType: z.enum(CUSTOM_PROVIDER_TYPES).optional(),
  displayName: z.string().optional(),
  isCustom: z.boolean().optional(),
  models: z.array(ProviderModelEntrySchema).optional(),
  /** Provider processing tier (OpenAI supports all values; xAI supports default/priority). */
  serviceTier: ServiceTierSchema.optional(),
  fastModePreviousServiceTier: FastModePreviousServiceTierSchema.optional(),
  wireFormat: z.enum(["responses", "chatCompletions"]).optional(),
  /** OpenAI/xAI Responses storage. Set false for ZDR orgs. */
  store: z.boolean().optional(),
  webSocketTransportEnabled: z.boolean().optional(),
  /** OpenAI-only: offer Cyber (Daybreak access program) on supported models. */
  cyberModelEnabled: z.boolean().optional(),
  /** Anthropic-specific fields */
  cacheTtl: CacheTtlSchema.optional(),
  /** Anthropic prompt-cache keep-warm: present only as false (turned off); absent = on. */
  cacheKeepWarm: z.boolean().optional(),
  /** Anthropic Fast mode preference ("fast" sends `speed: "fast"` on supported routes). */
  speed: AnthropicSpeedSchema.optional(),
  disableBetaFeatures: z.boolean().optional(),
  /** OpenAI-only: whether Codex OAuth tokens are present in providers.jsonc */
  codexOauthSet: z.boolean().optional(),
  /**
   * OpenAI-only: default auth precedence to use for Codex-OAuth-allowed models when BOTH
   * ChatGPT OAuth and an OpenAI API key are configured.
   */
  codexOauthDefaultAuth: CodexOauthDefaultAuthSchema.optional(),
  /** AWS-specific fields (only present for bedrock provider) */
  aws: AWSCredentialStatusSchema.optional(),
  /** Google Vertex AI-specific fields (only present for google-vertex provider) */
  googleVertex: GoogleVertexCredentialStatusSchema.optional(),
  /** Coder-only: deployment access URL (e.g. https://coder.example.com) */
  deploymentUrl: z.string().optional(),
  /** Coder-only: whether Coder OAuth tokens are present in providers.jsonc */
  coderOauthSet: z.boolean().optional(),
  // A Coder OAuth blob exists in providers.jsonc, whether or not it matches
  // the configured deployment URL (coderOauthSet). Gates Disconnect: the
  // stored credential stays revocable after the URL is edited or cleared.
  coderOauthCredentialStored: z.boolean().optional(),
  /**
   * Coder-only: AI Gateway provider instance metadata ({name, type}) —
   * discovered from the deployment and user-declared respectively. Option
   * and header builders need these to derive the wire protocol for
   * gateway-scoped coder:<name>/<model> strings.
   */
  discoveredProviders: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  additionalProviders: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  /** Coder-only: canonical provider -> gateway instance name (sanitized canonicalRoutes). */
  canonicalRoutes: z.record(z.string(), z.string()).optional(),
  /**
   * Coder-only: model IDs discovered from the deployment's AI Bridge
   * catalogs. Authoritative for gateway routing when present; never merged
   * into `models`, which holds only the entries the user added.
   */
  discoveredModels: z.array(z.string()).optional(),
  /**
   * Coder-only: `discoveredModels` loaded for some gateway instances only.
   * An instance with no listed model passes the catalog gate (see
   * readCoderCatalogState in gatewayModelCatalog.ts).
   */
  catalogPartial: z.boolean().optional(),
  /**
   * Coder-only: legacy routing tombstones — model IDs the user removed while
   * discovery still merged the catalog into `models`. Excluded from
   * accessibility even while the discovered catalog is unknown, so the
   * frontend mirrors the backend's routing decisions (see
   * gatewayModelCatalog.ts). Never written anymore; cleared on re-add.
   */
  removedModels: z.array(z.string()).optional(),
});

export const ProvidersConfigMapSchema = z.record(z.string(), ProviderConfigInfoSchema);

export const CustomProviderMutationErrorSchema = z.discriminatedUnion("code", [
  z.object({
    code: z.literal("invalid_provider_id"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("built_in_provider"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("duplicate_provider"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("invalid_base_url"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("unknown_provider"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("not_custom_provider"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("config_repair_failed"),
    message: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    code: z.literal("persistence_failed"),
    message: z.string(),
    reason: z.string().optional(),
  }),
]);

export const ProviderModelDiscoveryResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), modelIds: z.array(z.string()) }),
  z.object({ status: z.literal("unsupported") }),
  z.object({ status: z.literal("not-configured") }),
  z.object({
    status: z.literal("error"),
    reason: z.enum([
      "aborted",
      "timeout",
      "request-failed",
      "invalid-response",
      "limit-exceeded",
      "stale-config",
    ]),
  }),
]);

export const ModelCatalogSearchInputSchema = z.object({
  query: z.string().optional(),
  provider: z.string().optional(),
  /** Only the built-in models: the iOS app reads them on every connect. */
  builtIn: z.literal(true).nullish(),
  offset: z.number().int().min(0).optional(),
  // Omitted limit returns every match; paging is opt-in.
  limit: z.number().int().min(1).max(MAX_RENDERED_MODELS).optional(),
});

export const ModelCatalogEntrySchema = z.object({
  /** Canonical `provider:model` id. */
  id: z.string(),
  provider: z.string(),
  providerModelId: z.string(),
  contextWindowTokens: z.number().nullable(),
  builtIn: z.boolean(),
  /** Built-ins only, for clients that do not ship with this registry (the iOS app). */
  aliases: z.array(z.string()).optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
});

export const ModelCatalogSearchResultSchema = z.object({
  models: z.array(ModelCatalogEntrySchema),
  /** Match count before paging. */
  total: z.number(),
  nextOffset: z.number().nullable(),
  /** With `builtIn`: the model used while the config names no default. */
  defaultModel: z.string().optional(),
});

export const providers = {
  discoverModels: {
    input: z.object({ provider: z.string() }),
    output: ProviderModelDiscoveryResultSchema,
  },
  searchModelCatalog: {
    input: ModelCatalogSearchInputSchema,
    output: ModelCatalogSearchResultSchema,
  },
  addCustomProvider: {
    input: z.object({
      provider: z.string(),
      providerType: z.enum(CUSTOM_PROVIDER_TYPES).optional(),
      displayName: z.string().optional(),
      baseUrl: z.string(),
      apiKey: z.string().optional(),
      apiKeyFile: z.string().optional(),
      models: z.array(ProviderModelEntrySchema).optional(),
    }),
    output: ResultSchema(ProviderConfigInfoSchema, CustomProviderMutationErrorSchema),
  },
  removeCustomProvider: {
    input: z.object({
      provider: z.string(),
    }),
    output: ResultSchema(z.void(), CustomProviderMutationErrorSchema),
  },
  setProviderConfig: {
    input: z.object({
      provider: z.string(),
      keyPath: z
        .array(z.string())
        .refine(
          (path) =>
            !path.some((segment) => ["__proto__", "prototype", "constructor"].includes(segment)),
          { message: "keyPath contains a denied segment" }
        ),
      value: z.union([z.string(), z.boolean()]),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  getConfig: {
    input: z.void(),
    output: ProvidersConfigMapSchema,
  },
  setModels: {
    input: z.object({
      provider: z.string(),
      models: z.array(ProviderModelEntrySchema),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  list: {
    input: z.void(),
    output: z.array(z.string()),
  },
  // Subscription: emits when provider config changes (API keys, models, etc.)
  onConfigChanged: {
    input: z.void(),
    output: eventIterator(z.void()),
  },
};

// GitHub Copilot OAuth (Device Code Flow)
export const copilotOauth = {
  startDeviceFlow: {
    input: z.void(),
    output: ResultSchema(
      z.object({
        flowId: z.string(),
        verificationUri: z.string(),
        userCode: z.string(),
      }),
      z.string()
    ),
  },
  waitForDeviceFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelDeviceFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
};

// Codex OAuth (ChatGPT subscription auth)
export const codexOauth = {
  startDesktopFlow: {
    input: z.void(),
    output: ResultSchema(z.object({ flowId: z.string(), authorizeUrl: z.string() }), z.string()),
  },
  waitForDesktopFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelDesktopFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
  startDeviceFlow: {
    input: z.void(),
    output: ResultSchema(
      z.object({
        flowId: z.string(),
        userCode: z.string(),
        verifyUrl: z.string(),
        intervalSeconds: z.number().int().positive(),
      }),
      z.string()
    ),
  },
  waitForDeviceFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelDeviceFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
  disconnect: {
    input: z.void(),
    output: ResultSchema(z.void(), z.string()),
  },
};

// Coder OAuth ("Login with Coder" against a user-supplied deployment)
export const coderOauth = {
  startDesktopFlow: {
    // flowId is caller-generated so Cancel can reference the attempt while
    // startDesktopFlow is still in flight (probes/client registration); the
    // backend generates one when omitted.
    input: z.object({ deploymentUrl: z.string(), flowId: z.string().optional() }).strict(),
    output: ResultSchema(z.object({ flowId: z.string(), authorizeUrl: z.string() }), z.string()),
  },
  waitForDesktopFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelDesktopFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
  disconnect: {
    input: z.void(),
    output: ResultSchema(z.void(), z.string()),
  },
  // Load (or re-load) the AI Gateway provider list and every instance's model
  // catalog with the stored credential. User-triggered only: login discovers
  // provider instances, not catalogs.
  // `warning` reports the instances whose catalog failed when the others loaded.
  refreshModels: {
    input: z.void(),
    output: ResultSchema(z.object({ warning: z.string().optional() }), z.string()),
  },
  // Re-list the deployment's AI Gateway provider instances only (no catalogs).
  refreshProviders: {
    input: z.void(),
    output: ResultSchema(z.void(), z.string()),
  },
};

const MCPOAuthPendingServerSchema = z
  .object({
    // OAuth is only supported for remote transports.
    transport: z.union([z.literal("http"), z.literal("sse"), z.literal("auto")]),
    url: z.string(),
  })
  .strict();

// MCP OAuth
export const mcpOauth = {
  /**
   * The credential key (`serverUrl` of getAuthStatus) each time a refused request records a
   * sign-in prompt (#6739), after the keys that have one at attach time: re-read that row.
   */
  onInsufficientScope: {
    input: z.void(),
    output: eventIterator(z.string()),
  },
  startDesktopFlow: {
    input: z
      .object({
        projectPath: z.string().optional(),
        serverName: z.string(),
        pendingServer: MCPOAuthPendingServerSchema.optional(),
        // Caller-generated so Cancel can name the flow while the start runs (#6565).
        flowId: z.string().optional(),
      })
      .strict(),
    output: ResultSchema(
      z.object({
        flowId: z.string(),
        authorizeUrl: z.string(),
        redirectUri: z.string(),
      }),
      z.string()
    ),
  },
  waitForDesktopFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelDesktopFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
  startServerFlow: {
    input: z
      .object({
        projectPath: z.string().optional(),
        serverName: z.string(),
        pendingServer: MCPOAuthPendingServerSchema.optional(),
        // Caller-generated so Cancel can name the flow while the start runs (#6565).
        flowId: z.string().optional(),
      })
      .strict(),
    output: ResultSchema(
      z.object({
        flowId: z.string(),
        authorizeUrl: z.string(),
        redirectUri: z.string(),
      }),
      z.string()
    ),
  },
  waitForServerFlow: {
    input: z
      .object({
        flowId: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  cancelServerFlow: {
    input: z.object({ flowId: z.string() }).strict(),
    output: z.void(),
  },
  getAuthStatus: {
    /** `serverName` applies that configured server's plugin client (see getAuthStatusForApi). */
    input: z.object({ serverUrl: z.string(), serverName: z.string().optional() }).strict(),
    output: z.object({
      serverUrl: z.string().optional(),
      isLoggedIn: z.boolean(),
      hasRefreshToken: z.boolean(),
      scope: z.string().optional(),
      updatedAtMs: z.number().optional(),
      insufficientScopes: z.array(z.string()).optional(),
    }),
  },
  logout: {
    input: z.object({ serverUrl: z.string() }).strict(),
    output: ResultSchema(z.void(), z.string()),
  },
};

// Projects
export const projects = {
  create: {
    input: z.object({ projectPath: z.string(), initGit: z.boolean().optional() }),
    output: ResultSchema(
      z.object({
        projectConfig: ProjectConfigSchema,
        normalizedPath: z.string(),
      }),
      z.string()
    ),
  },
  getDefaultProjectDir: {
    input: z.void(),
    output: z.string(),
  },
  setDefaultProjectDir: {
    input: z.object({ path: z.string() }),
    output: z.void(),
  },
  clone: {
    input: z
      .object({
        repoUrl: z.string(),
        cloneParentDir: z.string().nullish(),
      })
      .strict(),
    output: eventIterator(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("progress"), line: z.string() }),
        z.object({
          type: z.literal("success"),
          projectConfig: ProjectConfigSchema,
          normalizedPath: z.string(),
        }),
        z.object({
          type: z.literal("error"),
          code: z.enum([
            "ssh_host_key_rejected",
            "ssh_credential_cancelled",
            "ssh_prompt_timeout",
            "clone_failed",
            "destination_exists",
          ]),
          error: z.string(),
          normalizedPath: z.string().nullish(),
        }),
      ])
    ),
  },
  pickDirectory: {
    input: z.object({ initialPath: z.string().nullish() }).nullish(),
    output: z.string().nullable(),
  },
  remove: {
    input: z.object({ projectPath: z.string(), force: z.boolean().nullish() }).passthrough(),
    output: ResultSchema(
      z.object({ removedCreationDrafts: z.array(RemovedCreationDraftSchema) }),
      ProjectRemoveErrorSchema
    ),
  },
  // Read-only preflight for the delete confirmation dialog: projects.list no
  // longer embeds archived workspaces, so blocker counts come from the backend.
  getRemovalBlockers: {
    input: z.object({ projectPath: z.string() }),
    output: ProjectWorkspaceCountsSchema,
  },
  list: {
    input: z.void(),
    output: z.array(z.tuple([z.string(), ProjectConfigSchema])),
  },
  getFileCompletions: {
    input: z
      .object({
        projectPath: z.string(),
        query: z.string(),
        limit: z.number().int().positive().max(50).optional(),
      })
      .strict(),
    output: z.object({ paths: z.array(z.string()) }),
  },
  runtimeAvailability: {
    input: z.object({ projectPath: z.string() }),
    output: RuntimeAvailabilitySchema,
  },
  listBranches: {
    input: z.object({ projectPath: z.string() }),
    output: BranchListResultSchema,
  },
  /** Host aliases from ~/.ssh/config, to suggest on the new-workspace page. */
  listSshConfigHosts: {
    input: z.void(),
    output: z.object({ hosts: z.array(z.string()) }),
  },
  gitInit: {
    input: z.object({ projectPath: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  setTrust: {
    input: z.object({ projectPath: z.string(), trusted: z.boolean() }),
    output: z.void(),
  },
  // Trust for one SSH+None directory of a project (ProjectConfig.trustedSshDirectories).
  // Granting requires the project itself to be trusted. Returns the stored (resolved) projectDir.
  setSshDirectoryTrust: {
    input: z.object({
      projectPath: z.string(),
      host: z.string(),
      port: z.number().int().nullish(),
      projectDir: z.string(),
      trusted: z.boolean(),
    }),
    output: ResultSchema(z.object({ projectDir: z.string() }), z.string()),
  },
  setDisplayName: {
    input: z
      .object({
        projectPath: z.string(),
        displayName: z.string().nullish(),
      })
      .passthrough(),
    output: z.void(),
  },
  setColor: {
    input: z
      .object({
        projectPath: z.string(),
        color: z.string().nullish(),
      })
      .passthrough(),
    output: z.void(),
  },
  setIcon: {
    input: z
      .object({
        projectPath: z.string(),
        icon: z.enum(PROJECT_ICON_NAMES).nullish(),
      })
      .passthrough(),
    output: z.void(),
  },
  setCustomInstructions: {
    input: z
      .object({
        projectPath: z.string(),
        customInstructions: z.string().nullish(),
      })
      .passthrough(),
    output: z.void(),
  },
  setCodeWorkspaceSyncPath: {
    input: z
      .object({
        projectPath: z.string(),
        codeWorkspaceSyncPath: z.string().nullish(),
      })
      .passthrough(),
    output: z.void(),
  },
  mcp: {
    list: {
      input: z.object({ projectPath: z.string() }),
      output: MCPServerMapSchema,
    },
    add: {
      input: MCPAddParamsSchema,
      output: ResultSchema(z.void(), z.string()),
    },
    remove: {
      input: MCPRemoveParamsSchema,
      output: ResultSchema(z.void(), z.string()),
    },
    test: {
      input: MCPTestParamsSchema,
      output: MCPTestResultSchema,
    },
    setEnabled: {
      input: MCPSetEnabledParamsSchema,
      output: ResultSchema(z.void(), z.string()),
    },
    setToolAllowlist: {
      input: MCPSetToolAllowlistParamsSchema,
      output: ResultSchema(z.void(), z.string()),
    },
  },
  mcpOauth: {
    startDesktopFlow: {
      input: z
        .object({
          projectPath: z.string(),
          serverName: z.string(),
          pendingServer: MCPOAuthPendingServerSchema.optional(),
          flowId: z.string().optional(),
        })
        .strict(),
      output: ResultSchema(
        z.object({
          flowId: z.string(),
          authorizeUrl: z.string(),
          redirectUri: z.string(),
        }),
        z.string()
      ),
    },
    waitForDesktopFlow: {
      input: z
        .object({
          flowId: z.string(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
      output: ResultSchema(z.void(), z.string()),
    },
    cancelDesktopFlow: {
      input: z.object({ flowId: z.string() }).strict(),
      output: z.void(),
    },
    startServerFlow: {
      input: z
        .object({
          projectPath: z.string(),
          serverName: z.string(),
          pendingServer: MCPOAuthPendingServerSchema.optional(),
          flowId: z.string().optional(),
        })
        .strict(),
      output: ResultSchema(
        z.object({
          flowId: z.string(),
          authorizeUrl: z.string(),
          redirectUri: z.string(),
        }),
        z.string()
      ),
    },
    waitForServerFlow: {
      input: z
        .object({
          flowId: z.string(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
      output: ResultSchema(z.void(), z.string()),
    },
    cancelServerFlow: {
      input: z.object({ flowId: z.string() }).strict(),
      output: z.void(),
    },
    getAuthStatus: {
      input: z
        .object({
          projectPath: z.string(),
          serverName: z.string(),
        })
        .strict(),
      output: z.object({
        serverUrl: z.string().optional(),
        isLoggedIn: z.boolean(),
        hasRefreshToken: z.boolean(),
        scope: z.string().optional(),
        updatedAtMs: z.number().optional(),
        insufficientScopes: z.array(z.string()).optional(),
      }),
    },
    logout: {
      input: z
        .object({
          projectPath: z.string(),
          serverName: z.string(),
        })
        .strict(),
      output: ResultSchema(z.void(), z.string()),
    },
  },

  secrets: {
    get: {
      input: z.object({ projectPath: z.string() }),
      output: z.array(SecretSchema),
    },
    update: {
      input: z.object({
        projectPath: z.string(),
        secrets: z.array(SecretSchema),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  idleCompaction: {
    get: {
      input: z.object({ projectPath: z.string() }),
      output: z.object({ hours: z.number().nullable() }),
    },
    set: {
      input: z.object({
        projectPath: z.string(),
        hours: z.number().min(1).nullable(),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  idleCleanup: {
    get: {
      input: z.object({ projectPath: z.string() }),
      output: z.object({
        hours: z.number().nullable(),
        mode: z.enum(WORKTREE_CLEANUP_MODES),
      }),
    },
    set: {
      input: z.object({
        projectPath: z.string(),
        hours: z.number().int().min(1).max(MAX_IDLE_CLEANUP_HOURS).nullable(),
        mode: z.enum(WORKTREE_CLEANUP_MODES),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  subProjects: {
    assignWorkspace: {
      input: z.object({
        projectPath: z.string(),
        workspaceId: z.string(),
        subProjectPath: z.string().nullable(),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
};

/**
 * MCP server configuration.
 *
 * Global config lives in <xumHome>/mcp.jsonc, with optional repo overrides in <projectPath>/.xum/mcp.jsonc.
 */
export const mcp = {
  /** OpenAI structured settings of one workspace server (`openai/settings`). */
  settings: {
    read: {
      input: MCPSettingsReadInputSchema,
      /**
       * Per server name: null when the server has no `openai/settings` capability;
       * `{ notConnected: true }` when `ifConnected` found it not running.
       */
      output: z.record(
        z.string(),
        ResultSchema(
          z
            .union([MCPSettingsReadSnapshotSchema, z.object({ notConnected: z.literal(true) })])
            .nullable(),
          z.string()
        )
      ),
    },
    update: {
      input: MCPSettingsUpdateParamsSchema,
      /** The snapshot the server shows after the update (its schema can change). */
      output: ResultSchema(MCPSettingsReadSnapshotSchema, z.string()),
    },
    /** Run a layout tool action (a regular tool) and return its text result. */
    runTool: {
      input: MCPSettingsRunToolParamsSchema,
      output: ResultSchema(MCPSettingsRunToolResultSchema, z.string()),
    },
    /** Open a layout tool action's MCP App: call the tool and store its view record. */
    openApp: {
      input: MCPSettingsRunToolParamsSchema,
      output: ResultSchema(MCPSettingsOpenAppResultSchema, z.string()),
    },
  },
  list: {
    input: MCPListParamsSchema,
    output: MCPServerMapSchema,
  },
  add: {
    input: MCPAddGlobalParamsSchema,
    output: ResultSchema(z.void(), z.string()),
  },
  remove: {
    input: MCPRemoveGlobalParamsSchema,
    output: ResultSchema(z.void(), z.string()),
  },
  test: {
    input: MCPTestGlobalParamsSchema,
    output: MCPTestResultSchema,
  },
  /** Session-local lookup of a tool-call snapshot's `iconRef`; null when unknown or expired. */
  icon: {
    input: z.object({ iconRef: MCPIconRefSchema }),
    output: PngDataUrlSchema.nullable(),
  },
  /**
   * Bulk form of `icon` for a visible transcript: one answer per requested ref.
   * Lookup only, bounded by the renderer cache size so one call covers a screen.
   */
  icons: {
    input: z.object({
      iconRefs: z.array(MCPIconRefSchema).max(MCP_ICON_LIMITS.registryMaxEntries),
    }),
    output: z.record(MCPIconRefSchema, PngDataUrlSchema.nullable()),
  },
  setEnabled: {
    input: MCPSetEnabledGlobalParamsSchema,
    output: ResultSchema(z.void(), z.string()),
  },
  setToolAllowlist: {
    input: MCPSetToolAllowlistGlobalParamsSchema,
    output: ResultSchema(z.void(), z.string()),
  },
};

/**
 * Managed Agent Plugin installs (global scope only).
 *
 * Human-driven surfaces only (Settings + palette) — there is deliberately no
 * agent-facing installer tool in v1. All endpoints return Result values; the
 * backend service gates on the experiment flag.
 */
export const agentPlugins = {
  /** Temp shallow clone + validation of the staged tree; writes nothing permanent. */
  preview: {
    input: z.object({
      input: z.string(),
      ref: z.string().nullish(),
      subpath: z.string().nullish(),
      /** Absent: the first method that fits (see AgentPluginInstallMethodSchema). */
      method: AgentPluginInstallMethodSchema.nullish(),
    }),
    /** A plugin preview, or the entries of a Claude Code marketplace repository. */
    output: ResultSchema(AgentPluginSourcePreviewSchema, z.string()),
  },
  /**
   * The pinned skills CLI command for the "Skills CLI" method, for the user to run in a terminal
   * (Xum does not run it). The error branch is invalid input.
   */
  skillsCliCommand: {
    input: SkillsCliCommandInputSchema,
    output: ResultSchema(SkillsCliCommandSchema, z.string()),
  },
  /** Fetch the consented SHA, promote into ~/.mux/plugins, write the registry entry. */
  install: {
    input: z.object({
      source: AgentPluginGitSourceSchema,
      /** The preview's `method`: install refuses a clone that this method does not fit. */
      method: AgentPluginInstallMethodSchema,
      /** SHA from the preview the user consented to. */
      expectedSha: z.string(),
      /** `consentDigest` of that preview: install refuses other components (#6777). */
      expectedConsentDigest: z.string(),
      importedComponents: AgentPluginImportedComponentsSchema.optional(),
    }),
    output: ResultSchema(AgentPluginInstallEntrySchema, z.string()),
  },
  list: {
    input: z.void(),
    output: ResultSchema(z.array(AgentPluginListItemSchema), z.string()),
  },
  getComponents: {
    input: z.object({ name: z.string() }),
    output: ResultSchema(AgentPluginComponentsSchema, z.string()),
  },
  /** Codex-format hooks (hooks.json) of a managed plugin, with their trust review state. */
  getHooks: {
    input: z.object({ name: z.string() }),
    output: ResultSchema(AgentPluginHooksSchema, z.string()),
  },
  /** Trust, turn off, or clear (null) one hook; refused when `hash` is no longer current. */
  setHookTrust: {
    input: z.object({
      name: z.string(),
      key: z.string(),
      hash: z.string(),
      state: z.enum(["trusted", "disabled"]).nullable(),
      /** `getHooks().fileReview.digest`: required to trust while that review is shown. */
      fileReviewDigest: z.string().optional(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  setComponents: {
    input: z.object({
      name: z.string(),
      expectedLockedSha: z.string(),
      expectedContentHash: z.string(),
      expectedImportedComponents: AgentPluginImportedComponentsSchema.nullable(),
      importedComponents: AgentPluginImportedComponentsSchema,
    }),
    output: z.discriminatedUnion("success", [
      z.object({
        success: z.literal(true),
        data: AgentPluginInstallEntrySchema,
        cleanupWarning: z.string().optional(),
      }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  /** Settings → Plugins: the list and the pending sign-out record in one call (#6627). */
  listForSettings: {
    input: z.void(),
    output: z.object({
      list: ResultSchema(z.array(AgentPluginListItemSchema), z.string()),
      pendingSignOuts: AgentPluginPendingSignOutsSchema,
    }),
  },
  /** The pending sign-out record that keeps managed plugins closed (#6627). */
  pendingSignOuts: {
    input: z.void(),
    output: AgentPluginPendingSignOutsSchema,
  },
  /** Signs out of every plugin MCP server, then deletes a pending sign-out record (#6627). */
  signOutPluginServers: {
    input: z.void(),
    output: z.discriminatedUnion("success", [
      z.object({ success: z.literal(true) }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  /** Display path of the ACTIVE managed plugin container (config-derived root; never hardcode it in UI). */
  containerLocation: {
    input: z.void(),
    output: z.string(),
  },
  uninstall: {
    input: z.object({
      name: z.string(),
      /** Also delete ~/.mux/plugin-data/<instanceId> (default off — preserve data). */
      deletePluginData: z.boolean(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  /** git ls-remote per managed entry vs lockedSha; no fetch, no timers. */
  checkUpdates: {
    input: z.void(),
    output: ResultSchema(z.array(AgentPluginUpdateCheckSchema), z.string()),
  },
  /**
   * Temp clone of the pending update + capability comparison against the
   * installed tree; writes nothing. Drives the in-place re-consent panel.
   */
  previewUpdate: {
    input: z.object({ name: z.string() }),
    output: ResultSchema(AgentPluginUpdateReviewSchema, z.string()),
  },
  update: {
    input: z.object({
      name: z.string(),
      /**
       * Required when the update changes the capability surface: carries the
       * exact SHAs the user reviewed via previewUpdate. Without it, such an
       * update is refused.
       */
      consent: AgentPluginUpdateConsentSchema.nullish(),
    }),
    output: ResultSchema(AgentPluginInstallEntrySchema, z.string()),
  },
  /**
   * Component review of the installed tree (#6498): every imported skill or MCP server whose
   * current fingerprint the user has not reviewed, in the update review shape (fromSha = toSha).
   */
  previewComponentReview: {
    input: z.object({ name: z.string() }),
    output: ResultSchema(AgentPluginUpdateReviewSchema, z.string()),
  },
  /** Record consent for the reviewed components that still match the installed tree. */
  confirmComponentReview: {
    input: z.object({
      name: z.string(),
      expectedLockedSha: z.string(),
      reviewed: z.array(AgentPluginComponentRefSchema),
    }),
    output: ResultSchema(
      z.object({ entry: AgentPluginInstallEntrySchema, cleanupWarning: z.string().optional() }),
      z.string()
    ),
  },
};

/**
 * Secrets store.
 *
 * - When no projectPath is provided: global secrets
 * - When projectPath is provided: project-only secrets
 */
export const secrets = {
  get: {
    input: z.object({ projectPath: z.string().optional() }),
    output: z.array(SecretSchema),
  },
  /**
   * Read-only list of global secret keys injected into a project via `injectAll`.
   *
   * Project-owned keys are excluded because local/project secrets always win on collision.
   */
  getInjectedGlobals: {
    input: z.object({ projectPath: z.string() }).strict(),
    output: z.array(z.string()),
  },
  update: {
    input: z.object({
      projectPath: z.string().optional(),
      secrets: z.array(SecretSchema),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
};

// Re-export Coder schemas from dedicated file
export { coder } from "./coder";

// Workspace
const DebugLlmRequestSnapshotSchema = z
  .object({
    capturedAt: z.number(),
    workspaceId: z.string(),
    messageId: z.string().optional(),
    model: z.string(),
    providerName: z.string(),
    thinkingLevel: z.string(),
    mode: z.string().optional(),
    agentId: z.string().optional(),
    maxOutputTokens: z.number().optional(),
    systemMessage: z.string(),
    messages: z.array(z.unknown()),
    response: z
      .object({
        capturedAt: z.number(),
        metadata: StreamEndEventSchema.shape.metadata,
        parts: z.array(CompletedMessagePartSchema),
      })
      .strict()
      .optional(),
  })
  .strict();

const ArchiveLossyUntrackedFilesConfirmationSchema = z.object({
  kind: z.literal("confirm-lossy-untracked-files"),
  paths: z.array(z.string()),
  /** Sub-agents the archive cascades over whose snapshot archives would lose these paths. */
  subagents: z
    .array(z.object({ workspaceId: z.string(), title: z.string(), paths: z.array(z.string()) }))
    .optional(),
});

/** The descendants the user's archive stops first. Preflight only: an archive result has none. */
const runningSubagents = z
  .array(z.object({ workspaceId: z.string(), title: z.string() }))
  .optional();

const ArchivePreflightResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), runningSubagents }),
  ArchiveLossyUntrackedFilesConfirmationSchema.extend({ runningSubagents }),
]);

const ArchiveWorkspaceResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("archived") }),
  ArchiveLossyUntrackedFilesConfirmationSchema,
]);

/** Zero-based raw file range for downloads. Omitted for ordinary, size-capped previews. */
const downloadChunk = z.number().int().nonnegative().max(0x7fffffff).nullish();

/**
 * Artifacts tab (experiment: "artifacts"): files the agent writes to
 * $XUM_SCRATCH_DIR/artifacts. One bulk list call, then size-capped reads.
 */
export const artifacts = {
  list: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(ArtifactListingSchema, z.string()),
  },
  read: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
      downloadChunk,
      /** Lower read cap (clamped to the server's): larger files return too_large, no bytes. */
      maxBytes: z.number().int().positive().nullish(),
    }),
    output: ArtifactReadOutcomeSchema,
  },
  /** Runtime tooling probes (cached per workspace); never fails, null means unknown. */
  capabilities: {
    input: z.object({ workspaceId: z.string() }),
    output: ArtifactCapabilitiesSchema,
  },
  /** Pinned workspace files with their current size/mtime (live, no snapshots). */
  listPinned: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(PinnedArtifactFilesSchema, z.string()),
  },
  /**
   * Pin a file; `path` may be absolute. A relative `path` resolves from the checkout root, or
   * from the tool cwd (a sub-project dir) with `relativeTo: "tool-cwd"`, as file tools resolve
   * it. Returns the stored path: checkout-relative, or absolute for a file outside the checkout.
   */
  pinFile: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
      relativeTo: z.enum(["tool-cwd", "checkout"]).nullish(),
    }),
    output: ResultSchema(z.object({ path: z.string() }), z.string()),
  },
  unpinFile: {
    input: z.object({ workspaceId: z.string(), path: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  /** Read a pinned file (same shape and cap as `read`; `path` as `pinFile` returned it). */
  readPinned: {
    input: z.object({ workspaceId: z.string(), path: z.string(), downloadChunk }),
    output: ArtifactReadOutcomeSchema,
  },
  /** Shelf entries visible from this workspace: its project shelf, then the global shelf. */
  listShelf: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(ArtifactShelfListingSchema, z.string()),
  },
  /** Read one shelf entry (read-only; same shape and cap as `read`). */
  readShelf: {
    input: z.object({
      downloadChunk,
      workspaceId: z.string(),
      scope: ArtifactShelfScopeSchema,
      name: z.string(),
    }),
    output: ArtifactReadOutcomeSchema,
  },
  /** User pin: copy the artifact's current bytes to the project or global shelf. */
  pinToShelf: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
      scope: ArtifactShelfScopeSchema,
    }),
    output: ResultSchema(z.object({ name: z.string() }), z.string()),
  },
  unpinShelf: {
    input: z.object({
      workspaceId: z.string(),
      scope: ArtifactShelfScopeSchema,
      name: z.string(),
      /** pinnedAtMs from the listing: an entry pinned again since then is kept. */
      expectedPinnedAtMs: z.number(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  /**
   * A send the user clicked or confirmed in the Artifacts tab (window.xum.send or a canvas button). The
   * backend persists it, then delivers it as a user message at the next tool boundary (M5b).
   */
  sendInteraction: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
      text: z.string(),
      data: z.unknown().optional(),
    }),
    output: ResultSchema(z.object({ id: z.string() }), z.string()),
  },
  /** Persisted window.xum.state of an artifact (null when none). */
  getState: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
    }),
    output: ResultSchema(z.object({ state: z.unknown() }), z.string()),
  },
  setState: {
    input: z.object({
      workspaceId: z.string(),
      path: z.string(),
      state: z.unknown(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
};

/**
 * MCP Apps views in the Artifacts tab (mcp-apps experiment): the view resource plus the
 * host-only tool result, and tools/call and resources/read issued by a view.
 */
export const mcpApps = {
  getView: {
    input: McpAppViewRequestSchema,
    output: ResultSchema(McpAppViewSchema, z.string()),
  },
  /** Views of tool calls by their result records alone (tabs restored after a restart). */
  getViewRecords: {
    input: McpAppViewRecordsRequestSchema,
    output: ResultSchema(McpAppViewRecordsSchema, z.string()),
  },
  callTool: {
    input: McpAppToolCallRequestSchema,
    output: ResultSchema(McpAppToolCallResultSchema, z.string()),
  },
  /** resources/read issued by a view; returns the server's raw ReadResourceResult. */
  readResource: {
    input: McpAppResourceReadRequestSchema,
    output: ResultSchema(z.unknown(), z.string()),
  },
  approveViewDomains: {
    input: McpAppApproveDomainsRequestSchema,
    output: ResultSchema(
      z.object({ approvedDomains: z.array(z.string()), revision: z.number() }),
      z.string()
    ),
  },
  listViewDomains: { input: z.void(), output: z.array(McpAppViewDomainsSchema) },
  /**
   * Every project's approvals with the revision of this read, newer than every list committed
   * before it: the live follow of mounted views re-reads after each config change (#6181).
   */
  readViewDomains: {
    input: z.void(),
    output: z.object({ revision: z.number(), approvals: z.array(McpAppViewDomainsSchema) }),
  },
  /** Mounted views of the server in this renderer reload under the narrower policy. */
  revokeViewDomains: {
    input: McpAppViewDomainsSchema.pick({ projectPath: true, serverName: true }),
    output: z.object({ revision: z.number() }),
  },
  /** ui/update-model-context of a view; used by the workspace's next requests. */
  updateModelContext: {
    input: McpAppModelContextRequestSchema,
    output: ResultSchema(z.object({}), z.string()),
  },
  /** window.openai.setWidgetState of a view; kept in its result record (#6178). */
  setWidgetState: {
    input: McpAppWidgetStateRequestSchema,
    output: ResultSchema(z.object({}), z.string()),
  },
  /** Entry points of the servers enabled in the workspace (starts them like prompt discovery). */
  listEntrypoints: {
    input: z.object({ workspaceId: z.string().min(1) }),
    output: z.array(McpAppEntrypointSchema),
  },
  /** Ticks when a server of the workspace sends tools/list_changed: re-list entry points. */
  onEntrypointsChanged: {
    input: z.object({ workspaceId: z.string().min(1) }),
    output: eventIterator(z.void()),
  },
  /** Call an entry point's tool with `{}` and store its view record (no chat row). */
  openEntrypoint: {
    input: McpAppOpenEntrypointRequestSchema,
    output: ResultSchema(McpAppEntrypointSchema, z.string()),
  },
};

/**
 * Memory curation routes (Memory tab + Settings → Memory; experiment:
 * "memory"). workspaceId is optional: when present, the router resolves that
 * workspace's runtime + checkout cwd to map virtual /memories paths onto
 * physical scope roots; when absent (Settings → Memory manages global files
 * without any workspace), only the global scope is reachable — project and
 * workspace paths fail with a recoverable error. Routes reject with
 * BAD_REQUEST while the experiment is disabled.
 */
export const memory = {
  /** Bulk list across all three scopes in one call (includes pin state). */
  list: {
    input: z.object({ workspaceId: z.string().nullish() }),
    output: ResultSchema(z.object({ files: z.array(MemoryFileInfoSchema) }), z.string()),
  },
  read: {
    input: z.object({ workspaceId: z.string().nullish(), path: z.string() }),
    output: ResultSchema(z.object({ content: z.string(), sha256: z.string() }), z.string()),
  },
  /** Whole-file save; expectedSha256 null means "create new file". */
  save: {
    input: z.object({
      workspaceId: z.string().nullish(),
      path: z.string(),
      content: z.string(),
      expectedSha256: z.string().nullable(),
    }),
    output: ResultSchema(z.object({ sha256: z.string() }), MemorySaveErrorSchema),
  },
  delete: {
    input: z.object({ workspaceId: z.string().nullish(), path: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  setPinned: {
    input: z.object({ workspaceId: z.string().nullish(), path: z.string(), pinned: z.boolean() }),
    output: ResultSchema(z.void(), z.string()),
  },
  /** Live change events from agent tool calls and UI edits (all scopes). */
  onChange: {
    input: z.object({ workspaceId: z.string().nullish() }),
    output: eventIterator(MemoryChangeEventSchema),
  },
  /** Latest consolidation ("dream") coverage records for the Memory tab. */
  consolidationStatus: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(MemoryConsolidationStatusSchema, z.string()),
  },
  /** Manual consolidation run (/dream, Memory tab button); bypasses debounce. */
  consolidate: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(MemoryConsolidationRecordSchema, z.string()),
  },
};

/**
 * Programmatic workspace tag keys must be non-blank. Enforced at the schema
 * boundary so callers get a structured validation error instead of the
 * service-level assert surfacing as an opaque INTERNAL_SERVER_ERROR.
 */
const WorkspaceTagKeySchema = z.string().regex(/\S/, "Workspace tag keys must be non-empty");

/** A `workspace.history.tail` row. `text` is null when the static view cannot draw the row. */
export const WorkspaceViewTailRowSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant", "other"]),
  text: z.string().nullable(),
  timestamp: z.number().nullable(),
  /** The meta row's model label and provider icon, formatted by the server. */
  model: z
    .object({ label: z.string(), provider: z.string(), via: z.string().nullable() })
    .nullable(),
  /** The row's element tree (a StaticNode), or null. The page runs validateStaticTree on it. */
  tree: z.unknown().nullable(),
});

export const WorkspaceViewTailSchema = z.object({
  title: z.string(),
  project: z.string(),
  rows: z.array(WorkspaceViewTailRowSchema),
});
export type WorkspaceViewTail = z.infer<typeof WorkspaceViewTailSchema>;
export type WorkspaceViewTailRow = z.infer<typeof WorkspaceViewTailRowSchema>;

export const workspace = {
  list: {
    input: z
      .object({
        /** When true, only return archived workspaces. Default returns only non-archived. */
        archived: z.boolean().optional(),
      })
      .optional(),
    output: z.array(FrontendWorkspaceMetadataSchema),
  },
  /**
   * Every known workspace id (active, archived, sub-agent, multi-project, legacy aliases) for the
   * renderer's orphaned localStorage GC. Fails instead of returning a partial set.
   */
  listKnownIdsForStorageGc: {
    input: z.void(),
    output: z.object({ workspaceIds: z.array(z.string()) }),
  },
  create: {
    input: z.object({
      projectPath: z.string(),
      /**
       * Workspace branch name. When omitted, the backend picks a free random
       * Docker-style name such as "calm-otters-sing" (as /new does).
       */
      branchName: z.string().optional(),
      /** Trunk branch to fork from - only required for worktree/SSH runtimes, ignored for local */
      trunkBranch: z.string().optional(),
      /** Human-readable title (e.g., "Fix plan mode over SSH") - optional for backwards compat */
      title: z.string().optional(),
      runtimeConfig: RuntimeConfigSchema.optional(),
      /** Sub-project path to use for cwd and AGENTS.md context (optional). */
      subProjectPath: z.string().optional(),
      /**
       * When true, mark the workspace with `pendingAutoTitle` so the first user
       * message triggers an LLM-generated title (mirrors the /fork flow).
       */
      pendingAutoTitle: z.boolean().optional(),
      /**
       * Programmatic key/value tags persisted atomically with creation (not
       * rendered in the UI). Used by orchestration callers for stable identity.
       */
      tags: z.record(WorkspaceTagKeySchema, z.string()).optional(),
      /**
       * Name the workspace in the backend after it is announced, so creation does not wait for
       * the naming model: it opens under a random name, gets the generated title when it arrives,
       * and its git branch is renamed before the init hook runs (the directory and workspace
       * name stay). Worktree runtime only; omit `branchName` and `title`.
       */
      nameGeneration: z
        .object({
          /** The message to name the workspace after. */
          message: z.string(),
          /** Caller fallback models, as for nameGeneration.generate. */
          candidates: z.array(z.string()),
          /**
           * The creation form's nameGeneration.generate request for this message, running or
           * finished: its result names the workspace instead of a second model call.
           */
          draftNamingId: z.string().optional(),
        })
        .optional(),
    }),
    output: z.discriminatedUnion("success", [
      z.object({ success: z.literal(true), metadata: FrontendWorkspaceMetadataSchema }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  createScratch: {
    input: z.object({
      title: z.string().optional(),
    }),
    output: z.discriminatedUnion("success", [
      z.object({ success: z.literal(true), metadata: FrontendWorkspaceMetadataSchema }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  createMultiProject: {
    input: z.object({
      projects: z
        .array(ProjectRefSchema)
        .min(2, "createMultiProject requires at least two projects"),
      branchName: z.string(),
      trunkBranch: z.string().optional(),
      title: z.string().optional(),
      runtimeConfig: RuntimeConfigSchema.optional(),
    }),
    output: FrontendWorkspaceMetadataSchema,
  },
  remove: {
    input: z.object({
      workspaceId: z.string(),
      options: z
        .object({
          force: z.boolean().optional(),
          acknowledgedDescendantIds: z.array(z.string()).optional(),
          // A separate user confirmation; force alone never accepts unknown activity.
          acknowledgedUnknownProcessRecords: z.array(z.string()).optional(),
        })
        .optional(),
    }),
    output: WorkspaceRemoveResultSchema,
  },
  rename: {
    input: z.object({ workspaceId: z.string(), newName: z.string() }),
    output: ResultSchema(z.object({ newWorkspaceId: z.string() }), z.string()),
  },
  updateTitle: {
    input: z.object({ workspaceId: z.string(), title: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  setPinned: {
    input: z.object({ workspaceId: z.string(), pinned: z.boolean() }),
    output: ResultSchema(z.void(), z.string()),
  },
  /** Keep a delegated workspace whose setup was interrupted (#4983): clears its flag. */
  keepInterruptedDelegatedWorkspace: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  reorderPinned: {
    /**
     * Full desired pinned order for one project bucket. The server derives the
     * bucket from the first known id (so clients never need internal bucket
     * keys like the multi-project one), drops stale/unpinned ids, and appends
     * currently-pinned ids omitted from the input, absorbing concurrent
     * pin/unpin from other clients.
     */
    input: z.object({ workspaceIds: z.array(z.string()) }),
    output: ResultSchema(z.void(), z.string()),
  },
  updateTags: {
    /** Merge tag updates into a workspace; a null value deletes that key. */
    input: z.object({
      workspaceId: z.string(),
      tags: z
        .record(WorkspaceTagKeySchema, z.string().nullable())
        .refine((tags) => Object.keys(tags).length > 0, {
          message: "updateTags requires at least one tag update",
        }),
    }),
    output: ResultSchema(z.object({ tags: z.record(z.string(), z.string()) }), z.string()),
  },
  regenerateTitle: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.object({ title: z.string() }), z.string()),
  },
  timeline: {
    list: {
      input: TimelineListInputSchema.extend({ workspaceId: z.string() }),
      output: TimelinePageSchema,
    },
    subscribe: {
      input: z.object({ workspaceId: z.string() }).strict(),
      output: eventIterator(TimelineSubscriptionEventSchema),
    },
    preview: {
      input: TimelinePreviewInputSchema.extend({ workspaceId: z.string() }),
      output: TimelinePreviewSchema.nullable(),
    },
  },
  heartbeat: {
    get: {
      input: z.object({ workspaceId: z.string() }),
      output: WorkspaceHeartbeatSettingsSchema.nullable(),
    },
    set: {
      input: WorkspaceHeartbeatSettingsSchema.extend({
        workspaceId: z.string(),
        // Absent preserves the saved interval; null clears it so the workspace follows the
        // global default interval again (#5692).
        intervalMs: z
          .number()
          .int()
          .min(HEARTBEAT_MIN_INTERVAL_MS)
          .max(HEARTBEAT_MAX_INTERVAL_MS)
          .nullish(),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
    // Milliseconds until the next heartbeat slot opens; null while the scheduler does not track
    // the workspace (see HeartbeatService.getMsUntilNextHeartbeat).
    next: {
      // Not blank: the service asserts on it, and client input must fail validation instead.
      input: z.object({
        workspaceId: z.string().refine((id) => id.trim().length > 0, "workspaceId is blank"),
      }),
      output: z.number().nullable(),
    },
  },
  goalDefaults: {
    // Per-workspace override of the global `goalDefaults` block. `get`
    // returns `null` when no override is set (i.e., this workspace uses
    // the global default). `set` accepts a sparse override; passing
    // `null` for any field clears that override; passing all-null clears
    // the whole record.
    get: {
      input: z.object({ workspaceId: z.string() }),
      output: WorkspaceGoalDefaultsOverrideSchema.nullable(),
    },
    set: {
      input: WorkspaceGoalDefaultsOverrideSchema.extend({
        workspaceId: z.string(),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  updateAgentAISettings: {
    input: z.object({
      workspaceId: z.string(),
      agentId: AgentIdSchema,
      aiSettings: WorkspaceAgentAISettingsSchema,
      persistSelectedAgentId: z.boolean().nullish(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  updateModeAISettings: {
    input: z.object({
      workspaceId: z.string(),
      mode: UIModeSchema,
      aiSettings: WorkspaceAISettingsSchema,
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  // Mid-turn thinking change: request that the active turn's NEXT model step
  // uses this level. `accepted: false` (success) = no turn active — persisted
  // settings already cover the next turn. `accepted: true` = the level applies
  // to the current turn's next step if one occurs (expires silently otherwise).
  setActiveTurnThinkingLevel: {
    input: z.object({
      workspaceId: z.string(),
      thinkingLevel: ThinkingLevelSchema,
    }),
    output: ResultSchema(z.object({ accepted: z.boolean() }), z.string()),
  },
  // OpenAI speed changes apply to the next model step of the active turn, like thinking.
  setActiveTurnServiceTier: {
    input: z.object({
      workspaceId: z.string(),
      serviceTier: ServiceTierSchema,
    }),
    output: ResultSchema(z.object({ accepted: z.boolean() }), z.string()),
  },
  preflightArchive: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(ArchivePreflightResultSchema, z.string()),
  },
  archive: {
    input: z.object({
      workspaceId: z.string(),
      acknowledgedUntrackedPaths: z.array(z.string()).nullish(),
      acknowledgedUnknownProcessRecords: z.array(z.string()).optional(),
      /** Per sub-agent workspace ID: the untracked paths the user confirmed losing. */
      acknowledgedSubagentUntrackedPaths: z.record(z.string(), z.array(z.string())).optional(),
    }),
    output: z.discriminatedUnion("success", [
      z.object({ success: z.literal(true), data: ArchiveWorkspaceResultSchema }),
      z.object({
        success: z.literal(false),
        error: z.string(),
        backgroundProcesses: z.array(WorkspaceBackgroundProcessBlockerSchema).optional(),
      }),
    ]),
  },
  unarchive: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  deleteWorktree: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  runCleanup: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(
      z.object({ ran: z.boolean(), skipped: z.boolean().optional() }),
      z.string()
    ),
  },
  getStorageStatuses: {
    input: z.object({ workspaceIds: z.array(z.string()) }),
    output: z.record(z.string(), WorkspaceStorageInfoSchema),
  },
  stopRuntime: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  getRuntimeStatuses: {
    input: z.object({ workspaceIds: z.array(z.string()) }),
    output: z.record(z.string(), z.enum(["running", "stopped", "unknown", "unsupported"])),
  },
  getProjectGitStatuses: {
    input: z.object({
      workspaceId: z.string(),
      baseRef: z.string().nullish(),
    }),
    output: z.array(ProjectGitStatusResultSchema),
  },
  archiveMergedInProject: {
    input: z.object({ projectPath: z.string() }),
    output: ResultSchema(
      z.object({
        archivedWorkspaceIds: z.array(z.string()),
        skippedWorkspaceIds: z.array(z.string()),
        errors: z.array(
          z.object({
            workspaceId: z.string(),
            error: z.string(),
          })
        ),
      }),
      z.string()
    ),
  },
  fork: {
    input: z.object({
      sourceWorkspaceId: z.string(),
      newName: z.string().optional(),
      sourceMessageId: z.string().optional(),
      pendingAutoTitle: z.boolean().optional(),
    }),
    output: z.discriminatedUnion("success", [
      z.object({
        success: z.literal(true),
        metadata: FrontendWorkspaceMetadataSchema,
        projectPath: z.string(),
      }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  /** Start an ephemeral `/side` chat forked from a workspace (see WorkspaceService.createSideChat). */
  createSideChat: {
    input: z.object({ parentWorkspaceId: z.string() }),
    output: z.discriminatedUnion("success", [
      z.object({ success: z.literal(true), metadata: FrontendWorkspaceMetadataSchema }),
      z.object({ success: z.literal(false), error: z.string() }),
    ]),
  },
  stageAttachment: {
    input: z.object({
      workspaceId: z.string(),
      filename: z.string(),
      mediaType: z.string().nullish(),
      sizeBytes: z.number().int().nonnegative().max(MAX_STAGED_ATTACHMENT_SIZE_BYTES),
      // The file is either inline or an upload made with uploadAttachmentChunk.
      dataBase64: z.string().max(MAX_INLINE_STAGED_ATTACHMENT_BASE64_CHARS).nullish(),
      uploadId: z.string().uuid().nullish(),
    }),
    output: ResultSchema(
      z.object({
        filename: z.string(),
        mediaType: z.string(),
        sizeBytes: z.number().int().nonnegative(),
        stagedPath: z.string(),
      }),
      z.string()
    ),
  },
  /**
   * Upload a file too large for one stageAttachment call. The first chunk has no uploadId; the
   * reply's id goes with the later ones. No workspace: New chat uploads before it creates one.
   */
  uploadAttachmentChunk: {
    input: z.object({
      uploadId: z.string().uuid().nullish(),
      offset: z.number().int().nonnegative().max(MAX_STAGED_ATTACHMENT_SIZE_BYTES),
      dataBase64: z.string().max(STAGED_ATTACHMENT_CHUNK_BASE64_CHARS),
    }),
    output: ResultSchema(z.object({ uploadId: z.string() }), z.string()),
  },
  downloadStagedAttachment: {
    input: z.object({
      workspaceId: z.string(),
      stagedPath: z.string(),
    }),
    output: eventIterator(
      z.discriminatedUnion("type", [
        z.object({
          type: z.literal("start"),
          filename: z.string(),
          mediaType: z.string(),
          sizeBytes: z.number().int().nonnegative(),
        }),
        z.object({ type: z.literal("chunk"), dataBase64: z.string() }),
        z.object({ type: z.literal("error"), error: z.string() }),
      ])
    ),
  },
  sendMessage: {
    input: z.object({
      workspaceId: z.string(),
      message: z.string(),
      options: SendMessageOptionsSchema.extend({
        fileParts: z.array(FilePartSchema).optional(),
        // The file parts are the attachments the draft holds for this `sendId`, so they are not
        // uploaded again. Only for a server whose beginSend answered `takesDraftFileParts`: an
        // older one would drop this field and send the message without its files.
        draftFileParts: z.boolean().optional(),
      }).refine(hasExactlyOneEditFence, {
        message: EDIT_FENCE_REQUIRED_MESSAGE,
        path: ["historyEditPrecondition"],
      }),
    }),
    output: ResultSchema(z.object({}), SendMessageErrorSchema),
  },
  answerAskUserQuestion: {
    input: z
      .object({
        workspaceId: z.string(),
        toolCallId: z.string(),
        answers: z.record(z.string(), z.string()),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  /**
   * Answers the sandbox approval card of one bash call: approved runs that one call outside the
   * sandbox. Only the user calls it; sandboxed commands do not get the server token.
   */
  answerSandboxApproval: {
    input: z
      .object({
        workspaceId: z.string(),
        toolCallId: z.string(),
        approved: z.boolean(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  answerDelegatedToolCall: {
    input: z
      .object({
        workspaceId: z.string(),
        toolCallId: z.string(),
        result: z.unknown(),
      })
      .strict(),
    output: ResultSchema(z.void(), z.string()),
  },
  resumeStream: {
    input: z.object({
      workspaceId: z.string(),
      options: SendMessageOptionsSchema,
    }),
    output: ResultSchema(
      z.object({
        started: z.boolean(),
      }),
      SendMessageErrorSchema
    ),
  },
  setAutoRetryEnabled: {
    input: z.object({
      workspaceId: z.string(),
      enabled: z.boolean(),
      // Runtime-only toggle for temporary retry flows (do not mutate persisted preference).
      persist: z.boolean().nullish(),
    }),
    output: ResultSchema(
      z.object({
        previousEnabled: z.boolean(),
        enabled: z.boolean(),
      }),
      z.string()
    ),
  },
  // Recipient opt-in for cross-tree discovery/messaging. The caller only says on/off; the
  // backend mints and owns the generation (see WorkspaceMetadata.unrelatedWorkspaceConsent).
  setUnrelatedWorkspaceConsent: {
    input: z.object({
      workspaceId: z.string(),
      enabled: z.boolean(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  // User-only messaging tag for a root chat (see WorkspaceMetadata.messagingTag). There is
  // deliberately no UI for it: users set it through the API (e.g. `xum api workspace
  // set-messaging-tag`), and no agent tool may set a tag. `tag: null` (or empty) clears it.
  setMessagingTag: {
    input: z.object({
      workspaceId: z.string(),
      tag: z.string().nullable(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  // Recipient-side delivery preference for agent messages that arrive while this workspace is
  // busy (see WorkspaceMetadata.agentMessageDispatchMode).
  setAgentMessageDispatchMode: {
    input: z.object({
      workspaceId: z.string(),
      mode: AgentMessageDispatchModeSchema,
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  interruptStream: {
    input: z.object({
      workspaceId: z.string(),
      options: z
        .object({
          soft: z.boolean().optional(),
          abandonPartial: z.boolean().optional(),
          sendQueuedImmediately: z.boolean().optional(),
          // User Stop only: owed bash-monitor attention is dismissed instead of waking the
          // agent on the output it just stopped around.
          retireBashMonitorAttention: z.boolean().optional(),
          // Persist the auto-retry opt-out inside the Stop, after attention retirement is
          // reserved and before the Stop is acknowledged.
          disableAutoRetry: z.boolean().optional(),
        })
        .optional(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  clearQueue: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  /**
   * Re-send a held input (see HeldInputsChangedEventSchema) as a new manual send. It stays held
   * unless the send is accepted; the error explains why it was not.
   */
  sendHeldInput: {
    input: z.object({
      workspaceId: z.string(),
      heldInputId: z.string(),
      /** ACP /send-held only: re-send as this prompt instead of the one it was queued as. */
      acpCorrelation: AcpPromptCorrelationSchema.optional(),
    }),
    output: ResultSchema(z.void(), SendMessageErrorSchema),
  },
  /**
   * Idempotent sends: what the receiver knows about send ids (see WorkspaceService.getSendStatus).
   * `receiverId` is the process the sends went to (from an earlier answer); omitted or ours, an id
   * held nowhere is "not-accepted" and later refused; another process's is "unknown". An empty
   * list only returns this process's receiverId.
   */
  getSendStatus: {
    input: z
      .object({
        workspaceId: z.string(),
        sendIds: z.array(SendIdLookupSchema).max(100),
        receiverId: z.string().min(1).optional(),
      })
      .strict(),
    // A list, not a record: every valid id (even "__proto__") survives output validation.
    output: ResultSchema(
      z.object({
        receiverId: z.string(),
        statuses: z.array(
          z.object({
            sendId: SendIdLookupSchema,
            status: z.enum(["accepted", "pending", "not-accepted", "unknown"]),
          })
        ),
      }),
      z.string()
    ),
  },
  /** Drop a held input without sending it. */
  discardHeldInput: {
    input: z.object({ workspaceId: z.string(), heldInputId: z.string() }),
    output: ResultSchema(z.void(), z.string()),
  },
  setQueuedMessageDispatchMode: {
    input: z.object({
      workspaceId: z.string(),
      queueDispatchMode: z.enum(["tool-end", "turn-end"]),
    }),
    output: ResultSchema(z.boolean(), z.string()),
  },
  truncateHistory: {
    input: z.object({
      workspaceId: z.string(),
      percentage: z.number().optional(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  resetContext: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.enum(["reset", "noop"]), z.string()),
  },
  /**
   * Native plan review (history-backed). Every mutation returns the fresh projection; the UI
   * never composes `<mux_plan_review>` envelopes itself.
   */
  planReview: {
    getState: {
      input: z.object({ workspaceId: z.string() }),
      output: ResultSchema(PlanReviewStateSchema, PlanReviewErrorSchema),
    },
    ensureSnapshot: {
      input: z.object({
        workspaceId: z.string(),
        /** Bind the snapshot to a `propose_plan` call when snapshotting on behalf of its card. */
        proposalToolCallId: z.string().min(1).nullish(),
      }),
      output: ResultSchema(
        z.object({
          snapshotId: z.string(),
          contentHash: z.string(),
          created: z.boolean(),
          state: PlanReviewStateSchema,
        }),
        PlanReviewErrorSchema
      ),
    },
    setThreadResolved: {
      input: z.object({
        workspaceId: z.string(),
        threadId: z.string().min(1),
        resolved: z.boolean(),
      }),
      output: ResultSchema(PlanReviewStateSchema, PlanReviewErrorSchema),
    },
    submitFeedback: {
      input: z.object({
        workspaceId: z.string(),
        snapshotId: z.string().min(1),
        // Bounded at the boundary: unresolved feedback is re-rendered into every plan turn's
        // system prompt and persisted as one history row, so sizes are product limits, not
        // storage details (see src/constants/planReview.ts).
        summary: z.string().max(PLAN_REVIEW_MAX_SUMMARY_CHARS).nullish(),
        comments: z
          .array(
            z.object({
              anchor: PlanReviewAnchorSchema,
              quote: z.string().max(PLAN_REVIEW_MAX_QUOTE_CHARS),
              body: z.string().min(1).max(PLAN_REVIEW_MAX_BODY_CHARS),
            })
          )
          .max(PLAN_REVIEW_MAX_COMMENTS_PER_FEEDBACK),
        replies: z
          .array(
            z.object({
              threadId: z.string().min(1),
              body: z.string().min(1).max(PLAN_REVIEW_MAX_BODY_CHARS),
            })
          )
          .max(PLAN_REVIEW_MAX_REPLIES_PER_FEEDBACK),
        /**
         * Agent/model/thinking for the resulting user turn, as the plan card's Implement sends
         * them. Edit semantics are excluded: an edit truncates history before the row persists,
         * which could delete the very snapshot/thread the feedback references.
         */
        options: SendMessageOptionsSchema.omit({
          editMessageId: true,
          historyEditPrecondition: true,
          unfencedEdit: true,
        }),
      }),
      output: ResultSchema(
        z.object({
          feedbackId: z.string(),
          // null when the feedback was sent but refreshing review state afterwards failed: the
          // mutation is committed, so callers must not retry it; refresh via getState instead.
          state: PlanReviewStateSchema.nullable(),
        }),
        PlanReviewErrorSchema
      ),
    },
  },
  replaceChatHistory: {
    input: z.object({
      workspaceId: z.string(),
      summaryMessage: MuxMessageSchema,
      /**
       * Replace strategy.
       * - destructive (default): clear history, then append summary
       * - append-compaction-boundary: keep history and append summary as durable boundary
       */
      mode: z.enum(["destructive", "append-compaction-boundary"]).nullish(),
      /** When true, delete the plan file (new + legacy paths) and clear plan tracking state. */
      deletePlanFile: z.boolean().optional(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  getDevcontainerInfo: {
    input: z.object({ workspaceId: z.string() }),
    output: z
      .object({
        containerName: z.string(),
        containerWorkspacePath: z.string(),
        hostWorkspacePath: z.string(),
      })
      .nullable(),
  },
  getInfo: {
    input: z.object({ workspaceId: z.string() }),
    output: FrontendWorkspaceMetadataSchema.nullable(),
  },
  getLastLlmRequest: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(DebugLlmRequestSnapshotSchema.nullable(), z.string()),
  },
  getFullReplay: {
    input: z.object({ workspaceId: z.string() }),
    output: z.array(WorkspaceChatMessageSchema),
  },
  history: {
    loadMore: {
      input: z.object({
        workspaceId: z.string(),
        cursor: z
          .object({
            beforeHistorySequence: z.number(),
            beforeMessageId: z.string().nullish(),
          })
          .nullish(),
        // The client holds a replay window (#4961): bounded pages inside the active epoch.
        windowed: z.boolean().optional(),
        // As in onChat, for the page's rows.
        detail: ChatEventDetailSchema.optional(),
        recentSteps: z.boolean().optional(),
      }),
      output: z.object({
        messages: z.array(WorkspaceChatMessageSchema),
        nextCursor: z
          .object({
            beforeHistorySequence: z.number(),
            beforeMessageId: z.string().nullish(),
          })
          .nullable(),
        hasOlder: z.boolean(),
        // Windowed requests only: the rows before the cursor cannot be paged; do a full replay.
        notPageable: z.boolean().optional(),
        // Bash-only: the side-log records of the page's rows, for its bash cards' attachments.
        bridgeCalls: z.array(BridgeCallRecordSchema).optional(),
      }),
    },
    /**
     * The whole parts behind those that onChat sent with `trimmed: true`, all of one row: a tool
     * part by its call id, a file part by its index in the row. In the order asked, null for a part
     * that is gone.
     */
    getParts: {
      input: z.object({
        workspaceId: z.string(),
        messageId: z.string(),
        parts: z
          .array(
            z.union([
              z.object({ toolCallId: z.string() }),
              z.object({ index: z.number().int().nonnegative() }),
            ])
          )
          .max(1000),
      }),
      output: z.array(z.unknown()),
    },
    /**
     * The page of one row's parts that ends with `throughToolCallId`, where `recentSteps` cut the
     * row (its `earlier`), with large payloads trimmed; null when that call is gone.
     */
    earlierParts: {
      input: z.object({
        workspaceId: z.string(),
        messageId: z.string(),
        throughToolCallId: z.string(),
      }),
      output: z.object({ parts: z.array(z.unknown()), earlier: z.unknown().optional() }).nullable(),
    },
    /**
     * `historyEditPrecondition` for an edit of this message as history stands now, for a client
     * whose rows were trimmed and cannot be hashed. The client checks that it holds the same rows.
     */
    editFence: {
      input: z.object({ workspaceId: z.string(), editMessageId: z.string() }),
      output: ResultSchema(HistoryEditPreconditionSchema.nullable(), z.string()),
    },
    /** The static first view's newest rows (T3 #5971): fixed server caps, null = no view. */
    tail: {
      input: z.object({ workspaceId: z.string().trim().min(1) }),
      output: WorkspaceViewTailSchema.nullable(),
    },
    /** Searches full history, including prompts before the replay boundary. */
    lastUserPrompt: {
      input: z.object({ workspaceId: z.string() }),
      output: z
        .object({
          text: z.string(),
          messageId: z.string(),
        })
        .nullable(),
    },
  },
  /**
   * Load an archived subagent transcript (chat.jsonl + optional partial.json) from this workspace's
   * session dir.
   */
  getSubagentTranscript: {
    input: z.object({
      /** Workspace that owns the transcript artifact index (usually the current workspace). */
      workspaceId: z.string().optional(),
      /** Child task/workspace id whose transcript should be loaded. */
      taskId: z.string(),
    }),
    output: z.object({
      messages: z.array(MuxMessageSchema),
      /** Task-level model string used when running the sub-agent (optional for legacy entries). */
      model: z.string().optional(),
      /** Task-level thinking/reasoning level used when running the sub-agent (optional for legacy entries). */
      thinkingLevel: ThinkingLevelSchema.optional(),
    }),
  },
  executeBash: {
    input: z.object({
      workspaceId: z.string(),
      script: z.string(),
      // Optional argv mode. When provided, backend executes command+args directly where possible
      // (without shell interpolation) and falls back to shell-quoted argv for remote runtimes.
      command: z.string().nullish(),
      args: z.array(z.string()).nullish(),
      options: z
        .object({
          timeout_secs: z.number().nullish(),
          // Multi-project script mode defaults to the shared container root; repo-context UI
          // callers opt into repo-root execution and can point it at the project that owns a
          // referenced workspace-relative path when they need git/file-path context.
          cwdMode: z.enum(["default", "repo-root"]).nullish(),
          repoRootProjectPath: z.string().nullish(),
        })
        .nullish(),
    }),
    output: ResultSchema(BashToolResultSchema, z.string()),
  },
  getFileCompletions: {
    input: z
      .object({
        workspaceId: z.string(),
        query: z.string(),
        limit: z.number().int().positive().max(50).optional(),
      })
      .strict(),
    output: z.object({ paths: z.array(z.string()) }),
  },
  // Subscriptions
  onChat: {
    input: z.object({
      workspaceId: z.string(),
      mode: OnChatModeSchema.optional(),
      // One-shot migration hint: legacy renderer localStorage opt-out value.
      // Used only when backend auto-retry preference file is missing.
      legacyAutoRetryEnabled: z.boolean().optional(),
      // The client can unpack `message-batch` events, so the server may group replayed history
      // rows (#4868). Servers without this field strip it (the input object is not strict) and
      // send single rows; clients that do not send it (ACP, VS Code, tests, older renderers)
      // always get single rows.
      batchReplay: z.boolean().optional(),
      // The client can hold a window of the newest rows, so a full replay may send only those
      // (#4961); `hasOlderHistory` on caught-up then says whether older rows exist. Clients that
      // do not send it get the whole active epoch, as before.
      replayWindow: z.boolean().optional(),
      // For a client on a slow link (chatEventDetail.ts). Servers without it send whole events.
      detail: ChatEventDetailSchema.optional(),
      // Only the newest steps of the replay and of a finished turn (chatRecentSteps.ts): a row that
      // was cut has `earlier`, for history.earlierParts. A flag rather than another `detail`, which
      // servers without it would refuse.
      recentSteps: z.boolean().optional(),
    }),
    output: eventIterator(OnChatEventSchema), // Stream event (with onChat-only batches)
  },
  /**
   * What each of these chats waits for, for a client that lists many of them: one `replay` per
   * chat with the events of a full onChat replay at `waits` detail, as each is read. Unlike onChat
   * it only reads: it schedules no startup recovery. Ends after the last chat.
   */
  readWaits: {
    input: z.object({
      workspaceIds: z.array(z.string().min(1)).max(1000),
      // The replays that onChat sends at `trimmed` detail with `recentSteps` instead, for a client
      // that keeps them to open a chat on. An answer that is one says so: older servers send waits.
      recentSteps: z.boolean().optional(),
    }),
    output: eventIterator(
      z.union([
        z.object({
          type: z.literal("replay"),
          workspaceId: z.string(),
          events: z.array(OnChatEventSchema),
          recentSteps: z.literal(true).optional(),
        }),
        HeartbeatEventSchema,
      ])
    ),
  },
  onMetadata: {
    // `archived` selects the snapshot list exactly like `workspace.list`.
    input: z.object({ archived: z.boolean().optional() }).optional(),
    // The first event is a snapshot built after the listener attached, so changes made before or
    // while it is built are either in it or follow it as updates (#5189).
    output: eventIterator(
      z.union([
        z.object({
          type: z.literal("snapshot"),
          workspaces: z.array(FrontendWorkspaceMetadataSchema),
        }),
        z.object({
          workspaceId: z.string(),
          metadata: FrontendWorkspaceMetadataSchema.nullable(),
        }),
      ])
    ),
  },
  activity: {
    list: {
      input: z.void(),
      // null signals a backend read failure; {} is a legitimate all-idle result.
      output: z.record(z.string(), WorkspaceActivitySnapshotSchema).nullable(),
    },
    subscribe: {
      input: z.void(),
      output: eventIterator(
        z.discriminatedUnion("type", [
          z.object({
            type: z.literal("activity"),
            workspaceId: z.string(),
            activity: WorkspaceActivitySnapshotSchema.nullable(),
          }),
          // A write changed this workspace's session usage (its ledger or a running stream's).
          z.object({
            type: z.literal("usage-changed"),
            workspaceId: z.string(),
          }),
          HeartbeatEventSchema,
        ])
      ),
    },
  },
  notifications: {
    /**
     * What the user should hear about since the last call, for a client that cannot hold a
     * stream open (the iOS app's background refresh). Answered from memory, without chat replays.
     */
    poll: { input: UserNotificationPollInputSchema, output: UserNotificationPollSchema },
  },
  /**
   * Get the current plan file content for a workspace.
   * Used by UI to refresh plan display when file is edited externally.
   */
  getPlanContent: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(
      z.object({
        content: z.string(),
        path: z.string(),
      }),
      z.string()
    ),
  },
  watchers: {
    /** The workspace's durable watchers: the full list on connect and after each change. */
    subscribe: {
      input: z.object({ workspaceId: z.string() }),
      output: eventIterator(z.object({ watchers: z.array(WatcherListItemSchema) })),
    },
    /** Ends a watcher: kills its run and deletes its rows. */
    stop: {
      input: z.object({ workspaceId: z.string(), name: z.string() }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  backgroundBashes: {
    /**
     * Subscribe to background bash state changes for a workspace.
     * Emits full state on connect, then incremental updates.
     */
    subscribe: {
      input: z.object({ workspaceId: z.string() }),
      output: eventIterator(
        z.object({
          /** Background processes (not including foreground ones being waited on) */
          processes: z.array(BackgroundProcessInfoSchema),
          /** Tool call IDs of foreground bashes that can be sent to background */
          foregroundToolCallIds: z.array(z.string()),
        })
      ),
    },
    terminate: {
      input: z.object({ workspaceId: z.string(), processId: z.string() }),
      output: ResultSchema(z.void(), z.string()),
    },
    /**
     * Send a foreground bash process to background.
     * The process continues running but the agent stops waiting for it.
     */
    sendToBackground: {
      input: z.object({ workspaceId: z.string(), toolCallId: z.string() }),
      output: ResultSchema(z.void(), z.string()),
    },
    /**
     * Peek output for a background bash process without consuming the bash_output cursor.
     */
    getOutput: {
      input: z.object({
        workspaceId: z.string(),
        processId: z.string(),
        fromOffset: z.number().int().nonnegative().optional(),
        tailBytes: z.number().int().positive().max(1_000_000).optional(),
      }),
      output: ResultSchema(
        z.object({
          status: BackgroundProcessStatusSchema,
          output: z.string(),
          nextOffset: z.number().int().nonnegative(),
          truncatedStart: z.boolean(),
        }),
        z.string()
      ),
    },
  },
  /**
   * Get post-compaction context state for a workspace.
   * Returns plan path (if exists) and tracked file paths that will be injected.
   */
  getPostCompactionState: {
    input: z.object({ workspaceId: z.string() }),
    output: z.object({
      planPath: z.string().nullable(),
      trackedFilePaths: z.array(z.string()),
      excludedItems: z.array(z.string()),
    }),
  },
  /**
   * An SSH workspace from before #5174 whose only plan is at the shared pre-#5174 path, which
   * another installation may own: that path, offered for an explicit importLegacyPlan (#5174,
   * Option B). Null for every other workspace.
   */
  getImportableLegacyPlan: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(z.string().nullable(), z.string()),
  },
  /**
   * Copy an SSH workspace's plan from before #5174 into this installation's plan path, on the
   * user's request only. Never replaces an existing plan (a repeat is a no-op) and never moves or
   * deletes the legacy file.
   */
  importLegacyPlan: {
    input: z.object({ workspaceId: z.string() }),
    output: ResultSchema(
      z.object({
        status: z.enum(["imported", "already_present", "nothing_to_import"]),
        planPath: z.string(),
      }),
      z.string()
    ),
  },
  /**
   * Toggle whether a post-compaction item is excluded from injection.
   * Item IDs: "plan" for plan file, "file:<path>" for tracked files.
   */
  setPostCompactionExclusion: {
    input: z.object({
      workspaceId: z.string(),
      itemId: z.string(),
      excluded: z.boolean(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  // Per-workspace code-review state persisted in <sessionDir>/review-state.json.
  reviewState: {
    subscribe: {
      input: z.object({ workspaceId: z.string() }),
      output: eventIterator(ReviewStateEventSchema),
    },
    update: {
      input: z.object({ workspaceId: z.string(), delta: ReviewStateDeltaSchema }),
      output: ReviewStateUpdateOutputSchema,
    },
    importLegacy: {
      input: z.object({ workspaceId: z.string(), sections: ReviewStateSectionsSchema }),
      output: ReviewStateImportLegacyOutputSchema,
    },
  },
  stats: {
    subscribe: {
      input: z.object({ workspaceId: z.string() }),
      output: eventIterator(WorkspaceStatsSnapshotSchema),
    },
    clear: {
      input: z.object({ workspaceId: z.string() }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  getGoal: {
    input: GoalGetInputSchema,
    output: z.object({ goal: GoalRecordV1Schema.nullable() }),
  },
  setGoal: {
    input: GoalSetInputSchema,
    output: ResultSchema(GoalRecordV1Schema, GoalSetErrorSchema),
  },
  clearGoal: {
    input: GoalClearInputSchema,
    output: z.object({ cleared: z.boolean() }),
  },
  /**
   * Goal board (multi-goal queue) endpoints. The board is the renderer-
   * facing view of a workspace's goals across the four sections (active,
   * upcoming, complete, archived). Backed by `goal.json` (active),
   * `goal-board.json` (upcoming + archived), and `goal-history.jsonl`
   * (complete). See `src/common/orpc/schemas/goal.ts` for the schema
   * rationale and the deliberate decision to keep the agent's
   * `get_goal` tool reading only the active goal.
   */
  getGoalBoard: {
    input: GoalBoardGetInputSchema,
    output: GoalBoardSnapshotSchema,
  },
  /** Ticks after a write to the workspace's goal board or goal history, from any client. */
  onGoalBoardChanged: {
    input: GoalBoardGetInputSchema,
    output: eventIterator(z.void()),
  },
  addUpcomingGoal: {
    input: GoalBoardAddUpcomingInputSchema,
    output: GoalRecordV1Schema,
  },
  archiveGoal: {
    input: GoalBoardArchiveInputSchema,
    output: z.void(),
  },
  reviveArchivedGoal: {
    input: GoalBoardReviveInputSchema,
    output: z.void(),
  },
  reorderUpcomingGoals: {
    input: GoalBoardReorderInputSchema,
    output: z.void(),
  },
  promoteUpcomingGoal: {
    input: GoalBoardPromoteInputSchema,
    output: GoalRecordV1Schema.nullable(),
  },
  updateUpcomingGoal: {
    input: GoalBoardUpdateUpcomingInputSchema,
    output: GoalRecordV1Schema.nullable(),
  },
  getSessionUsage: {
    input: z.object({ workspaceId: z.string() }),
    output: SessionUsageFileSchema.optional(),
  },
  /**
   * Usage of the workspace's sub-agents that still exist (not yet rolled into its ledger).
   * The Costs tab adds it to the session cost so delegated spend is visible before removal.
   */
  getSubagentUsage: {
    input: z.object({ workspaceId: z.string() }),
    output: z.object({
      children: z.record(
        z.string(),
        z.object({
          byModel: z.record(z.string(), ChatUsageDisplaySchema),
          workspaceCount: z.number().int().nonnegative(),
        })
      ),
    }),
  },
  /** Batch fetch session usage for multiple workspaces (for archived workspaces cost display) */
  getSessionUsageBatch: {
    input: z.object({ workspaceIds: z.array(z.string()) }),
    output: z.record(z.string(), SessionUsageFileSchema.optional()),
  },
  /**
   * Resolve the instruction context (AGENTS.md, CLAUDE.md, AGENTS.local.md, …)
   * loaded into the system prompt for this workspace. Used by the right-sidebar
   * Instructions tab; the same structured payload backs the prompt builder so
   * the panel can never drift from what the agent actually sees.
   */
  getInstructions: {
    input: z.object({
      workspaceId: z.string(),
      /** Optional canonical "provider:model" used for token counting. */
      model: z.string().nullish(),
    }),
    output: WorkspaceInstructionsSchema,
  },
  getAdditionalSystemContext: {
    input: z.object({ workspaceId: z.string() }),
    output: AdditionalSystemContextSchema,
  },
  setAdditionalSystemContext: {
    input: z.object({
      workspaceId: z.string(),
      content: z.string(),
      enabled: z.boolean(),
    }),
    output: AdditionalSystemContextSchema,
  },
  /** Per-workspace MCP configuration (overrides project-level mcp.jsonc) */
  mcp: {
    get: {
      input: z.object({ workspaceId: z.string() }),
      output: z.object({
        overrides: WorkspaceMCPOverridesSchema,
        /** Opaque token for optimistic-concurrency saves (set.expectedRevision). */
        revision: z.string(),
      }),
    },
    prompts: {
      list: {
        input: z.object({ workspaceId: z.string() }),
        output: z.array(MCPPromptDescriptorSchema),
      },
    },
    set: {
      input: z.object({
        workspaceId: z.string(),
        overrides: WorkspaceMCPOverridesSchema,
        /**
         * Revision returned by get. The save is rejected if the stored
         * overrides changed since then, so a stale dialog snapshot cannot
         * silently restore entries removed by a concurrent writer (e.g. an
         * Agent Plugin uninstall pruning its `plugin:` keys).
         */
        expectedRevision: z.string(),
      }),
      output: ResultSchema(z.void(), z.string()),
    },
  },
  /** Agent Plugins: contributed slash commands + composition inspector */
  plugins: {
    slashCommands: {
      list: {
        input: z.object({ workspaceId: z.string() }),
        output: z.array(PluginSlashCommandDescriptorSchema),
      },
    },
    composition: {
      get: {
        input: z.object({ workspaceId: z.string() }),
        output: WorkspaceCompositionSchema,
      },
    },
  },
};

export type WorkspaceSendMessageOutput = z.infer<typeof workspace.sendMessage.output>;
export type WorkspaceNameGenerationRequest = NonNullable<
  z.infer<typeof workspace.create.input>["nameGeneration"]
>;
export type ArchiveLossyUntrackedFilesConfirmation = z.infer<
  typeof ArchiveLossyUntrackedFilesConfirmationSchema
>;
export type ArchivePreflightResult = z.infer<typeof ArchivePreflightResultSchema>;
export type ArchiveWorkspaceResponse = z.infer<typeof workspace.archive.output>;
export type ArchiveWorkspaceResult = z.infer<typeof ArchiveWorkspaceResultSchema>;

// Tasks (agent sub-workspaces)
export const tasks = {
  create: {
    input: z
      .object({
        parentWorkspaceId: z.string(),
        kind: z.literal("agent"),
        desktop: z.enum(["shared", "isolated"]).optional(),
        agentId: AgentIdSchema.optional(),
        /** @deprecated Legacy alias for agentId (kept for downgrade compatibility). */
        agentType: z.string().min(1).optional(),
        prompt: z.string(),
        title: z.string().min(1),
        modelString: z.string().optional(),
        thinkingLevel: z.string().optional(),
      })
      .superRefine((value, ctx) => {
        const hasAgentId = typeof value.agentId === "string" && value.agentId.trim().length > 0;
        const hasAgentType =
          typeof value.agentType === "string" && value.agentType.trim().length > 0;

        if (hasAgentId === hasAgentType) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "tasks.create: exactly one of agentId or agentType is required",
            path: ["agentId"],
          });
        }
      }),
    output: ResultSchema(
      z.object({
        taskId: z.string(),
        kind: z.literal("agent"),
        status: z.enum(["queued", "starting", "running"]),
        desktopOwnerWorkspaceId: z.string().optional(),
      }),
      z.string()
    ),
  },
  /** #5106: what removing a sub-agent would lose (summary null = nothing), for the user's confirmation. */
  previewRemoval: {
    input: z.object({ taskId: z.string() }),
    output: ResultSchema(
      z.object({ summary: z.string().nullable(), paths: z.array(z.string()) }),
      z.string()
    ),
  },
  /**
   * #5106: user-confirmed sub-agent removal; never exposed as a model tool. `acknowledgedWork` is
   * the preview the user confirmed: removal refuses if the work changed since.
   */
  remove: {
    input: z.object({
      taskId: z.string(),
      acknowledgedWork: z.object({ summary: z.string().nullable(), paths: z.array(z.string()) }),
    }),
    // Warnings name what the forced removal left behind (#5143), as workspace.remove does.
    output: ResultSchema(
      z.object({ warnings: z.array(WorkspaceRemoveWarningSchema).optional() }),
      z.string()
    ),
  },
};

// Agent definitions (unifies UI modes + subagents)
// Agents can be discovered from either the PROJECT path or the WORKSPACE path.
// - Project path: <projectPath>/.xum/agents - shared across all workspaces
// - Workspace path: <worktree>/.xum/agents - workspace-specific (useful for iterating)
// Default is workspace path when workspaceId is provided.
// Use disableWorkspaceAgents in SendMessageOptions to skip workspace agents during message sending.

// At least one of projectPath or workspaceId must be provided for agent discovery.
// Agent discovery input supports:
// - workspaceId only: resolve projectPath from workspace metadata, discover from worktree
// - projectPath only: discover from project path (project page, no workspace yet)
// - both: discover from worktree using workspaceId
// - disableWorkspaceAgents: when true with workspaceId, use workspace's runtime but discover
//   from projectPath instead of worktree (useful for SSH workspaces when iterating on agents)
const AgentDiscoveryInputSchema = z
  .object({
    projectPath: z.string().optional(),
    workspaceId: z.string().optional(),
    /** When true, skip workspace worktree and discover from projectPath (but still use workspace runtime) */
    disableWorkspaceAgents: z.boolean().optional(),
    /** When true, include agents disabled by front-matter (for Settings UI). */
    includeDisabled: z.boolean().optional(),
  })
  .refine((data) => Boolean(data.projectPath ?? data.workspaceId), {
    message: "Either projectPath or workspaceId must be provided",
  });

export const agents = {
  list: {
    input: AgentDiscoveryInputSchema,
    output: z.array(AgentDefinitionDescriptorSchema),
  },
  get: {
    input: AgentDiscoveryInputSchema.and(z.object({ agentId: AgentIdSchema })),
    output: AgentDefinitionPackageSchema,
  },
};

// Agent skills
export const agentSkills = {
  list: {
    input: AgentDiscoveryInputSchema,
    output: AgentSkillListResultSchema,
  },
  get: {
    // `<plugin>:<skill>` reaches a plugin skill shadowed by a higher-precedence one.
    input: AgentDiscoveryInputSchema.and(z.object({ skillName: SkillLookupNameSchema })),
    output: AgentSkillPackageSchema,
  },
};

// Workflows

// Shared wire shapes for the sub-agent tray's run-liveness/discovery endpoints:
// the renderer imports these types so contract changes propagate through one
// definition instead of drifting across manually repeated object shapes.
export const WorkflowRunLivenessEntrySchema = z.object({
  runId: WorkflowRunIdSchema,
  // null = no durable record for this ref (settled); failed reads are omitted upstream.
  status: WorkflowRunStatusSchema.nullable(),
});
export type WorkflowRunLivenessEntry = z.infer<typeof WorkflowRunLivenessEntrySchema>;

export const WorkflowActiveRunSummarySchema = z.object({
  /** Workspace whose durable run store owns the run. */
  workspaceId: z.string(),
  runId: WorkflowRunIdSchema,
  workflowName: z.string().nullable(),
  /** Nested (workflow-in-workflow) runs are absent from workspace activity. */
  nested: z.boolean(),
});

export const workflows = {
  listRuns: {
    input: z.object({ workspaceId: z.string().min(1) }).strict(),
    output: z.array(WorkflowRunRecordSchema),
  },
  getRun: {
    input: z.object({ workspaceId: z.string().min(1), runId: WorkflowRunIdSchema }).strict(),
    output: WorkflowRunRecordSchema.nullable(),
  },
  // Bulk liveness lookup: one renderer round trip covers runs owned by different
  // workspaces. status null = no durable record; a ref whose read failed is omitted
  // from the output so callers can tell transient errors from a settled/missing run.
  getRunStatuses: {
    input: z
      .object({
        runs: z.array(
          z.object({ workspaceId: z.string().min(1), runId: WorkflowRunIdSchema }).strict()
        ),
      })
      .strict(),
    output: z.array(WorkflowRunLivenessEntrySchema),
  },
  // Cold-mount discovery for the sub-agent tray: nested (parentWorkflow) runs are
  // deliberately absent from workspace activity, so a tray mounting during such a
  // run's between-workers gap needs one bulk read to find active runs across the
  // candidate owner workspaces.
  listActiveRuns: {
    input: z.object({ workspaceIds: z.array(z.string().min(1)) }).strict(),
    output: z.array(WorkflowActiveRunSummarySchema),
  },
  interrupt: {
    input: z.object({ workspaceId: z.string().min(1), runId: WorkflowRunIdSchema }).strict(),
    output: WorkflowRunRecordSchema,
  },
  resume: {
    input: z.object({ workspaceId: z.string().min(1), runId: WorkflowRunIdSchema }).strict(),
    output: z.object({
      runId: WorkflowRunIdSchema,
      status: WorkflowRunStatusSchema,
      result: z.unknown(),
    }),
  },
  retryFromCheckpoint: {
    input: z.object({ workspaceId: z.string().min(1), runId: WorkflowRunIdSchema }).strict(),
    output: z.object({
      runId: WorkflowRunIdSchema,
      status: WorkflowRunStatusSchema,
      result: z.unknown(),
    }),
  },
  start: {
    input: z
      .object({
        workspaceId: z.string().min(1),
        scriptPath: z.string().min(1),
        runInBackground: z.boolean().optional(),
        args: z.unknown().optional(),
        rawCommand: z.string().min(1).optional(),
        continuationOptions: SendMessageOptionsSchema.optional(),
      })
      .strict(),
    output: z.object({
      runId: WorkflowRunIdSchema,
      status: WorkflowRunStatusSchema,
      result: z.unknown(),
      invocationMessagePersisted: z.boolean().optional(),
    }),
  },
  subscribe: {
    input: z.object({ workspaceId: z.string().min(1) }).strict(),
    output: eventIterator(WorkflowRunStreamEventSchema),
  },
  listScripts: {
    input: z.object({ workspaceId: z.string().min(1) }).strict(),
    output: z.array(AvailableWorkflowSchema),
  },
};

// Name generation for new workspaces (decoupled from workspace creation)
export const nameGeneration = {
  generate: {
    input: z.object({
      message: z.string(),
      /**
       * Caller fallback models (e.g. the model selected for the new workspace). The backend
       * tries the configured `name_workspace` model and its built-in small-model fallbacks
       * first, then these; gateway routing is resolved in createModel.
       */
      candidates: z.array(z.string()),
      /**
       * Set by the creation form, unique per request: a workspace.create that hands this request
       * off (nameGeneration.draftNamingId) takes its result over.
       */
      draftNamingId: z.string().optional(),
    }),
    output: ResultSchema(
      z.object({
        /** Short git-safe name with suffix (e.g., "plan-a1b2") */
        name: z.string(),
        /** Human-readable title (e.g., "Fix plan mode over SSH") */
        title: z.string(),
        modelUsed: z.string(),
      }),
      NameGenerationErrorSchema
    ),
  },
};

// Window
export const window = {
  setTitle: {
    input: z.object({ title: z.string() }),
    output: z.void(),
  },
};

// Terminal
export const terminal = {
  create: {
    input: TerminalCreateParamsSchema,
    output: TerminalSessionSchema,
  },
  close: {
    input: z.object({ sessionId: z.string() }),
    output: z.void(),
  },
  resize: {
    input: TerminalResizeParamsSchema,
    output: z.void(),
  },
  sendInput: {
    input: z.object({ sessionId: z.string(), data: z.string() }),
    output: z.void(),
  },
  onOutput: {
    input: z.object({ sessionId: z.string() }),
    output: eventIterator(z.string()),
  },
  /**
   * Attach to a terminal session with race-free state restore.
   * First yields { type: "screenState", data: string } with serialized screen (~4KB),
   * then yields { type: "output", data: string } for each live output chunk.
   * Guarantees no missed output between state snapshot and live stream.
   */
  attach: {
    input: z.object({
      sessionId: z.string(),
      /** Set by pop-out terminal windows; their sessions stay out of listSessions meanwhile. */
      popout: z.boolean().nullish(),
    }),
    output: eventIterator(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("screenState"), data: z.string() }),
        z.object({ type: z.literal("output"), data: z.string() }),
      ])
    ),
  },

  onExit: {
    input: z.object({ sessionId: z.string() }),
    output: eventIterator(z.number()),
  },
  openWindow: {
    input: z.object({
      workspaceId: z.string(),
      /** Optional session ID to reattach to an existing terminal session (for pop-out handoff) */
      sessionId: z.string().optional(),
      /** Last known OSC title, so the pop-out badge doesn't reset to "Terminal" */
      initialTitle: z.string().optional(),
    }),
    output: z.void(),
  },
  closeWindow: {
    input: z.object({
      workspaceId: z.string(),
      /** Close only the pop-out showing this session (its shell exited); omitted closes all. */
      sessionId: z.string().nullish(),
    }),
    output: z.void(),
  },
  /**
   * Subscribe to terminal activity changes across all workspaces.
   * First event is a snapshot of all workspace aggregates.
   * Subsequent events are per-workspace updates.
   */
  activity: {
    subscribe: {
      input: z.void(),
      output: eventIterator(
        z.discriminatedUnion("type", [
          z.object({
            type: z.literal("snapshot"),
            workspaces: z.record(
              z.string(),
              z.object({
                activeCount: z.number(),
                totalSessions: z.number(),
              })
            ),
          }),
          z.object({
            type: z.literal("update"),
            workspaceId: z.string(),
            activity: z.object({
              activeCount: z.number(),
              totalSessions: z.number(),
            }),
          }),
          HeartbeatEventSchema,
        ])
      ),
    },
  },
  /**
   * List active terminal sessions for a workspace.
   * Used by frontend to discover existing sessions to reattach to after reload.
   */
  listSessions: {
    input: z.object({ workspaceId: z.string() }),
    output: z.array(z.string()),
  },
  /**
   * Open the native system terminal for a workspace.
   * Opens the user's preferred terminal emulator (Ghostty, Terminal.app, etc.)
   * with the working directory set to the workspace path.
   */
  openNative: {
    input: z.object({ workspaceId: z.string() }),
    output: z.void(),
  },
};

// Server

export const TailscaleBindHostSchema = z.object({
  interfaceName: z.string(),
  address: z.string(),
  family: z.enum(["IPv4", "IPv6"]),
});

export const ApiServerStatusSchema = z.object({
  running: z.boolean(),
  /** Base URL that is always connectable from the local machine (loopback for wildcard binds). */
  baseUrl: z.string().nullable(),
  /** The host/interface the server is actually bound to. */
  bindHost: z.string().nullable(),
  /** The port the server is listening on. */
  port: z.number().int().min(0).max(65535).nullable(),
  /** Additional base URLs that may be reachable from other devices (LAN/VPN). */
  networkBaseUrls: z.array(z.url()),
  /** Local Tailscale interface addresses that can be selected as bind hosts. */
  tailscaleBindHosts: z.array(TailscaleBindHostSchema),
  /** Auth token required for HTTP/WS API access. */
  token: z.string().nullable(),
  /** Configured bind host from ~/.xum/config.json (if set). */
  configuredBindHost: z.string().nullable(),
  /** Configured port from ~/.xum/config.json (if set). */
  configuredPort: z.number().int().min(0).max(65535).nullable(),
  /** Whether the API server should serve the mux web UI at /. */
  configuredServeWebUi: z.boolean(),
});

export const ServerAuthSessionSchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAtMs: z.number().int().nonnegative(),
  lastUsedAtMs: z.number().int().nonnegative(),
  isCurrent: z.boolean(),
});

export const server = {
  getLaunchProject: {
    input: z.void(),
    output: z.string().nullable(),
  },
  getSshHost: {
    input: z.void(),
    output: z.string().nullable(),
  },
  setSshHost: {
    input: z.object({ sshHost: z.string().nullable() }),
    output: z.void(),
  },
  getApiServerStatus: {
    input: z.void(),
    output: ApiServerStatusSchema,
  },
  setApiServerSettings: {
    input: z.object({
      bindHost: z.string().nullable(),
      port: z.number().int().min(0).max(65535).nullable(),
      serveWebUi: z.boolean().nullable().optional(),
    }),
    output: ApiServerStatusSchema,
  },
};

export const serverAuth = {
  listSessions: {
    input: z.void(),
    output: z.array(ServerAuthSessionSchema),
  },
  revokeSession: {
    input: z.object({ sessionId: z.string() }).strict(),
    output: z.object({ removed: z.boolean() }),
  },
  revokeOtherSessions: {
    input: z.void(),
    output: z.object({ revokedCount: z.number().int().nonnegative() }),
  },
};

// Config (global settings)
const ResolvedTaskSettingsSchema = TaskSettingsSchema.required({
  maxParallelAgentTasks: true,
  maxTaskNestingDepth: true,
});

const GoalDefaultsConfigSchema = z.object({
  defaultBudgetCents: z
    .number()
    .int()
    .nonnegative()
    .default(DEFAULT_GOAL_DEFAULTS.defaultBudgetCents),
  defaultTurnCap: z
    .number()
    .int()
    .positive()
    .nullable()
    .default(DEFAULT_GOAL_DEFAULTS.defaultTurnCap),
  alwaysRequireExplicitBudget: z
    .boolean()
    .default(DEFAULT_GOAL_DEFAULTS.alwaysRequireExplicitBudget),
});

const booleanToggleRoute = {
  input: z
    .object({
      enabled: z.boolean(),
    })
    .strict(),
  output: z.void(),
};

export const config = {
  getConfig: {
    input: z.void(),
    output: z.object({
      userPreferences: UserPreferencesSchema.optional(),
      taskSettings: ResolvedTaskSettingsSchema,
      routePriority: z.array(z.string()).optional(),
      routeOverrides: z.record(z.string(), z.string()).optional(),
      minThinkingLevelByModel: z.record(z.string(), ThinkingLevelSchema).optional(),
      modelFallbacks: ModelFallbacksSchema.optional(),
      autoModelRouting: AutoModelRoutingConfigSchema,
      defaultModel: z.string().optional(),
      hiddenModels: z.array(z.string()).optional(),
      hiddenModelsInitialized: z.boolean().optional(),
      coderWorkspaceArchiveBehavior: z.enum(CODER_ARCHIVE_BEHAVIORS),
      worktreeArchiveBehavior: z.enum(WORKTREE_ARCHIVE_BEHAVIORS),
      runtimeEnablement: z.record(z.string(), z.boolean()),
      defaultIsolation: IsolationChoiceSchema.nullable(),
      agentAiDefaults: AgentAiDefaultsSchema,
      chatTranscriptFullWidth: z.boolean(),
      llmDebugLogs: z.boolean(),
      keepScreenAwake: z.boolean(),
      toolSearchEnabled: z.boolean(),
      bashAiProxyEnabled: z.boolean(),
      agentHeartbeatsEnabled: z.boolean(),
      telemetryEnabled: z.boolean(),
      // True when the environment (MUX_DISABLE_TELEMETRY, CI, tests) hard-disables
      // telemetry regardless of the config toggle — the UI renders the switch
      // disabled instead of pretending it controls anything.
      telemetryDisabledByEnv: z.boolean(),
      heartbeatDefaultPrompt: z.string().optional(),
      heartbeatDefaultIntervalMs: z.number().optional(),
      goalDefaults: GoalDefaultsConfigSchema,
      evaluationDefaults: EvaluationDefaultsSchema.optional(),
      experiments: z.partialRecord(z.enum(EXPERIMENT_IDS), z.boolean()),
    }),
  },
  saveConfig: {
    input: z.object({
      taskSettings: ResolvedTaskSettingsSchema.nullish(),
      agentAiDefaults: AgentAiDefaultsSchema.optional(),
    }),
    output: z.void(),
  },
  updateUserPreferences: {
    input: z.object({
      // RFC 7386 merge patches against the stored userPreferences, applied in order.
      patches: z.array(z.record(z.string(), z.unknown())),
    }),
    output: z.void(),
  },
  onConfigChanged: {
    input: z.void(),
    output: eventIterator(z.void()),
  },
  updateAgentAiDefaults: {
    input: z.object({
      agentAiDefaults: AgentAiDefaultsSchema,
    }),
    output: z.void(),
  },
  updateRoutePreferences: {
    input: z.object({
      routePriority: z.array(z.string()),
      routeOverrides: z.record(z.string(), z.string()).optional(),
    }),
    output: z.void(),
  },
  updateMinThinkingLevels: {
    input: z.object({
      // Full replacement map keyed by canonical model id. Omit a model to fall back
      // to the built-in default floor (medium for reasoning-capable models).
      minThinkingLevelByModel: z.record(z.string(), ThinkingLevelSchema),
    }),
    output: z.void(),
  },
  updateModelPreferences: {
    input: z.object({
      defaultModel: z.string().optional(),
      hiddenModels: z.array(z.string()).optional(),
    }),
    output: z.void(),
  },
  updateModelFallbacks: {
    input: z.object({
      // Full-map replacement keyed by canonical source model. The backend
      // sanitizes (canonical keys, drop self/dupes, cap chain length, drop
      // empty chains) before persisting.
      modelFallbacks: ModelFallbacksSchema,
    }),
    output: z.void(),
  },
  updateAutoModelRouting: {
    input: z.object({
      // Full replacement. This schema enforces tier shape and count; the backend only
      // dedupes ids before persisting.
      autoModelRouting: AutoModelRoutingConfigSchema,
    }),
    output: z.void(),
  },
  getAutoModelRoutingEvaluationStatus: {
    // Omit to check the saved evaluation model; pass one to check an unsaved edit.
    input: z.object({ evaluationModel: z.string().optional() }).optional(),
    // Whether the evaluator can be built (credentials) and why not; never a key.
    output: z.object({
      evaluationModel: z.string(),
      available: z.boolean(),
      reason: z.string().optional(),
    }),
  },
  previewAutoModelRouting: {
    input: z.object({
      prompt: z.string().min(1),
      /**
       * The preview is a paid evaluator request outside any turn. Usage ledgers are
       * per-workspace, so the panel names the workspace it bills (the one last selected) and
       * the backend refuses to spend without one it knows.
       */
      workspaceId: z.string().min(1),
      /**
       * The tiers and evaluator the panel shows. The panel saves edits optimistically, so a
       * preview must classify against what the user sees, not the last persisted config.
       */
      config: AutoModelRoutingConfigSchema.optional(),
    }),
    output: ResultSchema(
      z.object({
        tierId: z.string(),
        tierLabel: z.string(),
        confidence: z.number().optional(),
        probabilities: z.record(z.string(), z.number()).optional(),
        evaluationModel: z.string(),
        model: z.string().optional(),
        thinkingLevel: ThinkingLevelSchema.optional(),
      }),
      z.string()
    ),
  },
  updateCoderPrefs: {
    input: z
      .object({
        coderWorkspaceArchiveBehavior: z.enum(CODER_ARCHIVE_BEHAVIORS),
        worktreeArchiveBehavior: z.enum(WORKTREE_ARCHIVE_BEHAVIORS),
      })
      .strict(),
    output: z.void(),
  },
  updateRuntimeEnablement: {
    input: z
      .object({
        projectPath: z.string().nullish(),
        runtimeEnablement: z.record(z.string(), z.boolean()).nullish(),
        // null clears the default (project override or global); undefined leaves it unchanged.
        defaultIsolation: IsolationChoiceSchema.nullish(),
        runtimeOverridesEnabled: z.boolean().nullish(),
      })
      .strict(),
    output: z.void(),
  },
  updateChatTranscriptFullWidth: booleanToggleRoute,
  updateLlmDebugLogs: booleanToggleRoute,
  updateKeepScreenAwake: booleanToggleRoute,
  updateToolSearchEnabled: booleanToggleRoute,
  updateBashAiProxyEnabled: booleanToggleRoute,
  updateAgentHeartbeatsEnabled: booleanToggleRoute,
  updateTelemetryEnabled: booleanToggleRoute,
  updateHeartbeatDefaultPrompt: {
    input: z
      .object({
        defaultPrompt: z.string().nullish(),
      })
      .strict(),
    output: z.void(),
  },
  updateHeartbeatDefaultIntervalMs: {
    input: z
      .object({
        intervalMs: z
          .number()
          .int()
          .min(HEARTBEAT_MIN_INTERVAL_MS)
          .max(HEARTBEAT_MAX_INTERVAL_MS)
          .nullish(),
      })
      .strict(),
    output: z.void(),
  },
  updateGoalDefaults: {
    input: z
      .object({
        goalDefaults: GoalDefaultsConfigSchema,
      })
      .strict(),
    output: z.void(),
  },
  updateEvaluationDefaults: {
    input: z
      .object({
        // Blank or null clears the default.
        model: z.string().nullish(),
      })
      .strict(),
    output: z.void(),
  },
};

const DevToolsInputTokenBreakdownSchema = z.object({
  total: z.number(),
  noCache: z.number().optional(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional(),
});

const DevToolsOutputTokenBreakdownSchema = z.object({
  total: z.number(),
  text: z.number().optional(),
  reasoning: z.number().optional(),
});

const DevToolsUsageSchema = z.object({
  inputTokens: z.union([z.number(), DevToolsInputTokenBreakdownSchema]).optional(),
  outputTokens: z.union([z.number(), DevToolsOutputTokenBreakdownSchema]).optional(),
  totalTokens: z.number().optional(),
  raw: z.unknown().optional(),
});

const DevToolsStepInputSchema = z.object({
  prompt: z.unknown(),
  tools: z.unknown().optional(),
  toolChoice: z.unknown().optional(),
  maxOutputTokens: z.number().optional(),
  temperature: z.number().optional(),
  providerOptions: z.unknown().optional(),
});

const DevToolsStepOutputSchema = z.object({
  content: z.unknown().optional(),
  finishReason: z.string().optional(),
  textParts: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  reasoningParts: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  toolCalls: z.array(z.unknown()).optional(),
});

const DevToolsStepSchema = z.object({
  id: z.string(),
  runId: z.string(),
  stepNumber: z.number(),
  type: z.enum(["generate", "stream"]),
  modelId: z.string(),
  provider: z.string().nullable(),
  startedAt: z.string(),
  durationMs: z.number().nullable(),
  input: DevToolsStepInputSchema.nullable(),
  output: DevToolsStepOutputSchema.nullable(),
  usage: DevToolsUsageSchema.nullable(),
  error: z.string().nullable(),
  rawRequest: z.unknown().nullable(),
  requestHeaders: z.record(z.string(), z.string()).nullable(),
  responseHeaders: z.record(z.string(), z.string()).nullable(),
  rawResponse: z.unknown().nullable(),
  rawChunks: z.unknown().nullable(),
  inputTransformations: z
    .array(z.object({ type: z.string(), path: z.string(), reason: z.string().optional() }))
    .nullable(),
});

const DevToolsRunSummarySchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  startedAt: z.string(),
  // Tolerate malformed historical run data from devtools.jsonl without failing
  // the entire API response; invalid values are dropped at the boundary.
  toolPolicy: ToolPolicySchema.optional().catch(undefined),
  stepCount: z.number(),
  firstMessage: z.string(),
  hasError: z.boolean(),
  isInProgress: z.boolean(),
  totalDurationMs: z.number().nullable(),
  modelId: z.string().nullable(),
});

const DevToolsEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    runs: z.array(DevToolsRunSummarySchema),
  }),
  z.object({
    type: z.literal("run-created"),
    run: DevToolsRunSummarySchema,
  }),
  z.object({
    type: z.literal("run-updated"),
    run: DevToolsRunSummarySchema,
  }),
  z.object({
    type: z.literal("step-created"),
    step: DevToolsStepSchema,
  }),
  z.object({
    type: z.literal("step-updated"),
    step: DevToolsStepSchema,
  }),
  z.object({
    type: z.literal("runs-evicted"),
    runIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal("cleared"),
  }),
]);

export const devtools = {
  getRuns: {
    input: z
      .object({
        workspaceId: z.string(),
      })
      .strict(),
    output: z.array(DevToolsRunSummarySchema),
  },
  getRunDetail: {
    input: z
      .object({
        workspaceId: z.string(),
        runId: z.string(),
      })
      .strict(),
    output: z
      .object({
        run: DevToolsRunSummarySchema,
        steps: z.array(DevToolsStepSchema),
      })
      .nullable(),
  },
  clear: {
    input: z
      .object({
        workspaceId: z.string(),
      })
      .strict(),
    output: z.object({
      success: z.boolean(),
    }),
  },
  subscribe: {
    input: z
      .object({
        workspaceId: z.string(),
      })
      .strict(),
    output: eventIterator(DevToolsEventSchema),
  },
};

const BrowserDiscoveredSessionSchema = z.object({
  sessionName: z.string(),
  status: z.enum(["attachable", "missing_stream"]),
});

const BrowserDiscoveredOtherSessionSchema = BrowserDiscoveredSessionSchema.extend({
  cwd: z.string(),
});

export const BrowserPageTabSchema = z.object({
  tabId: z.string(),
  label: z.string().nullable(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
  type: z.enum(["page", "webview"]),
});

export type BrowserPageTab = z.infer<typeof BrowserPageTabSchema>;

const BrowserCommandResultSchema = z.object({
  success: z.boolean(),
  error: z.string().nullish(),
});

const BrowserControlActionSchema = z.enum(["open", "back", "forward", "reload"]);

export const browser = {
  listSessions: {
    input: z
      .object({
        workspaceId: z.string(),
      })
      .strict(),
    output: z.object({
      sessions: z.array(BrowserDiscoveredSessionSchema),
      otherSessions: z.array(BrowserDiscoveredOtherSessionSchema),
    }),
  },
  listTabs: {
    input: z
      .object({
        workspaceId: z.string(),
        sessionName: z.string(),
        allowOtherWorkspaceSession: z.boolean().nullish(),
      })
      .strict(),
    output: z.object({
      tabs: z.array(BrowserPageTabSchema),
      error: z.string().nullish(),
    }),
  },
  getBootstrap: {
    input: z
      .object({
        workspaceId: z.string(),
        sessionName: z.string(),
        allowOtherWorkspaceSession: z.boolean().nullish(),
      })
      .strict(),
    output: z.object({
      bridgePath: z.string(),
      token: z.string(),
      localBridgeBaseUrl: z.string().optional(),
    }),
  },
  control: {
    input: z
      .object({
        workspaceId: z.string(),
        sessionName: z.string(),
        action: BrowserControlActionSchema,
        url: z.string().nullish(),
        allowOtherWorkspaceSession: z.boolean().nullish(),
      })
      .strict(),
    output: BrowserCommandResultSchema,
  },
  selectTab: {
    input: z
      .object({
        workspaceId: z.string(),
        sessionName: z.string(),
        tabRef: z.string(),
        allowOtherWorkspaceSession: z.boolean().nullish(),
      })
      .strict(),
    output: BrowserCommandResultSchema,
  },
  getUrl: {
    input: z
      .object({
        workspaceId: z.string(),
        sessionName: z.string(),
        allowOtherWorkspaceSession: z.boolean().nullish(),
      })
      .strict(),
    output: z.object({
      url: z.string().nullable(),
      error: z.string().nullish(),
    }),
  },
};

// Composer drafts (text + attachments) persisted by the backend DraftService.
export const drafts = {
  /** Every draft as metadata (no attachment payloads), for bulk hydration. */
  list: {
    input: z.void(),
    output: z.array(DraftSummarySchema),
  },
  /** One draft including attachment payloads. */
  get: {
    input: z.object({ scope: DraftScopeSchema }),
    output: DraftGetOutputSchema,
  },
  update: {
    input: DraftUpdateInputSchema,
    output: DraftWriteOutputSchema,
  },
  delete: {
    input: z.object({ scope: DraftScopeSchema }),
    output: DraftRevisionOutputSchema,
  },
  importLegacy: {
    input: DraftUpdateInputSchema,
    output: DraftImportLegacyOutputSchema,
  },
  /**
   * Idempotent sends: the one draft write before a composer send. Moves the sent text and
   * attachments into the retained part and records the pending send. Idempotent by send id.
   */
  beginSend: {
    input: DraftBeginSendInputSchema,
    // `takesDraftFileParts`: sendMessage accepts `draftFileParts` for this send.
    output: DraftWriteOutputSchema.extend({ takesDraftFileParts: z.boolean().optional() }),
  },
  /** A retry's receiver rewrite (before it re-sends); never recreates a resolved entry. */
  setSendReceiver: {
    input: DraftSetSendReceiverInputSchema,
    output: DraftSetSendReceiverOutputSchema,
  },
  /**
   * Ask the receiver about every pending send of a workspace draft and apply the final answers
   * (accepted: drop; not accepted: visible again) under the draft lock.
   */
  resolveSends: {
    input: DraftResolveSendsInputSchema,
    output: DraftResolveSendsOutputSchema,
  },
  /** Creation draft rows (metadata kept in backend memory). */
  listCreation: {
    input: z.void(),
    output: CreationDraftListSchema,
  },
  /** One creation draft with payloads; null when it has no record. */
  getCreation: {
    input: z.object({ scope: CreationDraftScopeSchema }),
    output: CreationDraftSchema.nullable(),
  },
  updateCreation: {
    input: CreationDraftUpdateInputSchema,
    output: CreationDraftUpdateOutputSchema,
  },
  deleteCreation: {
    input: CreationDraftDeleteInputSchema,
    output: z.void(),
  },
  importLegacyCreation: {
    input: CreationDraftImportLegacyInputSchema,
    output: z.void(),
  },
  subscribe: {
    input: z.void(),
    output: eventIterator(DraftEventSchema),
  },
};

// Splash screens
export const splashScreens = {
  getViewedSplashScreens: {
    input: z.void(),
    output: z.array(z.string()),
  },
  markSplashScreenViewed: {
    input: z.object({
      splashId: z.string(),
    }),
    output: z.void(),
  },
};

// Update
export const update = {
  check: {
    input: z.object({ source: z.enum(["auto", "manual"]).optional() }).optional(),
    output: z.void(),
  },
  download: {
    input: z.void(),
    output: z.void(),
  },
  install: {
    input: z.object({ force: z.boolean().optional() }).optional(),
    output: z.void(),
  },
  onStatus: {
    input: z.void(),
    output: eventIterator(UpdateStatusSchema),
  },
  getChannel: {
    input: z.void(),
    output: z.object({
      channel: UpdateChannelSchema,
      supportedChannels: z.array(UpdateChannelSchema),
    }),
  },
  setChannel: {
    input: z.object({ channel: UpdateChannelSchema }),
    output: z.void(),
  },
};

// Editor config schema for openWorkspaceInEditor
const EditorTypeSchema = z.enum(["vscode", "cursor", "zed", "custom"]);
const EditorConfigSchema = z.object({
  editor: EditorTypeSchema,
  customCommand: z.string().optional(),
});

const LogLevelSchema = z.enum(["error", "warn", "info", "debug"]);

const RestartAppResultSchema = z.discriminatedUnion("supported", [
  z.object({
    supported: z.literal(true),
  }),
  z.object({
    supported: z.literal(false),
    message: z.string(),
  }),
]);

// General
export const general = {
  listDirectory: {
    input: z.object({ path: z.string() }),
    output: ResultSchema(FileTreeNodeSchema),
  },
  /**
   * Create a directory at the specified path.
   * Creates parent directories recursively if they don't exist (like mkdir -p).
   */
  createDirectory: {
    input: z.object({ path: z.string() }),
    output: ResultSchema(z.object({ normalizedPath: z.string() }), z.string()),
  },
  ping: {
    input: z.string(),
    output: z.string(),
  },
  restartApp: {
    input: z.void(),
    output: RestartAppResultSchema,
  },
  /**
   * Open a path in the user's configured code editor.
   * For SSH workspaces with useRemoteExtension enabled, uses Remote-SSH extension.
   *
   * @param workspaceId - The workspace (used to determine if SSH and get remote host)
   * @param targetPath - The path to open (workspace directory or specific file)
   * @param editorConfig - Editor configuration from user settings
   */
  openInEditor: {
    input: z.object({
      workspaceId: z.string(),
      targetPath: z.string(),
      editorConfig: EditorConfigSchema,
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  /**
   * Record that the user is opening this workspace in an external editor (built-in deep link
   * or custom command). External editors are untrackable once open, so model-driven snapshot
   * archives consult this durable record; refuses while the workspace is being archived.
   * Called by the renderer before launching editor deep links (custom-editor opens record on
   * the backend openInEditor route itself).
   */
  recordEditorOpen: {
    // launchToken is generated by the CLIENT before admission so it survives response loss:
    // if the backend commits the reservation but the connection drops before the response
    // arrives, the renderer still knows the token and can redeem rollbackEditorOpen for the
    // launch that never happened.
    input: z.object({
      workspaceId: z.string(),
      launchToken: z.string().min(1).max(128),
      // An SSH checkout path the editor opens; one under `~` comes back resolved on the host.
      remotePath: z.string().nullish(),
    }),
    output: ResultSchema(z.object({ remotePath: z.string() }).nullish(), z.string()),
  },
  /**
   * Undo a recordEditorOpen whose deep-link launch provably never happened (the renderer's
   * placeholder window was closed before navigation), so the durable editor-open marker
   * cannot permanently gate model-driven snapshot/Coder-stop archives. Idempotent.
   */
  rollbackEditorOpen: {
    input: z.object({
      workspaceId: z.string(),
      launchToken: z.string(),
    }),
    output: ResultSchema(z.void(), z.string()),
  },
  getLogPath: {
    input: z.void(),
    output: z.object({ path: z.string() }),
  },
  clearLogs: {
    input: z.void(),
    output: z.object({
      success: z.boolean(),
      error: z.string().nullish(),
    }),
  },
  subscribeLogs: {
    input: z.object({
      level: LogLevelSchema.nullish(),
    }),
    output: eventIterator(
      z.discriminatedUnion("type", [
        z.object({
          type: z.literal("snapshot"),
          epoch: z.number(),
          entries: z.array(
            z.object({
              timestamp: z.number(),
              level: LogLevelSchema,
              message: z.string(),
              location: z.string(),
            })
          ),
        }),
        z.object({
          type: z.literal("append"),
          epoch: z.number(),
          entries: z.array(
            z.object({
              timestamp: z.number(),
              level: LogLevelSchema,
              message: z.string(),
              location: z.string(),
            })
          ),
        }),
        z.object({
          type: z.literal("reset"),
          epoch: z.number(),
        }),
      ])
    ),
  },
};

// Menu events (main→renderer notifications)
export const menu = {
  onOpenSettings: {
    input: z.void(),
    output: eventIterator(z.void()),
  },
};

// Voice input (transcription via OpenAI Whisper)
export const voice = {
  transcribe: {
    input: z.object({ audioBase64: z.string() }),
    output: ResultSchema(z.string(), z.string()),
  },
};

const DesktopPrereqStatusSchema = z.discriminatedUnion("available", [
  z.object({
    available: z.literal(true),
  }),
  z.object({
    available: z.literal(false),
    reason: z.enum(["unsupported_platform", "startup_failed", "binary_not_found"]),
  }),
]);

const DesktopCapabilitySchema = z.discriminatedUnion("available", [
  z.object({
    available: z.literal(true),
    width: z.number(),
    height: z.number(),
    sessionId: z.string(),
    sharedDesktop: z.object({ ownerWorkspaceId: z.string(), ownerName: z.string() }).optional(),
  }),
  z.object({
    available: z.literal(false),
    reason: z.enum([
      "disabled",
      "unsupported_platform",
      "unsupported_runtime",
      "startup_failed",
      "binary_not_found",
    ]),
  }),
]);

const DesktopWindowInputSchema = z.object({
  workspaceId: z.string().min(1),
  instanceId: z.string().min(1),
});
const DesktopWindowStateSchema = z.object({ instanceId: z.string().min(1) });

export const DesktopViewerEventSchema = z.object({
  type: z.enum(["ready", "release"]),
  viewerId: z.string().min(1),
});

export const desktop = {
  /**
   * The pane may name its registration (`viewerId`, a fresh UUID) so it knows the identity
   * before `ready` arrives and can give it up definitively even if it unmounts in between;
   * an id already registered is refused. Omitted, the backend assigns one.
   */
  watchViewer: {
    input: z.object({ workspaceId: z.string().min(1), viewerId: z.string().min(1).nullish() }),
    output: eventIterator(DesktopViewerEventSchema),
  },
  acknowledgeViewerRelease: {
    input: z.object({ viewerId: z.string().min(1) }),
    output: z.void(),
  },
  /**
   * A pane settling in a terminal state (unavailable desktop, first connection failed) gives up
   * its viewer registration definitively: unlike a dropped subscription, no attachment grace
   * should keep the workspace counted as attached afterwards.
   */
  detachViewer: {
    input: z.object({ viewerId: z.string().min(1) }),
    output: z.void(),
  },
  openWindow: {
    input: DesktopWindowInputSchema,
    output: DesktopWindowStateSchema,
  },
  closeWindow: {
    input: DesktopWindowInputSchema,
    output: z.void(),
  },
  getWindow: {
    input: z.object({ workspaceId: z.string().min(1) }),
    output: DesktopWindowStateSchema.nullable(),
  },
  getPrereqStatus: {
    input: z.void(),
    output: DesktopPrereqStatusSchema,
  },
  getCapability: {
    input: z.object({ workspaceId: z.string() }),
    output: DesktopCapabilitySchema,
  },
  /**
   * `viewerId` is the pane's ready viewer registration (see watchViewer): the bridge opened with
   * this bootstrap is attributed to it, so detachViewer can retract that bridge's grace too.
   */
  getBootstrap: {
    input: z.object({ workspaceId: z.string(), viewerId: z.string().min(1).nullish() }),
    output: z.object({
      capability: DesktopCapabilitySchema,
      bridgePath: z.string().optional(),
      token: z.string().optional(),
      localBridgeBaseUrl: z.string().optional(),
    }),
  },
};

export const ssh = {
  prompt: {
    subscribe: {
      input: z.void(),
      output: eventIterator(SshPromptEventSchema),
    },
    respond: {
      input: SshPromptResponseInputSchema,
      output: ResultSchema(z.void(), z.string()),
    },
  },
};
