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
