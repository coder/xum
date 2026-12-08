/**
 * The driver of the turn-queue oracle (concurrencyTurns.oracle.ts). It runs a plan against the real
 * KeyedTurnQueue, MutexMap, AsyncMutex, AsyncSemaphore and raceWithAbortAndTimeout, records every
 * call it makes into them as an `input` observation, and records what they give back.
 */
import { getEventListeners } from "node:events";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { AsyncSemaphore } from "@/node/utils/concurrency/asyncSemaphore";
import { KeyedTurnQueue } from "@/node/utils/concurrency/keyedTurnQueue";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import type { HostClock } from "@/node/utils/hostClock";
import {
  DRAIN,
  MAP_KEYS,
  QUEUE_KEYS,
  REASONS,
  TURN,
  describeFailure,
  failureOf,
  gatedJob,
  isKeyed,
  lineOfStep,
  linesOf,
  sameValueZero,
  valueOf,
  type Input,
  type ManyKeysHistory,
  type Observe,
  type Primitive,
  type RaceHistory,
  type RaceOutcome,
  type Settled,
  type TurnPlan,
} from "./concurrencyTurnsModel";

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onValue, onFailure) => {
    resolve = onValue;
    reject = onFailure;
  });
  return { promise, resolve, reject };
}

/** The driver's record of a call that may throw synchronously. */
export type Attempt<T> = { returned: T } | { threw: string };
export function attempt<T>(call: () => T): Attempt<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: describeFailure(error) };
  }
}

/** A promise that rejects with `reason`, which need not be an Error. */
export const rejected = async (reason: unknown): Promise<never> => {
  throw reason;
};

/**
 * Lets `gap` microtasks pass, or drains every queued task and calls `onDrain`. A gap of 0 returns
 * undefined, so the caller's next step runs in the same synchronous step: awaiting even a settled
 * promise would let a microtask pass.
 */
export function pause(gap: number, onDrain: () => void): Promise<void> | undefined {
  if (gap === 0) return undefined;
  if (gap === DRAIN) return drain().then(onDrain);
  let ticks: Promise<void> = Promise.resolve();
  for (let tick = 1; tick < gap; tick += 1) ticks = ticks.then();
  return ticks;
}
// None of the owned primitives arms a timer, so one turn of the event loop runs every task.
export const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The keys that hold an entry in the queue's or the map's private map, as lines. Read through
 * this one cast because neither class exposes its size (decision Q7 A).
 */
export function entryLines(
  primitive: Primitive,
  target: KeyedTurnQueue | MutexMap<unknown>
): number[] {
  const { tails, locks } = target as unknown as {
    tails?: Map<string, unknown>;
    locks?: Map<unknown, unknown>;
  };
  const keys = [...(tails ?? locks ?? new Map<unknown, unknown>()).keys()];
  return keys
    .map((key) =>
      primitive === "queue"
        ? QUEUE_KEYS.indexOf(key as (typeof QUEUE_KEYS)[number])
        : MAP_KEYS.findIndex((other) => sameValueZero(other, key))
    )
    .sort((left, right) => left - right);
}

/**
 * Drives a queue or mutex-map plan. With `only`, the steps of every other line pause for their
 * gap instead, so `only` runs alone with the timing it had beside the others.
 */
export async function driveKeyed(plan: TurnPlan, observe: Observe, only?: number): Promise<void> {
  const queue = new KeyedTurnQueue();
  const map = new MutexMap<unknown>();
  const live = plan.calls.map((call, id) => ({
    controller: new AbortController(),
    gate: deferred<boolean>(),
    arrived: false,
    ended: false,
    failure: failureOf(call.job, id),
  }));
  const running = new Map<number, number>();
  const input = (value: Input) => observe("input", value);
  const snapshot = () =>
    observe("drain", {
      entries: entryLines(plan.primitive, plan.primitive === "queue" ? queue : map),
    });

  const job = (id: number) => (): Promise<string> => {
    const call = plan.calls[id];
    const count = (running.get(call.line) ?? 0) + 1;
    running.set(call.line, count);
    observe("start", {
      call: id,
      aborted: live[call.signal].controller.signal.aborted,
      running: count,
    });
    const leave = () => running.set(call.line, (running.get(call.line) ?? 1) - 1);
    if (call.inner !== undefined) arrive(call.inner);
    if (gatedJob(call.job))
      return live[id].gate.promise.then((reject) => {
        leave();
        if (reject) throw live[id].failure;
        return valueOf(id);
      });
    leave();
    if (call.job === "throw") throw live[id].failure;
    return call.job === "ok" ? Promise.resolve(valueOf(id)) : rejected(live[id].failure);
  };
  const arrive = (id: number) => {
    const call = plan.calls[id];
    live[id].arrived = true;
    if (call.preAborted) {
      input({ input: "abort", call: id });
      live[id].controller.abort();
    }
    input({ input: "arrive", call: id });
    const result = attempt(() =>
      plan.primitive === "queue"
        ? queue.run(QUEUE_KEYS[call.key], live[call.signal].controller.signal, job(id))
        : map.withLock(MAP_KEYS[call.key], job(id))
    );
    if ("threw" in result) {
      observe("throw", { call: id, threw: result.threw });
      return;
    }
    const settled = (outcome: Settled) => observe("settle", { call: id, outcome });
    result.returned.then(
      (value) => settled(value === null ? { cancelled: true } : { value }),
      (error: unknown) =>
        settled({ failed: describeFailure(error), same: error === live[id].failure })
    );
  };
  const end = (id: number, reject: boolean) => {
    if (live[id].ended) return;
    live[id].ended = true;
    input({ input: "end", call: id, reject });
    live[id].gate.resolve(reject);
  };

  for (const step of plan.steps) {
    const line = lineOfStep(plan, step);
    if (only === undefined || line === only) {
      if (step.op === "arrive") arrive(step.call);
      else if (step.op === "end") end(step.call, step.reject);
      else if (step.op === "abort") {
        input({ input: "abort", call: step.call });
        live[step.call].controller.abort();
      }
    }
    const wait = pause(step.gap, snapshot);
    if (wait !== undefined) await wait;
  }
  // Close: let the last steps settle, open every gate, and drain once more.
  await drain();
  plan.calls.forEach((call, id) => {
    if (live[id].arrived && gatedJob(call.job)) end(id, false);
  });
  await pause(DRAIN, snapshot);
}

