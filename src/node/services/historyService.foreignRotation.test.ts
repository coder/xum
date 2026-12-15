/**
 * Two backends on one Xum home (the desktop app beside `xum server`, docs/config/server-access.mdx)
 * share chat.jsonl and chat-archive.jsonl. A rotation moves the sealed rows in two steps under the
 * history write lock: it appends them to the archive, then rewrites chat.jsonl without them. A read
 * on the other backend that combines both files must see them as they were before that rotation or
 * after it. Between its steps each sealed row is in both files, and a forward read whose archive
 * part ends before the rotation and whose chat.jsonl part starts after it sees them in neither.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Config } from "@/node/config";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { HistoryService } from "./historyService";
import { nodeSessionFiles } from "./sessionFiles/nodeSessionFiles";
import type { SessionFiles } from "./sessionFiles/sessionFiles";
import { nodeSessionLocks } from "./sessionLocks/nodeSessionLocks";
import { historyWriteLockPath } from "./workspaceRemoval";

const WS = "ws-foreign-rotation";

const boundary = (id: string): MuxMessage =>
  createMuxMessage(id, "assistant", "Compacted summary", {
    compacted: "user",
    compactionBoundary: true,
    compactionEpoch: 1,
    muxMetadata: { type: "compaction-summary" },
  });

/** Where one backend's file and lock calls stop, so the test can order two backends' steps. */
interface Hooks {
  /** Before a stat or open by path, and before a read on a handle of that path. */
  beforeAccess?: (file: string) => Promise<void> | void;
  /** After a handle opened with `flags` closes. */
  afterClose?: (file: string, flags: unknown) => Promise<void> | void;
  /** When the backend asks for this workspace's history write lock. */
  onWriteLock?: () => void;
}

/** A point one call stops at until the test lets it go on. */
function gate() {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    reached,
    release,
    pass: () => {
      arrive();
      return released;
    },
  };
}

/**
 * One backend as its own process has it: its own in-process mutex, the shared files and the
 * shared history write lock file, with `hooks` on its file and lock calls.
 */
function backend(config: Config, hooks: Hooks): HistoryService {
  const base = nodeSessionFiles.promises;
  const stat = (async (...args: Parameters<typeof base.stat>) => {
    await hooks.beforeAccess?.(String(args[0]));
    return base.stat(...args);
  }) as typeof base.stat;
  const open: typeof base.open = async (file, flags, mode) => {
    await hooks.beforeAccess?.(String(file));
    const handle = await base.open(file, flags, mode);
    const read = handle.read.bind(handle);
    handle.read = (async (...args: Parameters<typeof read>) => {
      await hooks.beforeAccess?.(String(file));
      return read(...args);
    }) as typeof handle.read;
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      await hooks.afterClose?.(String(file), flags);
    };
    return handle;
  };
  const files: SessionFiles = { ...nodeSessionFiles, promises: { ...base, stat, open } };
  const lockPath = historyWriteLockPath(config.rootDir, WS);
  return new HistoryService(config, files, {
    ...nodeSessionLocks,
    workspaceFiles: new MutexMap<string>(),
    acquireProcessFileLock: (options) => {
      if (options.lockPath === lockPath) hooks.onWriteLock?.();
      return nodeSessionLocks.acquireProcessFileLock(options);
    },
  });
}

describe("reads during another backend's rotation", () => {
  let tempDir: string;
  let archivePath: string;
  let chatPath: string;
  let hooksA: Hooks;
  let hooksB: Hooks;
  let a: HistoryService;
  let b: HistoryService;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-foreign-rotation-"));
    const config = new Config(tempDir);
    archivePath = path.join(config.sessionsDir, WS, "chat-archive.jsonl");
    chatPath = path.join(config.sessionsDir, WS, "chat.jsonl");
    hooksA = {};
    hooksB = {};
    a = backend(config, hooksA);
    b = backend(config, hooksB);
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
