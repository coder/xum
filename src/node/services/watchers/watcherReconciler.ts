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
  INTERRUPTED_RETRY_MS,
  WATCHER_MAX_FAILURES,
  applyStatusPatch,
  endedByFault,
  interruptedByXum,
  isRunning,
  iso,
  keptAliveHealthy,
  monitorSettling,
  nextRunDelaySecs,
  pendingEnd,
  watcherDueAt,
  type WatcherEndCause,
} from "./watcherRunPolicy";
import {
  WatcherWakeCapError,
  type WatcherArmInput,
  type WatcherRecord,
  type WatcherStatus,
  type WatcherStore,
  type WatcherWake,
  type WatchersFile,
} from "./watcherStore";
import {
  addOwedWake,
  countDeliveredWake,
  countRunMatches,
  dropCapPausedMatches,
  matchedDigest,
  newWake,
  readMatchedLines,
  wakeCapRearmAt,
  wakeCapsReached,
} from "./watcherWakeLedger";
import {
  buildWatcherWakeMetadata,
  buildWatcherWakePrompt,
  watcherWakeContext,
  type WatcherWakeContext,
} from "./watcherWakePrompt";

const WATCHER_TICK_MS = 30_000;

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

/**
 * Keeps the processes of every workspace's durable watchers in line with watchers.json. The
 * records are the wanted state; a pass compares them with the processes and starts, kills or
 * ends watchers. A pass runs at startup, after each process change, at the next due run, each
 * second while a scheduled check runs (its exit sends no event) and every 30 seconds, so a lost
 * event costs 30 seconds at most. Every watcher wake comes from here, owed in watchers.json until
 * a turn accepts it.
 */
export class WatcherReconciler {
  private readonly locks = new MutexMap<string>();
  private readonly known = new Set<string>();
  /** Each workspace's scheduled or running pass; `again` asks for one more pass after it. */
  private readonly passes = new Map<string, { again: boolean }>();
  /** The cancel of each workspace's due-run timer. */
  private readonly dueTimers = new Map<string, () => void>();
  /** The ids of the owed wakes each workspace's delivery in flight offers. */
  private readonly delivering = new Map<string, ReadonlySet<string>>();
  private cancelTick: (() => void) | undefined;
  /** Set at shutdown: the processes it then kills must not count as failed runs. */
  private disposed = false;
  /**
   * Monitor matches being recorded, with the process each came from: shutdown waits for them
   * (see drain), and a pass settles a run only after them (see settlesLater).
   */
  private readonly matchWrites = new Map<Promise<void>, string>();

  constructor(private readonly deps: WatcherReconcilerDeps) {
    // Subscribed at once, not in start(): a headless server takes turns before its startup
    // housekeeping starts the reconciler, and a watcher armed then must not lose its matches.
    deps.processes.on("change", this.onProcessChange);
    deps.processes.on("monitor:match", this.onMonitorMatch);
  }

  private now(): number {
    return clockOf(this.deps).nowMs();
  }

  private readonly onProcessChange = (workspaceId: string): void => {
    if (this.known.has(workspaceId)) this.poke(workspaceId);
  };

  private readonly onMonitorMatch = (workspaceId: string, payload: MonitorMatchPayload): void => {
    if (!this.known.has(workspaceId) || payload.lines.length === 0) return;
    const write = this.recordMatch(workspaceId, payload).catch((error: unknown) => {
      log.warn("[watchers] failed to record a match", {
        workspaceId,
        error: getErrorMessage(error),
      });
    });
    this.matchWrites.set(write, payload.processId);
    void write.then(() => this.matchWrites.delete(write));
  };