/** Drives a mutex or semaphore plan; then, once every caller has released, probes the idle lock. */
export async function driveLock(plan: TurnPlan, observe: Observe): Promise<void> {
  const mutex = new AsyncMutex();
  const semaphore = plan.primitive === "semaphore" ? new AsyncSemaphore(plan.capacity) : undefined;
  const live = new Map<number, { release?: () => unknown; wanted: boolean; released: boolean }>();
  const input = (value: Input) => observe("input", value);
  const snapshot = () => observe("drain", {});

  const end = (id: number) => {
    const call = live.get(id);
    if (call === undefined || call.released) return;
    // A release needs the handle: one asked for before the handle arrives happens on arrival.
    if (call.release === undefined) {
      call.wanted = true;
      return;
    }
    call.released = true;
    input({ input: "end", call: id, reject: false });
    call.release();
  };
  const held = (id: number, release: () => unknown) => {
    observe("start", { call: id });
    const call = live.get(id);
    if (call === undefined) return;
    call.release = release;
    if (call.wanted || plan.calls[id]?.job === "ok") end(id);
  };
  const arrive = (id: number) => {
    live.set(id, { wanted: false, released: false });
    input({ input: "arrive", call: id });
    const result = attempt(() =>
      semaphore === undefined
        ? mutex.acquire().then((lock) => () => lock[Symbol.asyncDispose]())
        : semaphore.acquire().then((slot) => () => slot.release())
    );
    if ("threw" in result) {
      observe("throw", { call: id, threw: result.threw });
      return;
    }
    result.returned.then(
      (release) => held(id, release),
      (error: unknown) => observe("throw", { call: id, threw: describeFailure(error) })
    );
  };
  const tryAcquire = (id: number) => {
    input({ input: "try", call: id });
    const lock = mutex.tryAcquire();
    observe("try", { call: id, got: lock !== null });
    if (lock === null) return;
    live.set(id, { wanted: false, released: false });
    held(id, () => lock[Symbol.asyncDispose]());
  };
  const again = (id: number) => {
    const call = live.get(id);
    if (call?.release === undefined || !call.released) return;
    input({ input: "again", call: id });
    const result = attempt(call.release);
    observe("again", { call: id, threw: "threw" in result ? result.threw : null });
  };
  const peek = () => {
    input({ input: "peek" });
    observe("peek", { locked: mutex.isLocked });
  };

  for (const step of plan.steps) {
    if (step.op === "arrive") arrive(step.call);
    else if (step.op === "end") end(step.call);
    else if (step.op === "again") again(step.call);
    else if (step.op === "try") tryAcquire(step.call);
    else if (step.op === "peek") peek();
    const wait = pause(step.gap, snapshot);
    if (wait !== undefined) await wait;
  }
  // Close: release every handle, and every handle still to come as it arrives.
  await drain();
  for (let round = 0; round <= live.size; round += 1) {
    const open = [...live].filter(([, call]) => !call.released);
    if (open.length === 0) break;
    for (const [id] of open) end(id);
    await drain();
  }
  await pause(DRAIN, snapshot);
  // The idle probe: an idle mutex is free; an idle semaphore admits `capacity` callers at once.
  const probe = plan.calls.length;
  if (semaphore === undefined) {
    peek();
    tryAcquire(probe);
    end(probe);
  } else for (let slot = 0; slot < plan.capacity; slot += 1) arrive(probe + slot);
  await pause(DRAIN, snapshot);
  for (const id of live.keys()) end(id);
  await pause(DRAIN, snapshot);
}

