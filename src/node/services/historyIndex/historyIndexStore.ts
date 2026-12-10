import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { HISTORY_INDEX_MAX_BYTES } from "@/common/constants/historyIndex";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { redactSecretLike } from "@/node/services/memorySecretRedaction";
import { CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME } from "@/common/constants/paths";
import type { MuxMessage } from "@/common/types/message";
import { isManualHistoryReset } from "@/common/utils/messages/contextWindows";
import {
  classifyHistoryScanRow,
  hasUnreadableHistoryResetEvidence,
  readPlainHistoryRow,
} from "@/node/services/historyScanner";
import {
  decideCatchUp,
  needsArchiveAnchor,
  needsChatDigest,
  type FileStat,
  type SessionObservation,
  type SessionWatermark,
} from "./catchUp";
import {
  forEachRow,
  openIfPresent,
  PrefixDigest,
  readAnchor,
  statIfPresent,
  type OpenHistoryFile,
} from "./historyFiles";
import { HistoryIndexEviction, type HistoryIndexSize } from "./historyIndexEviction";
import { historySequenceOf, projectMessageParts, type IndexedPart } from "./projection";
import {
  openSqliteDatabase,
  sqliteResultCode,
  type SqlRow,
  type SqlValue,
  type SqliteDatabase,
  type SqliteStatement,
} from "./sqliteDriver";

/**
 * The project history index: a derived SQLite FTS5 copy of every session's transcript, one row
 * per part (projection.ts). The transcript files stay the source of truth, so deleting the
 * database is always safe: the next catch-up rebuilds it. One worker thread owns the database
 * (historyIndexWorker.ts) and runs every catch-up and query in turn, so a query never sees a
 * half-applied catch-up.
 *
 * Privacy floor: nothing before a session's latest manual reset is readable (as in
 * session_history). Each catch-up computes the floor in the same transaction that writes rows,
 * never inserts a row below a floor it already knows, and deletes the rows below the final one.
 *
 * Secrets: every stored string is redacted once on its way in (projectMessageParts, upsertMeta),
 * so none reaches history.sqlite and readers do not redact again.
 */

// Bump to drop and rebuild every index on the next open (schema or projection change).
// 2: content, titles and names are redacted when written. 3: chat.jsonl resumes (chat_bytes).
// 4: tool calls clipped to 1,000/600 characters. 5: adjacent text parts (stream deltas) join into one
// entry; the file is created with auto_vacuum = INCREMENTAL and has the size cap's meta table and
// ts index (historyIndexEviction.ts).
export const HISTORY_INDEX_SCHEMA_VERSION = 5;
// Rows above this are not parsed: they count as unreadable, and an unreadable row that may be a
// reset hides everything before it (fail closed).
export const HISTORY_INDEX_MAX_ROW_BYTES = 32 * 1024 * 1024;

export interface SessionMeta {
  projectPath: string;
  title: string | null;
  name: string | null;
  agentId: string | null;
  parentWorkspaceId: string | null;
  createdAt: string | null;
  /** ISO time of the last archive while the workspace is archived, else null. */
  archivedAt: string | null;
}

/** One workspace a request may read, with the config metadata the index stores beside it. */
export interface ScopeEntry {
  workspaceId: string;
  sessionDir: string;
  meta: SessionMeta;
}

/** How much of the requested scope the index holds after a catch-up. */
export interface Coverage {
  sessions: number;
  indexed: number;
  pending: number;
  /** Set once the size cap dropped old rows: nothing older than this (ms) is indexed. */
  indexedSince?: number;
}

export interface CatchUpResult {
  coverage: Coverage;
  /**
   * The sessions of the scope whose index matches their files as this catch-up saw them, in
   * scope order. A query reads only these: a pending session's rows can predate its latest
   * reset or /clear.
   */
  current: string[];
  /** The size cap has eviction work left: the caller schedules more catch-up slices. */
  evicting: boolean;
}

