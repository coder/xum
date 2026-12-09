import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TestClock } from "effect/testing";
import { SUBSCRIPTION_HEARTBEAT_INTERVAL_MS } from "@/constants/orpcSubscriptions";
import { disposeAppRuntime, makeAppRuntime } from "@/node/services/di/appRuntime";
import { WatcherOwnerError } from "@/node/services/watchers/watcherOwnerLease";
import { WatcherReconciler } from "@/node/services/watchers/watcherReconciler";
import { WatcherStore, type WatcherSpec } from "@/node/services/watchers/watcherStore";
import { stopWatcher } from "@/node/services/workspaceOperations";
import type { ORPCContext } from "./context";
import {
  attachTerminal,
  subscribeWorkspaceActivity,
  subscribeMetadata,
  subscribeMemoryChanges,
  subscribeWorkspaceChat,
  subscribeWatchers,
} from "./routerSubscriptions";

test("subscription handlers forward the oRPC runtime Clock", async () => {
  const app = makeAppRuntime(TestClock.layer());
  const workspaceService = new EventEmitter();
  const controller = new AbortController();
  const context = { "effect/context": app.context, workspaceService } as unknown as ORPCContext;
  const events: unknown[] = [];
  const consumed = (async () => {
    for await (const event of subscribeWorkspaceActivity(context, controller.signal)) {
      events.push(event);
    }
  })();
  try {
    await app.managed.runPromise(TestClock.adjust(SUBSCRIPTION_HEARTBEAT_INTERVAL_MS));
    expect(events).toEqual([{ type: "heartbeat" }]);
  } finally {
    controller.abort();
    await consumed;
    await disposeAppRuntime(app.managed);
  }
  expect(workspaceService.listenerCount("activity")).toBe(0);
});

