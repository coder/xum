import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { toStagedDownloadEvents } from "@/node/utils/attachments/stageWorkspaceAttachment";
/**
 * oRPC router: procedure definitions only — behavior lives in services.
 *
 * Handler convention (Effect migration, phases 1-4): new unary procedures
 * should ride `handlerGen` from `@orpc/experimental-effect` and yield a
 * wire-shaped Effect exposed by the backing service (see `memory.*`,
 * `providers.*` mutations, and `codexOauth.*` for the house pattern). Plain
 * async handlers remain appropriate only when:
 * - the backing service is still Promise-based (convert the service surface
 *   first; do not wrap Promises in Effect at the router),
 * - the procedure returns an event iterator (subscriptions — handlerGen
 *   cannot produce those until an Effect Stream bridge exists), or
 * - the handler is a trivial synchronous read.
 *
 * handlerGen makes handlers interruptible on client abort: before converting
 * a mutation, audit its abort-atomicity and keep multi-step writes
 * uninterruptible in the service pipeline (see asAtomicMutation in
 * providerService.ts and startDesktopFlowEffect in codexOauthService.ts).
 */
import { ORPCError, os, type ProcedureConfig } from "@orpc/server";
import { WorkspaceMutationInProgressError } from "@/node/services/workspaceUseLeases";
import { PerfCaptureRefusedError } from "@/node/services/perf/perfCaptureService";
import { PerfReportRefusedError } from "@/node/services/perf/perfReportService";
import * as schemas from "@/common/orpc/schemas";
import type { ORPCContext } from "./context";
import {
  getWorkspaceMcpOverrides,
  getWorkspacePluginComposition,
  listWorkspaceMcpPrompts,
  warmWorkspaceMcpServers,
  listWorkspacePluginSlashCommands,
  setWorkspaceMcpOverrides,
} from "@/node/services/agentPlugins/workspacePluginOperations";
import { skillsCliCommandResult } from "@/node/services/agentPlugins/skillsCli";
import { handlerGen } from "@orpc/experimental-effect";
import { Effect } from "effect";
import {
  getArtifactsCapabilities,
  listArtifacts,
  MAX_ARTIFACT_READ_BYTES,
  readArtifact,
} from "@/node/services/artifactsOperations";
import {
  listShelfRoute,
  pinToShelfRoute,
  readShelfRoute,
  unpinShelfRoute,
} from "@/node/services/artifactShelfOperations";
import {
  getStateRoute,
  sendInteractionRoute,
  setStateRoute,
} from "@/node/services/artifactInteractions";
import {
  callMcpAppTool,
  listMcpAppEntrypoints,
  openMcpAppEntrypoint,
  getMcpAppView,
  getMcpAppViewRecords,
  readMcpAppServerResource,
  setMcpAppWidgetState,
  updateMcpAppModelContext,
  approveMcpAppViewDomains,
  listMcpAppViewDomains,
  readMcpAppViewDomains,
  revokeMcpAppViewDomains,
} from "@/node/services/mcpAppsOperations";
import {
  listPinnedFiles,
  pinFile,
  readPinnedFile,
  unpinFile,
} from "@/node/services/pinnedArtifactFiles";
import {
  assertMemoryEnabled,
  consolidateMemoryEffect,
  deleteMemoryEffect,
  getMemoryConsolidationStatusEffect,
  listMemoryEffect,
  readMemoryEffect,
  saveMemoryEffect,
  setMemoryPinnedEffect,
} from "@/node/services/memoryOperations";
import {
  controlBrowser,
  getBrowserBootstrap,
  listBrowserSessions,
  selectBrowserTab,
} from "@/node/services/browser/browserOperations";
import { getDesktopBootstrap } from "@/node/services/desktop/desktopOperations";
import {
  getApiServerStatus,
  setApiServerSettings,
  setServerSshHost,
} from "@/node/services/serverService";
import { executeRawQueryForApi } from "@/node/services/analytics/analyticsService";
import {
  addUpcomingWorkspaceGoal,
  archiveWorkspaceGoal,
  answerDelegatedWorkspaceToolCall,
  answerWorkspaceQuestion,
  answerWorkspaceSandboxApproval,
  clearWorkspaceGoal,
  createMultiProjectWorkspace,
  createScratchWorkspace,
  createSideChat,
  createWorkspace,
  forkWorkspace,
  getBackgroundBashOutput,
  stopWatcher,
  getWorkspaceGoal,
  getWorkspaceGoalBoard,
  getWorkspacePlanContent,
  promoteUpcomingWorkspaceGoal,
  reorderUpcomingWorkspaceGoals,
  reviveArchivedWorkspaceGoal,
  resumeWorkspaceStream,
  sendWorkspaceMessage,
  setWorkspaceHeartbeat,
  setWorkspaceGoal,
  updateUpcomingWorkspaceGoal,
  removeWorkspace,
} from "@/node/services/workspaceOperations";
import { Err, Ok } from "@/common/types/result";
import { getErrorMessage } from "@/common/utils/errors";
import { normalizeAutoModelRoutingConfig } from "@/common/types/autoModelRouting";
import { AutoModelRouterTag, Heartbeat } from "@/node/services/di/tags";

import {
  createAuthMiddleware,
  extractClientIpAddress,
  extractCookieValues,
  getFirstHeaderValue,
} from "./authMiddleware";
import { inFlightProcedureMiddleware } from "./inFlightProcedures";
import { clearLogsForApi, getLogFilePath } from "@/node/services/log";

import {
  attachTerminal,
  subscribeConfigChanges,
  subscribeMcpAppEntrypointChanges,
  subscribeDevTools,
  subscribeReviewState,
  subscribeDrafts,
  subscribeGoalBoardChanges,
  subscribeLogs,
  subscribeBackgroundBashes,
  subscribeWatchers,
  subscribeMemoryChanges,
  subscribeMetadata,
  subscribeOpenSettings,
  subscribeMcpInsufficientScope,
  subscribePerfFlightRecorderStatus,
  subscribeComputerUseStatus,
  subscribeProviderConfig,
  subscribeSshPrompts,
  subscribeTerminalActivity,
  subscribeTerminalExit,
  subscribeTerminalOutput,
  subscribeTimeline,
  subscribeUpdateStatus,
  subscribeWorkspaceActivity,
  subscribeChatWaits,
  subscribeWorkspaceChat,
  subscribeWorkspaceStats,
} from "./routerSubscriptions";

import { checkRuntimeAvailability } from "@/node/runtime/runtimeFactory";
import { listSSHConfigHosts } from "@/node/runtime/sshConfigParser";

import { getAgentSkill, listAgentSkills } from "@/node/services/agentSkills/agentSkillsService";
import {
  getAgentDefinition,
  listAgentDefinitions,
} from "@/node/services/agentDefinitions/agentDefinitionsService";

import { SERVER_AUTH_SESSION_COOKIE_NAME } from "@/node/services/serverAuthService";

import {
  getWorkflowRun,
  getWorkflowRunStatuses,
  interruptWorkflowRun,
  listActiveWorkflowRuns,
  listWorkflowRuns,
  listWorkflowScripts,
  resumeWorkflowRun,
  retryWorkflowRunFromCheckpoint,
  startWorkflowRun,
  subscribeWorkflowRuns,
} from "@/node/services/workflows/WorkflowService";
import { throwWorkflowOrpcError } from "./formatOrpcError";
import { isDraftTooLargeError } from "@/common/utils/drafts";
import { resolveDraftSends } from "@/node/services/draftSendResolution";
import type { SendAcceptance } from "@/node/services/draftService";
import { CreationDraftRejectedError } from "@/node/services/creationDraftService";
import {
  boundMCPSettingsError,
  mcpSettingsSnapshotForIpc,
  MCP_SETTINGS_READ_TIMEOUT_MS,
  type MCPSettingsReadSnapshot,
} from "@/common/utils/mcpSettings";
import { searchModelCatalog } from "@/common/utils/tokens/modelCatalogSearch";
import { readChatParts, readRowParts } from "@/node/services/chatPartReader";
import { atDetail, withPageDetail } from "@/node/orpc/chatEventDetail";
import { atRecentSteps, earlierParts, withRecentSteps } from "@/node/orpc/chatRecentSteps";
import { readWorkspaceViewTail } from "@/node/services/workspaceViewTail";

/**
 * Transports mask plain errors as "Internal Server Error". The draft size refusal must reach the
 * renderer as itself: it is permanent until the draft changes, so DraftStore stops retrying it.
 */
function rethrowDraftTooLarge(error: unknown): never {
  if (isDraftTooLargeError(error)) {
    throw new ORPCError("BAD_REQUEST", { message: (error as Error).message });
  }
  throw error;
}

/** A refused creation draft save needs corrected choices or a reload, never a retry. */
function rethrowCreationDraftRefusal(error: unknown): never {
  if (error instanceof CreationDraftRejectedError) {
    throw new ORPCError("BAD_REQUEST", { message: error.message });
  }
  return rethrowDraftTooLarge(error);
}

/**
 * Transports mask plain errors as "Internal Server Error". Computer use refusals (unsupported
 * machine, remote workspace) must reach the picker as themselves so the user learns why.
 */
async function passComputerUseRefusal<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw new ORPCError("PRECONDITION_FAILED", { message: getErrorMessage(error) });
  }
}

/** The draft merge's passive acceptance check (DraftService.update/beginSend). */
/** Settings routes start the workspace's servers first, like MCP Apps views do. */
async function runMcpSettingsRoute<T>(
  context: ORPCContext,
  workspaceId: string,
  signal: AbortSignal | undefined,
  run: () => Promise<T>
): Promise<{ success: true; data: T } | { success: false; error: string }> {
  try {
    if (!context.mcpServerManager.hasWorkspaceRequestOptions(workspaceId))
      await listWorkspaceMcpPrompts(context, workspaceId, signal);
    return { success: true, data: await run() };
  } catch (error) {
    // Server error text is untrusted and unbounded: bound it before it crosses IPC.
    return { success: false, error: boundMCPSettingsError(getErrorMessage(error)) };
  }
}

type McpSettingsReadResult =
  | { success: true; data: MCPSettingsReadSnapshot | { notConnected: true } | null }
  | { success: false; error: string };

const forIpc = (snapshot: MCPSettingsReadSnapshot | null) =>
  snapshot === null ? null : mcpSettingsSnapshotForIpc(snapshot);

/**
 * `mcp.settings.read` for several servers in one call (concurrently). With `ifConnected`, a
 * server the workspace does not run reads as `{ notConnected: true }`, and a running one is
 * read with `noStart`: neither runMcpSettingsRoute's warm-up nor the manager's startup path
 * runs, so the read never starts or restarts a server (an instance that closed meanwhile
 * fails the read instead).
 */
async function readMcpSettingsRoute(
  context: ORPCContext,
  input: { workspaceId: string; serverNames: string[]; ifConnected?: boolean },
  signal: AbortSignal | undefined
): Promise<Record<string, McpSettingsReadResult>> {
  const manager = context.mcpServerManager;
  // Per server: a hung server times out with its own error and does not hold back the others.
  const readTimeoutMs = MCP_SETTINGS_READ_TIMEOUT_MS;
  const readOne = async (serverName: string): Promise<McpSettingsReadResult> => {
    // A dialog reopened during a save must not show the values from before the save. The read
    // gets the time the wait left, so the two share one deadline.
    const timeoutMs = await manager.settingsSavesSettled(input.workspaceId, serverName, {
      signal,
      timeoutMs: readTimeoutMs,
    });
    if (input.ifConnected !== true)
      return runMcpSettingsRoute(context, input.workspaceId, signal, async () =>
        forIpc(await manager.readSettings(input.workspaceId, serverName, { signal, timeoutMs }))
      );
    if (!manager.isWorkspaceServerConnected(input.workspaceId, serverName))
      return { success: true, data: { notConnected: true } };
    try {
      const data = await manager.readSettings(input.workspaceId, serverName, {
        signal,
        timeoutMs,
        noStart: true,
      });
      return { success: true, data: forIpc(data) };
    } catch (error) {
      return { success: false, error: boundMCPSettingsError(getErrorMessage(error)) };
    }
  };
  const entries = await Promise.all(
    [...new Set(input.serverNames)].map(async (name) => [name, await readOne(name)] as const)
  );
  return Object.fromEntries(entries);
}

function sendAcceptanceOf(context: ORPCContext): SendAcceptance {
  return {
    acceptedSendIds: (workspaceId, sendIds) =>
      context.workspaceService.acceptedSendIds(workspaceId, sendIds),
  };
}

function handleWorkflowRequest<T>(request: () => Promise<T>): Promise<T> {
  return request().catch(throwWorkflowOrpcError);
}

async function getCurrentServerAuthSessionId(context: ORPCContext): Promise<string | null> {
  const sessionTokens = extractCookieValues(
    context.headers?.cookie,
    SERVER_AUTH_SESSION_COOKIE_NAME
  );
  if (sessionTokens.length === 0) {
    return null;
  }

  for (const sessionToken of sessionTokens) {
    const validation = await context.serverAuthService.validateSessionToken(sessionToken, {
      userAgent: getFirstHeaderValue(context.headers, "user-agent"),
      ipAddress: extractClientIpAddress(context.headers),
    });

    if (validation?.sessionId) {
      return validation.sessionId;
    }
  }

  return null;
}

// Config mutations run their whole pre-Effect body in one promise thunk. Uninterruptible, a client
// abort defers the handler fiber's exit until the write settles instead of detaching the write,
// so the in-flight procedure count that gates server restarts covers the write itself.
const atomicPromise = <A>(thunk: () => Promise<A>) => Effect.uninterruptible(Effect.promise(thunk));

/** Keeps the perf flight recorder in step with the backend's adopted experiment state. */
function syncPerfFlightRecorder(context: ORPCContext): void {
  const enabled = context.experimentsService.isExperimentEnabled(
    EXPERIMENT_IDS.PERF_FLIGHT_RECORDER
  );
  context.perfFlightRecorder.setEnabled(enabled);
  context.perfCaptures.setEnabled(enabled);
}

