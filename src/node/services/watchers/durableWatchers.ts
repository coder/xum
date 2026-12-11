import { createHash } from "node:crypto";

import { isWorkspaceArchived } from "@/common/utils/archive";
import type { MuxMessageMetadata } from "@/common/types/message";
import type {
  BackgroundProcess,
  BackgroundProcessManager,
} from "@/node/services/backgroundProcessManager";
import type {
  BashMonitorRegistryRecord,
  BashMonitorRegistryStore,
  DurableWatcherSpec,
} from "@/node/services/bashMonitorRegistryStore";
import type {
  BashMonitorWakeDispatch,
  BashMonitorWakeDispatchOutcome,
} from "@/node/services/bashMonitorWakeReconciler";
import { MAX_TIMER_DELAY_MS } from "@/constants/timers";
import { advanceAnchoredDeadline } from "@/node/services/heartbeatService";
import { log } from "@/node/services/log";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { stripAnsiControlChars } from "@/node/utils/ansi";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";

import { compileWatcherFilter } from "./watcherFilter";

export const WATCHER_MAX_FAILURES = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;
/** A run that stayed up this long was healthy: its exit starts a new failure count. */
const HEALTHY_RUN_MS = 10 * 60_000;
const TICK_MS = 30_000;
/** A check reads its whole output to compare it: past this, it reads nothing (backend memory). */
const CHECK_OUTPUT_MAX_BYTES = 1_000_000;

export const WATCHER_RESET_BOUNDARY_MESSAGE =
  "Context reset before a durable watcher wake. The conversation before this point is hidden; the message below says which watcher woke you and its note says what to do.";

export type WatcherLaunchResult = { ok: true } | { ok: false; error: string; refused?: boolean };

export interface DurableWatchersDeps {
  registry: Pick<BashMonitorRegistryStore, "listAll" | "remove" | "upsert" | "updateDurable">;
  processes: Pick<
    BackgroundProcessManager,
    "peekProcess" | "getProcess" | "list" | "terminate" | "killOrphanRecord" | "removeSettledOutput"
  >;
  /**
   * Starts the next run; its monitor row is written before this resolves. `admitted` is checked
   * right before the spawn: false once the watchers are disposed (shutdown).
   */
  launch?(
    record: DurableRecord,
    durable: DurableWatcherSpec,
    admitted: () => boolean
  ): Promise<WatcherLaunchResult>;
  workspaceState?(workspaceId: string): "active" | "archived" | "missing";
  deliverWake?(
    dispatch: BashMonitorWakeDispatch
  ): Promise<BashMonitorWakeDispatchOutcome | undefined>;
  clock?: HostClock;
  /** Resolves once the monitor rows armed so far are written (BashMonitorPersistence). */
  persisted?(workspaceId: string): Promise<void>;
}

/** A run that is no longer running, as the next run's start needs it. */
type FinishedRun = Pick<BackgroundProcess, "status" | "exitCode" | "timedOut" | "handle">;

export type DurableRecord = BashMonitorRegistryRecord & { durable: DurableWatcherSpec };

/** A wake this class owns. What it reports is persisted only once the wake is accepted. */
interface PendingWake {
  /** The watcher it belongs to: at most one wake per watcher is queued. */
  name: string;
  /** A check wake's matched lines; absent for an end wake. */
  digest?: string;
  prompt: string;
  muxMetadata: BashMonitorWakeDispatch["muxMetadata"];
  context: DurableWatcherSpec["context"];
  state: "queued" | "in-flight" | "accepted";
  /** Records the accepted wake in the registry; runs in a pass, under the workspace lock. */
  settle: () => Promise<void>;
}

export function toWatcherTaskId(name: string): string {
  return `watch:${name}`;
}

export function fromWatcherTaskId(taskId: string): string | null {
  if (!taskId.startsWith("watch:")) return null;
  const name = taskId.slice("watch:".length);
  return name.length > 0 ? name : null;
}

/**
 * Xum restarts a durable watcher's killed run, so stopping the run (task_stop bash:<pid>,
 * bash_background_terminate) ends the watcher. Returns the watcher's name, or null for a plain run.
 */
export async function endWatcherOfRun(
  watchers: Pick<DurableWatchers, "stopRun"> | undefined,
  proc: Pick<BackgroundProcess, "id" | "workspaceId">
): Promise<string | null> {
  return (await watchers?.stopRun(proc.workspaceId, proc.id)) ?? null;
}

