import { EventEmitter } from "node:events";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import {
  BackgroundProcessManager,
  type BackgroundProcess,
} from "@/node/services/backgroundProcessManager";

import {
  WATCHER_MAX_FAILURES,
  WatcherReconciler,
  type WatcherArmInput,
  type WatcherWorkspaceState,
} from "./watcherReconciler";
import { WatcherStore, watcherScriptFileName } from "./watcherStore";

const WORKSPACE = "ws-1";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

type FakeProcess = Pick<
  BackgroundProcess,
  "status" | "exitCode" | "outputDir" | "watcher" | "startTime"
>;

/** The BackgroundProcessManager surface the reconciler uses, with processes the test drives. */
class FakeProcesses extends EventEmitter {
  readonly procs = new Map<string, FakeProcess>();
  readonly terminated: string[] = [];
  readonly orphanKills: string[] = [];

  getProcess(processId: string): Promise<BackgroundProcess | null> {
    return Promise.resolve((this.procs.get(processId) ?? null) as BackgroundProcess | null);
  }

  terminate(processId: string): Promise<{ success: true }> {
    this.terminated.push(processId);
    const proc = this.procs.get(processId);
    if (proc != null) proc.status = "killed";
    return Promise.resolve({ success: true });
  }

  killOrphanRecord(processId: string): Promise<"killed"> {
    this.orphanKills.push(processId);
    return Promise.resolve("killed");
  }

  exit(processId: string, exitCode: number): void {
    const proc = this.procs.get(processId);
    if (proc == null) throw new Error(`no process ${processId}`);
    proc.status = "exited";
    proc.exitCode = exitCode;
  }
}

interface Harness {
  reconciler: WatcherReconciler;
  store: WatcherStore;
  processes: FakeProcesses;
  launches: string[];
  /** Launch failures to return, in order, before launches succeed again. */
  launchFailures: Array<"refused" | "script-missing">;
  wakes: string[];
  /** The wake card records of each delivered wake. */
  wakeCards: Array<Array<{ filter?: string; filterExclude?: boolean }>>;
  /** The reset boundary text each delivered wake would start from. */
  resetBoundaries: string[];
  setNow(ms: number): void;
  /** `held`: a delivery that waits for it before its wake is accepted. */
  deliver: { outcome: "in-flight" | "deferred"; held?: Promise<void>; offers: number };
  workspace: { state: WatcherWorkspaceState };
  /** "watcher.ended" rows as `<status>: <reason>`. */
  timeline: string[];
  /** Timers the reconciler armed and has not cancelled; a test fires them. */
  timers: Set<{ fn: () => void; ms: number }>;
}

let root: string;

/** The match listener records asynchronously and has no completion signal. */
async function waitFor(condition: () => Promise<boolean>, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition not reached");
}

beforeEach(async () => {
  root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watcher-reconciler-"));
});

afterEach(async () => {
  await fsPromises.rm(root, { recursive: true, force: true });
});

