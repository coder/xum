import { EventEmitter } from "node:events";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach } from "bun:test";

import type { BackgroundHandle } from "@/node/runtime/Runtime";
import type { BackgroundProcess } from "@/node/services/backgroundProcessManager";
import type { DeliveredWakeRecord } from "@/node/services/bashMonitorWakeReconciler";

import { watcherOwnerLease, type WatcherOwnerLease } from "./watcherOwnerLease";
import { WatcherReconciler, type WatcherWorkspaceState } from "./watcherReconciler";
import { WatcherStore, type WatcherArmInput, type WatcherWake } from "./watcherStore";
import type { WatcherWakeContext } from "./watcherWakePrompt";

export const WORKSPACE = "ws-1";
export const T0 = Date.parse("2026-12-01T00:00:00.000Z");

type FakeProcess = Pick<
  BackgroundProcess,
  | "workspaceId"
  | "status"
  | "exitCode"
  | "outputDir"
  | "watcher"
  | "startTime"
  | "terminationRequested"
  | "terminatedByTimeout"
> & { handle?: Pick<BackgroundHandle, "getOutputFileSize" | "readOutput"> };

/** Reads a fake run's output.log the way a real handle reads it, without its symlink guard. */
export function fileOutput(outputDir: string): NonNullable<FakeProcess["handle"]> {
  const log = path.join(outputDir, "output.log");
  return {
    getOutputFileSize: async () => (await fsPromises.stat(log).catch(() => null))?.size ?? 0,
    readOutput: async (offset, maxBytes) => {
      const bytes = (await fsPromises.readFile(log).catch(() => Buffer.alloc(0))).subarray(
        offset,
        maxBytes == null ? undefined : offset + maxBytes
      );
      const newOffset = offset + bytes.length;
      return { content: bytes.toString("utf8"), newOffset, fileSize: newOffset };
    },
  };
}

/** The BackgroundProcessManager surface the reconciler uses, with processes the test drives. */
class FakeProcesses extends EventEmitter {
  readonly procs = new Map<string, FakeProcess>();
  readonly terminated: string[] = [];
  /** Ids whose spawn record an orphan kill went to. */
  readonly orphanKills: string[] = [];
  /** Outcomes the next record kills report, in order; then each reports "killed". */
  readonly orphanOutcomes: Array<"killed" | "settled" | "unknown"> = [];

  getProcess(processId: string): Promise<BackgroundProcess | null> {
    return Promise.resolve((this.procs.get(processId) ?? null) as BackgroundProcess | null);
  }

  terminate(processId: string): Promise<{ success: true }> {
    this.terminated.push(processId);
    const proc = this.procs.get(processId);
    if (proc != null) proc.status = "killed";
    return Promise.resolve({ success: true });
  }

  /** Kills a run as its own timeout does. */
  timeOut(processId: string): Promise<{ success: true }> {
    const proc = this.procs.get(processId);
    if (proc != null) proc.terminatedByTimeout = true;
    return this.terminate(processId);
  }

  killOrphanRecord(
    processId: string,
    outputDir: string
  ): Promise<"tracked" | "killed" | "settled" | "unknown"> {
    // Like BackgroundProcessManager: "tracked" only for the tracked process of this very run.
    if (this.procs.get(processId)?.outputDir === outputDir) return Promise.resolve("tracked");
    this.orphanKills.push(processId);
    return Promise.resolve(this.orphanOutcomes.shift() ?? "killed");
  }

  exit(processId: string, exitCode: number): void {
    const proc = this.procs.get(processId);
    if (proc == null) throw new Error(`no process ${processId}`);
    proc.status = "exited";
    proc.exitCode = exitCode;
  }
}

