/**
 * Builds the prompt-cache keep-warm service from Xum's own services: what will wake a
 * workspace, what a refresh reply bills, and where that spend is recorded. Every root that
 * streams chat turns wires it (wirePromptCacheKeepWarm); the provider model factory decides
 * which wires the service sees.
 */

import type { ProvidersConfig } from "@/common/config/schemas/providersConfig";
import type { AiSdkUsageLike } from "@/common/utils/tokens/usageHelpers";
import { createDisplayUsage } from "@/common/utils/tokens/displayUsage";
import { getModelStats } from "@/common/utils/tokens/modelStats";
import { getTotalCost } from "@/common/utils/tokens/usageAggregator";
import type { CoreServices } from "@/node/services/coreServices";
import type { HeartbeatService } from "@/node/services/heartbeatService";
import { log } from "@/node/services/log";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import type { HeartbeatContextMode, WakeSignals } from "./policy";
import { PromptCacheKeepWarm, type CacheUsage } from "./promptCacheKeepWarm";

export const PROMPT_CACHE_KEEP_WARM_ANALYTICS_SOURCE = "prompt_cache_keep_warm";

/** The services the keep-warm reads. Each lookup is cheap; none may block a turn. */
export interface PromptCacheKeepWarmHost {
  /** Defaults to the host clock with unref'd timers. */
  clock?: HostClock;
  /**
   * The setting as saved now (isPromptCacheKeepWarmOn), read when a refresh is due: while it is
   * off nothing counts as pending, so turning it off mid-wait stops the next refresh.
   */
  isEnabled(): boolean;
  /** A turn is preparing, streaming or completing. */
  isTurnInProgress(workspaceId: string): boolean;
  /** A live child task, workspace turn or workflow run this workspace owns. */
  hasTaskOwnedWork(workspaceId: string): Promise<boolean>;
  armedMonitorCount(workspaceId: string): number;
  msUntilNextHeartbeat(workspaceId: string, nowMs: number): number | null;
  heartbeatContextMode(workspaceId: string): HeartbeatContextMode | undefined;
  /** Records a refresh's usage as headless spend and publishes it. */
  recordUsage(
    workspaceId: string,
    modelString: string,
    usage: AiSdkUsageLike,
    providerMetadata: Record<string, unknown>
  ): Promise<void>;
}

const NOTHING_PENDING: WakeSignals = {
  turnInProgress: false,
  taskOwnedWork: false,
  armedMonitors: 0,
  heartbeat: null,
};