function createHarness(): Harness {
  const store = new WatcherStore({ sessionsDir: root });
  const processes = new FakeProcesses();
  const launches: string[] = [];
  const launchFailures: Harness["launchFailures"] = [];
  const wakes: string[] = [];
  const wakeCards: Harness["wakeCards"] = [];
  const resetBoundaries: string[] = [];
  const deliver: Harness["deliver"] = { outcome: "in-flight", offers: 0 };
  const workspace: Harness["workspace"] = { state: "active" };
  const timeline: string[] = [];
  let now = T0;
  const timers = new Set<{ fn: () => void; ms: number }>();
  const reconciler = new WatcherReconciler({
    store,
    processes: processes as never,
    launcher: {
      launch: async (_workspaceId, record, generation) => {
        const failure = launchFailures.shift();
        if (failure != null) return { ok: false, error: failure, reason: failure };
        const processId = `bash_${record.name}_${generation}`;
        const outputDir = path.join(root, "out", processId);
        await fsPromises.mkdir(outputDir, { recursive: true });
        processes.procs.set(processId, {
          status: "running",
          outputDir,
          watcher: { name: record.name, generation },
          startTime: now,
        });
        launches.push(processId);
        return { ok: true, processId, outputDir };
      },
    },
    workspaceState: () => workspace.state,
    deliverWake: async (_workspaceId, prompt, metadata, onAccepted, wakeContext) => {
      deliver.offers++;
      if (deliver.outcome === "deferred") return "deferred";
      await deliver.held;
      // What the model reads: the prompt and the matched lines its tool result carries.
      wakes.push([prompt, ...(metadata.watcherOutput ?? []).flatMap((o) => o.lines)].join("\n"));
      wakeCards.push(metadata.records);
      resetBoundaries.push(wakeContext.resetBoundaryText);
      await onAccepted();
      return "in-flight";
    },
    timeline: {
      record: (_workspaceId, draft) => {
        if (draft.kind === "watcher.ended") {
          timeline.push(`${draft.status ?? "none"}: ${draft.data?.reason ?? "none"}`);
        }
      },
    },
    clock: {
      nowMs: () => now,
      setTimer: (fn, ms) => {
        const timer = { fn, ms };
        timers.add(timer);
        return () => timers.delete(timer);
      },
    },
  });
  return {
    reconciler,
    store,
    processes,
    launches,
    launchFailures,
    wakes,
    wakeCards,
    resetBoundaries,
    deliver,
    workspace,
    timeline,
    setNow: (ms) => {
      now = ms;
    },
    timers,
  };
}

function armInput(overrides: Partial<WatcherArmInput["spec"]> = {}): WatcherArmInput {
  return {
    name: "ci",
    script: "echo hi",
    spec: {
      cwd: root,
      sandbox: "inside",
      monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
      wake: { context: "reset" },
      expiresAt: null,
      wakeCapPerDay: 24,
      ...overrides,
    },
  };
}

/** A monitor flush as the BackgroundProcessManager sends it: the match, then a change event. */
function emitMatch(h: Harness, processId: string, lines: string[], totalMatches: number): void {
  h.processes.emit("monitor:match", WORKSPACE, { processId, lines, totalMatches });
  h.processes.emit("change", WORKSPACE);
}