/** The size cap's limits; tests pass small ones. */
export interface HistoryIndexLimits {
  /** HISTORY_INDEX_MAX_BYTES by default. */
  maxBytes?: number;
  /** How long the eviction work after one catch-up may run (HISTORY_INDEX_EVICTION_SLICE_MS). */
  evictionSliceMs?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  ws_id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  title TEXT,
  name TEXT,
  agent_id TEXT,
  parent_ws_id TEXT,
  created_at TEXT,
  archived_at TEXT,
  last_ts INTEGER,
  part_count INTEGER NOT NULL DEFAULT 0,
  human_count INTEGER NOT NULL DEFAULT 0,
  first_ask TEXT,
  floor_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  ws_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  part INTEGER NOT NULL,
  ts INTEGER,
  role TEXT NOT NULL,
  human INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tool_name TEXT,
  source TEXT NOT NULL,
  content TEXT NOT NULL,
  UNIQUE (ws_id, seq, part)
);
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  content, content='events', content_rowid='id', tokenize='porter unicode61'
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
CREATE TABLE IF NOT EXISTS watermarks (
  ws_id TEXT PRIMARY KEY,
  archive_ino INTEGER,
  archive_size INTEGER,
  archive_mtime REAL,
  archive_bytes INTEGER NOT NULL,
  archive_anchor TEXT NOT NULL,
  archive_floor INTEGER NOT NULL,
  archive_max_seq INTEGER NOT NULL,
  chat_ino INTEGER,
  chat_size INTEGER,
  chat_mtime REAL,
  chat_floor INTEGER NOT NULL,
  chat_bytes INTEGER NOT NULL,
  chat_digest TEXT NOT NULL,
  chat_resume_floor INTEGER NOT NULL,
  chat_resume_max_seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`;

/** Where a read of chat.jsonl resumes: an offset and the floor state after the rows before it. */
interface ResumePoint {
  bytes: number;
  floor: number;
  maxSeq: number;
}

/** A watermark plus the floor state the next incremental catch-up resumes from. */
interface StoredWatermark extends SessionWatermark {
  archiveFloor: number;
  archiveMaxSeq: number;
  /** The floor after every chat row read (what finishSession applies). */
  chatFloor: number;
  /** The floor state at chatBytes, where the next chat read resumes. */
  chatResumeFloor: number;
  chatResumeMaxSeq: number;
}

const EMPTY_WATERMARK: StoredWatermark = {
  archive: null,
  archiveBytes: 0,
  archiveAnchor: "",
  chat: null,
  chatBytes: 0,
  chatDigest: "",
  archiveFloor: 0,
  archiveMaxSeq: -1,
  chatFloor: 0,
  chatResumeFloor: 0,
  chatResumeMaxSeq: -1,
};

function toFileStat(ino: unknown, size: unknown, mtimeMs: unknown): FileStat | null {
  return ino == null ? null : { ino: Number(ino), size: Number(size), mtimeMs: Number(mtimeMs) };
}

function rowToWatermark(row: SqlRow): StoredWatermark {
  return {
    archive: toFileStat(row.archive_ino, row.archive_size, row.archive_mtime),
    archiveBytes: Number(row.archive_bytes),
    archiveAnchor: String(row.archive_anchor),
    chat: toFileStat(row.chat_ino, row.chat_size, row.chat_mtime),
    chatBytes: Number(row.chat_bytes),
    chatDigest: String(row.chat_digest),
    archiveFloor: Number(row.archive_floor),
    archiveMaxSeq: Number(row.archive_max_seq),
    chatFloor: Number(row.chat_floor),
    chatResumeFloor: Number(row.chat_resume_floor),
    chatResumeMaxSeq: Number(row.chat_resume_max_seq),
  };
}

// How long a statement waits for a lock another connection holds (a second backend on the same
// XUM_ROOT writing one session's catch-up) before it fails with SQLITE_BUSY.
const BUSY_TIMEOUT_MS = 5_000;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
// SQLITE_CORRUPT and SQLITE_NOTADB: the file itself is bad, so the derived index is rebuilt.
const CORRUPT_RESULT_CODES: ReadonlySet<number> = new Set([11, 26]);

function removeDatabaseFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    fs.rmSync(dbPath + suffix, { force: true });
}

function schemaVersion(db: SqliteDatabase): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
}

function isEmpty(db: SqliteDatabase): boolean {
  return db.prepare("SELECT count(*) AS n FROM sqlite_master").get()?.n === 0;
}

function openAtVersion(dbPath: string): SqliteDatabase {
  const db = openSqliteDatabase(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // auto_vacuum takes effect only before the first table exists, so the size cap can free
    // the pages of a file this creates only (historyIndexEviction.ts).
    if (isEmpty(db)) db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    // journal_size_limit truncates the WAL after a checkpoint, which would otherwise keep the
    // size of the largest transaction it ever held.
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; " +
        `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`
    );
    // A current index is opened without a write, so the open takes no write lock and never
    // waits for another connection's catch-up.
    if (schemaVersion(db) === HISTORY_INDEX_SCHEMA_VERSION || createSchema(db)) return db;
    db.close();
    removeDatabaseFiles(dbPath);
    return openAtVersion(dbPath);
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Creates the schema and stamps its version in one write transaction, deciding under its lock,
 * so another connection sees either no tables or the whole schema at its version. It must never
 * see tables at user_version 0: a second backend takes that for an outdated index and deletes
 * the file the creating connection is using. False when the file holds another version's index.
 */
function createSchema(db: SqliteDatabase): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another connection may have created the index since this one read its version.
    const version = schemaVersion(db);
    const outdated = version !== HISTORY_INDEX_SCHEMA_VERSION && !isEmpty(db);
    if (version !== HISTORY_INDEX_SCHEMA_VERSION && !outdated) {
      db.exec(SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${HISTORY_INDEX_SCHEMA_VERSION}`);
    }
    db.exec("COMMIT");
    return !outdated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Rows of one session read in file order (archive, then chat), with the privacy floor they
 * establish. `floor` hides every seq below it; `maxSeq` is the highest seq read so far.
 */