/** What will wake the workspace now; nothing when keep-warm is off or a lookup fails. */
export async function readWakeSignals(
  host: PromptCacheKeepWarmHost,
  workspaceId: string,
  nowMs: number
): Promise<WakeSignals> {
  try {
    if (!host.isEnabled()) return NOTHING_PENDING;
    const msUntilHeartbeat = host.msUntilNextHeartbeat(workspaceId, nowMs);
    return {
      turnInProgress: host.isTurnInProgress(workspaceId),
      taskOwnedWork: await host.hasTaskOwnedWork(workspaceId),
      armedMonitors: host.armedMonitorCount(workspaceId),
      heartbeat:
        msUntilHeartbeat == null
          ? null
          : {
              atMs: nowMs + msUntilHeartbeat,
              // mutation-equivalent: a context mode is a non-empty string, so ?? and || agree
              contextMode: host.heartbeatContextMode(workspaceId) ?? "normal",
            },
    };
  } catch (error) {
    log.debug("Prompt cache keep-warm could not read the workspace's pending wakes", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NOTHING_PENDING;
  }
}

/** A Messages API usage in the AI SDK shape Xum's usage helpers read (input counts the cache). */
export function aiSdkUsageOf(usage: CacheUsage): {
  usage: AiSdkUsageLike;
  providerMetadata: Record<string, unknown>;
} {
  return {
    usage: {
      inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
      outputTokens: usage.outputTokens,
      inputTokenDetails: {
        noCacheTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      },
    },
    providerMetadata: {
      anthropic: {
        cacheCreationInputTokens: usage.cacheWriteTokens,
        cacheCreation1hInputTokens: usage.cacheWrite1hTokens,
      },
    },
  };
}

/**
 * Whether keep-warm is on: `cacheKeepWarm` under `anthropic` in providers.jsonc, which governs
 * every Anthropic route (direct, custom Anthropic Messages providers, Coder's Anthropic wire), as
 * `cacheTtl` does. Anything but false is on, so a missing or unreadable file keeps the default.
 */
export function isPromptCacheKeepWarmOn(providersConfig: ProvidersConfig | null): boolean {
  return providersConfig?.anthropic?.cacheKeepWarm !== false;
}

/** Whether Xum knows the model's prices: without them a wait's refresh spend has no cap. */
export function canPricePromptCache(modelString: string): boolean {
  return getModelStats(modelString) !== null;
}

/**
 * What a reply with this usage bills, in nano-dollars, at the model's list prices. NaN when a
 * price is unknown: NaN fails every budget comparison, so such a prefix is never refreshed.
 */
export function priceCacheUsage(modelString: string, usage: CacheUsage): number {
  const sdk = aiSdkUsageOf(usage);
  const usd = getTotalCost(createDisplayUsage(sdk.usage, modelString, sdk.providerMetadata));
  return usd === undefined ? Number.NaN : Math.round(usd * 1e9);
}

/** The host clock whose timers never keep the process alive: a refresh is never worth that. */
export const UNREF_CLOCK: HostClock = {
  nowMs: () => nodeClock.nowMs(),
  setTimer: (fn, ms) => nodeClock.setTimer(fn, ms, { unref: true }),
};

export function createPromptCacheKeepWarm(host: PromptCacheKeepWarmHost): PromptCacheKeepWarm {
  return new PromptCacheKeepWarm({
    // mutation-equivalent: a clock is an object, so ?? and || agree
    clock: host.clock ?? UNREF_CLOCK,
    wakeSignals: (workspaceId, nowMs) => readWakeSignals(host, workspaceId, nowMs),
    priceUsage: priceCacheUsage,
    recordSpend: (workspaceId, modelString, usage) => {
      const sdk = aiSdkUsageOf(usage);
      // Nothing waits on this write (the refresh already happened), so a failure is logged.
      void host
        .recordUsage(workspaceId, modelString, sdk.usage, sdk.providerMetadata)
        .catch((error: unknown) => {
          log.warn("Prompt cache keep-warm could not record a refresh's usage", {
            workspaceId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
  });
}

/** The services of a root's graph that the keep-warm reads, records to and binds into. */
export type PromptCacheKeepWarmServices = Pick<
  CoreServices,
  | "providerService"
  | "workspaceService"
  | "taskService"
  | "backgroundProcessManager"
  | "sessionUsageService"
  | "turnRequestBuilderBindings"
>;

/**
 * Builds the keep-warm over a root's services and binds it: chat wires are captured through
 * the turn bindings, and the workspace service drops a prefix that compaction, a context
 * replacement, archive or removal made stale. The desktop layer (desktop app, `xum server`)
 * passes its heartbeat schedule; `xum run` has none, and its long tool calls are the waits it
 * keeps warm. A refresh is billed as headless spend and announced as a session-usage-delta,
 * which the Costs tab and `xum run`'s cost total both add up.
 */
export function wirePromptCacheKeepWarm(
  services: PromptCacheKeepWarmServices,
  options: {
    heartbeats?: Pick<HeartbeatService, "getMsUntilNextHeartbeat">;
    clock?: HostClock;
  } = {}
): void {
  const { workspaceService } = services;
  const keepWarm = createPromptCacheKeepWarm({
    clock: options.clock,
    isEnabled: () =>
      isPromptCacheKeepWarmOn(services.providerService.providersConfigStore.loadProvidersConfig()),
    isTurnInProgress: (workspaceId) =>
      workspaceService.getActiveTurnGeneration(workspaceId) !== undefined,
    hasTaskOwnedWork: (workspaceId) => services.taskService.hasPendingTaskOwnedWork(workspaceId),
    armedMonitorCount: (workspaceId) =>
      services.backgroundProcessManager.getActiveMonitorCount(workspaceId, "keep-warm"),
    msUntilNextHeartbeat: (workspaceId, nowMs) =>
      options.heartbeats?.getMsUntilNextHeartbeat(workspaceId, nowMs) ?? null,
    heartbeatContextMode: (workspaceId) =>
      workspaceService.getHeartbeatSettings(workspaceId)?.contextMode ?? undefined,
    recordUsage: async (workspaceId, modelString, usage, providerMetadata) => {
      const recorded = await services.sessionUsageService.recordHeadlessUsage(
        workspaceId,
        modelString,
        usage,
        providerMetadata,
        { analyticsSource: PROMPT_CACHE_KEEP_WARM_ANALYTICS_SOURCE }
      );
      workspaceService.emit("analyticsIngest", { workspaceId });
      if (recorded === undefined) return;
      workspaceService.emitChatEvent(workspaceId, {
        type: "session-usage-delta",
        workspaceId,
        sourceWorkspaceId: workspaceId,
        byModelDelta: { [recorded.model]: recorded.usage },
        timestamp: Date.now(),
      });
    },
  });
  services.turnRequestBuilderBindings.promptCacheKeepWarm = keepWarm;
  workspaceService.setPromptCacheKeepWarm(keepWarm);
}