describe("WatcherReconciler", () => {
  test("after a restart it kills the old run's orphan and starts a new run without counting a failure", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());
    expect(before.launches).toEqual(["bash_ci_1"]);

    // A new Xum process: the BackgroundProcessManager no longer knows the old run.
    const after = createHarness();
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.processes.orphanKills).toEqual(["bash_ci_1"]);
    expect(after.launches).toEqual(["bash_ci_2"]);
    const [record] = (await after.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
    expect(after.wakes).toEqual([]);
  });

  test("start() finds the watchers saved before a restart and starts them again", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    await after.reconciler.start();
    try {
      await waitFor(() => Promise.resolve(after.launches.length === 1));
      expect(after.launches).toEqual(["bash_ci_2"]);
    } finally {
      after.reconciler.dispose();
    }
  });

  test("a scheduled check runs at its due time without another pass being asked for", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 10 }));
      const due = [...h.timers].find((timer) => timer.ms === 10_000);
      expect(due).toBeDefined();

      h.setNow(T0 + 10_000);
      due!.fn();
      await waitFor(() => Promise.resolve(h.launches.length === 1));
      expect(h.launches).toEqual(["bash_ci_1"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a scheduled check's exit is counted within a second, though nothing reports it", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 60 }));
      h.setNow(T0 + 60_000);
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1"]);

      // Without a monitor the process manager emits no event when the run exits.
      h.processes.exit("bash_ci_1", 0);
      const poll = [...h.timers].find((timer) => timer.ms <= 1_000);
      expect(poll).toBeDefined();
      h.setNow(T0 + 61_000);
      poll!.fn();
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers[0].status.run == null);
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status.nextRunAt).toBe(new Date(T0 + 121_000).toISOString());
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a keep-alive watcher whose script keeps failing ends and wakes the agent once", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    let now = T0;
    for (let run = 1; run <= WATCHER_MAX_FAILURES; run++) {
      h.processes.exit(`bash_ci_${run}`, 1);
      // One pass counts the exit a second after the start; the next, after the backoff, starts
      // the next run.
      now += 1_000;
      h.setNow(now);
      await h.reconciler.reconcile(WORKSPACE);
      now += 3_600_000;
      h.setNow(now);
      await h.reconciler.reconcile(WORKSPACE);
    }

    expect(h.launches).toHaveLength(WATCHER_MAX_FAILURES);
    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]).toContain("failed 5 runs in a row");
  });

  test("restarts that refuse or kill a kept-alive watcher's runs never count as failed runs", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    let now = T0;
    for (let restart = 1; restart <= WATCHER_MAX_FAILURES + 2; restart++) {
      // Xum kills the run (a session cleanup or shutdown), then refuses the next start once.
      await h.processes.terminate(h.launches.at(-1)!);
      h.launchFailures.push("refused");
      for (let pass = 0; pass < 3; pass++) {
        now += 10_000;
        h.setNow(now);
        await h.reconciler.reconcile(WORKSPACE);
      }
    }

    expect(h.launches).toHaveLength(WATCHER_MAX_FAILURES + 3);
    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
    expect(h.wakes).toEqual([]);
  });

  test("a kept-alive run that stayed up starts a new failure count when it fails", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    let now = T0;
    for (let run = 1; run <= WATCHER_MAX_FAILURES + 1; run++) {
      // Every run fails, but each stayed up for an hour first.
      now += 3_600_000;
      h.setNow(now);
      h.processes.exit(h.launches.at(-1)!, 1);
      await h.reconciler.reconcile(WORKSPACE);
      now += 60_000;
      h.setNow(now);
      await h.reconciler.reconcile(WORKSPACE);
    }

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(1);
    expect(h.wakes).toEqual([]);
  });

  test.each<{ everySecs: number; delays: number[] }>([
    { everySecs: 60, delays: [120, 240, 480] },
    { everySecs: 1800, delays: [3600, 3600, 3600] },
    // The backoff never runs a failed check sooner than its cadence.
    { everySecs: 7200, delays: [7200, 7200, 7200] },
  ])(
    "a scheduled check every $everySecs s runs again after $delays s following 1..3 failed runs",
    async ({ everySecs, delays }) => {
      const h = createHarness();
      await h.reconciler.arm(WORKSPACE, armInput({ everySecs }));
      let now = T0;
      const observed: number[] = [];
      for (let run = 1; run <= delays.length; run++) {
        const [due] = (await h.store.read(WORKSPACE)).watchers;
        now = Date.parse(due.status.nextRunAt);
        h.setNow(now);
        await h.reconciler.reconcile(WORKSPACE);
        h.processes.exit(`bash_ci_${run}`, 1);
        await h.reconciler.reconcile(WORKSPACE);
        const [record] = (await h.store.read(WORKSPACE)).watchers;
        observed.push((Date.parse(record.status.nextRunAt) - now) / 1000);
      }
      expect(observed).toEqual(delays);
    }
  );

  test("a kept-alive watcher restarts after 2, 4 and 8 s following 1..3 failed runs", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    let now = T0;
    const observed: number[] = [];
    for (let run = 1; run <= 3; run++) {
      h.processes.exit(`bash_ci_${run}`, 1);
      await h.reconciler.reconcile(WORKSPACE);
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      observed.push((Date.parse(record.status.nextRunAt) - now) / 1000);
      now = Date.parse(record.status.nextRunAt);
      h.setNow(now);
      await h.reconciler.reconcile(WORKSPACE);
    }
    expect(observed).toEqual([2, 4, 8]);
  });

  test("a deleted script ends the watcher at once, and the wake and timeline name it", async () => {
    const h = createHarness();
    h.launchFailures.push("script-missing");
    await h.reconciler.arm(WORKSPACE, armInput());

    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]).toContain(
      h.store.scriptPath(WORKSPACE, { scriptFile: watcherScriptFileName("ci") })
    );
    expect(h.timeline).toEqual(["failed: script missing"]);
  });

  test("a scheduled check wakes with only the matched lines of its run", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 60 }));
    expect(h.launches).toEqual([]);

    h.setNow(T0 + 61_000);
    await h.reconciler.reconcile(WORKSPACE);
    expect(h.launches).toEqual(["bash_ci_1"]);

    const proc = h.processes.procs.get("bash_ci_1")!;
    await fsPromises.writeFile(
      path.join(proc.outputDir, "output.log"),
      "ok build 1\nFAIL test a\nok build 2\nFAIL test b\n"
    );
    h.processes.exit("bash_ci_1", 0);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]).toContain("FAIL test a\nFAIL test b");
    expect(h.wakes[0]).not.toContain("ok build");
    // The check stays armed for its next run.
    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.nextRunAt).toBe(new Date(T0 + 121_000).toISOString());
  });

  test("a scheduled check wakes only when its matched lines change, and again after a run without one", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 60 }));
    const outputs = ["FAIL build\n", "ok\nFAIL build\n", "ok\n", "FAIL build\n", "FAIL lint\n"];
    for (const [index, output] of outputs.entries()) {
      const run = index + 1;
      h.setNow(T0 + run * 61_000);
      await h.reconciler.reconcile(WORKSPACE);
      const proc = h.processes.procs.get(`bash_ci_${run}`)!;
      await fsPromises.writeFile(path.join(proc.outputDir, "output.log"), output);
      h.processes.exit(`bash_ci_${run}`, 0);
      await h.reconciler.reconcile(WORKSPACE);
    }

    expect(h.launches).toHaveLength(outputs.length);
    expect(h.wakes.map((wake) => /in run (\d+)/.exec(wake)?.[1])).toEqual(["1", "4", "5"]);
  });

  test("a watcher pauses at its wake cap, loses its process and says so in the last wake", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 3 }));
      for (let match = 1; match <= 3; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
        await waitFor(() => Promise.resolve(h.wakes.length === match));
      }
      await waitFor(() => Promise.resolve(h.processes.terminated.includes("bash_ci_1")));

      expect(h.wakes.slice(0, 2).some((wake) => wake.includes("paused"))).toBe(false);
      expect(h.wakes[2]).toContain('Watcher "ci" is paused after 3 wakes in 24 h');
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "paused", pausedBy: "wake-cap", wakes: 3 });
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a kept-alive watcher's match wakes the agent and stays owed while the workspace is busy", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      emitMatch(h, "bash_ci_1", ["FAIL deploy"], 1);
      await waitFor(async () => (await h.store.read(WORKSPACE)).wakes.length === 1);
      expect(h.wakes).toEqual([]);

      h.deliver.outcome = "in-flight";
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]).toContain("FAIL deploy");
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("each match of a busy workspace offers its owed wakes once", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      const offersBefore = h.deliver.offers;
      for (let match = 1; match <= 3; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
        await waitFor(
          async () => (await h.store.read(WORKSPACE)).watchers[0]?.status.matches === match
        );
        await h.reconciler.reconcile(WORKSPACE);
      }

      // Three match passes and the three asked for here.
      expect(h.deliver.offers - offersBefore).toBe(6);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a busy workspace owes one wake per watcher, keeping only the newest matched lines", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      for (let match = 1; match <= 120; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
      }
      await waitFor(
        async () => (await h.store.read(WORKSPACE)).watchers[0]?.status.matches === 120
      );

      const { wakes } = await h.store.read(WORKSPACE);
      expect(wakes).toHaveLength(1);
      expect(wakes[0].lines).toHaveLength(50);
      expect(wakes[0].lines.at(-1)).toBe("FAIL 120");
      expect(wakes[0].dropped).toBe(70);

      h.deliver.outcome = "in-flight";
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]).toContain("FAIL 120");
      expect(h.wakes[0]).not.toContain("FAIL 70\n");
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match during a delivery is owed apart from the wake that delivery offers", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      const release = Promise.withResolvers<void>();
      h.deliver.held = release.promise;
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers[0]?.status.matches === 1);
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers[0]?.status.matches === 2);
      release.resolve();
      // The accepted wake pokes a pass, which offers the match still owed.
      await waitFor(() => Promise.resolve(h.wakes.length === 2));

      expect(h.wakes).toHaveLength(2);
      expect(h.wakes[0]).toContain("FAIL 1");
      expect(h.wakes[1]).toContain("FAIL 2");
      expect(h.wakes[1]).not.toContain("FAIL 1");
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("the owed lines of all watchers in a busy workspace stay under one cap", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      const names = Array.from({ length: 8 }, (_, i) => `w${i}`);
      for (const name of names) await h.reconciler.arm(WORKSPACE, { ...armInput(), name });
      h.deliver.outcome = "deferred";
      const lines = Array.from({ length: 50 }, (_, i) => `FAIL ${i}`);
      for (const name of names) emitMatch(h, `bash_${name}_1`, lines, 50);
      await waitFor(async () =>
        (await h.store.read(WORKSPACE)).watchers.every((w) => w.status.matches === 50)
      );

      const { wakes } = await h.store.read(WORKSPACE);
      const kept = wakes.reduce((sum, wake) => sum + wake.lines.length, 0);
      const dropped = wakes.reduce((sum, wake) => sum + wake.dropped, 0);
      expect(kept).toBeLessThanOrEqual(200);
      expect(kept + dropped).toBe(8 * 50);
      expect(wakes.at(-1)?.lines).toEqual(lines);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("two passes at once offer the owed wakes once and count one wake", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      emitMatch(h, "bash_ci_1", ["FAIL deploy"], 1);
      await waitFor(async () => (await h.store.read(WORKSPACE)).wakes.length === 1);

      h.deliver.outcome = "in-flight";
      await Promise.all([h.reconciler.deliverOwed(WORKSPACE), h.reconciler.deliverOwed(WORKSPACE)]);

      expect(h.wakes).toHaveLength(1);
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status.wakes).toBe(1);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("the wake card of a filter_exclude watcher says its filter excludes", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(
        WORKSPACE,
        armInput({
          monitor: { filter: "^ok$", filterExclude: true, cooldownMs: 1000, wakeOnExit: true },
        })
      );
      emitMatch(h, "bash_ci_1", ["boom"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));

      expect(h.wakeCards).toMatchObject([[{ filter: "^ok$", filterExclude: true }]]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a pass in flight at shutdown offers no owed wake", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    h.processes.exit("bash_ci_1", 0);
    h.deliver.outcome = "deferred";
    await h.reconciler.reconcile(WORKSPACE);
    expect((await h.store.read(WORKSPACE)).wakes).toHaveLength(1);

    h.deliver.outcome = "in-flight";
    const pass = h.reconciler.reconcile(WORKSPACE);
    h.reconciler.dispose();
    await pass;

    expect(h.wakes).toEqual([]);
    expect((await h.store.read(WORKSPACE)).wakes).toHaveLength(1);
  });

  test("a hand-edited invalid filter ends that watcher with its cause and spares the others", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, { ...armInput(), name: "other" });
    const broken = armInput({
      monitor: { filter: "(", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    });
    await h.store.upsert(
      WORKSPACE,
      "ci",
      {
        ...broken.spec,
        scriptFile: watcherScriptFileName("ci"),
        createdAt: new Date(T0).toISOString(),
      },
      {
        state: "active",
        nextRunAt: new Date(T0).toISOString(),
        failures: 0,
      },
      broken.script
    );

    await h.reconciler.reconcile(WORKSPACE);

    expect((await h.store.read(WORKSPACE)).watchers.map((w) => w.name)).toEqual(["other"]);
    expect(h.launches).toEqual(["bash_other_1"]);
    expect(h.timeline).toEqual(["failed: invalid filter"]);
    expect(h.wakes).toHaveLength(1);
  });

  test("max_events ends a kept-alive watcher at its limit", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(
        WORKSPACE,
        armInput({
          monitor: {
            filter: "FAIL",
            filterExclude: false,
            cooldownMs: 1000,
            wakeOnExit: false,
            maxEvents: 2,
          },
        })
      );
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));
      expect((await h.store.read(WORKSPACE)).watchers).toHaveLength(1);

      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers.length === 0);
      expect(h.processes.terminated).toEqual(["bash_ci_1"]);
      expect(h.timeline).toEqual(["completed: max events"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("max_events counts the matches of every run, not only the current one", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(
        WORKSPACE,
        armInput({
          monitor: {
            filter: "FAIL",
            filterExclude: false,
            cooldownMs: 1000,
            wakeOnExit: false,
            maxEvents: 2,
          },
        })
      );
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));
      h.processes.exit("bash_ci_1", 1);
      await h.reconciler.reconcile(WORKSPACE);
      h.setNow(T0 + 60_000);
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);

      emitMatch(h, "bash_ci_2", ["FAIL 2"], 1);
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers.length === 0);
      expect(h.timeline).toEqual(["completed: max events"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match from an earlier run is ignored", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.processes.exit("bash_ci_1", 1);
      await h.reconciler.reconcile(WORKSPACE);
      h.setNow(T0 + 60_000);
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);

      emitMatch(h, "bash_ci_1", ["FAIL stale"], 1);
      emitMatch(h, "bash_ci_2", ["FAIL fresh"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));
      expect(h.wakes[0]).toContain("FAIL fresh");
      expect(h.wakes[0]).not.toContain("FAIL stale");
    } finally {
      h.reconciler.dispose();
    }
  });

  test("archive pauses a watcher and stops its run; unarchive resumes it", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    h.workspace.state = "archived";
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.processes.terminated).toEqual(["bash_ci_1"]);
    const [archived] = (await h.store.read(WORKSPACE)).watchers;
    expect(archived.status).toMatchObject({ state: "paused", pausedBy: "archive" });

    h.workspace.state = "active";
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);
    const [resumed] = (await h.store.read(WORKSPACE)).watchers;
    expect(resumed.status.state).toBe("active");
    expect(resumed.status.pausedBy).toBeUndefined();
  });

  test("arming the same name replaces the watcher and stops its old run", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    await h.reconciler.arm(WORKSPACE, { ...armInput(), script: "echo new" });

    expect(h.processes.terminated).toEqual(["bash_ci_1"]);
    expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);
    const file = await h.store.read(WORKSPACE);
    expect(file.watchers).toHaveLength(1);
    expect(await h.store.readScript(WORKSPACE, file.watchers[0].spec)).toBe("echo new");
  });

  test("an expired watcher stops its run and ends with a wake", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ expiresAt: new Date(T0 + 60_000).toISOString() }));
    h.setNow(T0 + 60_000);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.processes.terminated).toEqual(["bash_ci_1"]);
    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]).toContain("it expired");
  });

  test.each([
    { upSecs: 10, failures: 1, label: "at its own timeout is a failed run" },
    { upSecs: 5, failures: 0, label: "before its timeout is a Xum interruption" },
  ])("a kept-alive run killed $label", async (row) => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ timeoutSecs: 10 }));
    h.setNow(T0 + row.upSecs * 1000);
    await h.processes.terminate("bash_ci_1");
    await h.reconciler.reconcile(WORKSPACE);

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(row.failures);
    expect(h.wakes).toEqual([]);
  });

  test.each([
    { cause: "expired", end: (h: Harness) => h.setNow(T0 + 60_000) },
    { cause: "exited", end: (h: Harness) => h.processes.exit("bash_ci_1", 0) },
  ])("wake_on_exit false ends a watcher that $cause without a wake", async (row) => {
    const h = createHarness();
    await h.reconciler.arm(
      WORKSPACE,
      armInput({
        expiresAt: new Date(T0 + 60_000).toISOString(),
        monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: false },
      })
    );
    row.end(h);
    await h.reconciler.reconcile(WORKSPACE);

    const file = await h.store.read(WORKSPACE);
    expect(file.watchers).toEqual([]);
    expect(file.wakes).toEqual([]);
    expect(h.wakes).toEqual([]);
    expect(h.timeline).toEqual([`completed: ${row.cause}`]);
  });

  test("the end wake of a kept-alive watcher that exits states its exit code once", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    h.processes.exit("bash_ci_1", 0);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0].match(/code 0/g)).toHaveLength(1);
  });

  test.each([
    { label: "without a note", note: undefined, pointsAtNote: false },
    { label: "with a note", note: "Read ci.md first", pointsAtNote: true },
  ])("the reset boundary of a wake $label points at a note only if it has one", async (row) => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ wake: { context: "reset", note: row.note } }));
    h.processes.exit("bash_ci_1", 0);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.resetBoundaries).toHaveLength(1);
    expect(h.resetBoundaries[0].includes("note")).toBe(row.pointsAtNote);
  });

  test("arming the same name again keeps the wakes that count toward the wake cap", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      emitMatch(h, "bash_ci_2", ["FAIL 2"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 2));

      expect(h.wakes[1]).toContain('Watcher "ci" is paused after 2 wakes in 24 h');
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "paused", pausedBy: "wake-cap", wakes: 2 });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("wakes older than 24 h do not count toward the wake cap", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      const dayMs = 24 * 3600 * 1000;
      await h.store.update(WORKSPACE, (file) => {
        file.watchers[0].status.wakeTimes = [T0 - dayMs - 1, T0 - dayMs];
      });
      emitMatch(h, "bash_ci_1", ["FAIL deploy"], 1);
      await waitFor(() => Promise.resolve(h.wakes.length === 1));

      expect(h.wakes[0]).not.toContain("paused");
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "active", wakeTimes: [T0] });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a pass for a missing workspace leaves its watchers as saved and arms no timer", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 10 }));
    const saved = await h.store.read(WORKSPACE);
    expect(h.timers.size).toBe(1);

    h.workspace.state = "missing";
    h.setNow(T0 + 120_000);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.launches).toEqual([]);
    expect(h.timers.size).toBe(0);
    expect(await h.store.read(WORKSPACE)).toEqual(saved);
    expect(h.wakes).toEqual([]);
  });

  test("task_stop ends the watcher without waking the agent, leaving only a timeline row", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    expect(await h.reconciler.stop(WORKSPACE, "ci")).toBe(true);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.processes.terminated).toEqual(["bash_ci_1"]);
    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toEqual([]);
    expect(h.timeline).toEqual(["completed: stopped"]);
    expect(await h.reconciler.stop(WORKSPACE, "ci")).toBe(false);
  });
});

