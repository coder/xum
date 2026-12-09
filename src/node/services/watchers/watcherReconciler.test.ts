import { describe, expect, test } from "bun:test";

import {
  armInput,
  createHarness,
  T0,
  setUpTempRoot,
  waitFor,
  WORKSPACE,
} from "./watcherReconciler.testHarness";
import { WATCHER_MAX_FAILURES } from "./watcherRunPolicy";

setUpTempRoot();

describe("WatcherReconciler runs", () => {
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

  test("a pass while the workspace is being removed starts nothing, and keeps its watchers for when the removal fails", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.workspace.state = "removing";
    await after.reconciler.start();
    await after.reconciler.reconcile(WORKSPACE);
    expect(after.launches).toEqual([]);

    // The removal failed and rolled back: the next tick schedules the watcher again.
    after.workspace.state = "active";
    for (const timer of [...after.timers]) if (timer.ms === 30_000) timer.fn();
    await waitFor(() => Promise.resolve(after.launches.length > 0));
    expect(after.launches).toEqual(["bash_ci_2"]);
    after.reconciler.dispose();
  });

  test("after a restart no run starts before the workspace's startup cleanup, so the cleanup kills none", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.workspace.state = "starting";
    await after.reconciler.start();
    await after.reconciler.reconcile(WORKSPACE);
    expect(after.launches).toEqual([]);
    // Only the tick: a due-now timer would spin passes until the cleanup ends.
    expect([...after.timers].map((timer) => timer.ms)).toEqual([30_000]);

    // The startup recovery session's disposal kills each process of the workspace, then pokes.
    for (const [processId, proc] of after.processes.procs) {
      if (proc.workspaceId === WORKSPACE) await after.processes.terminate(processId);
    }
    after.workspace.state = "active";
    after.reconciler.poke(WORKSPACE);
    await waitFor(() => Promise.resolve(after.launches.length > 0));
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.processes.orphanKills).toEqual(["bash_ci_1"]);
    expect(after.launches).toEqual(["bash_ci_2"]);
    expect(after.processes.terminated).toEqual([]);
    const [record] = (await after.store.read(WORKSPACE)).watchers;
    expect(record.status).toMatchObject({ failures: 0, run: { generation: 2 } });
    after.reconciler.dispose();
  });

  test("after a restart an old run that may still be up is kept, and no second run starts until it ends", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.processes.orphanOutcomes.push("unknown", "settled");
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.launches).toEqual([]);
    const [kept] = (await after.store.read(WORKSPACE)).watchers;
    expect(kept.status.run?.processId).toBe("bash_ci_1");

    await after.reconciler.reconcile(WORKSPACE);
    expect(after.processes.orphanKills).toEqual(["bash_ci_1", "bash_ci_1"]);
    expect(after.launches).toEqual(["bash_ci_2"]);
  });

  test("after a restart another workspace's run under the old run's id is never taken for it", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    // The new Xum process gave the old run's id to a same-name run of another workspace, and the
    // old run's spawn record proves nothing (a legacy record, say).
    const after = createHarness();
    after.processes.procs.set("bash_ci_1", {
      workspaceId: "ws-2",
      status: "running",
      outputDir: "/elsewhere/ws-2/bash_ci_1",
      watcher: { name: "ci", generation: 1 },
      startTime: T0,
    });
    after.processes.orphanOutcomes.push("unknown");
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.processes.orphanKills).toEqual(["bash_ci_1"]);
    after.processes.exit("bash_ci_1", 143);
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.processes.terminated).toEqual([]);
    expect(after.launches).toEqual(["bash_ci_2"]);
    const [record] = (await after.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
  });

  test("after a restart an orphan whose id another workspace's run now holds is killed by its record before a new run starts", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    // The old run's orphan is still up, and its id now names another workspace's run.
    const after = createHarness();
    after.processes.procs.set("bash_ci_1", {
      workspaceId: "ws-2",
      status: "running",
      outputDir: "/elsewhere/ws-2/bash_ci_1",
      watcher: { name: "ci", generation: 1 },
      startTime: T0,
    });
    after.processes.orphanOutcomes.push("unknown");
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.processes.orphanKills).toEqual(["bash_ci_1"]);
    expect(after.launches).toEqual([]);
    await after.reconciler.reconcile(WORKSPACE);
    expect(after.processes.orphanKills).toEqual(["bash_ci_1", "bash_ci_1"]);
    expect(after.launches).toEqual(["bash_ci_2"]);
    expect(after.processes.terminated).toEqual([]);
  });

  test("a stop whose orphan's id another workspace's run now holds keeps the watcher until its record proves the run ended", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.processes.procs.set("bash_ci_1", {
      workspaceId: "ws-2",
      status: "running",
      outputDir: "/elsewhere/ws-2/bash_ci_1",
      watcher: { name: "ci", generation: 1 },
      startTime: T0,
    });
    after.processes.orphanOutcomes.push("unknown");
    expect(await after.reconciler.stop(WORKSPACE, "ci")).toBe(true);

    expect((await after.store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual([
      "ci",
    ]);
    expect(after.processes.terminated).toEqual([]);
  });

  test("a stop whose old run may still be up keeps the watcher until a later pass proves the run ended", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.processes.orphanOutcomes.push("unknown", "settled");
    expect(await after.reconciler.stop(WORKSPACE, "ci")).toBe(true);

    const [kept] = (await after.store.read(WORKSPACE)).watchers;
    expect(kept.status.run?.processId).toBe("bash_ci_1");
    expect(await after.store.readScript(WORKSPACE, kept.spec)).toBe("echo hi");
    expect(after.timeline).toEqual([]);

    await after.reconciler.reconcile(WORKSPACE);
    expect(after.processes.orphanKills).toEqual(["bash_ci_1", "bash_ci_1"]);
    expect((await after.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(after.launches).toEqual([]);
    expect(after.timeline).toEqual(["completed: stopped"]);
  });

  test("re-arming a watcher whose stop could not prove its old run ended starts no second run", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());

    const after = createHarness();
    after.processes.orphanOutcomes.push("unknown", "unknown", "unknown", "settled");
    await after.reconciler.stop(WORKSPACE, "ci");
    await after.reconciler.arm(WORKSPACE, { ...armInput(), script: "echo new" });
    expect(after.launches).toEqual([]);

    await after.reconciler.reconcile(WORKSPACE);
    expect(after.launches).toEqual(["bash_ci_2"]);
  });

  test("a run that the shutdown kills while a pass is in flight is not counted as failed", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: asked, resolve: onAsked } = Promise.withResolvers<void>();
    const getProcess = h.processes.getProcess.bind(h.processes);
    h.processes.getProcess = async (processId) => {
      onAsked();
      await held;
      return getProcess(processId);
    };

    const pass = h.reconciler.reconcile(WORKSPACE);
    await asked;
    // Shutdown disposes the reconciler first, then its SIGTERM ends the run.
    h.reconciler.dispose();
    h.processes.exit("bash_ci_1", 143);
    release();
    await pass;

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
    expect(record.status.lastExit).toBeUndefined();
    expect(h.launches).toEqual(["bash_ci_1"]);
  });

  test("a pass that a shutdown overtakes while it reads the watchers starts no run and arms no timer", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ everySecs: 10 }));
    h.setNow(T0 + 10_000);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: asked, resolve: onAsked } = Promise.withResolvers<void>();
    const read = h.store.read.bind(h.store);
    h.store.read = async (workspaceId) => {
      onAsked();
      await held;
      return read(workspaceId);
    };

    const pass = h.reconciler.reconcile(WORKSPACE);
    await asked;
    h.reconciler.dispose();
    release();
    await pass;

    expect(h.launches).toEqual([]);
    expect(h.timers.size).toBe(0);
  });

  test("process changes during a slow pass ask for one more pass, not one each", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: asked, resolve: onAsked } = Promise.withResolvers<void>();
    const read = h.store.read.bind(h.store);
    let hold = true;
    h.store.read = async (workspaceId) => {
      if (hold) {
        hold = false;
        onAsked();
        await held;
      }
      return read(workspaceId);
    };
    let passes = 0;
    const reconcile = h.reconciler.reconcile.bind(h.reconciler);
    h.reconciler.reconcile = (workspaceId) => {
      passes++;
      return reconcile(workspaceId);
    };

    h.reconciler.poke(WORKSPACE);
    await asked;
    for (let change = 0; change < 10; change++) {
      h.reconciler.poke(WORKSPACE);
      await Bun.sleep(0);
    }
    release();
    await waitFor(() => Promise.resolve(passes >= 2));
    await Bun.sleep(50);

    expect(passes).toBe(2);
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
      // The exit clears the run before it sets the next run's time: wait for both.
      const dueBefore = new Date(T0 + 60_000).toISOString();
      await waitFor(async () => {
        const { status } = (await h.store.read(WORKSPACE)).watchers[0];
        return status.run == null && status.nextRunAt !== dueBefore;
      });
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status.nextRunAt).toBe(new Date(T0 + 121_000).toISOString());
    } finally {
      h.reconciler.dispose();
    }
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

  test("a refused start uses no run number: the next run that starts is the next run", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    await h.processes.terminate("bash_ci_1");
    h.launchFailures.push("refused");
    let now = T0;
    for (let pass = 0; pass < 3; pass++) {
      now += 10_000;
      h.setNow(now);
      await h.reconciler.reconcile(WORKSPACE);
    }

    expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);
    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.run?.generation).toBe(2);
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

  test("a run that exits from Xum's kill before the kill marks it killed is not a failed run", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    // A graceful stop under load: the run dies of the SIGTERM (143) and a pass sees it exited
    // while terminate() is still waiting to mark it killed.
    h.processes.procs.get("bash_ci_1")!.terminationRequested = true;
    h.processes.exit("bash_ci_1", 143);
    await h.reconciler.reconcile(WORKSPACE);

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
  });

  test("a kept-alive run killed by its own timeout is a failed run", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ timeoutSecs: 10 }));
    h.setNow(T0 + 10_000);
    await h.processes.timeOut("bash_ci_1");
    await h.reconciler.reconcile(WORKSPACE);

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(1);
    expect(h.wakes).toEqual([]);
  });

  test("a cleanup kill just before the timeout is an interruption even when the run outlives the timeout", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ timeoutSecs: 10 }));
    h.setNow(T0 + 9_900);
    const killing = h.processes.terminate("bash_ci_1");
    h.setNow(T0 + 10_400);
    await killing;
    await h.reconciler.reconcile(WORKSPACE);

    const [record] = (await h.store.read(WORKSPACE)).watchers;
    expect(record.status.failures).toBe(0);
    expect(h.wakes).toEqual([]);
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
