import { performance } from "node:perf_hooks";
import type { SqliteDatabase } from "./sqliteDriver";

/**
 * The size cap of the history index (HISTORY_INDEX_MAX_BYTES). When the index's live pages pass
 * the budget, a time horizon moves forward so that dropping every part older than it brings the
 * index to about EVICTION_TARGET of the budget. The horizon is stored and only moves forward:
 * catch-up never inserts a part older than it (nor one without a time), so a rewritten
 * chat.jsonl does not bring dropped rows back, and watermarks stay, so dropped sessions are not
 * read again.
 *
 * The work after a move (deleting the rows below it, merging FTS5's delete markers away, freeing
 * pages) runs in small steps, a slice of them after each catch-up, so it never holds the worker
 * for long. A persisted `evicting` flag carries it across slices and restarts, and the size is
 * measured again only once that work is done: before the merges, the delete markers still hold
 * pages, and measuring then would move the horizon too far.
 */

// Eviction aims here, below the budget, so the index does not evict again after a few writes.
export const HISTORY_INDEX_EVICTION_TARGET = 0.8;
// Eviction work after one catch-up runs at most this long (one step at least, even past the
// catch-up's deadline, so that it always makes progress).
export const HISTORY_INDEX_EVICTION_SLICE_MS = 500;
// One step's work: rows per delete transaction, FTS5 leaf pages per merge, pages per vacuum.
const DELETE_CHUNK_ROWS = 2_000;
const MERGE_PAGES = 1_000;
const VACUUM_PAGES = 4_096;

const HORIZON_KEY = "horizon_ts";
const EVICTING_KEY = "evicting";

export interface HistoryIndexSize {
  /** Bytes of pages that hold data: (page_count - freelist_count) * page_size. */
  liveBytes: number;
  /** Parts older than this (ms) are not indexed; null until the first eviction. */
  horizonTs: number | null;
  /** Rows below the horizon, FTS5 delete markers or free pages are still being dropped. */
  evicting: boolean;
}

interface EvictionDeps {
  db: SqliteDatabase;
  maxBytes: number;
  /** HISTORY_INDEX_EVICTION_SLICE_MS unless a test passes a shorter one. */
  sliceMs?: number;
  transaction: (fn: () => void) => void;
  /** Recounts these sessions' aggregates after their rows were deleted. */
  refreshSessions: (workspaceIds: readonly string[]) => void;
}

export class HistoryIndexEviction {
  private horizonTs: number | null;
  private evicting: boolean;
  // Databases created before auto_vacuum was set (unreleased builds) cannot free pages.
  private readonly canVacuum: boolean;

  constructor(private readonly deps: EvictionDeps) {
    this.horizonTs = null;
    this.evicting = false;
    this.refresh();
    // 2 is INCREMENTAL.
    this.canVacuum = this.pragma("auto_vacuum") === 2;
  }

  /**
   * Reads the stored horizon and evicting flag. Another backend on the same XUM_ROOT (a second
   * connection) can move them at any time, so the store calls this at the start of each
   * catch-up and inside each session's write transaction, before it admits a row.
   */
  refresh(): void {
    const meta = new Map(
      this.deps.db
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((row) => [String(row.key), Number(row.value)])
    );
    this.horizonTs = meta.get(HORIZON_KEY) ?? null;
    this.evicting = meta.get(EVICTING_KEY) === 1;
  }

  get horizon(): number | null {
    return this.horizonTs;
  }

  /** Whether eviction work is left that a later slice must finish. */
  get unfinished(): boolean {
    return this.evicting;
  }

  /** Whether a part at `ts` may be indexed: once a horizon exists, only a timed part at or past it. */
  admits(ts: number | null): boolean {
    return this.horizonTs == null || (ts != null && ts >= this.horizonTs);
  }

  size(): HistoryIndexSize {
    this.refresh();
    return { liveBytes: this.liveBytes(), horizonTs: this.horizonTs, evicting: this.evicting };
  }

  /**
   * Runs eviction steps until there is nothing to do, the slice ends or `deadline` passes.
   * Work left over shows as `unfinished`: the caller schedules more slices until it clears.
   */
  enforce(deadline: number): void {
    this.refresh();
    const sliceMs = this.deps.sliceMs ?? HISTORY_INDEX_EVICTION_SLICE_MS;
    const stop = Math.min(deadline, performance.now() + sliceMs);
    while (this.step() && performance.now() < stop);
  }

  /** One bounded unit of work; false when the index is within budget and nothing is pending. */
  private step(): boolean {
    if (!this.evicting) return this.moveHorizon();
    if (this.deleteChunk() || this.mergeStep() || this.vacuumStep()) return true;
    this.persistFinished();
    // A complete checkpoint truncates the file to the vacuumed size; PASSIVE never waits for
    // another connection's readers (the next checkpoint truncates it then).
    this.deps.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    return true;
  }