export const router = (authToken?: string) => {
  const auth = createAuthMiddleware(authToken);
  // One factory for every builder so their middleware chains cannot diverge. `$config` exists only
  // on the root builder and is a plain spread, so `$config({})` leaves `t` unchanged.
  const procedure = (config: ProcedureConfig = {}) =>
    os.$context<ORPCContext>().$config(config).use(auth).use(inFlightProcedureMiddleware);
  const t = procedure();
  // For subscriptions that validate their own yielded values with the declared output schema
  // (onChat, #4868: replay rows are then parsed once, not twice). The declared `.output()` stays,
  // so types and the generated OpenAPI are unchanged.
  const tSelfValidatedOutput = procedure({ disableOutputValidation: true });

  return t.router({
    tokenizer: {
      countTokens: t
        .input(schemas.tokenizer.countTokens.input)
        .output(schemas.tokenizer.countTokens.output)
        .handler(async ({ context, input }) =>
          context.tokenizerService.countTokens(input.model, input.text)
        ),
      countTokensBatch: t
        .input(schemas.tokenizer.countTokensBatch.input)
        .output(schemas.tokenizer.countTokensBatch.output)
        .handler(async ({ context, input }) =>
          context.tokenizerService.countTokensBatch(input.model, input.texts)
        ),
      calculateStats: t
        .input(schemas.tokenizer.calculateStats.input)
        .output(schemas.tokenizer.calculateStats.output)
        .handler(({ context, input }) => context.tokenizerService.calculateWorkspaceStats(input)),
    },
    // Config-backed procedures ride handlerGen. Interruption posture (also applies to
    // the `config` namespace below): reads are single Effect.sync
    // steps (interruption is a don't-care); mutations wrap the whole pre-Effect
    // handler body in one atomicPromise thunk, so a client abort never interrupts the
    // in-flight Semaphore(1)-serialized config edit, multi-step bodies (mutate + notify)
    // cannot be torn apart, and the handler settles only once the write has. Rejections
    // become defects, surfacing as the same internal error the old async handlers produced.
    splashScreens: {
      getViewedSplashScreens: t
        .input(schemas.splashScreens.getViewedSplashScreens.input)
        .output(schemas.splashScreens.getViewedSplashScreens.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* Effect.sync(() => {
              const config = context.config.loadConfigOrDefault();
              return config.viewedSplashScreens ?? [];
            });
          })
        ),
      markSplashScreenViewed: t
        .input(schemas.splashScreens.markSplashScreenViewed.input)
        .output(schemas.splashScreens.markSplashScreenViewed.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.markSplashScreenViewed(input.splashId));
          })
        ),
    },
    server: {
      getLaunchProject: t
        .input(schemas.server.getLaunchProject.input)
        .output(schemas.server.getLaunchProject.output)
        .handler(async ({ context }) => context.serverService.getLaunchProject()),
      getSshHost: t
        .input(schemas.server.getSshHost.input)
        .output(schemas.server.getSshHost.output)
        .handler(({ context }) => context.serverService.getSshHost() ?? null),
      setSshHost: t
        .input(schemas.server.setSshHost.input)
        .output(schemas.server.setSshHost.output)
        .handler(({ context, input }) => setServerSshHost(context, input.sshHost)),
      getApiServerStatus: t
        .input(schemas.server.getApiServerStatus.input)
        .output(schemas.server.getApiServerStatus.output)
        .handler(({ context }) => getApiServerStatus(context)),
      setApiServerSettings: t
        .input(schemas.server.setApiServerSettings.input)
        .output(schemas.server.setApiServerSettings.output)
        .handler(({ context, input }) => setApiServerSettings(context, input)),
    },
    serverAuth: {
      listSessions: t
        .input(schemas.serverAuth.listSessions.input)
        .output(schemas.serverAuth.listSessions.output)
        .handler(async ({ context }) => {
          const currentSessionId = await getCurrentServerAuthSessionId(context);
          return context.serverAuthService.listSessions(currentSessionId);
        }),
      revokeSession: t
        .input(schemas.serverAuth.revokeSession.input)
        .output(schemas.serverAuth.revokeSession.output)
        .handler(async ({ context, input }) => {
          const removed = await context.serverAuthService.revokeSession(input.sessionId);
          return { removed };
        }),
      revokeOtherSessions: t
        .input(schemas.serverAuth.revokeOtherSessions.input)
        .output(schemas.serverAuth.revokeOtherSessions.output)
        .handler(async ({ context }) => {
          const currentSessionId = await getCurrentServerAuthSessionId(context);
          const revokedCount =
            await context.serverAuthService.revokeOtherSessions(currentSessionId);
          return { revokedCount };
        }),
    },
    config: {
      getConfig: t
        .input(schemas.config.getConfig.input)
        .output(schemas.config.getConfig.output)
        .handler(
          handlerGen(function* ({ context }) {
            const experiments = yield* Effect.promise(() =>
              context.experimentsService.getEnabledStates()
            );
            return yield* Effect.sync(() => {
              // The disk reread can adopt another backend's recorder toggle.
              syncPerfFlightRecorder(context);
              return {
                ...context.config.getClientConfig(),
                experiments,
                // Marker-aware effective state: after a downgrade round-trip dropped
                // the config field, the sidecar marker still holds the opt-out — the
                // UI must mirror what capture() enforces. The env hard-off rides
                // along so the switch can render as disabled (Config cannot reach
                // the telemetry service; the route composes the two).
                telemetryEnabled: !context.config.isTelemetryDisabledByConfig(),
                telemetryDisabledByEnv: context.telemetryService.isDisabledByEnv(),
              };
            });
          })
        ),
      // Event-iterator subscription: stays on the plain handler until the Effect
      // Stream bridge phase converts event subscriptions wholesale.
      onConfigChanged: t
        .input(schemas.config.onConfigChanged.input)
        .output(schemas.config.onConfigChanged.output)
        .handler(({ context, signal }) => subscribeConfigChanges(context, signal)),
      updateAgentAiDefaults: t
        .input(schemas.config.updateAgentAiDefaults.input)
        .output(schemas.config.updateAgentAiDefaults.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateAgentAiDefaults(input.agentAiDefaults)
            );
          })
        ),
      updateRoutePreferences: t
        .input(schemas.config.updateRoutePreferences.input)
        .output(schemas.config.updateRoutePreferences.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.providerService.updateRoutePreferences(input));
          })
        ),

      updateMinThinkingLevels: t
        .input(schemas.config.updateMinThinkingLevels.input)
        .output(schemas.config.updateMinThinkingLevels.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateMinThinkingLevels(input.minThinkingLevelByModel)
            );
          })
        ),

      updateModelFallbacks: t
        .input(schemas.config.updateModelFallbacks.input)
        .output(schemas.config.updateModelFallbacks.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateModelFallbacks(input.modelFallbacks)
            );
          })
        ),

      updateAutoModelRouting: t
        .input(schemas.config.updateAutoModelRouting.input)
        .output(schemas.config.updateAutoModelRouting.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateAutoModelRouting(input.autoModelRouting)
            );
          })
        ),

      getAutoModelRoutingEvaluationStatus: t
        .input(schemas.config.getAutoModelRoutingEvaluationStatus.input)
        .output(schemas.config.getAutoModelRoutingEvaluationStatus.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            const router = yield* AutoModelRouterTag;
            return router.getEvaluationStatus(
              // Unsaved Settings edits preview their own evaluator; otherwise the saved one.
              input?.evaluationModel ??
                normalizeAutoModelRoutingConfig(
                  context.config.loadConfigOrDefault().autoModelRouting
                ).evaluationModel
            );
          })
        ),

      previewAutoModelRouting: t
        .input(schemas.config.previewAutoModelRouting.input)
        .output(schemas.config.previewAutoModelRouting.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            // Refuse before spending: the evaluator is billed to this workspace's ledger, and a
            // stale selection (a workspace removed since) has nowhere to record it.
            if (context.config.findWorkspace(input.workspaceId) == null) {
              return Err(
                "Preview usage is recorded under a workspace; open a workspace and try again."
              );
            }
            const router = yield* AutoModelRouterTag;
            const { tiers, evaluationModel } = normalizeAutoModelRoutingConfig(
              input.config ?? context.config.loadConfigOrDefault().autoModelRouting
            );
            const decision = yield* router.classifyEffect({
              prompt: input.prompt,
              tiers,
              evaluationModel,
            });
            // Billed like the send path's evaluation (AgentSession), and before the tier is
            // mapped: an unmapped verdict cost the same tokens, and so did a rejected one (#4774).
            const billed = decision.success ? decision.data : decision.error;
            if (decision.success || billed.usage != null) {
              yield* atomicPromise(() =>
                context.sessionUsageService.recordHeadlessUsage(
                  input.workspaceId,
                  evaluationModel,
                  billed.usage,
                  billed.providerMetadata,
                  { analyticsSource: "auto_model_routing_preview" }
                )
              );
            }
            if (!decision.success) return Err(decision.error.reason);
            const chosen = tiers.find((tier) => tier.id === decision.data.tierId);
            return Ok({
              ...decision.data,
              tierLabel: chosen?.label ?? decision.data.tierId,
              ...(chosen?.model != null ? { model: chosen.model } : {}),
              ...(chosen?.thinkingLevel != null ? { thinkingLevel: chosen.thinkingLevel } : {}),
            });
          })
        ),

      updateModelPreferences: t
        .input(schemas.config.updateModelPreferences.input)
        .output(schemas.config.updateModelPreferences.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateModelPreferences(input));
          })
        ),

      updateCoderPrefs: t
        .input(schemas.config.updateCoderPrefs.input)
        .output(schemas.config.updateCoderPrefs.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateCoderPrefs(input));
          })
        ),
      updateRuntimeEnablement: t
        .input(schemas.config.updateRuntimeEnablement.input)
        .output(schemas.config.updateRuntimeEnablement.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateRuntimeEnablement(input));
          })
        ),

      saveConfig: t
        .input(schemas.config.saveConfig.input)
        .output(schemas.config.saveConfig.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => {
              await context.config.saveUserConfig(input);
              await context.taskService.maybeStartQueuedTasks();
            });
          })
        ),

      updateUserPreferences: t
        .input(schemas.config.updateUserPreferences.input)
        .output(schemas.config.updateUserPreferences.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateUserPreferences(input.patches));
          })
        ),

      updateChatTranscriptFullWidth: t
        .input(schemas.config.updateChatTranscriptFullWidth.input)
        .output(schemas.config.updateChatTranscriptFullWidth.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateChatTranscriptFullWidth(input.enabled)
            );
          })
        ),
      updateLlmDebugLogs: t
        .input(schemas.config.updateLlmDebugLogs.input)
        .output(schemas.config.updateLlmDebugLogs.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateLlmDebugLogs(input.enabled));
          })
        ),
      updateKeepScreenAwake: t
        .input(schemas.config.updateKeepScreenAwake.input)
        .output(schemas.config.updateKeepScreenAwake.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateKeepScreenAwake(input.enabled));
          })
        ),
      updateToolSearchEnabled: t
        .input(schemas.config.updateToolSearchEnabled.input)
        .output(schemas.config.updateToolSearchEnabled.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateToolSearchEnabled(input.enabled));
          })
        ),
      updateBashAiProxyEnabled: t
        .input(schemas.config.updateBashAiProxyEnabled.input)
        .output(schemas.config.updateBashAiProxyEnabled.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateBashAiProxyEnabled(input.enabled)
            );
          })
        ),
      updateAgentHeartbeatsEnabled: t
        .input(schemas.config.updateAgentHeartbeatsEnabled.input)
        .output(schemas.config.updateAgentHeartbeatsEnabled.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateAgentHeartbeatsEnabled(input.enabled)
            );
          })
        ),
      updateTelemetryEnabled: t
        .input(schemas.config.updateTelemetryEnabled.input)
        .output(schemas.config.updateTelemetryEnabled.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            // Field write, strict verification, marker sync, and failure
            // rollbacks live in Config behind a cross-process lock so the two
            // persisted records (telemetryEnabled + the sidecar marker) can
            // never diverge under concurrent toggles from peer processes.
            // Persistence and the live application are ONE uninterruptible
            // section: a client abort while the write is pending must not
            // leave the records changed and the running client untouched.
            yield* atomicPromise(async () => {
              await context.config.setTelemetryEnabledPersisted(input.enabled);
              // Apply immediately: disabling shuts the client down mid-session,
              // enabling re-runs the full enablement check (env vars still win).
              await context.telemetryService.setConfigEnabled(input.enabled);
            });
          })
        ),
      updateHeartbeatDefaultPrompt: t
        .input(schemas.config.updateHeartbeatDefaultPrompt.input)
        .output(schemas.config.updateHeartbeatDefaultPrompt.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateHeartbeatDefaultPrompt(input.defaultPrompt)
            );
          })
        ),
      updateHeartbeatDefaultIntervalMs: t
        .input(schemas.config.updateHeartbeatDefaultIntervalMs.input)
        .output(schemas.config.updateHeartbeatDefaultIntervalMs.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () =>
              context.config.updateHeartbeatDefaultIntervalMs(input.intervalMs)
            );
          })
        ),
      updateGoalDefaults: t
        .input(schemas.config.updateGoalDefaults.input)
        .output(schemas.config.updateGoalDefaults.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateGoalDefaults(input.goalDefaults));
          })
        ),
      updateEvaluationDefaults: t
        .input(schemas.config.updateEvaluationDefaults.input)
        .output(schemas.config.updateEvaluationDefaults.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* atomicPromise(async () => context.config.updateEvaluationDefaults(input));
          })
        ),
    },
    devtools: {
      getRuns: t
        .input(schemas.devtools.getRuns.input)
        .output(schemas.devtools.getRuns.output)
        .handler(async ({ context, input }) => context.devToolsService.getRuns(input.workspaceId)),
      getRunDetail: t
        .input(schemas.devtools.getRunDetail.input)
        .output(schemas.devtools.getRunDetail.output)
        .handler(async ({ context, input }) =>
          context.devToolsService.getRunWithSteps(input.workspaceId, input.runId)
        ),
      clear: t
        .input(schemas.devtools.clear.input)
        .output(schemas.devtools.clear.output)
        .handler(async ({ context, input }) => {
          await context.devToolsService.clear(input.workspaceId);
          return { success: true };
        }),
      subscribe: t
        .input(schemas.devtools.subscribe.input)
        .output(schemas.devtools.subscribe.output)
        .handler(({ context, input, signal }) =>
          subscribeDevTools(context, input.workspaceId, signal)
        ),
    },
    browser: {
      listSessions: t
        .input(schemas.browser.listSessions.input)
        .output(schemas.browser.listSessions.output)
        .handler(({ context, input }) => listBrowserSessions(context, input.workspaceId)),
      listTabs: t
        .input(schemas.browser.listTabs.input)
        .output(schemas.browser.listTabs.output)
        .handler(({ context, input }) => context.browserControlService.listTabs(input)),
      getBootstrap: t
        .input(schemas.browser.getBootstrap.input)
        .output(schemas.browser.getBootstrap.output)
        .handler(({ context, input }) => getBrowserBootstrap(context, input)),
      control: t
        .input(schemas.browser.control.input)
        .output(schemas.browser.control.output)
        .handler(({ context, input }) => controlBrowser(context, input)),
      selectTab: t
        .input(schemas.browser.selectTab.input)
        .output(schemas.browser.selectTab.output)
        .handler(({ context, input }) => selectBrowserTab(context, input)),
      getUrl: t
        .input(schemas.browser.getUrl.input)
        .output(schemas.browser.getUrl.output)
        .handler(({ context, input }) =>
          context.browserControlService.getUrl(input.workspaceId, input.sessionName, {
            allowOtherWorkspaceSession: input.allowOtherWorkspaceSession === true,
          })
        ),
    },
    drafts: {
      list: t
        .input(schemas.drafts.list.input)
        .output(schemas.drafts.list.output)
        .handler(({ context }) => context.draftService.list()),
      get: t
        .input(schemas.drafts.get.input)
        .output(schemas.drafts.get.output)
        .handler(({ context, input }) => context.draftService.get(input.scope)),
      update: t
        .input(schemas.drafts.update.input)
        .output(schemas.drafts.update.output)
        .handler(({ context, input }) =>
          context.draftService.update(input, sendAcceptanceOf(context)).catch(rethrowDraftTooLarge)
        ),
      delete: t
        .input(schemas.drafts.delete.input)
        .output(schemas.drafts.delete.output)
        .handler(({ context, input }) => context.draftService.delete(input.scope)),
      importLegacy: t
        .input(schemas.drafts.importLegacy.input)
        .output(schemas.drafts.importLegacy.output)
        .handler(({ context, input }) =>
          context.draftService.importLegacy(input).catch(rethrowDraftTooLarge)
        ),
      beginSend: t
        .input(schemas.drafts.beginSend.input)
        .output(schemas.drafts.beginSend.output)
        .handler(({ context, input }) =>
          context.draftService
            .beginSend(input, sendAcceptanceOf(context))
            .then((draft) => ({ ...draft, takesDraftFileParts: true }))
            .catch(rethrowDraftTooLarge)
        ),
      setSendReceiver: t
        .input(schemas.drafts.setSendReceiver.input)
        .output(schemas.drafts.setSendReceiver.output)
        .handler(({ context, input }) => context.draftService.setSendReceiver(input)),
      resolveSends: t
        .input(schemas.drafts.resolveSends.input)
        .output(schemas.drafts.resolveSends.output)
        .handler(({ context, input }) => resolveDraftSends(context, input)),
      listCreation: t
        .input(schemas.drafts.listCreation.input)
        .output(schemas.drafts.listCreation.output)
        .handler(({ context }) => context.draftService.creation.list()),
      getCreation: t
        .input(schemas.drafts.getCreation.input)
        .output(schemas.drafts.getCreation.output)
        .handler(({ context, input }) => context.draftService.creation.get(input.scope.draftId)),
      updateCreation: t
        .input(schemas.drafts.updateCreation.input)
        .output(schemas.drafts.updateCreation.output)
        .handler(({ context, input }) =>
          context.draftService.creation.update(input).catch(rethrowCreationDraftRefusal)
        ),
      deleteCreation: t
        .input(schemas.drafts.deleteCreation.input)
        .output(schemas.drafts.deleteCreation.output)
        .handler(({ context, input }) =>
          context.draftService.creation.delete(input.scope.draftId, input.ifStored)
        ),
      importLegacyCreation: t
        .input(schemas.drafts.importLegacyCreation.input)
        .output(schemas.drafts.importLegacyCreation.output)
        .handler(({ context, input }) =>
          context.draftService.creation.importLegacy(input).catch(rethrowCreationDraftRefusal)
        ),
      subscribe: t
        .input(schemas.drafts.subscribe.input)
        .output(schemas.drafts.subscribe.output)
        .handler(({ context, signal }) => subscribeDrafts(context, signal)),
    },
    agents: {
      list: t
        .input(schemas.agents.list.input)
        .output(schemas.agents.list.output)
        .handler(({ context, input }) => listAgentDefinitions(context, input)),
      get: t
        .input(schemas.agents.get.input)
        .output(schemas.agents.get.output)
        .handler(({ context, input }) => getAgentDefinition(context, input)),
    },
    agentSkills: {
      list: t
        .input(schemas.agentSkills.list.input)
        .output(schemas.agentSkills.list.output)
        .handler(({ context, input }) => listAgentSkills(context, input)),
      get: t
        .input(schemas.agentSkills.get.input)
        .output(schemas.agentSkills.get.output)
        .handler(({ context, input }) => getAgentSkill(context, input)),
    },
    workflows: {
      listRuns: t
        .input(schemas.workflows.listRuns.input)
        .output(schemas.workflows.listRuns.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => listWorkflowRuns(context, input.workspaceId))
        ),
      getRun: t
        .input(schemas.workflows.getRun.input)
        .output(schemas.workflows.getRun.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => getWorkflowRun(context, input))
        ),
      getRunStatuses: t
        .input(schemas.workflows.getRunStatuses.input)
        .output(schemas.workflows.getRunStatuses.output)
        .handler(({ context, input }) => getWorkflowRunStatuses(context, input.runs)),
      listActiveRuns: t
        .input(schemas.workflows.listActiveRuns.input)
        .output(schemas.workflows.listActiveRuns.output)
        .handler(({ context, input }) => listActiveWorkflowRuns(context, input.workspaceIds)),
      interrupt: t
        .input(schemas.workflows.interrupt.input)
        .output(schemas.workflows.interrupt.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => interruptWorkflowRun(context, input))
        ),
      resume: t
        .input(schemas.workflows.resume.input)
        .output(schemas.workflows.resume.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => resumeWorkflowRun(context, input))
        ),
      retryFromCheckpoint: t
        .input(schemas.workflows.retryFromCheckpoint.input)
        .output(schemas.workflows.retryFromCheckpoint.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => retryWorkflowRunFromCheckpoint(context, input))
        ),
      start: t
        .input(schemas.workflows.start.input)
        .output(schemas.workflows.start.output)
        .handler(({ context, input, signal }) =>
          handleWorkflowRequest(() => startWorkflowRun(context, input, signal))
        ),
      subscribe: t
        .input(schemas.workflows.subscribe.input)
        .output(schemas.workflows.subscribe.output)
        .handler(({ context, input, signal }) =>
          subscribeWorkflowRuns(context, input.workspaceId, signal)
        ),
      listScripts: t
        .input(schemas.workflows.listScripts.input)
        .output(schemas.workflows.listScripts.output)
        .handler(({ context, input }) =>
          handleWorkflowRequest(() => listWorkflowScripts(context, input.workspaceId))
        ),
    },
    providers: {
      discoverModels: t
        .input(schemas.providers.discoverModels.input)
        .output(schemas.providers.discoverModels.output)
        .handler(({ context, input, signal }) =>
          context.providerService.discoverModels(input.provider, signal)
        ),
      searchModelCatalog: t
        .input(schemas.providers.searchModelCatalog.input)
        .output(schemas.providers.searchModelCatalog.output)
        .handler(({ input }) => searchModelCatalog(input)),
      list: t
        .input(schemas.providers.list.input)
        .output(schemas.providers.list.output)
        .handler(({ context }) => context.providerService.list()),
      getConfig: t
        .input(schemas.providers.getConfig.input)
        .output(schemas.providers.getConfig.output)
        .handler(({ context }) => context.providerService.getConfig()),
      // Provider mutations run Effect generators via handlerGen; the wire
      // contracts are unchanged. The service pipelines are uninterruptible
      // (see asAtomicMutation in providerService.ts), so a client abort
      // cannot strand a persisted write without its post-write steps. Sync
      // reads (list/getConfig) and subscriptions stay plain handlers.
      addCustomProvider: t
        .input(schemas.providers.addCustomProvider.input)
        .output(schemas.providers.addCustomProvider.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.providerService.addCustomProviderEffect(input);
          })
        ),
      removeCustomProvider: t
        .input(schemas.providers.removeCustomProvider.input)
        .output(schemas.providers.removeCustomProvider.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.providerService.removeCustomProviderEffect(input.provider);
          })
        ),
      setProviderConfig: t
        .input(schemas.providers.setProviderConfig.input)
        .output(schemas.providers.setProviderConfig.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.providerService.setConfigEffect(
              input.provider,
              input.keyPath,
              input.value
            );
          })
        ),
      setModels: t
        .input(schemas.providers.setModels.input)
        .output(schemas.providers.setModels.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.providerService.setModelsEffect(input.provider, input.models);
          })
        ),
      onConfigChanged: t
        .input(schemas.providers.onConfigChanged.input)
        .output(schemas.providers.onConfigChanged.output)
        .handler(({ context, signal }) => subscribeProviderConfig(context, signal)),
    },
    // OAuth procedures (copilot/codex) run Effect generators
    // via handlerGen; the wire contracts are unchanged. Flow-starting
    // mutations are uninterruptible in the services (see the respective
    // startDesktopFlowEffect/startDeviceFlowEffect), so a client abort cannot
    // leak a loopback server or strand a flow record; waits are interruptible
    // (abandoning a wait leaves the flow's own lifecycle intact) and cancels
    // run guaranteed-finalizer cleanup.
    copilotOauth: {
      startDeviceFlow: t
        .input(schemas.copilotOauth.startDeviceFlow.input)
        .output(schemas.copilotOauth.startDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.copilotOauthService.startDeviceFlowEffect();
          })
        ),
      waitForDeviceFlow: t
        .input(schemas.copilotOauth.waitForDeviceFlow.input)
        .output(schemas.copilotOauth.waitForDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.copilotOauthService.waitForDeviceFlowEffect(input.flowId, {
              timeoutMs: input.timeoutMs,
            });
          })
        ),
      cancelDeviceFlow: t
        .input(schemas.copilotOauth.cancelDeviceFlow.input)
        .output(schemas.copilotOauth.cancelDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* context.copilotOauthService.cancelDeviceFlowEffect(input.flowId);
          })
        ),
    },
    codexOauth: {
      startDesktopFlow: t
        .input(schemas.codexOauth.startDesktopFlow.input)
        .output(schemas.codexOauth.startDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.codexOauthService.startDesktopFlowEffect();
          })
        ),
      waitForDesktopFlow: t
        .input(schemas.codexOauth.waitForDesktopFlow.input)
        .output(schemas.codexOauth.waitForDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.codexOauthService.waitForDesktopFlowEffect(input.flowId, {
              timeoutMs: input.timeoutMs,
            });
          })
        ),
      cancelDesktopFlow: t
        .input(schemas.codexOauth.cancelDesktopFlow.input)
        .output(schemas.codexOauth.cancelDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* context.codexOauthService.cancelDesktopFlowEffect(input.flowId);
          })
        ),
      startDeviceFlow: t
        .input(schemas.codexOauth.startDeviceFlow.input)
        .output(schemas.codexOauth.startDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.codexOauthService.startDeviceFlowEffect();
          })
        ),
      waitForDeviceFlow: t
        .input(schemas.codexOauth.waitForDeviceFlow.input)
        .output(schemas.codexOauth.waitForDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.codexOauthService.waitForDeviceFlowEffect(input.flowId, {
              timeoutMs: input.timeoutMs,
            });
          })
        ),
      cancelDeviceFlow: t
        .input(schemas.codexOauth.cancelDeviceFlow.input)
        .output(schemas.codexOauth.cancelDeviceFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* context.codexOauthService.cancelDeviceFlowEffect(input.flowId);
          })
        ),
      disconnect: t
        .input(schemas.codexOauth.disconnect.input)
        .output(schemas.codexOauth.disconnect.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.codexOauthService.disconnectEffect();
          })
        ),
    },
    coderOauth: {
      startDesktopFlow: t
        .input(schemas.coderOauth.startDesktopFlow.input)
        .output(schemas.coderOauth.startDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.coderOauthService.startDesktopFlowEffect({
              deploymentUrl: input.deploymentUrl,
              flowId: input.flowId,
            });
          })
        ),
      waitForDesktopFlow: t
        .input(schemas.coderOauth.waitForDesktopFlow.input)
        .output(schemas.coderOauth.waitForDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* context.coderOauthService.waitForDesktopFlowEffect(input.flowId, {
              timeoutMs: input.timeoutMs,
            });
          })
        ),
      cancelDesktopFlow: t
        .input(schemas.coderOauth.cancelDesktopFlow.input)
        .output(schemas.coderOauth.cancelDesktopFlow.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            yield* context.coderOauthService.cancelDesktopFlowEffect(input.flowId);
          })
        ),
      disconnect: t
        .input(schemas.coderOauth.disconnect.input)
        .output(schemas.coderOauth.disconnect.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.coderOauthService.disconnectEffect();
          })
        ),
      refreshModels: t
        .input(schemas.coderOauth.refreshModels.input)
        .output(schemas.coderOauth.refreshModels.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.coderOauthService.refreshModelsEffect();
          })
        ),
      refreshProviders: t
        .input(schemas.coderOauth.refreshProviders.input)
        .output(schemas.coderOauth.refreshProviders.output)
        .handler(
          handlerGen(function* ({ context }) {
            return yield* context.coderOauthService.refreshProvidersEffect();
          })
        ),
    },
    general: {
      listDirectory: t
        .input(schemas.general.listDirectory.input)
        .output(schemas.general.listDirectory.output)
        .handler(async ({ context, input }) => context.projectService.listDirectory(input.path)),
      createDirectory: t
        .input(schemas.general.createDirectory.input)
        .output(schemas.general.createDirectory.output)
        .handler(async ({ context, input }) => context.projectService.createDirectory(input.path)),
      ping: t
        .input(schemas.general.ping.input)
        .output(schemas.general.ping.output)
        .handler(({ input }) => `Pong: ${input}`),
      getLogPath: t
        .input(schemas.general.getLogPath.input)
        .output(schemas.general.getLogPath.output)
        .handler(() => {
          return { path: getLogFilePath() };
        }),
      clearLogs: t
        .input(schemas.general.clearLogs.input)
        .output(schemas.general.clearLogs.output)
        .handler(() => clearLogsForApi()),
      subscribeLogs: t
        .input(schemas.general.subscribeLogs.input)
        .output(schemas.general.subscribeLogs.output)
        .handler(({ context, input, signal }) =>
          subscribeLogs(context, input.level ?? "info", signal)
        ),
      restartApp: t
        .input(schemas.general.restartApp.input)
        .output(schemas.general.restartApp.output)
        .handler(({ context }) => context.windowService.restartApp()),
      openInEditor: t
        .input(schemas.general.openInEditor.input)
        .output(schemas.general.openInEditor.output)
        .handler(({ context, input }) => context.editorService.openInEditor(input)),
      recordEditorOpen: t
        .input(schemas.general.recordEditorOpen.input)
        .output(schemas.general.recordEditorOpen.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.recordExternalEditorOpen(
            input.workspaceId,
            input.launchToken,
            input.remotePath
          )
        ),
      rollbackEditorOpen: t
        .input(schemas.general.rollbackEditorOpen.input)
        .output(schemas.general.rollbackEditorOpen.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.rollbackRecordedEditorOpen(input.workspaceId, input.launchToken)
        ),
    },
    secrets: {
      get: t
        .input(schemas.secrets.get.input)
        .output(schemas.secrets.get.output)
        .handler(({ context, input }) => {
          const projectPath =
            typeof input.projectPath === "string" && input.projectPath.trim().length > 0
              ? input.projectPath
              : undefined;

          return projectPath
            ? context.secretsStore.getProjectSecrets(projectPath)
            : context.secretsStore.getGlobalSecrets();
        }),
      getInjectedGlobals: t
        .input(schemas.secrets.getInjectedGlobals.input)
        .output(schemas.secrets.getInjectedGlobals.output)
        .handler(({ context, input }) => {
          const projectPath =
            typeof input.projectPath === "string" && input.projectPath.trim().length > 0
              ? input.projectPath
              : undefined;

          if (!projectPath) {
            return [];
          }

          return context.secretsStore
            .getInjectedGlobalSecrets(projectPath)
            .map((secret) => secret.key);
        }),
      update: t
        .input(schemas.secrets.update.input)
        .output(schemas.secrets.update.output)
        .handler(async ({ context, input }) => {
          const projectPath =
            typeof input.projectPath === "string" && input.projectPath.trim().length > 0
              ? input.projectPath
              : undefined;

          try {
            if (projectPath) {
              await context.secretsStore.updateProjectSecrets(projectPath, input.secrets);
            } else {
              await context.secretsStore.updateGlobalSecrets(input.secrets);
            }

            return Ok(undefined);
          } catch (error) {
            const message = getErrorMessage(error);
            return Err(message);
          }
        }),
    },
    mcp: {
      settings: {
        read: t
          .input(schemas.mcp.settings.read.input)
          .output(schemas.mcp.settings.read.output)
          .handler(({ context, input, signal }) => readMcpSettingsRoute(context, input, signal)),
        update: t
          .input(schemas.mcp.settings.update.input)
          .output(schemas.mcp.settings.update.output)
          .handler(({ context, input, signal }) =>
            runMcpSettingsRoute(context, input.workspaceId, signal, async () =>
              mcpSettingsSnapshotForIpc(
                await context.mcpServerManager.saveSettings(
                  input.workspaceId,
                  input.serverName,
                  input.set,
                  input.instanceToken,
                  { signal }
                )
              )
            )
          ),
        runTool: t
          .input(schemas.mcp.settings.runTool.input)
          .output(schemas.mcp.settings.runTool.output)
          .handler(({ context, input, signal }) =>
            runMcpSettingsRoute(context, input.workspaceId, signal, () =>
              context.mcpServerManager.runSettingsTool(
                input.workspaceId,
                input.serverName,
                input.toolName,
                { instanceToken: input.instanceToken, readId: input.readId },
                { confirmed: input.confirmed, signal }
              )
            )
          ),
        openApp: t
          .input(schemas.mcp.settings.openApp.input)
          .output(schemas.mcp.settings.openApp.output)
          .handler(({ context, input, signal }) =>
            runMcpSettingsRoute(context, input.workspaceId, signal, () =>
              context.mcpServerManager.openSettingsApp(
                input.workspaceId,
                input.serverName,
                input.toolName,
                { instanceToken: input.instanceToken, readId: input.readId },
                { confirmed: input.confirmed, signal }
              )
            )
          ),
      },
      list: t
        .input(schemas.mcp.list.input)
        .output(schemas.mcp.list.output)
        .handler(({ context, input }) => context.mcpConfigService.listForApi(input)),

      add: t
        .input(schemas.mcp.add.input)
        .output(schemas.mcp.add.output)
        .handler(({ context, input }) => context.mcpConfigService.addForApi(input)),

      remove: t
        .input(schemas.mcp.remove.input)
        .output(schemas.mcp.remove.output)
        .handler(({ context, input }) => context.mcpConfigService.removeForApi(input.name)),

      test: t
        .input(schemas.mcp.test.input)
        .output(schemas.mcp.test.output)
        .handler(({ context, input }) => context.mcpServerManager.testForApi(input)),

      icon: t
        .input(schemas.mcp.icon.input)
        .output(schemas.mcp.icon.output)
        .handler(({ context, input }) => context.mcpServerManager.getIcon(input.iconRef)),
      icons: t
        .input(schemas.mcp.icons.input)
        .output(schemas.mcp.icons.output)
        .handler(({ context, input }) => context.mcpServerManager.getIcons(input.iconRefs)),

      setEnabled: t
        .input(schemas.mcp.setEnabled.input)
        .output(schemas.mcp.setEnabled.output)
        .handler(({ context, input }) =>
          context.mcpConfigService.setEnabledForApi(input.name, input.enabled)
        ),

      setToolAllowlist: t
        .input(schemas.mcp.setToolAllowlist.input)
        .output(schemas.mcp.setToolAllowlist.output)
        .handler(({ context, input }) =>
          context.mcpConfigService.setToolAllowlistForApi(input.name, input.toolAllowlist)
        ),
    },
    // Managed Agent Plugin installs. The service throws user-facing errors;
    // handlers translate them into Result values.
    agentPlugins: {
      preview: t
        .input(schemas.agentPlugins.preview.input)
        .output(schemas.agentPlugins.preview.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.previewResult({
            ...input,
            ref: input.ref ?? undefined,
            subpath: input.subpath ?? undefined,
          })
        ),
      skillsCliCommand: t
        .input(schemas.agentPlugins.skillsCliCommand.input)
        .output(schemas.agentPlugins.skillsCliCommand.output)
        .handler(({ input }) => skillsCliCommandResult(input)),
      install: t
        .input(schemas.agentPlugins.install.input)
        .output(schemas.agentPlugins.install.output)
        .handler(({ context, input }) => context.agentPluginInstallService.installResult(input)),
      list: t
        .input(schemas.agentPlugins.list.input)
        .output(schemas.agentPlugins.list.output)
        .handler(({ context }) => context.agentPluginInstallService.listResult()),
      getComponents: t
        .input(schemas.agentPlugins.getComponents.input)
        .output(schemas.agentPlugins.getComponents.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.getComponentsResult(input)
        ),
      getHooks: t
        .input(schemas.agentPlugins.getHooks.input)
        .output(schemas.agentPlugins.getHooks.output)
        .handler(({ context, input }) => context.agentPluginInstallService.getHooksResult(input)),
      setHookTrust: t
        .input(schemas.agentPlugins.setHookTrust.input)
        .output(schemas.agentPlugins.setHookTrust.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.setHookTrustResult(input)
        ),
      setComponents: t
        .input(schemas.agentPlugins.setComponents.input)
        .output(schemas.agentPlugins.setComponents.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.setComponentsResult(input)
        ),
      listForSettings: t
        .input(schemas.agentPlugins.listForSettings.input)
        .output(schemas.agentPlugins.listForSettings.output)
        .handler(({ context }) => context.agentPluginInstallService.listForSettings()),
      pendingSignOuts: t
        .input(schemas.agentPlugins.pendingSignOuts.input)
        .output(schemas.agentPlugins.pendingSignOuts.output)
        .handler(({ context }) => context.agentPluginInstallService.pendingSignOutStatus()),
      signOutPluginServers: t
        .input(schemas.agentPlugins.signOutPluginServers.input)
        .output(schemas.agentPlugins.signOutPluginServers.output)
        .handler(({ context }) => context.agentPluginInstallService.signOutPluginServersResult()),
      containerLocation: t
        .input(schemas.agentPlugins.containerLocation.input)
        .output(schemas.agentPlugins.containerLocation.output)
        .handler(({ context }) => context.agentPluginInstallService.containerLocation()),
      uninstall: t
        .input(schemas.agentPlugins.uninstall.input)
        .output(schemas.agentPlugins.uninstall.output)
        .handler(({ context, input }) => context.agentPluginInstallService.uninstallResult(input)),
      checkUpdates: t
        .input(schemas.agentPlugins.checkUpdates.input)
        .output(schemas.agentPlugins.checkUpdates.output)
        .handler(({ context }) => context.agentPluginInstallService.checkUpdatesResult()),
      previewUpdate: t
        .input(schemas.agentPlugins.previewUpdate.input)
        .output(schemas.agentPlugins.previewUpdate.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.previewUpdateResult(input)
        ),
      update: t
        .input(schemas.agentPlugins.update.input)
        .output(schemas.agentPlugins.update.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.updateResult({
            name: input.name,
            consent: input.consent ?? undefined,
          })
        ),
      previewComponentReview: t
        .input(schemas.agentPlugins.previewComponentReview.input)
        .output(schemas.agentPlugins.previewComponentReview.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.previewComponentReviewResult(input)
        ),
      confirmComponentReview: t
        .input(schemas.agentPlugins.confirmComponentReview.input)
        .output(schemas.agentPlugins.confirmComponentReview.output)
        .handler(({ context, input }) =>
          context.agentPluginInstallService.confirmComponentReviewResult(input)
        ),
    },
    mcpOauth: {
      onInsufficientScope: t
        .input(schemas.mcpOauth.onInsufficientScope.input)
        .output(schemas.mcpOauth.onInsufficientScope.output)
        .handler(({ context, signal }) => subscribeMcpInsufficientScope(context, signal)),
      startDesktopFlow: t
        .input(schemas.mcpOauth.startDesktopFlow.input)
        .output(schemas.mcpOauth.startDesktopFlow.output)
        .handler(({ context, input }) => context.mcpOauthService.startDesktopFlowForApi(input)),
      waitForDesktopFlow: t
        .input(schemas.mcpOauth.waitForDesktopFlow.input)
        .output(schemas.mcpOauth.waitForDesktopFlow.output)
        .handler(({ context, input }) =>
          context.mcpOauthService.waitForDesktopFlow(input.flowId, { timeoutMs: input.timeoutMs })
        ),
      cancelDesktopFlow: t
        .input(schemas.mcpOauth.cancelDesktopFlow.input)
        .output(schemas.mcpOauth.cancelDesktopFlow.output)
        .handler(({ context, input }) => context.mcpOauthService.cancelDesktopFlow(input.flowId)),
      startServerFlow: t
        .input(schemas.mcpOauth.startServerFlow.input)
        .output(schemas.mcpOauth.startServerFlow.output)
        .handler(({ context, input }) =>
          context.mcpOauthService.startServerFlowForApi(input, context.headers)
        ),
      waitForServerFlow: t
        .input(schemas.mcpOauth.waitForServerFlow.input)
        .output(schemas.mcpOauth.waitForServerFlow.output)
        .handler(({ context, input }) =>
          context.mcpOauthService.waitForServerFlow(input.flowId, { timeoutMs: input.timeoutMs })
        ),
      cancelServerFlow: t
        .input(schemas.mcpOauth.cancelServerFlow.input)
        .output(schemas.mcpOauth.cancelServerFlow.output)
        .handler(({ context, input }) => context.mcpOauthService.cancelServerFlow(input.flowId)),
      getAuthStatus: t
        .input(schemas.mcpOauth.getAuthStatus.input)
        .output(schemas.mcpOauth.getAuthStatus.output)
        .handler(({ context, input }) => context.mcpOauthService.getAuthStatusForApi(input)),
      logout: t
        .input(schemas.mcpOauth.logout.input)
        .output(schemas.mcpOauth.logout.output)
        .handler(({ context, input }) => context.mcpOauthService.logout(input)),
    },

    projects: {
      list: t
        .input(schemas.projects.list.input)
        .output(schemas.projects.list.output)
        .handler(({ context }) => context.projectService.list()),
      create: t
        .input(schemas.projects.create.input)
        .output(schemas.projects.create.output)
        .handler(async ({ context, input }) =>
          context.projectService.create(input.projectPath, { initGit: input.initGit })
        ),
      getDefaultProjectDir: t
        .input(schemas.projects.getDefaultProjectDir.input)
        .output(schemas.projects.getDefaultProjectDir.output)
        .handler(({ context }) => context.projectService.getDefaultProjectDir()),
      setDefaultProjectDir: t
        .input(schemas.projects.setDefaultProjectDir.input)
        .output(schemas.projects.setDefaultProjectDir.output)
        .handler(async ({ context, input }) => {
          await context.projectService.setDefaultProjectDir(input.path);
        }),
      clone: t
        .input(schemas.projects.clone.input)
        .output(schemas.projects.clone.output)
        .handler(({ context, input, signal }) =>
          context.projectService.cloneWithProgress(input, signal)
        ),
      pickDirectory: t
        .input(schemas.projects.pickDirectory.input)
        .output(schemas.projects.pickDirectory.output)
        .handler(async ({ context, input }) =>
          context.projectService.pickDirectory(input?.initialPath ?? null)
        ),
      getFileCompletions: t
        .input(schemas.projects.getFileCompletions.input)
        .output(schemas.projects.getFileCompletions.output)
        .handler(async ({ context, input }) =>
          context.projectService.getFileCompletions(input.projectPath, input.query, input.limit)
        ),
      runtimeAvailability: t
        .input(schemas.projects.runtimeAvailability.input)
        .output(schemas.projects.runtimeAvailability.output)
        .handler(async ({ input }) => checkRuntimeAvailability(input.projectPath)),
      listBranches: t
        .input(schemas.projects.listBranches.input)
        .output(schemas.projects.listBranches.output)
        .handler(async ({ context, input }) =>
          context.projectService.listBranches(input.projectPath)
        ),
      listSshConfigHosts: t
        .input(schemas.projects.listSshConfigHosts.input)
        .output(schemas.projects.listSshConfigHosts.output)
        .handler(async () => ({ hosts: await listSSHConfigHosts() })),
      gitInit: t
        .input(schemas.projects.gitInit.input)
        .output(schemas.projects.gitInit.output)
        .handler(async ({ context, input }) => context.projectService.gitInit(input.projectPath)),
      setTrust: t
        .input(schemas.projects.setTrust.input)
        .output(schemas.projects.setTrust.output)
        .handler(({ context, input }) =>
          context.projectService.setTrust(input.projectPath, input.trusted)
        ),
      setSshDirectoryTrust: t
        .input(schemas.projects.setSshDirectoryTrust.input)
        .output(schemas.projects.setSshDirectoryTrust.output)
        .handler(({ context, input }) => context.projectService.setSshDirectoryTrust(input)),

      setDisplayName: t
        .input(schemas.projects.setDisplayName.input)
        .output(schemas.projects.setDisplayName.output)
        .handler(({ context, input }) =>
          context.projectService.setDisplayName(input.projectPath, input.displayName)
        ),
      setColor: t
        .input(schemas.projects.setColor.input)
        .output(schemas.projects.setColor.output)
        .handler(({ context, input }) =>
          context.projectService.setColor(input.projectPath, input.color)
        ),
      setIcon: t
        .input(schemas.projects.setIcon.input)
        .output(schemas.projects.setIcon.output)
        .handler(({ context, input }) =>
          context.projectService.setIcon(input.projectPath, input.icon)
        ),
      setCustomInstructions: t
        .input(schemas.projects.setCustomInstructions.input)
        .output(schemas.projects.setCustomInstructions.output)
        .handler(({ context, input }) =>
          context.projectService.setCustomInstructions(input.projectPath, input.customInstructions)
        ),
      setCodeWorkspaceSyncPath: t
        .input(schemas.projects.setCodeWorkspaceSyncPath.input)
        .output(schemas.projects.setCodeWorkspaceSyncPath.output)
        .handler(({ context, input }) =>
          context.projectService.setCodeWorkspaceSyncPath(
            input.projectPath,
            input.codeWorkspaceSyncPath
          )
        ),

      remove: t
        .input(schemas.projects.remove.input)
        .output(schemas.projects.remove.output)
        .handler(({ context, input }) =>
          context.projectService.remove(input.projectPath, input.force ?? false)
        ),
      getRemovalBlockers: t
        .input(schemas.projects.getRemovalBlockers.input)
        .output(schemas.projects.getRemovalBlockers.output)
        .handler(({ context, input }) =>
          context.projectService.getRemovalBlockers(input.projectPath)
        ),
      secrets: {
        get: t
          .input(schemas.projects.secrets.get.input)
          .output(schemas.projects.secrets.get.output)
          .handler(({ context, input }) => context.projectService.getSecrets(input.projectPath)),
        update: t
          .input(schemas.projects.secrets.update.input)
          .output(schemas.projects.secrets.update.output)
          .handler(async ({ context, input }) =>
            context.projectService.updateSecrets(input.projectPath, input.secrets)
          ),
      },
      mcp: {
        list: t
          .input(schemas.projects.mcp.list.input)
          .output(schemas.projects.mcp.list.output)
          .handler(({ context, input }) => context.mcpConfigService.listForApi(input)),
        add: t
          .input(schemas.projects.mcp.add.input)
          .output(schemas.projects.mcp.add.output)
          .handler(({ context, input }) => context.mcpConfigService.addForApi(input)),
        remove: t
          .input(schemas.projects.mcp.remove.input)
          .output(schemas.projects.mcp.remove.output)
          .handler(({ context, input }) => context.mcpConfigService.removeForApi(input.name)),
        test: t
          .input(schemas.projects.mcp.test.input)
          .output(schemas.projects.mcp.test.output)
          .handler(({ context, input }) =>
            context.mcpServerManager.testForApi(input, { includeAgentPlugins: false })
          ),
        setEnabled: t
          .input(schemas.projects.mcp.setEnabled.input)
          .output(schemas.projects.mcp.setEnabled.output)
          .handler(({ context, input }) =>
            context.mcpConfigService.setEnabledForApi(input.name, input.enabled)
          ),
        setToolAllowlist: t
          .input(schemas.projects.mcp.setToolAllowlist.input)
          .output(schemas.projects.mcp.setToolAllowlist.output)
          .handler(({ context, input }) =>
            context.mcpConfigService.setToolAllowlistForApi(input.name, input.toolAllowlist)
          ),
      },

      mcpOauth: {
        startDesktopFlow: t
          .input(schemas.projects.mcpOauth.startDesktopFlow.input)
          .output(schemas.projects.mcpOauth.startDesktopFlow.output)
          .handler(({ context, input }) => context.mcpOauthService.startDesktopFlowForApi(input)),
        waitForDesktopFlow: t
          .input(schemas.projects.mcpOauth.waitForDesktopFlow.input)
          .output(schemas.projects.mcpOauth.waitForDesktopFlow.output)
          .handler(({ context, input }) =>
            context.mcpOauthService.waitForDesktopFlow(input.flowId, { timeoutMs: input.timeoutMs })
          ),
        cancelDesktopFlow: t
          .input(schemas.projects.mcpOauth.cancelDesktopFlow.input)
          .output(schemas.projects.mcpOauth.cancelDesktopFlow.output)
          .handler(({ context, input }) => context.mcpOauthService.cancelDesktopFlow(input.flowId)),
        startServerFlow: t
          .input(schemas.projects.mcpOauth.startServerFlow.input)
          .output(schemas.projects.mcpOauth.startServerFlow.output)
          .handler(({ context, input }) =>
            context.mcpOauthService.startServerFlowForApi(input, context.headers)
          ),
        waitForServerFlow: t
          .input(schemas.projects.mcpOauth.waitForServerFlow.input)
          .output(schemas.projects.mcpOauth.waitForServerFlow.output)
          .handler(({ context, input }) =>
            context.mcpOauthService.waitForServerFlow(input.flowId, { timeoutMs: input.timeoutMs })
          ),
        cancelServerFlow: t
          .input(schemas.projects.mcpOauth.cancelServerFlow.input)
          .output(schemas.projects.mcpOauth.cancelServerFlow.output)
          .handler(({ context, input }) => context.mcpOauthService.cancelServerFlow(input.flowId)),
        getAuthStatus: t
          .input(schemas.projects.mcpOauth.getAuthStatus.input)
          .output(schemas.projects.mcpOauth.getAuthStatus.output)
          .handler(({ context, input }) => context.mcpOauthService.getProjectAuthStatus(input)),
        logout: t
          .input(schemas.projects.mcpOauth.logout.input)
          .output(schemas.projects.mcpOauth.logout.output)
          .handler(({ context, input }) => context.mcpOauthService.logoutProjectServer(input)),
      },

      idleCompaction: {
        get: t
          .input(schemas.projects.idleCompaction.get.input)
          .output(schemas.projects.idleCompaction.get.output)
          .handler(({ context, input }) => ({
            hours: context.projectService.getIdleCompactionHours(input.projectPath),
          })),
        set: t
          .input(schemas.projects.idleCompaction.set.input)
          .output(schemas.projects.idleCompaction.set.output)
          .handler(({ context, input }) =>
            context.projectService.setIdleCompactionHours(input.projectPath, input.hours)
          ),
      },

      idleCleanup: {
        get: t
          .input(schemas.projects.idleCleanup.get.input)
          .output(schemas.projects.idleCleanup.get.output)
          .handler(({ context, input }) =>
            context.projectService.getIdleCleanupPolicy(input.projectPath)
          ),
        set: t
          .input(schemas.projects.idleCleanup.set.input)
          .output(schemas.projects.idleCleanup.set.output)
          .handler(({ context, input }) =>
            context.projectService.setIdleCleanupPolicy(input.projectPath, input.hours, input.mode)
          ),
      },
      subProjects: {
        assignWorkspace: t
          .input(schemas.projects.subProjects.assignWorkspace.input)
          .output(schemas.projects.subProjects.assignWorkspace.output)
          .handler(({ context, input }) =>
            context.projectService.assignWorkspaceToSubProjectAndSync(
              input.projectPath,
              input.workspaceId,
              input.subProjectPath
            )
          ),
      },
    },
    nameGeneration: {
      generate: t
        .input(schemas.nameGeneration.generate.input)
        .output(schemas.nameGeneration.generate.output)
        .handler(({ context, input }) => context.workspaceService.generateDraftIdentity(input)),
    },
    coder: {
      getInfo: t
        .input(schemas.coder.getInfo.input)
        .output(schemas.coder.getInfo.output)
        .handler(async ({ context }) => context.coderService.getCoderInfo()),
      listTemplates: t
        .input(schemas.coder.listTemplates.input)
        .output(schemas.coder.listTemplates.output)
        .handler(async ({ context }) => context.coderService.listTemplates()),
      listPresets: t
        .input(schemas.coder.listPresets.input)
        .output(schemas.coder.listPresets.output)
        .handler(async ({ context, input }) =>
          context.coderService.listPresets(input.template, input.org)
        ),
      listWorkspaces: t
        .input(schemas.coder.listWorkspaces.input)
        .output(schemas.coder.listWorkspaces.output)
        .handler(async ({ context }) => context.coderService.listWorkspaces()),
    },
    artifacts: {
      list: t
        .input(schemas.artifacts.list.input)
        .output(schemas.artifacts.list.output)
        .handler(({ context, input, signal }) => listArtifacts(context, input, signal)),
      read: t
        .input(schemas.artifacts.read.input)
        .output(schemas.artifacts.read.output)
        .handler(({ context, input, signal }) => readArtifact(context, input, signal)),
      capabilities: t
        .input(schemas.artifacts.capabilities.input)
        .output(schemas.artifacts.capabilities.output)
        .handler(({ context, input }) => getArtifactsCapabilities(context, input)),
      listPinned: t
        .input(schemas.artifacts.listPinned.input)
        .output(schemas.artifacts.listPinned.output)
        .handler(({ context, input }) => listPinnedFiles(context, input)),
      pinFile: t
        .input(schemas.artifacts.pinFile.input)
        .output(schemas.artifacts.pinFile.output)
        .handler(({ context, input }) => pinFile(context, input)),
      unpinFile: t
        .input(schemas.artifacts.unpinFile.input)
        .output(schemas.artifacts.unpinFile.output)
        .handler(({ context, input }) => unpinFile(context, input)),
      readPinned: t
        .input(schemas.artifacts.readPinned.input)
        .output(schemas.artifacts.readPinned.output)
        .handler(({ context, input }) => readPinnedFile(context, input)),
      listShelf: t
        .input(schemas.artifacts.listShelf.input)
        .output(schemas.artifacts.listShelf.output)
        .handler(({ context, input }) => listShelfRoute(context, input)),
      readShelf: t
        .input(schemas.artifacts.readShelf.input)
        .output(schemas.artifacts.readShelf.output)
        .handler(({ context, input }) => readShelfRoute(context, input, MAX_ARTIFACT_READ_BYTES)),
      pinToShelf: t
        .input(schemas.artifacts.pinToShelf.input)
        .output(schemas.artifacts.pinToShelf.output)
        .handler(({ context, input }) => pinToShelfRoute(context, input)),
      unpinShelf: t
        .input(schemas.artifacts.unpinShelf.input)
        .output(schemas.artifacts.unpinShelf.output)
        .handler(({ context, input }) => unpinShelfRoute(context, input)),
      sendInteraction: t
        .input(schemas.artifacts.sendInteraction.input)
        .output(schemas.artifacts.sendInteraction.output)
        .handler(({ context, input }) => sendInteractionRoute(context, input)),
      getState: t
        .input(schemas.artifacts.getState.input)
        .output(schemas.artifacts.getState.output)
        .handler(({ context, input }) => getStateRoute(context, input)),
      setState: t
        .input(schemas.artifacts.setState.input)
        .output(schemas.artifacts.setState.output)
        .handler(({ context, input }) => setStateRoute(context, input)),
    },
    mcpApps: {
      getView: t
        .input(schemas.mcpApps.getView.input)
        .output(schemas.mcpApps.getView.output)
        .handler(({ context, input, signal }) =>
          getMcpAppView(context, input, signal, (workspaceId, warmSignal) =>
            listWorkspaceMcpPrompts(context, workspaceId, warmSignal)
          )
        ),
      getViewRecords: t
        .input(schemas.mcpApps.getViewRecords.input)
        .output(schemas.mcpApps.getViewRecords.output)
        .handler(({ context, input }) => getMcpAppViewRecords(context, input)),
      callTool: t
        .input(schemas.mcpApps.callTool.input)
        .output(schemas.mcpApps.callTool.output)
        .handler(({ context, input, signal }) => callMcpAppTool(context, input, signal)),
      readResource: t
        .input(schemas.mcpApps.readResource.input)
        .output(schemas.mcpApps.readResource.output)
        .handler(({ context, input, signal }) => readMcpAppServerResource(context, input, signal)),
      updateModelContext: t
        .input(schemas.mcpApps.updateModelContext.input)
        .output(schemas.mcpApps.updateModelContext.output)
        .handler(({ context, input }) => updateMcpAppModelContext(context, input)),
      setWidgetState: t
        .input(schemas.mcpApps.setWidgetState.input)
        .output(schemas.mcpApps.setWidgetState.output)
        .handler(({ context, input }) => setMcpAppWidgetState(context, input)),
      approveViewDomains: t
        .input(schemas.mcpApps.approveViewDomains.input)
        .output(schemas.mcpApps.approveViewDomains.output)
        .handler(({ context, input }) => approveMcpAppViewDomains(context, input)),
      listViewDomains: t
        .input(schemas.mcpApps.listViewDomains.input)
        .output(schemas.mcpApps.listViewDomains.output)
        .handler(({ context }) => listMcpAppViewDomains(context)),
      readViewDomains: t
        .input(schemas.mcpApps.readViewDomains.input)
        .output(schemas.mcpApps.readViewDomains.output)
        .handler(({ context }) => readMcpAppViewDomains(context)),
      revokeViewDomains: t
        .input(schemas.mcpApps.revokeViewDomains.input)
        .output(schemas.mcpApps.revokeViewDomains.output)
        .handler(({ context, input }) => revokeMcpAppViewDomains(context, input)),
      listEntrypoints: t
        .input(schemas.mcpApps.listEntrypoints.input)
        .output(schemas.mcpApps.listEntrypoints.output)
        .handler(({ context, input, signal }) =>
          listMcpAppEntrypoints(context, input.workspaceId, signal, (workspaceId, warmSignal) =>
            warmWorkspaceMcpServers(context, workspaceId, warmSignal)
          )
        ),
      onEntrypointsChanged: t
        .input(schemas.mcpApps.onEntrypointsChanged.input)
        .output(schemas.mcpApps.onEntrypointsChanged.output)
        .handler(({ context, input, signal }) =>
          subscribeMcpAppEntrypointChanges(context, input.workspaceId, signal)
        ),
      openEntrypoint: t
        .input(schemas.mcpApps.openEntrypoint.input)
        .output(schemas.mcpApps.openEntrypoint.output)
        .handler(({ context, input, signal }) =>
          openMcpAppEntrypoint(context, input, signal, (workspaceId, warmSignal) =>
            warmWorkspaceMcpServers(context, workspaceId, warmSignal)
          )
        ),
    },
    // Memory handlers run Effect generators via handlerGen (client aborts
    // interrupt the fiber); the wire contracts are unchanged.
    memory: {
      list: t
        .input(schemas.memory.list.input)
        .output(schemas.memory.list.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* listMemoryEffect(context, input);
          })
        ),
      read: t
        .input(schemas.memory.read.input)
        .output(schemas.memory.read.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* readMemoryEffect(context, input);
          })
        ),
      save: t
        .input(schemas.memory.save.input)
        .output(schemas.memory.save.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* saveMemoryEffect(context, input);
          })
        ),
      delete: t
        .input(schemas.memory.delete.input)
        .output(schemas.memory.delete.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* deleteMemoryEffect(context, input);
          })
        ),
      setPinned: t
        .input(schemas.memory.setPinned.input)
        .output(schemas.memory.setPinned.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* setMemoryPinnedEffect(context, input);
          })
        ),
      consolidationStatus: t
        .input(schemas.memory.consolidationStatus.input)
        .output(schemas.memory.consolidationStatus.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* getMemoryConsolidationStatusEffect(context, input);
          })
        ),
      consolidate: t
        .input(schemas.memory.consolidate.input)
        .output(schemas.memory.consolidate.output)
        .handler(
          handlerGen(function* ({ context }, input) {
            return yield* consolidateMemoryEffect(context, input);
          })
        ),
      // Subscription, not a unary call: the handler returns an event iterator,
      // which handlerGen cannot produce. Rides the Effect Stream bridge
      // (streamBridge.ts) via subscribeMemoryChanges.
      onChange: t
        .input(schemas.memory.onChange.input)
        .output(schemas.memory.onChange.output)

        .handler(({ context, input, signal }) =>
          subscribeMemoryChanges(context, input.workspaceId ?? null, signal, () =>
            assertMemoryEnabled(context)
          )
        ),
    },
    workspace: {
      list: t
        .input(schemas.workspace.list.input)
        .output(schemas.workspace.list.output)
        .handler(({ context, input }) =>
          context.workspaceService.listByArchivedStatus(input?.archived === true)
        ),
      listKnownIdsForStorageGc: t
        .input(schemas.workspace.listKnownIdsForStorageGc.input)
        .output(schemas.workspace.listKnownIdsForStorageGc.output)
        .handler(async ({ context }) => ({
          workspaceIds: await context.workspaceService.listKnownIdsForStorageGc(),
        })),
      create: t
        .input(schemas.workspace.create.input)
        .output(schemas.workspace.create.output)
        .handler(({ context, input }) => createWorkspace(context, input)),
      createScratch: t
        .input(schemas.workspace.createScratch.input)
        .output(schemas.workspace.createScratch.output)
        .handler(({ context, input }) => createScratchWorkspace(context, input.title)),
      createMultiProject: t
        .input(schemas.workspace.createMultiProject.input)
        .output(schemas.workspace.createMultiProject.output)
        .handler(({ context, input }) => createMultiProjectWorkspace(context, input)),
      remove: t
        .input(schemas.workspace.remove.input)
        .output(schemas.workspace.remove.output)
        .handler(({ context, input }) => removeWorkspace(context, input)),
      timeline: {
        list: t
          .input(schemas.workspace.timeline.list.input)
          .output(schemas.workspace.timeline.list.output)
          .handler(({ context, input }) => {
            const { workspaceId, ...listInput } = input;
            return context.timelineService.list(workspaceId, listInput);
          }),
        subscribe: t
          .input(schemas.workspace.timeline.subscribe.input)
          .output(schemas.workspace.timeline.subscribe.output)
          .handler(({ context, input, signal }) =>
            subscribeTimeline(context, input.workspaceId, signal)
          ),
        preview: t
          .input(schemas.workspace.timeline.preview.input)
          .output(schemas.workspace.timeline.preview.output)
          .handler(({ context, input }) => {
            const { workspaceId, ...anchor } = input;
            return context.timelineService.previewAnchor(workspaceId, anchor);
          }),
      },
      heartbeat: {
        get: t
          .input(schemas.workspace.heartbeat.get.input)
          .output(schemas.workspace.heartbeat.get.output)
          .handler(({ context, input }) =>
            context.workspaceService.getHeartbeatSettings(input.workspaceId, {
              // The dialog needs the saved shape to tell an override from the default (#5692).
              resolveDefaultInterval: false,
            })
          ),
        set: t
          .input(schemas.workspace.heartbeat.set.input)
          .output(schemas.workspace.heartbeat.set.output)
          .handler(({ context, input }) => setWorkspaceHeartbeat(context, input)),
        next: t
          .input(schemas.workspace.heartbeat.next.input)
          .output(schemas.workspace.heartbeat.next.output)
          .handler(
            handlerGen(function* (_options, input) {
              const heartbeat = yield* Heartbeat;
              return heartbeat.getMsUntilNextHeartbeat(input.workspaceId);
            })
          ),
      },
      goalDefaults: {
        // Per-workspace override of the global `goalDefaults` block.
        // `get` returns `null` when this workspace has no override.
        // `set` accepts a sparse shape — passing `null` for every field
        // clears the record entirely (so workspace falls back to global).
        get: t
          .input(schemas.workspace.goalDefaults.get.input)
          .output(schemas.workspace.goalDefaults.get.output)
          .handler(({ context, input }) =>
            context.workspaceService.getWorkspaceGoalDefaults(input.workspaceId)
          ),
        set: t
          .input(schemas.workspace.goalDefaults.set.input)
          .output(schemas.workspace.goalDefaults.set.output)
          .handler(({ context, input }) =>
            context.workspaceService.setWorkspaceGoalDefaults(input.workspaceId, {
              defaultBudgetCents: input.defaultBudgetCents,
              defaultTurnCap: input.defaultTurnCap,
              alwaysRequireExplicitBudget: input.alwaysRequireExplicitBudget,
            })
          ),
      },
      updateAgentAISettings: t
        .input(schemas.workspace.updateAgentAISettings.input)
        .output(schemas.workspace.updateAgentAISettings.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.updateAgentAISettings(
            input.workspaceId,
            input.agentId,
            input.aiSettings,
            { persistSelectedAgentId: input.persistSelectedAgentId === true }
          )
        ),
      rename: t
        .input(schemas.workspace.rename.input)
        .output(schemas.workspace.rename.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.rename(input.workspaceId, input.newName)
        ),
      updateModeAISettings: t
        .input(schemas.workspace.updateModeAISettings.input)
        .output(schemas.workspace.updateModeAISettings.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.updateModeAISettings(
            input.workspaceId,
            input.mode,
            input.aiSettings
          )
        ),
      setActiveTurnThinkingLevel: t
        .input(schemas.workspace.setActiveTurnThinkingLevel.input)
        .output(schemas.workspace.setActiveTurnThinkingLevel.output)
        .handler(({ context, input }) =>
          context.workspaceService.setActiveTurnThinkingLevel(
            input.workspaceId,
            input.thinkingLevel
          )
        ),
      setActiveTurnServiceTier: t
        .input(schemas.workspace.setActiveTurnServiceTier.input)
        .output(schemas.workspace.setActiveTurnServiceTier.output)
        .handler(({ context, input }) =>
          context.workspaceService.setActiveTurnServiceTier(input.workspaceId, input.serviceTier)
        ),
      updateTitle: t
        .input(schemas.workspace.updateTitle.input)
        .output(schemas.workspace.updateTitle.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.updateTitle(input.workspaceId, input.title)
        ),
      setPinned: t
        .input(schemas.workspace.setPinned.input)
        .output(schemas.workspace.setPinned.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.setPinned(input.workspaceId, input.pinned)
        ),
      keepInterruptedDelegatedWorkspace: t
        .input(schemas.workspace.keepInterruptedDelegatedWorkspace.input)
        .output(schemas.workspace.keepInterruptedDelegatedWorkspace.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.keepInterruptedDelegatedWorkspace(input.workspaceId)
        ),
      reorderPinned: t
        .input(schemas.workspace.reorderPinned.input)
        .output(schemas.workspace.reorderPinned.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.reorderPinned(input.workspaceIds)
        ),
      updateTags: t
        .input(schemas.workspace.updateTags.input)
        .output(schemas.workspace.updateTags.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.updateTags(input.workspaceId, input.tags)
        ),
      regenerateTitle: t
        .input(schemas.workspace.regenerateTitle.input)
        .output(schemas.workspace.regenerateTitle.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.regenerateTitle(input.workspaceId)
        ),
      preflightArchive: t
        .input(schemas.workspace.preflightArchive.input)
        .output(schemas.workspace.preflightArchive.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.preflightArchiveWithSubagents(input.workspaceId)
        ),
      archive: t
        .input(schemas.workspace.archive.input)
        .output(schemas.workspace.archive.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.archive(
            input.workspaceId,
            input.acknowledgedUntrackedPaths ?? undefined,
            {
              acknowledgedSubagentUntrackedPaths: input.acknowledgedSubagentUntrackedPaths,
              acknowledgedUnknownProcessRecords: input.acknowledgedUnknownProcessRecords,
              stopActiveDescendants: true,
            }
          )
        ),
      unarchive: t
        .input(schemas.workspace.unarchive.input)
        .output(schemas.workspace.unarchive.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.unarchive(input.workspaceId)
        ),
      deleteWorktree: t
        .input(schemas.workspace.deleteWorktree.input)
        .output(schemas.workspace.deleteWorktree.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.deleteWorktree(input.workspaceId)
        ),
      stopRuntime: t
        .input(schemas.workspace.stopRuntime.input)
        .output(schemas.workspace.stopRuntime.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.stopRuntime(input.workspaceId)
        ),
      getRuntimeStatuses: t
        .input(schemas.workspace.getRuntimeStatuses.input)
        .output(schemas.workspace.getRuntimeStatuses.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.getRuntimeStatuses(input.workspaceIds)
        ),
      runCleanup: t
        .input(schemas.workspace.runCleanup.input)
        .output(schemas.workspace.runCleanup.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.runKeptWorktreeCleanup(input.workspaceId)
        ),
      getStorageStatuses: t
        .input(schemas.workspace.getStorageStatuses.input)
        .output(schemas.workspace.getStorageStatuses.output)
        .handler(async ({ context, input, signal }) =>
          context.workspaceService.getStorageStatuses(input.workspaceIds, signal)
        ),
      getProjectGitStatuses: t
        .input(schemas.workspace.getProjectGitStatuses.input)
        .output(schemas.workspace.getProjectGitStatuses.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.getProjectGitStatuses(input.workspaceId, input.baseRef)
        ),
      archiveMergedInProject: t
        .input(schemas.workspace.archiveMergedInProject.input)
        .output(schemas.workspace.archiveMergedInProject.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.archiveMergedInProject(input.projectPath)
        ),
      fork: t
        .input(schemas.workspace.fork.input)
        .output(schemas.workspace.fork.output)
        .handler(({ context, input }) => forkWorkspace(context, input)),
      createSideChat: t
        .input(schemas.workspace.createSideChat.input)
        .output(schemas.workspace.createSideChat.output)
        .handler(({ context, input }) => createSideChat(context, input)),
      stageAttachment: t
        .input(schemas.workspace.stageAttachment.input)
        .output(schemas.workspace.stageAttachment.output)
        .handler(async ({ context, input }) => context.workspaceService.stageAttachment(input)),
      uploadAttachmentChunk: t
        .input(schemas.workspace.uploadAttachmentChunk.input)
        .output(schemas.workspace.uploadAttachmentChunk.output)
        .handler(({ context, input }) => context.workspaceService.uploadAttachmentChunk(input)),
      downloadStagedAttachment: t
        .input(schemas.workspace.downloadStagedAttachment.input)
        .output(schemas.workspace.downloadStagedAttachment.output)
        .handler(async function* ({ context, input }) {
          yield* toStagedDownloadEvents(
            await context.workspaceService.downloadStagedAttachment(input)
          );
        }),
      sendMessage: t
        .input(schemas.workspace.sendMessage.input)
        .output(schemas.workspace.sendMessage.output)
        .handler(({ context, input }) => sendWorkspaceMessage(context, input)),
      answerAskUserQuestion: t
        .input(schemas.workspace.answerAskUserQuestion.input)
        .output(schemas.workspace.answerAskUserQuestion.output)
        .handler(({ context, input }) => answerWorkspaceQuestion(context, input)),
      answerSandboxApproval: t
        .input(schemas.workspace.answerSandboxApproval.input)
        .output(schemas.workspace.answerSandboxApproval.output)
        .handler(({ input }) => answerWorkspaceSandboxApproval(input)),
      answerDelegatedToolCall: t
        .input(schemas.workspace.answerDelegatedToolCall.input)
        .output(schemas.workspace.answerDelegatedToolCall.output)
        .handler(({ context, input }) => answerDelegatedWorkspaceToolCall(context, input)),
      resumeStream: t
        .input(schemas.workspace.resumeStream.input)
        .output(schemas.workspace.resumeStream.output)
        .handler(({ context, input }) => resumeWorkspaceStream(context, input)),
      setAutoRetryEnabled: t
        .input(schemas.workspace.setAutoRetryEnabled.input)
        .output(schemas.workspace.setAutoRetryEnabled.output)
        .handler(({ context, input }) =>
          context.workspaceService.setAutoRetryEnabled(
            input.workspaceId,
            input.enabled,
            input.persist ?? true
          )
        ),
      setUnrelatedWorkspaceConsent: t
        .input(schemas.workspace.setUnrelatedWorkspaceConsent.input)
        .output(schemas.workspace.setUnrelatedWorkspaceConsent.output)
        .handler(({ context, input }) =>
          context.workspaceService.setUnrelatedWorkspaceConsent(input.workspaceId, input.enabled)
        ),
      setMessagingTag: t
        .input(schemas.workspace.setMessagingTag.input)
        .output(schemas.workspace.setMessagingTag.output)
        .handler(({ context, input }) =>
          context.workspaceService.setMessagingTag(input.workspaceId, input.tag)
        ),
      setAgentMessageDispatchMode: t
        .input(schemas.workspace.setAgentMessageDispatchMode.input)
        .output(schemas.workspace.setAgentMessageDispatchMode.output)
        .handler(({ context, input }) =>
          context.workspaceService.setAgentMessageDispatchMode(input.workspaceId, input.mode)
        ),
      interruptStream: t
        .input(schemas.workspace.interruptStream.input)
        .output(schemas.workspace.interruptStream.output)
        .handler(({ context, input }) =>
          context.workspaceService.interruptStream(input.workspaceId, input.options)
        ),
      clearQueue: t
        .input(schemas.workspace.clearQueue.input)
        .output(schemas.workspace.clearQueue.output)
        .handler(({ context, input }) =>
          context.workspaceService.clearQueue(input.workspaceId, { composerOnly: true })
        ),
      getSendStatus: t
        .input(schemas.workspace.getSendStatus.input)
        .output(schemas.workspace.getSendStatus.output)
        .handler(({ context, input }) =>
          context.workspaceService.getSendStatus(input.workspaceId, input.sendIds, input.receiverId)
        ),
      sendHeldInput: t
        .input(schemas.workspace.sendHeldInput.input)
        .output(schemas.workspace.sendHeldInput.output)
        .handler(({ context, input }) =>
          context.workspaceService.sendHeldInput(
            input.workspaceId,
            input.heldInputId,
            input.acpCorrelation
          )
        ),
      discardHeldInput: t
        .input(schemas.workspace.discardHeldInput.input)
        .output(schemas.workspace.discardHeldInput.output)
        .handler(({ context, input }) =>
          context.workspaceService.discardHeldInput(input.workspaceId, input.heldInputId)
        ),
      setQueuedMessageDispatchMode: t
        .input(schemas.workspace.setQueuedMessageDispatchMode.input)
        .output(schemas.workspace.setQueuedMessageDispatchMode.output)
        .handler(({ context, input }) =>
          context.workspaceService.setQueuedMessageDispatchMode(
            input.workspaceId,
            input.queueDispatchMode
          )
        ),
      truncateHistory: t
        .input(schemas.workspace.truncateHistory.input)
        .output(schemas.workspace.truncateHistory.output)
        .handler(({ context, input }) =>
          context.workspaceService.truncateHistory(input.workspaceId, input.percentage)
        ),
      resetContext: t
        .input(schemas.workspace.resetContext.input)
        .output(schemas.workspace.resetContext.output)
        .handler(({ context, input }) => context.workspaceService.resetContext(input.workspaceId)),
      planReview: {
        getState: t
          .input(schemas.workspace.planReview.getState.input)
          .output(schemas.workspace.planReview.getState.output)
          .handler(({ context, input }) =>
            context.workspaceService.planReviewGetState(input.workspaceId)
          ),
        ensureSnapshot: t
          .input(schemas.workspace.planReview.ensureSnapshot.input)
          .output(schemas.workspace.planReview.ensureSnapshot.output)
          .handler(({ context, input }) =>
            context.workspaceService.planReviewEnsureSnapshot(
              input.workspaceId,
              input.proposalToolCallId ?? undefined
            )
          ),
        setThreadResolved: t
          .input(schemas.workspace.planReview.setThreadResolved.input)
          .output(schemas.workspace.planReview.setThreadResolved.output)
          .handler(({ context, input }) =>
            context.workspaceService.planReviewSetThreadResolved(
              input.workspaceId,
              input.threadId,
              input.resolved
            )
          ),
        submitFeedback: t
          .input(schemas.workspace.planReview.submitFeedback.input)
          .output(schemas.workspace.planReview.submitFeedback.output)
          .handler(({ context, input }) =>
            context.workspaceService.planReviewSubmitFeedback(input.workspaceId, {
              snapshotId: input.snapshotId,
              summary: input.summary ?? undefined,
              comments: input.comments,
              replies: input.replies,
              options: input.options,
            })
          ),
      },
      replaceChatHistory: t
        .input(schemas.workspace.replaceChatHistory.input)
        .output(schemas.workspace.replaceChatHistory.output)
        .handler(({ context, input }) =>
          context.workspaceService.replaceHistory(input.workspaceId, input.summaryMessage, {
            mode: input.mode,
            deletePlanFile: input.deletePlanFile,
          })
        ),
      getDevcontainerInfo: t
        .input(schemas.workspace.getDevcontainerInfo.input)
        .output(schemas.workspace.getDevcontainerInfo.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.getDevcontainerInfo(input.workspaceId)
        ),
      getInfo: t
        .input(schemas.workspace.getInfo.input)
        .output(schemas.workspace.getInfo.output)
        .handler(async ({ context, input }) => {
          const info = await context.workspaceService.getInfo(input.workspaceId);
          // A failed config load hides every workspace. Report why instead of a null that
          // reads as "workspace removed" (#5757).
          const loadError = info === null ? context.config.getConfigLoadError() : null;
          if (loadError !== null) {
            throw new ORPCError("SERVICE_UNAVAILABLE", { message: loadError });
          }
          return info;
        }),
      getLastLlmRequest: t
        .input(schemas.workspace.getLastLlmRequest.input)
        .output(schemas.workspace.getLastLlmRequest.output)
        .handler(({ context, input }) =>
          context.aiService.debugGetLastLlmRequest(input.workspaceId)
        ),
      getFullReplay: t
        .input(schemas.workspace.getFullReplay.input)
        .output(schemas.workspace.getFullReplay.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.getFullReplay(input.workspaceId)
        ),
      getSubagentTranscript: t
        .input(schemas.workspace.getSubagentTranscript.input)
        .output(schemas.workspace.getSubagentTranscript.output)
        .handler(({ context, input }) =>
          context.historyService.getSubagentTranscript(
            { taskId: input.taskId, requestingWorkspaceId: input.workspaceId },
            { taskService: context.taskService, aiService: context.aiService }
          )
        ),
      executeBash: t
        .input(schemas.workspace.executeBash.input)
        .output(schemas.workspace.executeBash.output)
        .handler(({ context, input }) =>
          context.workspaceService.executeBash(
            input.workspaceId,
            input.script,
            input.options ?? {},
            input.command ?? undefined,
            input.args ?? undefined
          )
        ),
      getFileCompletions: t
        .input(schemas.workspace.getFileCompletions.input)
        .output(schemas.workspace.getFileCompletions.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.getFileCompletions(input.workspaceId, input.query, input.limit)
        ),
      onChat: tSelfValidatedOutput
        .input(schemas.workspace.onChat.input)
        .output(schemas.workspace.onChat.output)
        .handler(({ context, input, signal }) =>
          atRecentSteps(
            atDetail(
              subscribeWorkspaceChat(context, input, signal, { validateOutput: true }),
              input.detail
            ),
            input.recentSteps
          )
        ),
      // Self-validated like onChat: the replay's rows are the wire schema's parse output, and the
      // cut events are not re-parsed.
      readWaits: tSelfValidatedOutput
        .input(schemas.workspace.readWaits.input)
        .output(schemas.workspace.readWaits.output)
        .handler(({ context, input, signal }) => subscribeChatWaits(context, input, signal)),
      onMetadata: t
        .input(schemas.workspace.onMetadata.input)
        .output(schemas.workspace.onMetadata.output)
        .handler(({ context, input, signal }) =>
          subscribeMetadata(context, input?.archived === true, signal)
        ),
      activity: {
        list: t
          .input(schemas.workspace.activity.list.input)
          .output(schemas.workspace.activity.list.output)
          .handler(async ({ context }) => context.workspaceService.getActivityList()),
        subscribe: t
          .input(schemas.workspace.activity.subscribe.input)
          .output(schemas.workspace.activity.subscribe.output)
          .handler(({ context, signal }) => subscribeWorkspaceActivity(context, signal)),
      },
      notifications: {
        poll: t
          .input(schemas.workspace.notifications.poll.input)
          .output(schemas.workspace.notifications.poll.output)
          .handler(({ context, input }) => context.workspaceService.pollUserNotifications(input)),
      },
      history: {
        // Validated here, before the cut: `trimmed` is no wire field, so oRPC would strip it.
        loadMore: tSelfValidatedOutput
          .input(schemas.workspace.history.loadMore.input)
          .output(schemas.workspace.history.loadMore.output)
          .handler(async ({ context, input }) =>
            withRecentSteps(
              withPageDetail(
                schemas.workspace.history.loadMore.output.parse(
                  await context.workspaceService.getHistoryLoadMoreWithBridgeCalls(
                    input.workspaceId,
                    input.cursor,
                    { windowed: input.windowed === true }
                  )
                ),
                input.detail
              ),
              input.recentSteps
            )
          ),
        getParts: t
          .input(schemas.workspace.history.getParts.input)
          .output(schemas.workspace.history.getParts.output)
          .handler(({ context, input }) => readChatParts(context, input)),
        earlierParts: t
          .input(schemas.workspace.history.earlierParts.input)
          .output(schemas.workspace.history.earlierParts.output)
          .handler(async ({ context, input }) =>
            earlierParts(await readRowParts(context, input), input.throughToolCallId)
          ),
        editFence: t
          .input(schemas.workspace.history.editFence.input)
          .output(schemas.workspace.history.editFence.output)
          .handler(({ context, input }) =>
            context.historyService.readHistoryEditPrecondition(
              input.workspaceId,
              input.editMessageId
            )
          ),
        // The static first view's read: bounded and cheap, no replay (see workspaceViewTail.ts).
        tail: t
          .input(schemas.workspace.history.tail.input)
          .output(schemas.workspace.history.tail.output)
          .handler(({ context, input }) => readWorkspaceViewTail(context, input.workspaceId)),
        lastUserPrompt: t
          .input(schemas.workspace.history.lastUserPrompt.input)
          .output(schemas.workspace.history.lastUserPrompt.output)
          .handler(async ({ context, input }) =>
            context.workspaceService.getLastUserPrompt(input.workspaceId)
          ),
      },
      getPlanContent: t
        .input(schemas.workspace.getPlanContent.input)
        .output(schemas.workspace.getPlanContent.output)
        .handler(({ context, input }) => getWorkspacePlanContent(context, input.workspaceId)),
      watchers: {
        subscribe: t
          .input(schemas.workspace.watchers.subscribe.input)
          .output(schemas.workspace.watchers.subscribe.output)
          .handler(({ context, input, signal }) =>
            subscribeWatchers(context, input.workspaceId, signal)
          ),
        stop: t
          .input(schemas.workspace.watchers.stop.input)
          .output(schemas.workspace.watchers.stop.output)
          .handler(({ context, input }) => stopWatcher(context, input.workspaceId, input.name)),
      },
      backgroundBashes: {
        subscribe: t
          .input(schemas.workspace.backgroundBashes.subscribe.input)
          .output(schemas.workspace.backgroundBashes.subscribe.output)

          .handler(({ context, input, signal }) =>
            subscribeBackgroundBashes(context, input.workspaceId, signal)
          ),

        terminate: t
          .input(schemas.workspace.backgroundBashes.terminate.input)
          .output(schemas.workspace.backgroundBashes.terminate.output)
          .handler(({ context, input }) =>
            context.workspaceService.terminateBackgroundProcess(input.workspaceId, input.processId)
          ),
        sendToBackground: t
          .input(schemas.workspace.backgroundBashes.sendToBackground.input)
          .output(schemas.workspace.backgroundBashes.sendToBackground.output)
          .handler(({ context, input }) =>
            context.workspaceService.sendToBackground(input.toolCallId)
          ),
        getOutput: t
          .input(schemas.workspace.backgroundBashes.getOutput.input)
          .output(schemas.workspace.backgroundBashes.getOutput.output)
          .handler(({ context, input }) => getBackgroundBashOutput(context, input)),
      },
      getPostCompactionState: t
        .input(schemas.workspace.getPostCompactionState.input)
        .output(schemas.workspace.getPostCompactionState.output)
        .handler(({ context, input }) =>
          context.workspaceService.getPostCompactionState(input.workspaceId)
        ),
      getImportableLegacyPlan: t
        .input(schemas.workspace.getImportableLegacyPlan.input)
        .output(schemas.workspace.getImportableLegacyPlan.output)
        .handler(({ context, input }) =>
          context.workspaceService.getImportableLegacyPlan(input.workspaceId)
        ),
      importLegacyPlan: t
        .input(schemas.workspace.importLegacyPlan.input)
        .output(schemas.workspace.importLegacyPlan.output)
        .handler(({ context, input }) =>
          context.workspaceService.importLegacyPlan(input.workspaceId)
        ),
      setPostCompactionExclusion: t
        .input(schemas.workspace.setPostCompactionExclusion.input)
        .output(schemas.workspace.setPostCompactionExclusion.output)
        .handler(async ({ context, input }) =>
          context.workspaceService.setPostCompactionExclusion(
            input.workspaceId,
            input.itemId,
            input.excluded
          )
        ),
      getGoal: t
        .input(schemas.workspace.getGoal.input)
        .output(schemas.workspace.getGoal.output)
        .handler(({ context, input }) => getWorkspaceGoal(context, input.workspaceId)),
      setGoal: t
        .input(schemas.workspace.setGoal.input)
        .output(schemas.workspace.setGoal.output)
        .handler(({ context, input }) => setWorkspaceGoal(context, input)),
      clearGoal: t
        .input(schemas.workspace.clearGoal.input)
        .output(schemas.workspace.clearGoal.output)
        .handler(({ context, input }) => clearWorkspaceGoal(context, input.workspaceId)),
      getGoalBoard: t
        .input(schemas.workspace.getGoalBoard.input)
        .output(schemas.workspace.getGoalBoard.output)
        .handler(({ context, input }) => getWorkspaceGoalBoard(context, input.workspaceId)),
      onGoalBoardChanged: t
        .input(schemas.workspace.onGoalBoardChanged.input)
        .output(schemas.workspace.onGoalBoardChanged.output)
        .handler(({ context, input, signal }) =>
          subscribeGoalBoardChanges(context, input.workspaceId, signal)
        ),
      addUpcomingGoal: t
        .input(schemas.workspace.addUpcomingGoal.input)
        .output(schemas.workspace.addUpcomingGoal.output)
        .handler(({ context, input }) => addUpcomingWorkspaceGoal(context, input)),
      archiveGoal: t
        .input(schemas.workspace.archiveGoal.input)
        .output(schemas.workspace.archiveGoal.output)
        .handler(({ context, input }) =>
          archiveWorkspaceGoal(context, input.workspaceId, input.goalId)
        ),
      reviveArchivedGoal: t
        .input(schemas.workspace.reviveArchivedGoal.input)
        .output(schemas.workspace.reviveArchivedGoal.output)
        .handler(({ context, input }) =>
          reviveArchivedWorkspaceGoal(context, input.workspaceId, input.goalId)
        ),
      reorderUpcomingGoals: t
        .input(schemas.workspace.reorderUpcomingGoals.input)
        .output(schemas.workspace.reorderUpcomingGoals.output)
        .handler(({ context, input }) =>
          reorderUpcomingWorkspaceGoals(context, input.workspaceId, input.upcomingIds)
        ),
      promoteUpcomingGoal: t
        .input(schemas.workspace.promoteUpcomingGoal.input)
        .output(schemas.workspace.promoteUpcomingGoal.output)
        .handler(({ context, input }) =>
          promoteUpcomingWorkspaceGoal(context, input.workspaceId, input.goalId)
        ),
      updateUpcomingGoal: t
        .input(schemas.workspace.updateUpcomingGoal.input)
        .output(schemas.workspace.updateUpcomingGoal.output)
        .handler(({ context, input }) => updateUpcomingWorkspaceGoal(context, input)),
      getSessionUsage: t
        .input(schemas.workspace.getSessionUsage.input)
        .output(schemas.workspace.getSessionUsage.output)
        .handler(async ({ context, input }) =>
          context.sessionUsageService.getSessionUsage(input.workspaceId)
        ),
      getSubagentUsage: t
        .input(schemas.workspace.getSubagentUsage.input)
        .output(schemas.workspace.getSubagentUsage.output)
        .handler(async ({ context, input }) =>
          context.sessionUsageService.getOpenSubagentUsage(input.workspaceId)
        ),
      getSessionUsageBatch: t
        .input(schemas.workspace.getSessionUsageBatch.input)
        .output(schemas.workspace.getSessionUsageBatch.output)
        .handler(async ({ context, input }) =>
          context.sessionUsageService.getSessionUsageBatch(input.workspaceIds)
        ),
      getInstructions: t
        .input(schemas.workspace.getInstructions.input)
        .output(schemas.workspace.getInstructions.output)
        .handler(async ({ context, input }) =>
          context.instructionsService.getWorkspaceInstructions(input.workspaceId, input.model)
        ),
      getAdditionalSystemContext: t
        .input(schemas.workspace.getAdditionalSystemContext.input)
        .output(schemas.workspace.getAdditionalSystemContext.output)
        .handler(async ({ context, input }) =>
          context.instructionsService.getAdditionalSystemContext(input.workspaceId)
        ),
      setAdditionalSystemContext: t
        .input(schemas.workspace.setAdditionalSystemContext.input)
        .output(schemas.workspace.setAdditionalSystemContext.output)
        .handler(async ({ context, input }) =>
          context.instructionsService.setAdditionalSystemContext(
            input.workspaceId,
            input.content,
            input.enabled
          )
        ),
      reviewState: {
        subscribe: t
          .input(schemas.workspace.reviewState.subscribe.input)
          .output(schemas.workspace.reviewState.subscribe.output)
          .handler(({ context, input, signal }) =>
            subscribeReviewState(context, input.workspaceId, signal)
          ),
        update: t
          .input(schemas.workspace.reviewState.update.input)
          .output(schemas.workspace.reviewState.update.output)
          .handler(({ context, input }) =>
            context.reviewStateService.applyDelta(input.workspaceId, input.delta)
          ),
        importLegacy: t
          .input(schemas.workspace.reviewState.importLegacy.input)
          .output(schemas.workspace.reviewState.importLegacy.output)
          .handler(({ context, input }) =>
            context.reviewStateService.importLegacy(input.workspaceId, input.sections)
          ),
      },
      stats: {
        subscribe: t
          .input(schemas.workspace.stats.subscribe.input)
          .output(schemas.workspace.stats.subscribe.output)
          .handler(({ context, input, signal }) =>
            subscribeWorkspaceStats(context, input.workspaceId, signal)
          ),
        clear: t
          .input(schemas.workspace.stats.clear.input)
          .output(schemas.workspace.stats.clear.output)
          .handler(({ context, input }) =>
            context.sessionTimingService.clearTimingFileForApi(input.workspaceId)
          ),
      },
      mcp: {
        get: t
          .input(schemas.workspace.mcp.get.input)
          .output(schemas.workspace.mcp.get.output)
          .handler(({ context, input }) => getWorkspaceMcpOverrides(context, input.workspaceId)),
        prompts: {
          list: t
            .input(schemas.workspace.mcp.prompts.list.input)
            .output(schemas.workspace.mcp.prompts.list.output)
            .handler(({ context, input, signal }) =>
              listWorkspaceMcpPrompts(context, input.workspaceId, signal)
            ),
        },
        set: t
          .input(schemas.workspace.mcp.set.input)
          .output(schemas.workspace.mcp.set.output)
          .handler(({ context, input }) => setWorkspaceMcpOverrides(context, input)),
      },
      plugins: {
        slashCommands: {
          list: t
            .input(schemas.workspace.plugins.slashCommands.list.input)
            .output(schemas.workspace.plugins.slashCommands.list.output)
            .handler(({ context, input, signal }) =>
              listWorkspacePluginSlashCommands(context, input.workspaceId, signal)
            ),
        },
        composition: {
          get: t
            .input(schemas.workspace.plugins.composition.get.input)
            .output(schemas.workspace.plugins.composition.get.output)
            .handler(({ context, input, signal }) =>
              getWorkspacePluginComposition(context, input.workspaceId, signal)
            ),
        },
      },
    },
    tasks: {
      create: t
        .input(schemas.tasks.create.input)
        .output(schemas.tasks.create.output)
        .handler(({ context, input }) => context.taskService.createFromRpc(input)),
      previewRemoval: t
        .input(schemas.tasks.previewRemoval.input)
        .output(schemas.tasks.previewRemoval.output)
        .handler(({ context, input }) => context.taskService.previewSubagentRemoval(input.taskId)),
      remove: t
        .input(schemas.tasks.remove.input)
        .output(schemas.tasks.remove.output)
        .handler(({ context, input }) =>
          context.taskService.removeSubagentForUser(input.taskId, input.acknowledgedWork)
        ),
    },
    window: {
      setTitle: t
        .input(schemas.window.setTitle.input)
        .output(schemas.window.setTitle.output)
        .handler(({ context, input }) => context.windowService.setTitle(input.title)),
    },
    terminal: {
      create: t
        .input(schemas.terminal.create.input)
        .output(schemas.terminal.create.output)
        .handler(async ({ context, input }) => {
          try {
            return await context.terminalService.create(input);
          } catch (error) {
            // #4476: a rename/removal in another backend refuses the shell. Transports mask plain
            // errors as "Internal Server Error", so pass this one on with its message.
            if (error instanceof WorkspaceMutationInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            throw error;
          }
        }),
      close: t
        .input(schemas.terminal.close.input)
        .output(schemas.terminal.close.output)
        .handler(({ context, input }) => context.terminalService.close(input.sessionId)),
      resize: t
        .input(schemas.terminal.resize.input)
        .output(schemas.terminal.resize.output)
        .handler(({ context, input }) => context.terminalService.resize(input)),
      sendInput: t
        .input(schemas.terminal.sendInput.input)
        .output(schemas.terminal.sendInput.output)
        .handler(({ context, input }) => {
          context.terminalService.sendInput(input.sessionId, input.data);
        }),
      onOutput: t
        .input(schemas.terminal.onOutput.input)
        .output(schemas.terminal.onOutput.output)

        .handler(({ context, input, signal }) =>
          subscribeTerminalOutput(context, input.sessionId, signal)
        ),
      attach: t
        .input(schemas.terminal.attach.input)
        .output(schemas.terminal.attach.output)
        .handler(({ context, input, signal }) =>
          attachTerminal(context, input.sessionId, signal, input.popout === true)
        ),
      onExit: t
        .input(schemas.terminal.onExit.input)
        .output(schemas.terminal.onExit.output)
        .handler(({ context, input, signal }) =>
          subscribeTerminalExit(context, input.sessionId, signal)
        ),

      openWindow: t
        .input(schemas.terminal.openWindow.input)
        .output(schemas.terminal.openWindow.output)
        .handler(async ({ context, input }) =>
          context.terminalService.openWindow(input.workspaceId, input.sessionId, input.initialTitle)
        ),
      closeWindow: t
        .input(schemas.terminal.closeWindow.input)
        .output(schemas.terminal.closeWindow.output)
        .handler(({ context, input }) =>
          context.terminalService.closeWindow(input.workspaceId, input.sessionId ?? undefined)
        ),
      listSessions: t
        .input(schemas.terminal.listSessions.input)
        .output(schemas.terminal.listSessions.output)
        .handler(({ context, input }) =>
          context.terminalService.getWorkspaceSessionIds(input.workspaceId)
        ),
      openNative: t
        .input(schemas.terminal.openNative.input)
        .output(schemas.terminal.openNative.output)
        .handler(async ({ context, input }) => {
          try {
            await context.terminalService.openNative(input.workspaceId);
          } catch (error) {
            // Another backend is renaming or removing the workspace (#4883), as for terminal.create.
            if (error instanceof WorkspaceMutationInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            throw error;
          }
        }),
      activity: {
        subscribe: t
          .input(schemas.terminal.activity.subscribe.input)
          .output(schemas.terminal.activity.subscribe.output)

          .handler(({ context, signal }) => subscribeTerminalActivity(context, signal)),
      },
    },
    desktop: {
      watchViewer: t
        .input(schemas.desktop.watchViewer.input)
        .output(schemas.desktop.watchViewer.output)
        .handler(({ context, input, signal }) =>
          context.desktopSessionManager.watchViewer(
            input.workspaceId,
            signal,
            input.viewerId ?? undefined
          )
        ),
      acknowledgeViewerRelease: t
        .input(schemas.desktop.acknowledgeViewerRelease.input)
        .output(schemas.desktop.acknowledgeViewerRelease.output)
        .handler(({ context, input }) =>
          context.desktopSessionManager.acknowledgeViewerRelease(input.viewerId)
        ),
      detachViewer: t
        .input(schemas.desktop.detachViewer.input)
        .output(schemas.desktop.detachViewer.output)
        .handler(({ context, input }) =>
          context.desktopSessionManager.detachViewer(input.viewerId)
        ),
      openWindow: t
        .input(schemas.desktop.openWindow.input)
        .output(schemas.desktop.openWindow.output)
        .handler(({ context, input }) =>
          context.desktopSessionManager.openWindow(input.workspaceId, input.instanceId)
        ),
      closeWindow: t
        .input(schemas.desktop.closeWindow.input)
        .output(schemas.desktop.closeWindow.output)
        .handler(({ context, input }) =>
          context.desktopSessionManager.closeWindow(input.workspaceId, input.instanceId)
        ),
      getWindow: t
        .input(schemas.desktop.getWindow.input)
        .output(schemas.desktop.getWindow.output)
        .handler(({ context, input }) =>
          context.desktopSessionManager.getWindow(input.workspaceId)
        ),
      getPrereqStatus: t
        .input(schemas.desktop.getPrereqStatus.input)
        .output(schemas.desktop.getPrereqStatus.output)
        .handler(({ context }) => context.desktopSessionManager.getPrereqStatus()),
      getCapability: t
        .input(schemas.desktop.getCapability.input)
        .output(schemas.desktop.getCapability.output)
        .handler(async ({ context, input }) =>
          context.desktopSessionManager.getCapability(input.workspaceId)
        ),
      getBootstrap: t
        .input(schemas.desktop.getBootstrap.input)
        .output(schemas.desktop.getBootstrap.output)
        .handler(({ context, input }) =>
          getDesktopBootstrap(context, input.workspaceId, input.viewerId ?? null)
        ),
    },
    update: {
      check: t
        .input(schemas.update.check.input)
        .output(schemas.update.check.output)
        .handler(async ({ context, input }) => context.updateService.check(input ?? undefined)),
      download: t
        .input(schemas.update.download.input)
        .output(schemas.update.download.output)
        .handler(async ({ context }) => context.updateService.download()),
      install: t
        .input(schemas.update.install.input)
        .output(schemas.update.install.output)
        .handler(({ context, input }) => context.updateService.install(input ?? undefined)),
      onStatus: t
        .input(schemas.update.onStatus.input)
        .output(schemas.update.onStatus.output)
        .handler(({ context, signal }) => subscribeUpdateStatus(context, signal)),
      getChannel: t
        .input(schemas.update.getChannel.input)
        .output(schemas.update.getChannel.output)
        .handler(({ context }) => ({
          channel: context.updateService.getChannel(),
          supportedChannels: context.updateService.getSupportedChannels(),
        })),
      setChannel: t
        .input(schemas.update.setChannel.input)
        .output(schemas.update.setChannel.output)
        .handler(async ({ context, input }) => {
          await context.updateService.setChannel(input.channel);
        }),
    },
    menu: {
      onOpenSettings: t
        .input(schemas.menu.onOpenSettings.input)
        .output(schemas.menu.onOpenSettings.output)
        .handler(({ context, signal }) => subscribeOpenSettings(context, signal)),
    },
    voice: {
      transcribe: t
        .input(schemas.voice.transcribe.input)
        .output(schemas.voice.transcribe.output)
        .handler(async ({ context, input }) => context.voiceService.transcribe(input.audioBase64)),
    },
    experiments: {
      onPerfFlightRecorderChange: t
        .input(schemas.experiments.onPerfFlightRecorderChange.input)
        .output(schemas.experiments.onPerfFlightRecorderChange.output)
        .handler(({ context, signal }) => subscribePerfFlightRecorderStatus(context, signal)),
      set: t
        .input(schemas.experiments.set.input)
        .output(schemas.experiments.set.output)
        .handler(async ({ context, input }) => {
          await context.experimentsService.setOverride(input.experimentId, input.enabled);
          // Any override write adopts the merged disk state, which can flip this flag too.
          syncPerfFlightRecorder(context);
        }),
    },
    computerUse: {
      getStatus: t
        .input(schemas.computerUse.getStatus.input)
        .output(schemas.computerUse.getStatus.output)
        .handler(({ context }) => context.computerUseService.getStatus()),
      setEnabled: t
        .input(schemas.computerUse.setEnabled.input)
        .output(schemas.computerUse.setEnabled.output)
        .handler(({ context, input }) =>
          passComputerUseRefusal(
            context.computerUseService.setEnabled(input.workspaceId, input.enabled)
          )
        ),
      toggle: t
        .input(schemas.computerUse.toggle.input)
        .output(schemas.computerUse.toggle.output)
        .handler(({ context, input }) =>
          passComputerUseRefusal(context.computerUseService.toggle(input.workspaceId))
        ),
      requestPermission: t
        .input(schemas.computerUse.requestPermission.input)
        .output(schemas.computerUse.requestPermission.output)
        .handler(({ context, input }) =>
          passComputerUseRefusal(context.computerUseService.requestPermission(input.kind))
        ),
      subscribe: t
        .input(schemas.computerUse.subscribe.input)
        .output(schemas.computerUse.subscribe.output)
        .handler(({ context, signal }) => subscribeComputerUseStatus(context, signal)),
    },
    perf: {
      getFlightRecorderSnapshot: t
        .input(schemas.perf.getFlightRecorderSnapshot.input)
        .output(schemas.perf.getFlightRecorderSnapshot.output)
        .handler(({ context }) => context.perfFlightRecorder.getSnapshot()),
      pushRendererFlightRecorderBatch: t
        .input(schemas.perf.pushRendererFlightRecorderBatch.input)
        .output(schemas.perf.pushRendererFlightRecorderBatch.output)
        .handler(({ context, input }) => context.perfFlightRecorder.ingestRendererBatch(input)),
    },
    agentResourceLimits: {
      get: t
        .input(schemas.agentResourceLimits.get.input)
        .output(schemas.agentResourceLimits.get.output)
        .handler(({ context }) => context.agentResourceLimits.get()),
      set: t
        .input(schemas.agentResourceLimits.set.input)
        .output(schemas.agentResourceLimits.set.output)
        .handler(({ context, input }) => context.agentResourceLimits.set(input)),
      setProject: t
        .input(schemas.agentResourceLimits.setProject.input)
        .output(schemas.agentResourceLimits.setProject.output)
        .handler(({ context, input }) =>
          context.agentResourceLimits.setProject(input.projectPath, input.limits)
        ),
      setEnabled: t
        .input(schemas.agentResourceLimits.setEnabled.input)
        .output(schemas.agentResourceLimits.setEnabled.output)
        .handler(({ context, input }) => context.agentResourceLimits.setEnabled(input.enabled)),
    },
    agentSandbox: {
      get: t
        .input(schemas.agentSandbox.get.input)
        .output(schemas.agentSandbox.get.output)
        .handler(({ context }) => context.agentSandbox.get()),
      set: t
        .input(schemas.agentSandbox.set.input)
        .output(schemas.agentSandbox.set.output)
        .handler(({ context, input }) => context.agentSandbox.set(input)),
      setProject: t
        .input(schemas.agentSandbox.setProject.input)
        .output(schemas.agentSandbox.setProject.output)
        .handler(({ context, input }) =>
          context.agentSandbox.setProject(input.projectPath, input.sandbox)
        ),
    },
    perfCaptures: {
      list: t
        .input(schemas.perfCaptures.list.input)
        .output(schemas.perfCaptures.list.output)
        .handler(({ context }) => context.perfCaptures.listCaptures()),
      captureNow: t
        .input(schemas.perfCaptures.captureNow.input)
        .output(schemas.perfCaptures.captureNow.output)
        .handler(async ({ context, input }) => {
          try {
            return await context.perfCaptures.captureNow(input);
          } catch (error) {
            // Transports mask plain errors as "Internal Server Error". Pass refusals on with
            // a code, so callers can tell "enable the experiment" from "retry later".
            if (error instanceof PerfCaptureRefusedError) {
              throw new ORPCError(
                error.refusal === "experiment-off" ? "PRECONDITION_FAILED" : "CONFLICT",
                { message: error.message }
              );
            }
            throw error;
          }
        }),
    },
    perfReports: {
      create: t
        .input(schemas.perfReports.create.input)
        .output(schemas.perfReports.create.output)
        .handler(async ({ context }) => {
          try {
            return await context.perfReports.createReport();
          } catch (error) {
            // Same mapping as perfCaptures.captureNow: "enable the experiment" vs "retry later".
            if (error instanceof PerfReportRefusedError) {
              throw new ORPCError(
                error.refusal === "experiment-off" ? "PRECONDITION_FAILED" : "CONFLICT",
                { message: error.message }
              );
            }
            throw error;
          }
        }),
    },
    sessionTapes: {
      saveOpen: t
        .input(schemas.sessionTapes.saveOpen.input)
        .output(schemas.sessionTapes.saveOpen.output)
        .handler(({ context }) => context.sessionTapes.saveOpen()),
      revealFolder: t
        .input(schemas.sessionTapes.revealFolder.input)
        .output(schemas.sessionTapes.revealFolder.output)
        .handler(async ({ context }) => {
          try {
            return await context.sessionTapes.revealFolder();
          } catch (error) {
            // Transports mask plain errors as "Internal Server Error"; keep the reason visible.
            throw new ORPCError("INTERNAL_SERVER_ERROR", {
              message: `Could not open the session tapes folder: ${getErrorMessage(error)}`,
            });
          }
        }),
    },
    telemetry: {
      track: t
        .input(schemas.telemetry.track.input)
        .output(schemas.telemetry.track.output)
        .handler(({ context, input }) => {
          context.telemetryService.capture(input);
        }),
      status: t
        .input(schemas.telemetry.status.input)
        .output(schemas.telemetry.status.output)
        .handler(({ context }) => ({
          enabled: context.telemetryService.isEnabled(),
          explicit: context.telemetryService.isExplicitlyDisabled(),
        })),
    },
    analytics: {
      getSummary: t
        .input(schemas.analytics.getSummary.input)
        .output(schemas.analytics.getSummary.output)
        .handler(({ context, input }) => context.analyticsService.getSummary(input)),
      getSpendOverTime: t
        .input(schemas.analytics.getSpendOverTime.input)
        .output(schemas.analytics.getSpendOverTime.output)
        .handler(async ({ context, input }) => context.analyticsService.getSpendOverTime(input)),
      getSpendByProject: t
        .input(schemas.analytics.getSpendByProject.input)
        .output(schemas.analytics.getSpendByProject.output)
        .handler(async ({ context, input }) =>
          context.analyticsService.getSpendByProject(input.from ?? null, input.to ?? null)
        ),
      getSpendByModel: t
        .input(schemas.analytics.getSpendByModel.input)
        .output(schemas.analytics.getSpendByModel.output)
        .handler(({ context, input }) => context.analyticsService.getSpendByModel(input)),
      getTokensByModel: t
        .input(schemas.analytics.getTokensByModel.input)
        .output(schemas.analytics.getTokensByModel.output)
        .handler(({ context, input }) => context.analyticsService.getTokensByModel(input)),
      getTimingDistribution: t
        .input(schemas.analytics.getTimingDistribution.input)
        .output(schemas.analytics.getTimingDistribution.output)
        .handler(({ context, input }) => context.analyticsService.getTimingDistribution(input)),
      getAgentCostBreakdown: t
        .input(schemas.analytics.getAgentCostBreakdown.input)
        .output(schemas.analytics.getAgentCostBreakdown.output)
        .handler(({ context, input }) => context.analyticsService.getAgentCostBreakdown(input)),
      getCacheHitRatioByProvider: t
        .input(schemas.analytics.getCacheHitRatioByProvider.input)
        .output(schemas.analytics.getCacheHitRatioByProvider.output)
        .handler(({ context, input }) =>
          context.analyticsService.getCacheHitRatioByProvider(input)
        ),
      getDelegationSummary: t
        .input(schemas.analytics.getDelegationSummary.input)
        .output(schemas.analytics.getDelegationSummary.output)
        .handler(({ context, input }) => context.analyticsService.getDelegationSummary(input)),
      executeRawQuery: t
        .input(schemas.analytics.executeRawQuery.input)
        .output(schemas.analytics.executeRawQuery.output)
        .handler(({ context, input }) =>
          executeRawQueryForApi(context.analyticsService, input.sql)
        ),

      getSavedQueries: t
        .input(schemas.analytics.getSavedQueries.input)
        .output(schemas.analytics.getSavedQueries.output)
        .handler(async ({ context }) => context.analyticsService.getSavedQueries()),
      saveQuery: t
        .input(schemas.analytics.saveQuery.input)
        .output(schemas.analytics.saveQuery.output)
        .handler(async ({ context, input }) => context.analyticsService.saveQuery(input)),
      updateSavedQuery: t
        .input(schemas.analytics.updateSavedQuery.input)
        .output(schemas.analytics.updateSavedQuery.output)
        .handler(async ({ context, input }) => context.analyticsService.updateSavedQuery(input)),
      deleteSavedQuery: t
        .input(schemas.analytics.deleteSavedQuery.input)
        .output(schemas.analytics.deleteSavedQuery.output)
        .handler(async ({ context, input }) => context.analyticsService.deleteSavedQuery(input)),

      rebuildDatabase: t
        .input(schemas.analytics.rebuildDatabase.input)
        .output(schemas.analytics.rebuildDatabase.output)
        .handler(async ({ context }) => context.analyticsService.rebuildAll()),
    },
    backup: {
      getSettings: t
        .output(schemas.backup.getSettings.output)
        .handler(({ context }) => context.backupService.getSettings()),
      saveSettings: t
        .input(schemas.backup.saveSettings.input)
        .output(schemas.backup.saveSettings.output)
        .handler(({ context, input }) => context.backupService.saveSettings(input)),
      validate: t
        .input(schemas.backup.validate.input)
        .output(schemas.backup.validate.output)
        .handler(({ context, input }) => context.backupService.validate(input)),
      preview: t
        .input(schemas.backup.preview.input)
        .output(schemas.backup.preview.output)
        .handler(({ context, input }) => context.backupService.preview(input)),
      push: t
        .input(schemas.backup.push.input)
        .output(schemas.backup.push.output)
        .handler(({ context, input }) => context.backupService.pushWithApproval(input)),
      restore: t
        .input(schemas.backup.restore.input)
        .output(schemas.backup.restore.output)
        .handler(({ context, input }) => context.backupService.restoreWithApproval(input)),
    },
    ssh: {
      prompt: {
        subscribe: t
          .input(schemas.ssh.prompt.subscribe.input)
          .output(schemas.ssh.prompt.subscribe.output)
          .handler(({ context, signal }) => subscribeSshPrompts(context, signal)),
        respond: t
          .input(schemas.ssh.prompt.respond.input)
          .output(schemas.ssh.prompt.respond.output)
          .handler(({ context, input }) => {
            context.sshPromptService.respond(input.requestId, input.response);
            return Ok(undefined);
          }),
      },
    },
  });
};

export type AppRouter = ReturnType<typeof router>;
