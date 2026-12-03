import { afterAll, describe, expect, test } from "bun:test";
import { toFtsMatchQuery } from "./ftsQuery";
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

function search(text: string): number[] | null {
  const query = toFtsMatchQuery(text);
  return query == null ? null : match.all(query).map((row) => Number(row.id));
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
});
