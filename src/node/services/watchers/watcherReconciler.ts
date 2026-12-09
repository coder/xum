import { createHash, randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import type { MuxMessageMetadata } from "@/common/types/message";
import { getErrorMessage } from "@/common/utils/errors";
import type {
  BackgroundProcess,
  BackgroundProcessManager,
  MonitorMatchPayload,
} from "@/node/services/backgroundProcessManager";
import { log } from "@/node/services/log";
import type { TimelineRecorder } from "@/node/services/timelineRecorder";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { clockOf, type HostClock } from "@/node/utils/hostClock";

import type { WatcherLaunchResult } from "./watcherLauncher";
import {
  watcherScriptFileName,
  type WatcherRecord,
  type WatcherSpec,
  type WatcherStatus,
  type WatcherStore,
  type WatcherWake,
  type WatchersFile,
} from "./watcherStore";
import {
  buildWatcherWakeMetadata,
  buildWatcherWakePrompt,
  watcherWakeContext,
  type WatcherWakeContext,
} from "./watcherWakePrompt";

const WATCHER_TICK_MS = 30_000;
export const WATCHER_MAX_FAILURES = 5;
const MAX_BACKOFF_SECS = 3600;
const KEEP_ALIVE_BACKOFF_BASE_SECS = 1;
/** A kept-alive run that stays up this long was healthy: its exit starts a new failure count. */
const KEEP_ALIVE_HEALTHY_MS = 60_000;
/** A run Xum itself stopped or refused (a session cleanup, shutdown) is tried again this soon. */
const INTERRUPTED_RETRY_MS = 5_000;
/** A scheduled check has no monitor, so nothing reports its exit: a pass polls it this often. */
const SCHEDULED_RUN_EXIT_POLL_MS = 1_000;
/** How long after its exit a run's monitor may still flush its last matches. */
const MONITOR_SETTLE_GRACE_MS = 10_000;
/** A scheduled check's matched lines are read from the tail of its output. */
const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
const MAX_WAKE_LINES = 50;
const MAX_WAKE_LINE_BYTES = 2048;
/** The owed lines a busy workspace keeps across all its watchers. */
const MAX_OWED_LINES = 200;
const DAY_MS = 24 * 3600 * 1000;

export type WatcherEndCause =
  | "stopped"
  | "expired"
  | "failed"
  | "exited"
  | "max_events"
  | "script_missing"
  | "invalid_filter";

export type WatcherWorkspaceState = "active" | "archived" | "missing";

export interface WatcherReconcilerDeps {
  store: WatcherStore;
  launcher: {
    launch(
      workspaceId: string,
      record: WatcherRecord,
      generation: number
    ): Promise<WatcherLaunchResult>;
  };
  processes: Pick<
    BackgroundProcessManager,
    "getProcess" | "terminate" | "killOrphanRecord" | "on" | "off"
  >;
  workspaceState(workspaceId: string): WatcherWorkspaceState;
  /** Sends one wake turn when the workspace is idle; never queues. */
  deliverWake(
    workspaceId: string,
    prompt: string,
    metadata: Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }>,
    onAccepted: () => Promise<void>,
    wakeContext: WatcherWakeContext
  ): Promise<"in-flight" | "deferred">;
  /** Records a "watcher.ended" row, the one trace of an end that wakes nobody. */
  timeline?: Pick<TimelineRecorder, "record">;
  clock?: HostClock;
}

