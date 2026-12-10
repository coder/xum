import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DisposableTempDir } from "@/node/services/tempDir";
import { BridgeCallLog, readBridgeCalls, type BridgeCallKey } from "./bridgeCallLog";
import { endBridgeCallsLeftOpen } from "./bridgeRestart";

const dirs: DisposableTempDir[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) dir[Symbol.dispose]();
});

function key(workspaceId: string, callId: string, toolName: string): BridgeCallKey {
  return { workspaceId, callId, messageId: "msg", parentToolCallId: "bash", toolName };
}

describe("a restart ends the blocking calls left open", () => {
  test("stops their tasks, interrupts their runs, closes them and wakes each workspace once", async () => {
    const root = new DisposableTempDir("bridge-restart");
    dirs.push(root);
    for (const ws of ["ws-1", "ws-2"]) await fs.mkdir(path.join(root.path, ws));
    const sideLog = new BridgeCallLog(root.path);
    // ws-1: a task and a workflow run still open, and a task call that ended before the restart.
    await sideLog.start(key("ws-1", "c1", "task"), { title: "Review" }, null);
    await sideLog.spawned(
      key("ws-1", "c1", "task"),
      { title: "Review" },
      { kind: "tasks", taskIds: ["t1"] }
    );
    await sideLog.start(key("ws-1", "c2", "workflow_run"), { script_path: "w.js" }, "bg-1");
    await sideLog.spawned(
      key("ws-1", "c2", "workflow_run"),
      { script_path: "w.js" },
      { kind: "workflow_run", runId: "r1" }
    );
    await sideLog.start(key("ws-1", "c3", "task"), { title: "Done" }, null);
    await sideLog.end(key("ws-1", "c3", "task"), {
      input: {},
      output: {},
      ui_only: null,
      ok: true,
    });
    // ws-2: a call that never got as far as its task.
    await sideLog.start(key("ws-2", "c4", "task"), { title: "Early" }, null);
    const stopped: string[] = [];
    const interrupted: string[] = [];

    const notices = await endBridgeCallsLeftOpen({
      sideLog,
      stopTask: (ws, taskId) => {
        stopped.push(`${ws}:${taskId}`);
        return Promise.resolve();
      },
      interruptRun: (ws, runId) => {
        interrupted.push(`${ws}:${runId}`);
        return Promise.resolve();
      },
    });

    expect(stopped).toEqual(["ws-1:t1"]);
    expect(interrupted).toEqual(["ws-1:r1"]);
    expect([...notices.keys()].sort()).toEqual(["ws-1", "ws-2"]);
    expect(notices.get("ws-1")?.split("\n")).toHaveLength(2);
    expect(notices.get("ws-1")).toContain("background call `xum tool task Review`");
    expect(notices.get("ws-1")).toContain("was ended by a Xum restart. It stopped task t1.");
    expect(await sideLog.listOpenCalls()).toEqual([]);
    const ended = await readBridgeCalls(path.join(root.path, "ws-1"));
    expect(ended.map((call) => [call.callId, call.result?.ok])).toEqual([
      ["c1", false],
      ["c2", false],
      ["c3", true],
    ]);

    // A second start finds nothing left to end.
    expect(
      (
        await endBridgeCallsLeftOpen({
          sideLog,
          stopTask: () => Promise.resolve(),
          interruptRun: () => Promise.resolve(),
        })
      ).size
    ).toBe(0);
  });

  test("a call the shutdown ended is only told: its work stopped and its end row exists", async () => {
    const root = new DisposableTempDir("bridge-restart-shutdown");
    dirs.push(root);
    await fs.mkdir(path.join(root.path, "ws-1"));
    const sideLog = new BridgeCallLog(root.path);
    await sideLog.start(key("ws-1", "c1", "task"), { title: "Review" }, null);
    await sideLog.spawned(
      key("ws-1", "c1", "task"),
      { title: "Review" },
      { kind: "tasks", taskIds: ["t1"] }
    );
    sideLog.beginShutdown();
    await sideLog.end(key("ws-1", "c1", "task"), {
      input: {},
      output: { error: "Interrupted" },
      ui_only: null,
      ok: false,
    });
    const stopped: string[] = [];

    // The next start: a new process with a new log writer.
    const notices = await endBridgeCallsLeftOpen({
      sideLog: new BridgeCallLog(root.path),
      stopTask: (_ws, taskId) => {
        stopped.push(taskId);
        return Promise.resolve();
      },
      interruptRun: () => Promise.resolve(),
    });

    expect(stopped).toEqual([]);
    expect(notices.get("ws-1")).toContain("`xum tool task Review`");
    const [call] = await readBridgeCalls(path.join(root.path, "ws-1"));
    expect(call?.result?.output).toEqual({ error: "Interrupted" });
    expect(await new BridgeCallLog(root.path).listOpenCalls()).toEqual([]);
  });
});