class FloorTracker {
  private unreadableRun: Buffer[] = [];

  // dry-duplicate-ok: a two-field parameter-property constructor; any class of that shape matches.
  constructor(
    public floor: number,
    public maxSeq: number
  ) {}

  /** The readable message in `row`, or null after recording an unreadable row. */
  read(row: Buffer | null): MuxMessage | null {
    if (row == null) {
      // An oversized row cannot be probed: treat it as a possible reset (fail closed).
      this.settle(true);
      return null;
    }
    const text = row.toString("utf8");
    const message =
      readPlainHistoryRow(text, [row], row.length) ??
      classifyHistoryScanRow(text, { resetProbe: "", resetStage: 0, possibleReset: false });
    if (message == null) {
      this.unreadableRun.push(Buffer.from(row));
      return null;
    }
    this.settle(false);
    this.accept(message);
    return message;
  }

  /** Ends a run of unreadable rows: one that may hold a reset hides everything before it. */
  settle(forceBarrier: boolean): void {
    const barrier =
      forceBarrier ||
      (this.unreadableRun.length > 0 && hasUnreadableHistoryResetEvidence(this.unreadableRun));
    this.unreadableRun = [];
    if (barrier) this.floor = Math.max(this.floor, this.maxSeq + 1);
  }

  private accept(message: MuxMessage): void {
    const known = historySequenceOf(message);
    // A repaired reset can reuse an old sequence, so the floor also covers every row read
    // before it.
    if (isManualHistoryReset(message))
      this.floor = Math.max(this.floor, known ?? 0, this.maxSeq + 1);
    if (known != null) this.maxSeq = Math.max(this.maxSeq, known);
  }
}

type Source = "archive" | "chat";

export class HistoryIndexStore {
  private readonly db: SqliteDatabase;
  private readonly insertEvent: SqliteStatement;
  private readonly upsertSession: SqliteStatement;
  private readonly selectWatermark: SqliteStatement;
  private readonly eviction: HistoryIndexEviction;

