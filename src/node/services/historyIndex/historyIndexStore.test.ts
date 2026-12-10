import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME } from "@/common/constants/paths";
import { createMuxMessage, type MuxMessage, type MuxToolPart } from "@/common/types/message";
import { createRolloverPrefix } from "@/node/services/contextWindowRollover";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { toFtsAnyTermQuery, toFtsMatchQuery } from "./ftsQuery";
import {
  listIndexedSessions,
  readIndexedParts,
  searchIndex,
  type SearchParams,
} from "./historyIndexQueries";
import { HistoryIndexStore, type ScopeEntry } from "./historyIndexStore";
import { openSqliteDatabase } from "./sqliteDriver";

let fixture: Awaited<ReturnType<typeof createTestHistoryService>>;
let dbPath: string;
let store: HistoryIndexStore;

beforeEach(async () => {
  fixture = await createTestHistoryService();
  dbPath = path.join(fixture.tempDir, "index", "history.sqlite");
  store = HistoryIndexStore.open(dbPath);
});

afterEach(async () => {
  store.close();
  await fixture.cleanup();
});

function scopeOf(...workspaceIds: string[]): ScopeEntry[] {
  return workspaceIds.map((workspaceId) => ({
    workspaceId,
    sessionDir: path.join(fixture.config.sessionsDir, workspaceId),
    meta: {
      projectPath: "/repo",
      title: `Title of ${workspaceId}`,
      name: workspaceId,
      agentId: null,
      parentWorkspaceId: null,
      createdAt: null,
      archivedAt: null,
    },
  }));
}

async function append(workspaceId: string, message: MuxMessage): Promise<MuxMessage> {
  expect((await fixture.historyService.appendToHistory(workspaceId, message)).success).toBe(true);
  return message;
}

const say = (workspaceId: string, id: string, text: string, timestamp?: number) =>
  append(workspaceId, createMuxMessage(id, "user", text, timestamp ? { timestamp } : undefined));

const manualReset = (id: string) =>
  createMuxMessage(id, "assistant", "", { contextBoundaryKind: "reset" });

/** Item IDs (historySequence) that match `text` within `workspaceIds`, best first. */
function search(
  workspaceIds: string[],
  text: string,
  filters: Partial<SearchParams> = {}
): Array<{ workspaceId: string; seq: number }> {
  const match = toFtsMatchQuery(text);
  if (match == null) throw new Error("unsearchable test query");
  return searchIndex(store, { match, workspaceIds, limit: 25, ...filters }).hits.map((hit) => ({
    workspaceId: hit.workspaceId,
    seq: hit.seq,
  }));
}

const catchUp = (...workspaceIds: string[]) =>
  store.catchUp(scopeOf(...workspaceIds), 60_000).coverage;
const seqOf = (message: MuxMessage) => message.metadata?.historySequence;

/**
 * The WAL file cut after each commit: what another connection reads at that commit. The WAL
 * format (sqlite.org/fileformat.html): a 32-byte header holding the page size at byte 8, then
 * frames of a 24-byte header and one page, whose bytes 4..8 are non-zero on a commit frame.
 */
async function walCommitPrefixes(walPath: string): Promise<Buffer[]> {
  const wal = await fs.promises.readFile(walPath);
  const frameBytes = 24 + wal.readUInt32BE(8);
  const prefixes: Buffer[] = [];
  for (let end = 32 + frameBytes; end <= wal.length; end += frameBytes) {
    if (wal.readUInt32BE(end - frameBytes + 4) !== 0) prefixes.push(wal.subarray(0, end));
  }
  return prefixes;
}

