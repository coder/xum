import { createRequire } from "node:module";

/**
 * The slice of SQLite the history index uses, over the runtime's built-in driver: `bun:sqlite`
 * under Bun (the unit tests), `node:sqlite` under Node and Electron (`xum server`, the desktop
 * main process). Both ship FTS5. The modules load through createRequire so that neither tsgo nor
 * esbuild tries to resolve the other runtime's module.
 */
export type SqlValue = string | number | null;
export type SqlRow = Record<string, unknown>;

export interface SqliteStatement {
  run(...params: SqlValue[]): void;
  all(...params: SqlValue[]): SqlRow[];
  /** The first row, or undefined when there is none. */
  get(...params: SqlValue[]): SqlRow | undefined;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface RuntimeStatement {
  run(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): SqlRow[];
  get(...params: SqlValue[]): SqlRow | null | undefined;
}

interface RuntimeDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): RuntimeStatement;
  close(): void;
}

type RuntimeDatabaseClass = new (path: string) => RuntimeDatabase;

const requireBuiltin = createRequire(__filename);

function loadDatabaseClass(): RuntimeDatabaseClass {
  if (process.versions.bun != null) {
    return (requireBuiltin("bun:sqlite") as { Database: RuntimeDatabaseClass }).Database;
  }
  return (requireBuiltin("node:sqlite") as { DatabaseSync: RuntimeDatabaseClass }).DatabaseSync;
}

/**
 * The primary SQLite result code (SQLITE_BUSY is 5) of an error either driver threw, or null for
 * any other error. bun:sqlite sets `code` to the code's name and `errno` to its number;
 * node:sqlite sets `code` to ERR_SQLITE_ERROR and `errcode`. Either number can be an extended
 * code, whose low byte is the primary one.
 */
export function sqliteResultCode(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const fields = error as Error & { code?: unknown; errcode?: unknown; errno?: unknown };
  const isNode = fields.code === "ERR_SQLITE_ERROR";
  const isBun = typeof fields.code === "string" && fields.code.startsWith("SQLITE_");
  const value = isNode ? fields.errcode : isBun ? fields.errno : null;
  return typeof value === "number" ? value & 0xff : null;
}

/** Opens (creating when missing) the database at `path`. Throws when the runtime has no SQLite. */
export function openSqliteDatabase(path: string): SqliteDatabase {
  const db = new (loadDatabaseClass())(path);
  return {
    exec: (sql) => {
      db.exec(sql);
    },
    prepare: (sql) => {
      const statement = db.prepare(sql);
      return {
        run: (...params) => {
          statement.run(...params);
        },
        all: (...params) => statement.all(...params),
        // bun:sqlite answers null for no row, node:sqlite undefined.
        get: (...params) => statement.get(...params) ?? undefined,
      };
    },
    close: () => db.close(),
  };
}
