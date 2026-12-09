/**
 * Prompt-cache health derived from the usage Xum already records.
 *
 * IMPORTANT: renderer-safe; must NOT import the tokenizer.
 */

import { FIVE_MINUTES_MS, ONE_HOUR_MS } from "@/common/constants/promptCache";
import { normalizeToCanonical } from "@/common/utils/ai/models";

import type { ChatUsageDisplay } from "./usageAggregator";

/**
 * A turn is a cold start when it wrote more than this share of its prompt to the
 * cache: the provider billed the prefix at write rates instead of reading it.
 */
export const COLD_START_CACHE_WRITE_SHARE = 0.5;

export interface CacheHealth {
  /** cache read / (cache read + cache write + uncached input); undefined without prompt tokens. */
  readRatio: number | undefined;
  cacheWriteTokens: number;
  /** Cache-write tokens at their billed 5m/1h rates; undefined when a cache write is unpriced. */
  rewriteCostUsd: number | undefined;
  coldStart: boolean;
}

export interface TurnCacheHealth extends CacheHealth {
  messageId: string;
  timestamp?: number;
}

/** One request's usage (or a per-model session bucket) that cache health sums. */
export interface CacheHealthPart {
  usage: ChatUsageDisplay;
  /** The raw `inputTokens` the usage was built from, when known (one persisted request). */
  rawInputTokens?: number;
}

/**
 * Uncached prompt tokens of one part. Since AI SDK v6, `inputTokens` includes cache reads
 * and writes, and createDisplayUsage subtracts them. Anthropic rows recorded before v6
 * reported `inputTokens` without cache tokens, so that subtraction clamps their uncached
 * input to 0. A raw count below the cache tokens can only be such a row, and its raw
 * count is the uncached input. A pre-v6 row whose uncached input exceeds its cache
 * tokens cannot be told apart and is read as v6.
 */
function getUncachedInputTokens(part: CacheHealthPart): number {
  const cacheTokens = part.usage.cached.tokens + part.usage.cacheCreate.tokens;
  // Self-healing: only a real token count can be a legacy row's uncached input. A malformed
  // raw count (negative, NaN, infinite) keeps the display usage's clamped value.
  const raw = part.rawInputTokens;
  return raw !== undefined && Number.isFinite(raw) && raw >= 0 && raw < cacheTokens
    ? raw
    : part.usage.input.tokens;
}

/**
 * Adds one part's cache-write cost. Unknownness covers the cache-write component only: an
 * unpriced part that wrote nothing must not hide a known rewrite cost. A summed bucket
 * (sumUsageHistory) counts an unpriced entry as $0 and only sets hasUnknownCosts, so that
 * flag counts as unpriced.
 */
function addRewriteCostUsd(total: number | undefined, part: CacheHealthPart): number | undefined {
  if (part.usage.cacheCreate.tokens === 0) return total;
  const cost = part.usage.hasUnknownCosts === true ? undefined : part.usage.cacheCreate.cost_usd;
  return total === undefined || cost === undefined ? undefined : total + cost;
}

/**
 * Limit: Xum persists only turn totals (summed across a turn's tool-loop requests)
 * and the last request's usage, not the first request's. `coldStart` therefore
 * tests the turn total, so a cold first request followed by many warm requests can
 * fall under the threshold and go unflagged. Single-request turns are exact.
 */
export function getCacheHealth(parts: readonly CacheHealthPart[]): CacheHealth {
  let uncachedTokens = 0;
  let readTokens = 0;
  let writeTokens = 0;
  let rewriteCostUsd: number | undefined = 0;
  for (const part of parts) {
    uncachedTokens += getUncachedInputTokens(part);
    readTokens += part.usage.cached.tokens;
    writeTokens += part.usage.cacheCreate.tokens;
    rewriteCostUsd = addRewriteCostUsd(rewriteCostUsd, part);
  }
  const promptTokens = uncachedTokens + readTokens + writeTokens;
  return {
    readRatio: promptTokens > 0 ? readTokens / promptTokens : undefined,
    cacheWriteTokens: writeTokens,
    rewriteCostUsd,
    coldStart: promptTokens > 0 && writeTokens > promptTokens * COLD_START_CACHE_WRITE_SHARE,
  };
}

