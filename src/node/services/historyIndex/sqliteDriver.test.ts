import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openSqliteDatabase, sqliteResultCode } from "./sqliteDriver";

// The index runs bun:sqlite under Bun and node:sqlite under Node and Electron, whose errors carry
// the result code in different fields: each driver's real errors must read the same.
interface Connection {
  exec(sql: string): unknown;
  close(): void;
}
const drivers: Record<string, (file: string) => Connection> = {
  "bun:sqlite": openSqliteDatabase,
  "node:sqlite": (file) => new DatabaseSync(file),
};

let dir: string;
let opened: Connection[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-driver-"));
  opened = [];
});

afterEach(() => {
  for (const connection of opened) connection.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

describe("sqliteResultCode", () => {
  for (const [name, connect] of Object.entries(drivers)) {
    const open = (file: string) => {
      const connection = connect(file);
      opened.push(connection);
      return connection;
    };
    test(`reads ${name}'s busy, not-a-database and cannot-open errors`, async () => {
      const file = path.join(dir, "busy.sqlite");
      const writer = open(file);
      writer.exec("BEGIN IMMEDIATE");
      const busy = errorOf(() => open(file).exec("PRAGMA user_version = 1"));
      writer.exec("ROLLBACK");
      const garbage = path.join(dir, "garbage.sqlite");
      await fs.promises.writeFile(garbage, "this is not sqlite".repeat(100));
      const notADatabase = errorOf(() => open(garbage).exec("SELECT * FROM sqlite_master"));
      const cannotOpen = errorOf(() => open(dir).exec("SELECT 1"));

      expect([busy, notADatabase, cannotOpen].map(sqliteResultCode)).toEqual([5, 26, 14]);
    });
  }

  test("is null for an error no SQLite driver threw", async () => {
    const missing = await fs.promises.readFile(path.join(dir, "missing")).catch((e: unknown) => e);
    expect(sqliteResultCode(missing)).toBeNull();
    expect(sqliteResultCode("SQLITE_BUSY")).toBeNull();
  });
});
