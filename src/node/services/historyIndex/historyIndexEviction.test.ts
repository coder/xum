import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { HistoryIndexEviction } from "./historyIndexEviction";
import { HistoryIndexStore } from "./historyIndexStore";
import { openSqliteDatabase, type SqliteDatabase } from "./sqliteDriver";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-index-eviction-"));
  dbPath = path.join(dir, "history.sqlite");
  HistoryIndexStore.open(dbPath).close();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertEvent(db: SqliteDatabase, id: number, ts: number, content: string): void {
  db.prepare(
    "INSERT INTO events (id, ws_id, seq, part, ts, role, human, kind, tool_name, source, content) " +
      "VALUES (?, 'w1', ?, 0, ?, 'user', 1, 'text', NULL, 'chat', ?)"
  ).run(id, id, ts, content);
}

test("a row another backend wrote over an evicted row's id survives the delete", () => {
  using cleanup = new DisposableStack();
  const db = openSqliteDatabase(dbPath);
  const other = openSqliteDatabase(dbPath);
  cleanup.defer(() => {
    db.close();
    other.close();
  });
  insertEvent(db, 7, 1, "old row below the horizon");
  db.exec("INSERT INTO meta (key, value) VALUES ('horizon_ts', 100), ('evicting', 1)");

  let rebuilt = false;
  const eviction = new HistoryIndexEviction({
    db,
    maxBytes: Number.MAX_SAFE_INTEGER,
    // Another backend rebuilds the session right before this one's first write transaction:
    // the old row goes, and a newer row above the horizon takes its reused rowid.
    transaction: (fn) => {
      if (!rebuilt) {
        rebuilt = true;
        other.exec("DELETE FROM events WHERE id = 7");
        insertEvent(other, 7, 500, "newer row above the horizon");
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        fn();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    refreshSessions: () => undefined,
  });
  eviction.enforce(performance.now() + 5_000);

  expect(rebuilt).toBe(true);
  expect(db.prepare("SELECT ts FROM events WHERE id = 7").get()?.ts).toBe(500);
});
