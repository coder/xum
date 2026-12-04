import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { getErrorMessage } from "@/common/utils/errors";
import type { Config } from "@/node/config";
import { log } from "@/node/services/log";
import { ensurePrivateDir } from "@/node/utils/fs";
import { resolveWorkerScriptPath } from "@/node/utils/workerScriptPath";
import type {
  HistoryIndexRequests,
  HistoryIndexTask,
  HistoryIndexWorkerRequest,
  HistoryIndexWorkerResponse,
} from "./historyIndexProtocol";
import { allScopeEntries, projectScopeOf } from "./historyIndexScope";
import type { HistoryIndexLimits, ScopeEntry } from "./historyIndexStore";

// A query catches its scope up for at most this long, then answers from what is indexed and
// reports the rest as pending coverage.
export const HISTORY_INDEX_QUERY_BUDGET_MS = 3_000;
// Background catch-up runs in slices this long, so queries queue behind at most one slice.
export const HISTORY_INDEX_BACKGROUND_SLICE_MS = 3_000;
// At dispose (app quit) the worker gets this long to finish its queue and close the database,
// then it is terminated: SQLite rolls back the cut-off catch-up, which the next one redoes.
export const HISTORY_INDEX_SHUTDOWN_GRACE_MS = 1_000;

type Request<T extends HistoryIndexTask> = HistoryIndexRequests[T]["request"];
type Response<T extends HistoryIndexTask> = HistoryIndexRequests[T]["response"];
type QueryTask = "search" | "listSessions" | "read";
type QueryParams<T extends QueryTask> = Request<T>["params"];

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Main-thread facade of the project history index (historyIndexStore.ts). It resolves which
 * workspaces a caller may read from config, and sends every catch-up and query to the worker
 * that owns the database. Freshness is pull-based: each query catches its own scope up first.
 * Push hints (a stream end, a removal) and a startup backfill only keep the index warm, and
 * run only while `isEnabled` (the tool's experiment gate) holds.
 */
export class HistoryIndexService {
  private worker: Worker | null = null;
  private started: Promise<void> | null = null;
  private nextMessageId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly dirty = new Set<string>();
  private draining: Promise<void> | null = null;
  private backfill: Promise<void> | null = null;
  private maintenance: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly config: Pick<Config, "rootDir" | "sessionsDir" | "loadConfigOrDefault">,
    private readonly isEnabled: () => boolean,
    // limits: the index's size cap (HISTORY_INDEX_MAX_BYTES unless a test passes small ones).
    private readonly options: { shutdownGraceMs?: number; limits?: HistoryIndexLimits } = {}
  ) {}

  private get dbPath(): string {
    return path.join(this.config.rootDir, "index", "history.sqlite");
  }

  private allEntries(): ScopeEntry[] {
    return allScopeEntries(this.config.loadConfigOrDefault().projects, this.config.sessionsDir);
  }

  /** The workspaces `callerWorkspaceId` may search: its project's, or null outside a project. */
  projectScope(callerWorkspaceId: string): ScopeEntry[] | null {
    return projectScopeOf(this.allEntries(), callerWorkspaceId);
  }

  search(scope: ScopeEntry[], params: QueryParams<"search">): Promise<Response<"search">> {
    return this.query("search", scope, params);
  }

  listSessions(
    scope: ScopeEntry[],
    params: QueryParams<"listSessions">
  ): Promise<Response<"listSessions">> {
    return this.query("listSessions", scope, params);
  }

  read(scope: ScopeEntry[], params: QueryParams<"read">): Promise<Response<"read">> {
    return this.query("read", scope, params);
  }

  /** A query catches its own scope up first (pull-based freshness), within the query budget. */
  private query<T extends QueryTask>(
    task: T,
    scope: ScopeEntry[],
    params: QueryParams<T>
  ): Promise<Response<T>> {
    this.ensureBackfill();
    const request = { scope, budgetMs: HISTORY_INDEX_QUERY_BUDGET_MS, params };
    return this.dispatch(task, request as Request<T>).then((response) => {
      this.continueEviction(response.evicting);
      return response;
    });
  }

  /**
   * Catch-up slices that also run the size cap's eviction, until it reports no work left. A
   * slice gives eviction a bounded share of its time, so a catch-up that spent its budget on
   * indexing (or a backfill or drain that stopped) can leave eviction unfinished; this keeps
   * the index from staying over budget until some later write. Each slice is one worker
   * request, so queries queue behind at most one of them.
   */
  private continueEviction(evicting: boolean): void {
    if (!evicting || this.disposed || this.maintenance != null) return;
    this.maintenance = this.runEviction().finally(() => {
      this.maintenance = null;
    });
  }

  private async runEviction(): Promise<void> {
    try {
      let evicting = true;
      while (evicting && !this.disposed) {
        // No scope: the slice indexes nothing and spends its time on eviction.
        ({ evicting } = await this.dispatch("catchUp", {
          scope: [],
          budgetMs: HISTORY_INDEX_BACKGROUND_SLICE_MS,
        }));
      }
    } catch (error) {
      if (!this.disposed)
        log.warn("[HistoryIndex] Background eviction stopped", { error: getErrorMessage(error) });
    }
  }

  /** Push hint after a transcript write (stream end): catch that session up in the background. */
  noteHistoryChanged(workspaceId: string): void {
    if (this.disposed || !this.isEnabled()) return;
    this.dirty.add(workspaceId);
    this.kickDrain();
  }

  /** One drain at a time; a hint that lands while it finishes starts the next one. */
  private kickDrain(): void {
    if (this.draining != null || this.dirty.size === 0 || this.disposed) return;
    this.draining = this.drainDirty().finally(() => {
      this.draining = null;
      this.kickDrain();
    });
  }

  /** Push hint after a workspace was removed: drop its rows now rather than at the next sweep. */
  noteWorkspaceRemoved(workspaceId: string): void {
    this.dirty.delete(workspaceId);
    // Without a worker there is nothing to drop now; the next backfill's retain sweep drops it.
    if (this.disposed || this.worker == null) return;
    this.dispatch("remove", { workspaceIds: [workspaceId] }).catch((error: unknown) => {
      log.warn("[HistoryIndex] Removing a workspace's rows failed", {
        workspaceId,
        error: getErrorMessage(error),
      });
    });
  }

  /** Startup: index every workspace newest first, when the tool is enabled. */
  startBackfill(): void {
    if (this.isEnabled()) this.ensureBackfill();
  }

  private ensureBackfill(): void {
    if (this.disposed) return;
    this.backfill ??= this.runBackfill();
  }

  private async runBackfill(): Promise<void> {
    try {
      const entries = this.allEntries();
      await this.dispatch("retain", { workspaceIds: entries.map((entry) => entry.workspaceId) });
      let indexed = -1;
      while (!this.disposed) {
        const { coverage, evicting } = await this.dispatch("catchUp", {
          scope: entries,
          budgetMs: HISTORY_INDEX_BACKGROUND_SLICE_MS,
        });
        this.continueEviction(evicting);
        // Stop when done, or when a slice made no progress (a session that keeps failing).
        if (coverage.pending === 0 || coverage.indexed <= indexed) break;
        indexed = coverage.indexed;
      }
    } catch (error) {
      // dispose() fails the slice it cut off; that is the quit, not a fault.
      if (!this.disposed)
        log.warn("[HistoryIndex] Background backfill stopped", { error: getErrorMessage(error) });
    }
  }

  private async drainDirty(): Promise<void> {
    try {
      while (this.dirty.size > 0 && !this.disposed) {
        const ids = new Set(this.dirty);
        this.dirty.clear();
        const scope = this.allEntries().filter((entry) => ids.has(entry.workspaceId));
        if (scope.length === 0) continue;
        const { evicting } = await this.dispatch("catchUp", {
          scope,
          budgetMs: HISTORY_INDEX_BACKGROUND_SLICE_MS,
        });
        this.continueEviction(evicting);
      }
    } catch (error) {
      if (!this.disposed)
        log.warn("[HistoryIndex] Background catch-up failed", { error: getErrorMessage(error) });
    }
  }

  private ensureWorker(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("history index service is disposed"));
    this.started ??= this.startWorker().catch((error: unknown) => {
      this.started = null;
      throw error;
    });
    return this.started;
  }

  private async startWorker(): Promise<void> {
    await ensurePrivateDir(path.dirname(this.dbPath));
    const worker = new Worker(resolveWorkerScriptPath(__filename, "historyIndexWorker"));
    worker.unref();
    worker.on("message", (response: HistoryIndexWorkerResponse) => this.settle(response));
    worker.on("error", (error: unknown) => {
      this.onWorkerGone(worker, error instanceof Error ? error : new Error(getErrorMessage(error)));
    });
    worker.on("exit", (code) => {
      this.onWorkerGone(worker, new Error(`history index worker exited with code ${code}`));
    });
    this.worker = worker;
    try {
      await this.post(worker, "init", { dbPath: this.dbPath, limits: this.options.limits });
    } catch (error) {
      // A failed open (a lock another backend held, a file it could not open) is not kept: the
      // worker goes, so the next request starts a fresh one and opens the index again.
      this.onWorkerGone(worker, error instanceof Error ? error : new Error(getErrorMessage(error)));
      await worker.terminate();
      throw error;
    }
  }

  /** A crashed worker fails its pending requests; the next request starts a fresh one. */
  private onWorkerGone(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.started = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (!this.disposed) log.warn("[HistoryIndex] Worker stopped", { error: error.message });
  }

  private settle(response: HistoryIndexWorkerResponse): void {
    const pending = this.pending.get(response.messageId);
    if (pending == null) return;
    this.pending.delete(response.messageId);
    if ("error" in response) {
      const error = new Error(response.error.message);
      error.stack = response.error.stack;
      pending.reject(error);
    } else pending.resolve(response.result);
  }

  private post<T extends HistoryIndexTask>(
    worker: Worker,
    task: T,
    data: Request<T>
  ): Promise<Response<T>> {
    const request: HistoryIndexWorkerRequest<T> = { messageId: this.nextMessageId++, task, data };
    return new Promise<Response<T>>((resolve, reject) => {
      this.pending.set(request.messageId, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage(request);
    });
  }

  /**
   * Posts at once when a worker exists, so requests reach it in call order (a removal hint
   * followed by dispose() must not let the shutdown overtake the removal). The worker queues
   * anything posted before its init finishes behind init.
   */
  private dispatch<T extends HistoryIndexTask>(task: T, data: Request<T>): Promise<Response<T>> {
    const worker = this.worker;
    if (worker != null) return this.post(worker, task, data);
    return this.ensureWorker().then(() => {
      if (this.worker == null) throw new Error("history index worker is unavailable");
      return this.post(this.worker, task, data);
    });
  }

  /**
   * Asks the worker to close the database after the requests already queued, gives it the
   * shutdown grace to answer (a running slice can take seconds, and a quit must not wait for
   * it), then terminates it.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // A worker still starting is disposed like a running one.
    await this.started?.catch(() => undefined);
    const worker = this.worker;
    if (worker == null) return;
    const closed = this.post(worker, "shutdown", {}).then(
      () => true,
      () => false
    );
    const inTime = await settlesWithin(
      closed,
      this.options.shutdownGraceMs ?? HISTORY_INDEX_SHUTDOWN_GRACE_MS
    );
    // Fails the requests the worker did not answer, and sends later ones to ensureWorker, which
    // refuses them.
    this.onWorkerGone(worker, new Error("history index service is disposed"));
    const terminated = worker.terminate();
    if (inTime) {
      await terminated;
      return;
    }
    // terminate() stops a busy thread at its next return to JavaScript, and SQLite rolls back
    // the open transaction. It is not awaited: one long native call (a SQLite statement) holds
    // the thread until it returns, and a quit must not wait for that.
    terminated.catch((error: unknown) => {
      log.debug("[HistoryIndex] Worker terminate failed", { error: getErrorMessage(error) });
    });
  }
}

/** Whether `done` resolved true within `graceMs`. */
async function settlesWithin(done: Promise<boolean>, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
  });
  try {
    return await Promise.race([done, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
