import type { RestartBlocker } from "@/common/orpc/types";
import { inFlightProcedureCount } from "@/node/orpc/inFlightProcedures";
import { inProcessWorkflowWorkspaceCount } from "@/node/services/workflows/workflowArchiveAdmission";
import assert from "@/common/utils/assert";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import {
  createArtifactInteractionDeps,
  listWorkspacesWithPendingInteractions,
  replayPendingArtifactInteractions,
} from "@/node/services/artifactInteractions";
import { log } from "@/node/services/log";
import { installBrotliResponseGuard } from "@/node/utils/network/brotliResponseGuard";
import type { Config, ConfigStores, WorkspaceSessionLocator } from "@/node/config";
import type { FileLeaseManager, ProvidersConfigStore, SecretsStore } from "@/node/config";
import { SLOW_STARTUP_WARN_THRESHOLD_MS } from "@/constants/startup";
import {
  SESSION_TAPE_FLUSH_TIMEOUT_MS,
  STARTUP_HOUSEKEEPING_JOIN_TIMEOUT_MS,
  STARTUP_STEP_TIMEOUT_MS,
} from "@/constants/terminationTimeouts";
import { WorkspaceCliHost } from "@/node/orpc/workspaceCliHost";
import type { CoreServices } from "@/node/services/coreServices";
import type { DesktopWindowManager } from "@/desktop/desktopWindowManager";
import type { ComputerUseService } from "@/node/services/computerUse/computerUseService";
import type { ComputerUseHostBridge } from "@/node/services/computerUse/hostBridge";
import type { TerminalWindowManager } from "@/desktop/terminalWindowManager";
import type { ProjectService } from "@/node/services/projectService";
import type { CodexOauthService } from "@/node/services/codexOauthService";
import type { CoderOauthService } from "@/node/services/coderOauthService";
import type { CopilotOauthService } from "@/node/services/copilotOauthService";
import type { TerminalService } from "@/node/services/terminalService";
import type { BackupService } from "@/node/services/backup/backupService";
import type { EditorService } from "@/node/services/editorService";
import type { WindowService } from "@/node/services/windowService";
import type { UpdateService } from "@/node/services/updateService";
import type { TokenizerService } from "@/node/services/tokenizerService";
import type { InstructionsService } from "@/node/services/instructionsService";
import type { ServerService } from "@/node/services/serverService";
import type { MenuEventService } from "@/node/services/menuEventService";
import type { VoiceService } from "@/node/services/voiceService";
import type { TelemetryService } from "@/node/services/telemetryService";
import type { BrowserBridgeServer } from "@/node/services/browser/BrowserBridgeServer";
import type { AgentBrowserSessionDiscoveryService } from "@/node/services/browser/AgentBrowserSessionDiscoveryService";
import type { BrowserBridgeTokenManager } from "@/node/services/browser/BrowserBridgeTokenManager";
import type { BrowserControlService } from "@/node/services/browser/BrowserControlService";
import type { BrowserSessionStateHub } from "@/node/services/browser/BrowserSessionStateHub";
import type { DevToolsService } from "@/node/services/devToolsService";
import type { ReviewStateService } from "@/node/services/reviewStateService";
import type { DraftService } from "@/node/services/draftService";
import type { SessionTimingService } from "@/node/services/sessionTimingService";
import type { TimelineService } from "@/node/services/timelineService";
import type { AnalyticsService } from "@/node/services/analytics/analyticsService";
import type { HistoryIndexService } from "@/node/services/historyIndex/historyIndexService";
import type { ExperimentsService } from "@/node/services/experimentsService";
import { FlightRecorder } from "@/node/services/perf/flightRecorder";
import {
  getXumPerfCapturesDir,
  getXumPerfReportsDir,
  getXumPerfTapesDir,
} from "@/common/constants/paths";
import { createBackendCpuProfiler } from "@/node/services/perf/backendCpuProfiler";
import { PerfCaptureService } from "@/node/services/perf/perfCaptureService";
import { AgentResourceLimitsService } from "@/node/services/agentResourceLimits/agentResourceLimitsService";
import { askUserQuestionManager } from "@/node/services/askUserQuestionManager";
import { AgentSandboxService } from "@/node/services/agentSandbox/agentSandboxService";
import { PerfReportService } from "@/node/services/perf/perfReportService";
import type { WorkspaceMcpOverridesService } from "@/node/services/workspaceMcpOverridesService";
import type { AgentPluginInstallService } from "@/node/services/agentPlugins/installService";
import type { McpOauthService } from "@/node/services/mcpOauthService";
import type { HeartbeatService } from "@/node/services/heartbeatService";
import type { AgentStatusService } from "@/node/services/agentStatusService";
import type { BashAiProxyService } from "@/node/services/bashAiProxy/bashAiProxyService";
import { appCredentialBroker } from "@/node/services/credentialBroker/appCredentialBroker";
import { CredentialSealer } from "@/node/services/credentialBroker/credentialSealer";
import { sealProviderCredentials } from "@/node/services/credentialBroker/sealProviderCredentials";
import type { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import type {
  IdleCompactionService,
  IdleCleanupService,
} from "@/node/services/idleCompactionService";
import type { IdleDispatcher } from "@/node/services/idleDispatcher";
import type { CoderService } from "@/node/services/coderService";
import type { SshPromptService } from "@/node/services/sshPromptService";
import type { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import type { ServerAuthService } from "@/node/services/serverAuthService";
import type { DesktopBridgeServer } from "@/node/services/desktop/DesktopBridgeServer";
import type { DesktopSessionManager } from "@/node/services/desktop/DesktopSessionManager";
import type { DesktopTokenManager } from "@/node/services/desktop/DesktopTokenManager";
import type { ORPCContext } from "@/node/orpc/context";
import { Duration, Effect } from "effect";
import type { Scope } from "effect";
import { AppFiberScopeTag } from "@/node/services/di/appFiberScope";
import {
  closeScopeBounded,
  disposeAppRuntime,
  makeAppRuntime,
  type AppRuntime,
} from "@/node/services/di/appRuntime";
import { AppLive } from "@/node/services/di/layers/app";
import { shutdownStep } from "@/node/services/shutdownStep";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { setRelaxedSessionFileDurability } from "@/node/services/sessionFiles/nodeSessionFiles";
import { stopSessionTapeCaptures } from "@/node/services/sessionTapes/sessionTapeRecorder";
import {
  SessionTapeFolderService,
  type SessionTapesFolderRevealer,
} from "@/node/services/sessionTapes/sessionTapeFolderService";
import {
  AgentBrowserSessionDiscovery,
  AgentPluginInstall,
  AgentStatus,
  BashAiProxy,
  AI,
  Analytics,
  HistoryIndex,
  BackgroundProcessManagerTag,
  XumToolBridge,
  Backup,
  BrowserBridgeServerTag,
  BrowserBridgeTokenManagerTag,
  BrowserControl,
  BrowserSessionStateHubTag,
  Coder,
  CoderOauth,
  CodexOauth,
  ConfigTag,
  CopilotOauth,
  DesktopBridgeServerTag,
  DesktopSessionManagerTag,
  ComputerUseServiceTag,
  DesktopTokenManagerTag,
  DevTools,
  ReviewState,
  Drafts,
  Editor,
  Experiments,
  Evaluation,
  ExtensionMetadata,
  FileLeaseManagerTag,
  Heartbeat,
  History,
  IdleCompaction,
  IdleCleanup,
  IdleDispatcherTag,
  InitStateManagerTag,
  Instructions,
  MCPConfig,
  McpOauth,
  MCPServerManagerTag,
  Memory,
  MemoryConsolidation,
  MemoryMeta,
  MenuEvent,
  Project,
  Provider,
  ProvidersConfigStoreTag,
  QuickJSRuntimeFactoryTag,
  SecretsStoreTag,
  Server,
  ServerAuth,
  SessionLocatorTag,
  SessionTiming,
  SessionUsage,
  SshPrompt,
  StreamManagerTag,
  Task,
  Telemetry,
  Terminal,
  Timeline,
  Tokenizer,
  Update,
  Voice,
  WindowTag,
  Workspace,
  WorkspaceGoal,
  WorkspaceMcpOverrides,
  TurnRequestBuilderBindingsTag,
  WorkspaceTurnManagerTag,
  type AppTags,
} from "@/node/services/di/tags";
import { sandboxApprovalManager } from "@/node/services/agentSandbox/sandboxApprovalManager";

/**
 * A startup step of `ServiceContainer.initializeCore()` did not settle within
 * `STARTUP_STEP_TIMEOUT_MS`. For a hard step this rejects `initializeCore()`
 * like any other step failure, so the roots' existing startup-failure paths
 * apply unchanged; `name` is set explicitly so their default `Error`
 * formatting (desktop "Startup Failed" dialog, `Failed to initialize server:`
 * line) shows the class together with the step. A best-effort step only logs
 * it (see `StartupStep.bestEffort`).
 */
export class StartupStepTimeoutError extends Error {
  constructor(
    readonly step: string,
    readonly timeoutMs: number
  ) {
    super(`${step} exceeded ${timeoutMs} ms`);
    this.name = "StartupStepTimeoutError";
  }
}

interface StartupStep {
  /** `stepDurationsMs` key of the startup completion log and `StartupStepTimeoutError.step`. */
  readonly name: string;
  readonly run: () => Promise<void>;
  /**
   * Log and continue with the next step instead of rejecting `initializeCore()` when this step
   * fails or exceeds `STARTUP_STEP_TIMEOUT_MS`. For work that should land before IPC/HTTP mount
   * but must not keep the app from starting (the one-shot providers.jsonc migration, agent-task
   * recovery); the abandoned step keeps running as a plain promise exactly like a timed-out hard
   * step. Absent means hard: the step is mandatory and a failure stops startup.
   */
  readonly bestEffort?: boolean;
}

/**
 * ServiceContainer - Central dependency container for all backend services.
 *
 * Every service is built by the Effect Layer graph (`di/layers/app.ts`: the
 * stores, the runtime seams, the cross-cutting services, the core graph shared
 * with the CLI roots, and the desktop group layers with their wiring). The
 * constructor builds that graph once, eagerly and synchronously, and exposes
 * the services as plain fields for the ORPC context; startup (`initialize()`)
 * and the hand-ordered teardown (`dispose()`/`shutdown()`) stay here (DI
 * contract in `di/appRuntime.ts`).
 */
export class ServiceContainer {
  public readonly runtime: AppRuntime<AppTags>;
  /**
   * Supervised fiber scope owned by the runtime (`di/appFiberScope.ts`).
   * Closed early in `dispose()`; no production occupant yet.
   */
  public readonly appFiberScope: Scope.Closeable;
  public readonly workflowRuntimeFactory: QuickJSRuntimeFactory;
  public readonly config: Config;
  public readonly sessionLocator: WorkspaceSessionLocator;
  public readonly providersConfigStore: ProvidersConfigStore;
  public readonly secretsStore: SecretsStore;
  public readonly fileLeaseManager: FileLeaseManager;
  // Core services — built by the shared core graph layer (`di/layers/core.ts`;
  // the same definitions back the `xum run`/`xum workflow` roots)
  private readonly historyService: CoreServices["historyService"];
  public readonly aiService: CoreServices["aiService"];
  public readonly streamManager: CoreServices["streamManager"];
  public readonly initStateManager: CoreServices["initStateManager"];
  public readonly workspaceService: CoreServices["workspaceService"];
  public readonly taskService: CoreServices["taskService"];
  public readonly workspaceTurnManager: CoreServices["workspaceTurnManager"];
  public readonly providerService: CoreServices["providerService"];
  public readonly mcpConfigService: CoreServices["mcpConfigService"];
  public readonly mcpServerManager: CoreServices["mcpServerManager"];
  public readonly sessionUsageService: CoreServices["sessionUsageService"];
  public readonly evaluationService: CoreServices["evaluationService"];
  public readonly workspaceGoalService: CoreServices["workspaceGoalService"];
  public readonly memoryService: CoreServices["memoryService"];
  public readonly memoryMetaService: CoreServices["memoryMetaService"];
  public readonly memoryConsolidationService: CoreServices["memoryConsolidationService"];
  private readonly extensionMetadata: CoreServices["extensionMetadata"];
  public readonly backgroundProcessManager: CoreServices["backgroundProcessManager"];
  // Desktop-only services (`di/layers/desktop.ts`)
  public readonly projectService: ProjectService;
  public readonly codexOauthService: CodexOauthService;
  public readonly coderOauthService: CoderOauthService;
  public readonly copilotOauthService: CopilotOauthService;
  public readonly backupService: BackupService;
  public readonly terminalService: TerminalService;
  public readonly editorService: EditorService;
  public readonly windowService: WindowService;
  public readonly updateService: UpdateService;
  public readonly tokenizerService: TokenizerService;
  public readonly instructionsService: InstructionsService;
  public readonly serverService: ServerService;
  public readonly menuEventService: MenuEventService;
  public readonly voiceService: VoiceService;
  public readonly mcpOauthService: McpOauthService;
  public readonly workspaceMcpOverridesService: WorkspaceMcpOverridesService;
  public readonly agentPluginInstallService: AgentPluginInstallService;
  public readonly telemetryService: TelemetryService;
  public readonly sessionTimingService: SessionTimingService;
  public readonly timelineService: TimelineService;
  public readonly devToolsService: DevToolsService;
  public readonly reviewStateService: ReviewStateService;
  public readonly draftService: DraftService;
  public readonly browserSessionDiscoveryService: AgentBrowserSessionDiscoveryService;
  public readonly browserBridgeTokenManager: BrowserBridgeTokenManager;
  public readonly browserBridgeServer: BrowserBridgeServer;
  public readonly browserControlService: BrowserControlService;
  public readonly browserSessionStateHub: BrowserSessionStateHub;
  public readonly analyticsService: AnalyticsService;
  public readonly historyIndexService: HistoryIndexService;
  public readonly experimentsService: ExperimentsService;
  // Opt-in perf flight recorder (experiment perfFlightRecorder). Constructed directly (no DI
  // tag): it has no dependencies, and construction creates no observers or timers.
  public readonly perfFlightRecorder = new FlightRecorder();
  // Triggered CPU profiles after recorder trips (same experiment). Holds no listener while off.
  public readonly perfCaptures: PerfCaptureService;
  // "Report slowness" bundles (same experiment): writes only when asked.
  public readonly perfReports: PerfReportService;
  public readonly sessionTapes: SessionTapeFolderService;
  // Constructed directly (no DI tag): it needs only the config and holds one config listener.
  public readonly agentResourceLimits: AgentResourceLimitsService;
  public readonly agentSandbox: AgentSandboxService;
  public readonly coderService: CoderService;
  public readonly serverAuthService: ServerAuthService;
  public readonly desktopSessionManager: DesktopSessionManager;
  public readonly computerUseService: ComputerUseService;
  public readonly desktopTokenManager: DesktopTokenManager;
  public readonly desktopBridgeServer: DesktopBridgeServer;
  public readonly sshPromptService: SshPromptService;
  public readonly idleCompactionService: IdleCompactionService;
  public readonly idleCleanupService: IdleCleanupService;
  public readonly idleDispatcher: IdleDispatcher;
  public readonly heartbeatService: HeartbeatService;
  public readonly agentStatusService: AgentStatusService;
  public readonly bashAiProxy: BashAiProxyService;
  public readonly credentialSealer = new CredentialSealer(async () => {
    const result = await sealProviderCredentials({
      broker: appCredentialBroker,
      store: this.providersConfigStore,
      leases: this.fileLeaseManager,
    });
    if (result.status.state !== "protected") return result;
    const mcp = await this.mcpOauthService.sealCredentials(appCredentialBroker);
    const kept = mcp.kept.map(({ serverUrl, reason }) => ({
      provider: serverUrl,
      field: "MCP sign-in",
      reason,
    }));
    return { ...result, sealed: result.sealed + mcp.sealed, kept: [...result.kept, ...kept] };
  });
  public readonly workspaceCli: WorkspaceCliHost;
  public readonly xumToolBridge: XumToolBridgeService;
  // Shared between initializeCore() and runStartupHousekeeping() so the completion log still
  // reports every step and the total wall time from the start of core init.
  private startupStartedAt: number | undefined;
  private readonly startupStepDurationsMs: Record<string, number> = {};
  // Aborted by dispose(): background startup housekeeping must stop at its next step boundary
  // and never start periodic services against services that are being torn down.
  private readonly startupHousekeepingAbort = new AbortController();
  // Retained so dispose() can wait for the in-flight housekeeping step to settle (bounded)
  // before tearing down the services it is using.
  private startupHousekeepingSettled: Promise<void> | null = null;
  // Settles when the latest task recovery run settles, even one the startup bound abandoned:
  // housekeeping and the periodic services must not overlap the recovery transitions.
  private taskRecoverySettled: Promise<void> = Promise.resolve();

  private readonly questionChangeListener = (workspaceId: string): void => {
    void this.workspaceService.emitPendingQuestionActivity(workspaceId);
  };
  /**
   * The in-flight (or completed) `dispose()` teardown. Every caller shares it,
   * so a concurrent or repeated dispose() (the desktop's two before-quit
   * paths, tests' dispose-then-shutdown) awaits the one sequence instead of
   * re-running steps — in particular it cannot observe the AppFiberScope as
   * already closed and start tearing down dependencies while the first call
   * is still awaiting the scope's fibers.
   */
  private disposePromise: Promise<void> | null = null;

  constructor(stores: ConfigStores) {
    // Desktop, `xum server` and ACP all build this before any service can fetch (#7358).
    installBrotliResponseGuard();
    // Built eagerly and synchronously: a layer body that throws fails the
    // constructor, like any service constructor did before the graph existed.
    this.runtime = makeAppRuntime(AppLive(stores));
    const get = this.runtime.get;
    this.appFiberScope = get(AppFiberScopeTag);
    this.workflowRuntimeFactory = get(QuickJSRuntimeFactoryTag);
    this.config = get(ConfigTag);
    this.agentResourceLimits = new AgentResourceLimitsService(this.config);
    this.agentSandbox = new AgentSandboxService(this.config);
    this.perfCaptures = new PerfCaptureService({
      dir: getXumPerfCapturesDir(this.config.rootDir),
      recorder: this.perfFlightRecorder,
      backendProfiler: createBackendCpuProfiler(),
    });
    this.perfReports = new PerfReportService({
      reportsDir: getXumPerfReportsDir(this.config.rootDir),
      capturesDir: getXumPerfCapturesDir(this.config.rootDir),
      recorder: this.perfFlightRecorder,
      captures: this.perfCaptures,
      // Read at call time: experimentsService is assigned later in this constructor.
      isExperimentEnabled: (experimentId) =>
        this.experimentsService.isExperimentEnabled(experimentId),
    });
    this.sessionTapes = new SessionTapeFolderService({
      dir: getXumPerfTapesDir(this.config.rootDir),
    });
    this.sessionLocator = get(SessionLocatorTag);
    this.providersConfigStore = get(ProvidersConfigStoreTag);
    this.secretsStore = get(SecretsStoreTag);
    this.fileLeaseManager = get(FileLeaseManagerTag);
    this.historyService = get(History);
    this.aiService = get(AI);
    this.streamManager = get(StreamManagerTag);
    this.initStateManager = get(InitStateManagerTag);
    this.workspaceService = get(Workspace);
    // The sidebar shows a waiting question of every workspace, not only of the open chat.
    askUserQuestionManager.onPendingChange = this.questionChangeListener;
    this.taskService = get(Task);
    this.workspaceTurnManager = get(WorkspaceTurnManagerTag);
    this.providerService = get(Provider);
    this.mcpConfigService = get(MCPConfig);
    this.mcpServerManager = get(MCPServerManagerTag);
    this.sessionUsageService = get(SessionUsage);
    this.evaluationService = get(Evaluation);
    this.workspaceGoalService = get(WorkspaceGoal);
    this.memoryService = get(Memory);
    this.memoryMetaService = get(MemoryMeta);
    this.memoryConsolidationService = get(MemoryConsolidation);
    this.extensionMetadata = get(ExtensionMetadata);
    this.backgroundProcessManager = get(BackgroundProcessManagerTag);
    this.projectService = get(Project);
    this.codexOauthService = get(CodexOauth);
    this.coderOauthService = get(CoderOauth);
    this.copilotOauthService = get(CopilotOauth);
    this.backupService = get(Backup);
    this.terminalService = get(Terminal);
    this.editorService = get(Editor);
    this.windowService = get(WindowTag);
    this.updateService = get(Update);
    this.tokenizerService = get(Tokenizer);
    this.instructionsService = get(Instructions);
    this.serverService = get(Server);
    this.menuEventService = get(MenuEvent);
    this.voiceService = get(Voice);
    this.mcpOauthService = get(McpOauth);
    this.workspaceMcpOverridesService = get(WorkspaceMcpOverrides);
    this.agentPluginInstallService = get(AgentPluginInstall);
    this.telemetryService = get(Telemetry);
    this.sessionTimingService = get(SessionTiming);
    this.timelineService = get(Timeline);
    this.devToolsService = get(DevTools);
    this.reviewStateService = get(ReviewState);
    this.draftService = get(Drafts);
    this.browserSessionDiscoveryService = get(AgentBrowserSessionDiscovery);
    this.browserBridgeTokenManager = get(BrowserBridgeTokenManagerTag);
    this.browserBridgeServer = get(BrowserBridgeServerTag);
    this.browserControlService = get(BrowserControl);
    this.browserSessionStateHub = get(BrowserSessionStateHubTag);
    this.analyticsService = get(Analytics);
    this.historyIndexService = get(HistoryIndex);
    this.experimentsService = get(Experiments);
    this.coderService = get(Coder);
    this.serverAuthService = get(ServerAuth);
    this.desktopSessionManager = get(DesktopSessionManagerTag);
    this.computerUseService = get(ComputerUseServiceTag);
    this.desktopTokenManager = get(DesktopTokenManagerTag);
    this.desktopBridgeServer = get(DesktopBridgeServerTag);
    this.sshPromptService = get(SshPrompt);
    this.idleCompactionService = get(IdleCompaction);
    this.idleCleanupService = get(IdleCleanup);
    this.idleDispatcher = get(IdleDispatcherTag);
    this.heartbeatService = get(Heartbeat);
    this.agentStatusService = get(AgentStatus);
    this.bashAiProxy = get(BashAiProxy);
    this.xumToolBridge = get(XumToolBridge);
    this.workspaceCli = new WorkspaceCliHost(
      {
        config: this.config,
        historyService: this.historyService,
        workspaceService: this.workspaceService,
        aiService: this.aiService,
        initStateManager: this.initStateManager,
        taskService: this.taskService,
      },
      this.xumToolBridge,
      this.serverService
    );
    assert(
      new Set(this.startupCoreSteps.map((step) => step.name)).size === this.startupCoreSteps.length,
      "startupCoreSteps names must be unique (they key stepDurationsMs)"
    );
  }

  async initialize(): Promise<void> {
    await this.initializeCore();
    await this.runStartupHousekeeping();
  }

  private async recordStartupStep<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const stepStartedAt = Date.now();
    try {
      return await fn();
    } finally {
      this.startupStepDurationsMs[name] = Date.now() - stepStartedAt;
    }
  }

  /**
   * The startup steps that run before IPC/HTTP mount, in order: everything request handling
   * depends on, plus agent-task restart recovery. Every step but the one marked `bestEffort` is
   * mandatory — a failure stops startup — and every name is a `stepDurationsMs` key of the
   * `[startup] ServiceContainer.initialize completed` line (and the `step` of a
   * `StartupStepTimeoutError`), so names and order are an observability contract. Work that
   * scales with deployment size belongs in runStartupHousekeeping(), not here.
   */
  private readonly startupCoreSteps: readonly StartupStep[] = [
    { name: "extensionMetadata.initialize", run: () => this.extensionMetadata.initialize() },
    { name: "telemetryService.initialize", run: () => this.telemetryService.initialize() },
    // One-shot providers.jsonc migration; ordered before IPC/HTTP mount so no client reads or
    // edits the coder section's pre-migration model list. Best-effort: it is internally
    // non-throwing and the OAuth writers finish a migration that did not land, so a stuck
    // providers-file lock must delay startup by at most the step timeout, never fail it.
    {
      name: "coderOauthService.separateDiscoveredModels",
      run: () => this.coderOauthService.separateDiscoveredModelsOnce(),
      bestEffort: true,
    },
    // After the coder migration, which rewrites the same file. The subscription covers a key that
    // the user enters later, and one that a hand edit or an older Xum puts in the file.
    {
      name: "credentialSealer.run",
      run: () => {
        this.providerService.onConfigChanged(() => void this.credentialSealer.run());
        this.mcpOauthService.onCredentialsSaved = () => void this.credentialSealer.run();
        return this.credentialSealer.run();
      },
      bestEffort: true,
    },
    {
      name: "experimentsService.initialize",
      run: async () => {
        await this.experimentsService.initialize();
        this.syncPerfFlightRecorder();
        this.experimentsService.onChange(() => this.syncSessionFileDurability());
        this.syncSessionFileDurability();
      },
    },
    // Bash commands that outlived a restart still hold the proxy URL and key: bind the saved
    // port again before clients connect. Best-effort: a proxy problem never blocks startup.
    { name: "bashAiProxy.restore", run: () => this.bashAiProxy.restore(), bestEffort: true },
    // #7621: a trust change from `xum trust` or another config.json writer drops the remote
    // plugin snapshots. Never throws (best-effort anyway).
    {
      name: "projectService.watchProjectTrust",
      run: () => Promise.resolve(this.projectService.watchProjectTrust()),
      bestEffort: true,
    },
    // Before task recovery, so commands of recovered tasks start under the agent resource limit.
    // Best-effort: a limit that cannot apply is reported in Settings and never blocks startup.
    {
      name: "agentResourceLimits.start",
      run: () => this.agentResourceLimits.start(),
      bestEffort: true,
    },
    // Before task recovery, so commands of recovered tasks start in the sandbox. Starting srt
    // cannot block startup: sandboxed commands fail closed until it starts.
    {
      name: "agentSandbox.start",
      run: () => this.agentSandbox.start(),
      bestEffort: true,
    },
    // After agentSandbox.start: a durable watcher's run that Xum starts again must start under the
    // published sandbox policy (Codex security review).
    {
      name: "workspaceService.startDurableWatchers",
      run: () => Promise.resolve(this.workspaceService.startDurableWatchers()),
      bestEffort: true,
    },
    // Best-effort: a slow or failing recovery (e.g. a large instance re-launching many tasks)
    // must not keep the server from starting, and a fatal timeout crash-loops under a supervisor
    // that restarts xum, re-driving the same partial recovery each time. The listener still waits
    // for it within the step bound (sub-second normally), so clients do not race recovery in the
    // common case; past the bound it keeps running and runStartupHousekeeping() waits for it.
    {
      name: "taskService.recoverInterruptedTasks",
      run: () => {
        // Same dispose-aborted signal as housekeeping: a recovery outliving the step bound must
        // not keep reserving or re-driving tasks once shutdown began.
        const recovery = this.taskService.recoverInterruptedTasks({
          signal: this.startupHousekeepingAbort.signal,
        });
        this.taskRecoverySettled = recovery.then(
          () => undefined,
          () => undefined
        );
        return recovery;
      },
      bestEffort: true,
    },
  ];

  /**
   * Runs `startupCoreSteps` on the app runtime (startup contract in di/appRuntime.ts). The
   * server entry point awaits this before binding its listener so task recovery normally finishes
   * before any client can stop, resume, or send to a task (see TaskService.recoverInterruptedTasks);
   * a recovery past the step bound keeps running while startup continues. The per-workspace
   * housekeeping lives in runStartupHousekeeping().
   *
   * Rejects with the failing step's own error (identity preserved — a synchronous throw included)
   * or with a `StartupStepTimeoutError` once a step exceeds `STARTUP_STEP_TIMEOUT_MS` on the
   * runtime clock; later steps do not run. A `bestEffort` step is the exception: its failure or
   * timeout is logged and the next step runs. A timed-out step keeps running as a plain promise
   * (nothing here observes its result afterwards), which is why every root runs the bounded
   * `dispose()` before exiting on a rejected startup. Not re-entrancy guarded: a second call
   * re-runs the steps, as the plain promise chain did.
   */
  async initializeCore(): Promise<void> {
    assert(this.disposePromise === null, "ServiceContainer.initializeCore() after dispose()");
    await this.runtime.managed.runPromise(this.startupCoreEffect());
  }

  private startupCoreEffect(): Effect.Effect<void, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    return Effect.gen(function* () {
      self.startupStartedAt = Date.now();
      log.info("[startup] ServiceContainer.initialize starting");
      for (const step of self.startupCoreSteps) {
        yield* self.timedStartupStep(step);
      }
    });
  }

  /**
   * One startup step as an effect. `tryPromise` with an identity catch keeps the rejection
   * reason as the failure; the `async` thunk turns a synchronous throw into the same path.
   * `timeoutOrElse` (not `timeout` + `catchTag`: the error channel is `unknown`, which
   * `catchTag` cannot narrow) races the wait against the runtime clock and interrupts only the
   * wait — the zero-arity thunk gets no AbortSignal, so the promise keeps running and its
   * eventual settlement is a no-op on the exited fiber (`tryPromise` keeps a rejection handler
   * attached, so a late rejection is never unhandled). The duration is recorded when the wait
   * ends — settled, failed, or abandoned at the timeout — never by the abandoned step later.
   */
  private timedStartupStep(step: StartupStep): Effect.Effect<void, unknown> {
    return Effect.suspend(() => {
      const stepStartedAt = Date.now();
      const timed = Effect.tryPromise({
        try: async () => step.run(),
        catch: (error: unknown) => error,
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(STARTUP_STEP_TIMEOUT_MS),
          // Fatal on purpose for a hard step — the same exit path a throwing step already takes
          // on every root (desktop "Startup Failed" dialog, server/ACP log-and-exit). These are
          // the steps request handling depends on (#4058). The "startup must never crash the
          // app" rule governs the best-effort work (runStartupHousekeeping() and the `bestEffort`
          // steps, task recovery included), which stays non-fatal;
          // this bound only turns an indefinite hang (splash pinned, listener never bound, no
          // dispose) into the existing failure path.
          orElse: () =>
            Effect.fail(new StartupStepTimeoutError(step.name, STARTUP_STEP_TIMEOUT_MS)),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            this.startupStepDurationsMs[step.name] = Date.now() - stepStartedAt;
          })
        )
      );
      if (!step.bestEffort) {
        return timed;
      }
      // Same bound, different outcome: the failure or timeout is logged and startup continues.
      return timed.pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log.error(`[startup] best-effort step ${step.name} did not complete`, { error });
          })
        )
      );
    });
  }

  /**
   * Startup housekeeping that scales with the number of workspaces (chat restart retries and
   * orphan sweeps, reported-task patch and cleanup passes, terminal-attention sweeps), then the
   * periodic services. The server runs it after its listener is bound, so every step re-checks
   * live state before mutating; dispose() cancels it at the next step boundary and waits
   * (bounded) for the step in flight to settle.
   */
  runStartupHousekeeping(): Promise<void> {
    const housekeeping = this.runStartupHousekeepingSteps();
    this.startupHousekeepingSettled = housekeeping.then(
      () => undefined,
      () => undefined
    );
    return housekeeping;
  }

  private async runStartupHousekeepingSteps(): Promise<void> {
    const housekeepingStartedAt = Date.now();
    const signal = this.startupHousekeepingAbort.signal;
    // A task recovery that outlived its startup bound is still mutating task state: wait for it
    // (or for dispose) before the housekeeping passes and periodic services act on the same tasks.
    // Bounded again on the runtime clock: a permanently hung recovery must not disable the
    // periodic services for the server's lifetime, nor keep `initialize()` callers (ACP) waiting.
    const recoveryWait = this.runtime.managed
      .runPromise(
        Effect.promise(() => this.taskRecoverySettled).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: Duration.millis(STARTUP_STEP_TIMEOUT_MS),
            orElse: () => Effect.succeed(false),
          })
        )
      )
      .catch(() => true);
    const recoverySettled = await new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(true);
      signal.addEventListener("abort", () => resolve(true), { once: true });
      void recoveryWait.then(resolve);
    });
    if (!recoverySettled) {
      log.warn("[startup] Task recovery still running; starting housekeeping without it");
    }
    if (signal.aborted) {
      log.info("[startup] Startup housekeeping cancelled by dispose before it started");
      return;
    }
    // Housekeeping is best-effort and may run while the server is already serving requests: a
    // failing step must not skip the periodic services below (startup-time rule: never let
    // background housekeeping take the app down).
    // Kick off non-task chat restart recovery eagerly; task workspaces recover in TaskService.
    try {
      await this.recordStartupStep("workspaceService.initialize", () =>
        this.workspaceService.initialize({ signal })
      );
    } catch (error: unknown) {
      log.error("[startup] WorkspaceService recovery failed", { error });
    }
    if (signal.aborted) {
      log.info("[startup] Startup housekeeping cancelled by dispose before task housekeeping");
      return;
    }
    try {
      await this.recordStartupStep("taskService.runStartupHousekeeping", () =>
        this.taskService.runStartupHousekeeping({ signal })
      );
    } catch (error: unknown) {
      log.error("[startup] TaskService housekeeping failed", { error });
    }
    if (signal.aborted) {
      log.info("[startup] Startup housekeeping cancelled by dispose before periodic services");
      return;
    }

    const idleCompactionStartedAt = Date.now();
    // Start idle compaction checker
    this.idleCompactionService.start();
    this.startupStepDurationsMs["idleCompactionService.start"] =
      Date.now() - idleCompactionStartedAt;

    const idleCleanupStartedAt = Date.now();
    // Start idle cleanup checker (archived kept worktrees, per-project opt-in)
    this.idleCleanupService.startIdleCleanup();
    this.startupStepDurationsMs["idleCleanupService.start"] = Date.now() - idleCleanupStartedAt;

    const heartbeatStartedAt = Date.now();
    this.heartbeatService.start();
    this.startupStepDurationsMs["heartbeatService.start"] = Date.now() - heartbeatStartedAt;

    const agentStatusStartedAt = Date.now();
    this.agentStatusService.start();
    this.startupStepDurationsMs["agentStatusService.start"] = Date.now() - agentStatusStartedAt;

    // Project history index (session_history scope "project"): a newest-first backfill while
    // Agent Memory is on. It runs on its own worker and catches and logs its own failures.
    this.historyIndexService.startBackfill();

    // Dream launch sweep (PRD #3534): consolidate memory for workspaces idle
    // ≥24h with writes since their last run. Fire-and-forget after the await
    // chain — startup must never block or crash on background housekeeping.
    void this.extensionMetadata
      .getAllSnapshots()
      .then((snapshots) => {
        const recencyByWorkspace = new Map<string, number>();
        for (const [workspaceId, snapshot] of snapshots) {
          recencyByWorkspace.set(workspaceId, snapshot.recency);
        }
        return this.memoryConsolidationService.runLaunchSweep(recencyByWorkspace);
      })
      .catch((error: unknown) => {
        log.warn("[MemoryConsolidation] launch sweep failed", { error });
      });

    // Refresh xum-owned Coder SSH config in background (handles binary path changes on restart)
    // Skip getCoderInfo() to avoid caching "unavailable" if coder isn't installed yet
    void this.coderService.ensureMuxCoderSSHConfig().catch((error: unknown) => {
      log.warn("Background xum SSH config setup failed", { error });
    });

    // Artifact interactions confirmed before a restart but not yet delivered (M5b). Best-effort
    // and after the periodic services start: each replayed send awaits the workspace send path,
    // which has no bound, so a hung send must not keep idle compaction or heartbeats off.
    if (!signal.aborted && this.experimentsService.isExperimentEnabled(EXPERIMENT_IDS.ARTIFACTS)) {
      try {
        await this.recordStartupStep("artifactInteractions.replayPending", async () => {
          const deps = createArtifactInteractionDeps({
            config: this.config,
            workspaceService: this.workspaceService,
            historyService: this.historyService,
          });
          for (const workspaceId of await listWorkspacesWithPendingInteractions(
            this.config.sessionsDir
          )) {
            if (signal.aborted) return;
            await replayPendingArtifactInteractions(deps, workspaceId);
          }
        });
      } catch (error: unknown) {
        log.error("[startup] Artifact interaction replay failed", { error });
      }
    }

    const totalMs = Date.now() - (this.startupStartedAt ?? Date.now());
    const completedPayload = { totalMs, stepDurationsMs: this.startupStepDurationsMs };
    if (totalMs > SLOW_STARTUP_WARN_THRESHOLD_MS) {
      log.warn("[startup] ServiceContainer.initialize completed", completedPayload);
    } else {
      log.info("[startup] ServiceContainer.initialize completed", completedPayload);
    }

    // Retention cleanup must not delay recovery or starting periodic services.
    try {
      await this.recordStartupStep("workspaceService.cleanupArchivedDevToolsLogs", () =>
        this.workspaceService.cleanupArchivedDevToolsLogs({ signal })
      );
    } catch (error: unknown) {
      log.warn("[startup] Archived DevTools cleanup failed", { error });
    }
    log.info("[startup] ServiceContainer housekeeping settled", {
      durationMs: Date.now() - housekeepingStartedAt,
    });
  }

  /**
   * Build the ORPCContext from this container's services.
   * Centralizes the ServiceContainer → ORPCContext mapping so callers
   * (desktop/main.ts, cli/server.ts) don't duplicate a 30-field spread.
   */
  toORPCContext(): Omit<ORPCContext, "headers"> {
    return {
      // The runtime's built service context, consumed by Effect-native oRPC
      // handlers (`yield* MemoryMeta`; see src/node/orpc/effectContext.ts).
      "effect/context": this.runtime.context,
      workspaceCli: this.workspaceCli,
      workflowRuntimeFactory: this.workflowRuntimeFactory,
      config: this.config,
      sessionLocator: this.sessionLocator,
      providersConfigStore: this.providersConfigStore,
      secretsStore: this.secretsStore,
      fileLeaseManager: this.fileLeaseManager,
      aiService: this.aiService,
      historyService: this.historyService,
      streamManager: this.streamManager,
      initStateManager: this.initStateManager,
      projectService: this.projectService,
      workspaceService: this.workspaceService,
      taskService: this.taskService,
      providerService: this.providerService,
      codexOauthService: this.codexOauthService,
      coderOauthService: this.coderOauthService,
      copilotOauthService: this.copilotOauthService,
      backupService: this.backupService,
      terminalService: this.terminalService,
      editorService: this.editorService,
      windowService: this.windowService,
      updateService: this.updateService,
      tokenizerService: this.tokenizerService,
      instructionsService: this.instructionsService,
      serverService: this.serverService,
      menuEventService: this.menuEventService,
      voiceService: this.voiceService,
      mcpConfigService: this.mcpConfigService,
      mcpOauthService: this.mcpOauthService,
      workspaceMcpOverridesService: this.workspaceMcpOverridesService,
      mcpServerManager: this.mcpServerManager,
      agentPluginInstallService: this.agentPluginInstallService,
      sessionTimingService: this.sessionTimingService,
      timelineService: this.timelineService,
      telemetryService: this.telemetryService,
      analyticsService: this.analyticsService,
      experimentsService: this.experimentsService,
      perfFlightRecorder: this.perfFlightRecorder,
      perfCaptures: this.perfCaptures,
      agentResourceLimits: this.agentResourceLimits,
      agentSandbox: this.agentSandbox,
      perfReports: this.perfReports,
      sessionTapes: this.sessionTapes,
      sessionUsageService: this.sessionUsageService,
      evaluationService: this.evaluationService,
      workspaceGoalService: this.workspaceGoalService,
      memoryService: this.memoryService,
      memoryMetaService: this.memoryMetaService,
      memoryConsolidationService: this.memoryConsolidationService,
      devToolsService: this.devToolsService,
      reviewStateService: this.reviewStateService,
      draftService: this.draftService,
      browserSessionDiscoveryService: this.browserSessionDiscoveryService,
      browserBridgeTokenManager: this.browserBridgeTokenManager,
      browserBridgeServer: this.browserBridgeServer,
      browserControlService: this.browserControlService,
      browserSessionStateHub: this.browserSessionStateHub,
      coderService: this.coderService,
      serverAuthService: this.serverAuthService,
      sshPromptService: this.sshPromptService,
      desktopSessionManager: this.desktopSessionManager,
      computerUseService: this.computerUseService,
      desktopTokenManager: this.desktopTokenManager,
      desktopBridgeServer: this.desktopBridgeServer,
    };
  }

  /**
   * Shutdown services that need cleanup
   */
  async shutdown(): Promise<void> {
    // See disposeOnce: calls cut by the stop stay open in their side log.
    this.xumToolBridge.beginShutdown();
    // Releases the global stop shortcut and cancels any in-flight host input.
    this.computerUseService.disable();
    // Viewers must release held input before their VNC bridge is revoked.
    await this.desktopSessionManager.closeAll();
    await this.desktopBridgeServer.stop();
    this.desktopTokenManager.dispose();
    this.heartbeatService.stop();
    this.agentStatusService.stop();
    this.perfFlightRecorder.stop();
    await this.perfCaptures.dispose();
    this.agentResourceLimits.dispose();
    // Not the agent sandbox: the desktop runs this alongside dispose(), which stops srt only once
    // the supervised fibers (sandboxed tool calls among them) have ended.
    this.idleCompactionService.stop();
    this.idleCleanupService.stopIdleCleanup();
    await this.browserBridgeServer.stop();
    await this.bashAiProxy.stop();
    await this.workspaceCli.stop();
    await this.xumToolBridge.stop();
    this.browserSessionStateHub.dispose();
    this.browserBridgeTokenManager.dispose();
    await this.timelineService.flush();
    await this.analyticsService.dispose();
    await this.historyIndexService.dispose();
    await this.telemetryService.shutdown();
  }

  /** Starts or stops the perf flight recorder to match the persisted experiment state. */
  private syncPerfFlightRecorder(): void {
    const enabled = this.experimentsService.isExperimentEnabled(
      EXPERIMENT_IDS.PERF_FLIGHT_RECORDER
    );
    this.perfFlightRecorder.setEnabled(enabled);
    this.perfCaptures.setEnabled(enabled);
  }

  /** Session files skip fsync while the relaxedSessionDurability experiment is on. */
  private syncSessionFileDurability(): void {
    setRelaxedSessionFileDurability(
      this.experimentsService.isExperimentEnabled(EXPERIMENT_IDS.RELAXED_SESSION_DURABILITY)
    );
  }

  setProjectDirectoryPicker(picker: (initialPath?: string | null) => Promise<string | null>): void {
    this.projectService.setDirectoryPicker(picker);
  }

  setSessionTapesFolderRevealer(revealer: SessionTapesFolderRevealer): void {
    this.sessionTapes.setRevealer(revealer);
  }

  setDesktopWindowManager(manager: DesktopWindowManager): void {
    this.desktopSessionManager.setDesktopWindowManager(manager);
  }

  setComputerUseHostBridge(bridge: ComputerUseHostBridge): void {
    this.computerUseService.setHostBridge(bridge);
  }

  setTerminalWindowManager(manager: TerminalWindowManager): void {
    this.terminalService.setTerminalWindowManager(manager);
  }

  private restartSafeBashMonitors = new Map<string, string>();

  /** Background process statuses refresh lazily, so refresh them before a blocker snapshot. */
  async refreshRestartBlockers(): Promise<void> {
    this.restartSafeBashMonitors.clear();
    const processes = await this.backgroundProcessManager.list();
    this.restartSafeBashMonitors =
      await this.workspaceService.getRestartSafeBashMonitors(processes);
  }

  collectRestartBlockers(): RestartBlocker[] {
    const blockers = this.workspaceService.collectRestartBlockers();
    const counts: Array<[RestartBlocker["kind"], number]> = [
      ["active-streams", this.streamManager.getActiveStreams().length],
      ["workflows", inProcessWorkflowWorkspaceCount()],
      ["projects", this.projectService.getMutationCount()],
      ["requests", inFlightProcedureCount()],
      ["terminals", this.terminalService.getOpenSessionCount()],
      ["desktop-sessions", this.desktopSessionManager.getSessionCount()],
      [
        "background-processes",
        this.backgroundProcessManager.getRestartBlockingProcessCount(this.restartSafeBashMonitors),
      ],
    ];
    for (const [kind, count] of counts) {
      if (count > 0) {
        const existing = blockers.find((blocker) => blocker.kind === kind);
        if (existing) existing.count += count;
        else blockers.push({ kind, count });
      }
    }
    return blockers;
  }

  /**
   * For a process that no client can answer, such as the in-process server `xum acp` starts when
   * no Xum runs: every turn, children included, runs without ask_user_question, and a sandbox
   * approval request is denied at once instead of waiting forever.
   */
  disableInteractiveUser(): void {
    this.runtime.get(TurnRequestBuilderBindingsTag).noInteractiveUser = true;
    sandboxApprovalManager.denyAllRequests();
  }

  /**
   * Dispose all services. Called on app quit to clean up resources.
   * Terminates all background processes to prevent orphans. Idempotent:
   * concurrent and repeated calls share one teardown (see `disposePromise`).
   */
  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  /**
   * The §5 teardown order (di/appRuntime.ts). Every step reports its duration
   * as a `[shutdown]` debug line via `shutdownStep` (synchronous steps without
   * a suspension point), so a quit transcript localizes a slow or hung step;
   * `closeScopeBounded`/`disposeAppRuntime` write their own lines.
   */
  private async disposeOnce(): Promise<void> {
    const disposeStartedAt = performance.now();
    log.debug("[shutdown] ServiceContainer.dispose starting");
    // Must run before any session teardown, including the recovery-session sweep below:
    // AgentSession.dispose() triggers backgroundProcessManager.cleanup(), which would otherwise
    // erase the persisted armed-monitor registry records that drive post-restart "monitor lost"
    // wakes.
    shutdownStep("backgroundProcessManager.beginShutdown", () =>
      this.backgroundProcessManager.beginShutdown()
    );
    // Before any stream or process is cut: the `xum tool` calls cut from here on stay open in
    // their side log, so the next start tells their workspaces which children lost their holder.
    shutdownStep("xumToolBridge.beginShutdown", () => this.xumToolBridge.beginShutdown());
    // Background startup housekeeping (server mode) must not start periodic services or keep
    // issuing work against the services torn down below. Its steps only observe the abort at
    // their boundaries, so give the one in flight a bounded chance to settle first.
    this.startupHousekeepingAbort.abort();
    // Chat recovery that housekeeping scheduled runs past its own promise and observes neither the
    // abort nor the join, so latch every session before the wait: nothing may start a stream inside
    // it, and nothing may dispatch through the provider/runtime services torn down below.
    shutdownStep("serverService.beginShutdown", () => this.serverService.beginShutdown());
    // Only this container's own listener: a newer container in this process may hold the slot.
    if (askUserQuestionManager.onPendingChange === this.questionChangeListener) {
      askUserQuestionManager.onPendingChange = null;
    }
    shutdownStep("workspaceService.beginShutdown", () => this.workspaceService.beginShutdown());
    shutdownStep("terminalService.beginShutdown", () => this.terminalService.beginShutdown());
    shutdownStep("projectService.beginShutdown", () => this.projectService.beginShutdown());
    await shutdownStep("updateService.beginShutdown", () => this.updateService.beginShutdown());
    // Joined with a task recovery that outlived its startup bound (already settled otherwise):
    // both observe the abort above only at their step boundaries.
    const housekeepingSettled = Promise.all([
      this.startupHousekeepingSettled,
      this.taskRecoverySettled,
      // Recovery schedules its queue drain instead of awaiting it (see
      // TaskService.recoverInterruptedTasks), so its launches are joined separately.
      this.taskService.queueDrainSettled(),
    ]);
    await shutdownStep("startupHousekeeping.join", async () => {
      const joined = await raceWithAbortAndTimeout(housekeepingSettled, {
        timeoutMs: STARTUP_HOUSEKEEPING_JOIN_TIMEOUT_MS,
      });
      if (joined.kind === "timeout") {
        log.warn("[shutdown] startup housekeeping still running; teardown continues", {
          timeoutMs: STARTUP_HOUSEKEEPING_JOIN_TIMEOUT_MS,
        });
      }
    });
    // Interrupt and await the runtime's supervised fibers — the stream engine's
    // per-stream scopes (TurnRegistry.superviseEngine): every in-flight
    // stream is aborted as "system" and its partial committed to chat.jsonl —
    // while every dependency they touch during finalization is still alive.
    // Fixed here (before the explicit teardown) so clients still receive the
    // stream-abort over the bridges; bounded and idempotent, and never rejects
    // (di/appRuntime.ts).
    await closeScopeBounded(this.appFiberScope);
    // Session tapes (experiment, off by default) live in memory until finalized: write the open
    // ones now, after the stream-abort events above reached them, or a normal quit loses them.
    await shutdownStep("sessionTapes.stop", async () => {
      const stopped = await raceWithAbortAndTimeout(stopSessionTapeCaptures(), {
        timeoutMs: SESSION_TAPE_FLUSH_TIMEOUT_MS,
      });
      if (stopped.kind === "timeout") {
        log.warn("[shutdown] session tapes still writing; teardown continues", {
          timeoutMs: SESSION_TAPE_FLUSH_TIMEOUT_MS,
        });
      }
    });
    // Viewers must release held input before their VNC bridge is revoked.
    await shutdownStep("desktopSessionManager.closeAll", () =>
      this.desktopSessionManager.closeAll()
    );
    await shutdownStep("desktopBridgeServer.stop", () => this.desktopBridgeServer.stop());
    shutdownStep("desktopTokenManager.dispose", () => this.desktopTokenManager.dispose());
    // Stop the periodic AgentStatusService loop here too (not just in
    // shutdown()): dispose() is the path used by the desktop before-quit
    // and ACP in-process close handlers, and the ref'd setInterval would
    // otherwise keep the process alive and continue calling
    // generateWorkspaceStatus against services that are about to be torn
    // down below.
    shutdownStep("agentStatusService.stop", () => this.agentStatusService.stop());
    shutdownStep("perfFlightRecorder.stop", () => this.perfFlightRecorder.stop());
    await shutdownStep("perfCaptures.dispose", () => this.perfCaptures.dispose());
    shutdownStep("agentResourceLimits.dispose", () => this.agentResourceLimits.dispose());
    await shutdownStep("agentSandbox.dispose", () => this.agentSandbox.dispose());
    await shutdownStep("browserBridgeServer.stop", () => this.browserBridgeServer.stop());
    await shutdownStep("bashAiProxy.stop", () => this.bashAiProxy.stop());
    shutdownStep("browserSessionStateHub.dispose", () => this.browserSessionStateHub.dispose());
    shutdownStep("browserBridgeTokenManager.dispose", () =>
      this.browserBridgeTokenManager.dispose()
    );
    await shutdownStep("analyticsService.dispose", () => this.analyticsService.dispose());
    await shutdownStep("historyIndexService.dispose", () => this.historyIndexService.dispose());
    shutdownStep("mcpServerManager.dispose", () => this.mcpServerManager.dispose());
    await shutdownStep("mcpOauthService.dispose", () => this.mcpOauthService.dispose());
    await shutdownStep("codexOauthService.dispose", () => this.codexOauthService.dispose());
    await shutdownStep("coderOauthService.dispose", () => this.coderOauthService.dispose());

    shutdownStep("copilotOauthService.dispose", () => this.copilotOauthService.dispose());
    shutdownStep("serverAuthService.dispose", () => this.serverAuthService.dispose());
    shutdownStep("providerService.dispose", () => this.providerService.dispose());
    shutdownStep("credentialBroker.dispose", () => appCredentialBroker.dispose());
    await shutdownStep("backgroundProcessManager.terminateAll", () =>
      this.backgroundProcessManager.terminateAll()
    );
    // After the processes end (a clean shutdown closes the bridge last).
    await shutdownStep("workspaceCli.stop", () => this.workspaceCli.stop());
    await shutdownStep("xumToolBridge.stop", () => this.xumToolBridge.stop());
    await shutdownStep("timelineService.flush", () => this.timelineService.flush());
    // The policy is process-wide: a later container in this process starts durable.
    shutdownStep("sessionFileDurability.reset", () => setRelaxedSessionFileDurability(false));
    // Config change listeners (MemoryService and others) never unsubscribe: close the
    // config.json watches so a torn-down container gets no more foreign-edit callbacks.
    shutdownStep("config.stopWatchingConfigFile", () => this.config.stopWatchingConfigFile());
    // Last: close the Effect runtime's scope. No layer owns finalizers yet, so
    // this only releases the runtime; the position (after every explicit
    // teardown step) is fixed now for later scope-owned occupants.
    await disposeAppRuntime(this.runtime.managed);
    log.debug("[shutdown] ServiceContainer.dispose completed", {
      totalMs: Math.round(performance.now() - disposeStartedAt),
    });
  }
}