  async start(): Promise<void> {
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

  /** Resolves once every match write started so far has finished; after dispose() they write nothing. */
  async drain(): Promise<void> {
    await Promise.all(this.matchWrites.keys());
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
        { ...input.spec, createdAt: iso(now) },
        { state: "active", nextRunAt: iso(firstRunMs), failures: 0 },
        input.script,
        (replaced) => {
          // The re-arm keeps the watcher's wakes, so it lifts a wake-cap pause only with a cap
          // they do not reach: else the wake turn the cap paused could re-arm the watcher after
          // each extra wake, and the cap would bound nothing.
          const cap = input.spec.wakeCapPerDay;
          if (cap == null) return;
          const rearmAt = wakeCapRearmAt(replaced.status, cap, now);
          if (rearmAt != null) throw new WatcherWakeCapError(input.name, cap, rearmAt);
        }
      );
      // The replaced watcher's process belongs to the old spec: stop it, the pass starts anew.
      if (saved.replaced?.status.run != null) await this.stopRun(workspaceId, saved.replaced);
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

  /**
   * Schedules a pass; workspaces without watchers are skipped. Pokes before it starts share it,
   * and pokes while it runs ask for one more pass after it: a burst of process changes during a
   * slow pass costs one pass, not one each.
   */
  poke(workspaceId: string): void {
    if (!this.known.has(workspaceId)) return;
    const scheduled = this.passes.get(workspaceId);
    if (scheduled != null) {
      scheduled.again = true;
      return;
    }
    const pass = { again: false };
    this.passes.set(workspaceId, pass);
    queueMicrotask(() => void this.runPasses(workspaceId, pass));
  }

  private async runPasses(workspaceId: string, pass: { again: boolean }): Promise<void> {
    try {
      do {
        pass.again = false;
        await this.reconcile(workspaceId).catch((error: unknown) => {
          log.warn("[watchers] pass failed", { workspaceId, error: getErrorMessage(error) });
        });
      } while (pass.again && !this.disposed && this.known.has(workspaceId));
    } finally {
      this.passes.delete(workspaceId);
    }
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
      // A shutdown during any await of a pass: the rest of it starts and records nothing.
      if (this.disposed) return;
      if (file.watchers.length === 0 && file.wakes.length === 0) {
        this.forget(workspaceId);
        return;
      }
      for (const record of file.watchers) {
        if (this.disposed) return;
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
    const ending = pendingEnd(record, now);
    if (ending != null) {
      await this.end(workspaceId, record, ending.cause, ending.exitCode);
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
    const proc = await this.trackedRun(workspaceId, run);
    // Shutdown disposes the reconciler before it kills runs: an exit seen after that, even by a
    // pass already in flight, is Xum's own kill. The next Xum process starts the run again.
    if (this.disposed) return true;
    if (isRunning(proc)) return true;
    if (proc != null && this.settlesLater(workspaceId, run.processId, proc, now)) return true;
    if (proc != null) {
      await this.afterExit(workspaceId, record, proc, now);
      return true;
    }
    // Started by an earlier Xum process: a restart, not a failed run. While it may still be up,
    // keep it (a later pass retries) rather than start a second run beside it.
    return !(await this.stopRun(workspaceId, record));
  }

  /**
   * True when a later pass counts this exited run's exit. The settlement's match and its "change"
   * event each start that pass. A match of the run still being recorded may wait for this pass's
   * lock and would find the run already settled, so the pass after its write settles the run.
   */
  private settlesLater(
    workspaceId: string,
    processId: string,
    proc: BackgroundProcess,
    now: number
  ): boolean {
    if (monitorSettling(proc, now)) return true;
    const pending = [...this.matchWrites]
      .filter(([, writer]) => writer === processId)
      .map(([write]) => write);
    if (pending.length === 0) return false;
    void Promise.all(pending).then(() => this.poke(workspaceId));
    return true;
  }

  private async launch(workspaceId: string, record: WatcherRecord, now: number): Promise<void> {
    const generation = record.status.generation + 1;
    await this.patchStatus(workspaceId, record.name, () => ({ generation }));
    if (this.disposed) return;
    const launched = await this.deps.launcher.launch(workspaceId, record, generation);
    if (!launched.ok) {
      // A shutdown refuses it: no failure to count. A run that started is still recorded below,
      // so the next Xum process finds its orphan.
      if (this.disposed) return;
      // A refusal is expected (startup session cleanup or a stop seals the workspace's processes,
      // and a later pass retries), not a failure: every server start meets it, so log at debug.
      (launched.reason === "refused" ? log.debug : log.warn)("[watchers] start failed", {
        workspaceId,
        watcher: record.name,
        error: launched.error,
      });
      const started = { ...record, status: { ...record.status, generation } };
      if (launched.reason === "refused") {
        // No run started, so the attempt gives its run number back.
        await this.patchStatus(workspaceId, record.name, () => ({
          generation: record.status.generation,
        }));
        await this.retrySoon(workspaceId, record, now);
      } else if (launched.reason === "script-missing") {
        await this.end(workspaceId, started, "script_missing");
      } else if (launched.reason === "unsupported-host") {
        await this.end(workspaceId, started, "unsupported_host");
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
    if (interruptedByXum(proc)) {
      await this.patchStatus(workspaceId, record.name, () => ({ run: undefined }));
      await this.retrySoon(workspaceId, record, now);
      return;
    }
    const lastDigest =
      record.spec.everySecs != null
        ? await this.oweChangedMatch(workspaceId, record, proc)
        : record.status.lastDigest;
    await this.patchStatus(workspaceId, record.name, () => ({ run: undefined, lastDigest }));
    const healthy = keptAliveHealthy(record.spec, upMs);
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
    const matched = await readMatchedLines(proc.handle, record.spec);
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
    const delaySecs = nextRunDelaySecs(record.spec, ok, failures);
    await this.patchStatus(workspaceId, record.name, () => ({
      failures,
      lastExit: { code: exitCode, at: iso(now) },
      nextRunAt: iso(now + delaySecs * 1000),
    }));
  }

  /**
   * Every end goes through here: kill the process, delete the record, owe the end wake. While
   * the run may still be up, the record keeps it (so a re-arm starts no second copy) and a later
   * pass ends the watcher again.
   */
  private async end(
    workspaceId: string,
    record: WatcherRecord,
    cause: WatcherEndCause,
    exitCode?: number
  ): Promise<void> {
    if (record.status.run != null && !(await this.killRun(workspaceId, record.status.run))) {
      await this.patchStatus(workspaceId, record.name, () => ({ ending: { cause, exitCode } }));
      return;
    }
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

  /** Kills and forgets the current run; false (and the run kept) when it may still be up. */
  private async stopRun(workspaceId: string, record: WatcherRecord): Promise<boolean> {
    if (record.status.run != null && !(await this.killRun(workspaceId, record.status.run))) {
      return false;
    }
    await this.patchStatus(workspaceId, record.name, () => ({ run: undefined }));
    return true;
  }

  /**
   * Kills a run's process, tracked or a crash orphan of an earlier Xum process. False when an
   * orphan could not be proven to have ended.
   */
  private async killRun(
    workspaceId: string,
    run: NonNullable<WatcherStatus["run"]>
  ): Promise<boolean> {
    const proc = await this.trackedRun(workspaceId, run);
    if (proc != null) {
      if (isRunning(proc)) {
        await this.deps.processes.terminate(run.processId, { monitorDisposition: "discard" });
      }
      return true;
    }
    const outcome = await this.deps.processes.killOrphanRecord(run.processId, run.outputDir);
    if (outcome !== "unknown") return true;
    log.warn("[watchers] could not prove an old run ended", { workspaceId, ...run });
    return false;
  }

  /**
   * The tracked process of this run, or null for a run of an earlier Xum process. Ids are unique
   * only within one manager's lifetime: after a restart another workspace's run can hold the id.
   */
  private async trackedRun(
    workspaceId: string,
    run: NonNullable<WatcherStatus["run"]>
  ): Promise<BackgroundProcess | null> {
    const proc = await this.deps.processes.getProcess(run.processId);
    return proc?.workspaceId === workspaceId && proc.outputDir === run.outputDir ? proc : null;
  }

  /**
   * Takes the lock before any await: the pass that the "change" event right after a match
   * starts must see the match owed, and that pass alone offers it.
   */
  private async recordMatch(workspaceId: string, payload: MonitorMatchPayload): Promise<void> {
    await this.locks.withLock(workspaceId, async () => {
      if (this.disposed) return;
      const record = await this.currentRunOwner(workspaceId, payload.processId);
      if (record == null) return;
      const counted = countRunMatches(record.status, payload.totalMatches);
      // One write per match: the owed wake and the match count land together.
      await this.deps.store.update(workspaceId, (file) => {
        addOwedWake(
          file,
          record,
          "match",
          payload.lines,
          this.owing(workspaceId, payload.droppedLines ?? 0)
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

  /** The watcher whose current run is this process; a pass that stopped the run (archive) keeps the generation. */
  private async currentRunOwner(
    workspaceId: string,
    processId: string
  ): Promise<WatcherRecord | undefined> {
    const tag = (await this.deps.processes.getProcess(processId))?.watcher;
    if (tag == null) return undefined;
    const record = await this.find(workspaceId, tag.name);
    if (record?.status.generation !== tag.generation) return undefined;
    return record.status.run?.processId === processId ? record : undefined;
  }

  private async owe(
    workspaceId: string,
    record: WatcherRecord,
    kind: WatcherWake["kind"],
    lines: readonly string[],
    extraDropped = 0
  ): Promise<void> {
    await this.deps.store.update(workspaceId, (file) => {
      addOwedWake(file, record, kind, lines, this.owing(workspaceId, extraDropped));
    });
  }

  /** How a wake owed now merges: around the wakes the workspace's delivery in flight offers. */
  private owing(workspaceId: string, extraDropped: number) {
    const offered = this.delivering.get(workspaceId) ?? new Set<string>();
    return { extraDropped, offered, now: this.now() };
  }

  /**
   * Reads the owed wakes (cap-paused matches dropped) and marks them offered under the lock that match writes take, so a
   * match cannot merge into a wake this delivery already read.
   */
  private async claimOwedWakes(
    workspaceId: string,
    ids: Set<string>
  ): Promise<WatchersFile | undefined> {
    return this.locks.withLock(workspaceId, async () => {
      const file = await this.deps.store.read(workspaceId);
      if (dropCapPausedMatches(file)) {
        await this.deps.store.update(workspaceId, dropCapPausedMatches);
      }
      // A shutdown during the read: the wakes stay owed for the next Xum process.
      if (this.disposed || this.deps.workspaceState(workspaceId) !== "active") return undefined;
      if (file.wakes.length === 0) return undefined;
      for (const wake of file.wakes) ids.add(wake.id);
      return file;
    });
  }

  /** Offers every owed wake as one turn. A busy workspace keeps them owed for the next pass. */
  async deliverOwed(workspaceId: string): Promise<void> {
    if (this.disposed || this.delivering.has(workspaceId)) return;
    // Claimed before the read: a second pass must not offer the same wakes.
    const ids = new Set<string>();
    this.delivering.set(workspaceId, ids);
    try {
      const file = await this.claimOwedWakes(workspaceId, ids);
      if (file == null) return;
      const wakes = file.wakes;
      await this.deps.deliverWake(
        workspaceId,
        buildWatcherWakePrompt(wakes, wakeCapsReached(file, wakes, this.now())),
        buildWatcherWakeMetadata(wakes),
        async () => {
          // Under the pass lock: a pass that read the watcher active (an archive pass) would
          // otherwise write its status over the cap pause.
          await this.locks.withLock(workspaceId, () =>
            this.deps.store.update(workspaceId, (current) => {
              current.wakes = current.wakes.filter((wake) => !ids.has(wake.id));
              countDeliveredWake(current, wakes, this.now());
              dropCapPausedMatches(current);
            })
          );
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
    if (this.disposed || due.length === 0) return;
    const delay = Math.min(...due) - now;
    if (delay >= WATCHER_TICK_MS) return;
    const cancel = clockOf(this.deps).setTimer(() => this.poke(workspaceId), Math.max(0, delay), {
      unref: true,
    });
    this.dueTimers.set(workspaceId, cancel);
  }
}
