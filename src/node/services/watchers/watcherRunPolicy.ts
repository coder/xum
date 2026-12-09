import type { BackgroundProcess } from "@/node/services/backgroundProcessManager";

import { compileWatcherFilter } from "./watcherFilter";
import type {
  WatcherEndCause,
  WatcherRecord,
  WatcherSpec,
  WatcherStatus,
  WatchersFile,
} from "./watcherStore";

export const WATCHER_MAX_FAILURES = 5;
const MAX_BACKOFF_SECS = 3600;
const KEEP_ALIVE_BACKOFF_BASE_SECS = 1;
/** A kept-alive run that stays up this long was healthy: its exit starts a new failure count. */
const KEEP_ALIVE_HEALTHY_MS = 60_000;
/** A run Xum itself stopped or refused (a session cleanup, shutdown) is tried again this soon. */
export const INTERRUPTED_RETRY_MS = 5_000;
/** A scheduled check has no monitor, so nothing reports its exit: a pass polls it this often. */
const SCHEDULED_RUN_EXIT_POLL_MS = 1_000;
/** How long after its exit a run's monitor may still flush its last matches. */
const MONITOR_SETTLE_GRACE_MS = 10_000;

export type { WatcherEndCause };

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function isRunning(proc: BackgroundProcess | null): proc is BackgroundProcess {
  return proc?.status === "running";
}

/** An exited kept-alive run whose monitor has not yet flushed the matches printed before the exit. */
export function monitorSettling(proc: BackgroundProcess, now: number): boolean {
  return proc.monitor?.stopped === false && now - (proc.exitTime ?? now) < MONITOR_SETTLE_GRACE_MS;
}

/** The bash tool checks the filter; a hand-edited watchers.json can still hold a bad one. */
export function validFilter(spec: WatcherSpec): boolean {
  return !("error" in compileWatcherFilter(spec.monitor.filter));
}

/** Why a watcher must end before anything else this pass, or undefined while it may run. */
export function pendingEnd(
  record: WatcherRecord,
  now: number
): NonNullable<WatcherStatus["ending"]> | undefined {
  if (record.status.ending != null) return record.status.ending;
  if (!validFilter(record.spec)) return { cause: "invalid_filter" };
  // The match that reached the limit is counted before the watcher ends: a restart between the
  // two finds the count already there.
  const maxEvents = record.spec.monitor.maxEvents;
  if (maxEvents != null && record.status.matches >= maxEvents) return { cause: "max_events" };
  if (record.spec.expiresAt != null && Date.parse(record.spec.expiresAt) <= now) {
    return { cause: "expired" };
  }
  return undefined;
}

/**
 * "killed" is a kill through Xum: its own timeout is a failed run, any other kill (a session
 * cleanup, shutdown) is not one.
 */
export function interruptedByXum(proc: BackgroundProcess): boolean {
  const killed = proc.status === "killed" || proc.terminationRequested === true;
  return killed && proc.terminatedByTimeout !== true;
}

/** A kept-alive run that stayed up long enough that its exit starts a new failure count. */
export function keptAliveHealthy(spec: WatcherSpec, upMs: number): boolean {
  return spec.everySecs == null && upMs >= KEEP_ALIVE_HEALTHY_MS;
}

/** The wait before the next run: the cadence, or after a failure a backoff that never runs sooner. */
export function nextRunDelaySecs(spec: WatcherSpec, ok: boolean, failures: number): number {
  const base = spec.everySecs ?? KEEP_ALIVE_BACKOFF_BASE_SECS;
  return ok ? base : Math.max(base, Math.min(base * 2 ** failures, MAX_BACKOFF_SECS));
}

/** When a watcher next needs a pass: its due run, or the next exit poll of a scheduled run. */
export function watcherDueAt(watcher: WatcherRecord, now: number): number[] {
  if (watcher.status.state !== "active") return [];
  if (watcher.status.run == null) return [Date.parse(watcher.status.nextRunAt)];
  return watcher.spec.everySecs != null ? [now + SCHEDULED_RUN_EXIT_POLL_MS] : [];
}

/** An end the agent did not ask for and its script did not choose. */
export function endedByFault(cause: WatcherEndCause): boolean {
  return (
    cause === "failed" ||
    cause === "script_missing" ||
    cause === "invalid_filter" ||
    cause === "unsupported_host"
  );
}

export function applyStatusPatch(
  file: WatchersFile,
  name: string,
  patch: (status: WatcherStatus) => Partial<WatcherStatus>
): void {
  const record = file.watchers.find((watcher) => watcher.name === name);
  if (record == null) return;
  record.status = { ...record.status, ...patch(record.status) };
  if (record.status.run === undefined) delete record.status.run;
  if (record.status.lastDigest === undefined) delete record.status.lastDigest;
  if (record.status.pausedBy === undefined) delete record.status.pausedBy;
}
