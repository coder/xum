import { afterAll, describe, expect, test } from "bun:test";
import { toFtsAnyTermQuery, toFtsMatchQuery } from "./ftsQuery";
import { openSqliteDatabase } from "./sqliteDriver";

// The query builder's contract is behavior against real FTS5: whatever an agent types either
// matches the right rows or is rejected up front, and never raises an FTS5 syntax error.
const db = openSqliteDatabase(":memory:");
db.exec(
  "CREATE TABLE docs(id INTEGER PRIMARY KEY, content TEXT);" +
    "CREATE VIRTUAL TABLE docs_fts USING fts5(content, content='docs', content_rowid='id', tokenize='porter unicode61');"
);
const insert = db.prepare("INSERT INTO docs(id, content) VALUES (?, ?)");
const index = db.prepare("INSERT INTO docs_fts(rowid, content) VALUES (?, ?)");
const docs: Array<[number, string]> = [
  [1, "the server.lock file was stale after the crash"],
  [2, "lock contention between two servers"],
  [3, "run `make typecheck` before committing"],
  [4, "AND then OR finally NOT done"],
];
for (const [id, content] of docs) {
  insert.run(id, content);
  index.run(id, content);
}
const match = db.prepare("SELECT rowid AS id FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rowid");
afterAll(() => db.close());

function search(text: string, build = toFtsMatchQuery): number[] | null {
  const query = build(text);
  return query == null ? null : match.all(query).map((row) => Number(row.id));
}

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("toFtsMatchQuery", () => {
  test("punctuation inside a term is searched, not parsed", () => {
    expect(search("server.lock")).toEqual([1]);
    expect(search("make typecheck`")).toEqual([3]);
    expect(search("(stale) crash:")).toEqual([1]);
  });

  test("terms are ANDed and porter stemming applies", () => {
    expect(search("lock server")).toEqual([1, 2]);
    expect(search("servers contention")).toEqual([2]);
  });

  test("quoted phrases keep word order", () => {
    expect(search('"file was stale"')).toEqual([1]);
    expect(search('"stale was file"')).toEqual([]);
  });

  test("a trailing star is a prefix search", () => {
    expect(search("typech*")).toEqual([3]);
  });

  test("operator words are literal terms", () => {
    expect(search("AND OR NOT")).toEqual([4]);
    expect(search('unterminated "quote')).toEqual([]);
  });

  test("text without a searchable term yields no query", () => {
    expect(toFtsMatchQuery("  ... -- ** ")).toBeNull();
    expect(toFtsMatchQuery("")).toBeNull();
  });

  test("control characters split terms instead of breaking the query", () => {
    // A NUL ended the MATCH string early in SQLite ("unterminated string").
    expect(search("\u0000crash")).toEqual([1]);
    expect(search("stale\u0000crash")).toEqual([1]);
    expect(search('"file\u0007was stale"')).toEqual([1]);
    expect(toFtsMatchQuery("\u0000\u001f")).toBeNull();
  });

  test("no typed text raises an FTS5 error", () => {
    const fixed = ["server.lock", "a OR b", '"unbalanced', 'un"bal"anced"', "NEAR(", "NEAR(a b"];
    const extra = ["*", "-x", "^x", "col:val", "content:x", "(", "{a b}", '""', "a* *b", "café"];
    const chars = ` .\"'*()-^:+{}[]ANDORNEARnot\u00e9aXyz09_\\\u0000\u0301`;
    const random = seededRandom(8_127);
    const fuzz = Array.from({ length: 2_000 }, () =>
      Array.from({ length: 1 + Math.floor(random() * 20) }, () =>
        chars.charAt(Math.floor(random() * chars.length))
      ).join("")
    );
    const failures = [...fixed, ...extra, ...fuzz].filter((text) => {
      try {
        search(text);
        search(text, toFtsAnyTermQuery);
        return false;
      } catch {
        return true;
      }
    });
    expect(failures).toEqual([]);
  });
});

describe("toFtsAnyTermQuery", () => {
  test("matches rows that hold any of two or more terms", () => {
    expect(search("crash contention", toFtsAnyTermQuery)).toEqual([1, 2]);
    expect(toFtsAnyTermQuery("crash")).toBeNull();
  });
});
