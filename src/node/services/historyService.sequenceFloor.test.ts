import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as net from "net";
import * as path from "path";
import { HISTORY_SEQUENCE_FLOOR_FILE_NAME } from "@/common/constants/paths";
import { createMuxMessage } from "@/common/types/message";
import { HistoryService } from "./historyService";
import type { SessionFiles } from "./sessionFiles/sessionFiles";
import { createTestHistoryService } from "./testHistoryService";

// historySequence values are never reused in a workspace: memory citations
// (`<workspaceId>:<historySequence>`) and `[id: N]` markers must keep naming the same row,
// or fail as missing, after clears, truncations, deletes, renames and restarts.

const ws = "floor-ws";

describe("historySequence floor", () => {
  let store: Awaited<ReturnType<typeof createTestHistoryService>>;
  beforeEach(async () => {
    store = await createTestHistoryService();
  });
  afterEach(async () => {
    await store.cleanup();
  });

  const restart = () => new HistoryService(store.config, store.files);
  const floorPath = (workspaceId = ws) =>
    path.join(store.config.sessionsDir, workspaceId, HISTORY_SEQUENCE_FLOOR_FILE_NAME);

  /** Seeds rows m0..m2 (sequences 0..2). */
  async function seed(service: HistoryService = store.historyService): Promise<void> {
    for (const id of ["m0", "m1", "m2"]) {
      const appended = await service.appendToHistory(
        ws,
        createMuxMessage(id, id === "m1" ? "assistant" : "user", id)
      );
      expect(appended.success).toBe(true);
    }
  }

  async function nextSequence(service: HistoryService, workspaceId = ws): Promise<number> {
    const message = createMuxMessage(`next-${Math.random()}`, "user", "next");
    const appended = await service.appendToHistory(workspaceId, message);
    expect(appended.success).toBe(true);
    const sequence = message.metadata?.historySequence;
    if (sequence === undefined) throw new Error("append must assign a historySequence");
    return sequence;
  }

  const removals = {
    "full clear": (service: HistoryService) => service.truncateHistory(ws, 1.0),
    "compaction full clear": (service: HistoryService) =>
      service.withHistoryScanLocks(ws, async () => ({
        success: await service.clearCompactionHistoryUnderHistoryLock(
          ws,
          1,
          () => true,
          () => Promise.resolve(),
          () => undefined
        ),
      })),
    "edit truncation": (service: HistoryService) => service.truncateAfterMessage(ws, "m1"),
    "delete of the last row": (service: HistoryService) => service.deleteMessage(ws, "m2"),
    "batch delete of the last rows": (service: HistoryService) =>
      service.deleteMessages(ws, ["m1", "m2"]),
  } as const;

  for (const [name, remove] of Object.entries(removals)) {
    test(`${name} never hands a removed sequence to the next row in the same process`, async () => {
      await seed();
      expect((await remove(store.historyService)).success).toBe(true);
      expect(await nextSequence(store.historyService)).toBe(3);
    });

    test(`${name} in a fresh process never hands out a removed sequence after a restart`, async () => {
      await seed();
      // The removing process has no cached counter: only disk tells it what was assigned.
      expect((await remove(restart())).success).toBe(true);
      expect(await nextSequence(restart())).toBe(3);
    });
  }

  test.each([
    ["not JSON", "{oops"],
    ["a negative floor", JSON.stringify({ next: -5 })],
    ["a fractional floor", JSON.stringify({ next: 1.5 })],
    // Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05: only safe integers count, and
    // (2026-12-11) a next of exactly 2^53, below.
    ["an unsafe floor past 2^53", JSON.stringify({ next: 2 ** 53 + 2 })],
    ["a huge floor", JSON.stringify({ next: 1e300 })],
    ["a missing field", JSON.stringify({})],
    ["an oversized file", JSON.stringify({ next: 1, pad: "x".repeat(1024) })],
  ])(
    "a floor file with %s reads as no floor and is rewritten by the next removal",
    async (_, bytes) => {
      await seed();
      await fs.writeFile(floorPath(), bytes);
      // Allocation still starts above the persisted rows; startup never fails on the file.
      expect(await nextSequence(restart())).toBe(3);
      expect((await restart().truncateHistory(ws, 1.0)).success).toBe(true);
      expect(JSON.parse(await fs.readFile(floorPath(), "utf8"))).toEqual({ next: 4 });
      expect(await nextSequence(restart())).toBe(4);
    }
  );

  // Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11 (Option B): a floor whose next is
  // exactly 2^53 means every safe sequence is taken. Removing the row at Number.MAX_SAFE_INTEGER
  // writes that floor, so a restarted service refuses what the live one refuses.
  describe("the floor at 2^53", () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const append = (service: HistoryService, historySequence?: number) =>
      service.appendToHistory(
        ws,
        createMuxMessage(`m-${Math.random()}`, "user", "m", {
          ...(historySequence === undefined ? {} : { historySequence }),
        })
      );
    /** Both appends are refused: one with no sequence, and one at Number.MAX_SAFE_INTEGER. */
    async function expectEveryAppendRefused(service: HistoryService): Promise<void> {
      expect((await append(service)).success).toBe(false);
      expect((await append(service, MAX)).success).toBe(false);
    }

    test.each([
      ["deleteMessages", (service: HistoryService) => service.deleteMessages(ws, ["max"])],
      [
        "truncateAfterMessage",
        (service: HistoryService) => service.truncateAfterMessage(ws, "max"),
      ],
      ["truncateHistory", (service: HistoryService) => service.truncateHistory(ws, 1.0)],
    ])(
      "%s removes the row at Number.MAX_SAFE_INTEGER, and live and restarted services refuse it",
      async (_, remove) => {
        await seed();
        const max = createMuxMessage("max", "assistant", "max", { historySequence: MAX });
        expect((await store.historyService.appendToHistory(ws, max)).success).toBe(true);
        expect((await remove(store.historyService)).success).toBe(true);
        await expectEveryAppendRefused(store.historyService);
        await expectEveryAppendRefused(restart());
      }
    );

    test("a floor file of exactly 2^53 takes every safe sequence, and a removal keeps it", async () => {
      await seed();
      await fs.writeFile(floorPath(), JSON.stringify({ next: 2 ** 53 }));
      await expectEveryAppendRefused(restart());
      expect((await restart().truncateHistory(ws, 1.0)).success).toBe(true);
      await expectEveryAppendRefused(restart());
    });

    test("a floor of Number.MAX_SAFE_INTEGER still leaves that one sequence", async () => {
      await seed();
      await fs.writeFile(floorPath(), JSON.stringify({ next: MAX }));
      expect(await nextSequence(restart())).toBe(MAX);
      await expectEveryAppendRefused(restart());
    });
  });

  // Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05: allocation counts only safe
  // non-negative sequences, so a row holding 1e300 (where n + 1 === n) never repeats one.
  test.each([
    ["2^53", 2 ** 53],
    ["1e300", 1e300],
  ])("a row holding the unsafe sequence %s counts for nothing", async (_, unsafe) => {
    await seed();
    const chatPath = path.join(store.config.sessionsDir, ws, "chat.jsonl");
    const row = createMuxMessage("huge", "user", "huge", { historySequence: unsafe });
    await fs.appendFile(chatPath, JSON.stringify({ ...row, workspaceId: ws }) + "\n");
    const service = restart();
    expect(await nextSequence(service)).toBe(3);
    expect(await nextSequence(service)).toBe(4);
  });

  // The counter a removal leaves follows the same decision: a kept row at 1e300 counts for
  // nothing, so the next append takes the sequence after the newest safe one. The historyLoad
  // tear test removes only chat.jsonl's newest row; this covers each removal that keeps rows.
  test.each([
    ["a delete", "chat", (service: HistoryService) => service.deleteMessage(ws, "m3")],
    ["a batch delete", "chat", (service: HistoryService) => service.deleteMessages(ws, ["m3"])],
    [
      "an edit truncation",
      "chat",
      (service: HistoryService) => service.truncateAfterMessage(ws, "m3"),
    ],
    [
      "an edit truncation in the archive",
      "archive",
      (service: HistoryService) => service.truncateAfterMessage(ws, "m3"),
    ],
    ["a partial truncation", "chat", (service: HistoryService) => service.truncateHistory(ws, 0.5)],
  ] as const)(
    "%s that keeps a row at 1e300 leaves the next sequence safe",
    async (_, file, remove) => {
      await seed();
      const sessionDir = path.join(store.config.sessionsDir, ws);
      const huge = createMuxMessage("huge", "user", "huge", { historySequence: 1e300 });
      await fs.appendFile(
        path.join(sessionDir, "chat.jsonl"),
        JSON.stringify({ ...huge, workspaceId: ws }) + "\n"
      );
      const m3 = createMuxMessage("m3", "user", "m3");
      expect((await store.historyService.appendToHistory(ws, m3)).success).toBe(true);
      expect(m3.metadata?.historySequence).toBe(3);
      if (file === "archive")
        await fs.rename(
          path.join(sessionDir, "chat.jsonl"),
          path.join(sessionDir, "chat-archive.jsonl")
        );
      expect((await remove(store.historyService)).success).toBe(true);
      const kept = await store.historyService.getHistoryFromLatestBoundary(ws);
      expect(kept.success && kept.data.map((message) => message.id)).toContain("huge");
      expect(await nextSequence(store.historyService)).toBe(4);
    }
  );

  test.each([
    ["2^53", 2 ** 53],
    ["1e300", 1e300],
  ])("an explicit unsafe sequence %s is refused with the files unchanged", async (_, unsafe) => {
    await seed();
    const chatPath = path.join(store.config.sessionsDir, ws, "chat.jsonl");
    const before = await fs.readFile(chatPath);
    const message = createMuxMessage("unsafe", "user", "unsafe", { historySequence: unsafe });
    expect((await store.historyService.appendToHistory(ws, message)).success).toBe(false);
    expect(await fs.readFile(chatPath)).toEqual(before);
    expect(await nextSequence(store.historyService)).toBe(3);
  });

  test("a floor directory in place of the file does not break allocation", async () => {
    await seed();
    await fs.mkdir(floorPath());
    expect(await nextSequence(restart())).toBe(3);
  });

  // macOS fails the open of a socket with EOPNOTSUPP, not Linux's ENXIO (the open(2) man page),
  // so a socket at the floor path there must read as no floor too.
  test("an open of the floor that fails with EOPNOTSUPP does not break allocation", async () => {
    await seed();
    const files: typeof store.files = {
      ...store.files,
      promises: {
        ...store.files.promises,
        open: ((target, ...rest) =>
          String(target) === floorPath()
            ? Promise.reject(
                Object.assign(new Error("EOPNOTSUPP: operation not supported on socket, open"), {
                  code: "EOPNOTSUPP",
                })
              )
            : store.files.promises.open(target, ...rest)) as typeof store.files.promises.open,
      },
    };
    expect(await nextSequence(new HistoryService(store.config, files))).toBe(3);
  });

  // No open reads a Unix socket (ENXIO), and a socket holds no floor, so it reads as none.
  test("a socket in place of the floor file does not break allocation", async () => {
    await seed();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(floorPath(), resolve));
    try {
      expect(await nextSequence(restart())).toBe(3);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // readHistorySequenceFloor opens the floor with O_NOFOLLOW, so a floor written through a link
  // would reserve nothing, and the write would change a file outside the session.
  test("a removal replaces a link at the floor path instead of writing through it", async () => {
    await seed();
    const target = path.join(store.config.sessionsDir, "elsewhere.json");
    await fs.writeFile(target, "keep");
    await fs.symlink(target, floorPath());
    expect((await restart().truncateHistory(ws, 1.0)).success).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("keep");
    expect((await fs.lstat(floorPath())).isSymbolicLink()).toBe(false);
    expect(await nextSequence(restart())).toBe(3);
  });

  // Only a missing floor path is no floor. A link whose lstat fails must not look absent: the
  // removal would write through it, the floor would read as none, and it would return Ok.
  test("a removal whose lstat of a link at the floor path fails returns Err and never writes through it", async () => {
    await seed();
    const target = path.join(store.config.sessionsDir, "elsewhere.json");
    await fs.writeFile(target, "keep");
    await fs.symlink(target, floorPath());
    const lstat = store.files.promises.lstat.bind(store.files.promises);
    const files: SessionFiles = {
      ...store.files,
      promises: {
        ...store.files.promises,
        lstat: (async (file: string, ...rest: unknown[]) => {
          if (path.basename(String(file)) === HISTORY_SEQUENCE_FLOOR_FILE_NAME)
            throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
          return (lstat as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
        }) as SessionFiles["promises"]["lstat"],
      },
    };
    const removed = await new HistoryService(store.config, files).truncateHistory(ws, 1.0);
    expect(removed.success).toBe(false);
    expect(await fs.readFile(target, "utf8")).toBe("keep");
  });

  test("a removal replaces an empty directory at the floor path", async () => {
    await seed();
    await fs.mkdir(floorPath());
    expect((await restart().truncateHistory(ws, 1.0)).success).toBe(true);
    expect(await nextSequence(restart())).toBe(3);
  });

  // Rotation reserves the sequences it seals in the floor, and no floor holds one past
  // Number.MAX_SAFE_INTEGER. Sealing the maximum ahead of a lower row would leave nothing that
  // counts it, so rotation leaves both files as they are there (Decision by Thomas Kosiewski,
  // 2026-12-11), and rotates every other layout at the maximum.
  describe("rotation at Number.MAX_SAFE_INTEGER", () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const sessionFile = (name: string) => path.join(store.config.sessionsDir, ws, name);
    const row = (id: string, historySequence: number) =>
      JSON.stringify({ ...createMuxMessage(id, "user", id, { historySequence }), workspaceId: ws });
    // A tool row with no parts is no row, whatever sequence its metadata holds.
    const noRow = (id: string, historySequence: number) =>
      JSON.stringify({ id, role: "tool", parts: [], metadata: { historySequence } });
    const boundary = JSON.stringify({
      ...createMuxMessage("boundary", "assistant", "Compacted context", {
        compacted: "user",
        compactionBoundary: true,
        compactionEpoch: 1,
      }),
      workspaceId: ws,
    });
    async function load(sealed: string[]): Promise<{ chat: string; archive: string | null }> {
      await fs.mkdir(sessionFile(""), { recursive: true });
      await fs.writeFile(sessionFile("chat.jsonl"), [...sealed, boundary].join("\n") + "\n");
      expect((await restart().getHistoryFromLatestBoundary(ws)).success).toBe(true);
      return {
        chat: await fs.readFile(sessionFile("chat.jsonl"), "utf8"),
        archive: await fs.readFile(sessionFile("chat-archive.jsonl"), "utf8").catch(() => null),
      };
    }
    const appendAtMax = (service: HistoryService) =>
      service.appendToHistory(
        ws,
        createMuxMessage("again", "user", "again", { historySequence: MAX })
      );

    test("the maximum sealed ahead of a lower row stays in chat.jsonl and stays taken", async () => {
      const sealed = [row("max", MAX), row("lower", 5)];
      const files = await load(sealed);
      expect(files).toEqual({ chat: [...sealed, boundary].join("\n") + "\n", archive: null });
      expect((await appendAtMax(restart())).success).toBe(false);
    });

    test.each([
      ["sealed last", [row("lower", 5), row("max", MAX)]],
      ["sealed twice", [row("max", MAX), row("max-again", MAX)]],
      ["ahead of a row with an unsafe sequence", [row("max", MAX), row("unsafe", -1)]],
      ["ahead of a line that is no row", [row("max", MAX), noRow("tool", 5)]],
      ["held by a line that is no row", [noRow("tool", MAX), row("lower", 5)]],
    ])("the maximum %s rotates", async (_name, sealed) => {
      const files = await load(sealed);
      expect(files).toEqual({ chat: boundary + "\n", archive: sealed.join("\n") + "\n" });
    });
  });

  test("workspace rename carries the floor to the new id", async () => {
    await seed();
    expect((await store.historyService.truncateHistory(ws, 1.0)).success).toBe(true);
    const renamed = `${ws}-renamed`;
    await fs.rename(
      path.join(store.config.sessionsDir, ws),
      path.join(store.config.sessionsDir, renamed)
    );
    const service = restart();
    expect((await service.migrateWorkspaceId(ws, renamed)).success).toBe(true);
    expect(await nextSequence(service, renamed)).toBe(3);
    expect(await nextSequence(restart(), renamed)).toBe(4);
  });
});