export interface Harness {
  reconciler: WatcherReconciler;
  store: WatcherStore;
  processes: FakeProcesses;
  launches: string[];
  /** Launch failures to return, in order, before launches succeed again. */
  launchFailures: Array<"refused" | "script-missing" | "unsupported-host">;
  /** How many launches had finished each time the reconciler gave its owner lease up. */
  leaseReleases: number[];
  /** `held`: a launch that waits for it before its process starts; `called`: launches begun. */
  launch: { held?: Promise<void>; called(count: number): Promise<void> };
  wakes: string[];
  /** The wake card records of each delivered wake. */
  wakeCards: Array<
    Array<{ filter?: string; filterExclude?: boolean; terminal?: { exitCode?: number } }>
  >;
  /** The context each delivered wake asked for. */
  wakeContexts: WatcherWakeContext[];
  /** The owed wakes in the store as each delivery was offered: why each wake is owed. */
  offeredWakes: Array<Array<Pick<WatcherWake, "watcher" | "kind" | "cause">>>;
  setNow(ms: number): void;
  /** `held`: a delivery that waits for it before its wake is accepted. */
  deliver: {
    outcome: "in-flight" | "deferred";
    held?: Promise<void>;
    offers: number;
    acceptTwice?: boolean;
    /** Each delivery reports that a compaction for its wakes started. */
    prepare?: boolean;
    /** Xum exits after a delivery wrote its wake row and before the row's turn accepted it. */
    crashAfterRow?: boolean;
  };
  workspace: { state: WatcherWorkspaceState };
  /** "watcher.ended" rows as `<status>: <reason>`. */
  timeline: string[];
  /** Timers the reconciler armed and has not cancelled; a test fires them. */
  timers: Set<{ fn: () => void; ms: number }>;
  /** The wake records of the rows delivered so far, shared across a restart. */
  transcript: DeliveredWakeRecord[];
  /**
   * Resolve once that many deliveries were offered, called their acceptance (which may still be
   * writing), or finished it: signalled, never polled.
   */
  deliveries: {
    offered(count: number): Promise<void>;
    accepting(count: number): Promise<void>;
    accepted(count: number): Promise<void>;
  };
}

/** A count that resolves a wait for each value it reaches. */
function signalledCount(): { bump(): void; reached(count: number): Promise<void> } {
  let value = 0;
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  return {
    bump() {
      value++;
      for (const waiter of waiters.filter((w) => w.count <= value)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    },
    reached(count) {
      if (value >= count) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ count, resolve }));
    },
  };
}

let root: string;

/** The match listener records asynchronously and has no completion signal. */
export async function waitFor(condition: () => Promise<boolean>, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition not reached");
}

/** Gives each test of the calling file a fresh temp dir; call it once at the file's top level. */
export function setUpTempRoot(): void {
  beforeEach(async () => {
    root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watcher-reconciler-"));
  });
  afterEach(async () => {
    await fsPromises.rm(root, { recursive: true, force: true });
  });
}

/** The current test's temp dir. */
export function tempRoot(): string {
  return root;
}

/** The watcher owner lease's lock file in the current test's temp dir. */
export function ownerLockPath(): string {
  return path.join(root, "watchers.owner.lock");
}

/** The lease, recording each release with `onRelease`. */
function recordedLease(lease: WatcherOwnerLease, onRelease: () => void): WatcherOwnerLease {
  return async () => {
    const got = await lease();
    if ("holder" in got) return got;
    return {
      release: () => {
        onRelease();
        return got.release();
      },
    };
  };
}