export const driveTurns = (plan: TurnPlan, observe: Observe): Promise<void> =>
  isKeyed(plan.primitive) ? driveKeyed(plan, observe) : driveLock(plan, observe);

// ---------------------------------------------------------------------------------------------
// Keys don't wait on each other: each line runs again alone, its steps at the same moments.
// ---------------------------------------------------------------------------------------------

export async function driveAlone(plan: TurnPlan, observe: Observe): Promise<void> {
  const tagged =
    (run: string): Observe =>
    (checkpoint, value) =>
      observe(checkpoint, { run, ...(value as object) });
  await driveKeyed(plan, tagged("together"));
  for (const line of linesOf(plan)) await driveKeyed(plan, tagged(`alone ${line}`), line);
}

/** A HostClock whose timers fire only when the driver fires them. */
export function fakeClock() {
  const timers: {
    ms: number;
    unref: boolean | null;
    fn: () => void;
    cancelled: boolean;
    fired: boolean;
  }[] = [];
  const clock: HostClock = {
    nowMs: () => 0,
    setTimer: (fn, ms, options) => {
      const timer = { ms, unref: options?.unref ?? null, fn, cancelled: false, fired: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const fire = () => {
    for (const timer of timers)
      if (!timer.cancelled && !timer.fired) {
        timer.fired = true;
        timer.fn();
      }
  };
  const report = () =>
    timers.map(({ ms, unref, cancelled, fired }) => ({ ms, unref, cancelled, fired }));
  return { clock, fire, report };
}

/** Counts unhandled rejections while it is on, in place of the test runner's own listeners. */
export function watchUnhandled() {
  const saved = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  let count = 0;
  const onUnhandled = () => {
    count += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  return () => {
    process.off("unhandledRejection", onUnhandled);
    for (const listener of saved) process.on("unhandledRejection", listener);
    return count;
  };
}

export async function driveRace(plan: RaceHistory, observe: Observe): Promise<void> {
  const stop = watchUnhandled();
  try {
    const work = deferred<string>();
    const reason = REASONS[plan.reason].make();
    if (plan.before === "resolved") work.resolve("value");
    if (plan.before === "rejected") work.reject(reason);
    const controller = new AbortController();
    if (plan.signal === "aborted") controller.abort();
    const fake = fakeClock();
    let outcome: RaceOutcome = { kind: "pending" };
    const result = attempt(() =>
      raceWithAbortAndTimeout(work.promise, {
        ...(plan.signal === "none" ? {} : { signal: controller.signal }),
        ...(plan.timeout === null ? {} : { timeoutMs: plan.timeout }),
        ...(plan.clock === "fake" ? { clock: fake.clock } : {}),
      })
    );
    if ("threw" in result) {
      observe("throw", { call: 0, threw: result.threw });
      work.promise.catch(() => undefined);
      return;
    }
    result.returned.then(
      (raced) => {
        outcome = raced.kind === "ok" ? { kind: "ok", value: raced.value } : { kind: raced.kind };
      },
      (error: unknown) => {
        outcome = {
          kind: "rejected",
          same: Object.is(error, reason),
          message: error instanceof Error && !Object.is(error, reason) ? error.message : null,
          cause:
            !(error instanceof Error) || !("cause" in error)
              ? "none"
              : Object.is(error.cause, reason)
                ? "same"
                : "other",
        };
      }
    );
    observe("armed", fake.report());
    for (const event of plan.events) {
      if (event.gap === TURN) await drain();
      else for (let tick = 0; tick < event.gap; tick += 1) await Promise.resolve();
      if (event.event === "resolve") work.resolve("value");
      else if (event.event === "reject") work.reject(reason);
      else if (event.event === "abort") controller.abort();
      else fake.fire();
    }
    await drain();
    observe("outcome", outcome);
    observe("after", {
      listeners: getEventListeners(controller.signal, "abort").length,
      timers: fake.report(),
    });
    await drain();
  } finally {
    observe("unhandled", stop());
  }
}

export async function driveManyKeys(plan: ManyKeysHistory, observe: Observe): Promise<void> {
  const queue = new KeyedTurnQueue();
  const map = new MutexMap<number>();
  const signal = new AbortController().signal;
  for (let key = 0; key < plan.keys; key += 1)
    void (plan.many === "queue"
      ? queue.run(`k${key}`, signal, () => Promise.resolve(key))
      : map.withLock(key, () => Promise.resolve(key)));
  await drain();
  const { tails, locks } = (plan.many === "queue" ? queue : map) as unknown as {
    tails?: Map<unknown, unknown>;
    locks?: Map<unknown, unknown>;
  };
  observe("drain", { left: (tails ?? locks)?.size ?? 0 });
}

/** Constructs a semaphore of `limit`, recording whether the constructor threw. */
export function driveLimit(limit: number, observe: Observe): void {
  const made = attempt(() => new AsyncSemaphore(limit));
  observe("construct", { threw: "threw" in made ? made.threw : null });
}