export interface WatcherArmInput {
  name: string;
  script: string;
  spec: Omit<WatcherSpec, "scriptFile" | "createdAt">;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function isRunning(proc: BackgroundProcess | null): proc is BackgroundProcess {
  return proc?.status === "running";
}

/** An exited kept-alive run whose monitor has not yet flushed the matches printed before the exit. */
function monitorSettling(proc: BackgroundProcess, now: number): boolean {
  return proc.monitor?.stopped === false && now - (proc.exitTime ?? now) < MONITOR_SETTLE_GRACE_MS;
}

function wakeLines(lines: readonly string[]): { lines: string[]; dropped: number } {
  const kept = lines.slice(-MAX_WAKE_LINES).map((line) => line.slice(0, MAX_WAKE_LINE_BYTES));
  return { lines: kept, dropped: lines.length - kept.length };
}

/** The watcher's owed match wake a new match merges into: not one a delivery in flight offers. */
function owedMatchIndex(
  wakes: readonly WatcherWake[],
  watcher: string,
  offered: ReadonlySet<string>
): number {
  return wakes.findIndex(
    (wake) => wake.kind === "match" && wake.watcher === watcher && !offered.has(wake.id)
  );
}

/** Drops the oldest owed lines past the workspace cap, counting them in their wake's dropped. */
function capOwedLines(wakes: WatcherWake[]): void {
  let excess = wakes.reduce((total, wake) => total + wake.lines.length, 0) - MAX_OWED_LINES;
  for (const wake of wakes) {
    if (excess <= 0) return;
    const cut = Math.min(excess, wake.lines.length);
    wake.lines = wake.lines.slice(cut);
    wake.dropped += cut;
    excess -= cut;
  }
}

/** The matched lines of a finished scheduled run, from the tail of its output.log. */
async function readMatchedLines(outputDir: string, spec: WatcherSpec): Promise<string[]> {
  let text: string;
  try {
    const handle = await fsPromises.open(path.join(outputDir, "output.log"), "r");
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - MAX_OUTPUT_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      text = buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  const pattern = new RegExp(spec.monitor.filter);
  return text
    .split("\n")
    .filter((line) => line.length > 0 && pattern.test(line) !== spec.monitor.filterExclude);
}

/** The bash tool checks the filter; a hand-edited watchers.json can still hold a bad one. */
function validFilter(spec: WatcherSpec): boolean {
  try {
    new RegExp(spec.monitor.filter);
    return true;
  } catch {
    return false;
  }
}

/**
 * "killed" is a kill through Xum: its own timeout is a failed run, any other kill (a session
 * cleanup, shutdown) is not one.
 */
function interruptedByXum(record: WatcherRecord, proc: BackgroundProcess, upMs: number): boolean {
  const timeoutSecs = record.spec.timeoutSecs;
  return proc.status === "killed" && !(timeoutSecs != null && upMs >= timeoutSecs * 1000);
}

/** Digest of a run's matched lines; undefined for a run without one, so the next match wakes. */
function matchedDigest(lines: readonly string[]): string | undefined {
  return lines.length === 0
    ? undefined
    : createHash("sha256").update(lines.join("\n")).digest("hex");
}

function recentWakeTimes(status: WatcherStatus, now: number): number[] {
  return status.wakeTimes.filter((at) => at > now - DAY_MS);
}

/** The cap of each watcher that this delivery brings to its wake cap. */
function wakeCapsReached(
  file: WatchersFile,
  wakes: readonly WatcherWake[],
  now: number
): Map<string, number> {
  const names = new Set(wakes.map((wake) => wake.watcher));
  const reached = new Map<string, number>();
  for (const record of file.watchers) {
    const cap = record.spec.wakeCapPerDay;
    if (names.has(record.name) && recentWakeTimes(record.status, now).length + 1 >= cap) {
      reached.set(record.name, cap);
    }
  }
  return reached;
}

/** Counts one delivered wake turn for each watcher in it; one at its cap pauses. */
function countDeliveredWake(file: WatchersFile, wakes: readonly WatcherWake[], now: number): void {
  const names = new Set(wakes.map((wake) => wake.watcher));
  for (const record of file.watchers) {
    if (!names.has(record.name)) continue;
    const wakeTimes = [...recentWakeTimes(record.status, now), now];
    const capped = wakeTimes.length >= record.spec.wakeCapPerDay;
    record.status = {
      ...record.status,
      wakeTimes,
      wakes: record.status.wakes + 1,
      ...(capped ? { state: "paused" as const, pausedBy: "wake-cap" as const } : {}),
    };
  }
}

/**
 * Keeps the processes of every workspace's durable watchers in line with watchers.json. The
 * records are the wanted state; a pass compares them with the processes and starts, kills or
 * ends watchers. A pass runs at startup, after each process change, at the next due run, each
 * second while a scheduled check runs (its exit sends no event) and every 30 seconds, so a lost
 * event costs 30 seconds at most. Every watcher wake comes from here (the monitor wake pipeline
 * skips watcher processes), owed in watchers.json until a turn accepts it.
 */
export class WatcherReconciler {
  private readonly locks = new MutexMap<string>();
  private readonly known = new Set<string>();
  private readonly passScheduled = new Set<string>();
  /** The cancel of each workspace's due-run timer. */
  private readonly dueTimers = new Map<string, () => void>();
  /** The ids of the owed wakes each workspace's delivery in flight offers. */
  private readonly delivering = new Map<string, ReadonlySet<string>>();
  private cancelTick: (() => void) | undefined;
  /** Set at shutdown: the processes it then kills must not count as failed runs. */
  private disposed = false;

  constructor(private readonly deps: WatcherReconcilerDeps) {}

  private now(): number {
    return clockOf(this.deps).nowMs();
  }

  private readonly onProcessChange = (workspaceId: string): void => {
    if (this.known.has(workspaceId)) this.poke(workspaceId);
  };

  private readonly onMonitorMatch = (workspaceId: string, payload: MonitorMatchPayload): void => {
    if (!this.known.has(workspaceId) || payload.lines.length === 0) return;
    void this.recordMatch(workspaceId, payload).catch((error: unknown) => {
      log.warn("[watchers] failed to record a match", {
        workspaceId,
        error: getErrorMessage(error),
      });
    });
  };

  async start(): Promise<void> {
    this.deps.processes.on("change", this.onProcessChange);
    this.deps.processes.on("monitor:match", this.onMonitorMatch);
    const workspaceIds = await this.deps.store.listWorkspaceIds();
    if (this.disposed) return;
    for (const workspaceId of workspaceIds) {
      this.known.add(workspaceId);
      this.poke(workspaceId);
    }
    this.armTick();
  }

  private armTick(): void {
    this.cancelTick = clockOf(this.deps).setTimer(
      () => {
        if (this.disposed) return;
        for (const workspaceId of this.known) this.poke(workspaceId);
        this.armTick();
      },
      WATCHER_TICK_MS,
      { unref: true }
    );
  }

  dispose(): void {
    this.disposed = true;
    this.deps.processes.off("change", this.onProcessChange);
    this.deps.processes.off("monitor:match", this.onMonitorMatch);
    this.cancelTick?.();
    for (const cancel of this.dueTimers.values()) cancel();
    this.dueTimers.clear();
  }

  async list(workspaceId: string): Promise<WatcherRecord[]> {
    return (await this.deps.store.read(workspaceId)).watchers;
  }

  /** Saves the watcher (the same name replaces it) and runs a pass, which starts it when due. */
  async arm(workspaceId: string, input: WatcherArmInput): Promise<WatcherRecord> {
    const record = await this.locks.withLock(workspaceId, async () => {
      const now = this.now();
      const firstRunMs = now + (input.spec.everySecs ?? 0) * 1000;
      const saved = await this.deps.store.upsert(
        workspaceId,
        input.name,
        { ...input.spec, scriptFile: watcherScriptFileName(input.name), createdAt: iso(now) },
        { state: "active", nextRunAt: iso(firstRunMs), failures: 0 },
        input.script
      );
      // The replaced watcher's process belongs to the old spec: stop it, the pass starts anew.
      if (saved.replaced?.status.run != null) {
        await this.killRun(workspaceId, saved.replaced.status.run);
        await this.patchStatus(workspaceId, input.name, () => ({ run: undefined }));
      }
      return saved.record;
    });
    this.known.add(workspaceId);
    await this.reconcile(workspaceId);
    return (await this.find(workspaceId, record.name)) ?? record;
  }

  /** Ends a watcher (task_stop, the Stop button). False when no watcher has that name. */
  async stop(workspaceId: string, name: string): Promise<boolean> {
    return this.locks.withLock(workspaceId, async () => {
      const record = await this.find(workspaceId, name);
      if (record == null) return false;
      await this.end(workspaceId, record, "stopped");
      return true;
    });
  }

  /** Schedules one pass; several pokes before it runs share it. Workspaces without watchers are skipped. */
  poke(workspaceId: string): void {
    if (!this.known.has(workspaceId) || this.passScheduled.has(workspaceId)) return;
    this.passScheduled.add(workspaceId);
    queueMicrotask(() => {
      this.passScheduled.delete(workspaceId);
      this.reconcile(workspaceId).catch((error: unknown) => {
        log.warn("[watchers] pass failed", { workspaceId, error: getErrorMessage(error) });
      });
    });
  }

  /** One pass for one workspace. Safe at any time, any number of times. */
  async reconcile(workspaceId: string): Promise<void> {
    await this.locks.withLock(workspaceId, async () => {
      if (this.disposed) return;
      const state = this.deps.workspaceState(workspaceId);
      if (state === "missing") {
        this.forget(workspaceId);
        return;
      }
      const file = await this.deps.store.read(workspaceId);
      if (file.watchers.length === 0 && file.wakes.length === 0) {
        this.forget(workspaceId);
        return;
      }
      for (const record of file.watchers) {
        await this.reconcileOne(workspaceId, record, state === "archived");
      }
      await this.armDueTimer(workspaceId);
    });
    await this.deliverOwed(workspaceId);
  }

  private forget(workspaceId: string): void {
    this.known.delete(workspaceId);
    this.dueTimers.get(workspaceId)?.();
    this.dueTimers.delete(workspaceId);
  }

  private async reconcileOne(
    workspaceId: string,
    record: WatcherRecord,
    archived: boolean
  ): Promise<void> {
    const now = this.now();
    if (!validFilter(record.spec)) {
      await this.end(workspaceId, record, "invalid_filter");
      return;
    }
    if (record.spec.expiresAt != null && Date.parse(record.spec.expiresAt) <= now) {
      await this.end(workspaceId, record, "expired");
      return;
    }
    if (await this.syncPaused(workspaceId, record, archived)) {
      if (record.status.run != null) await this.stopRun(workspaceId, record);
      return;
    }
    if (await this.settleRun(workspaceId, record, now)) return;
    if (Date.parse(record.status.nextRunAt) > now) return;
    await this.launch(workspaceId, record, now);
  }

  /** Pauses a watcher on archive and resumes it on unarchive; true while it stays paused. */
  private async syncPaused(
    workspaceId: string,
    record: WatcherRecord,
    archived: boolean
  ): Promise<boolean> {
    if (archived) {
      if (record.status.state === "active") {
        await this.patchStatus(workspaceId, record.name, () => ({
          state: "paused",
          pausedBy: "archive",
        }));
      }
      return true;
    }
    if (record.status.pausedBy !== "archive") return record.status.state === "paused";
    await this.patchStatus(workspaceId, record.name, () => ({
      state: "active",
      pausedBy: undefined,
    }));
    return false;
  }

  /** Handles the current run; true when the watcher needs nothing more this pass. */
  private async settleRun(
    workspaceId: string,
    record: WatcherRecord,
    now: number
  ): Promise<boolean> {
    const run = record.status.run;
    if (run == null) return false;
    const proc = await this.deps.processes.getProcess(run.processId);
    if (isRunning(proc)) return true;
    // The settlement's match and its "change" event each start the pass that counts the exit.
    if (proc != null && monitorSettling(proc, now)) return true;
    if (proc != null) {
      await this.afterExit(workspaceId, record, proc, now);
      return true;
    }
    // Started by an earlier Xum process: a restart, not a failed run.
    await this.stopRun(workspaceId, record);
    return false;
  }

  private async launch(workspaceId: string, record: WatcherRecord, now: number): Promise<void> {
    const generation = record.status.generation + 1;
    await this.patchStatus(workspaceId, record.name, () => ({ generation }));
    const launched = await this.deps.launcher.launch(workspaceId, record, generation);
    if (!launched.ok) {
      // A refusal is expected (Xum is stopping the workspace's processes), not a failure.
      (launched.reason === "refused" ? log.info : log.warn)("[watchers] start failed", {
        workspaceId,
        watcher: record.name,
        error: launched.error,
      });
      const started = { ...record, status: { ...record.status, generation } };
      if (launched.reason === "refused") {
        await this.retrySoon(workspaceId, record, now);
      } else if (launched.reason === "script-missing") {
        await this.end(workspaceId, started, "script_missing");
      } else {
        await this.afterRun(workspaceId, started, -1, now);
      }
      return;
    }
    await this.patchStatus(workspaceId, record.name, () => ({
      run: {
        processId: launched.processId,
        outputDir: launched.outputDir,
        generation,
        startedAt: iso(now),
        matches: 0,
      },
    }));
  }

  private async afterExit(
    workspaceId: string,
    record: WatcherRecord,
    proc: BackgroundProcess,
    now: number
  ): Promise<void> {
    const upMs = (proc.exitTime ?? now) - proc.startTime;
    if (interruptedByXum(record, proc, upMs)) {
      await this.patchStatus(workspaceId, record.name, () => ({ run: undefined }));
      await this.retrySoon(workspaceId, record, now);
      return;
    }
    const lastDigest =
      record.spec.everySecs != null
        ? await this.oweChangedMatch(workspaceId, record, proc)
        : record.status.lastDigest;
    await this.patchStatus(workspaceId, record.name, () => ({ run: undefined, lastDigest }));
    const healthy = record.spec.everySecs == null && upMs >= KEEP_ALIVE_HEALTHY_MS;
    await this.afterRun(
      workspaceId,
      healthy ? { ...record, status: { ...record.status, failures: 0 } } : record,
      proc.exitCode ?? -1,
      now
    );
  }

  /**
   * A scheduled check prints the present state each run: only a change needs the agent. Returns
   * the digest of this run's matched lines.
   */
  private async oweChangedMatch(
    workspaceId: string,
    record: WatcherRecord,
    proc: BackgroundProcess
  ): Promise<string | undefined> {
    const matched = await readMatchedLines(proc.outputDir, record.spec);
    const digest = matchedDigest(matched);
    if (digest != null && digest !== record.status.lastDigest) {
      await this.owe(workspaceId, record, "match", matched);
    }
    return digest;
  }

  /** A run that Xum interrupted is not counted: the watcher runs again soon. */
  private async retrySoon(workspaceId: string, record: WatcherRecord, now: number): Promise<void> {
    await this.patchStatus(workspaceId, record.name, () => ({
      nextRunAt: iso(now + INTERRUPTED_RETRY_MS),
    }));
  }

  /** Counts one finished run: backoff after a failure, an end after the last allowed one. */
  private async afterRun(
    workspaceId: string,
    record: WatcherRecord,
    exitCode: number,
    now: number
  ): Promise<void> {
    const ok = exitCode === 0;
    const failures = ok ? 0 : record.status.failures + 1;
    if (failures >= WATCHER_MAX_FAILURES) {
      await this.end(workspaceId, record, "failed", exitCode);
      return;
    }
    if (ok && record.spec.everySecs == null) {
      await this.end(workspaceId, record, "exited", exitCode);
      return;
    }
    const base = record.spec.everySecs ?? KEEP_ALIVE_BACKOFF_BASE_SECS;
    const delaySecs = ok ? base : Math.max(base, Math.min(base * 2 ** failures, MAX_BACKOFF_SECS));
    await this.patchStatus(workspaceId, record.name, () => ({
      failures,
      lastExit: { code: exitCode, at: iso(now) },
      nextRunAt: iso(now + delaySecs * 1000),
    }));
  }

  /** Every end goes through here: kill the process, delete the record, owe the end wake. */
  private async end(
    workspaceId: string,
    record: WatcherRecord,
    cause: WatcherEndCause,
    exitCode?: number
  ): Promise<void> {
    if (record.status.run != null) await this.killRun(workspaceId, record.status.run);
    const wake = this.endWake(workspaceId, record, cause, exitCode);
    await this.deps.store.update(workspaceId, (file) => {
      file.watchers = file.watchers.filter((watcher) => watcher.name !== record.name);
      if (wake != null) file.wakes.push(wake);
    });
    await this.deps.store.removeScript(workspaceId, record.spec);
    this.deps.timeline?.record(workspaceId, {
      kind: "watcher.ended",
      source: { system: "agent", key: `watcher-ended:${record.name}:${record.spec.createdAt}` },
      status: endedByFault(cause) ? "failed" : "completed",
      data: { title: record.name, reason: cause.replaceAll("_", " ") },
    });
    log.info("[watchers] ended", { workspaceId, watcher: record.name, cause });
  }

  /** The wake an end owes, if any: a fault always wakes, an expiry or exit only with wake_on_exit. */
  private endWake(
    workspaceId: string,
    record: WatcherRecord,
    cause: WatcherEndCause,
    exitCode: number | undefined
  ): WatcherWake | undefined {
    const wakes =
      endedByFault(cause) ||
      ((cause === "expired" || cause === "exited") && record.spec.monitor.wakeOnExit);
    if (!wakes) return undefined;
    const scriptPath =
      cause === "script_missing" ? this.deps.store.scriptPath(workspaceId, record.spec) : undefined;
    return newWake(record, "ended", [], this.now(), { cause, exitCode, scriptPath });
  }

  private async stopRun(workspaceId: string, record: WatcherRecord): Promise<void> {
    if (record.status.run != null) await this.killRun(workspaceId, record.status.run);
    await this.patchStatus(workspaceId, record.name, () => ({ run: undefined }));
  }

  /** Kills a run's process, tracked or a crash orphan of an earlier Xum process. */
  private async killRun(
    workspaceId: string,
    run: NonNullable<WatcherStatus["run"]>
  ): Promise<void> {
    const proc = await this.deps.processes.getProcess(run.processId);
    if (proc != null) {
      if (isRunning(proc)) {
        await this.deps.processes.terminate(run.processId, { monitorDisposition: "discard" });
      }
      return;
    }
    const outcome = await this.deps.processes.killOrphanRecord(run.processId, run.outputDir);
    if (outcome === "unknown") {
      log.warn("[watchers] could not prove an old run ended", { workspaceId, ...run });
    }
  }

  /**
   * Takes the lock before any await: the pass that the "change" event right after a match
   * starts must see the match owed, and that pass alone offers it.
   */
  private async recordMatch(workspaceId: string, payload: MonitorMatchPayload): Promise<void> {
    await this.locks.withLock(workspaceId, async () => {
      const tag = (await this.deps.processes.getProcess(payload.processId))?.watcher;
      if (tag == null) return;
      const record = await this.find(workspaceId, tag.name);
      if (record?.status.generation !== tag.generation) return;
      const counted = countRunMatches(record.status, payload.totalMatches);
      // One write per match: the owed wake and the match count land together.
      await this.deps.store.update(workspaceId, (file) => {
        this.addOwedWake(
          file,
          workspaceId,
          record,
          "match",
          payload.lines,
          payload.droppedLines ?? 0
        );
        applyStatusPatch(file, record.name, () => counted);
      });
      const matches = counted.matches;
      const maxEvents = record.spec.monitor.maxEvents;
      if (maxEvents != null && matches >= maxEvents) {
        await this.end(workspaceId, record, "max_events");
      }
    });
  }

  private async owe(
    workspaceId: string,
    record: WatcherRecord,
    kind: WatcherWake["kind"],
    lines: readonly string[],
    extraDropped = 0
  ): Promise<void> {
    await this.deps.store.update(workspaceId, (file) => {
      this.addOwedWake(file, workspaceId, record, kind, lines, extraDropped);
    });
  }

  private addOwedWake(
    file: WatchersFile,
    workspaceId: string,
    record: WatcherRecord,
    kind: WatcherWake["kind"],
    lines: readonly string[],
    extraDropped: number
  ): void {
    const offered = this.delivering.get(workspaceId) ?? new Set<string>();
    const index = kind === "match" ? owedMatchIndex(file.wakes, record.name, offered) : -1;
    const merged = file.wakes[index] ?? { lines: [], dropped: 0 };
    const bounded = wakeLines([...merged.lines, ...lines]);
    const wake = newWake(record, kind, bounded.lines, this.now(), {
      dropped: merged.dropped + bounded.dropped + extraDropped,
    });
    if (index === -1) file.wakes.push(wake);
    else file.wakes[index] = wake;
    capOwedLines(file.wakes);
  }

  /** Offers every owed wake as one turn. A busy workspace keeps them owed for the next pass. */
  async deliverOwed(workspaceId: string): Promise<void> {
    if (this.disposed || this.delivering.has(workspaceId)) return;
    // Claimed before the read: a second pass must not offer the same wakes.
    const ids = new Set<string>();
    this.delivering.set(workspaceId, ids);
    try {
      const file = await this.deps.store.read(workspaceId);
      const wakes = file.wakes;
      if (wakes.length === 0 || this.deps.workspaceState(workspaceId) !== "active") return;
      for (const wake of wakes) ids.add(wake.id);
      await this.deps.deliverWake(
        workspaceId,
        buildWatcherWakePrompt(wakes, wakeCapsReached(file, wakes, this.now())),
        buildWatcherWakeMetadata(wakes),
        async () => {
          await this.deps.store.update(workspaceId, (current) => {
            current.wakes = current.wakes.filter((wake) => !ids.has(wake.id));
            countDeliveredWake(current, wakes, this.now());
          });
          // A watcher the wake cap paused must lose its process.
          this.poke(workspaceId);
        },
        watcherWakeContext(wakes)
      );
    } finally {
      this.delivering.delete(workspaceId);
    }
  }

  private async find(workspaceId: string, name: string): Promise<WatcherRecord | undefined> {
    return (await this.deps.store.read(workspaceId)).watchers.find((w) => w.name === name);
  }

  private async patchStatus(
    workspaceId: string,
    name: string,
    patch: (status: WatcherStatus) => Partial<WatcherStatus>
  ): Promise<void> {
    await this.deps.store.update(workspaceId, (file) => applyStatusPatch(file, name, patch));
  }

  /** Wakes the workspace's next pass at its earliest due run or exit poll, sooner than the tick. */
  private async armDueTimer(workspaceId: string): Promise<void> {
    this.dueTimers.get(workspaceId)?.();
    this.dueTimers.delete(workspaceId);
    const now = this.now();
    const due = (await this.deps.store.read(workspaceId)).watchers.flatMap((watcher) =>
      watcherDueAt(watcher, now)
    );
    if (due.length === 0) return;
    const delay = Math.min(...due) - now;
    if (delay >= WATCHER_TICK_MS) return;
    const cancel = clockOf(this.deps).setTimer(() => this.poke(workspaceId), Math.max(0, delay), {
      unref: true,
    });
    this.dueTimers.set(workspaceId, cancel);
  }
}

/** When a watcher next needs a pass: its due run, or the next exit poll of a scheduled run. */
function watcherDueAt(watcher: WatcherRecord, now: number): number[] {
  if (watcher.status.state !== "active") return [];
  if (watcher.status.run == null) return [Date.parse(watcher.status.nextRunAt)];
  return watcher.spec.everySecs != null ? [now + SCHEDULED_RUN_EXIT_POLL_MS] : [];
}

/** An end the agent did not ask for and its script did not choose. */
function endedByFault(cause: WatcherEndCause): boolean {
  return cause === "failed" || cause === "script_missing" || cause === "invalid_filter";
}

function newWake(
  record: WatcherRecord,
  kind: WatcherWake["kind"],
  lines: string[],
  now: number,
  extra: { dropped?: number; cause?: string; exitCode?: number; scriptPath?: string }
): WatcherWake {
  return {
    id: randomUUID(),
    watcher: record.name,
    kind,
    run: record.status.generation,
    lines,
    dropped: extra.dropped ?? 0,
    ...(extra.cause != null ? { cause: extra.cause } : {}),
    ...(extra.exitCode != null ? { exitCode: extra.exitCode } : {}),
    ...(extra.scriptPath != null ? { scriptPath: extra.scriptPath } : {}),
    filter: record.spec.monitor.filter,
    filterExclude: record.spec.monitor.filterExclude,
    wake: record.spec.wake,
    createdAt: iso(now),
  };
}

function applyStatusPatch(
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

/** The watcher's match count across its runs, after its current run reports runMatches. */
function countRunMatches(
  status: WatcherStatus,
  runMatches: number
): Partial<WatcherStatus> & { matches: number } {
  const run = status.run;
  return {
    matches: status.matches + Math.max(0, runMatches - (run?.matches ?? 0)),
    ...(run != null ? { run: { ...run, matches: runMatches } } : {}),
  };
}
