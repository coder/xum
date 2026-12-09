import { spawnSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";

import { describe, expect, test } from "bun:test";

import { WatcherOwnerError, WatcherShutdownError } from "./watcherOwnerLease";
import {
  armInput,
  createHarness,
  emitMatch,
  ownerLockPath,
  setUpTempRoot,
  WORKSPACE,
  type Harness,
} from "./watcherReconciler.testHarness";

setUpTempRoot();

/** A pid that exited, so it is provably dead. */
function deadPid(): number {
  for (;;) {
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    try {
      process.kill(pid, 0);
    } catch {
      return pid;
    }
  }
}

function fireTick(h: Harness): void {
  for (const timer of [...h.timers]) if (timer.ms === 30_000) timer.fn();
}

async function shutDown(...harnesses: Harness[]): Promise<void> {
  for (const h of harnesses) {
    h.reconciler.dispose();
    await h.reconciler.drain();
  }
}

// Two Xum processes on one root (the desktop app and `xum server`) each run a reconciler on the
// same watchers.json, with their own process managers.
describe("WatcherReconciler owner lease", () => {
  test("only the lease holder runs the watchers; the other kills no run and refuses an arm", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      await owner.reconciler.arm(WORKSPACE, armInput());
      const [runId] = owner.launches;

      await other.reconciler.reconcile(WORKSPACE);
      fireTick(other);
      await owner.reconciler.reconcile(WORKSPACE);

      expect(other.processes.orphanKills).toEqual([]);
      expect(other.launches).toEqual([]);
      expect(owner.launches).toEqual([runId]);
      const [record] = (await owner.store.read(WORKSPACE)).watchers;
      expect(record.status.run?.processId).toBe(runId);
      const refused = await other.reconciler.arm(WORKSPACE, armInput({ everySecs: 60 })).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(WatcherOwnerError);
      expect((refused as Error).message).toContain(`pid ${process.pid}`);
    } finally {
      await shutDown(owner, other);
    }
  });

  test("the other process takes the watchers over at its next tick after the owner shuts down", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      await owner.reconciler.arm(WORKSPACE, armInput());
      const [runId] = owner.launches;
      await shutDown(owner);

      fireTick(other);
      // Its pass waits for the lease the tick is taking.
      await other.reconciler.reconcile(WORKSPACE);
      expect(other.launches).toHaveLength(1);

      // The old owner's run died with it; the new owner ends its record and starts it anew.
      expect(other.processes.orphanKills).toEqual([runId]);
      await other.reconciler.arm(WORKSPACE, armInput({ everySecs: 60 }));
    } finally {
      await shutDown(owner, other);
    }
  });

  test("a watcher the owner arms reaches the other process's watcher listeners at its next tick", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      // A watchers subscription on the other process reads the list, then waits for changes.
      expect(await other.reconciler.list(WORKSPACE)).toEqual([]);
      const changed = new Promise<string>((resolve) => other.store.onChange(resolve));
      await owner.reconciler.arm(WORKSPACE, armInput());

      fireTick(other);

      expect(await changed).toBe(WORKSPACE);
      expect((await other.reconciler.list(WORKSPACE)).map((watcher) => watcher.name)).toEqual([
        "ci",
      ]);
    } finally {
      await shutDown(owner, other);
    }
  });

  test("a process that takes over the lease tells its watcher listeners about the old owner's last writes", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      await owner.reconciler.arm(WORKSPACE, armInput());
      // A watchers subscription on the other process reads the list, then waits for changes.
      expect((await other.reconciler.list(WORKSPACE)).map((watcher) => watcher.name)).toEqual([
        "ci",
      ]);
      const changed: string[] = [];
      other.store.onChange((workspaceId) => changed.push(workspaceId));

      // The owner stops the last watcher and exits before the other process's next tick.
      await owner.reconciler.stop(WORKSPACE, "ci");
      await shutDown(owner);
      fireTick(other);
      // Joins the tick's lease try: both wait for the one in flight.
      await other.reconciler.reconcile(WORKSPACE);

      expect(changed).toContain(WORKSPACE);
      expect(await other.reconciler.list(WORKSPACE)).toEqual([]);
    } finally {
      await shutDown(owner, other);
    }
  });

  test("an owner that shuts down during a launch keeps the lease until it ends, and kills that run", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      const launch = Promise.withResolvers<void>();
      owner.launch.held = launch.promise;
      const arming = owner.reconciler.arm(WORKSPACE, armInput());
      await owner.launch.called(1);
      owner.reconciler.dispose();

      await other.reconciler.reconcile(WORKSPACE);
      expect(other.launches).toEqual([]);

      launch.resolve();
      await arming;
      await owner.reconciler.drain();
      // The lease was given up after the launch; its process is killed, not recorded.
      expect(owner.leaseReleases).toEqual([1]);
      expect(owner.launches).toEqual(["bash_ci_1"]);
      expect(owner.processes.terminated).toEqual(["bash_ci_1"]);

      fireTick(other);
      await other.reconciler.reconcile(WORKSPACE);
      expect(other.launches).toEqual(["bash_ci_2"]);
      const [record] = (await other.store.read(WORKSPACE)).watchers;
      expect(record.status.run?.processId).toBe("bash_ci_2");
    } finally {
      await shutDown(owner, other);
    }
  });

  test("an owner that shuts down while it delivers a wake keeps the lease until the delivery ends, and the wake is sent once", async () => {
    const owner = createHarness({ lease: true });
    const other = createHarness({ lease: true });
    try {
      await owner.reconciler.start();
      await other.reconciler.start();
      await owner.reconciler.arm(WORKSPACE, armInput());
      const delivery = Promise.withResolvers<void>();
      owner.deliver.held = delivery.promise;
      emitMatch(owner, "bash_ci_1", ["FAIL deploy"], 1);
      await owner.deliveries.offered(1);
      owner.reconciler.dispose();

      // No event marks a release that must not happen: give an early one time to land.
      await Bun.sleep(10);
      fireTick(other);
      await other.reconciler.reconcile(WORKSPACE);
      expect(owner.leaseReleases).toEqual([]);
      expect(other.deliver.offers).toBe(0);

      delivery.resolve();
      await owner.deliveries.accepted(1);
      await owner.reconciler.drain();
      expect(owner.leaseReleases).toEqual([1]);

      fireTick(other);
      await other.reconciler.reconcile(WORKSPACE);
      expect(other.deliver.offers).toBe(0);
      expect(owner.wakes).toHaveLength(1);
    } finally {
      await shutDown(owner, other);
    }
  });

  test("an arm that waits for the owner's workspace scan when shutdown starts is refused, and the lease is kept until it is", async () => {
    const h = createHarness({ lease: true });
    try {
      const scan = Promise.withResolvers<void>();
      const scanning = Promise.withResolvers<void>();
      const listWorkspaceIds = h.store.listWorkspaceIds.bind(h.store);
      h.store.listWorkspaceIds = async () => {
        scanning.resolve();
        await scan.promise;
        return listWorkspaceIds();
      };
      const arming = h.reconciler.arm(WORKSPACE, armInput()).then(
        () => undefined,
        (error: unknown) => error
      );
      await scanning.promise;
      h.reconciler.dispose();

      // No event marks a release that must not happen: give an early one time to land.
      await Bun.sleep(10);
      expect(h.leaseReleases).toEqual([]);

      scan.resolve();
      expect(await arming).toBeInstanceOf(WatcherShutdownError);
      await h.reconciler.drain();
      expect(h.leaseReleases).toHaveLength(1);
      expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
    } finally {
      await shutDown(h);
    }
  });

  test("a lease left by a dead process is taken at startup", async () => {
    await fsPromises.writeFile(
      ownerLockPath(),
      JSON.stringify({ pid: deadPid(), token: "dead", acquiredAt: Date.now() })
    );
    const h = createHarness({ lease: true });
    try {
      await h.reconciler.start();
      await h.reconciler.arm(WORKSPACE, armInput());

      expect(h.launches).toHaveLength(1);
    } finally {
      await shutDown(h);
    }
  });
});
