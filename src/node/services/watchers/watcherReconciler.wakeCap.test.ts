import { describe, expect, test } from "bun:test";

import {
  armInput,
  createHarness,
  emitMatch,
  T0,
  setUpTempRoot,
  WORKSPACE,
} from "./watcherReconciler.testHarness";
import { WatcherWakeCapError } from "./watcherStore";
import { buildWatcherWakePrompt } from "./watcherWakePrompt";

setUpTempRoot();

/** What buildWatcherWakePrompt adds to a wake that pauses `watcher` at `cap`. */
function pauseNotice(watcher: string, cap: number): string {
  const without = buildWatcherWakePrompt([]);
  const notice = buildWatcherWakePrompt([], new Map([[watcher, cap]])).slice(without.length);
  // Empty, it would be in every wake and the checks below would prove nothing.
  if (notice.trim() === "") throw new Error("the prompt adds no pause notice");
  return notice;
}

/** The refusal of an arm, or undefined when the arm succeeds. */
function refusalOf(arm: Promise<unknown>): Promise<unknown> {
  return arm.then(
    () => undefined,
    (error: unknown) => error
  );
}

describe("WatcherReconciler wake cap", () => {
  test("a watcher pauses at its wake cap, loses its process and says so in the last wake", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 3 }));
      for (let match = 1; match <= 3; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
        await h.deliveries.accepted(match);
      }
      // The pass the last acceptance poked, or this one, stops the paused watcher's run.
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.processes.terminated).toContain("bash_ci_1");

      expect(h.wakes.slice(0, 2).some((wake) => wake.includes(pauseNotice("ci", 3)))).toBe(false);
      expect(h.wakes[2]).toContain(pauseNotice("ci", 3));
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "paused", pausedBy: "wake-cap", wakes: 3 });
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match owed while the last allowed wake is delivered never wakes the paused watcher's agent", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 1 }));
      const release = Promise.withResolvers<void>();
      h.deliver.held = release.promise;
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.deliveries.offered(1);
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await h.reconciler.drain();
      release.resolve();
      await h.deliveries.accepted(1);
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.processes.terminated).toContain("bash_ci_1");

      expect(h.wakes).toHaveLength(1);
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("the last allowed wake accepted during an archive pass keeps its cap pause after unarchive", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 1 }));
      const release = Promise.withResolvers<void>();
      h.deliver.held = release.promise;
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.deliveries.offered(1);

      // The archive pass reads the watcher still active, and the wake's acceptance starts
      // before the pass writes its pause.
      h.workspace.state = "archived";
      const read = h.store.read.bind(h.store);
      let gated = false;
      h.store.read = async (workspaceId) => {
        const file = await read(workspaceId);
        if (gated) return file;
        gated = true;
        release.resolve();
        await h.deliveries.accepting(1);
        return file;
      };
      await h.reconciler.reconcile(WORKSPACE);
      await h.deliveries.accepted(1);

      h.workspace.state = "active";
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1"]);
      expect((await h.store.read(WORKSPACE)).watchers[0]?.status).toMatchObject({
        state: "paused",
        pausedBy: "wake-cap",
      });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a wake accepted again after its turn fails before streaming counts once", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      h.deliver.acceptTwice = true;
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.deliveries.accepted(1);

      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "active", wakes: 1 });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("arming the same name again keeps the wakes that count toward the wake cap", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.deliveries.accepted(1);
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      emitMatch(h, "bash_ci_2", ["FAIL 2"], 1);
      await h.deliveries.accepted(2);

      expect(h.wakes[1]).toContain(pauseNotice("ci", 2));
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "paused", pausedBy: "wake-cap", wakes: 2 });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a watcher at its wake cap cannot be armed again until its oldest counted wake is 24 h old", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 1 }));
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.deliveries.accepted(1);

      const dayMs = 24 * 3600 * 1000;
      h.setNow(T0 + dayMs - 1);
      const refused = h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 1 }));
      const error = await refusalOf(refused);
      expect(error).toBeInstanceOf(WatcherWakeCapError);
      // The refusal tells when the watcher may be armed again.
      expect(String(error)).toContain(new Date(T0 + dayMs).toISOString());
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await h.reconciler.drain();
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1"]);
      expect(h.wakes).toHaveLength(1);
      expect((await h.store.read(WORKSPACE)).watchers[0]?.status).toMatchObject({
        state: "paused",
        pausedBy: "wake-cap",
        wakes: 1,
      });

      h.setNow(T0 + dayMs);
      const record = await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 1 }));
      expect(record.status.state).toBe("active");
      expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);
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
      await h.deliveries.accepted(1);

      expect(h.wakes[0]).not.toContain(pauseNotice("ci", 2));
      const [record] = (await h.store.read(WORKSPACE)).watchers;
      expect(record.status).toMatchObject({ state: "active", wakeTimes: [T0] });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a watcher with no wake cap keeps waking past 24 wakes in 24 h", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: null }));
      for (let match = 1; match <= 30; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
        await h.deliveries.accepted(match);
      }

      expect(h.wakes).toHaveLength(30);
      expect((await h.store.read(WORKSPACE)).watchers[0]?.status).toMatchObject({
        state: "active",
        wakes: 30,
      });
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a watcher at its wake cap armed again with a higher cap or none keeps its wakes, and with the same cap is refused", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      for (let match = 1; match <= 2; match++) {
        emitMatch(h, "bash_ci_1", [`FAIL ${match}`], match);
        await h.deliveries.accepted(match);
      }

      const refused = h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 2 }));
      expect(await refusalOf(refused)).toBeInstanceOf(WatcherWakeCapError);
      const raised = await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: 3 }));
      expect(raised.status).toMatchObject({ state: "active", wakeTimes: [T0, T0], wakes: 2 });
      // The kept wakes count: the next wake reaches the raised cap.
      emitMatch(h, "bash_ci_2", ["FAIL 3"], 1);
      await h.deliveries.accepted(3);
      expect(h.wakes[2]).toContain(pauseNotice("ci", 3));

      const uncapped = await h.reconciler.arm(WORKSPACE, armInput({ wakeCapPerDay: null }));
      expect(uncapped.status).toMatchObject({ state: "active", wakes: 3 });
    } finally {
      h.reconciler.dispose();
    }
  });
});
