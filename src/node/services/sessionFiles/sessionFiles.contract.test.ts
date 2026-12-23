import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import cjsFs from "node:fs";
import * as nodeFs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as nodeFsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionFilesMemory, symlinkInMemory } from "./memorySessionFiles.testHarness";
import {
  nodeSessionFiles,
  SessionFilesNode,
  setRelaxedSessionFileDurability,
} from "./nodeSessionFiles";
import {
  describeFaultCases,
  describeSessionFilesContract,
} from "./sessionFiles.contract.testHarness";

describeSessionFilesContract("node", SessionFilesNode);
describeSessionFilesContract("memory", SessionFilesMemory, symlinkInMemory);
describeFaultCases("node", SessionFilesNode);
// Relaxed durability drops only the flushes: every file operation keeps its contract.
describe("relaxed durability", () => {
  beforeAll(() => setRelaxedSessionFileDurability(true));
  afterAll(() => setRelaxedSessionFileDurability(false));
  describeSessionFilesContract("node (relaxed durability)", SessionFilesNode);
});
describeFaultCases("memory", SessionFilesMemory);

// Existing tests fail or observe single history steps by spying on the fs namespaces. They keep
// working only if nodeSessionFiles reads each binding when it is called.
describe("nodeSessionFiles reads node:fs at call time", () => {
  afterEach(() => {
    mock.restore();
  });

  test("a spy on the node:fs/promises namespace reaches files.promises", async () => {
    const stat = spyOn(nodeFsPromises, "stat").mockRejectedValueOnce(new Error("injected"));
    const error = await nodeSessionFiles.promises.stat(os.tmpdir()).then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(error).toEqual(new Error("injected"));
    expect(stat).toHaveBeenCalledTimes(1);
  });

  test("a spy on the node:fs namespace reaches the sync members", () => {
    const fsync = spyOn(nodeFs, "fsyncSync").mockImplementation(() => undefined);
    const rename = spyOn(nodeFs, "renameSync").mockImplementation(() => undefined);
    nodeSessionFiles.fsyncSync(-1);
    nodeSessionFiles.renameSync(path.join(os.tmpdir(), "a"), path.join(os.tmpdir(), "b"));
    expect([fsync.mock.calls.length, rename.mock.calls.length]).toEqual([1, 1]);
  });
});

describe("relaxed session durability", () => {
  afterEach(() => {
    setRelaxedSessionFileDurability(false);
    mock.restore();
  });

  /** Runs every flush path once (and the writes around them); returns the real fsyncs it made. */
  async function flushCount(root: string): Promise<number> {
    const dir = await nodeFsPromises.mkdtemp(path.join(root, "run-"));
    const probe = await nodeFsPromises.open(path.join(dir, "probe"), "w");
    const fileHandleProto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const handleSync = spyOn(fileHandleProto, "sync");
    const handleDatasync = spyOn(fileHandleProto, "datasync");
    const fsyncSync = spyOn(nodeFs, "fsyncSync");
    const fsync = spyOn(cjsFs, "fsync");

    const file = path.join(dir, "chat.jsonl");
    {
      await using handle = await nodeSessionFiles.promises.open(file, "a");
      await handle.write("row\n");
      await handle.sync();
      await handle.datasync();
      nodeSessionFiles.fsyncSync(handle.fd);
    }
    await nodeSessionFiles.writeFileAtomic(path.join(dir, "state.json"), "{}");
    await nodeSessionFiles.fsyncParentDirectory(file);

    expect(await nodeFsPromises.readFile(file, "utf8")).toBe("row\n");
    expect(await nodeFsPromises.readFile(path.join(dir, "state.json"), "utf8")).toBe("{}");
    return [handleSync, handleDatasync, fsyncSync, fsync].reduce(
      (total, spy) => total + spy.mock.calls.length,
      0
    );
  }

  test("skips every fsync while on and keeps the writes; flushes again once off", async () => {
    const dir = await nodeFsPromises.mkdtemp(path.join(os.tmpdir(), "relaxed-durability-"));
    try {
      // Calibration: durable mode flushes on each path, so the spies can see a flush.
      expect(await flushCount(dir)).toBeGreaterThanOrEqual(5);
      mock.restore();
      setRelaxedSessionFileDurability(true);
      expect(await flushCount(dir)).toBe(0);
      mock.restore();
      setRelaxedSessionFileDurability(false);
      expect(await flushCount(dir)).toBeGreaterThanOrEqual(5);
    } finally {
      await nodeFsPromises.rm(dir, { recursive: true, force: true });
    }
  });
});