test("the activity subscription forwards usage-changed events", async () => {
  const app = makeAppRuntime(TestClock.layer());
  const workspaceService = new EventEmitter();
  const controller = new AbortController();
  const context = { "effect/context": app.context, workspaceService } as unknown as ORPCContext;
  const iterator = subscribeWorkspaceActivity(context, controller.signal);
  try {
    const first = iterator.next();
    for (
      let attempt = 0;
      attempt < 100 && workspaceService.listenerCount("usage-changed") === 0;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    workspaceService.emit("usage-changed", { workspaceId: "ws" });
    expect((await first).value).toEqual({ type: "usage-changed", workspaceId: "ws" });
  } finally {
    controller.abort();
    await iterator.return(undefined);
    await disposeAppRuntime(app.managed);
  }
  expect(workspaceService.listenerCount("usage-changed")).toBe(0);
});

test("onMetadata opens with a snapshot and delivers events emitted while it is built", async () => {
  // #5189: a change published while the snapshot's list is pending must follow the snapshot.
  const app = makeAppRuntime(TestClock.layer());
  const controller = new AbortController();
  const list = Promise.withResolvers<unknown[]>();
  const listCalled = Promise.withResolvers<boolean>();
  const workspaceService = Object.assign(new EventEmitter(), {
    listByArchivedStatus: (archived: boolean) => {
      listCalled.resolve(archived);
      return list.promise;
    },
  });
  const context = { "effect/context": app.context, workspaceService } as unknown as ORPCContext;
  const iterator = subscribeMetadata(context, true, controller.signal);
  try {
    const first = iterator.next();
    expect(await listCalled.promise).toBe(true);
    const update = { workspaceId: "ws-1", metadata: null };
    workspaceService.emit("metadata", update);
    list.resolve([{ id: "ws-2" }]);
    expect((await first).value).toEqual({ type: "snapshot", workspaces: [{ id: "ws-2" }] });
    expect((await iterator.next()).value).toEqual(update);
  } finally {
    controller.abort();
    await iterator.return(undefined);
    await disposeAppRuntime(app.managed);
  }
  expect(workspaceService.listenerCount("metadata")).toBe(0);
});

test("onChat streams replay rows and heartbeats while replayHistory is still running", async () => {
  // #4506: a multi-second replay used to send nothing (not even heartbeats) until it finished,
  // so the renderer's stall watchdog aborted and restarted it.
  const app = makeAppRuntime(TestClock.layer());
  const controller = new AbortController();
  let finishReplay: (() => void) | undefined;
  const session = {
    setLegacyAutoRetryEnabledHint: () => undefined,
    onChatEvent: () => () => undefined,
    scheduleStartupRecovery: () => undefined,
    replayHistory: async (listener: (event: { message: unknown }) => void) => {
      listener({ message: { type: "message", id: "row-1" } });
      await new Promise<void>((resolve) => (finishReplay = resolve));
      listener({ message: { type: "caught-up" } });
    },
  };
  const context = {
    "effect/context": app.context,
    workspaceService: { getOrCreateSession: () => session },
  } as unknown as ORPCContext;
  const events: unknown[] = [];
  const consumed = (async () => {
    const input = { workspaceId: "ws-1" };
    for await (const event of subscribeWorkspaceChat(context, input, controller.signal)) {
      events.push(event);
    }
  })();
  try {
    const waitForEvents = async (count: number) => {
      while (events.length < count) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    await waitForEvents(1);
    await app.managed.runPromise(TestClock.adjust(2 * SUBSCRIPTION_HEARTBEAT_INTERVAL_MS));
    await waitForEvents(3);
    expect(events).toEqual([
      { type: "message", id: "row-1" },
      { type: "heartbeat" },
      { type: "heartbeat" },
    ]);
    finishReplay?.();
    await waitForEvents(4);
    expect(events[3]).toEqual({ type: "caught-up" });
  } finally {
    controller.abort();
    await consumed;
    await disposeAppRuntime(app.managed);
  }
});

test("memory subscriptions match workspace-scope events on the shared memory owner", async () => {
  // Workspace-scope change events carry the memory OWNER (task-tree root);
  // a sub-agent's subscription must see edits to the notebook it shares.
  const app = makeAppRuntime(TestClock.layer());
  const memoryService = new EventEmitter();
  const memoryConsolidationService = new EventEmitter();
  const controller = new AbortController();
  const ownerOf = new Map([["ws-child", "ws-owner"]]);
  const context = {
    "effect/context": app.context,
    workspaceService: { getInfo: () => Promise.resolve(null) },
    memoryService: Object.assign(memoryService, {
      resolveWorkspaceMemoryOwnerId: (workspaceId: string) =>
        ownerOf.get(workspaceId) ?? workspaceId,
    }),
    memoryConsolidationService,
  } as unknown as ORPCContext;
  const stream = subscribeMemoryChanges(context, "ws-child", controller.signal);
  try {
    const first = stream.next();
    // The listener attaches once the generator has started running.
    while (memoryService.listenerCount("change") === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const base = {
      scope: "workspace",
      path: "/memories/workspace/n.md",
      actor: "agent",
      projectPath: "",
    };
    memoryService.emit("change", { ...base, workspaceId: "ws-other" });
    memoryService.emit("change", { ...base, workspaceId: "ws-child" });
    memoryService.emit("change", { ...base, workspaceId: "ws-owner" });
    // Global scope is never filtered: it marks the end of the batch, so
    // receiving it second proves the other/child events were dropped.
    const marker = { ...base, scope: "global", path: "/memories/global/g.md", workspaceId: "" };
    memoryService.emit("change", marker);
    expect((await first).value).toEqual({ ...base, workspaceId: "ws-owner" });
    expect((await stream.next()).value).toEqual(marker);

    // Ownership change for THIS workspace (owner removed): synthesized
    // root-addressed refresh + status refresh, now addressed to the new owner.
    ownerOf.set("ws-child", "ws-child");
    memoryService.emit("ownersInvalidated", ["ws-unrelated"]);
    memoryService.emit("ownersInvalidated", ["ws-child"]);
    expect((await stream.next()).value).toEqual({
      scope: "workspace",
      path: "/memories/workspace",
      actor: "user",
      workspaceId: "ws-child",
      projectPath: "",
    });
    expect((await stream.next()).value).toEqual({
      kind: "consolidation_status",
      workspaceId: "ws-child",
      projectPath: "",
    });
  } finally {
    controller.abort();
    await stream.return(undefined);
    await disposeAppRuntime(app.managed);
  }
  expect(memoryService.listenerCount("change")).toBe(0);
});

test("a pop-out attach hides its session from listSessions until the stream ends (#5673)", async () => {
  const app = makeAppRuntime(TestClock.layer());
  const sessions = ["popped"];
  let popoutAttaches = 0;
  const terminalService = {
    onOutput: () => () => undefined,
    getScreenState: () => "",
    markPopoutAttached: () => {
      popoutAttaches++;
      return () => {
        popoutAttaches--;
      };
    },
  };
  // What listSessions returns, given TerminalService's filter.
  const listed = () => (popoutAttaches > 0 ? [] : sessions);
  const context = { "effect/context": app.context, terminalService } as unknown as ORPCContext;

  const sidebar = new AbortController();
  const sidebarStream = attachTerminal(context, "popped", sidebar.signal);
  const popout = new AbortController();
  const popoutStream = attachTerminal(context, "popped", popout.signal, true);
  try {
    expect((await sidebarStream.next()).value).toEqual({ type: "screenState", data: "" });
    expect((await popoutStream.next()).value).toEqual({ type: "screenState", data: "" });
    // A main-window reload now finds nothing to adopt as a sidebar tab.
    expect(listed()).toEqual([]);

    // The pop-out crashed or reloaded: its connection drops and the session can come back.
    popout.abort();
    await popoutStream.return(undefined);
    expect(listed()).toEqual(["popped"]);
  } finally {
    sidebar.abort();
    popout.abort();
    await sidebarStream.return(undefined);
    await disposeAppRuntime(app.managed);
  }
});

test("the watchers subscription sends the full list on connect and after each change, and Stop ends a watcher", async () => {
  const app = makeAppRuntime(TestClock.layer());
  const sessionsDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watchers-subscription-"));
  const store = new WatcherStore({ sessionsDir });
  const reconciler = new WatcherReconciler({
    store,
    processes: new EventEmitter() as never,
    launcher: { launch: () => Promise.reject(new Error("no runs in this test")) },
    workspaceState: () => "active",
    deliverWake: () => Promise.reject(new Error("no wakes in this test")),
    deliveredWakes: () => Promise.resolve([]),
  });
  const spec = (): Omit<WatcherSpec, "scriptFile"> => ({
    cwd: sessionsDir,
    everySecs: 600,
    monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    wake: { context: "reset" },
    expiresAt: null,
    wakeCapPerDay: 24,
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  const arm = (name: string) =>
    store.upsert(
      "ws",
      name,
      spec(),
      { state: "active", nextRunAt: "2026-12-01T00:10:00.000Z", failures: 2 },
      "echo hi"
    );
  await arm("ci");
  await store.update("ws", (file) => {
    file.watchers[0].status.wakeTimes = [Date.now() - 60_000, Date.now() - 2 * 24 * 60 * 60 * 1000];
    file.watchers[0].status.wakes = 2;
  });
  const context = {
    "effect/context": app.context,
    watcherReconciler: reconciler,
    watcherStore: store,
  } as unknown as ORPCContext;
  const controller = new AbortController();
  const iterator = subscribeWatchers(context, "ws", controller.signal);
  const nextNames = async () => {
    const event = await iterator.next();
    return event.done ? null : event.value.watchers.map((watcher) => watcher.name);
  };
  try {
    const first = await iterator.next();
    expect(first.done ? null : first.value.watchers).toEqual([
      {
        name: "ci",
        taskId: "watch:ci",
        everySecs: 600,
        state: "active",
        pausedBy: null,
        running: false,
        runStartedAt: null,
        nextRunAt: "2026-12-01T00:10:00.000Z",
        failures: 2,
        lastExitAt: null,
        wakes: 2,
        wakesLast24h: 1,
        expiresAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    await arm("dev");
    expect(await nextNames()).toEqual(["ci", "dev"]);
    expect(await stopWatcher(context, "ws", "ci")).toEqual({ success: true, data: undefined });
    expect(await nextNames()).toEqual(["dev"]);
    expect((await stopWatcher(context, "ws", "ci")).success).toBe(false);
    expect((await stopWatcher(context, "../ws", "dev")).success).toBe(false);
  } finally {
    controller.abort();
    await iterator.return(undefined);
    await disposeAppRuntime(app.managed);
    await fsPromises.rm(sessionsDir, { recursive: true, force: true });
  }
});

test("Stop in a Xum process without the root's watcher owner lease says which process runs them", async () => {
  const refusal = new WatcherOwnerError("pid 1 (started at an unknown time)");
  const context = {
    watcherReconciler: { stop: () => Promise.reject(refusal) },
  } as unknown as ORPCContext;

  expect(await stopWatcher(context, "ws", "ci")).toEqual({
    success: false,
    error: refusal.message,
  });
});
