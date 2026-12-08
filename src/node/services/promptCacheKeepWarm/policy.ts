/**
 * When a prompt-cache refresh is worth sending. Pure: the keep-warm service feeds it one
 * prefix's cache entry, what will wake the workspace and the time (see
 * tests/oracles/promptCacheKeepWarm.oracle.ts for the laws it keeps).
 *
 * Anthropic counts an entry's lifetime from the start of the last request that read or wrote
 * it, and a read refreshes it at the read price. A refresh near expiry therefore buys one more
 * TTL for a cache read, where a wake that lands past the TTL pays the full prefix write.
 */

/**
 * A refresh starts this long before the entry expires, so it reaches Anthropic in time. A chosen
 * constant, not measured.
 */
export const REFRESH_MARGIN_MS = 30_000;

/** A heartbeat's context mode (src/constants/heartbeat.ts). */
export type HeartbeatContextMode = "normal" | "compact" | "reset";

/** What a workspace's services report about the work that will wake it. */
export interface WakeSignals {
  /** A turn is preparing, streaming or completing (a tool runs inside the turn). */
  turnInProgress: boolean;
  /** A live child task, workspace turn or workflow run that this workspace owns. */
  taskOwnedWork: boolean;
  armedMonitors: number;
  /** The next scheduled heartbeat, if any. */
  heartbeat: { atMs: number; contextMode: HeartbeatContextMode } | null;
}

/** One prefix's cache entry, as its last request or refresh left it. Costs in nano-dollars. */
export interface WarmPrefix {
  /** Start of the last request or refresh that read or wrote the entry. */
  lastStartMs: number;
  ttlMs: number;
  /** What one refresh bills: the cached prefix at the read price, plus the uncached tail. */
  refreshCost: number;
  /** What writing the prefix again bills at its TTL's write price. */
  rewriteCost: number;
  /** Refresh spend since the last real request (this wait). */
  spentThisWait: number;
}

/** When the next refresh is due. */
export function refreshDueAt(prefix: WarmPrefix): number {
  return prefix.lastStartMs + prefix.ttlMs - REFRESH_MARGIN_MS;
}

/**
 * Whether to send a refresh now, at or after its due time. The entry must still be alive (an
 * expired one's "refresh" would be the rewrite itself), and the wait's refresh spend stays within
 * one rewrite (ski rental). A turn in progress, a live child or an armed monitor wakes the
 * workspace at no known time, so the entry is kept for it; a heartbeat alone is bridged only when
 * the refreshes it needs cost less than one rewrite and it reads the prefix (a compact or reset
 * heartbeat rebuilds the prompt).
 */
export function shouldRefresh(prefix: WarmPrefix, signals: WakeSignals, nowMs: number): boolean {
  const alive = nowMs < prefix.lastStartMs + prefix.ttlMs;
  const fitsBudget = prefix.spentThisWait + prefix.refreshCost <= prefix.rewriteCost;
  const wakesAtUnknownTime =
    signals.turnInProgress || signals.taskOwnedWork || signals.armedMonitors > 0;
  return alive && fitsBudget && (wakesAtUnknownTime || bridgesTo(prefix, signals.heartbeat));
}

function bridgesTo(prefix: WarmPrefix, heartbeat: WakeSignals["heartbeat"]): boolean {
  return (
    heartbeat?.contextMode === "normal" &&
    refreshesToReach(prefix, heartbeat.atMs) * prefix.refreshCost < prefix.rewriteCost
  );
}

/**
 * The refreshes that keep the entry alive until `atMs`, each sent when due: after n of them it
 * lives until its expiry plus n * (TTL - margin). A heartbeat due before expiry needs none, so a
 * refresh sent in the margin before it bridges at no cost beyond its own read.
 */
function refreshesToReach(prefix: WarmPrefix, atMs: number): number {
  const expiresAt = prefix.lastStartMs + prefix.ttlMs;
  return Math.floor((atMs - expiresAt) / (prefix.ttlMs - REFRESH_MARGIN_MS)) + 1;
}