/** `lease`: the reconciler runs watchers only while it holds the temp dir's owner lease. */
export function createHarness(
  options: { transcript?: DeliveredWakeRecord[]; now?: number; lease?: boolean } = {}
): Harness {
  const store = new WatcherStore({ sessionsDir: root });
  const processes = new FakeProcesses();
  const launches: string[] = [];
  const launchFailures: Harness["launchFailures"] = [];
  const leaseReleases: number[] = [];
  const launchCalls = signalledCount();
  const launch: Harness["launch"] = { called: (count) => launchCalls.reached(count) };
  const wakes: string[] = [];
  const wakeCards: Harness["wakeCards"] = [];
  const wakeContexts: WatcherWakeContext[] = [];
  const offeredWakes: Harness["offeredWakes"] = [];
  const deliver: Harness["deliver"] = { outcome: "in-flight", offers: 0 };
  const offered = signalledCount();
  const accepting = signalledCount();
  const accepted = signalledCount();
  const workspace: Harness["workspace"] = { state: "active" };
  const timeline: string[] = [];
  const transcript = options.transcript ?? [];
  let now = options.now ?? T0;
  const timers = new Set<{ fn: () => void; ms: number }>();
  const reconciler = new WatcherReconciler({
    store,
    processes: processes as never,
    launcher: {
      launch: async (workspaceId, record, generation) => {
        launchCalls.bump();
        await launch.held;
        const failure = launchFailures.shift();
        if (failure != null) return { ok: false, error: failure, reason: failure };
        const processId = `bash_${record.name}_${generation}`;
        const outputDir = path.join(root, "out", workspaceId, processId);
        await fsPromises.mkdir(outputDir, { recursive: true });
        processes.procs.set(processId, {
          workspaceId,
          status: "running",
          outputDir,
          handle: fileOutput(outputDir),
          watcher: { name: record.name, generation },
          startTime: now,
        });
        launches.push(processId);
        return { ok: true, processId, outputDir };
      },
    },
    ownerLease:
      options.lease === true
        ? recordedLease(watcherOwnerLease(ownerLockPath()), () =>
            leaseReleases.push(launches.length)
          )
        : undefined,
    workspaceState: () => workspace.state,
    deliverWake: async (workspaceId, prompt, metadata, onAccepted, wakeContext) => {
      deliver.offers++;
      offered.bump();
      wakeContexts.push(wakeContext);
      if (deliver.prepare === true) await wakeContext.onContextPrepared();
      if (deliver.outcome === "deferred") return "deferred";
      await deliver.held;
      offeredWakes.push(
        (await store.read(workspaceId)).wakes.map(({ watcher, kind, cause }) => ({
          watcher,
          kind,
          cause,
        }))
      );
      // What the model reads: the prompt and the matched lines its tool result carries.
      wakes.push([prompt, ...(metadata.watcherOutput ?? []).flatMap((o) => o.lines)].join("\n"));
      wakeCards.push(metadata.records);
      transcript.push(
        ...metadata.records.map(({ processId, wakeUpdatedAt }) => ({ processId, wakeUpdatedAt }))
      );
      if (deliver.crashAfterRow === true) return "in-flight";
      const acceptance = onAccepted();
      accepting.bump();
      await acceptance;
      // The monitor path calls it again when the accepted turn fails before streaming.
      if (deliver.acceptTwice === true) await onAccepted();
      accepted.bump();
      return "in-flight";
    },
    deliveredWakes: () => Promise.resolve(transcript),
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
    leaseReleases,
    launch,
    wakes,
    wakeCards,
    wakeContexts,
    offeredWakes,
    deliver,
    workspace,
    timeline,
    setNow: (ms) => {
      now = ms;
    },
    timers,
    transcript,
    deliveries: {
      offered: (count) => offered.reached(count),
      accepting: (count) => accepting.reached(count),
      accepted: (count) => accepted.reached(count),
    },
  };
}

export function armInput(overrides: Partial<WatcherArmInput["spec"]> = {}): WatcherArmInput {
  return {
    name: "ci",
    script: "echo hi",
    spec: {
      cwd: root,
      monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
      wake: { context: "reset" },
      expiresAt: null,
      wakeCapPerDay: 24,
      ...overrides,
    },
  };
}

/** A monitor flush as the BackgroundProcessManager sends it: the match, then a change event. */
export function emitMatch(
  h: Harness,
  processId: string,
  lines: string[],
  totalMatches: number
): void {
  h.processes.emit("monitor:match", WORKSPACE, { processId, lines, totalMatches });
  h.processes.emit("change", WORKSPACE);
}
