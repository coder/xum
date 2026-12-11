import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { WorkspaceMetadata } from "@/common/types/workspace";
import { MAX_TIMER_DELAY_MS } from "@/constants/timers";
import {
  BackgroundProcessManager,
  type MonitorArmedPayload,
} from "@/node/services/backgroundProcessManager";
import { BashMonitorPersistence } from "@/node/services/bashMonitorPersistence";
import {
  BashMonitorRegistryStore,
  type DurableWatcherSpec,
} from "@/node/services/bashMonitorRegistryStore";
import type { BashMonitorWakeDispatch } from "@/node/services/bashMonitorWakeReconciler";
import { TestTempDir } from "@/node/services/tools/testHelpers";
import type { HostClock } from "@/node/utils/hostClock";

import { DurableWatchers, endWatcherOfRun, WATCHER_MAX_FAILURES } from "./durableWatchers";
import { launchWatcherRun } from "./watcherLauncher";

const WS = "respawn-ws";

let tempDir: TestTempDir;
let registry: BashMonitorRegistryStore;
let managers: BackgroundProcessManager[];
let now: number;
let state: "active" | "archived";
let wakes: BashMonitorWakeDispatch[];
/** "defer": the workspace is busy, so a wake waits for the next pass; "reject": the send throws. */
let delivery: "accept" | "defer" | "reject";
let proxyCalls: Array<readonly string[]>;

let timers: Array<{ at: number; fn: () => void }>;

const clock: HostClock = {
  nowMs: () => now,
  setTimer: (fn, ms) => {
    timers.push({ at: now + ms, fn });
    return () => undefined;
  },
};

beforeEach(() => {
  tempDir = new TestTempDir("watchers-respawn");
  registry = new BashMonitorRegistryStore({ sessionsDir: path.join(tempDir.path, "sessions") });
  managers = [];
  now = Date.now();
  state = "active";
  wakes = [];
  delivery = "accept";
  proxyCalls = [];
  timers = [];
});

afterEach(async () => {
  for (const manager of managers) await manager.terminateAll();
  tempDir[Symbol.dispose]();
});

/** One Xum process: its own process manager, monitor persistence and watchers. */
function startXum(
  options: {
    trusted?: boolean;
    store?: BashMonitorRegistryStore;
    /** Holds the launcher's workspace read until `gate` settles; `reached` says it began. */
    workspaceRead?: { reached: () => void; gate: Promise<void> };
  } = {}
) {
  const manager = new BackgroundProcessManager(path.join(tempDir.path, "bg"));
  managers.push(manager);
  const persistence = new BashMonitorPersistence({
    registry: () => registry,
    discardProcess: () => Promise.resolve(),
    isRemoving: () => false,
    onPersisted: () => undefined,
  });
  manager.on("monitor:armed", (_ws, payload) => persistence.onMonitorArmed(payload));
  manager.on("monitor:stopped", (ws, payload) => persistence.onMonitorStopped(ws, payload));
  const metadata = {
    id: WS,
    name: WS,
    projectName: "project",
    projectPath: tempDir.path,
    runtimeConfig: { type: "local" as const },
  };
  const watchers = new DurableWatchers({
    registry: options.store ?? registry,
    processes: manager,
    clock,
    workspaceState: () => state,
    launch: (record, durable, admitted) =>
      launchWatcherRun(
        {
          processes: manager,
          registry,
          sessionsDir: path.join(tempDir.path, "sessions"),
          getWorkspace: async () => {
            options.workspaceRead?.reached();
            await options.workspaceRead?.gate;
            return metadata as WorkspaceMetadata;
          },
          getProjectsConfig: () =>
            new Map(
              options.trusted === true ? [[tempDir.path, { workspaces: [], trusted: true }]] : []
            ),
          getSecrets: () => [{ key: "WATCHER_TOKEN", value: "s3cret" }],
          aiProxyEnv: (_workspaceId, _runtimeType, secretKeys) => {
            proxyCalls.push(secretKeys);
            return Promise.resolve({ OPENAI_BASE_URL: "http://127.0.0.1:9/openai" });
          },
        },
        record,
        durable,
        admitted
      ),
    deliverWake: async (dispatch) => {
      if (delivery === "defer") return "deferred";
      if (delivery === "reject") throw new Error("send failed");
      wakes.push(dispatch);
      await dispatch.onAccepted();
      return "in-flight";
    },
  });
  return { manager, watchers };
}