  private constructor(db: SqliteDatabase, limits: HistoryIndexLimits) {
    this.db = db;
    this.insertEvent = db.prepare(
      "INSERT INTO events (ws_id, seq, part, ts, role, human, kind, tool_name, source, content) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ws_id, seq, part) " +
        // Rotation appends sealed rows to the archive before it rewrites chat.jsonl, so a catch-up
        // between the two sees a row twice. The archive copy owns it from then on: a chat reparse
        // deletes only chat-owned rows, and the unchanged archive is not read again.
        "DO UPDATE SET source = excluded.source WHERE excluded.source = 'archive'"
    );
    this.upsertSession = db.prepare(
      "INSERT INTO sessions (ws_id, project_path, title, name, agent_id, parent_ws_id, created_at, archived_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ws_id) DO UPDATE SET project_path = excluded.project_path, " +
        "title = excluded.title, name = excluded.name, agent_id = excluded.agent_id, " +
        "parent_ws_id = excluded.parent_ws_id, created_at = excluded.created_at, archived_at = excluded.archived_at"
    );
    this.selectWatermark = db.prepare("SELECT * FROM watermarks WHERE ws_id = ?");
    this.eviction = new HistoryIndexEviction({
      db,
      maxBytes: limits.maxBytes ?? HISTORY_INDEX_MAX_BYTES,
      sliceMs: limits.evictionSliceMs,
      transaction: (fn) => this.transaction(fn),
      refreshSessions: (workspaceIds) => {
        for (const workspaceId of workspaceIds) this.refreshCounts(workspaceId, null);
      },
    });
  }