/** Whether a workspace's watchers may run and wake it: a removed one has none, an archived one waits. */
export function watcherWorkspaceState(
  workspace: { archivedAt?: string; unarchivedAt?: string } | undefined,
  lifecycle: { removing: boolean; archiving: boolean }
): "active" | "archived" | "missing" {
  if (workspace == null || lifecycle.removing) return "missing";
  return lifecycle.archiving || isWorkspaceArchived(workspace.archivedAt, workspace.unarchivedAt)
    ? "archived"
    : "active";
}

/** Why an ended watcher ended, for its end wake. */
function endedText(durable: DurableWatcherSpec): string {
  const { name, failures, ended, spawned } = durable;
  if (ended?.maxEvents === true) {
    return `Durable watcher "${name}" ended: it reached max_events, so Xum no longer runs it.`;
  }
  if (ended?.previousRunUnproven === true) {
    // The run leads its own process group, so its pid is also the group's ID.
    const group = spawned != null ? ` (process group ${spawned.pid})` : "";
    return `Durable watcher "${name}" ended: Xum could not prove its previous run${group} gone ${failures} times in a row, so it started no run beside it and no longer tries. Stop that process group if it still runs.`;
  }
  const exit = ended?.exitCode != null ? ` (last exit code ${ended.exitCode})` : "";
  return `Durable watcher "${name}" ended: its script stopped ${failures} times in a row${exit}, so Xum no longer restarts it.`;
}

/** What to do about an ended watcher. A run from before a Xum restart is no task here to read. */
function endedNextStep(record: DurableRecord): string {
  const { ended } = record.durable;
  return ended?.previousRunUnproven === true || ended?.maxEvents === true
    ? "Arm the watcher again if it is still needed."
    : `Read the last run's output with \`task_await({ task_ids: ["bash:${record.processId}"], timeout_secs: 0 })\`, fix the script and arm the watcher again if it is still needed.`;
}

/**
 * Whether a run is gone or settled with its output drained. An exited run's monitor may still
 * count a max_events match; its stop emits a process change, whose pass decides.
 */
function runOver(proc: { status: string; monitor?: { stopped: boolean } | null } | null): boolean {
  return proc == null || (proc.status !== "running" && proc.monitor?.stopped !== false);
}

/**
 * A run's output.log, read through its record handle: a bounded read of a regular file, never
 * through a link the sandboxed script put there (that reads as empty). Undefined when the file
 * is over CHECK_OUTPUT_MAX_BYTES.
 */
async function readCheckOutput(run: FinishedRun): Promise<string | undefined> {
  const read = await run.handle.readOutput(0, CHECK_OUTPUT_MAX_BYTES);
  return read.fileSize > CHECK_OUTPUT_MAX_BYTES ? undefined : read.content;
}

/** A check run's output lines that pass its filter, cleaned as the monitor path cleans them. */
async function matchedLines(
  record: DurableRecord,
  run: FinishedRun
): Promise<string[] | "too-large"> {
  const compiled = compileWatcherFilter(record.filter);
  if ("error" in compiled) return [];
  const output = await readCheckOutput(run);
  if (output === undefined) return "too-large";
  return output
    .split("\n")
    .map(stripAnsiControlChars)
    .filter((line) => line.length > 0 && compiled.matcher.test(line) !== record.filterExclude);
}

function checkWakeText(record: DurableRecord, lines: string[] | "too-large"): string[] {
  const { name } = record.durable;
  if (lines === "too-large") {
    return [
      `Durable watcher "${name}" check printed over ${CHECK_OUTPUT_MAX_BYTES} bytes, so Xum did not read it. Make the script print only what the filter needs.`,
    ];
  }
  const read = `filter: ${JSON.stringify(record.filter)}${record.filterExclude ? ", filter_exclude: true" : ""}`;
  return [
    `Durable watcher "${name}" check matched ${lines.length} line(s) that differ from its last reported check.`,
    `Read them with \`task_await({ task_ids: ["bash:${record.processId}"], timeout_secs: 0, ${read} })\`.`,
  ];
}

function isExpired(durable: DurableWatcherSpec, now: number): boolean {
  return durable.expiresAt != null && Date.parse(durable.expiresAt) <= now;
}