  /**
   * Over budget: moves the horizon past the oldest rows whose share of all rows is the share of
   * live bytes to drop. Rows stand in for bytes (the FTS index and the ts index grow with rows
   * too), and a short estimate is corrected by the next measurement. Ordered by ts, rows without
   * a time come first, so they go first.
   */
  private moveHorizon(): boolean {
    const liveBytes = this.liveBytes();
    if (liveBytes <= this.deps.maxBytes) return false;
    const rows = Number(this.deps.db.prepare("SELECT count(*) AS n FROM events").get()?.n ?? 0);
    if (rows === 0) return false;
    const share = 1 - (HISTORY_INDEX_EVICTION_TARGET * this.deps.maxBytes) / liveBytes;
    const evict = Math.min(rows, Math.max(1, Math.ceil(rows * share)));
    // The newest row to drop; the horizon sits just past it.
    const last = this.deps.db
      .prepare("SELECT ts FROM events ORDER BY ts LIMIT 1 OFFSET ?")
      .get(evict - 1)?.ts;
    this.persistHorizon(Number(last ?? 0) + 1);
    return true;
  }

  /**
   * Stores a new horizon and starts eviction. The stored horizon only moves forward (`max`), even
   * past a stale one this connection holds; the state is read back in the same transaction.
   */
  private persistHorizon(horizonTs: number): void {
    this.deps.transaction(() => {
      this.deps.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES (?, ?), (?, 1) " +
            "ON CONFLICT (key) DO UPDATE SET value = " +
            "CASE WHEN key = ? THEN max(value, excluded.value) ELSE excluded.value END"
        )
        .run(HORIZON_KEY, horizonTs, EVICTING_KEY, HORIZON_KEY);
      this.refresh();
    });
  }

  /**
   * Ends eviction, unless rows below the stored horizon remain: another backend may have moved
   * it since this one deleted its last chunk.
   */
  private persistFinished(): void {
    this.deps.transaction(() => {
      this.deps.db
        .prepare(
          "UPDATE meta SET value = 0 WHERE key = ? AND NOT EXISTS (SELECT 1 FROM events " +
            "WHERE ts IS NULL OR ts < (SELECT value FROM meta WHERE key = ?))"
        )
        .run(EVICTING_KEY, HORIZON_KEY);
      this.refresh();
    });
  }

  /** Deletes up to DELETE_CHUNK_ROWS rows below the horizon (the FTS delete trigger follows). */
  private deleteChunk(): boolean {
    let deleted = false;
    // Select inside the write transaction: another backend can rebuild a session between a
    // select and a later write, and since rowids are reused, a selected id could then name a
    // newer row above the horizon, whose watermark would keep it from coming back.
    this.deps.transaction(() => {
      const rows = this.deps.db
        .prepare("SELECT id, ws_id FROM events WHERE ts IS NULL OR ts < ? LIMIT ?")
        .all(this.horizonTs ?? 0, DELETE_CHUNK_ROWS);
      if (rows.length === 0) return;
      this.deps.db
        .prepare("DELETE FROM events WHERE id IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(rows.map((row) => Number(row.id))));
      this.deps.refreshSessions([...new Set(rows.map((row) => String(row.ws_id)))]);
      deleted = true;
    });
    return deleted;
  }

  /**
   * One FTS5 merge of up to MERGE_PAGES pages. A delete in FTS5 adds a delete marker rather than
   * freeing the entry, so the index keeps its pages until a merge folds the markers away. A
   * negative page count merges any level with two or more segments; a merge that changed fewer
   * than two rows found nothing left to merge (FTS5 documentation).
   */
  private mergeStep(): boolean {
    const before = this.totalChanges();
    this.deps.db.exec(`INSERT INTO events_fts(events_fts, rank) VALUES ('merge', -${MERGE_PAGES})`);
    return this.totalChanges() - before >= 2;
  }

  /** Frees up to VACUUM_PAGES free pages, so the file shrinks. */
  private vacuumStep(): boolean {
    if (!this.canVacuum || this.pragma("freelist_count") === 0) return false;
    this.deps.db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
    return true;
  }

  private liveBytes(): number {
    return (this.pragma("page_count") - this.pragma("freelist_count")) * this.pragma("page_size");
  }

  private pragma(name: "page_count" | "freelist_count" | "page_size" | "auto_vacuum"): number {
    return Number(this.deps.db.prepare(`PRAGMA ${name}`).get()?.[name] ?? 0);
  }

  private totalChanges(): number {
    return Number(this.deps.db.prepare("SELECT total_changes() AS n").get()?.n ?? 0);
  }
}