  /**
   * Opens the index at `dbPath`, rebuilding it from nothing when its version is old or its file
   * is corrupt. Any other failure (a lock held past the busy timeout, a file it cannot open)
   * throws and keeps the files, which another backend may be using: the query answers
   * index_unavailable and the next one opens again. `limits` set the size cap (tests pass
   * small ones).
   */
  static open(dbPath: string, limits: HistoryIndexLimits = {}): HistoryIndexStore {
    // eslint-disable-next-line local/no-sync-fs-methods -- runs on the index worker's own thread, which node:sqlite blocks anyway.
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    try {
      return new HistoryIndexStore(openAtVersion(dbPath), limits);
    } catch (error) {
      const code = sqliteResultCode(error);
      if (code == null || !CORRUPT_RESULT_CODES.has(code)) throw error;
      // The index is derived: a corrupt file is deleted and rebuilt rather than repaired.
      removeDatabaseFiles(dbPath);
      return new HistoryIndexStore(openAtVersion(dbPath), limits);
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private watermarkOf(workspaceId: string): StoredWatermark | undefined {
    const row = this.selectWatermark.get(workspaceId);
    return row == null ? undefined : rowToWatermark(row);
  }

  /**
   * Brings every session in `scope` up to date, newest first, until `budgetMs` runs out, and
   * names the sessions that are current. Sessions whose files did not change cost one stat each.
   */
  catchUp(scope: readonly ScopeEntry[], budgetMs: number): CatchUpResult {
    const deadline = performance.now() + budgetMs;
    // A maintenance slice (empty scope) takes no write lock here.
    if (scope.length > 0) {
      this.transaction(() => {
        for (const entry of scope) this.upsertMeta(entry);
      });
    }
    // Another backend may have moved the horizon; coverage reports the stored one.
    this.eviction.refresh();
    // A session whose files cannot be stat'ed (EACCES) stays pending; it must not fail the others.
    const unobservable: string[] = [];
    const stale = scope
      .flatMap((entry) => {
        try {
          return [{ entry, observed: observeStats(entry.sessionDir) }];
        } catch (error) {
          unobservable.push(entry.workspaceId);
          log.warn("[HistoryIndex] Stat failed", {
            workspaceId: entry.workspaceId,
            error: getErrorMessage(error),
          });
          return [];
        }
      })
      .filter(({ entry, observed }) => {
        return decideCatchUp(this.watermarkOf(entry.workspaceId), observed).kind !== "noop";
      })
      .sort((a, b) => lastModified(b.observed) - lastModified(a.observed));
    const pending = new Set([...unobservable, ...stale.map(({ entry }) => entry.workspaceId)]);
    for (const { entry } of stale) {
      if (performance.now() >= deadline) break;
      try {
        this.catchUpSession(entry.workspaceId, entry.sessionDir);
        pending.delete(entry.workspaceId);
      } catch (error) {
        // One unreadable session stays pending; it must not fail the request or the others.
        log.warn("[HistoryIndex] Catch-up failed", {
          workspaceId: entry.workspaceId,
          error: getErrorMessage(error),
        });
      }
    }
    const evicting = this.enforceSizeCap(deadline);
    const current = scope.map((entry) => entry.workspaceId).filter((id) => !pending.has(id));
    const coverage: Coverage = {
      sessions: scope.length,
      indexed: current.length,
      pending: pending.size,
    };
    const horizon = this.eviction.horizon;
    if (horizon != null) coverage.indexedSince = horizon;
    return { coverage, current, evicting };
  }

  /**
   * A slice of the size cap's work, and whether work is left. A failure leaves the index over
   * budget, never the caller failed, and reports none left, so no caller retries it in a loop:
   * the next catch-up tries again.
   */
  private enforceSizeCap(deadline: number): boolean {
    try {
      this.eviction.enforce(deadline);
      return this.eviction.unfinished;
    } catch (error) {
      log.warn("[HistoryIndex] Size cap eviction failed", { error: getErrorMessage(error) });
      return false;
    }
  }

  /** Live bytes, horizon and whether eviction work is pending. */
  size(): HistoryIndexSize {
    return this.eviction.size();
  }

  private upsertMeta(entry: ScopeEntry): void {
    const meta = entry.meta;
    const redacted = (text: string | null) => (text == null ? null : redactSecretLike(text));
    this.upsertSession.run(
      entry.workspaceId,
      meta.projectPath,
      redacted(meta.title),
      redacted(meta.name),
      meta.agentId,
      meta.parentWorkspaceId,
      meta.createdAt,
      meta.archivedAt
    );
  }

  /** One session, in one transaction, from descriptors whose stats match the bytes read. */
  private catchUpSession(workspaceId: string, sessionDir: string): void {
    using archive = openIfPresent(path.join(sessionDir, CHAT_ARCHIVE_FILE_NAME));
    using chat = openIfPresent(path.join(sessionDir, CHAT_FILE_NAME));
    const chatPrefix = chat == null ? undefined : new PrefixDigest(chat.fd);
    const files: SessionFiles = { archive, chat, chatPrefix };
    this.transaction(() => {
      // Under the write lock: the horizon another backend stored is the one this read obeys.
      this.eviction.refresh();
      const prev = this.watermarkOf(workspaceId);
      const plan = decideCatchUp(prev, observeFiles(files, prev));
      if (plan.kind === "noop") return;
      if (plan.kind === "remove") return this.clearSession(workspaceId);
      const priorFloor = this.floorOf(workspaceId);
      if (plan.kind === "rebuild" || prev == null) {
        this.rebuild(workspaceId, files);
        return;
      }
      const next = this.applyIncremental(workspaceId, files, prev, plan);
      // A truncate that removed the latest manual reset lowers the floor. Rows below the old
      // floor were deleted, so only a rebuild can bring them back.
      if (Math.max(next.archiveFloor, next.chatFloor) < priorFloor)
        this.rebuild(workspaceId, files);
    });
  }

  private floorOf(workspaceId: string): number {
    return Number(
      this.db.prepare("SELECT floor_seq FROM sessions WHERE ws_id = ?").get(workspaceId)
        ?.floor_seq ?? 0
    );
  }

  private clearSession(workspaceId: string): void {
    this.db.prepare("DELETE FROM events WHERE ws_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM watermarks WHERE ws_id = ?").run(workspaceId);
    this.db
      .prepare(
        "UPDATE sessions SET part_count = 0, human_count = 0, last_ts = NULL, first_ask = NULL, floor_seq = 0 WHERE ws_id = ?"
      )
      .run(workspaceId);
  }

  private rebuild(workspaceId: string, files: SessionFiles): void {
    this.clearSession(workspaceId);
    this.applyIncremental(workspaceId, files, EMPTY_WATERMARK, {
      archiveFromByte: 0,
      chatFromByte: 0,
    });
  }

  private applyIncremental(
    workspaceId: string,
    files: SessionFiles,
    prev: StoredWatermark,
    plan: { archiveFromByte: number | null; chatFromByte: number | null }
  ): StoredWatermark {
    const next: StoredWatermark = { ...prev, chat: files.chat?.stat ?? null };
    // Never insert below the floor the index already knows, even one this catch-up may lower.
    const knownFloor = this.floorOf(workspaceId);
    if (plan.chatFromByte === 0)
      this.db.prepare("DELETE FROM events WHERE ws_id = ? AND source = 'chat'").run(workspaceId);
    if (plan.archiveFromByte != null && files.archive != null) {
      const tracker = new FloorTracker(prev.archiveFloor, prev.archiveMaxSeq);
      next.archiveBytes = this.ingest(workspaceId, files.archive, plan.archiveFromByte, {
        source: "archive",
        tracker,
        knownFloor,
      }).end;
      next.archive = files.archive.stat;
      next.archiveAnchor = readAnchor(files.archive.fd, next.archiveBytes);
      next.archiveFloor = tracker.floor;
      next.archiveMaxSeq = tracker.maxSeq;
    }
    if (plan.chatFromByte != null)
      this.ingestChat(workspaceId, files, plan.chatFromByte, next, knownFloor);
    this.finishSession(workspaceId, next);
    return next;
  }

  /**
   * Reads chat.jsonl from `from` (0: whole, on top of the archive's floor state; else from the
   * stored resume point) and records where the next read resumes, with the digest that proves
   * the bytes before it intact.
   */
  private ingestChat(
    workspaceId: string,
    files: SessionFiles,
    from: number,
    next: StoredWatermark,
    knownFloor: number
  ): void {
    let resume: ResumePoint =
      from > 0
        ? { bytes: from, floor: next.chatResumeFloor, maxSeq: next.chatResumeMaxSeq }
        : { bytes: 0, floor: next.archiveFloor, maxSeq: next.archiveMaxSeq };
    const tracker = new FloorTracker(resume.floor, resume.maxSeq);
    if (files.chat != null) {
      const pass = { source: "chat" as const, tracker, knownFloor };
      resume = this.ingest(workspaceId, files.chat, from, pass).resume ?? resume;
    }
    next.chatFloor = tracker.floor;
    next.chatBytes = resume.bytes;
    next.chatResumeFloor = resume.floor;
    next.chatResumeMaxSeq = resume.maxSeq;
    next.chatDigest = files.chatPrefix?.through(resume.bytes) ?? "";
  }

  /**
   * Indexes the rows in [from, end of file) and returns the offset after the last complete row,
   * and the resume point after the last row that yielded entries (null when none did).
   */
  private ingest(
    workspaceId: string,
    file: OpenHistoryFile,
    from: number,
    pass: { source: Source; tracker: FloorTracker; knownFloor: number }
  ): { end: number; resume: ResumePoint | null } {
    const read: { resume: ResumePoint | null } = { resume: null };
    const end = forEachRow(
      file.fd,
      from,
      file.stat.size,
      HISTORY_INDEX_MAX_ROW_BYTES,
      (row, rowEnd) => {
        const message = pass.tracker.read(row);
        if (message == null) return;
        const entries = projectMessageParts(message);
        if (entries.length === 0) return;
        const floor = Math.max(pass.tracker.floor, pass.knownFloor);
        for (const entry of entries) {
          // Never below the size cap's horizon: a rewritten file must not bring evicted rows back.
          if (entry.seq >= floor && this.eviction.admits(entry.ts))
            this.insert(workspaceId, entry, pass.source);
        }
        // A readable row ended any unreadable run, so the tracker holds no unsettled state here.
        read.resume = { bytes: rowEnd, floor: pass.tracker.floor, maxSeq: pass.tracker.maxSeq };
      }
    );
    pass.tracker.settle(false);
    return { end, resume: read.resume };
  }

  private insert(workspaceId: string, entry: IndexedPart, source: Source): void {
    this.insertEvent.run(
      workspaceId,
      entry.seq,
      entry.part,
      entry.ts,
      entry.role,
      entry.human ? 1 : 0,
      entry.kind,
      entry.toolName,
      source,
      entry.content
    );
  }

  /** Applies the final floor and refreshes the session's counts and watermark. */
  private finishSession(workspaceId: string, next: StoredWatermark): void {
    const floor = Math.max(next.archiveFloor, next.chatFloor);
    this.db.prepare("DELETE FROM events WHERE ws_id = ? AND seq < ?").run(workspaceId, floor);
    this.db.prepare("UPDATE sessions SET floor_seq = ? WHERE ws_id = ?").run(floor, workspaceId);
    this.refreshCounts(workspaceId, Math.round(lastModified(next)));
    this.db
      .prepare(
        "INSERT OR REPLACE INTO watermarks (ws_id, archive_ino, archive_size, archive_mtime, archive_bytes, " +
          "archive_anchor, archive_floor, archive_max_seq, chat_ino, chat_size, chat_mtime, chat_floor, " +
          "chat_bytes, chat_digest, chat_resume_floor, chat_resume_max_seq) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        workspaceId,
        ...statParams(next.archive),
        next.archiveBytes,
        next.archiveAnchor,
        next.archiveFloor,
        next.archiveMaxSeq,
        ...statParams(next.chat),
        next.chatFloor,
        next.chatBytes,
        next.chatDigest,
        next.chatResumeFloor,
        next.chatResumeMaxSeq
      );
  }

  /**
   * Recounts a session's aggregates from its rows. last_ts falls back to `fallbackTs` (the files'
   * mtime), else keeps its value: a session whose rows the size cap dropped stays dated.
   */
  private refreshCounts(workspaceId: string, fallbackTs: number | null): void {
    this.db
      .prepare(
        "UPDATE sessions SET " +
          "part_count = (SELECT count(*) FROM events WHERE ws_id = ?1), " +
          "human_count = (SELECT count(*) FROM events WHERE ws_id = ?1 AND human = 1), " +
          "last_ts = coalesce((SELECT max(ts) FROM events WHERE ws_id = ?1), ?2, last_ts), " +
          "first_ask = (SELECT content FROM events WHERE ws_id = ?1 AND human = 1 ORDER BY seq, part LIMIT 1) " +
          "WHERE ws_id = ?1"
      )
      .run(workspaceId, fallbackTs);
  }

  /** Drops every row of these workspaces (a removed workspace). */
  remove(workspaceIds: readonly string[]): void {
    this.transaction(() => {
      for (const workspaceId of workspaceIds) {
        this.clearSession(workspaceId);
        this.db.prepare("DELETE FROM sessions WHERE ws_id = ?").run(workspaceId);
      }
    });
  }

  /** Drops every workspace that is not in `workspaceIds` (config no longer lists it). */
  retain(workspaceIds: readonly string[]): void {
    const known = new Set(workspaceIds);
    const gone = this.db
      .prepare("SELECT ws_id FROM sessions")
      .all()
      .map((row) => String(row.ws_id))
      .filter((workspaceId) => !known.has(workspaceId));
    if (gone.length > 0) this.remove(gone);
  }

  query(sql: string, params: readonly SqlValue[]): SqlRow[] {
    return this.db.prepare(sql).all(...params);
  }
}

interface SessionFiles {
  archive: OpenHistoryFile | undefined;
  chat: OpenHistoryFile | undefined;
  /** Hashes the chat descriptor once for both the resume check and the next digest. */
  chatPrefix: PrefixDigest | undefined;
}

function observeStats(sessionDir: string): SessionObservation {
  return {
    archive: statIfPresent(path.join(sessionDir, CHAT_ARCHIVE_FILE_NAME)),
    chat: statIfPresent(path.join(sessionDir, CHAT_FILE_NAME)),
  };
}

function observeFiles(files: SessionFiles, prev: SessionWatermark | undefined): SessionObservation {
  return {
    archive: files.archive?.stat,
    archiveAnchor: archiveAnchorOf(files.archive, prev),
    chat: files.chat?.stat,
    chatDigest: chatDigestOf(files, prev),
  };
}

/** The archive's anchor digest, when decideCatchUp needs it to judge an append. */
function archiveAnchorOf(
  archive: OpenHistoryFile | undefined,
  prev: SessionWatermark | undefined
): string | undefined {
  if (archive == null || prev == null || !needsArchiveAnchor(prev, archive.stat)) return undefined;
  return readAnchor(archive.fd, prev.archiveBytes);
}

/** chat.jsonl's prefix digest, when decideCatchUp needs it to judge a resume. */
function chatDigestOf(files: SessionFiles, prev: SessionWatermark | undefined): string | undefined {
  const chat = files.chat;
  if (chat == null || prev == null) return undefined;
  if (!needsChatDigest(prev, { archive: files.archive?.stat, chat: chat.stat })) return undefined;
  return files.chatPrefix?.through(prev.chatBytes);
}

function lastModified(files: { archive?: FileStat | null; chat?: FileStat | null }): number {
  return Math.max(files.archive?.mtimeMs ?? 0, files.chat?.mtimeMs ?? 0);
}

function statParams(stat: FileStat | null): SqlValue[] {
  return stat == null ? [null, null, null] : [stat.ino, stat.size, stat.mtimeMs];
}
