import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { describe, expect, spyOn, test } from "bun:test";

import {
  armInput,
  createHarness,
  T0,
  setUpTempRoot,
  WORKSPACE,
  type Harness,
} from "./watcherReconciler.testHarness";
import { WATCHER_MAX_FAILURES } from "./watcherRunPolicy";

setUpTempRoot();

describe("WatcherReconciler end and scheduled-check wakes", () => {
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
    expect(h.offeredWakes).toEqual([[{ watcher: "ci", kind: "ended", cause: "failed" }]]);
  });

  test("a deleted script ends the watcher at once, and the wake and timeline name it", async () => {
    const h = createHarness();
    h.launchFailures.push("script-missing");
    const record = await h.reconciler.arm(WORKSPACE, armInput());

    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]).toContain(h.store.scriptPath(WORKSPACE, record.spec));
    expect(h.timeline).toEqual(["failed: script missing"]);
  });

  test("a workspace that cannot run watchers ends the watcher at once instead of failing runs", async () => {
    const h = createHarness();
    h.launchFailures.push("unsupported-host");
    await h.reconciler.arm(WORKSPACE, armInput());

    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.offeredWakes).toEqual([[{ watcher: "ci", kind: "ended", cause: "unsupported_host" }]]);
    expect(h.timeline).toEqual(["failed: unsupported host"]);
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

  test("a shutdown while the owed wakes are read offers none", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    h.processes.exit("bash_ci_1", 0);
    h.deliver.outcome = "deferred";
    await h.reconciler.reconcile(WORKSPACE);
    h.deliver.outcome = "in-flight";
    const offersBefore = h.deliver.offers;

    const read = h.store.read.bind(h.store);
    let releaseRead!: () => void;
    const readHeld = new Promise<void>((resolve) => (releaseRead = resolve));
    const spy = spyOn(h.store, "read").mockImplementation(async (workspaceId) => {
      const file = await read(workspaceId);
      await readHeld;
      return file;
    });
    try {
      const delivery = h.reconciler.deliverOwed(WORKSPACE);
      h.reconciler.dispose();
      releaseRead();
      await delivery;
    } finally {
      spy.mockRestore();
    }

    expect(h.deliver.offers).toBe(offersBefore);
    expect((await h.store.read(WORKSPACE)).wakes).toHaveLength(1);
  });

  test("an expired watcher whose old run may still be up is kept until a later pass proves it ended", async () => {
    const before = createHarness();
    await before.reconciler.arm(
      WORKSPACE,
      armInput({ expiresAt: new Date(T0 + 60_000).toISOString() })
    );

    const after = createHarness();
    after.processes.orphanOutcomes.push("unknown", "settled");
    after.setNow(T0 + 60_000);
    await after.reconciler.reconcile(WORKSPACE);

    const [kept] = (await after.store.read(WORKSPACE)).watchers;
    expect(kept.status.run?.processId).toBe("bash_ci_1");
    expect(after.wakes).toEqual([]);

    await after.reconciler.reconcile(WORKSPACE);
    expect((await after.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(after.launches).toEqual([]);
    expect(after.wakes).toHaveLength(1);
    expect(after.offeredWakes).toEqual([[{ watcher: "ci", kind: "ended", cause: "expired" }]]);
  });

  test("a hand-edited invalid filter ends that watcher with its cause and spares the others", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, { ...armInput(), name: "other" });
    const broken = armInput({
      // A valid RegExp, but RE2 has no backreferences.
      monitor: { filter: "(a)\\1", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    });
    await h.store.upsert(
      WORKSPACE,
      "ci",
      {
        ...broken.spec,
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
    expect(h.offeredWakes).toEqual([[{ watcher: "ci", kind: "ended", cause: "invalid_filter" }]]);
  });

  test("an expired watcher stops its run and ends with a wake", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ expiresAt: new Date(T0 + 60_000).toISOString() }));
    h.setNow(T0 + 60_000);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.processes.terminated).toEqual(["bash_ci_1"]);
    expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(h.wakes).toHaveLength(1);
    expect(h.offeredWakes).toEqual([[{ watcher: "ci", kind: "ended", cause: "expired" }]]);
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

  test("the end wake of a kept-alive watcher that exits carries its exit code", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput());
    h.processes.exit("bash_ci_1", 0);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.wakeCards).toMatchObject([[{ terminal: { exitCode: 0 } }]]);
  });

  test.each([
    { asked: ["reset", "compact"] as const, mode: "compact" },
    { asked: ["compact", "normal"] as const, mode: "normal" },
  ])("one wake turn for watchers asking $asked uses $mode context", async (row) => {
    const h = createHarness();
    for (const context of row.asked) {
      await h.reconciler.arm(WORKSPACE, { ...armInput({ wake: { context } }), name: context });
    }
    for (const context of row.asked) h.processes.exit(`bash_${context}_1`, 0);
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.wakeContexts.map((context) => context.mode)).toEqual([row.mode]);
  });

  test("a wake whose row was written before a crash is not offered again after the restart", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput());
    before.processes.exit("bash_ci_1", 0);
    before.deliver.crashAfterRow = true;
    await before.reconciler.reconcile(WORKSPACE);
    expect(before.deliver.offers).toBe(1);
    before.reconciler.dispose();

    const after = createHarness({ transcript: before.transcript, now: T0 + 60_000 });
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.deliver.offers).toBe(0);
    expect((await after.store.read(WORKSPACE)).wakes).toEqual([]);
    expect(after.transcript).toHaveLength(1);
  });

  test("a wake whose context a delivery prepared is offered again as prepared", async () => {
    const h = createHarness();
    await h.reconciler.arm(WORKSPACE, armInput({ wake: { context: "compact" } }));
    h.processes.exit("bash_ci_1", 0);
    h.deliver.outcome = "deferred";
    h.deliver.prepare = true;
    await h.reconciler.reconcile(WORKSPACE);
    h.deliver.outcome = "in-flight";
    h.deliver.prepare = false;
    await h.reconciler.reconcile(WORKSPACE);

    expect(h.wakeContexts.map((context) => context.contextPrepared)).toEqual([false, true]);
    expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
  });
});
