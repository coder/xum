import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMuxMessage } from "@/common/types/message";
import type { ProjectConfig, ProjectsConfig } from "@/common/types/project";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { toFtsMatchQuery } from "./ftsQuery";
import { listIndexedSessions } from "./historyIndexQueries";
import { HistoryIndexService } from "./historyIndexService";
import { HistoryIndexStore } from "./historyIndexStore";

// Through the real worker thread (Bun loads historyIndexWorker.ts), real transcripts written by a
// real HistoryService. Config is plain input data: the projects map the service reads.
let fixture: Awaited<ReturnType<typeof createTestHistoryService>>;
let service: HistoryIndexService;

const projects: ProjectsConfig["projects"] = new Map<string, ProjectConfig>([
  [
    "/repo-a",
    {
      workspaces: [
        { path: "/w/a1", id: "a1", name: "a1", title: "Fix the lock" },
        {
          path: "/w/a2",
          id: "a2",
          name: "a2",
          parentWorkspaceId: "a1",
          agentId: "explore",
          archivedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  ],
  ["/repo-b", { workspaces: [{ path: "/w/b1", id: "b1", name: "b1" }] }],
  [
    "_multi",
    {
      workspaces: [
        {
          path: "/w/m1",
          id: "m1",
          name: "m1",
          projects: [
            { projectPath: "/repo-a", projectName: "repo-a" },
            { projectPath: "/repo-b", projectName: "repo-b" },
          ],
        },
      ],
    },
  ],
]);

beforeEach(async () => {
  fixture = await createTestHistoryService();
  service = new HistoryIndexService(
    {
      rootDir: fixture.config.rootDir,
      sessionsDir: fixture.config.sessionsDir,
      loadConfigOrDefault: (): ProjectsConfig => ({ projects }),
    },
    () => true
  );
  for (const [workspaceId, text] of [
    ["a1", "the stale server.lock again"],
    ["a2", "sub-agent found the server.lock owner"],
    ["b1", "server.lock in another project"],
    ["m1", "multi-project server.lock note"],
  ]) {
    const message = createMuxMessage(`${workspaceId}-1`, "user", text);
    expect((await fixture.historyService.appendToHistory(workspaceId, message)).success).toBe(true);
  }
});

afterEach(async () => {
  await service.dispose();
  await fixture.cleanup();
});

describe("HistoryIndexService", () => {
  test("project scope holds the caller's project only, archived and sub-agent rows included", () => {
    expect(service.projectScope("a1")?.map((entry) => entry.workspaceId)).toEqual([
      "a1",
      "a2",
      "m1",
    ]);
    expect(service.projectScope("b1")?.map((entry) => entry.workspaceId)).toEqual(["b1"]);
    expect(service.projectScope("unknown")).toBeNull();
  });

  test("searches, lists and reads through the worker", async () => {
    const scope = service.projectScope("a1");
    if (scope == null) throw new Error("scope");
    const found = await service.search(scope, {
      match: toFtsMatchQuery("server.lock") ?? "",
      limit: 10,
    });
    expect(found.coverage).toEqual({ sessions: 3, indexed: 3, pending: 0 });
    expect(found.hits.map((hit) => hit.workspaceId).sort()).toEqual(["a1", "a2", "m1"]);
    expect(found.hits.find((hit) => hit.workspaceId === "a1")?.title).toBe("Fix the lock");

    const listed = await service.listSessions(scope, { limit: 10 });
    const child = listed.sessions.find((session) => session.workspaceId === "a2");
    expect(child).toMatchObject({
      parentWorkspaceId: "a1",
      agentId: "explore",
      archivedAt: "2026-01-01T00:00:00.000Z",
      humanCount: 1,
    });

    const read = await service.read(scope, {
      workspaceId: "a2",
      from: { seq: 0, part: 0 },
      limit: 5,
    });
    expect(read.parts.map((part) => part.content)).toEqual([
      "sub-agent found the server.lock owner",
    ]);
  });

  test("a removal hint deletes the workspace's rows from the index file", async () => {
    const scope = service.projectScope("a1");
    if (scope == null) throw new Error("scope");
    const match = toFtsMatchQuery("owner") ?? "";
    expect((await service.search(scope, { match, limit: 10 })).hits).toHaveLength(1);
    // Workspace removal deletes the session directory, then emits the hint.
    await fs.promises.rm(path.join(fixture.config.sessionsDir, "a2"), { recursive: true });
    service.noteWorkspaceRemoved("a2");
    // Shutdown queues behind the removal on the worker, so the file is final afterwards.
    await service.dispose();
    const store = HistoryIndexStore.open(
      path.join(fixture.config.rootDir, "index", "history.sqlite")
    );
    try {
      const listed = listIndexedSessions(store, { workspaceIds: ["a1", "a2"], limit: 10 });
      expect(listed.sessions.map((session) => session.workspaceId)).toEqual(["a1"]);
    } finally {
      store.close();
    }
  });

  test("eviction a backfill left unfinished keeps running until the index is within budget", async () => {
    // A one-byte cap drops every row, and a zero slice gives each catch-up one eviction step:
    // the backfill's only slice (every session indexed) moves the horizon and stops.
    const capped = new HistoryIndexService(
      {
        rootDir: fixture.config.rootDir,
        sessionsDir: fixture.config.sessionsDir,
        loadConfigOrDefault: (): ProjectsConfig => ({ projects }),
      },
      () => true,
      { limits: { maxBytes: 1, evictionSliceMs: 0 } }
    );
    const dbPath = path.join(fixture.config.rootDir, "index", "history.sqlite");
    let observer: HistoryIndexStore | null = null;
    try {
      capped.startBackfill();
      // No completion signal crosses the worker boundary, so a second connection watches the
      // stored eviction state, with a deadline.
      const deadline = performance.now() + 10_000;
      for (;;) {
        const created = await fs.promises.stat(dbPath).then(
          () => true,
          () => false
        );
        if (observer == null && created) observer = HistoryIndexStore.open(dbPath);
        const size = observer?.size();
        if (size?.horizonTs != null && !size.evicting) break;
        if (performance.now() > deadline)
          throw new Error(`eviction did not finish: ${JSON.stringify(size)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(observer?.query("SELECT count(*) AS n FROM events", [])).toEqual([{ n: 0 }]);
    } finally {
      observer?.close();
      await capped.dispose();
    }
  }, 15_000);

  test("dispose settles within its grace while a slow catch-up runs", async () => {
    const graceMs = 100;
    const slow = new HistoryIndexService(
      {
        rootDir: fixture.config.rootDir,
        sessionsDir: fixture.config.sessionsDir,
        loadConfigOrDefault: (): ProjectsConfig => ({ projects }),
      },
      () => false,
      { shutdownGraceMs: graceMs }
    );
    // b1's chat.jsonl is large enough that its first catch-up takes seconds.
    const words = Array.from({ length: 6_000 }, (_, i) => `word${i}`).join(" ");
    const rows = Array.from(
      { length: 400 },
      (_, seq) =>
        JSON.stringify({
          id: `big-${seq}`,
          role: "assistant",
          parts: [{ type: "text", text: `${seq} ${words}` }],
          metadata: { historySequence: seq + 1 },
        }) + "\n"
    );
    await fs.promises.appendFile(
      path.join(fixture.config.sessionsDir, "b1", "chat.jsonl"),
      rows.join("")
    );
    const a1 = service.projectScope("a1") ?? [];
    const b1 = service.projectScope("b1") ?? [];
    const match = toFtsMatchQuery("server.lock") ?? "";
    // The worker is idle after this, so the next request starts at once.
    expect((await slow.search(a1, { match, limit: 5 })).hits.length).toBeGreaterThan(0);
    const busy = slow.search(b1, { match, limit: 5 }).catch((error: unknown) => error);
    const started = performance.now();
    await slow.dispose();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(graceMs + 900);
    // The cut-off request fails, and the disposed service takes no more.
    expect(await busy).toBeInstanceOf(Error);
    const afterDispose = await slow
      .search(a1, { match, limit: 5 })
      .catch((error: unknown) => error);
    expect(afterDispose).toBeInstanceOf(Error);
    expect((afterDispose as Error).message).toContain("disposed");
    // dispose() does not wait for terminate() to stop the busy thread, so the database is not
    // read here; the rollback is checked against the built app under Electron.
  });
});
