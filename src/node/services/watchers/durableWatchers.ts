import type { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import type {
  BashMonitorRegistryRecord,
  BashMonitorRegistryStore,
  DurableWatcherSpec,
} from "@/node/services/bashMonitorRegistryStore";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";

export interface DurableWatchersDeps {
  registry: Pick<BashMonitorRegistryStore, "listAll" | "remove">;
  processes: Pick<BackgroundProcessManager, "peekProcess" | "terminate">;
  /** Resolves once the monitor rows armed so far are written (BashMonitorPersistence). */
  persisted?(workspaceId: string): Promise<void>;
}

type DurableRecord = BashMonitorRegistryRecord & { durable: DurableWatcherSpec };

export function toWatcherTaskId(name: string): string {
  return `watch:${name}`;
}

export function fromWatcherTaskId(taskId: string): string | null {
  if (!taskId.startsWith("watch:")) return null;
  const name = taskId.slice("watch:".length);
  return name.length > 0 ? name : null;
}

/**
 * Durable watchers are bash monitors whose registry row carries a DurableWatcherSpec. Their rows
 * belong to this class: it lists them by name and ends them. Assumes one Xum process per XUM_ROOT
 * runs watchers.
 */
export class DurableWatchers {
  private readonly armLocks = new MutexMap<string>();

  constructor(protected readonly deps: DurableWatchersDeps) {}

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

  protected async records(workspaceId: string): Promise<DurableRecord[]> {
    await this.persisted(workspaceId);
    const rows = await this.deps.registry.listAll(workspaceId);
    return rows.filter((row): row is DurableRecord => row.durable != null);
  }

  /** One row per watcher name: its latest run. */
  async list(workspaceId: string) {
    const latest = new Map<string, DurableRecord>();
    // listAll sorts by createdAt, so the last row of a name is its latest run.
    for (const record of await this.records(workspaceId)) latest.set(record.durable.name, record);
    return [...latest.values()].map((record) => ({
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
    const records = (await this.records(workspaceId)).filter((row) => row.durable.name === name);
    for (const record of records) await this.retire(record);
    return records.length > 0;
  }

  /** The row's process in this manager; process IDs start over after a restart. */
  protected run(record: DurableRecord) {
    const proc = this.deps.processes.peekProcess(record.processId);
    if (proc?.workspaceId !== record.ownerWorkspaceId) return null;
    return record.durable.outputDir == null || proc.outputDir === record.durable.outputDir
      ? proc
      : null;
  }

  protected async retire(record: DurableRecord): Promise<void> {
    await this.deps.registry.remove(record.ownerWorkspaceId, record.processId, record.createdAt);
    // An exited run's match may still owe a wake: a discarding terminate withdraws it too.
    if (this.run(record) != null) {
      await this.deps.processes.terminate(record.processId, { monitorDisposition: "discard" });
    }
  }
}
