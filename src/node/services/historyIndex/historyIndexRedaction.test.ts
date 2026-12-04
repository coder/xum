import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMuxMessage, type MuxToolPart } from "@/common/types/message";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { toFtsMatchQuery } from "./ftsQuery";
import { listIndexedSessions, readIndexedParts, searchIndex } from "./historyIndexQueries";
import { HistoryIndexStore, type ScopeEntry } from "./historyIndexStore";
import { INDEX_TOOL_INPUT_MAX_CHARS } from "./projection";

// Secrets are redacted once, when a part is written to the index, so they never reach
// history.sqlite. Redacting at output instead failed: FTS5 snippet marks land inside a matched
// token (`ghp_«abc…»`), and the redactor no longer recognizes it.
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

// Fake credentials in shapes redactSecretLike knows, each with the distinctive body that must
// never be stored.
const GITHUB_BODY = "abcdefghijklmnopqrstuvwxyz0123456789";
const SECRETS: Array<{ label: string; secret: string; body: string }> = [
  { label: "a GitHub token", secret: `ghp_${GITHUB_BODY}`, body: GITHUB_BODY },
  {
    label: "an Anthropic key",
    secret: `sk-ant-api03-${"Q".repeat(20)}-${"z".repeat(40)}AA`,
    body: "z".repeat(40),
  },
  { label: "an AWS key", secret: "AKIAABCDEFGHIJKLMNOP", body: "ABCDEFGHIJKLMNOP" },
  { label: "a password", secret: "password=Hunter2Secret!", body: "Hunter2Secret" },
];

function scopeOf(workspaceId: string, title: string | null = null): ScopeEntry[] {
  return [
    {
      workspaceId,
      sessionDir: path.join(fixture.config.sessionsDir, workspaceId),
      meta: {
        projectPath: "/repo",
        title,
        name: workspaceId,
        agentId: null,
        parentWorkspaceId: null,
        createdAt: null,
        archivedAt: null,
      },
    },
  ];
}

/** Every byte SQLite wrote for the index (the database and its write-ahead log), as text. */
async function databaseText(): Promise<string> {
  const files = await Promise.all(
    ["", "-wal"].map((suffix) => fs.promises.readFile(dbPath + suffix).catch(() => Buffer.alloc(0)))
  );
  return files.map((bytes) => bytes.toString()).join("");
}

const hits = (query: string) =>
  searchIndex(store, { match: toFtsMatchQuery(query) ?? "", workspaceIds: ["ws"], limit: 5 }).hits;

describe("history index redaction", () => {
  for (const { label, secret, body } of SECRETS) {
    test(`${label} never reaches the index`, async () => {
      const text = `words before the token ${secret} and after it`;
      const message = createMuxMessage("m1", "user", text);
      expect((await fixture.historyService.appendToHistory("ws", message)).success).toBe(true);
      store.catchUp(scopeOf("ws", `Deploy with ${secret}`), 60_000);

      expect(hits(body)).toEqual([]);
      expect(hits(secret)).toEqual([]);
      const [hit] = hits("token");
      expect(hit?.snippet).toContain("[redacted]");
      const session = listIndexedSessions(store, { workspaceIds: ["ws"], limit: 1 }).sessions[0];
      expect(`${session?.title ?? ""} ${session?.firstAsk ?? ""}`).not.toContain(body);
      store.close();
      expect(await databaseText()).not.toContain(body);
      store = HistoryIndexStore.open(dbPath);
    });
  }

  test("a secret that crosses the tool input clip is not kept as a readable prefix", async () => {
    const secret = SECRETS[0].secret;
    // The clip falls inside the token: a cut before redaction would keep `ghp_abcdefg`.
    const script = `${"x".repeat(INDEX_TOOL_INPUT_MAX_CHARS - 12)} ${secret} tail`;
    const tool: MuxToolPart = {
      type: "dynamic-tool",
      toolCallId: "c1",
      toolName: "bash",
      state: "output-available",
      input: script,
      output: { output: `echo ${secret}` },
    };
    const message = createMuxMessage("a1", "assistant", "", undefined, [tool]);
    expect((await fixture.historyService.appendToHistory("ws", message)).success).toBe(true);
    store.catchUp(scopeOf("ws"), 60_000);
    const [part] = readIndexedParts(store, {
      workspaceId: "ws",
      from: { seq: 0, part: 0 },
      limit: 5,
    }).parts;
    expect(part?.content).toContain("[clipped");
    expect(part?.content).not.toContain("ghp_abc");
    expect(part?.content).not.toContain(GITHUB_BODY.slice(0, 8));
  });
});
