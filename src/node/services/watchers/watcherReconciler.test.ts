import { describe, expect, test } from "bun:test";

import {
  armInput,
  createHarness,
  T0,
  setUpTempRoot,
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
  });
});
