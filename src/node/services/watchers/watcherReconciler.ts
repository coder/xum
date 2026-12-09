import type {
  BackgroundProcess,
  BackgroundProcessManager,
} from "@/node/services/backgroundProcessManager";
import { log } from "@/node/services/log";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { clockOf, type HostClock } from "@/node/utils/hostClock";

import type { WatcherLaunchResult } from "./watcherLauncher";
import {
  INTERRUPTED_RETRY_MS,
  WATCHER_MAX_FAILURES,
  applyStatusPatch,
  interruptedByXum,
  isRunning,
  iso,
  keptAliveHealthy,
  nextRunDelaySecs,
  type WatcherEndCause,
} from "./watcherRunPolicy";
import type { WatcherArmInput, WatcherRecord, WatcherStatus, WatcherStore } from "./watcherStore";

export interface WatcherReconcilerDeps {
  store: WatcherStore;
  launcher: {
    launch(
      workspaceId: string,
      record: WatcherRecord,
      generation: number
    ): Promise<WatcherLaunchResult>;
  };
  processes: Pick<BackgroundProcessManager, "getProcess" | "terminate" | "killOrphanRecord">;
  clock?: HostClock;
}

/**
 * Keeps the processes of every workspace's durable watchers in line with watchers.json. The
 * records are the wanted state; a pass compares them with the processes and starts, kills or
 * ends watchers.
 */
export class WatcherReconciler {
  private readonly locks = new MutexMap<string>();

  constructor(private readonly deps: WatcherReconcilerDeps) {}

  private now(): number {
    return clockOf(this.deps).nowMs();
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
        input.script
      );
      // The replaced watcher's process belongs to the old spec: stop it, the pass starts anew.
      if (saved.replaced?.status.run != null) await this.stopRun(workspaceId, saved.replaced);
      return saved.record;
    });
    await this.reconcile(workspaceId);
    return (await this.find(workspaceId, record.name)) ?? record;
  }

  /** One pass for one workspace. Safe at any time, any number of times. */
  async reconcile(workspaceId: string): Promise<void> {
    await this.locks.withLock(workspaceId, async () => {
      const file = await this.deps.store.read(workspaceId);
      for (const record of file.watchers) {
        await this.reconcileOne(workspaceId, record);
      }
    });
  }

  private async reconcileOne(workspaceId: string, record: WatcherRecord): Promise<void> {
    const now = this.now();
    if (await this.settleRun(workspaceId, record, now)) return;
    if (Date.parse(record.status.nextRunAt) > now) return;
    await this.launch(workspaceId, record, now);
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
    if (isRunning(proc)) return true;
    if (proc != null) {
      await this.afterExit(workspaceId, record, proc, now);
      return true;
    }
    // Started by an earlier Xum process: a restart, not a failed run. While it may still be up,
    // keep it (a later pass retries) rather than start a second run beside it.
    return !(await this.stopRun(workspaceId, record));
  }

  private async launch(workspaceId: string, record: WatcherRecord, now: number): Promise<void> {
    const generation = record.status.generation + 1;
    await this.patchStatus(workspaceId, record.name, () => ({ generation }));
    const launched = await this.deps.launcher.launch(workspaceId, record, generation);
    if (!launched.ok) {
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
    await this.patchStatus(workspaceId, record.name, () => ({ run: undefined }));
    const healthy = keptAliveHealthy(record.spec, upMs);
    await this.afterRun(
      workspaceId,
      healthy ? { ...record, status: { ...record.status, failures: 0 } } : record,
      proc.exitCode ?? -1,
      now
    );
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
      await this.end(workspaceId, record, "failed");
      return;
    }
    if (ok && record.spec.everySecs == null) {
      await this.end(workspaceId, record, "exited");
      return;
    }
    const delaySecs = nextRunDelaySecs(record.spec, ok, failures);
    await this.patchStatus(workspaceId, record.name, () => ({
      failures,
      lastExit: { code: exitCode, at: iso(now) },
      nextRunAt: iso(now + delaySecs * 1000),
    }));
  }

  /** Every end goes through here: kill the process, delete the record and its script. */
  private async end(
    workspaceId: string,
    record: WatcherRecord,
    cause: WatcherEndCause
  ): Promise<void> {
    if (record.status.run != null) await this.killRun(workspaceId, record.status.run);
    await this.deps.store.update(workspaceId, (file) => {
      file.watchers = file.watchers.filter((watcher) => watcher.name !== record.name);
    });
    await this.deps.store.removeScript(workspaceId, record.spec);
    log.info("[watchers] ended", { workspaceId, watcher: record.name, cause });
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
}