function spec(overrides: Partial<DurableWatcherSpec> = {}): DurableWatcherSpec {
  return {
    name: "ci",
    script: "while true; do sleep 1; done",
    context: "reset",
    note: "check CI",
    cooldownMs: 0,
    failures: 0,
    ...overrides,
  };
}

/** A watcher row the previous Xum process left behind. */
async function savedRow(durable: DurableWatcherSpec, extra: Partial<MonitorArmedPayload> = {}) {
  await registry.upsert({
    processId: durable.name,
    taskId: `bash:${durable.name}`,
    workspaceId: WS,
    displayName: durable.name,
    filter: "FAIL",
    filterExclude: false,
    script: durable.script,
    createdAt: new Date(now - 60_000).toISOString(),
    durable,
    ...extra,
  });
}

/** Waits until a run has settled and its monitor has drained the run's output. */
async function drained(manager: BackgroundProcessManager, processId: string): Promise<void> {
  await until(
    async () => {
      const proc = await manager.getProcess(processId);
      return proc != null && proc.status !== "running" && proc.monitor?.stopped !== false;
    },
    (done) => done
  );
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const durableRows = async () => (await registry.listAll(WS)).filter((row) => row.durable != null);

async function onlyRun(manager: BackgroundProcessManager, previous?: string) {
  const [row] = await until(
    durableRows,
    (rows) => rows.length === 1 && rows[0].processId !== previous
  );
  return { row, proc: await manager.getProcess(row.processId) };
}

describe("durable watcher runs", () => {
  test("a watcher saved before a restart starts again with the workspace secrets; a plain monitor row stays for its lost wake", async () => {
    await savedRow(spec({ script: 'echo "token=$WATCHER_TOKEN"; while true; do sleep 1; done' }));
    await registry.upsert({
      processId: "plain",
      taskId: "bash:plain",
      workspaceId: WS,
      filter: "x",
      filterExclude: false,
      script: "sleep 9",
      createdAt: new Date(now - 60_000).toISOString(),
    });
    const { manager, watchers } = startXum();

    await watchers.reconcile(WS);

    const { row, proc } = await onlyRun(manager, "ci-gone");
    expect(proc?.status).toBe("running");
    expect(row.durable).toMatchObject({ name: "ci", failures: 0, note: "check CI" });
    const output = await until(
      () => fs.readFile(path.join(proc!.outputDir, "output.log"), "utf-8").catch(() => ""),
      (text) => text.includes("token=")
    );
    expect(output).toContain("token=s3cret");
    expect((await registry.listAll(WS)).map((r) => r.processId)).toContain("plain");
    // An untrusted workspace's runs never spend through the AI proxy, as in the bash tool.
    expect(proxyCalls).toEqual([]);
  });

  test("a run Xum starts never inherits the server's auth token", async () => {
    const saved = process.env.XUM_SERVER_AUTH_TOKEN;
    process.env.XUM_SERVER_AUTH_TOKEN = "server-secret";
    try {
      await savedRow(
        spec({ script: 'echo "token=[$XUM_SERVER_AUTH_TOKEN]"; while true; do sleep 1; done' })
      );
      const { manager, watchers } = startXum();

      await watchers.reconcile(WS);

      const { proc } = await onlyRun(manager, "ci");
      const output = await until(
        () => fs.readFile(path.join(proc!.outputDir, "output.log"), "utf-8").catch(() => ""),
        (text) => text.includes("token=")
      );
      expect(output).toContain("token=[]");
    } finally {
      if (saved === undefined) delete process.env.XUM_SERVER_AUTH_TOKEN;
      else process.env.XUM_SERVER_AUTH_TOKEN = saved;
    }
  });

  test("a run starts in the workspace's current checkout, never in a path saved before a rename", async () => {
    // Another worktree may hold the old path now, with its own .xum/tool_env.
    const oldPath = path.join(tempDir.path, "moved-away");
    await fs.mkdir(oldPath);
    await savedRow(
      Object.assign(spec({ script: "pwd; while true; do sleep 1; done" }), { cwd: oldPath })
    );
    const { manager, watchers } = startXum();

    await watchers.reconcile(WS);

    const { proc } = await onlyRun(manager, "ci");
    const output = await until(
      () => fs.readFile(path.join(proc!.outputDir, "output.log"), "utf-8").catch(() => ""),
      (text) => text.length > 0
    );
    expect(output.trim()).toBe(tempDir.path);
  });

  test("a trusted workspace's run gets the AI proxy variables the bash tool would", async () => {
    await savedRow(spec({ script: 'echo "proxy=$OPENAI_BASE_URL"; while true; do sleep 1; done' }));
    const { manager, watchers } = startXum({ trusted: true });

    await watchers.reconcile(WS);

    const { proc } = await onlyRun(manager, "ci-gone");
    const output = await until(
      () => fs.readFile(path.join(proc!.outputDir, "output.log"), "utf-8").catch(() => ""),
      (text) => text.includes("proxy=")
    );
    expect(output).toContain("proxy=http://127.0.0.1:9/openai");
    // A provider that project secrets configure is skipped, so the proxy sees their names.
    expect(proxyCalls).toEqual([["WATCHER_TOKEN"]]);
  });

  test("a run that outlived a crash is killed before the watcher starts again", async () => {
    const first = startXum();
    await savedRow(spec());
    await first.watchers.reconcile(WS);
    const { proc: orphan } = await onlyRun(first.manager, "ci");
    first.watchers.dispose();

    // The crash: a new Xum process has no handle for the old run.
    const second = startXum();
    await second.watchers.reconcile(WS);

    const { proc } = await onlyRun(second.manager, orphan!.id);
    expect(() => process.kill(orphan!.pid, 0)).toThrow();
    expect(proc?.status).toBe("running");
  });

  test("a watcher armed while a pass reads no rows stays tracked: the next tick starts its run", async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let raced = false;
    // The pass reads the rows before the armed row is written, and finishes after the arm.
    const store = Object.assign(Object.create(registry) as BashMonitorRegistryStore, {
      listAll: async (workspaceId: string) => {
        const rows = await registry.listAll(workspaceId);
        if (!raced) {
          raced = true;
          await gate;
        }
        return rows;
      },
    });
    const { manager, watchers } = startXum({ store });
    watchers.track(WS);
    const pass = watchers.reconcile(WS);
    await until(
      () => Promise.resolve(raced),
      (value) => value
    );

    await savedRow(spec());
    watchers.track(WS);
    release();
    await pass;
    await watchers.start();

    const { proc } = await onlyRun(manager, "ci");
    expect(proc?.status).toBe("running");
  });

  test("a closing session leaves a watcher's run alone; archive and removal still stop it", async () => {
    await savedRow(spec());
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { proc } = await onlyRun(manager, "ci");

    await manager.cleanup(WS, { keepWatcherRuns: true });
    expect((await manager.getProcess(proc!.id))?.status).toBe("running");

    await manager.cleanup(WS, { failClosedAfterDrainTimeout: true });
    expect(isAlive(proc!.pid)).toBe(false);
  });

  test("a run due after its backoff starts at its due time, not at the next 30 s tick", async () => {
    await savedRow(spec({ script: "exit 3" }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");
    await drained(manager, row.processId);
    await watchers.reconcile(WS);
    const [after] = await durableRows();

    const due = timers.find((timer) => timer.at === Date.parse(after.durable!.nextRunAt!));
    expect(due).toBeDefined();
    now = due!.at;
    due!.fn();

    const { proc } = await onlyRun(manager, row.processId);
    expect(proc).toBeDefined();
  });

  test("a run Xum cannot prove gone gets no run beside it: each try is a failure, the fifth ends it", async () => {
    // No identity was kept, so nothing proves the old pid is the run's: it is never signaled.
    const spawned = { pid: process.pid, startTime: 0 };
    await savedRow(spec({ outputDir: path.join(tempDir.path, "old-run"), spawned }));
    const { manager, watchers } = startXum();

    for (let attempt = 1; attempt <= WATCHER_MAX_FAILURES; attempt++) {
      await watchers.reconcile(WS);
      const [row] = await durableRows();
      if (row == null) break;
      expect(row.durable?.failures).toBe(attempt);
      now = Date.parse(row.durable!.nextRunAt!);
    }

    expect(await manager.list(WS)).toEqual([]);
    expect(await durableRows()).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].prompt).toContain(`process group ${process.pid}`);
    expect(wakes[0].prompt).not.toContain("task_await");
  });

  test("a run after a restart never takes the ID of the run before it, even once its output is gone", async () => {
    // A name of its own: record folders outlive tests, and a taken folder would hide a reused ID.
    const name = `restart-${process.pid}-${Date.now()}`;
    await savedRow(spec({ name }));
    const { manager, watchers } = startXum();

    await watchers.reconcile(WS);

    const { row } = await onlyRun(manager, name);
    expect(row.processId).toBe(`${name} (1)`);
  });

  test("a malformed saved nextRunAt counts as due: the run starts, and no timer gets NaN", async () => {
    await savedRow(spec({ nextRunAt: "not-a-date" }));
    const { manager, watchers } = startXum();

    await watchers.reconcile(WS);

    const { proc } = await onlyRun(manager, "ci");
    expect(proc?.status).toBe("running");
    expect(timers.filter((timer) => !Number.isFinite(timer.at))).toEqual([]);
  });

  test("a run that exits on its own restarts after 30, 60, 120 and 240 s and ends at the fifth failure with one wake", async () => {
    await savedRow(spec({ script: "exit 3" }));
    const { manager, watchers } = startXum();
    const delays: number[] = [];
    let previous = "ci";
    for (let run = 1; run <= WATCHER_MAX_FAILURES; run++) {
      await watchers.reconcile(WS);
      const { row } = await onlyRun(manager, previous);
      previous = row.processId;
      await drained(manager, row.processId);
      await watchers.reconcile(WS);
      const [after] = await durableRows();
      if (after == null) break;
      delays.push((Date.parse(after.durable!.nextRunAt!) - now) / 1000);
      // Not due yet: nothing starts.
      await watchers.reconcile(WS);
      expect((await durableRows()).map((r) => r.processId)).toEqual([row.processId]);
      now += delays[delays.length - 1] * 1000;
    }

    expect(delays).toEqual([30, 60, 120, 240]);
    expect(await durableRows()).toEqual([]);
    expect(wakes.map((wake) => wake.context)).toEqual(["reset"]);
    expect(wakes[0].prompt).toContain("check CI");
  }, 30_000);

  test("an end wake owed at a restart still arrives once, and the ended watcher never starts again", async () => {
    await savedRow(spec({ script: "exit 3", failures: WATCHER_MAX_FAILURES - 1 }));
    const first = startXum();
    delivery = "defer";
    await first.watchers.reconcile(WS);
    const { row } = await onlyRun(first.manager, "ci");
    await drained(first.manager, row.processId);
    await first.watchers.reconcile(WS);
    expect(wakes).toEqual([]);

    const second = startXum();
    delivery = "accept";
    await second.watchers.reconcile(WS);
    await second.watchers.reconcile(WS);

    expect(wakes).toHaveLength(1);
    expect(wakes[0].prompt).toContain(`stopped ${WATCHER_MAX_FAILURES} times in a row`);
    expect(await durableRows()).toEqual([]);
    expect(await second.manager.list(WS)).toEqual([]);
  });

  test("a run Xum kills starts again without counting a failure, but not while the workspace is archived", async () => {
    await savedRow(spec());
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");

    state = "archived";
    await manager.terminate(row.processId, { monitorDisposition: "discard" });
    await watchers.reconcile(WS);
    expect((await durableRows()).map((r) => r.processId)).toEqual([row.processId]);

    state = "active";
    await watchers.reconcile(WS);
    const { row: next, proc } = await onlyRun(manager, row.processId);
    expect(proc?.status).toBe("running");
    expect(next.durable?.failures).toBe(0);
  });

  test("an expired watcher ends: its run is killed and its row removed, with no wake", async () => {
    await savedRow(spec({ expiresAt: new Date(now + 3_600_000).toISOString() }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");

    now += 2 * 3_600_000;
    await watchers.reconcile(WS);

    expect(await durableRows()).toEqual([]);
    expect((await manager.getProcess(row.processId))?.status).not.toBe("running");
    expect(wakes).toEqual([]);
  });

  test("an expired watcher whose run outlived a crash has that run killed before its row goes", async () => {
    const first = startXum();
    await savedRow(spec({ expiresAt: new Date(now + 3_600_000).toISOString() }));
    await first.watchers.reconcile(WS);
    const { proc: orphan } = await onlyRun(first.manager, "ci");
    first.watchers.dispose();

    now += 2 * 3_600_000;
    const second = startXum();
    await second.watchers.reconcile(WS);

    expect(await durableRows()).toEqual([]);
    await until(
      () => Promise.resolve(isAlive(orphan!.pid)),
      (alive) => !alive
    );
    expect(await second.manager.list(WS)).toEqual([]);
  });

  test("a capped watcher whose script already exited ends once its last wake is accepted", async () => {
    await savedRow(spec({ script: "echo FAIL", maxEvents: 1 }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");
    const unchanged = async () =>
      expect((await durableRows()).map((r) => [r.processId, r.durable?.failures])).toEqual([
        [row.processId, 0],
      ]);
    await until(
      async () => (await manager.getProcess(row.processId))?.status,
      (status) => status === "exited"
    );
    // A pass before the monitor has counted the match, and one while the last match's wake is
    // owed: neither restarts the exited run nor counts a failure.
    await watchers.reconcile(WS);
    await unchanged();
    await drained(manager, row.processId);
    await watchers.reconcile(WS);
    await unchanged();

    manager.dropRetiredMonitor(row.processId, row.createdAt);
    await watchers.reconcile(WS);

    expect(await durableRows()).toEqual([]);
    expect(manager.peekProcess(row.processId)?.status).toBe("exited");
  });

  test("stopping an exited run whose settled monitor was dropped still ends its watcher", async () => {
    await savedRow(spec({ script: "exit 3" }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row, proc } = await onlyRun(manager, "ci");
    await drained(manager, row.processId);
    manager.dropRetiredMonitor(row.processId, row.createdAt);

    expect(await endWatcherOfRun(watchers, proc!)).toBe("ci");

    expect(await durableRows()).toEqual([]);
    await watchers.reconcile(WS);
    expect((await manager.list(WS)).map((run) => run.id)).toEqual([row.processId]);
  });

  test("a pass still preparing a run when the watchers are disposed starts nothing", async () => {
    await savedRow(spec());
    let reached!: () => void;
    let release!: () => void;
    const began = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { manager, watchers } = startXum({ workspaceRead: { reached, gate } });
    const pass = watchers.reconcile(WS);
    await began;

    watchers.dispose();
    await manager.terminateAll();
    release();
    await pass;

    expect(await manager.list(WS)).toEqual([]);
  });

  test("an end wake whose send throws is sent again at the next pass", async () => {
    await savedRow(spec({ script: "exit 3", failures: WATCHER_MAX_FAILURES - 1 }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");
    await drained(manager, row.processId);
    delivery = "reject";
    await watchers.reconcile(WS).catch(() => undefined);

    delivery = "accept";
    await watchers.reconcile(WS);

    expect(wakes).toHaveLength(1);
    expect(await durableRows()).toEqual([]);
  });

  test("max_events ends the watcher only once the wake of its last match is delivered", async () => {
    await savedRow(spec({ script: "echo FAIL; while true; do sleep 1; done", maxEvents: 1 }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");
    await until(
      () => Promise.resolve(manager.peekProcess(row.processId)?.monitor?.stopped),
      (stopped) => stopped === true
    );

    // The last match's wake is still owed (a busy workspace): the run and its match stay.
    await watchers.reconcile(WS);
    expect((await durableRows()).map((r) => r.processId)).toEqual([row.processId]);
    expect(manager.peekProcess(row.processId)?.monitor?.retainedMatches).not.toEqual([]);

    // The monitor wake path drops a retired monitor once its wake is accepted.
    manager.dropRetiredMonitor(row.processId, row.createdAt);
    await watchers.reconcile(WS);

    expect(await durableRows()).toEqual([]);
    expect((await manager.getProcess(row.processId))?.status).not.toBe("running");
  });

  test("a watcher capped at max_events before a restart ends with one wake and never runs again", async () => {
    await savedRow(spec({ script: "echo FAIL; while true; do sleep 1; done", maxEvents: 1 }));
    const first = startXum();
    await first.watchers.reconcile(WS);
    const { row, proc } = await onlyRun(first.manager, "ci");
    await until(
      () => Promise.resolve(first.manager.peekProcess(row.processId)?.monitor?.stopped),
      (stopped) => stopped === true
    );
    await first.watchers.reconcile(WS);
    first.watchers.dispose();

    const second = startXum();
    await second.watchers.reconcile(WS);
    await second.watchers.reconcile(WS);

    expect(await second.manager.list(WS)).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].prompt).toContain("max_events");
    expect(await durableRows()).toEqual([]);
    await until(
      () => Promise.resolve(isAlive(proc!.pid)),
      (alive) => !alive
    );
  });

  test("a run whose row cannot be saved is stopped, so the next try leaves one run", async () => {
    await savedRow(spec());
    const { manager, watchers } = startXum();
    const upsert = spyOn(registry, "upsert").mockRejectedValue(new Error("ENOSPC"));
    await watchers.reconcile(WS);
    upsert.mockRestore();
    const running = async () =>
      (await manager.list(WS)).filter((run) => run.status === "running").map((run) => run.id);
    expect(await running()).toEqual([]);

    now += 30_000;
    await watchers.reconcile(WS);
    const { row } = await onlyRun(manager, "ci");
    expect(await running()).toEqual([row.processId]);
  });

  test("stopping a watcher withdraws the wake its replaced run still owes", async () => {
    await savedRow(spec({ script: "echo FAIL; exit 3" }));
    const { manager, watchers } = startXum();
    await watchers.reconcile(WS);
    const { row: replaced } = await onlyRun(manager, "ci");
    await drained(manager, replaced.processId);
    await watchers.reconcile(WS);
    now += 30_000;
    await watchers.reconcile(WS);
    await onlyRun(manager, replaced.processId);
    expect(manager.peekProcess(replaced.processId)?.monitor?.retainedMatches).not.toEqual([]);

    expect(await watchers.stop(WS, "ci")).toBe(true);

    expect(manager.peekProcess(replaced.processId)?.monitor?.retainedMatches ?? []).toEqual([]);
  });

  test("a scheduled check runs every every_secs and wakes only when its matched lines change", async () => {
    const results = path.join(tempDir.path, "results");
    await fs.writeFile(results, "FAIL a\nok\n");
    await savedRow(spec({ script: `cat ${results}`, everySecs: 60 }));
    const { manager, watchers } = startXum();
    const runs: string[] = [];
    let previous = "ci";

    const checkOnce = async () => {
      await watchers.reconcile(WS);
      const { row } = await onlyRun(manager, previous);
      previous = row.processId;
      runs.push(row.processId);
      await drained(manager, row.processId);
      await watchers.reconcile(WS);
      const [after] = await durableRows();
      expect((Date.parse(after.durable!.nextRunAt!) - now) / 1000).toBe(60);
      now += 60_000;
    };

    await checkOnce();
    await checkOnce();
    await fs.writeFile(results, "FAIL a\nFAIL b\nok again\n");
    await checkOnce();

    expect(runs).toHaveLength(3);
    expect(wakes).toHaveLength(2);
    expect(wakes.map((wake) => wake.muxMetadata.records[0]?.processId)).toEqual([runs[0], runs[2]]);
    expect(wakes[0].context).toBe("reset");
  }, 30_000);
});

/** One scheduled check run: starts it, waits for it to exit, then runs the pass that reads it. */
async function runCheck(xum: ReturnType<typeof startXum>, previous: string): Promise<string> {
  await xum.watchers.reconcile(WS);
  const { row } = await onlyRun(xum.manager, previous);
  await drained(xum.manager, row.processId);
  await xum.watchers.reconcile(WS);
  now += 60_000;
  return row.processId;
}

async function savedCheck(output: string, extra: Partial<MonitorArmedPayload> = {}) {
  const results = path.join(tempDir.path, "results");
  await fs.writeFile(results, output);
  await savedRow(spec({ script: `cat ${results}`, everySecs: 60 }), extra);
  return results;
}

describe("scheduled check wakes", () => {
  test("a check its own timeout kills is still read and scheduled, not restarted", async () => {
    await savedRow(spec({ script: "echo FAIL; sleep 999", everySecs: 60, timeoutSecs: 1 }));
    const xum = startXum();
    await xum.watchers.reconcile(WS);
    const { row } = await onlyRun(xum.manager, "ci");
    await drained(xum.manager, row.processId);

    await xum.watchers.reconcile(WS);

    expect(wakes).toHaveLength(1);
    const [after] = await durableRows();
    expect(after.processId).toBe(row.processId);
    expect((Date.parse(after.durable!.nextRunAt!) - now) / 1000).toBe(60);
  }, 15_000);

  test("each checked run deletes the runs before it, output and all, and no run ID is reused", async () => {
    await savedCheck("ok\n");
    const xum = startXum();
    const runs: string[] = [];
    const dirs: string[] = [];
    let previous = "ci";
    for (let run = 0; run < 5; run++) {
      previous = await runCheck(xum, previous);
      runs.push(previous);
      dirs.push(xum.manager.peekProcess(previous)!.outputDir);
    }

    expect(new Set(runs).size).toBe(5);
    const exists = (dir: string) =>
      fs.stat(dir).then(
        () => true,
        () => false
      );
    expect(await Promise.all(dirs.map(exists))).toEqual([false, false, false, false, true]);
    // The manager keeps no pruned run, so its process list does not grow with each check.
    expect((await xum.manager.list(WS)).map((run) => run.id)).toEqual([previous]);
  });

  test("a wake still owed after an identical check points at the newest run", async () => {
    await savedCheck("FAIL a\n");
    const xum = startXum();
    delivery = "defer";
    const first = await runCheck(xum, "ci");
    const second = await runCheck(xum, first);

    delivery = "accept";
    await xum.watchers.reconcile(WS);

    expect(wakes.map((wake) => wake.muxMetadata.records[0]?.processId)).toEqual([second]);
    expect(wakes[0].prompt).toContain(`bash:${second}`);
  });

  test("a wake still owed when the next check matches nothing is withdrawn; a later match wakes", async () => {
    const results = await savedCheck("FAIL a\n");
    const xum = startXum();
    delivery = "defer";
    const first = await runCheck(xum, "ci");
    await fs.writeFile(results, "ok\n");
    const second = await runCheck(xum, first);

    await fs.writeFile(results, "FAIL a\n");
    delivery = "accept";
    await xum.watchers.reconcile(WS);
    expect(wakes).toEqual([]);

    const third = await runCheck(xum, second);
    expect(wakes.map((wake) => wake.muxMetadata.records[0]?.processId)).toEqual([third]);
  });

  test("a check whose output.log became a symlink is not read through it", async () => {
    const secret = path.join(tempDir.path, "secret");
    await fs.writeFile(secret, "FAIL hidden\n");
    await savedRow(spec({ script: "true", everySecs: 60 }));
    const xum = startXum();
    await xum.watchers.reconcile(WS);
    const { row, proc } = await onlyRun(xum.manager, "ci");
    await drained(xum.manager, row.processId);
    const log = path.join(proc!.outputDir, "output.log");
    await fs.rm(log);
    await fs.symlink(secret, log);

    await xum.watchers.reconcile(WS);

    expect(wakes).toEqual([]);
  });

  test("the next check starts at its due time, not at the next 30 s tick", async () => {
    await savedCheck("ok\n");
    const xum = startXum();
    const first = await runCheck(xum, "ci");
    const [after] = await durableRows();

    const due = timers.find((timer) => timer.at === Date.parse(after.durable!.nextRunAt!));
    expect(due).toBeDefined();
    due!.fn();

    const { row } = await onlyRun(xum.manager, first);
    expect(row.processId).not.toBe(first);
  });

  test("a check due after more than the longest timer delay waits in bounded timers", async () => {
    const everySecs = 30 * 24 * 60 * 60;
    await savedRow(spec({ script: "true", everySecs }));
    const xum = startXum();
    await xum.watchers.reconcile(WS);
    const { row } = await onlyRun(xum.manager, "ci");
    await drained(xum.manager, row.processId);
    await xum.watchers.reconcile(WS);
    const delays = () => timers.map((timer) => timer.at - now);
    expect(Math.max(...delays())).toBe(MAX_TIMER_DELAY_MS);

    const early = timers.find((timer) => timer.at - now === MAX_TIMER_DELAY_MS)!;
    timers = [];
    now = early.at;
    early.fn();
    await xum.watchers.reconcile(WS);

    expect((await durableRows()).map((r) => r.processId)).toEqual([row.processId]);
    expect(Math.max(...delays())).toBe(everySecs * 1000 - MAX_TIMER_DELAY_MS);
  });

  test("a change owed at a restart still wakes once", async () => {
    await savedCheck("FAIL a\n");
    delivery = "defer";
    const first = startXum();
    const run = await runCheck(first, "ci");
    first.watchers.dispose();

    delivery = "accept";
    const second = startXum();
    const next = await runCheck(second, run);
    await runCheck(second, next);

    expect(wakes).toHaveLength(1);
    expect(wakes[0].prompt).toContain("matched 1 line(s)");
  }, 30_000);

  test("stopping a watcher discards the check wake it still owes", async () => {
    await savedCheck("FAIL a\n");
    delivery = "defer";
    const xum = startXum();
    await runCheck(xum, "ci");

    await xum.watchers.stop(WS, "ci");
    delivery = "accept";
    await xum.watchers.reconcile(WS);

    expect(wakes).toEqual([]);
  });

  test("CRLF and color codes neither hide a match nor fake a change", async () => {
    const results = await savedCheck("\u001b[31mFAIL\u001b[0m\r\n", { filter: "^FAIL$" });
    const xum = startXum();
    const run = await runCheck(xum, "ci");
    expect(wakes).toHaveLength(1);

    await fs.writeFile(results, "FAIL\n");
    await runCheck(xum, run);
    expect(wakes).toHaveLength(1);
  });

  test("the suggested read keeps an exclusion filter", async () => {
    await savedCheck("ok\nFAIL\n", { filter: "^ok$", filterExclude: true });
    await runCheck(startXum(), "ci");

    expect(wakes[0].prompt).toContain("filter_exclude: true");
  });

  test("output over the read limit wakes once to say so and is never read", async () => {
    await savedRow(spec({ script: "head -c 3000000 /dev/zero | tr '\\0' x; echo", everySecs: 60 }));
    const xum = startXum();
    const run = await runCheck(xum, "ci");
    await runCheck(xum, run);

    expect(wakes).toHaveLength(1);
    expect(wakes[0].prompt).toContain("Xum did not read it");
  }, 30_000);
});
