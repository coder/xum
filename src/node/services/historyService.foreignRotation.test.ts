/**
 * Two backends on one Xum home (the desktop app beside `xum server`, docs/config/server-access.mdx)
 * share chat.jsonl and chat-archive.jsonl. A rotation moves the sealed rows in two steps under the
 * history write lock: it appends them to the archive, then rewrites chat.jsonl without them. A read
 * on the other backend that combines both files must see them as they were before that rotation or
 * after it. Between its steps each sealed row is in both files, and a forward read whose archive
 * part ends before the rotation and whose chat.jsonl part starts after it sees them in neither.
 * A backend that crashes inside a truncation leaves the archive and chat.jsonl of two different
 * histories until a backend recovers them, and a read must see the recovered one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Config } from "@/node/config";
import type { HistoryService } from "./historyService";
import {
  backend,
  boundary,
  crashingTruncateRecovery,
  gate,
  type Hooks,
} from "./historyService.foreignBackend.testHarness";

const WS = "ws-foreign-rotation";

describe("reads during another backend's rotation", () => {
  let tempDir: string;
  let archivePath: string;
  let chatPath: string;
  let hooksA: Hooks;
  let hooksB: Hooks;
  let config: Config;
  let a: HistoryService;
  let b: HistoryService;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-foreign-rotation-"));
    config = new Config(tempDir);
    archivePath = path.join(config.sessionsDir, WS, "chat-archive.jsonl");
    chatPath = path.join(config.sessionsDir, WS, "chat.jsonl");
    hooksA = {};
    hooksB = {};
    a = backend(config, WS, hooksA);
    b = backend(config, WS, hooksB);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const ids = (messages: readonly MuxMessage[]) => messages.map((message) => message.id);

  const fullRead = async (direction: "forward" | "backward") => {
    const rows: MuxMessage[] = [];
    const read = await a.iterateFullHistory(WS, direction, (chunk) => {
      rows.push(...chunk);
    });
    expect(read).toEqual({ success: true, data: undefined });
    return ids(rows);
  };

  const seed = async (messages: readonly MuxMessage[]) => {
    for (const message of messages) {
      expect((await b.appendToHistory(WS, message)).success).toBe(true);
    }
  };

  /**
   * Runs `read` on backend A while the rotation of B's boundary `boundaryId` sits between its
   * archive append and its chat.jsonl rewrite. B goes on once A's read has either settled or
   * asked for the history write lock, which B holds until its rewrite.
   */
  async function readInsideForeignRotation<T>(
    read: () => Promise<T>,
    boundaryId = "C2"
  ): Promise<T> {
    const step = gate();
    hooksB.afterClose = (file, flags) =>
      file === archivePath && flags === "a+" ? step.pass() : undefined;
    const rotation = b.appendToHistory(WS, boundary(boundaryId));
    await step.reached;
    const asked = new Promise<void>((resolve) => (hooksA.onWriteLock = resolve));
    const reading = read();
    await Promise.race([reading, asked]);
    step.release();
    expect((await rotation).success).toBe(true);
    return reading;
  }

  /**
   * Runs `read` on backend A and stops it after it has read archive bytes, before it next touches
   * chat.jsonl; B's whole rotation runs there. A read that never reaches that point runs alone.
   * B's rotation must not wait for A's read (see the Windows note below).
   */
  async function readAcrossForeignRotation<T>(read: () => Promise<T>): Promise<T> {
    const step = gate();
    let archiveRead = false;
    hooksA.beforeAccess = (file) => {
      if (file === archivePath) archiveRead = true;
      else if (file === chatPath && archiveRead) {
        hooksA.beforeAccess = undefined;
        return step.pass();
      }
    };
    const reading = read();
    await Promise.race([reading, step.reached]);
    expect((await b.appendToHistory(WS, boundary("C2"))).success).toBe(true);
    step.release();
    return reading;
  }

  describe("after a first compaction", () => {
    // Before B's rotation the archive holds u1, a1 and chat.jsonl C1, u2, a2. B's boundary C2
    // seals C1, u2 and a2 into the archive.
    const before = ["u1", "a1", "C1", "u2", "a2"];
    const after = [...before, "C2"];

    beforeEach(() =>
      seed([
        createMuxMessage("u1", "user", "first"),
        createMuxMessage("a1", "assistant", "first reply"),
        boundary("C1"),
        createMuxMessage("u2", "user", "second"),
        createMuxMessage("a2", "assistant", "second reply"),
      ])
    );

    test("a forward full read returns each row once", async () => {
      expect([before, after]).toContainEqual(
        await readInsideForeignRotation(() => fullRead("forward"))
      );
    });

    test("a backward full read returns each row once", async () => {
      const reversed = [before.toReversed(), after.toReversed()];
      expect(reversed).toContainEqual(await readInsideForeignRotation(() => fullRead("backward")));
    });

    test("the last messages hold each row once when chat.jsonl has fewer than asked", async () => {
      const last = await readInsideForeignRotation(() => a.getLastMessages(WS, 10));
      expect(last.success).toBe(true);
      expect([before, after]).toContainEqual(last.success ? ids(last.data) : []);
    });

    test("the read from two boundaries back returns each row once", async () => {
      // A has run its one lazy rotation check, as a backend that has been up a while has.
      expect((await a.getHistoryFromLatestBoundary(WS)).success).toBe(true);
      // Two boundaries back from the latest is past the oldest one, so the read starts at C1.
      const read = await readInsideForeignRotation(() => a.getHistoryFromEarlierBoundary(WS, 2));
      expect([
        ["C1", "u2", "a2"],
        ["C1", "u2", "a2", "C2"],
      ]).toContainEqual(read.success ? ids(read.data) : []);
    });

    // Windows keeps the history write lock for the whole read, so B's rotation would wait for A.
    describe.skipIf(process.platform === "win32")("a rotation that lands mid-read", () => {
      test("a forward full read keeps the sealed rows", async () => {
        expect([before, after]).toContainEqual(
          await readAcrossForeignRotation(() => fullRead("forward"))
        );
      });

      test("the compaction-epoch read still finds its summary and rows", async () => {
        const epoch = await readAcrossForeignRotation(() =>
          a.getMessagesForCompactionEpoch(WS, {
            workspaceId: WS,
            summaryMessageId: "C1",
            summaryHistorySequence: 2,
            compactionEpoch: 1,
            compactionRequestMessageId: "none",
          })
        );
        expect(
          epoch.success ? { summary: epoch.data.summary.id, rows: ids(epoch.data.messages) } : epoch
        ).toEqual({
          summary: "C1",
          rows: ["u1", "a1"],
        });
      });
    });
  });

  // Windows keeps the history write lock for the whole read, so B's rotation would wait for A.
  describe.skipIf(process.platform === "win32")("the truncation preflight", () => {
    // u2 outweighs every other row, so at 75% truncateHistory removes a proper prefix of the
    // history before B's rotation and of the history after it. Without the rows B seals
    // (C1, u2, a2) the same budget covers every row.
    beforeEach(() =>
      seed([
        createMuxMessage("u1", "user", "first"),
        createMuxMessage("a1", "assistant", "first reply"),
        boundary("C1"),
        createMuxMessage("u2", "user", "long question ".repeat(1500)),
        createMuxMessage("a2", "assistant", "second reply"),
      ])
    );

    test("classifies a rotation that lands mid-read as it would before or after it", async () => {
      expect(await a.classifyTruncationRemoval(WS, 0.75)).toBe("partial");
      expect(await readAcrossForeignRotation(() => a.classifyTruncationRemoval(WS, 0.75))).toBe(
        "partial"
      );
      expect(await a.classifyTruncationRemoval(WS, 0.75)).toBe("partial");
    });
  });

  // Another backend crashes inside truncateHistory(1.0) after it has moved the archive to its
  // tombstone and before it removes chat.jsonl. The marker it wrote first names an empty history,
  // and chat.jsonl still exists, so the transaction did not commit: recovery puts the archive
  // back, and the history is the one from before the truncation.
  describe("after another backend crashed inside a truncation", () => {
    const before = ["u1", "a1", "C1", "u2", "a2"];

    beforeEach(() =>
      seed([
        createMuxMessage("u1", "user", "first"),
        createMuxMessage("a1", "assistant", "first reply"),
        boundary("C1"),
        createMuxMessage("u2", "user", "second"),
        createMuxMessage("a2", "assistant", "second reply"),
      ])
    );

    /**
     * Runs `read` on backend A, and lets backend C crash inside its truncation when A first asks
     * for the history write lock: after A's read-path recovery found nothing to recover, before
     * A opens the files.
     */
    async function readAfterForeignCrash<T>(read: () => Promise<T>): Promise<T> {
      const crash = new Error("backend C crashed");
      const c = backend(
        config,
        WS,
        {
          beforeChange: (file) => {
            if (file === chatPath) throw crash;
          },
        },
        { truncateRecovery: crashingTruncateRecovery(config) }
      );
      hooksA.onWriteLock = async () => {
        hooksA.onWriteLock = undefined;
        const truncated = await c.truncateHistory(WS, 1.0);
        expect(truncated.success ? truncated : truncated.error).toContain(crash.message);
        expect(await fs.readdir(path.dirname(archivePath))).toContain(
          "chat-archive.jsonl.truncate"
        );
      };
      return read();
    }

    test("a full read returns the history from before the truncation", async () => {
      expect(await readAfterForeignCrash(() => fullRead("forward"))).toEqual(before);
    });

    test("the last messages are the ones from before the truncation", async () => {
      const last = await readAfterForeignCrash(() => a.getLastMessages(WS, 10));
      expect(last.success ? ids(last.data) : last).toEqual(before);
    });
  });

  // chat.jsonl holds u1 and a1 and no archive exists; B's boundary C1 seals both into it.
  describe("on the first rotation", () => {
    beforeEach(async () => {
      await seed([
        createMuxMessage("u1", "user", "first"),
        createMuxMessage("a1", "assistant", "first reply"),
      ]);
      // A has run its one lazy rotation check, as a backend that has been up a while has.
      expect((await a.getHistoryFromLatestBoundary(WS)).success).toBe(true);
    });

    test("Load More above the first boundary returns each older row once", async () => {
      // u1 and a1 hold sequences 0 and 1, so the cursor at C1 is sequence 2.
      const page = await readInsideForeignRotation(() => a.getHistoryBoundaryWindow(WS, 2), "C1");
      expect(
        page.success ? { rows: ids(page.data.messages), hasOlder: page.data.hasOlder } : page
      ).toEqual({
        rows: ["u1", "a1"],
        hasOlder: false,
      });
    });
  });
});