describe("WatcherReconciler with a real BackgroundProcessManager", () => {
  test("a kept-alive watcher that prints its match and exits wakes with the line and its end", async () => {
    const manager = new BackgroundProcessManager(path.join(root, "bg"));
    const runtime = new LocalRuntime(root);
    const store = new WatcherStore({ sessionsDir: path.join(root, "sessions") });
    const wakes: string[] = [];
    const reconciler = new WatcherReconciler({
      store,
      processes: manager,
      launcher: {
        launch: async (workspaceId, record, generation) => {
          const spawned = await manager.spawn(
            runtime,
            workspaceId,
            await store.readScript(workspaceId, record.spec),
            {
              cwd: root,
              env: {},
              displayName: record.name,
              isForeground: false,
              monitor: {
                filter: record.spec.monitor.filter,
                pattern: new RegExp(record.spec.monitor.filter),
                exclude: false,
                cooldownMs: record.spec.monitor.cooldownMs,
                wakeOnExit: false,
              },
              watcher: { name: record.name, generation },
            }
          );
          return spawned.success
            ? { ok: true, processId: spawned.processId, outputDir: spawned.outputDir }
            : { ok: false, error: spawned.error };
        },
      },
      workspaceState: () => "active",
      deliverWake: async (_workspaceId, prompt, metadata, onAccepted) => {
        wakes.push([prompt, ...(metadata.watcherOutput ?? []).flatMap((o) => o.lines)].join("\n"));
        await onAccepted();
        return "in-flight";
      },
    });
    await reconciler.start();
    try {
      await reconciler.arm(WORKSPACE, {
        ...armInput({
          monitor: { filter: "DONE", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
        }),
        script: "sleep 0.3; echo DONE; exit 0",
      });
      await waitFor(async () => {
        const file = await store.read(WORKSPACE);
        return file.watchers.length === 0 && file.wakes.length === 0;
      }, 500);

      const all = wakes.join("\n");
      expect(all).toContain("DONE");
      expect(all).toContain("exited with code 0");
    } finally {
      reconciler.dispose();
      await manager.terminateAll();
    }
  });
});