function backoffMs(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

/**
 * Durable watchers are bash monitors whose registry row carries a DurableWatcherSpec. The rows
 * belong to this class, never to the monitor wake path: a pass over a workspace's rows starts the
 * next run of a watcher whose run is gone (after its backoff when it exited on its own), ends a
 * watcher that expired, failed too often or reached max_events, and delivers end wakes. Passes run
 * at startup, on process changes and every 30 s. Assumes one Xum process per XUM_ROOT.
 */
export class DurableWatchers {
  private readonly locks = new MutexMap<string>();
  private readonly armLocks = new MutexMap<string>();
  private readonly workspaces = new Set<string>();
  /** Per workspace, how often track() ran: a pass that raced an arm must not drop the workspace. */
  private readonly arms = new Map<string, number>();
  private readonly pendingWakes = new Map<string, PendingWake[]>();
  private cancelTick: (() => void) | undefined;
  /** Per workspace, the timer of its earliest due run: it starts on time, the tick is a backstop. */
  private readonly dueTimers = new Map<string, { at: number; cancel: () => void }>();
  private disposed = false;

  constructor(private readonly deps: DurableWatchersDeps) {}

  private get clock(): HostClock {
    return this.deps.clock ?? nodeClock;
  }

  /**
   * Holds a watcher name from the stop of its old run until its new run's row is written, so two
   * arms of one name run one after the other and the second replaces the first. Dispose releases.
   */
  async arming(workspaceId: string, name: string): Promise<Disposable> {
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await new Promise<void>((acquired) => {
      void this.armLocks.withLock(`${workspaceId}\0${name}`, () => {
        acquired();
        return held;
      });
    });
    return { [Symbol.dispose]: release };
  }

  /** Waits for armed rows still being written, so a watcher armed just now is found by name. */
  async persisted(workspaceId: string): Promise<void> {
    await this.deps.persisted?.(workspaceId);
  }

  /** Whether the run's armed row was written: false when that write failed (a full disk). */
  async saved(workspaceId: string, processId: string): Promise<boolean> {
    return (await this.records(workspaceId)).some((row) => row.processId === processId);
  }

  private async records(workspaceId: string): Promise<DurableRecord[]> {
    await this.persisted(workspaceId);
    const rows = await this.deps.registry.listAll(workspaceId);
    return rows.filter((row): row is DurableRecord => row.durable != null);
  }

  /** The latest row of each watcher name; listAll sorts by createdAt. */
  private async latest(workspaceId: string): Promise<{
    latest: DurableRecord[];
    stale: DurableRecord[];
  }> {
    const byName = new Map<string, DurableRecord>();
    const stale: DurableRecord[] = [];
    for (const record of await this.records(workspaceId)) {
      const previous = byName.get(record.durable.name);
      if (previous != null) stale.push(previous);
      byName.set(record.durable.name, record);
    }
    return { latest: [...byName.values()], stale };
  }

  async list(workspaceId: string) {
    const { latest } = await this.latest(workspaceId);
    const watchers = latest.filter((record) => record.durable.ended == null);
    return watchers.map((record) => ({
      name: record.durable.name,
      taskId: toWatcherTaskId(record.durable.name),
      processId: record.processId,
      createdAt: record.createdAt,
      running: this.run(record)?.status === "running",
      ...(record.durable.expiresAt != null ? { expiresAt: record.durable.expiresAt } : {}),
      ...(record.durable.nextRunAt != null ? { nextRunAt: record.durable.nextRunAt } : {}),
    }));
  }

  /** Ends the watcher: its rows go first, so nothing starts it again, then its run is killed. */
  async stop(workspaceId: string, name: string): Promise<boolean> {
    return this.locks.withLock(workspaceId, async () => {
      const records = (await this.records(workspaceId)).filter((row) => row.durable.name === name);
      for (const record of records) await this.retire(record);
      await this.discardReplacedRuns(workspaceId, name);
      this.dropQueuedWakes(workspaceId, name);
      return records.length > 0;
    });
  }

  /**
   * Ends the watcher whose row names this run. The row, not the run's monitor, says so: the
   * monitor wake path drops a settled monitor while the row waits for the next run.
   */
  async stopRun(workspaceId: string, processId: string): Promise<string | null> {
    const records = await this.records(workspaceId);
    const record = records.find((row) => row.processId === processId && this.run(row) != null);
    if (record == null) return null;
    return (await this.stop(workspaceId, record.durable.name)) ? record.durable.name : null;
  }

  /** Runs a pass over every tracked workspace now and every 30 s until dispose. */
  async start(): Promise<void> {
    this.cancelTick?.();
    for (const workspaceId of this.workspaces) {
      await this.reconcile(workspaceId).catch((error: unknown) => {
        log.warn("[watchers] pass failed", { workspaceId, error });
      });
    }
    if (this.disposed) return;
    this.cancelTick = this.clock.setTimer(() => void this.start(), TICK_MS, { unref: true });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTick?.();
    for (const timer of this.dueTimers.values()) timer.cancel();
    this.dueTimers.clear();
  }

  /** A workspace that has watchers: its passes run on every tick. */
  track(workspaceId: string): void {
    this.workspaces.add(workspaceId);
    this.arms.set(workspaceId, (this.arms.get(workspaceId) ?? 0) + 1);
  }

  /** Runs a pass for a workspace with watchers whose processes or idle state changed. */
  poke(workspaceId: string): void {
    if (!this.workspaces.has(workspaceId)) return;
    void this.reconcile(workspaceId).catch((error: unknown) => {
      log.warn("[watchers] pass failed", { workspaceId, error });
    });
  }

  async reconcile(workspaceId: string): Promise<void> {
    if (this.disposed) return;
    await this.locks.withLock(workspaceId, () => this.pass(workspaceId));
  }

  private async pass(workspaceId: string): Promise<void> {
    const arms = this.arms.get(workspaceId);
    await this.settleAccepted(workspaceId);
    const { latest, stale } = await this.latest(workspaceId);
    for (const record of stale) await this.retire(record);
    if (!this.keepTracking(workspaceId, latest.length, arms)) return;
    const state = this.deps.workspaceState?.(workspaceId) ?? "active";
    if (state === "missing") return;
    await this.reconcileRecords(latest, state === "active");
    if (state === "active") {
      await this.deliverWakes(workspaceId);
      await this.settleAccepted(workspaceId);
    }
  }

  /**
   * False once a workspace has no watchers and no wake to deliver: ticks skip it. A watcher armed
   * since the pass read its rows (`arms` changed) keeps it, as that read can predate the new row.
   */
  private keepTracking(workspaceId: string, watcherCount: number, arms?: number): boolean {
    if (watcherCount === 0 && !this.pendingWakes.has(workspaceId)) {
      if (this.arms.get(workspaceId) !== arms) return true;
      this.workspaces.delete(workspaceId);
      this.arms.delete(workspaceId);
      return false;
    }
    this.workspaces.add(workspaceId);
    return true;
  }

  private async reconcileRecords(records: DurableRecord[], active: boolean): Promise<void> {
    for (const record of records) {
      if (await this.capped(record)) continue;
      if (record.durable.ended != null) {
        // An ended watcher's wake is owed since its last failure; a restart lost only this copy.
        // A capped run that outlived a crash may still run, and nothing else stops it.
        await this.killCrashOrphan(record);
        this.queueEndWake(record);
      } else {
        await this.reconcileOne(record, active);
      }
    }
  }

  /**
   * Whether the row's run here reached max_events. The monitor wake path drops its monitor once
   * the wake of its last match is accepted, whether or not the script still runs; until then that
   * wake is owed. The row says the watcher ended, so a restart before then never runs it again.
   */
  private async capped(record: DurableRecord): Promise<boolean> {
    const proc = await this.currentRun(record);
    if (proc?.eventLimitReached !== true) return false;
    if (proc.monitor == null) await this.retire(record);
    else if (record.durable.ended == null) {
      await this.deps.registry.updateDurable(
        record.ownerWorkspaceId,
        record.processId,
        record.createdAt,
        { ...record.durable, ended: { maxEvents: true } }
      );
    }
    return true;
  }

  private async reconcileOne(record: DurableRecord, active: boolean): Promise<void> {
    const now = this.clock.nowMs();
    if (isExpired(record.durable, now)) {
      await this.killCrashOrphan(record);
      await this.retire(record);
      return;
    }
    const proc = await this.currentRun(record);
    if (!runOver(proc)) return;
    if (active) await this.startNextRun(record, proc, now);
  }

  /** The row's run with its status refreshed (getProcess reads an exit since the last read). */
  private async currentRun(record: DurableRecord) {
    const run = this.run(record);
    return run != null ? await this.deps.processes.getProcess(run.id) : null;
  }

  private async startNextRun(
    record: DurableRecord,
    proc: FinishedRun | null,
    now: number
  ): Promise<void> {
    const { durable } = record;
    if (durable.nextRunAt != null) {
      const dueAt = Date.parse(durable.nextRunAt);
      if (dueAt <= now) await this.respawnAlone(record, proc);
      else this.scheduleDue(record.ownerWorkspaceId, dueAt);
      return;
    }
    if (proc == null || (proc.status === "killed" && proc.timedOut !== true)) {
      // Gone with a Xum restart or stopped by Xum (cleanup, archive): not the script's failure.
      // A run its own timeout killed settles like an exit: a check is read and scheduled.
      await this.respawnAlone(record, proc);
      return;
    }
    await this.settled(record, proc, now);
  }

  private async settled(record: DurableRecord, proc: FinishedRun, now: number): Promise<void> {
    const { durable } = record;
    if (durable.everySecs != null) {
      await this.checked(record, durable.everySecs, proc, now);
    } else {
      const healthy = now - Date.parse(record.createdAt) >= HEALTHY_RUN_MS;
      await this.failed(record, healthy ? 1 : durable.failures + 1, proc.exitCode);
    }
  }

  /**
   * Starts the next run unless the last one, gone with a Xum restart, may still live: a run Xum
   * cannot prove gone counts as a failure, so the next pass tries the kill again after the backoff.
   */
  private async respawnAlone(record: DurableRecord, proc: unknown): Promise<void> {
    const { failures } = record.durable;
    if (proc == null && !(await this.killCrashOrphan(record))) {
      await this.failed(record, failures + 1, undefined, true);
      return;
    }
    await this.respawn(record, failures);
  }

  /** A run exited on its own (or could not start): back off, or end after too many failures. */
  private async failed(
    record: DurableRecord,
    failures: number,
    exitCode?: number,
    previousRunUnproven?: true
  ): Promise<void> {
    if (failures >= WATCHER_MAX_FAILURES) {
      const ended = {
        ...(exitCode != null ? { exitCode } : {}),
        ...(previousRunUnproven ? { previousRunUnproven } : {}),
      };
      const durable = { ...record.durable, failures, ended };
      await this.deps.registry.updateDurable(
        record.ownerWorkspaceId,
        record.processId,
        record.createdAt,
        durable
      );
      this.queueEndWake({ ...record, durable });
      return;
    }
    const dueAt = this.clock.nowMs() + backoffMs(failures);
    await this.deps.registry.updateDurable(
      record.ownerWorkspaceId,
      record.processId,
      record.createdAt,
      { ...record.durable, failures, nextRunAt: new Date(dueAt).toISOString() }
    );
    this.scheduleDue(record.ownerWorkspaceId, dueAt);
  }

  /** Runs a pass at `dueAt` unless one is already set for an earlier time. */
  private scheduleDue(workspaceId: string, dueAt: number): void {
    const current = this.dueTimers.get(workspaceId);
    if (this.disposed || !Number.isFinite(dueAt) || (current != null && current.at <= dueAt)) {
      return;
    }
    current?.cancel();
    const timer = {
      at: dueAt,
      cancel: this.clock.setTimer(
        () => {
          if (this.dueTimers.get(workspaceId) === timer) this.dueTimers.delete(workspaceId);
          this.reconcile(workspaceId).catch((error: unknown) => {
            log.warn("[watchers] pass failed", { workspaceId, error });
          });
        },
        // A longer delay fires at once; the pass it runs finds the run not yet due and waits again.
        Math.min(Math.max(0, dueAt - this.clock.nowMs()), MAX_TIMER_DELAY_MS),
        { unref: true }
      ),
    };
    this.dueTimers.set(workspaceId, timer);
  }

  /**
   * A check run settled: wake when its matched lines differ from the last reported ones, then
   * wait. lastDigest moves only when the wake is accepted, so a restart before that finds the
   * change again at the next run.
   */
  private async checked(
    record: DurableRecord,
    everySecs: number,
    proc: FinishedRun,
    now: number
  ): Promise<void> {
    const lines = await matchedLines(record, proc);
    const digest =
      lines === "too-large" ? lines : createHash("sha256").update(lines.join("\n")).digest("hex");
    const matched = lines === "too-large" || lines.length > 0;
    const changed = matched && digest !== record.durable.lastDigest;
    if (changed) {
      this.queueWake(record, proc.exitCode, {
        text: checkWakeText(record, lines),
        digest,
        settle: () => this.recordReported(record.ownerWorkspaceId, record.durable.name, digest),
      });
    } else {
      // The latest result owes nothing: an older one's wake would name output deleted below and
      // report a digest that is no longer the current one.
      this.dropQueuedWakes(record.ownerWorkspaceId, record.durable.name);
    }
    const anchor = Date.parse(record.durable.scheduledAt ?? record.createdAt);
    const nextRunAt = advanceAnchoredDeadline(Math.min(anchor, now), everySecs * 1000, now);
    const { previousRun, ...spec } = record.durable;
    // Each run is a new output directory; the wake reads this one, so only older ones go.
    if (previousRun != null) {
      await this.deps.processes.removeSettledOutput(previousRun.processId, previousRun.outputDir);
    }
    await this.deps.registry.updateDurable(
      record.ownerWorkspaceId,
      record.processId,
      record.createdAt,
      {
        ...spec,
        // No match owes no wake: a later return of the same lines is a change again.
        ...(matched ? {} : { lastDigest: digest }),
        nextRunAt: new Date(nextRunAt).toISOString(),
      }
    );
    this.scheduleDue(record.ownerWorkspaceId, nextRunAt);
  }

  /** The accepted check wake's digest goes on the watcher's latest row. */
  private async recordReported(workspaceId: string, name: string, digest: string): Promise<void> {
    const record = (await this.latest(workspaceId)).latest.find((row) => row.durable.name === name);
    if (record == null) return;
    await this.deps.registry.updateDurable(workspaceId, record.processId, record.createdAt, {
      ...record.durable,
      lastDigest: digest,
    });
  }

  private async respawn(record: DurableRecord, failures: number): Promise<void> {
    const { nextRunAt, outputDir: _outputDir, spawned: _spawned, ...spec } = record.durable;
    const durable: DurableWatcherSpec = {
      ...spec,
      failures,
      ...(nextRunAt != null ? { scheduledAt: nextRunAt } : {}),
      ...(record.durable.outputDir != null
        ? { previousRun: { processId: record.processId, outputDir: record.durable.outputDir } }
        : {}),
    };
    const launched =
      this.deps.launch != null
        ? await this.deps.launch(record, durable, () => !this.disposed)
        : { ok: false as const, error: "no launcher" };
    if (launched.ok) {
      await this.deps.registry.remove(record.ownerWorkspaceId, record.processId, record.createdAt);
      return;
    }
    log.warn("[watchers] run did not start", { name: durable.name, error: launched.error });
    // Refused while Xum seals the workspace's processes: try again at the next pass.
    if (launched.refused !== true) await this.failed(record, failures + 1);
  }

  /** The ended watcher's row goes once the wake that says so is accepted. */
  private queueEndWake(record: DurableRecord): void {
    const { durable } = record;
    const exitCode = durable.ended?.exitCode;
    this.queueWake(record, exitCode, {
      text: [endedText(durable), endedNextStep(record)],
      settle: () =>
        this.deps.registry.remove(record.ownerWorkspaceId, record.processId, record.createdAt),
    });
  }

  /** A wake this class owns (a check's change, a watcher's end); the run's output is not copied. */
  private queueWake(
    record: DurableRecord,
    exitCode: number | undefined,
    wake: { text: string[]; digest?: string; settle: () => Promise<void> }
  ): void {
    const { durable } = record;
    const lines = [...wake.text, ...(durable.note != null ? [`Note: ${durable.note}`] : [])];
    const muxMetadata: Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }> = {
      type: "bash-monitor-wake",
      records: [
        {
          processId: record.processId,
          wakeUpdatedAt: new Date(this.clock.nowMs()).toISOString(),
          kind: "match",
          displayName: durable.name,
          filter: record.filter,
          filterExclude: record.filterExclude,
          terminal: { status: "exited", ...(exitCode != null ? { exitCode } : {}) },
        },
      ],
    };
    // One owed wake per watcher; a newer check result replaces one that is not yet sent, even an
    // identical one, so the wake names the newest run (older runs' output is deleted).
    const pending = (this.pendingWakes.get(record.ownerWorkspaceId) ?? []).filter(
      (owed) => owed.name !== durable.name || owed.state !== "queued"
    );
    if (pending.some((owed) => owed.name === durable.name && owed.digest === wake.digest)) return;
    pending.push({
      name: durable.name,
      digest: wake.digest,
      prompt: lines.join("\n\n"),
      muxMetadata,
      context: durable.context,
      state: "queued",
      settle: wake.settle,
    });
    this.pendingWakes.set(record.ownerWorkspaceId, pending);
  }

  /** One wake at a time; it stays owed until the send accepts it. */
  private async deliverWakes(workspaceId: string): Promise<void> {
    const pending = this.pendingWakes.get(workspaceId) ?? [];
    const wake = pending.find((candidate) => candidate.state === "queued");
    if (wake == null || this.deps.deliverWake == null) return;
    if (pending.some((candidate) => candidate.state === "in-flight")) return;
    wake.state = "in-flight";
    let outcome: BashMonitorWakeDispatchOutcome | undefined;
    try {
      outcome = await this.deps.deliverWake({
        ownerWorkspaceId: workspaceId,
        prompt: wake.prompt,
        muxMetadata: wake.muxMetadata,
        context: wake.context,
        cancelSignal: new AbortController().signal,
        onAccepted: () => {
          wake.state = "accepted";
          return Promise.resolve();
        },
        onDeferred: () => {
          if (wake.state === "in-flight") wake.state = "queued";
          return Promise.resolve();
        },
      });
    } finally {
      // A send that ends (or throws) without dispatching leaves the wake owed for the next pass.
      if (outcome !== "in-flight" && wake.state === "in-flight") wake.state = "queued";
    }
  }

  private async settleAccepted(workspaceId: string): Promise<void> {
    const pending = this.pendingWakes.get(workspaceId) ?? [];
    for (const wake of pending) if (wake.state === "accepted") await wake.settle();
    this.setPendingWakes(
      workspaceId,
      pending.filter((wake) => wake.state !== "accepted")
    );
  }

  private dropQueuedWakes(workspaceId: string, name: string): void {
    const pending = this.pendingWakes.get(workspaceId) ?? [];
    this.setPendingWakes(
      workspaceId,
      pending.filter((wake) => wake.name !== name || wake.state !== "queued")
    );
  }

  private setPendingWakes(workspaceId: string, pending: PendingWake[]): void {
    if (pending.length > 0) this.pendingWakes.set(workspaceId, pending);
    else this.pendingWakes.delete(workspaceId);
  }

  /** The row's process in this manager; process IDs start over after a restart. */
  private run(record: DurableRecord) {
    const proc = this.deps.processes.peekProcess(record.processId);
    if (proc?.workspaceId !== record.ownerWorkspaceId) return null;
    return record.durable.outputDir == null || proc.outputDir === record.durable.outputDir
      ? proc
      : null;
  }

  /**
   * A run gone with a Xum restart may survive as a crash orphan beside the next run. False when
   * the kill cannot prove it gone ("unknown"). A row without the spawned process (an older
   * build's) names nothing to signal or wait for.
   */
  private async killCrashOrphan(record: DurableRecord): Promise<boolean> {
    const { outputDir, spawned } = record.durable;
    if (this.run(record) != null || outputDir == null || spawned == null) return true;
    return (
      (await this.deps.processes.killOrphanRecord(record.processId, outputDir, spawned)) !==
      "unknown"
    );
  }

  /**
   * A replaced run's match may still owe a wake, and no row names that run any more: its
   * watcher's stop withdraws the wakes of every run of that name.
   */
  private async discardReplacedRuns(workspaceId: string, name: string): Promise<void> {
    for (const proc of await this.deps.processes.list(workspaceId)) {
      if (proc.monitor?.armMetadata.durable?.name === name) {
        await this.deps.processes.terminate(proc.id, { monitorDisposition: "discard" });
      }
    }
  }

  private async retire(record: DurableRecord): Promise<void> {
    await this.deps.registry.remove(record.ownerWorkspaceId, record.processId, record.createdAt);
    // An exited run's match may still owe a wake: a discarding terminate withdraws it too.
    if (this.run(record) != null) {
      await this.deps.processes.terminate(record.processId, { monitorDisposition: "discard" });
    }
  }
}
