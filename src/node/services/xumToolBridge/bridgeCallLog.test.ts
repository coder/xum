import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DisposableTempDir } from "@/node/services/tempDir";
import {
  BRIDGE_CALL_LOG_FILE,
  BridgeCallLog,
  dropBridgeCallsOfMessages,
  readBridgeCalls,
  type BridgeCallKey,
} from "./bridgeCallLog";

const dirs: DisposableTempDir[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) dir[Symbol.dispose]();
});

async function sessions(): Promise<{
  log: BridgeCallLog;
  root: string;
  sessionDir: string;
  openCallsDir: string;
}> {
  const dir = new DisposableTempDir("bridge-call-log");
  dirs.push(dir);
  const sessionsDir = path.join(dir.path, "sessions");
  const sessionDir = path.join(sessionsDir, "ws-1");
  await fs.mkdir(sessionDir, { recursive: true });
  const openCallsDir = path.join(dir.path, "bridge-open-calls");
  return {
    log: new BridgeCallLog({ sessionsDir, openCallsDir }),
    root: dir.path,
    sessionDir,
    openCallsDir,
  };
}

function key(callId: string, messageId = "msg-1"): BridgeCallKey {
  return { workspaceId: "ws-1", callId, messageId, parentToolCallId: "bash-1", toolName: "task" };
}

describe("bridge call log", () => {
  test("folds a blocking call's rows into one record, and keeps it open until its end", async () => {
    const { log, sessionDir } = await sessions();
    await log.start(key("c1"), { prompt: "p" }, "bg-1");
    await log.spawned(key("c1"), { prompt: "p" }, { kind: "tasks", taskIds: ["t1"] });

    const open = await readBridgeCalls(sessionDir);
    expect(open).toMatchObject([
      { callId: "c1", input: { prompt: "p" }, processId: "bg-1", result: null },
    ]);
    expect(open[0]?.work).toEqual({ kind: "tasks", taskIds: ["t1"] });
    expect(await log.listOpenCalls()).toMatchObject([
      { workspaceId: "ws-1", callId: "c1", work: { kind: "tasks", taskIds: ["t1"] } },
    ]);

    await log.end(key("c1"), {
      input: { prompt: "p" },
      output: { status: "completed" },
      ui_only: null,
      ok: true,
    });

    expect((await readBridgeCalls(sessionDir))[0]?.result).toMatchObject({
      output: { status: "completed" },
      ok: true,
    });
    expect(await log.listOpenCalls()).toEqual([]);
  });

  test("keeps a call's latest work when its creates record more children one by one", async () => {
    const { log, sessionDir } = await sessions();
    await log.start(key("c1"), { prompt: "p", n: 2 }, null);
    await log.spawned(key("c1"), { prompt: "p", n: 2 }, { kind: "tasks", taskIds: ["t1"] });
    await log.spawned(key("c1"), { prompt: "p", n: 2 }, { kind: "tasks", taskIds: ["t1", "t2"] });

    expect((await readBridgeCalls(sessionDir))[0]?.work).toEqual({
      kind: "tasks",
      taskIds: ["t1", "t2"],
    });
  });

  // Startup reads the open calls before the server listens, experiment on or off.
  test("finds the open calls with one folder read, however many workspaces exist", async () => {
    const { log, root } = await sessions();
    for (let i = 0; i < 50; i++) {
      await fs.mkdir(path.join(root, "sessions", `ws-other-${i}`, "bridge-open-calls"), {
        recursive: true,
      });
    }
    await log.start(key("c1"), { prompt: "p" }, null);
    const readdir = spyOn(fs, "readdir");

    try {
      expect(await log.listOpenCalls()).toMatchObject([{ workspaceId: "ws-1", callId: "c1" }]);
      expect(readdir).toHaveBeenCalledTimes(1);
    } finally {
      readdir.mockRestore();
    }
  });

  // A call with no end row reads as running forever.
  test("ends a call whose result cannot be saved, as failed", async () => {
    const { log, sessionDir } = await sessions();

    await log.end(key("c1"), { input: {}, output: { count: 1n }, ui_only: null, ok: true });

    const [call] = await readBridgeCalls(sessionDir);
    expect(call?.result?.ok).toBe(false);
    const output = call?.result?.output as { error?: unknown } | undefined;
    expect(typeof output?.error).toBe("string");
  });

  test("stores a truncation marker in place of a payload past the size limit", async () => {
    const { log, sessionDir } = await sessions();
    const report = "x".repeat(300_000);

    await log.end(key("c1"), { input: { prompt: "p" }, output: report, ui_only: null, ok: true });

    const [call] = await readBridgeCalls(sessionDir);
    expect(call?.input).toEqual({ prompt: "p" });
    expect(call?.result).toMatchObject({
      output: { truncated: true, bytes: JSON.stringify(report).length },
      ok: true,
    });
  });

  test("drops a malformed open-call record instead of warning on every start", async () => {
    const { log, openCallsDir } = await sessions();
    await fs.mkdir(openCallsDir, { recursive: true });
    const record = path.join(openCallsDir, "torn.json");
    await fs.writeFile(record, '{"workspaceId":');

    expect(await log.listOpenCalls()).toEqual([]);
    expect(await fs.stat(record).catch(() => null)).toBeNull();
  });

  test("skips a malformed row instead of failing the read", async () => {
    const { log, sessionDir } = await sessions();
    await log.end(key("c1"), { input: {}, output: "a", ui_only: null, ok: true });
    await fs.appendFile(path.join(sessionDir, BRIDGE_CALL_LOG_FILE), '{not json\n{"kind":"end"}\n');
    await log.end(key("c2"), { input: {}, output: "b", ui_only: null, ok: false });

    expect((await readBridgeCalls(sessionDir)).map((call) => call.callId)).toEqual(["c1", "c2"]);
  });

  test("drops the calls of removed messages and keeps the rest", async () => {
    const { log, sessionDir } = await sessions();
    await log.end(key("kept", "msg-1"), { input: {}, output: 1, ui_only: null, ok: true });
    await log.end(key("gone", "msg-2"), { input: {}, output: 2, ui_only: null, ok: true });

    await dropBridgeCallsOfMessages(sessionDir, new Set(["msg-2"]));
    await log.end(key("later", "msg-3"), { input: {}, output: 3, ui_only: null, ok: true });

    expect((await readBridgeCalls(sessionDir)).map((call) => call.callId)).toEqual([
      "kept",
      "later",
    ]);
  });

  test("writes nothing once the workspace's session folder is gone", async () => {
    const { log, sessionDir } = await sessions();
    await fs.rm(sessionDir, { recursive: true });

    await log.start(key("c1"), {}, null);
    await log.end(key("c1"), { input: {}, output: null, ui_only: null, ok: true });

    expect(await fs.stat(sessionDir).catch(() => null)).toBeNull();
  });
});
