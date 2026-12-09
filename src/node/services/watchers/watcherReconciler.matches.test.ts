import * as path from "node:path";

import { describe, expect, test } from "bun:test";

import type { MuxMessageMetadata } from "@/common/types/message";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";

import {
  armInput,
  createHarness,
  emitMatch,
  T0,
  tempRoot,
  setUpTempRoot,
  waitFor,
  WORKSPACE,
} from "./watcherReconciler.testHarness";
import { WatcherStore } from "./watcherStore";
import { WatcherReconciler } from "./watcherReconciler";

setUpTempRoot();

const MONITOR = { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: false };

describe("WatcherReconciler matches", () => {
  test("a kept-alive watcher's match wakes the agent and stays owed while the workspace is busy", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      emitMatch(h, "bash_ci_1", ["FAIL deploy"], 1);
      await h.reconciler.drain();
      expect((await h.store.read(WORKSPACE)).wakes).toHaveLength(1);
      expect(h.wakes).toEqual([]);

      h.deliver.outcome = "in-flight";
      await h.reconciler.reconcile(WORKSPACE);
      // A pass the match poked may hold the delivery: reconcile() then leaves it to that pass.
      await h.deliveries.accepted(1);
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]).toContain("FAIL deploy");
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match of a watcher armed before start() is counted and owed", async () => {
    const h = createHarness();
    h.deliver.outcome = "deferred";
    await h.reconciler.arm(WORKSPACE, armInput());
    emitMatch(h, "bash_ci_1", ["FAIL early"], 1);
    await h.reconciler.drain();
    await h.reconciler.start();
    try {
      const file = await h.store.read(WORKSPACE);
      expect(file.watchers[0]?.status.matches).toBe(1);
      expect(file.wakes.map((wake) => wake.lines)).toEqual([["FAIL early"]]);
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
        // The pass the match poked offers first: a reconcile() overlapping its delivery would
        // leave the offer to it.
        await h.deliveries.offered(offersBefore + 2 * match - 1);
        await h.reconciler.reconcile(WORKSPACE);
      }

      // Three match passes and the three asked for here.
      expect(h.deliver.offers - offersBefore).toBe(6);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match that merges into a wake whose context a delivery prepared keeps it prepared", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(
        WORKSPACE,
        armInput({ monitor: MONITOR, wake: { context: "compact" } })
      );
      h.deliver.outcome = "deferred";
      h.deliver.prepare = true;
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.reconciler.drain();
      h.deliver.prepare = false;
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await h.reconciler.drain();
      h.deliver.outcome = "in-flight";
      await h.reconciler.reconcile(WORKSPACE);
      await h.deliveries.accepted(1);

      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]).toContain("FAIL 1\nFAIL 2");
      expect(h.wakeContexts.at(-1)?.contextPrepared).toBe(true);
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
      await h.reconciler.drain();

      const { wakes } = await h.store.read(WORKSPACE);
      expect(wakes).toHaveLength(1);
      expect(wakes[0].lines).toHaveLength(50);
      expect(wakes[0].lines.at(-1)).toBe("FAIL 120");
      expect(wakes[0].dropped).toBe(70);

      h.deliver.outcome = "in-flight";
      await h.reconciler.reconcile(WORKSPACE);
      // A pass the match poked may hold the delivery: reconcile() then leaves it to that pass.
      await h.deliveries.accepted(1);
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]).toContain("FAIL 120");
      expect(h.wakes[0]).not.toContain("FAIL 70\n");
      // The count of the dropped lines reaches the model.
      expect(h.wakes[0]).toMatch(/\b70\b/);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a run's last match, emitted while a pass looks up the run, is delivered before its exit ends the watcher", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      await h.reconciler.reconcile(WORKSPACE);
      const lookup = Promise.withResolvers<void>();
      const looking = Promise.withResolvers<void>();
      const getProcess = h.processes.getProcess.bind(h.processes);
      let held = false;
      h.processes.getProcess = async (processId) => {
        if (!held) {
          held = true;
          looking.resolve();
          await lookup.promise;
        }
        return getProcess(processId);
      };
      const pass = h.reconciler.reconcile(WORKSPACE);
      await looking.promise;
      // The pass holds the workspace lock: the last match's write queues behind it.
      h.processes.exit("bash_ci_1", 0);
      emitMatch(h, "bash_ci_1", ["FAIL last"], 1);
      lookup.resolve();
      await pass;

      // Every delivery reads the ledger after the match's write, which queued first.
      await h.deliveries.accepted(1);
      expect(h.wakes[0]).toContain("FAIL last");
      // A later pass ends the watcher; no signal tells which one.
      await waitFor(async () => (await h.store.read(WORKSPACE)).watchers.length === 0);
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
      // The pass FAIL 1 poked offers it and holds there.
      await h.deliveries.offered(1);
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await h.reconciler.drain();
      release.resolve();
      // The accepted wake pokes a pass, which offers the match still owed.
      await h.deliveries.accepted(2);

      expect(h.wakes).toHaveLength(2);
      expect(h.wakes[0]).toContain("FAIL 1");
      expect(h.wakes[1]).toContain("FAIL 2");
      expect(h.wakes[1]).not.toContain("FAIL 1");
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match while a delivery reads the ledger is never sent again with the wake it read", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput());
      h.deliver.outcome = "deferred";
      emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
      await h.reconciler.drain();
      await h.reconciler.reconcile(WORKSPACE);
      h.deliver.outcome = "in-flight";

      // The delivery's read returns the ledger as it was before FAIL 2, after FAIL 2 had its
      // chance to land: unless the read holds it back, it merges into the wake being read.
      const read = h.store.read.bind(h.store);
      let gated = false;
      h.store.read = async (workspaceId) => {
        if (gated) return read(workspaceId);
        gated = true;
        const before = await read(workspaceId);
        emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
        for (let attempt = 0; attempt < 30; attempt++) {
          if ((await read(workspaceId)).watchers[0]?.status.matches === 2) break;
          await Bun.sleep(10);
        }
        return before;
      };
      await h.reconciler.deliverOwed(WORKSPACE);
      // FAIL 1's acceptance pokes the pass that delivers FAIL 2.
      await h.deliveries.accepted(2);
      expect((await h.store.read(WORKSPACE)).wakes).toEqual([]);

      const sent = (line: string) => h.wakes.filter((wake) => wake.includes(line)).length;
      expect({ "FAIL 1": sent("FAIL 1"), "FAIL 2": sent("FAIL 2") }).toEqual({
        "FAIL 1": 1,
        "FAIL 2": 1,
      });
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
      await h.reconciler.drain();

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
      await h.reconciler.drain();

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
      await h.deliveries.accepted(1);

      expect(h.wakeCards).toMatchObject([[{ filter: "^ok$", filterExclude: true }]]);
    } finally {
      h.reconciler.dispose();
    }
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
      await h.deliveries.accepted(1);
      expect((await h.store.read(WORKSPACE)).watchers).toHaveLength(1);

      // The match's own write ends the watcher.
      emitMatch(h, "bash_ci_1", ["FAIL 2"], 2);
      await h.reconciler.drain();
      expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
      expect(h.processes.terminated).toEqual(["bash_ci_1"]);
      expect(h.timeline).toEqual(["completed: max events"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a watcher whose persisted match count reached max_events ends after a restart instead of running again", async () => {
    const before = createHarness();
    await before.reconciler.arm(WORKSPACE, armInput({ monitor: { ...MONITOR, maxEvents: 2 } }));
    // Xum stopped after the second match's count was written and before the watcher ended.
    await before.store.update(WORKSPACE, (file) => {
      file.watchers[0].status.matches = 2;
    });

    const after = createHarness();
    await after.reconciler.reconcile(WORKSPACE);

    expect(after.launches).toEqual([]);
    expect(after.processes.orphanKills).toEqual(["bash_ci_1"]);
    expect((await after.store.read(WORKSPACE)).watchers).toEqual([]);
    expect(after.timeline).toEqual(["completed: max events"]);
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
      await h.deliveries.accepted(1);
      h.processes.exit("bash_ci_1", 1);
      await h.reconciler.reconcile(WORKSPACE);
      h.setNow(T0 + 60_000);
      await h.reconciler.reconcile(WORKSPACE);
      expect(h.launches).toEqual(["bash_ci_1", "bash_ci_2"]);

      emitMatch(h, "bash_ci_2", ["FAIL 2"], 1);
      await h.reconciler.drain();
      expect((await h.store.read(WORKSPACE)).watchers).toEqual([]);
      expect(h.timeline).toEqual(["completed: max events"]);
    } finally {
      h.reconciler.dispose();
    }
  });

  test("a match that arrives right before shutdown writes nothing after it", async () => {
    const h = createHarness();
    await h.reconciler.start();
    await h.reconciler.arm(WORKSPACE, armInput({ monitor: { ...MONITOR, maxEvents: 1 } }));
    const saved = await h.store.read(WORKSPACE);

    emitMatch(h, "bash_ci_1", ["FAIL 1"], 1);
    h.reconciler.dispose();
    await h.reconciler.drain();

    expect(await h.store.read(WORKSPACE)).toEqual(saved);
    expect(h.processes.terminated).toEqual([]);
  });

  test("a match queued behind an archive pass is not counted again once the pass stops its run", async () => {
    const h = createHarness();
    await h.reconciler.start();
    try {
      await h.reconciler.arm(WORKSPACE, armInput({ monitor: { ...MONITOR, maxEvents: 6 } }));
      h.deliver.outcome = "deferred";
      emitMatch(h, "bash_ci_1", ["FAIL 1", "FAIL 2", "FAIL 3"], 3);
      await h.reconciler.drain();

      h.workspace.state = "archived";
      const pass = h.reconciler.reconcile(WORKSPACE);
      emitMatch(h, "bash_ci_1", ["FAIL 4"], 4);
      await pass;
      await h.reconciler.drain();

      const [paused] = (await h.store.read(WORKSPACE)).watchers;
      expect(paused.status.state).toBe("paused");
      expect(paused.status.matches).toBe(3);
      expect(h.timeline).toEqual([]);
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
      await h.deliveries.accepted(1);
      expect(h.wakes[0]).toContain("FAIL fresh");
      expect(h.wakes[0]).not.toContain("FAIL stale");
    } finally {
      h.reconciler.dispose();
    }
  });
});

describe("WatcherReconciler with a real BackgroundProcessManager", () => {
  test("a kept-alive watcher that prints its match and exits wakes with the line and its end", async () => {
    const root = tempRoot();
    const manager = new BackgroundProcessManager(path.join(root, "bg"));
    const runtime = new LocalRuntime(root);
    const store = new WatcherStore({ sessionsDir: path.join(root, "sessions") });
    const deliveries: Array<Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }>> = [];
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
      deliveredWakes: () => Promise.resolve([]),
      deliverWake: async (_workspaceId, _prompt, metadata, onAccepted) => {
        deliveries.push(metadata);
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

      const outputs = deliveries.flatMap((metadata) => metadata.watcherOutput ?? []);
      expect(outputs.flatMap((output) => output.lines)).toContain("DONE");
      const records = deliveries.flatMap((metadata) => metadata.records);
      expect(records.map((record) => record.terminal)).toContainEqual({
        status: "exited",
        exitCode: 0,
      });
    } finally {
      reconciler.dispose();
      await manager.terminateAll();
    }
  });
});