describe("HistoryIndexStore catch-up", () => {
  test("indexes appended rows and skips unchanged sessions", async () => {
    const first = await say("ws", "m1", "the server.lock file was stale");
    expect(catchUp("ws")).toEqual({ sessions: 1, indexed: 1, pending: 0 });
    expect(search(["ws"], "server.lock")).toEqual([{ workspaceId: "ws", seq: seqOf(first)! }]);
    // Unchanged files need no work, even with a zero budget.
    expect(store.catchUp(scopeOf("ws"), 0).coverage).toEqual({
      sessions: 1,
      indexed: 1,
      pending: 0,
    });
    const second = await say("ws", "m2", "the lock is held by pid 42");
    catchUp("ws");
    expect(search(["ws"], "pid 42")).toEqual([{ workspaceId: "ws", seq: seqOf(second)! }]);
  });

  test("archive rotation keeps every row exactly once", async () => {
    await say("ws", "m1", "rotated row about kubernetes");
    catchUp("ws");
    expect(
      (
        await fixture.historyService.appendManyToHistory("ws", [
          createMuxMessage("summary", "assistant", "Summary of the epoch", {
            compactionBoundary: true,
            compacted: "user",
            compactionEpoch: 1,
          }),
          createMuxMessage("m2", "user", "after the boundary"),
        ])
      ).success
    ).toBe(true);
    // Rotation sealed the first epoch into the archive.
    await fs.promises.access(path.join(fixture.config.sessionsDir, "ws", CHAT_ARCHIVE_FILE_NAME));
    catchUp("ws");
    expect(search(["ws"], "kubernetes")).toHaveLength(1);
    expect(search(["ws"], "after the boundary")).toHaveLength(1);
  });

  test("a catch-up between rotation's archive append and chat rewrite keeps the sealed rows", async () => {
    await say("ws", "m1", "sealed row about kubernetes");
    catchUp("ws");
    const dir = path.join(fixture.config.sessionsDir, "ws");
    const chatPath = path.join(dir, CHAT_FILE_NAME);
    // Rotation step 1: the sealed rows are appended to the archive while chat.jsonl still holds them.
    await fs.promises.appendFile(
      path.join(dir, CHAT_ARCHIVE_FILE_NAME),
      await fs.promises.readFile(chatPath)
    );
    catchUp("ws");
    // Rotation step 2: chat.jsonl is replaced (temp file + rename) without the sealed rows.
    const tmp = `${chatPath}.tmp`;
    await fs.promises.writeFile(tmp, "");
    await fs.promises.rename(tmp, chatPath);
    await say("ws", "m2", "fresh row about postgres");
    catchUp("ws");
    expect(search(["ws"], "kubernetes")).toHaveLength(1);
    expect(search(["ws"], "postgres")).toHaveLength(1);
  });

  test("a session whose files cannot be stat'ed stays pending without failing the others", async () => {
    await say("ok", "m1", "readable row about kafka");
    await say("bad", "m1", "unreadable row about kafka");
    // A self-referencing link makes stat fail with ELOOP, for root too.
    const chatPath = path.join(fixture.config.sessionsDir, "bad", CHAT_FILE_NAME);
    await fs.promises.rm(chatPath);
    await fs.promises.symlink(chatPath, chatPath);
    const result = store.catchUp(scopeOf("ok", "bad"), 60_000);
    expect(result.coverage).toEqual({ sessions: 2, indexed: 1, pending: 1 });
    expect(result.current).toEqual(["ok"]);
    expect(search(["ok"], "kafka")).toHaveLength(1);
  });

  test("a /clear rewrite drops the old rows", async () => {
    await say("ws", "m1", "cleared conversation about redis");
    catchUp("ws");
    expect((await fixture.historyService.clearHistory("ws")).success).toBe(true);
    await say("ws", "m2", "fresh start about postgres");
    catchUp("ws");
    expect(search(["ws"], "redis")).toEqual([]);
    expect(search(["ws"], "postgres")).toHaveLength(1);
  });

  test("a truncate drops the removed rows", async () => {
    await say("ws", "m1", "kept question about caching");
    await say("ws", "m2", "dropped question about sharding");
    catchUp("ws");
    expect((await fixture.historyService.truncateAfterMessage("ws", "m2")).success).toBe(true);
    catchUp("ws");
    expect(search(["ws"], "sharding")).toEqual([]);
    expect(search(["ws"], "caching")).toHaveLength(1);
  });

  test("a manual reset hides earlier rows; a rollover does not", async () => {
    await say("ws", "m1", "secret plan before the reset");
    catchUp("ws");
    expect(search(["ws"], "secret plan")).toHaveLength(1);
    await append("ws", manualReset("reset"));
    await say("ws", "m2", "public notes after the reset");
    catchUp("ws");
    expect(search(["ws"], "secret plan")).toEqual([]);
    expect(search(["ws"], "public notes")).toHaveLength(1);

    await say("other", "o1", "context before the rollover");
    expect(
      (
        await fixture.historyService.appendManyToHistory(
          "other",
          createRolloverPrefix({
            type: "context-window-rollover",
            rolloverId: "roll",
            reason: "on-send",
            previousWindowId: "w:0",
            flushOpportunity: false,
            contextTokens: 5000,
            maxTokens: 6000,
          })
        )
      ).success
    ).toBe(true);
    catchUp("other");
    expect(search(["other"], "before the rollover")).toHaveLength(1);
  });

  test("a reset already in the archive hides rows on a first index", async () => {
    await say("ws", "m1", "archived secret");
    await append("ws", manualReset("reset"));
    await say("ws", "m2", "visible after");
    catchUp("ws");
    expect(search(["ws"], "archived secret")).toEqual([]);
    expect(search(["ws"], "visible after")).toHaveLength(1);
  });

  test("removal and deleted files both drop a workspace", async () => {
    await say("a", "a1", "alpha workspace text");
    await say("b", "b1", "beta workspace text");
    catchUp("a", "b");
    store.remove(["a"]);
    expect(search(["a", "b"], "workspace text").map((hit) => hit.workspaceId)).toEqual(["b"]);
    await fs.promises.rm(path.join(fixture.config.sessionsDir, "b"), { recursive: true });
    catchUp("b");
    expect(search(["a", "b"], "workspace text")).toEqual([]);
  });

  test("retain drops workspaces config no longer lists", async () => {
    await say("a", "a1", "alpha text");
    await say("b", "b1", "beta text");
    catchUp("a", "b");
    store.retain(["b"]);
    expect(
      listIndexedSessions(store, { workspaceIds: ["a", "b"], limit: 10 }).sessions.map(
        (s) => s.workspaceId
      )
    ).toEqual(["b"]);
  });

  test("a schema version bump rebuilds the index from the transcripts", async () => {
    await say("ws", "m1", "survives the rebuild");
    catchUp("ws");
    store.close();
    const raw = openSqliteDatabase(dbPath);
    raw.exec("PRAGMA user_version = 999");
    raw.close();
    store = HistoryIndexStore.open(dbPath);
    expect(search(["ws"], "survives")).toEqual([]);
    catchUp("ws");
    expect(search(["ws"], "survives")).toHaveLength(1);
  });

  test("a reset, later turns and a rotation keep the floor and index each row once", async () => {
    await say("ws", "m1", "hidden pelican");
    await append("ws", manualReset("reset"));
    await say("ws", "m2", "visible heron");
    catchUp("ws");
    expect(
      (
        await fixture.historyService.appendManyToHistory("ws", [
          createMuxMessage("summary", "assistant", "Summary heron", {
            compactionBoundary: true,
            compacted: "user",
            compactionEpoch: 1,
          }),
          createMuxMessage("m3", "user", "post rotation ibis"),
        ])
      ).success
    ).toBe(true);
    catchUp("ws");
    expect(search(["ws"], "pelican")).toEqual([]);
    expect(search(["ws"], "heron")).toHaveLength(2);
    expect(search(["ws"], "ibis")).toHaveLength(1);
    const keysOf = () =>
      readIndexedParts(store, {
        workspaceId: "ws",
        from: { seq: 0, part: 0 },
        limit: 100,
      }).parts.map((part) => `${part.seq}:${part.part}`);
    const keys = keysOf();
    expect(new Set(keys).size).toBe(keys.length);
    // A rebuild from nothing gives the same rows as the incremental catch-ups did.
    store.close();
    await fs.promises.rm(dbPath);
    store = HistoryIndexStore.open(dbPath);
    catchUp("ws");
    expect(keysOf()).toEqual(keys);
  });

  test("a stream end re-reads only the rows after the indexed prefix", async () => {
    await say("ws", "m1", "first question about walrus");
    catchUp("ws");
    // A turn as HistoryService writes it: the user row and an empty assistant placeholder are
    // appended, a catch-up runs mid-stream, then the stream end replaces the placeholder by
    // temp file + rename.
    await say("ws", "m2", "second question about narwhal");
    const placeholder = await append("ws", createMuxMessage("a2", "assistant", ""));
    catchUp("ws");
    // Rows of another session take the next row ids, so a re-read of "ws" would get new ones.
    await say("other", "o1", "another session");
    catchUp("other");
    const chatPath = path.join(fixture.config.sessionsDir, "ws", "chat.jsonl");
    const inodeBefore = (await fs.promises.stat(chatPath)).ino;
    const final = createMuxMessage("a2", "assistant", "final answer about narwhal", {
      historySequence: seqOf(placeholder),
    });
    expect((await fixture.historyService.updateHistory("ws", final)).success).toBe(true);
    expect((await fs.promises.stat(chatPath)).ino).not.toBe(inodeBefore);
    const idsOf = () =>
      store
        .query("SELECT id FROM events WHERE ws_id = ? ORDER BY seq, part", ["ws"])
        .map((row) => Number(row.id));
    const kept = idsOf();
    catchUp("ws");
    expect(search(["ws"], "final answer")).toEqual([{ workspaceId: "ws", seq: seqOf(final)! }]);
    // The rows before the placeholder keep their index entries: they were not read again.
    expect(idsOf().slice(0, kept.length)).toEqual(kept);
    expect(idsOf()).toHaveLength(3);
  });

  test("a rewrite that changes rows before the indexed bytes re-reads the whole file", async () => {
    await say("ws", "m1", "kept question about caching");
    await say("ws", "m2", "dropped question about sharding");
    catchUp("ws");
    expect((await fixture.historyService.truncateAfterMessage("ws", "m2")).success).toBe(true);
    // Grow the file past the old indexed bytes, so only the digest can tell the prefix changed.
    await say("ws", "m3", `replacement question about ${"partitioning ".repeat(20)}`);
    catchUp("ws");
    expect(search(["ws"], "sharding")).toEqual([]);
    expect(search(["ws"], "caching")).toHaveLength(1);
    expect(search(["ws"], "partitioning")).toHaveLength(1);
  });

  test("an index whose stored mtimes keep the sub-millisecond fraction stays current", async () => {
    await say("ws", "m1", "indexed under another runtime");
    catchUp("ws");
    store.close();
    // Node keeps the fraction that Bun's statSync drops; this index was written by Node.
    const raw = openSqliteDatabase(dbPath);
    raw.exec("UPDATE watermarks SET chat_mtime = chat_mtime + 0.4");
    raw.close();
    store = HistoryIndexStore.open(dbPath);
    expect(store.catchUp(scopeOf("ws"), 0).coverage).toEqual({
      sessions: 1,
      indexed: 1,
      pending: 0,
    });
  });

  test("a database file that is not SQLite is replaced and rebuilt", async () => {
    await say("ws", "m1", "survivor otter");
    catchUp("ws");
    store.close();
    await fs.promises.writeFile(dbPath, "this is not sqlite".repeat(100));
    store = HistoryIndexStore.open(dbPath);
    catchUp("ws");
    expect(search(["ws"], "otter")).toHaveLength(1);
  });

  // A second backend on the same XUM_ROOT opens the index while this one writes it.
  test("an index another connection is writing opens as it is and is not deleted", async () => {
    await say("ws", "m1", "live index row");
    catchUp("ws");
    const inode = (await fs.promises.stat(dbPath)).ino;
    const writer = openSqliteDatabase(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    try {
      HistoryIndexStore.open(dbPath).close();
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect((await fs.promises.stat(dbPath)).ino).toBe(inode);
    expect(search(["ws"], "live index")).toHaveLength(1);
  });

  // A second backend on the same XUM_ROOT opens the index while this one creates it. Each commit
  // the creator makes is a state that open can land on, whatever the timing.
  test("an open at any point of another connection's creation keeps the index file", async () => {
    const creatingPath = path.join(path.dirname(dbPath), "creating.sqlite");
    const creator = HistoryIndexStore.open(creatingPath);
    try {
      const prefixes = await walCommitPrefixes(`${creatingPath}-wal`);
      expect(prefixes.length).toBeGreaterThan(0);
      for (const [i, prefix] of prefixes.entries()) {
        const seen = path.join(path.dirname(dbPath), `seen-${i}.sqlite`);
        await fs.promises.copyFile(creatingPath, seen);
        await fs.promises.writeFile(`${seen}-wal`, prefix);
        const inode = (await fs.promises.stat(seen)).ino;
        HistoryIndexStore.open(seen).close();
        expect({ commit: i, inode: (await fs.promises.stat(seen)).ino }).toEqual({
          commit: i,
          inode,
        });
      }
    } finally {
      creator.close();
    }
  });

  test("a deleted database file is rebuilt", async () => {
    await say("ws", "m1", "derived index row");
    catchUp("ws");
    store.close();
    await fs.promises.rm(dbPath);
    store = HistoryIndexStore.open(dbPath);
    catchUp("ws");
    expect(search(["ws"], "derived index")).toHaveLength(1);
  });

  test("a torn archive tail is indexed once its row completes", async () => {
    await say("ws", "m1", "rotated first row");
    expect(
      (
        await fixture.historyService.appendManyToHistory("ws", [
          createMuxMessage("summary", "assistant", "Summary", {
            compactionBoundary: true,
            compacted: "user",
            compactionEpoch: 1,
          }),
        ])
      ).success
    ).toBe(true);
    const archivePath = path.join(fixture.config.sessionsDir, "ws", CHAT_ARCHIVE_FILE_NAME);
    const row = JSON.stringify(
      createMuxMessage("late", "user", "late archived marmalade", { historySequence: 50 })
    );
    await fs.promises.appendFile(archivePath, row.slice(0, 20));
    catchUp("ws");
    expect(search(["ws"], "rotated first")).toHaveLength(1);
    expect(search(["ws"], "marmalade")).toEqual([]);
    await fs.promises.appendFile(archivePath, `${row.slice(20)}\n`);
    catchUp("ws");
    expect(search(["ws"], "marmalade")).toEqual([{ workspaceId: "ws", seq: 50 }]);
    expect(search(["ws"], "rotated first")).toHaveLength(1);
  });

  test("coverage reports sessions the budget did not reach", async () => {
    await say("a", "a1", "one");
    await say("b", "b1", "two");
    await say("c", "c1", "three");
    expect(store.catchUp(scopeOf("a", "b", "c"), 0).coverage).toEqual({
      sessions: 3,
      indexed: 0,
      pending: 3,
    });
    expect(catchUp("a", "b", "c")).toEqual({ sessions: 3, indexed: 3, pending: 0 });
  });
});

describe("HistoryIndexStore pending sessions", () => {
  // A query catches its scope up newest first within a budget, so a session can stay pending
  // after a change. Its stored rows then predate that change (a reset, a /clear), so a query
  // must read only the sessions that catchUp names current.
  const pendingAfter = async (change: () => Promise<void>) => {
    await say("b", "b1", "pre-change zanzibar plan");
    await say("c", "c1", "unchanged zanzibar note");
    catchUp("b", "c");
    await change();
    const { coverage, current } = store.catchUp(scopeOf("b", "c"), 0);
    expect(coverage).toEqual({ sessions: 2, indexed: 1, pending: 1 });
    expect(search(current, "zanzibar").map((hit) => hit.workspaceId)).toEqual(["c"]);
    expect(store.catchUp(scopeOf("b", "c"), 60_000).current).toEqual(["b", "c"]);
  };

  test("a session left pending after a reset is not current", async () => {
    await pendingAfter(async () => {
      await append("b", manualReset("reset"));
    });
    expect(search(["b"], "zanzibar")).toEqual([]);
  });

  test("a session left pending after a /clear is not current", async () => {
    await pendingAfter(async () => {
      expect((await fixture.historyService.clearHistory("b")).success).toBe(true);
    });
    expect(search(["b"], "zanzibar")).toEqual([]);
  });
});

describe("HistoryIndexStore queries", () => {
  test("a query no single part satisfies falls back to any of its terms", async () => {
    await say("a", "a1", "the walrus ate the fish");
    await say("a", "a2", "the narwhal swam away");
    catchUp("a");
    const run = (text: string) =>
      searchIndex(store, {
        match: toFtsMatchQuery(text) ?? "",
        anyMatch: toFtsAnyTermQuery(text),
        workspaceIds: ["a"],
        limit: 5,
      });
    const all = run("walrus fish");
    expect([all.match, all.hits.map((hit) => hit.seq)]).toEqual(["all", [0]]);
    const any = run("walrus narwhal");
    expect(any.match).toBe("any");
    expect(any.hits.map((hit) => hit.seq).sort()).toEqual([0, 1]);
    expect(run("walrus unicorn").hits.map((hit) => hit.seq)).toEqual([0]);
  });

  test("ranking puts the session that is about the query first", async () => {
    await say("a", "a1", "ingress timeout on the gateway");
    await say("a", "a2", "the ingress timeout came back after the ingress change");
    await say("b", "b1", "a long note about a gateway and many other topics, with a timeout too");
    catchUp("a", "b");
    expect(search(["a", "b"], "ingress timeout")[0]?.workspaceId).toBe("a");
  });

  test("filters narrow hits and scope excludes other workspaces", async () => {
    const tool: MuxToolPart = {
      type: "dynamic-tool",
      toolCallId: "c1",
      toolName: "bash",
      state: "output-available",
      input: { script: "make widget" },
      output: { output: "widget built" },
    };
    await say("a", "a1", "please build the widget", Date.parse("2026-01-10T00:00:00Z"));
    await append(
      "a",
      createMuxMessage("a2", "assistant", "", { timestamp: Date.parse("2026-02-10T00:00:00Z") }, [
        tool,
      ])
    );
    await append(
      "a",
      createMuxMessage("a3", "user", "widget follow-up from an agent", {
        synthetic: true,
        uiVisible: true,
      })
    );
    await say("other-project", "x1", "widget elsewhere");
    catchUp("a", "other-project");
    expect(search(["a"], "widget")).toHaveLength(3);
    expect(search(["a"], "widget", { toolName: "bash" }).map((hit) => hit.seq)).toEqual([1]);
    expect(search(["a"], "widget", { role: "user" })).toHaveLength(2);
    expect(search(["a"], "widget", { humanOnly: true }).map((hit) => hit.seq)).toEqual([0]);
    expect(
      search(["a"], "widget", { sinceMs: Date.parse("2026-02-01T00:00:00Z") }).map((hit) => hit.seq)
    ).toEqual([1]);
    expect(
      search(["a"], "widget", { untilMs: Date.parse("2026-01-31T00:00:00Z") }).map((hit) => hit.seq)
    ).toEqual([0]);
    expect(search(["a"], "elsewhere")).toEqual([]);
  });

  test("list_sessions pages newest first and read returns parts in order", async () => {
    await say("old", "o1", "old question", Date.parse("2026-01-01T00:00:00Z"));
    await say("new", "n1", "new question", Date.parse("2026-03-01T00:00:00Z"));
    await say("new", "n2", "second new question", Date.parse("2026-03-02T00:00:00Z"));
    catchUp("old", "new");
    const page = listIndexedSessions(store, { workspaceIds: ["old", "new"], limit: 1 });
    expect(
      page.sessions.map((s) => [s.workspaceId, s.partCount, s.humanCount, s.firstAsk])
    ).toEqual([["new", 2, 2, "new question"]]);
    expect(page.next).not.toBeNull();
    const rest = listIndexedSessions(store, {
      workspaceIds: ["old", "new"],
      limit: 1,
      after: page.next,
    });
    expect(rest.sessions.map((s) => s.workspaceId)).toEqual(["old"]);
    expect(rest.next).toBeNull();
    const read = readIndexedParts(store, {
      workspaceId: "new",
      from: { seq: 0, part: 0 },
      limit: 1,
    });
    expect(read.parts.map((p) => p.content)).toEqual(["new question"]);
    expect(read.hasMore).toBe(true);
  });
});

describe("HistoryIndexStore size cap", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const T0 = Date.parse("2026-01-01T00:00:00Z");

  /** `count` user rows at `day`, each with unique words, so every row grows the FTS index. */
  async function seed(workspaceId: string, day: number, count: number, marker: string) {
    const messages = Array.from({ length: count }, (_, i) => {
      const words = Array.from({ length: 80 }, (_, j) => `${workspaceId}d${day}r${i}w${j}`);
      return createMuxMessage(
        `${workspaceId}-${day}-${i}`,
        "user",
        `${marker} ${words.join(" ")}`,
        {
          timestamp: T0 + day * DAY_MS + i,
        }
      );
    });
    expect((await fixture.historyService.appendManyToHistory(workspaceId, messages)).success).toBe(
      true
    );
  }

  const fileSize = async () => (await fs.promises.stat(dbPath)).size;
  const ftsBytes = () => count("SELECT sum(length(block)) AS n FROM events_fts_data");
  const count = (sql: string, ...params: Array<string | number>) =>
    Number(store.query(sql, params)[0]?.n);
  const sessionCounts = (workspaceId: string) =>
    store.query("SELECT part_count, human_count FROM sessions WHERE ws_id = ?", [workspaceId])[0];

  /**
   * old (day 0), mixed (days 1 and 3) and new (day 4) indexed without a cap, then reopened with
   * half of their live bytes as the budget. Returns the budget and the uncapped file size.
   */
  async function evictHalf(): Promise<{
    budget: number;
    uncappedFile: number;
    uncappedFtsBytes: number;
  }> {
    await seed("old", 0, 60, "oldmarker");
    await seed("mixed", 1, 30, "mixedold");
    await seed("mixed", 3, 30, "mixednew");
    await seed("new", 4, 60, "newmarker");
    catchUp("old", "mixed", "new");
    const budget = Math.floor(store.size().liveBytes / 2);
    // Writes sit in the WAL until a checkpoint copies them into the file.
    store.query("PRAGMA wal_checkpoint(TRUNCATE)", []);
    const uncappedFile = await fileSize();
    const uncappedFtsBytes = ftsBytes();
    store.close();
    store = HistoryIndexStore.open(dbPath, { maxBytes: budget });
    // Unchanged files: the catch-up reads nothing, and the cap still applies.
    const coverage = catchUp("old", "mixed", "new");
    expect(store.size().evicting).toBe(false);
    expect(coverage.indexedSince).toBe(store.size().horizonTs!);
    return { budget, uncappedFile, uncappedFtsBytes };
  }

  test("an index over budget drops its oldest rows, keeps the newest and shrinks its file", async () => {
    const { budget, uncappedFile, uncappedFtsBytes } = await evictHalf();
    const horizon = store.size().horizonTs!;
    expect(store.size().liveBytes).toBeLessThanOrEqual(budget);
    expect(count("SELECT count(*) AS n FROM events WHERE ts IS NULL OR ts < ?", horizon)).toBe(0);
    // The oldest go first and the newest stay. The cut lands near 80% of the budget, past it
    // here, where the schema's fixed pages are a large share of so small an index.
    expect(horizon).toBeGreaterThan(T0 + 1 * DAY_MS + 29);
    expect(search(["old", "mixed", "new"], "oldmarker")).toEqual([]);
    expect(search(["old", "mixed", "new"], "mixedold")).toEqual([]);
    expect(search(["new"], "newd4r59w0")).toHaveLength(1);
    // The delete trigger kept the FTS index in step with its rows: no hit without a row.
    expect(count("SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH 'oldmarker'")).toBe(
      0
    );
    store.query("INSERT INTO events_fts(events_fts) VALUES ('integrity-check')", []);
    // The FTS index shrank with its rows (more than half of them went).
    expect(ftsBytes()).toBeLessThan(uncappedFtsBytes / 2);
    // Aggregates follow the rows: an emptied session leaves list_sessions.
    const mixedRows = count("SELECT count(*) AS n FROM events WHERE ws_id = 'mixed'");
    expect(sessionCounts("mixed")).toEqual({ part_count: mixedRows, human_count: mixedRows });
    expect(sessionCounts("old")).toEqual({ part_count: 0, human_count: 0 });
    const listed = listIndexedSessions(store, { workspaceIds: ["old", "mixed", "new"], limit: 10 });
    expect(listed.sessions.map((s) => s.workspaceId)).not.toContain("old");
    // Freed pages left the file: eviction's own checkpoint truncated it.
    const cappedFile = await fileSize();
    expect(cappedFile).toBeLessThan(uncappedFile);
    expect(cappedFile).toBeLessThanOrEqual(budget);
  });

  test("a second connection obeys the horizon another one stored after it opened", async () => {
    // Another backend on the same XUM_ROOT: opened before the eviction, so it never saw it.
    const other = HistoryIndexStore.open(dbPath);
    try {
      await evictHalf();
      const horizon = store.size().horizonTs!;
      await say("new", "late-old", "lateoldmarker", T0);
      const chatPath = path.join(fixture.config.sessionsDir, "mixed", CHAT_FILE_NAME);
      const text = await fs.promises.readFile(chatPath, "utf8");
      await fs.promises.writeFile(chatPath, text.replace("mixedold", "mixedrewritten"));
      expect(other.catchUp(scopeOf("mixed", "new"), 60_000).coverage.indexedSince).toBe(horizon);
      expect(count("SELECT count(*) AS n FROM events WHERE ts IS NULL OR ts < ?", horizon)).toBe(0);
      expect(search(["mixed", "new"], "lateoldmarker")).toEqual([]);
    } finally {
      other.close();
    }
  });

  test("the horizon survives a reopen and a rewritten or appended file brings no older row back", async () => {
    await evictHalf();
    const horizon = store.size().horizonTs!;
    const mixedRows = count("SELECT count(*) AS n FROM events WHERE ws_id = 'mixed'");
    store.close();
    // A larger budget does not move the horizon back.
    store = HistoryIndexStore.open(dbPath);
    expect(store.size().horizonTs).toBe(horizon);
    expect(catchUp("mixed").indexedSince).toBe(horizon);
    // Rewriting the start of chat.jsonl forces a re-index of the whole file.
    const chatPath = path.join(fixture.config.sessionsDir, "mixed", CHAT_FILE_NAME);
    const text = await fs.promises.readFile(chatPath, "utf8");
    await fs.promises.writeFile(chatPath, text.replace("mixedold", "mixedrewritten"));
    // Appended rows older than the horizon or without a time stay out too.
    await say("new", "late-old", "lateoldmarker", T0);
    await append("new", createMuxMessage("late-untimed", "user", "untimedmarker"));
    await say("new", "late-new", "latenewmarker", T0 + 10 * DAY_MS);
    catchUp("mixed", "new");
    expect(count("SELECT count(*) AS n FROM events WHERE ts IS NULL OR ts < ?", horizon)).toBe(0);
    expect(search(["mixed"], "mixedrewritten")).toEqual([]);
    expect(count("SELECT count(*) AS n FROM events WHERE ws_id = 'mixed'")).toBe(mixedRows);
    expect(sessionCounts("mixed")).toEqual({ part_count: mixedRows, human_count: mixedRows });
    expect(search(["new"], "lateoldmarker")).toEqual([]);
    expect(search(["new"], "untimedmarker")).toEqual([]);
    expect(search(["new"], "latenewmarker")).toHaveLength(1);
  });
});