export interface SessionCacheUsage {
  /** The workspace's ledger: its own turns plus removed sub-agents. */
  sessionByModel?: Readonly<Record<string, ChatUsageDisplay>>;
  /** Sub-agents that still exist; a removal moves their buckets into sessionByModel. */
  subagentByModel?: Readonly<Record<string, ChatUsageDisplay>>;
  liveCostUsage?: ChatUsageDisplay;
}

/**
 * Session cache health of the whole tree: the ledger, open sub-agents and the live stream, so a
 * sub-agent removal does not change it. Buckets stay separate parts (not merged per model), so an
 * unpriced bucket that wrote nothing cannot hide a known rewrite cost.
 * Undefined when no part touched a prompt cache (most non-Anthropic providers report no cache
 * tokens), where a 0% read share is noise.
 */
export function getSessionCacheHealth(usage: SessionCacheUsage): CacheHealth | undefined {
  const parts = [usage.sessionByModel, usage.subagentByModel].flatMap((byModel) =>
    Object.values(byModel ?? {})
  );
  if (usage.liveCostUsage) parts.push(usage.liveCostUsage);
  const touched = parts.some((part) => part.cached.tokens + part.cacheCreate.tokens > 0);
  return touched ? getCacheHealth(parts.map((part) => ({ usage: part }))) : undefined;
}

const MINUTE_MS = 60_000;

/** OpenAI models from GPT-5.5 on keep a prompt cache for 30 minutes or longer. */
function openAiLifetimeMs(modelId: string): number {
  const version = /^gpt-(\d+)(?:\.(\d+))?/.exec(modelId);
  const major = Number(version?.[1] ?? 0);
  const minor = Number(version?.[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 5) ? 30 * MINUTE_MS : 5 * MINUTE_MS;
}

/**
 * How long a provider keeps a prompt cache entry after the request that last read or wrote it
 * (provider docs, checked 2026-12-09). Providers without a documented lifetime get the shortest
 * one: a cold cache called warm resends the whole context uncached, a warm cache called cold
 * only resets the context. Gateways resolve by the model they route to.
 */
function promptCacheLifetimeMs(modelString: string, wrote1h: boolean): number {
  const canonical = normalizeToCanonical(modelString).toLowerCase();
  const colon = canonical.indexOf(":");
  const provider = colon === -1 ? "" : canonical.slice(0, colon);
  const modelId = canonical.slice(colon + 1);
  if (provider === "anthropic" || modelId.includes("claude")) {
    return wrote1h ? ONE_HOUR_MS : FIVE_MINUTES_MS;
  }
  if (provider === "openai") return openAiLifetimeMs(modelId);
  if (provider === "deepseek") return 60 * MINUTE_MS;
  return 5 * MINUTE_MS;
}

/** The part of a lifetime not trusted: it absorbs request latency and clock skew. */
function promptCacheMarginMs(lifetimeMs: number): number {
  return Math.max(MINUTE_MS, lifetimeMs / 10);
}

/**
 * Until when the prompt cache of the last assistant row is still warm, from fields persisted
 * with the row (so the answer survives a restart). The cache was last touched when the row's
 * last request started, not when its output ended; a row without that time (older Xum) counts
 * from its first request. An Anthropic row that wrote no 1h tokens counts as a 5 minute cache,
 * even under a 1h TTL setting.
 */
export function promptCacheWarmUntil(last: {
  timestamp: number;
  lastStepStartedAt?: number;
  modelString: string;
  cacheCreate1h: number;
}): number {
  const lifetimeMs = promptCacheLifetimeMs(last.modelString, last.cacheCreate1h > 0);
  const touchedAt = last.lastStepStartedAt ?? last.timestamp;
  return touchedAt + lifetimeMs - promptCacheMarginMs(lifetimeMs);
}
