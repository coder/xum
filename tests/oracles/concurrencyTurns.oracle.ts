/**
 * This oracle owns the promise that turns are taken one at a time, in call order, per key, and
 * that a cancelled waiter never gets a turn, checked on what `KeyedTurnQueue.run`,
 * `MutexMap.withLock`, `AsyncMutex` and `AsyncSemaphore` give their callers, and on the outcome of
 * `raceWithAbortAndTimeout`, the race the queue waits with. It owns those four primitives
 * (`src/node/utils/concurrency/`) and `withTimeout.ts#raceWithAbortAndTimeout`.
 *
 * ```ts
 * await queue.run("k", signal, job) // → job's value; one job per key at a time, in call order
 * await queue.run("k", aborted, job) // → null, job never called
 * await map.withLock("a", op) // → never waits for key "b"
 * mutex.tryAcquire() // → null while anyone holds or waits
 * new AsyncSemaphore(1.5) // → throws AssertionError
 * await raceWithAbortAndTimeout(Promise.reject("x"), {}) // → rejects Error("x", { cause: "x" })
 * ```
 *
 * Why does a waiter whose signal aborts after the job ahead of it has ended still get null? The
 * job ahead ending only opens the waiter's turn; the turn begins when the waiter's job is called,
 * a few microtasks later, and an abort in between cancels it. And why may a semaphore caller that
 * arrives after a waiter resume first? A release that hands its slot to the waiter, and a second
 * release that frees a slot the caller takes, leave both holding: FIFO is the order of slots.
 *
 * Three parts make the behavior. The turnstile: each key is a line with a capacity (1, or the
 * semaphore's limit); a caller takes a free place when nobody waits, or joins the end of the
 * line. The handoff: when a holder leaves, the first waiter takes its place at that moment, so
 * nobody barges past it. The race: the first of value, rejection, abort and timer to be observed
 * wins, and an abort before the call wins outright.
 *
 * The laws: one at a time (for every history, no more than the capacity hold at once, and a
 * nested same-key call waits for the outer one); call order and progress (a key's jobs start in
 * call order, skipping cancelled waiters, no semaphore waiter resumes after a later waiter, and at
 * each drain the holders are exactly the earliest uncancelled callers); keys don't wait on each
 * other (a key beside others sees what it sees alone); a cancelled waiter never starts (a queue
 * call whose signal aborts before its job is called gets null, its job is never called, and the
 * calls behind it still wait for the running job); a started job's outcome is the call's outcome
 * (its value or the same rejection, and a failing job passes the turn on); an idle key leaves
 * nothing behind (no map entry, an unlocked mutex, a semaphore that admits its limit at once);
 * handles and peeking (tryAcquire and isLocked read the turnstile, a second mutex dispose changes
 * nothing, a second slot release throws AssertionError and changes nothing); no throw on valid
 * input (and a semaphore limit must be a positive integer); and the race's outcome (a non-Error
 * rejection comes back as `Error(String(x), { cause: x })`, and the race leaves no listener, timer
 * or unhandled rejection behind).
 *
 * The driver records every call it makes into production (arrive, end, abort, release again,
 * tryAcquire, isLocked) as an `input`, and every drain; the models replay those inputs, so a
 * release the driver can make only once its handle has arrived is judged where it was made. The
 * lock turnstile is exact. The keyed one cannot know how many microtasks pass between the end of
 * a job and the call of the next, which no doc fixes, so until a drain that caller is eligible,
 * and an abort on it is a free choice: the check takes the choice production made (whether the
 * job started) and holds the rest of the history to it, while the cancelled-waiter law demands
 * that no job is called with its signal aborted. An enumerated allowed set would state the same
 * law; the choice function keeps it linear. Keys-don't-wait is a relation: each key runs again
 * alone, its steps at the same moments. Histories are up to 24 operations on up to 3 keys (with
 * `__proto__`; the mutex map's keys include NaN, an object, 0 and -0), each followed by 0 to 6
 * microtasks or a drain, then a close and an idle probe; race histories set a promise state, a
 * signal and a timeout on a fake HostClock, and order settle, abort and timer events. Constructed
 * histories put the handoff abort at every offset from 0 to 6 microtasks, the #5309 barging step,
 * the semaphore's inversion, stale releases, a re-entrant call, 10,000 keys and each rejection
 * value into every campaign. The driver reads the private maps' keys at each drain through one
 * cast, and counts unhandled rejections.
 *
 * Limits: a timeoutMs outside 0 to 2^31-1 is not generated. The resume order between a semaphore
 * waiter and a caller that took a free slot is not promised. A nested call is not awaited (that
 * deadlocks both calls, as the docs say). A cancelled waiter keeps its link until the job ahead of
 * it ends. Mutex map keys compare as a Map compares them, which is observed, not stated. Jobs
 * resolve strings and reject with Errors or strings; a rejection value whose String() throws is
 * not generated.
 */

import { getEventListeners } from "node:events";
import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { AsyncSemaphore } from "@/node/utils/concurrency/asyncSemaphore";
import { KeyedTurnQueue } from "@/node/utils/concurrency/keyedTurnQueue";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import type { HostClock } from "@/node/utils/hostClock";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";

// ---------------------------------------------------------------------------------------------
// Turn histories: the queue, the mutex map, the mutex and the semaphore share one grammar.
// ---------------------------------------------------------------------------------------------

/** A gap of DRAIN lets every queued task run; a gap of 0 to 6 lets that many microtasks pass. */
const DRAIN = 7;
const MAX_STEPS = 24;
/** The queue's keys. `__proto__` is a key like any other. */
const QUEUE_KEYS = ["a", "b", "__proto__"] as const;
/** The mutex map's keys: any value, compared as a `Map` compares keys (0 and -0 are one key). */
const OBJECT_KEY = { name: "an object key" };
const MAP_KEYS: readonly unknown[] = ["a", "__proto__", Number.NaN, 0, -0, OBJECT_KEY];

/** What a caller's job does once it is called (a lock holder: gated holds, ok releases at once). */
type JobKind = "gated" | "ok" | "reject" | "reject-value" | "throw" | "nested";
type Primitive = "queue" | "mutexMap" | "mutex" | "semaphore";
type Step =
  | { op: "arrive"; key: number; job: JobKind; preAborted: boolean }
  | { op: "end"; call: number; reject: boolean }
  | { op: "abort"; call: number }
  | { op: "again"; call: number }
  | { op: "try" }
  | { op: "peek" };
interface TimedStep {
  step: Step;
  gap: number;
}
interface TurnHistory {
  primitive: Primitive;
  limit: number;
  steps: TimedStep[];
}

const gapArb = fc.oneof(
  { arbitrary: fc.constant(0), weight: 3 },
  { arbitrary: fc.integer({ min: 1, max: DRAIN - 1 }), weight: 3 },
  { arbitrary: fc.constant(DRAIN), weight: 2 }
);
const callRef = fc.nat({ max: MAX_STEPS - 1 });
// Key 0 takes half the arrivals, so most histories queue several callers on one key.
const keyArb = (keys: number) =>
  keys === 1
    ? fc.constant(0)
    : fc.oneof(
        { arbitrary: fc.constant(0), weight: keys - 1 },
        { arbitrary: fc.integer({ min: 1, max: keys - 1 }), weight: keys - 1 }
      );
const arriveArb = (keys: number, jobs: readonly JobKind[], preAborted: fc.Arbitrary<boolean>) =>
  fc.record({
    op: fc.constant("arrive" as const),
    key: keyArb(keys),
    job: fc.constantFrom(...jobs),
    preAborted,
  });
const endArb = fc.record({ op: fc.constant("end" as const), call: callRef, reject: fc.boolean() });
const abortArb = fc.record({ op: fc.constant("abort" as const), call: callRef });
const againArb = fc.record({ op: fc.constant("again" as const), call: callRef });
const tryArb = fc.record({ op: fc.constant("try" as const) });
const peekArb = fc.record({ op: fc.constant("peek" as const) });

const KEYED_JOBS: readonly JobKind[] = ["gated", "ok", "reject", "reject-value", "throw", "nested"];
const LOCK_JOBS: readonly JobKind[] = ["gated", "ok"];
const rarely = fc.oneof(
  { arbitrary: fc.constant(false), weight: 9 },
  { arbitrary: fc.constant(true), weight: 1 }
);

const queueStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(QUEUE_KEYS.length, KEYED_JOBS, rarely), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: abortArb, weight: 2 }
);
const mutexMapStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(MAP_KEYS.length, KEYED_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 }
);
const mutexStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(1, LOCK_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: againArb, weight: 1 },
  { arbitrary: tryArb, weight: 1 },
  { arbitrary: peekArb, weight: 1 }
);
const semaphoreStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(1, LOCK_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: againArb, weight: 1 }
);

const historyOf = (
  primitive: Primitive,
  limit: fc.Arbitrary<number>,
  step: fc.Arbitrary<Step>
): fc.Arbitrary<TurnHistory> =>
  fc.record({
    primitive: fc.constant(primitive),
    limit,
    steps: fc.array(fc.record({ step, gap: gapArb }), { minLength: 1, maxLength: MAX_STEPS }),
  });
const queueHistory = historyOf("queue", fc.constant(1), queueStep);
const mutexMapHistory = historyOf("mutexMap", fc.constant(1), mutexMapStep);
const mutexHistory = historyOf("mutex", fc.constant(1), mutexStep);
const semaphoreHistory = historyOf("semaphore", fc.integer({ min: 1, max: 3 }), semaphoreStep);
const keyedHistory = fc.oneof(queueHistory, mutexMapHistory);
const lockHistory = fc.oneof(mutexHistory, semaphoreHistory);
const turnHistory = fc.oneof(queueHistory, mutexMapHistory, mutexHistory, semaphoreHistory);

// ---------------------------------------------------------------------------------------------
// The plan: every caller gets an id in arrival order, and a nested job's inner call an id after
// them. A step that names a call names one that arrived before it.
// ---------------------------------------------------------------------------------------------

interface CallSpec {
  /** Index into QUEUE_KEYS or MAP_KEYS (0 for a lock). */
  key: number;
  /** The turnstile line the call joins: one per key, as the primitive compares keys. */
  line: number;
  job: JobKind;
  preAborted: boolean;
  /** The call whose AbortController this call's signal belongs to (a nested call shares its outer's). */
  signal: number;
  /** The id of a nested job's inner call. */
  inner?: number;
}
type PlanStep =
  | { op: "arrive" | "end" | "abort" | "again" | "try"; call: number; reject: boolean; gap: number }
  | { op: "peek" | "pause"; gap: number };
interface TurnPlan {
  primitive: Primitive;
  capacity: number;
  calls: CallSpec[];
  steps: PlanStep[];
}

const sameValueZero = (left: unknown, right: unknown): boolean =>
  left === right || (Number.isNaN(left) && Number.isNaN(right));
/** A mutex-map key joins the line of the first key a `Map` treats as the same. */
const mapLine = (key: number): number =>
  MAP_KEYS.findIndex((other) => sameValueZero(other, MAP_KEYS[key]));
const isKeyed = (primitive: Primitive): boolean =>
  primitive === "queue" || primitive === "mutexMap";

function resolveTurns(history: TurnHistory): TurnPlan {
  const calls: CallSpec[] = [];
  const steps: PlanStep[] = [];
  for (const { step, gap } of history.steps) {
    if (step.op === "arrive" || step.op === "try") {
      const id = calls.length;
      const key = step.op === "arrive" ? step.key : 0;
      calls.push({
        key,
        line: history.primitive === "mutexMap" ? mapLine(key) : key,
        job: step.op === "arrive" ? step.job : "gated",
        preAborted: step.op === "arrive" && step.preAborted,
        signal: id,
      });
      steps.push({ op: step.op, call: id, reject: false, gap });
    } else if (step.op === "peek") {
      steps.push({ op: "peek", gap });
    } else if (calls.length === 0) {
      // Nothing has arrived for the step to name: its gap still passes.
      steps.push({ op: "pause", gap });
    } else {
      const reject = step.op === "end" && step.reject;
      steps.push({ op: step.op, call: step.call % calls.length, reject, gap });
    }
  }
  const named = calls.length;
  for (let outer = 0; outer < named; outer += 1) {
    if (calls[outer].job !== "nested") continue;
    calls[outer].inner = calls.length;
    calls.push({ ...calls[outer], job: "ok", preAborted: false, signal: outer });
  }
  return {
    primitive: history.primitive,
    capacity: history.primitive === "semaphore" ? history.limit : 1,
    calls,
    steps,
  };
}

// ---------------------------------------------------------------------------------------------
// The driver records every call it makes into production as an `input` observation, in the order
// it makes them, and each drain as a `drain` observation. The models replay those inputs, so a
// release that the driver could make only once a handle arrived is judged where it was made.
// ---------------------------------------------------------------------------------------------

type Observe = (checkpoint: string, value: unknown) => void;
type Input =
  | { input: "arrive" | "abort" | "again" | "try"; call: number }
  | { input: "end"; call: number; reject: boolean }
  | { input: "peek" };
/** What a call settled with: its job's value, its job's failure (and whether it is the same value), or null. */
type Settled = { value: string } | { cancelled: true } | { failed: string; same: boolean };

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onValue, onFailure) => {
    resolve = onValue;
    reject = onFailure;
  });
  return { promise, resolve, reject };
}

const describeFailure = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);
/** The driver's record of a call that may throw synchronously. */
type Attempt<T> = { returned: T } | { threw: string };
function attempt<T>(call: () => T): Attempt<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: describeFailure(error) };
  }
}

const valueOf = (call: number): string => `v${call}`;
/** A job's own failure: an Error, or for "reject-value" a value that is not one. */
const failureOf = (job: JobKind, call: number): unknown =>
  job === "reject-value" ? `r${call}` : new Error(`e${call}`);
const gatedJob = (job: JobKind): boolean => job === "gated" || job === "nested";
/** A promise that rejects with `reason`, which need not be an Error. */
const rejected = async (reason: unknown): Promise<never> => {
  throw reason;
};

/** Lets `gap` microtasks pass, or drains every queued task and calls `onDrain`. */
async function pause(gap: number, onDrain: () => void): Promise<void> {
  if (gap < DRAIN) {
    for (let tick = 0; tick < gap; tick += 1) await Promise.resolve();
    return;
  }
  await drain();
  onDrain();
}
// None of the owned primitives arms a timer, so one turn of the event loop runs every task.
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The keys that hold an entry in the queue's or the map's private map, as lines. Read through
 * this one cast because neither class exposes its size (decision Q7 A).
 */
function entryLines(primitive: Primitive, target: KeyedTurnQueue | MutexMap<unknown>): number[] {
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

const lineOfStep = (plan: TurnPlan, step: PlanStep): number | undefined =>
  "call" in step ? plan.calls[step.call].line : undefined;

/**
 * Drives a queue or mutex-map plan. With `only`, the steps of every other line pause for their
 * gap instead, so `only` runs alone with the timing it had beside the others.
 */
async function driveKeyed(plan: TurnPlan, observe: Observe, only?: number): Promise<void> {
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
    await pause(step.gap, snapshot);
  }
  // Close: let the last steps settle, open every gate, and drain once more.
  await drain();
  plan.calls.forEach((call, id) => {
    if (live[id].arrived && gatedJob(call.job)) end(id, false);
  });
  await pause(DRAIN, snapshot);
}

/** Drives a mutex or semaphore plan; then, once every caller has released, probes the idle lock. */
async function driveLock(plan: TurnPlan, observe: Observe): Promise<void> {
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
    await pause(step.gap, snapshot);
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

const driveTurns = (plan: TurnPlan, observe: Observe): Promise<void> =>
  isKeyed(plan.primitive) ? driveKeyed(plan, observe) : driveLock(plan, observe);

// ---------------------------------------------------------------------------------------------
// The turnstile. Each line has a capacity (1, or the semaphore's limit). A caller takes a free
// place when nobody waits, or joins the end of the line. When a holder leaves, the first waiter
// takes its place at that moment (the handoff). A cancelled waiter leaves the line and never
// holds. The model reads only the driver's inputs and the positions of its drains.
// ---------------------------------------------------------------------------------------------

const inputsOf = (trace: readonly Observation[]) =>
  trace.flatMap((observation, at) =>
    observation.checkpoint === "input" || observation.checkpoint === "drain"
      ? [
          {
            at,
            input: observation.checkpoint === "drain" ? undefined : (observation.value as Input),
          },
        ]
      : []
  );

/** A lock's turnstile, step by step: a release hands the place over in the same step. */
interface LockModel {
  /** Each holder, and the trace position of the input that gave it its place. */
  grantedAt: Map<number, number>;
  /** The callers that waited, in the order they were handed a place. */
  handed: number[];
  /** Whether each tryAcquire takes the lock, in order. */
  tries: boolean[];
  /** Whether each isLocked read finds the lock held (or being handed over), in order. */
  peeks: boolean[];
  /** The holders at each drain, in order. */
  holders: number[][];
}
function lockModel(plan: TurnPlan, trace: readonly Observation[]): LockModel {
  const holders = new Set<number>();
  const waiting: number[] = [];
  const model: LockModel = { grantedAt: new Map(), handed: [], tries: [], peeks: [], holders: [] };
  const free = () => holders.size < plan.capacity && waiting.length === 0;
  const grant = (call: number, at: number) => {
    holders.add(call);
    model.grantedAt.set(call, at);
  };
  for (const { at, input } of inputsOf(trace)) {
    if (input === undefined) {
      model.holders.push([...holders].sort((left, right) => left - right));
      continue;
    }
    if (input.input === "arrive") {
      if (free()) grant(input.call, at);
      else waiting.push(input.call);
    } else if (input.input === "try") {
      model.tries.push(free());
      if (free()) grant(input.call, at);
    } else if (input.input === "end" && holders.delete(input.call)) {
      const next = waiting.shift();
      if (next !== undefined) {
        grant(next, at);
        model.handed.push(next);
      }
    } else if (input.input === "peek") model.peeks.push(holders.size > 0);
    // A second or stale release changes nothing.
  }
  return model;
}

type Status = "waiting" | "eligible" | "running" | "done" | "cancelled";
interface Drained {
  started: number[];
  settled: number[];
  busy: number[];
}
/** One member of the keyed turnstile's allowed set. */
interface KeyedWorld {
  status: Map<number, Status>;
  /** Each line's callers in arrival order. */
  lines: Map<number, number[]>;
  drains: Drained[];
  /** The calls whose abort came after their turn began: either outcome is allowed. */
  raced: number[];
  /** What each started call settles with. */
  outcome: (call: number) => Settled;
}
/**
 * The keyed turnstile. A job ends once it is called and its gate is open (an instant job's is
 * always open), so the next caller's turn begins at an unknown moment after that; until a drain,
 * such a caller is `eligible`. An abort on an eligible caller races its call: the contract allows
 * both outcomes, so the model takes `calledFirst` (whether its job was called before the abort)
 * as the free choice, and the check passes the choice that production made.
 */
function keyedWorld(
  plan: TurnPlan,
  trace: readonly Observation[],
  calledFirst: (call: number) => boolean
): KeyedWorld {
  const status = new Map<number, Status>();
  const lines = new Map<number, number[]>();
  const gateOpen = new Map<number, boolean>();
  const aborted = new Set<number>();
  const world: KeyedWorld = {
    status,
    lines,
    drains: [],
    raced: [],
    outcome: (call) => {
      const job = plan.calls[call].job;
      const rejects = gatedJob(job)
        ? gateOpen.get(call) === true
        : job === "reject" || job === "reject-value" || job === "throw";
      if (!rejects) return { value: valueOf(call) };
      return { failed: describeFailure(failureOf(job, call)), same: true };
    },
  };
  const endsWhenCalled = (call: number) => !gatedJob(plan.calls[call].job) || gateOpen.has(call);
  const called = (call: number) => status.set(call, endsWhenCalled(call) ? "done" : "running");
  const refresh = (line: number) => {
    for (const call of lines.get(line) ?? []) {
      const now = status.get(call);
      if (now === "cancelled" || now === "done") continue;
      if (now === "waiting") status.set(call, "eligible");
      // Nobody behind a caller can start before that caller's job ends.
      if (status.get(call) !== "eligible" || !endsWhenCalled(call)) return;
    }
  };
  const drained = () => {
    for (let moved = true; moved; ) {
      moved = false;
      for (const [call, now] of status)
        if (now === "eligible") {
          called(call);
          moved = true;
        }
      for (const line of lines.keys()) refresh(line);
    }
    const calls = [...status].sort(([left], [right]) => left - right);
    world.drains.push({
      started: calls.flatMap(([call, now]) => (now === "running" || now === "done" ? [call] : [])),
      settled: calls.flatMap(([call, now]) =>
        now === "done" || now === "cancelled" ? [call] : []
      ),
      busy: [...lines]
        .filter(([, members]) =>
          members.some((call) => status.get(call) !== "done" && status.get(call) !== "cancelled")
        )
        .map(([line]) => line)
        .sort((left, right) => left - right),
    });
  };
  for (const { input } of inputsOf(trace)) {
    if (input === undefined) {
      drained();
      continue;
    }
    if (input.input === "peek") continue;
    const line = plan.calls[input.call].line;
    if (input.input === "arrive") {
      lines.set(line, [...(lines.get(line) ?? []), input.call]);
      status.set(input.call, aborted.has(plan.calls[input.call].signal) ? "cancelled" : "waiting");
    } else if (input.input === "abort") {
      aborted.add(input.call);
      for (const [call, now] of status) {
        if (plan.calls[call].signal !== input.call) continue;
        if (now === "waiting") status.set(call, "cancelled");
        if (now !== "eligible") continue;
        world.raced.push(call);
        if (calledFirst(call)) called(call);
        else status.set(call, "cancelled");
      }
    } else if (input.input === "end") {
      gateOpen.set(input.call, input.reject);
      if (status.get(input.call) === "running") status.set(input.call, "done");
    }
    refresh(line);
  }
  return world;
}

// ---------------------------------------------------------------------------------------------
// The checks read production's outputs from the trace.
// ---------------------------------------------------------------------------------------------

interface Started {
  call: number;
  at: number;
  aborted: boolean;
  running: number;
}
interface Seen {
  starts: Started[];
  started: Set<number>;
  settles: Map<number, { at: number; outcome: Settled }>;
  drains: { at: number; entries: number[] }[];
  throws: { call: number; threw: string }[];
  tries: boolean[];
  peeks: boolean[];
  agains: (string | null)[];
}
function seenIn(trace: readonly Observation[]): Seen {
  const seen: Seen = {
    starts: [],
    started: new Set(),
    settles: new Map(),
    drains: [],
    throws: [],
    tries: [],
    peeks: [],
    agains: [],
  };
  trace.forEach(({ checkpoint, value }, at) => {
    const record = value as Record<string, unknown>;
    if (checkpoint === "start") {
      const start = { aborted: false, running: 1, ...(record as { call: number }), at };
      seen.starts.push(start);
      seen.started.add(start.call);
    } else if (checkpoint === "settle")
      seen.settles.set(record.call as number, { at, outcome: record.outcome as Settled });
    else if (checkpoint === "drain")
      seen.drains.push({ at, entries: (record.entries as number[] | undefined) ?? [] });
    else if (checkpoint === "throw") seen.throws.push(record as { call: number; threw: string });
    else if (checkpoint === "try") seen.tries.push(record.got as boolean);
    else if (checkpoint === "peek") seen.peeks.push(record.locked as boolean);
    else if (checkpoint === "again") seen.agains.push(record.threw as string | null);
  });
  return seen;
}

/** The calls that started before trace position `at`. */
const startedBefore = (seen: Seen, at: number): number[] =>
  seen.starts
    .filter((start) => start.at < at)
    .map((start) => start.call)
    .sort((left, right) => left - right);
/** A lock's holders before trace position `at`: resumed, and not released yet. */
function holdersBefore(trace: readonly Observation[], at: number): number[] {
  const holding = new Set<number>();
  trace.slice(0, at).forEach(({ checkpoint, value }) => {
    if (checkpoint === "start") holding.add((value as { call: number }).call);
    if (checkpoint === "input" && (value as Input).input === "end")
      holding.delete((value as { call: number }).call);
  });
  return [...holding].sort((left, right) => left - right);
}
/**
 * The model's expectation for a turn plan: a lock's exact turnstile, or the keyed turnstile's
 * allowed set as a function of the free choice its raced aborts leave open.
 */
type TurnExpected =
  | { kind: "keyed"; world: (calledFirst: (call: number) => boolean) => KeyedWorld }
  | { kind: "lock"; model: LockModel };
const turnModel = (plan: TurnPlan, trace: readonly Observation[]): TurnExpected =>
  isKeyed(plan.primitive)
    ? { kind: "keyed", world: (calledFirst) => keyedWorld(plan, trace, calledFirst) }
    : { kind: "lock", model: lockModel(plan, trace) };
/** The member of the allowed set that production chose: each raced call started or it did not. */
const worldOf = (expected: TurnExpected & { kind: "keyed" }, seen: Seen) =>
  expected.world((call) => seen.started.has(call));
const firstOf = (verdicts: Iterable<Verdict | undefined>): Verdict => {
  for (const verdict of verdicts) if (verdict !== undefined && verdict.kind !== "pass") return verdict;
  return pass;
};

function* oneAtATime(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "one at a time";
  if (expected.kind === "keyed") {
    for (const start of seenIn(trace).starts)
      if (start.running > 1)
        yield violation("start", `call ${start.call} started while another job of its key ran`, law);
    return;
  }
  const holding = new Set<number>();
  for (const { checkpoint, value } of trace) {
    const call = (value as { call?: number }).call;
    if (checkpoint === "input" && (value as Input).input === "end" && call !== undefined)
      holding.delete(call);
    if (checkpoint !== "start" || call === undefined) continue;
    holding.add(call);
    if (holding.size > plan.capacity)
      yield violation("start", `${holding.size} callers held a lock of ${plan.capacity} places`, law);
  }
}

function* callOrder(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "call order and progress";
  const seen = seenIn(trace);
  if (expected.kind === "keyed") {
    const world = worldOf(expected, seen);
    for (const [line, members] of world.lines) {
      const owed = members.filter((call) => {
        const status = world.status.get(call);
        return status === "running" || status === "done";
      });
      const order = seen.starts
        .filter((start) => plan.calls[start.call].line === line)
        .map((start) => start.call);
      yield differs("start", law, order, owed, `line ${line}'s jobs did not start in call order`);
    }
    for (const [index, drained] of world.drains.entries())
      yield differs(
        "drain",
        law,
        startedBefore(seen, seen.drains[index]?.at ?? trace.length),
        drained.started,
        `at drain ${index}, the started jobs are not the earliest uncancelled callers`
      );
    return;
  }
  const model = expected.model;
  for (const start of seen.starts) {
    const granted = model.grantedAt.get(start.call);
    if (granted === undefined || granted > start.at)
      yield violation("start", `call ${start.call} resumed before it was given a place`, law);
  }
  const handed = new Set(model.handed);
  yield differs(
    "start",
    law,
    seen.starts.filter((start) => handed.has(start.call)).map((start) => start.call),
    model.handed,
    "the waiters did not resume in the order they arrived"
  );
  for (const [index, holders] of model.holders.entries())
    yield differs(
      "drain",
      law,
      holdersBefore(trace, seen.drains[index]?.at ?? trace.length),
      holders,
      `at drain ${index}, the holders are not the earliest unreleased callers`
    );
}

function* cancelledNeverStarts(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "a cancelled waiter never starts";
  if (expected.kind !== "keyed") return;
  const seen = seenIn(trace);
  for (const start of seen.starts)
    if (start.aborted)
      yield violation("start", `call ${start.call}'s job was called after its signal aborted`, law);
  const world = worldOf(expected, seen);
  for (const [call, status] of world.status) {
    if (status !== "cancelled") continue;
    if (seen.started.has(call)) yield violation("start", `cancelled call ${call} started`, law);
    const settled = seen.settles.get(call);
    if (settled !== undefined)
      yield differs("settle", law, settled.outcome, { cancelled: true }, `cancelled call ${call}`);
  }
  for (const [index, drained] of world.drains.entries()) {
    const at = seen.drains[index]?.at ?? trace.length;
    for (const call of drained.settled)
      if (world.status.get(call) === "cancelled" && !((seen.settles.get(call)?.at ?? at) < at))
        yield violation("drain", `cancelled call ${call} had not settled by drain ${index}`, law);
  }
  // The calls behind a cancelled waiter still wait for the job ahead of it.
  for (const start of seen.starts) {
    const line = world.lines.get(plan.calls[start.call].line) ?? [];
    const ahead = line[line.indexOf(start.call) - 1];
    if (ahead !== undefined && world.status.get(ahead) === "cancelled" && start.running > 1)
      yield violation("start", `call ${start.call} passed the job ahead of a cancelled waiter`, law);
  }
}

function* startedOutcome(
  _plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "a started job's outcome is the call's outcome";
  if (expected.kind !== "keyed") return;
  const seen = seenIn(trace);
  const world = worldOf(expected, seen);
  for (const [call, settled] of seen.settles)
    yield seen.started.has(call)
      ? differs("settle", law, settled.outcome, world.outcome(call), `call ${call}'s outcome`)
      : "cancelled" in settled.outcome
        ? undefined
        : violation("settle", `call ${call} settled with a job's outcome but never started`, law);
  for (const [index, drained] of world.drains.entries()) {
    const at = seen.drains[index]?.at ?? trace.length;
    for (const call of drained.settled)
      if (world.status.get(call) === "done" && !((seen.settles.get(call)?.at ?? at) < at))
        yield violation("drain", `call ${call}'s job ended, but the call had not settled by drain ${index}`, law);
  }
}

function* idleLeavesNothing(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "an idle key leaves nothing behind";
  const seen = seenIn(trace);
  if (expected.kind === "keyed") {
    const world = worldOf(expected, seen);
    for (const [index, drained] of world.drains.entries()) {
      const left = (seen.drains[index]?.entries ?? []).filter((line) => !drained.busy.includes(line));
      if (left.length > 0)
        yield violation("drain", `at drain ${index}, idle lines ${left.join(", ")} kept an entry`, law);
    }
    return;
  }
  // The idle probe comes after the last caller released and a drain.
  const probe = plan.calls.length;
  if (plan.primitive === "mutex") {
    if (seen.peeks.at(-1) !== false) yield violation("peek", "the idle mutex read as locked", law);
    if (seen.tries.at(-1) !== true) yield violation("try", "tryAcquire failed on the idle mutex", law);
    return;
  }
  const probeDrain = seen.drains.at(-2)?.at ?? trace.length;
  const admitted = seen.starts.filter((start) => start.call >= probe && start.at < probeDrain);
  if (admitted.length !== plan.capacity)
    yield violation(
      "drain",
      `the idle semaphore admitted ${admitted.length} of ${plan.capacity} callers at once`,
      law
    );
}

function* handlesAndPeeking(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "handles and peeking";
  if (expected.kind !== "lock") return;
  const seen = seenIn(trace);
  const model = expected.model;
  yield differs("try", law, seen.tries, model.tries, "tryAcquire did not take exactly the free lock");
  yield differs("peek", law, seen.peeks, model.peeks, "isLocked did not read the holders");
  const second = plan.primitive === "semaphore" ? /^AssertionError: / : undefined;
  for (const threw of seen.agains)
    if (second === undefined ? threw !== null : threw === null || !second.test(threw))
      yield violation(
        "again",
        `a second release ${threw === null ? "returned" : `threw ${threw}`}`,
        law
      );
  for (const [index, holders] of model.holders.entries())
    yield differs(
      "drain",
      law,
      holdersBefore(trace, seen.drains[index]?.at ?? trace.length),
      holders,
      `after a second release, the holders at drain ${index} changed`
    );
}

// ---------------------------------------------------------------------------------------------
// Keys don't wait on each other: each line, run alone with the same timing, sees what it saw
// beside the others.
// ---------------------------------------------------------------------------------------------

const linesOf = (plan: TurnPlan): number[] =>
  [...new Set(plan.calls.map((call) => call.line))].sort((left, right) => left - right);

async function driveAlone(plan: TurnPlan, observe: Observe): Promise<void> {
  const tagged =
    (run: string): Observe =>
    (checkpoint, value) =>
      observe(checkpoint, { run, ...(value as object) });
  await driveKeyed(plan, tagged("together"));
  for (const line of linesOf(plan)) await driveKeyed(plan, tagged(`alone ${line}`), line);
}

/** Each line's starts and settles, with the number of drains before each, per run. */
function eventsByRun(plan: TurnPlan, trace: readonly Observation[]): Map<string, unknown[]> {
  const runs = new Map<string, unknown[]>();
  const drains = new Map<string, number>();
  for (const { checkpoint, value } of trace) {
    const { run, call, ...rest } = value as { run: string; call?: number };
    if (checkpoint === "drain") drains.set(run, (drains.get(run) ?? 0) + 1);
    if ((checkpoint !== "start" && checkpoint !== "settle") || call === undefined) continue;
    const line = plan.calls[call].line;
    const key = run === "together" ? `together ${line}` : run;
    runs.set(key, [...(runs.get(key) ?? []), [checkpoint, call, drains.get(run) ?? 0, rest]]);
  }
  return runs;
}

// ---------------------------------------------------------------------------------------------
// The race: raceWithAbortAndTimeout over a promise, a signal and a timer on a HostClock.
// ---------------------------------------------------------------------------------------------

/** A gap before a race event: 0 to 3 microtasks, or TURN (a later turn of the event loop). */
const TURN = 4;
/** What a promise rejects with: Errors pass through as themselves, other values are wrapped. */
const REASONS: readonly { name: string; error: boolean; make: () => unknown }[] = [
  { name: "an Error", error: true, make: () => new Error("boom") },
  { name: "a TypeError", error: true, make: () => new TypeError("bad input") },
  { name: "a DOMException", error: true, make: () => new DOMException("stopped", "AbortError") },
  { name: "a string", error: false, make: () => "boom" },
  { name: "an object", error: false, make: () => ({ code: "EPIPE" }) },
  { name: "undefined", error: false, make: () => undefined },
  { name: "null", error: false, make: () => null },
  { name: "a number", error: false, make: () => 0 },
  { name: "a symbol", error: false, make: () => Symbol("why") },
];
type RaceEvent = { event: "resolve" | "reject" | "abort"; gap: number } | { event: "fire"; gap: number };
interface RaceHistory {
  clock: "fake" | "default";
  /** The promise before the call: pending, or already settled. */
  before: "pending" | "resolved" | "rejected";
  reason: number;
  signal: "none" | "live" | "aborted";
  /** timeoutMs, or null for none. A timeout outside 0 to 2^31-1 is not generated. */
  timeout: number | null;
  events: RaceEvent[];
}
const MAX_TIMEOUT = 2 ** 31 - 1;
const timeoutArb = fc.oneof(
  fc.constant(null),
  fc.constant(0),
  fc.integer({ min: 1, max: MAX_TIMEOUT })
);
const raceEventArb: fc.Arbitrary<RaceEvent> = fc.oneof(
  fc.record({
    event: fc.constantFrom("resolve" as const, "reject" as const, "abort" as const),
    gap: fc.integer({ min: 0, max: TURN }),
  }),
  // A timer fires in a turn of its own, never inside the step that armed it.
  fc.record({ event: fc.constant("fire" as const), gap: fc.constant(TURN) })
);
const reasonArb = fc.nat({ max: REASONS.length - 1 });
const fakeClockRace: fc.Arbitrary<RaceHistory> = fc.record({
  clock: fc.constant("fake" as const),
  before: fc.constantFrom("pending" as const, "resolved" as const, "rejected" as const),
  reason: reasonArb,
  signal: fc.constantFrom("none" as const, "live" as const, "aborted" as const),
  timeout: timeoutArb,
  events: fc.array(raceEventArb, { maxLength: 4 }),
});
// The default clock arms a real timer, so its histories settle without waiting for one: the
// promise has settled already, or the signal had aborted.
const defaultClockRace: fc.Arbitrary<RaceHistory> = fc.record({
  clock: fc.constant("default" as const),
  before: fc.constantFrom("resolved" as const, "rejected" as const),
  reason: reasonArb,
  signal: fc.constantFrom("none" as const, "live" as const, "aborted" as const),
  timeout: fc.integer({ min: 0, max: MAX_TIMEOUT }),
  events: fc.array(
    fc.record({
      event: fc.constantFrom("resolve" as const, "reject" as const, "abort" as const),
      gap: fc.integer({ min: 0, max: TURN }),
    }),
    { maxLength: 3 }
  ),
});
const raceHistory = fc.oneof(
  { arbitrary: fakeClockRace, weight: 4 },
  { arbitrary: defaultClockRace, weight: 1 }
);

type RaceOutcome =
  | { kind: "ok"; value: unknown }
  | { kind: "timeout" | "aborted" | "pending" }
  | { kind: "rejected"; same: boolean; message: string | null; causeSame: boolean };

/**
 * The race's model: the first event observed wins, and an abort before the call wins outright.
 * An abort or a timer is observed in the step that makes it; a promise's settlement half a
 * microtask after it settles (or after the call, for a promise that had settled already), so a
 * settlement and an abort in one step go to the abort, and an abort a microtask later loses.
 */
const OK: RaceOutcome = { kind: "ok", value: "value" };
function raceModel(plan: RaceHistory): RaceOutcome {
  if (plan.signal === "aborted") return { kind: "aborted" };
  const reason = REASONS[plan.reason];
  const rejected = (): RaceOutcome =>
    reason.error
      ? { kind: "rejected", same: true, message: null, causeSame: false }
      : { kind: "rejected", same: false, message: String(reason.make()), causeSame: true };
  let settled: { at: number; outcome: RaceOutcome } | undefined =
    plan.before === "pending"
      ? undefined
      : { at: 0.5, outcome: plan.before === "resolved" ? OK : rejected() };
  let tick = 0;
  for (const event of plan.events) {
    tick += event.gap === TURN ? 1000 : event.gap;
    if (settled !== undefined && settled.at < tick) return settled.outcome;
    if (event.event === "abort" && plan.signal === "live") return { kind: "aborted" };
    if (event.event === "fire" && plan.clock === "fake" && plan.timeout !== null)
      return { kind: "timeout" };
    if ((event.event === "resolve" || event.event === "reject") && settled === undefined)
      settled = {
        at: tick + 0.5,
        outcome: event.event === "resolve" ? OK : rejected(),
      };
  }
  return settled?.outcome ?? { kind: "pending" };
}

/** A HostClock whose timers fire only when the driver fires them. */
function fakeClock() {
  const timers: { ms: number; unref: boolean | null; fn: () => void; cancelled: boolean; fired: boolean }[] =
    [];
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
  const report = () => timers.map(({ ms, unref, cancelled, fired }) => ({ ms, unref, cancelled, fired }));
  return { clock, fire, report };
}

/** Counts unhandled rejections while it is on, in place of the test runner's own listeners. */
function watchUnhandled() {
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

async function driveRace(plan: RaceHistory, observe: Observe): Promise<void> {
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
          causeSame:
            error instanceof Error && !Object.is(error, reason) && Object.is(error.cause, reason),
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

function* raceOutcome(
  plan: RaceHistory,
  trace: readonly Observation[],
  outcome: RaceOutcome
): Generator<Verdict | undefined> {
  const law = "the race's outcome";
  const read = (checkpoint: string) => trace.find((observation) => observation.checkpoint === checkpoint)?.value;
  yield differs("outcome", law, read("outcome"), outcome, "the race settled otherwise");
  const armsTimer = plan.clock === "fake" && plan.timeout !== null && plan.signal !== "aborted";
  const armed = (read("armed") ?? []) as { ms: number; unref: boolean | null }[];
  yield differs(
    "armed",
    law,
    armed.map(({ ms, unref }) => ({ ms, unref })),
    armsTimer ? [{ ms: plan.timeout, unref: true }] : [],
    "the race armed other timers"
  );
  const after = read("after") as
    | { listeners: number; timers: { cancelled: boolean; fired: boolean }[] }
    | undefined;
  if (outcome.kind !== "pending") {
    yield differs("after", law, after?.listeners, 0, "the race left its abort listener behind");
    for (const timer of after?.timers ?? [])
      if (!timer.cancelled && !timer.fired)
        yield violation("after", "the race left its timer armed after it settled", law);
  }
  yield differs("unhandled", law, read("unhandled"), 0, "a rejection went unhandled");
}

// ---------------------------------------------------------------------------------------------
// Reach: the states the laws need, read off the plan, the trace and the model.
// ---------------------------------------------------------------------------------------------

const TURN_STATES = [
  "two callers on one line",
  "release and arrival in one step",
  "a free place beside a handoff",
  "stale release",
  "tryAcquire during a handoff",
  "abort at handoff",
  "pre-aborted call",
  "abort while running",
  "cancelled waiter between callers",
  "re-entrant call",
  "a job that throws",
  "a non-Error rejection",
  "idle key before the end",
  "0 and -0 on one line",
] as const;
type TurnState = (typeof TURN_STATES)[number];
const besides = (states: readonly string[]): string[] =>
  TURN_STATES.filter((state) => !states.includes(state));

function turnReach(plan: TurnPlan, trace: readonly Observation[], expected: TurnExpected): TurnState[] {
  const seen = seenIn(trace);
  const inputs = inputsOf(trace);
  const reached = new Set<TurnState>();
  if (expected.kind === "lock") {
    const { model } = expected;
    if (model.handed.length > 0) reached.add("two callers on one line");
    const handing = new Set(model.handed.map((call) => model.grantedAt.get(call)));
    const handedBy = new Map<number, boolean>();
    inputs.forEach(({ at, input }, index) => {
      if (input?.input === "end") handedBy.set(input.call, handing.has(at));
      if (input?.input === "again" && handedBy.get(input.call) === true) reached.add("stale release");
      const previous = inputs[index - 1];
      if (previous?.input?.input !== "end" || !handing.has(previous.at)) return;
      if (input?.input === "arrive") reached.add("release and arrival in one step");
      if (input?.input === "try") reached.add("tryAcquire during a handoff");
    });
    // A caller takes a free place while a waiter handed a place has not resumed yet.
    for (const waiter of model.handed) {
      const granted = model.grantedAt.get(waiter) ?? trace.length;
      const resumed = seen.starts.find((start) => start.call === waiter)?.at ?? trace.length;
      for (const { at, input } of inputs)
        if (input?.input === "arrive" && granted < at && at < resumed && model.grantedAt.get(input.call) === at)
          reached.add("a free place beside a handoff");
    }
    return [...reached];
  }
  const world = worldOf(expected, seen);
  const called = (call: number) => seen.started.has(call);
  for (const members of world.lines.values()) {
    if (members.length >= 2) reached.add("two callers on one line");
    members.forEach((call, index) => {
      if (
        world.status.get(call) === "cancelled" &&
        members.slice(0, index).some(called) &&
        members.slice(index + 1).some(called)
      )
        reached.add("cancelled waiter between callers");
    });
  }
  if (world.raced.length > 0) reached.add("abort at handoff");
  if (plan.calls.some((call) => call.preAborted)) reached.add("pre-aborted call");
  for (const { at, input } of inputs) {
    if (input?.input !== "abort") continue;
    const start = seen.starts.find((started) => started.call === input.call);
    const settled = seen.settles.get(input.call)?.at ?? trace.length;
    if (start !== undefined && start.at < at && at < settled) reached.add("abort while running");
  }
  plan.calls.forEach((call, id) => {
    if (!called(id)) return;
    if (call.signal !== id) reached.add("re-entrant call");
    if (call.job === "throw") reached.add("a job that throws");
    if (call.job === "reject-value") reached.add("a non-Error rejection");
  });
  world.drains.slice(0, -1).forEach((drained, index) => {
    const at = seen.drains[index]?.at ?? trace.length;
    const arrived = new Set(
      inputs.flatMap(({ at: inputAt, input }) =>
        input?.input === "arrive" && inputAt < at ? [plan.calls[input.call].line] : []
      )
    );
    if ([...arrived].some((line) => !drained.busy.includes(line))) reached.add("idle key before the end");
  });
  const mapKeys = new Set(plan.calls.map((call) => call.key));
  if (plan.primitive === "mutexMap" && mapKeys.has(3) && mapKeys.has(4)) reached.add("0 and -0 on one line");
  return [...reached];
}

// ---------------------------------------------------------------------------------------------
// Constructed histories.
// ---------------------------------------------------------------------------------------------

const at = (step: Step, gap: number = DRAIN): TimedStep => ({ step, gap });
const arrive = (job: JobKind = "gated", key = 0, preAborted = false): Step => ({
  op: "arrive",
  key,
  job,
  preAborted,
});
const end = (call: number, reject = false): Step => ({ op: "end", call, reject });
const abort = (call: number): Step => ({ op: "abort", call });
const again = (call: number): Step => ({ op: "again", call });
const turns = (primitive: Primitive, limit: number, ...steps: TimedStep[]): TurnHistory => ({
  primitive,
  limit,
  steps,
});

/** B waits behind A; A's job ends and B's signal aborts `gap` microtasks later. */
const handoffAbort = (gap: number) => ({
  name: `an abort ${gap} microtasks after the job ahead ends`,
  enters: ["abort at handoff", "two callers on one line"],
  build: (): TurnHistory =>
    turns("queue", 1, at(arrive()), at(arrive("ok")), at(end(0), gap), at(abort(1))),
});
const HANDOFF_ABORTS = [0, 1, 2, 3, 4, 5, 6].map(handoffAbort);
const PRE_ABORTED = {
  name: "a pre-aborted call and an abort in the step of the call",
  enters: ["pre-aborted call", "two callers on one line"],
  build: (): TurnHistory =>
    turns(
      "queue",
      1,
      at(arrive()),
      at(arrive("ok", 0, true), 0),
      at(arrive("ok"), 0),
      at(abort(2)),
      at(arrive("ok", 1), 0),
      at(abort(3))
    ),
};
const ABORT_WHILE_RUNNING = {
  name: "an abort while the job runs",
  enters: ["abort while running"],
  build: (): TurnHistory => turns("queue", 1, at(arrive()), at(abort(0)), at(end(0, true))),
};
const CANCELLED_BETWEEN = {
  name: "a cancelled waiter between a running job and a later one",
  enters: ["cancelled waiter between callers", "two callers on one line"],
  build: (): TurnHistory =>
    turns("queue", 1, at(arrive()), at(arrive("ok"), 0), at(arrive("ok")), at(abort(1)), at(end(0))),
};
const REENTRANT_CANCELLED = {
  name: "a re-entrant call cancelled through the outer call's signal",
  enters: ["abort while running", "re-entrant call"],
  build: (): TurnHistory =>
    turns("queue", 1, at(arrive("nested")), at(abort(0)), at(end(0)), at(arrive("nested"))),
};
const REENTRANT_MAP = {
  name: "a re-entrant call on a mutex-map key",
  enters: ["re-entrant call", "two callers on one line"],
  build: (): TurnHistory => turns("mutexMap", 1, at(arrive("nested")), at(arrive("ok"), 0), at(end(0))),
};
const FAILING_JOBS = (primitive: Primitive) => ({
  name: `jobs that throw and reject with a value on a ${primitive} key`,
  enters: ["a job that throws", "a non-Error rejection", "two callers on one line"],
  build: (): TurnHistory =>
    turns(primitive, 1, at(arrive("throw"), 0), at(arrive("reject-value"), 0), at(arrive("ok"))),
});
const IDLE_KEY = {
  name: "a key idle while another runs",
  enters: ["idle key before the end", "two callers on one line"],
  build: (): TurnHistory =>
    turns("queue", 1, at(arrive("ok", 1)), at(arrive("gated", 0)), at(arrive("ok", 0)), at(end(1))),
};
const UNCONDITIONAL_DELETE = {
  name: "A holds, B waits, A ends, C arrives on a mutex-map key",
  enters: ["two callers on one line"],
  build: (): TurnHistory =>
    turns("mutexMap", 1, at(arrive()), at(arrive()), at(end(0)), at(arrive("ok")), at(end(1))),
};
const MAP_KEY_VALUES = {
  name: "mutex-map keys NaN, an object, 0 and -0",
  enters: ["0 and -0 on one line", "two callers on one line"],
  build: (): TurnHistory =>
    turns(
      "mutexMap",
      1,
      at(arrive("gated", 2), 0),
      at(arrive("ok", 2), 0),
      at(arrive("gated", 5), 0),
      at(arrive("gated", 3), 0),
      at(arrive("ok", 4)),
      at(end(0), 0),
      at(end(2)),
      at(end(3))
    ),
};
const BARGING = (primitive: "mutex" | "semaphore") => ({
  name: `a ${primitive} release and an arrival in one step behind a waiter (#5309)`,
  enters: ["release and arrival in one step", "two callers on one line"],
  build: (): TurnHistory => turns(primitive, 1, at(arrive()), at(arrive()), at(end(0), 0), at(arrive())),
});
const INVERSION = {
  name: "a semaphore of 2: two releases and an arrival in one step behind a waiter",
  enters: ["a free place beside a handoff", "two callers on one line"],
  build: (): TurnHistory =>
    turns("semaphore", 2, at(arrive()), at(arrive()), at(arrive()), at(end(0), 0), at(end(1), 0), at(arrive())),
};
const STALE_RELEASE = (primitive: "mutex" | "semaphore") => ({
  name: `a stale ${primitive} release after the place moved on`,
  enters: ["stale release", "two callers on one line"],
  build: (): TurnHistory =>
    turns(primitive, 1, at(arrive()), at(arrive()), at(end(0), 0), at(again(0)), at(again(0), 0), at(end(1))),
});
const TRY_DURING_HANDOFF = {
  name: "tryAcquire and isLocked while the lock is handed over",
  enters: ["tryAcquire during a handoff", "two callers on one line"],
  build: (): TurnHistory =>
    turns(
      "mutex",
      1,
      at(arrive()),
      at(arrive()),
      at(end(0), 0),
      at({ op: "try" }, 0),
      at({ op: "peek" }),
      at({ op: "try" }, 0),
      at(end(1), 0),
      at({ op: "peek" }, 0),
      at({ op: "try" })
    ),
};

// ---------------------------------------------------------------------------------------------
// Laws 1 to 7: the turnstile.
// ---------------------------------------------------------------------------------------------

const turnCheck =
  (law: (plan: TurnPlan, trace: readonly Observation[], expected: TurnExpected) => Iterable<Verdict | undefined>) =>
  (plan: TurnPlan, trace: readonly Observation[], expected: TurnExpected): Verdict =>
    firstOf(law(plan, trace, expected));
/** Moves a corrupted copy of one observation into a trace. */
const corrupting =
  (pick: (observation: Observation) => boolean, change: (value: Record<string, unknown>) => unknown) =>
  (trace: readonly Observation[]) =>
    trace.map((observation) =>
      pick(observation)
        ? { ...observation, value: change(observation.value as Record<string, unknown>) }
        : observation
    );
const isStartOf = (call: number) => (observation: Observation) =>
  observation.checkpoint === "start" && (observation.value as { call: number }).call === call;

oracleProperty({
  id: "turns-one-at-a-time",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
    "src/node/utils/concurrency/asyncMutex.ts",
    "src/node/utils/concurrency/asyncSemaphore.ts",
  ],
  law: {
    statement:
      "For every history of a queue key, a mutex map key, a mutex, or a semaphore of limit n, no more than 1 job (n for the semaphore) runs at once, and a nested same-key call (a job that calls run or withLock on its own key) waits for the outer one.",
    authority: `keyedTurnQueue.ts ("Runs jobs one at a time per key"), mutexMap.ts ("Operations for the same key are serialized (run one at a time)"), asyncMutex.ts ("Ensures only one async operation can hold the lock at a time"), asyncSemaphore.ts ("At most \`limit\` holders run at once"). ${DECISION}, Q5 A: the queue and the mutex are not reentrant, as MutexMap documents; a nested same-key call waits for the outer one (mutexMap.test.ts "is not reentrant").`,
    limits:
      "A nested call is generated for the queue and the mutex map only, as a job that calls its own key without awaiting it: awaiting it deadlocks both, as their docs say.",
  },
  histories: {
    arbitrary: turnHistory,
    runs: 40,
    fixedSeeds: [1],
    states: ["two callers on one line", "re-entrant call", "release and arrival in one step"],
    measured: besides(["two callers on one line", "re-entrant call", "release and arrival in one step"]),
    constructed: [
      CANCELLED_BETWEEN,
      REENTRANT_MAP,
      UNCONDITIONAL_DELETE,
      BARGING("mutex"),
      BARGING("semaphore"),
      INVERSION,
    ],
  },
  resolve: resolveTurns,
  model: turnModel,
  reached: turnReach,
  driver: driveTurns,
  check: turnCheck(oneAtATime),
  calibrations: [
    {
      name: "a second job starts before the first ends",
      law: "one at a time",
      history: { constructed: CANCELLED_BETWEEN.name },
      corrupt: corrupting(isStartOf(2), (value) => ({ ...value, running: 2 })),
    },
    {
      name: "a waiter resumes while the holder still holds",
      law: "one at a time",
      history: { constructed: BARGING("semaphore").name },
      corrupt: (trace) => {
        const arrival = trace.findIndex(
          (observation) =>
            observation.checkpoint === "input" &&
            (observation.value as Input).input === "arrive" &&
            (observation.value as { call: number }).call === 1
        );
        return [
          ...trace.slice(0, arrival + 1),
          { checkpoint: "start", value: { call: 1 } },
          ...trace.slice(arrival + 1),
        ];
      },
    },
  ],
});

oracleProperty({
  id: "turns-call-order",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
    "src/node/utils/concurrency/asyncMutex.ts",
    "src/node/utils/concurrency/asyncSemaphore.ts",
  ],
  law: {
    statement:
      "For every history, a key's jobs start in call order, skipping cancelled waiters; no semaphore waiter resumes after a waiter that arrived later; at each drained checkpoint, the holders are exactly the earliest unfinished, uncancelled callers, up to capacity; and every uncancelled caller starts once the jobs ahead of it end.",
    authority: `keyedTurnQueue.ts ("in call order"), asyncMutex.ts ("waiters get the lock in arrival order"), asyncSemaphore.ts ("further acquirers wait FIFO"), mutexMap.test.ts "preserves FIFO order for queued operations", concurrencyPrimitives.repro.test.ts "waiters get slots in arrival order" and "queued waiters get the lock in arrival order". ${DECISION}, Q2 A: semaphore FIFO means slot order, which callers hold at a drained checkpoint plus waiter-to-waiter order.`,
    limits:
      "The resume order between a semaphore waiter and a caller that took a free slot is not promised (Q2 A). Between drains the oracle does not fix when a caller's turn begins after the job ahead of it ends, so an abort in that window may cancel the caller or not; the law holds production to the choice it made.",
  },
  histories: {
    arbitrary: turnHistory,
    runs: 40,
    fixedSeeds: [1],
    states: [
      "release and arrival in one step",
      "a free place beside a handoff",
      "abort at handoff",
      "cancelled waiter between callers",
    ],
    measured: besides([
      "release and arrival in one step",
      "a free place beside a handoff",
      "abort at handoff",
      "cancelled waiter between callers",
    ]),
    constructed: [
      BARGING("mutex"),
      BARGING("semaphore"),
      INVERSION,
      HANDOFF_ABORTS[3],
      HANDOFF_ABORTS[4],
      CANCELLED_BETWEEN,
    ],
  },
  resolve: resolveTurns,
  model: turnModel,
  reached: turnReach,
  driver: driveTurns,
  check: turnCheck(callOrder),
  calibrations: [
    {
      name: "two starts of one line swapped",
      law: "call order and progress",
      history: { constructed: CANCELLED_BETWEEN.name },
      corrupt: (trace) => {
        const first = trace.findIndex(isStartOf(0));
        const second = trace.findIndex(isStartOf(2));
        return trace.map((observation, index) =>
          index === first ? trace[second] : index === second ? trace[first] : observation
        );
      },
    },
    {
      name: "the caller that barged resumes before the waiter (the #5309 grant order)",
      law: "call order and progress",
      history: { constructed: BARGING("semaphore").name },
      corrupt: (trace) => {
        const waiter = trace.findIndex(isStartOf(1));
        const barger = trace.findIndex(isStartOf(2));
        return trace.map((observation, index) =>
          index === waiter ? trace[barger] : index === barger ? trace[waiter] : observation
        );
      },
    },
  ],
});

oracleProperty({
  id: "turns-keys-independent",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
  ],
  law: {
    statement:
      "For every history over several keys of one queue or mutex map, a key's calls start and settle at the same drained checkpoints, in the same order and with the same outcomes, as when that key is used alone with the same timing.",
    authority: `keyedTurnQueue.ts ("jobs of different keys do not wait for each other"), mutexMap.ts ("Operations for different keys can run concurrently"), keyedTurnQueue.test.ts "does not make one key wait for another", mutexMap.test.ts "allows concurrent operations on different keys".`,
    limits:
      "Mutex map keys compare as a Map compares them (SameValueZero: NaN is one key, and so are 0 and -0); that is observed, not stated.",
  },
  histories: {
    arbitrary: keyedHistory,
    runs: 30,
    fixedSeeds: [1],
    states: ["idle key before the end", "0 and -0 on one line", "abort at handoff"],
    measured: besides(["idle key before the end", "0 and -0 on one line", "abort at handoff"]),
    constructed: [IDLE_KEY, MAP_KEY_VALUES, HANDOFF_ABORTS[3]],
  },
  resolve: resolveTurns,
  model: (plan) => linesOf(plan),
  reached: (plan, trace) =>
    turnReach(
      plan,
      trace.filter((observation) => (observation.value as { run?: string }).run === "together"),
      turnModel(plan, trace.filter((observation) => (observation.value as { run?: string }).run === "together"))
    ),
  driver: driveAlone,
  check: (plan, trace, lines) => {
    const law = "keys don't wait on each other";
    const runs = eventsByRun(plan, trace);
    return (
      firstOf(
        lines.map((line) =>
          differs(
            "start",
            law,
            runs.get(`together ${line}`) ?? [],
            runs.get(`alone ${line}`) ?? [],
            `line ${line} beside the other keys did not match line ${line} alone`
          )
        )
      )
    );
  },
  calibrations: [
    {
      name: "a key reported as not started while another key holds",
      law: "keys don't wait on each other",
      history: { constructed: IDLE_KEY.name },
      corrupt: (trace) =>
        trace.filter(
          (observation) =>
            !(
              observation.checkpoint === "start" &&
              (observation.value as { run: string; call: number }).run === "together" &&
              (observation.value as { call: number }).call === 0
            )
        ),
    },
  ],
});

oracleProperty({
  id: "turns-cancelled-waiter",
  owns: ["src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run"],
  law: {
    statement:
      "For every queue call whose signal aborts before its job is called (before the call, or while it waits behind a running job, or after that job ends but before its own is called), its job is never called, run returns null, and the calls behind it wait for the running job.",
    authority: `keyedTurnQueue.ts ("when its \`signal\` aborts before its turn, its job never starts and \`run\` returns null"; "nothing behind it passes the job that is still running ahead of it"), keyedTurnQueue.test.ts "never starts a job cancelled while it waited" and "does not start a job whose signal had already aborted, even on an idle key". ${DECISION}, Q1 B: a queued job's turn begins when it is called.`,
    limits:
      "After the job ahead ends and before a drain, the oracle does not fix whether the job was called before the abort: a job that was called must have found its signal live.",
  },
  histories: {
    arbitrary: queueHistory,
    runs: 40,
    fixedSeeds: [1],
    states: [
      "abort at handoff",
      "pre-aborted call",
      "abort while running",
      "cancelled waiter between callers",
      "re-entrant call",
    ],
    measured: besides([
      "abort at handoff",
      "pre-aborted call",
      "abort while running",
      "cancelled waiter between callers",
      "re-entrant call",
    ]),
    constructed: [
      ...HANDOFF_ABORTS,
      PRE_ABORTED,
      ABORT_WHILE_RUNNING,
      CANCELLED_BETWEEN,
      REENTRANT_CANCELLED,
    ],
  },
  resolve: resolveTurns,
  model: turnModel,
  reached: turnReach,
  driver: driveTurns,
  check: turnCheck(cancelledNeverStarts),
  calibrations: [
    {
      name: "a cancelled waiter starts",
      law: "a cancelled waiter never starts",
      history: { constructed: CANCELLED_BETWEEN.name },
      corrupt: (trace) => {
        const cancel = trace.findIndex(
          (observation) =>
            observation.checkpoint === "input" && (observation.value as Input).input === "abort"
        );
        return [
          ...trace.slice(0, cancel + 1),
          { checkpoint: "start", value: { call: 1, aborted: false, running: 1 } },
          ...trace.slice(cancel + 1),
        ];
      },
    },
    {
      name: "the call behind a cancelled waiter starts beside the running job",
      law: "a cancelled waiter never starts",
      history: { constructed: CANCELLED_BETWEEN.name },
      corrupt: corrupting(isStartOf(2), (value) => ({ ...value, running: 2 })),
    },
  ],
});

oracleProperty({
  id: "turns-started-outcome",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
  ],
  law: {
    statement:
      "For every call whose job started, run or withLock settles with that job's value or rejection (the same value), whatever its signal does meanwhile, and a rejecting or throwing job passes the turn on.",
    authority: `keyedTurnQueue.ts (the tail "Never rejects, so a failed job cannot wedge the keys behind it"), keyedTurnQueue.test.ts "passes the turn on when a job throws", mutexMap.test.ts "cleans up locks after operation throws". ${DECISION}, Q6 A: run's type forbids a job that resolves null, so null always means a cancelled waiter.`,
    limits: "A job resolves a string, or rejects with an Error or a string; other values are not generated.",
  },
  histories: {
    arbitrary: keyedHistory,
    runs: 40,
    fixedSeeds: [1],
    states: ["a job that throws", "a non-Error rejection", "abort while running"],
    measured: besides(["a job that throws", "a non-Error rejection", "abort while running"]),
    constructed: [FAILING_JOBS("queue"), FAILING_JOBS("mutexMap"), ABORT_WHILE_RUNNING],
  },
  resolve: resolveTurns,
  model: turnModel,
  reached: turnReach,
  driver: driveTurns,
  check: turnCheck(startedOutcome),
  calibrations: [
    {
      name: "a thrown error comes back re-wrapped",
      law: "a started job's outcome is the call's outcome",
      history: { constructed: FAILING_JOBS("queue").name },
      corrupt: corrupting(
        (observation) =>
          observation.checkpoint === "settle" && (observation.value as { call: number }).call === 0,
        (value) => ({ ...value, outcome: { failed: "Error: e0", same: false } })
      ),
    },
    {
      name: "a call settles with another call's value",
      law: "a started job's outcome is the call's outcome",
      history: { constructed: FAILING_JOBS("mutexMap").name },
      corrupt: corrupting(
        (observation) =>
          observation.checkpoint === "settle" && (observation.value as { call: number }).call === 2,
        (value) => ({ ...value, outcome: { value: valueOf(0) } })
      ),
    },
  ],
});

/** Many keys that each run once: every one of them must leave the map. */
interface ManyKeysHistory {
  many: "queue" | "mutexMap";
  keys: number;
}
const manyKeysHistory: fc.Arbitrary<ManyKeysHistory> = fc.record({
  many: fc.constantFrom("queue" as const, "mutexMap" as const),
  keys: fc.integer({ min: 1, max: 10_000 }),
});
type IdleHistory = TurnHistory | ManyKeysHistory;
type IdlePlan = TurnPlan | ManyKeysHistory;
const MANY_KEYS = (many: ManyKeysHistory["many"]) => ({
  name: `10,000 keys of a ${many} that each run once`,
  enters: ["many keys"],
  build: (): IdleHistory => ({ many, keys: 10_000 }),
});

async function driveManyKeys(plan: ManyKeysHistory, observe: Observe): Promise<void> {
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

oracleProperty({
  id: "turns-idle-key",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
    "src/node/utils/concurrency/asyncMutex.ts",
    "src/node/utils/concurrency/asyncSemaphore.ts",
  ],
  law: {
    statement:
      "For every history, after all of a key's calls settle and a drain, the queue and the mutex map keep no entry for that key, the mutex reads unlocked and a fresh tryAcquire succeeds, and the semaphore admits limit new callers at once.",
    authority: `keyedTurnQueue.ts ("Drop the key once it is idle, so keys that never run again do not pile up"), mutexMap.test.ts "cleans up locks after operation completes".`,
    limits: `The entries are read through the private maps with one cast, and only at drained checkpoints (${DECISION}, Q7 A). A cancelled waiter holds its link (and its memory) until the job ahead of it ends.`,
  },
  histories: {
    arbitrary: fc.oneof({ arbitrary: turnHistory, weight: 9 }, { arbitrary: manyKeysHistory, weight: 1 }),
    runs: 40,
    fixedSeeds: [1],
    states: ["idle key before the end", "many keys", "stale release"],
    measured: [...besides(["idle key before the end", "stale release"])],
    constructed: [IDLE_KEY, MANY_KEYS("queue"), MANY_KEYS("mutexMap"), STALE_RELEASE("semaphore"), INVERSION],
  },
  resolve: (history: IdleHistory): IdlePlan => ("many" in history ? history : resolveTurns(history)),
  model: (plan, trace) => ("many" in plan ? undefined : turnModel(plan, trace)),
  reached: (plan, trace, expected) =>
    "many" in plan || expected === undefined ? ["many keys"] : turnReach(plan, trace, expected),
  driver: (plan, observe) => ("many" in plan ? driveManyKeys(plan, observe) : driveTurns(plan, observe)),
  check: (plan, trace, expected) => {
    if ("many" in plan || expected === undefined) {
      const left = (trace.find((observation) => observation.checkpoint === "drain")?.value as
        | { left: number }
        | undefined)?.left;
      return differs("drain", "an idle key leaves nothing behind", left, 0, "keys that ran once kept an entry") ?? pass;
    }
    return firstOf(idleLeavesNothing(plan, trace, expected));
  },
  calibrations: [
    {
      name: "an idle key keeps its entry after a drain",
      law: "an idle key leaves nothing behind",
      history: { constructed: IDLE_KEY.name },
      corrupt: (trace) => {
        const first = trace.findIndex((observation) => observation.checkpoint === "drain");
        return trace.map((observation, index) =>
          index === first ? { ...observation, value: { entries: [1] } } : observation
        );
      },
    },
  ],
});

oracleProperty({
  id: "turns-handles",
  owns: ["src/node/utils/concurrency/asyncMutex.ts", "src/node/utils/concurrency/asyncSemaphore.ts"],
  law: {
    statement:
      "For every mutex history, tryAcquire returns a handle exactly when nobody holds the lock and nobody waits, isLocked is true exactly while someone holds the lock or is being handed it, and a second or stale dispose changes nothing; for every semaphore slot, a second release throws AssertionError and changes nothing.",
    authority: `asyncMutex.ts (tryAcquire "Take the lock only if it is free RIGHT NOW"; \`locked\` "Stays true while a queued waiter is being handed the lock"; dispose "Disposing again is a no-op"), concurrencyPrimitives.repro.test.ts "disposing a handle twice never frees a lock held by someone else", asyncSemaphore.ts ("Release the slot exactly once"; "double release asserts"). ${DECISION}, Q8 A: the semaphore's second release keeps throwing AssertionError, and the mutex's stays a no-op.`,
    limits: "A handle is disposed or released a second time only after its first release.",
  },
  histories: {
    arbitrary: lockHistory,
    runs: 40,
    fixedSeeds: [1],
    states: ["stale release", "tryAcquire during a handoff"],
    measured: besides(["stale release", "tryAcquire during a handoff"]),
    constructed: [STALE_RELEASE("mutex"), STALE_RELEASE("semaphore"), TRY_DURING_HANDOFF],
  },
  resolve: resolveTurns,
  model: turnModel,
  reached: turnReach,
  driver: driveTurns,
  check: turnCheck(handlesAndPeeking),
  calibrations: [
    {
      name: "tryAcquire takes the lock while a waiter is handed it",
      law: "handles and peeking",
      history: { constructed: TRY_DURING_HANDOFF.name },
      corrupt: (trace) => {
        const first = trace.findIndex((observation) => observation.checkpoint === "try");
        return trace.map((observation, index) =>
          index === first ? { ...observation, value: { ...(observation.value as object), got: true } } : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Law 8: no throw on valid input, across every entry point, and the semaphore's limit.
// ---------------------------------------------------------------------------------------------

type EntryHistory =
  | { entry: "turns"; turns: TurnHistory }
  | { entry: "race"; race: RaceHistory }
  | { entry: "limit"; limit: number };
type EntryPlan =
  | { entry: "turns"; turns: TurnPlan }
  | { entry: "race"; race: RaceHistory }
  | { entry: "limit"; limit: number };
const LIMITS = [0, -0, -1, 0.5, 1.5, 2 ** 31, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, Number.NaN];
const entryHistory: fc.Arbitrary<EntryHistory> = fc.oneof(
  fc.record({ entry: fc.constant("turns" as const), turns: turnHistory }),
  fc.record({ entry: fc.constant("race" as const), race: raceHistory }),
  fc.record({
    entry: fc.constant("limit" as const),
    limit: fc.oneof(
      fc.integer({ min: -3, max: 6 }),
      fc.constantFrom(...LIMITS, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
      fc.double()
    ),
  })
);
const LIMIT_OF = (limit: number) => ({
  name: `a semaphore of limit ${String(Object.is(limit, -0) ? "-0" : limit)}`,
  enters: [Number.isInteger(limit) && limit > 0 ? "a valid limit" : "an invalid limit"],
  build: (): EntryHistory => ({ entry: "limit", limit }),
});

oracleProperty({
  id: "turns-no-throw",
  owns: [
    "src/node/utils/concurrency/keyedTurnQueue.ts#KeyedTurnQueue.run",
    "src/node/utils/concurrency/mutexMap.ts#MutexMap.withLock",
    "src/node/utils/concurrency/asyncMutex.ts",
    "src/node/utils/concurrency/asyncSemaphore.ts",
    "src/node/utils/concurrency/withTimeout.ts#raceWithAbortAndTimeout",
  ],
  law: {
    statement:
      "For every input, run, withLock, acquire and raceWithAbortAndTimeout return promises and never throw synchronously or reject on their own, and new AsyncSemaphore(limit) throws AssertionError exactly when the limit is not a positive integer.",
    authority: `asyncSemaphore.ts (the constructor asserts "AsyncSemaphore limit must be a positive integer"); the entry points are async functions whose documented failures are their jobs' own (keyedTurnQueue.ts, mutexMap.ts, asyncMutex.ts, asyncSemaphore.ts, withTimeout.ts).`,
    limits: "Limits are numbers; a limit of another type is outside the constructor's type.",
  },
  histories: {
    arbitrary: entryHistory,
    runs: 60,
    fixedSeeds: [1],
    states: ["a valid limit", "an invalid limit"],
    measured: ["a turn history", "a race"],
    constructed: [...LIMITS.map(LIMIT_OF), LIMIT_OF(1), LIMIT_OF(3)],
  },
  resolve: (history: EntryHistory): EntryPlan =>
    history.entry === "turns" ? { entry: "turns", turns: resolveTurns(history.turns) } : history,
  // A limit is valid when it is a whole number of at least 1.
  model: (plan) => (plan.entry === "limit" ? plan.limit >= 1 && plan.limit % 1 === 0 : true),
  reached: (plan, _trace, valid) =>
    plan.entry === "limit" ? [valid ? "a valid limit" : "an invalid limit"] : [plan.entry === "race" ? "a race" : "a turn history"],
  driver: async (plan, observe) => {
    if (plan.entry === "turns") return driveTurns(plan.turns, observe);
    if (plan.entry === "race") return driveRace(plan.race, observe);
    const made = attempt(() => new AsyncSemaphore(plan.limit));
    observe("construct", { threw: "threw" in made ? made.threw : null });
  },
  check: (plan, trace, valid) => {
    const law = "no throw on valid input";
    const thrown = trace.find((observation) => observation.checkpoint === "throw");
    if (thrown !== undefined)
      return violation("throw", `an entry point threw ${(thrown.value as { threw: string }).threw}`, law);
    if (plan.entry !== "limit") return pass;
    const threw = (trace.find((observation) => observation.checkpoint === "construct")?.value as
      | { threw: string | null }
      | undefined)?.threw;
    if (valid) return threw === null ? pass : violation("construct", `limit ${plan.limit} threw ${threw}`, law);
    return threw?.startsWith("AssertionError: ") === true
      ? pass
      : violation("construct", `limit ${plan.limit} gave a semaphore (or threw ${threw})`, law);
  },
  calibrations: [
    {
      name: "a semaphore of limit 0",
      law: "no throw on valid input",
      history: { constructed: LIMIT_OF(0).name },
      corrupt: corrupting(
        (observation) => observation.checkpoint === "construct",
        () => ({ threw: null })
      ),
    },
    {
      name: "a semaphore of limit 1.5",
      law: "no throw on valid input",
      history: { constructed: LIMIT_OF(1.5).name },
      corrupt: corrupting(
        (observation) => observation.checkpoint === "construct",
        () => ({ threw: null })
      ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Law 9: the race.
// ---------------------------------------------------------------------------------------------

const RACE_STATES = [
  "settle and abort in one step",
  "an already-settled promise and a zero timeout",
  "a non-Error rejection",
  "a rejection after the race settled",
  "the default clock",
  "a timeout",
] as const;
function raceReach(plan: RaceHistory): string[] {
  const reached = new Set<string>();
  const outcome = raceModel(plan);
  plan.events.forEach((event, index) => {
    const next = plan.events[index + 1];
    if ((event.event === "resolve" || event.event === "reject") && next?.event === "abort" && next.gap === 0)
      reached.add("settle and abort in one step");
  });
  if (plan.before === "resolved" && plan.timeout === 0) reached.add("an already-settled promise and a zero timeout");
  if (outcome.kind === "rejected" && !REASONS[plan.reason].error) reached.add("a non-Error rejection");
  if (outcome.kind !== "rejected" && (plan.before === "rejected" || plan.events.some((event) => event.event === "reject")))
    reached.add("a rejection after the race settled");
  if (plan.clock === "default") reached.add("the default clock");
  if (outcome.kind === "timeout") reached.add("a timeout");
  return [...reached];
}
const race = (history: Partial<RaceHistory> & { name: string; enters: string[] }) => ({
  name: history.name,
  enters: history.enters,
  build: (): RaceHistory => ({
    clock: history.clock ?? "fake",
    before: history.before ?? "pending",
    reason: history.reason ?? 0,
    signal: history.signal ?? "live",
    timeout: history.timeout === undefined ? null : history.timeout,
    events: history.events ?? [],
  }),
});
const RACES = [
  race({
    name: "a resolve and an abort in one step",
    enters: ["settle and abort in one step"],
    events: [
      { event: "resolve", gap: 1 },
      { event: "abort", gap: 0 },
    ],
  }),
  race({
    name: "a resolve and an abort a microtask later",
    enters: [],
    events: [
      { event: "resolve", gap: 1 },
      { event: "abort", gap: 1 },
    ],
  }),
  race({
    name: "an already-settled promise and a zero timeout",
    enters: ["an already-settled promise and a zero timeout"],
    before: "resolved",
    timeout: 0,
    events: [{ event: "fire", gap: TURN }],
  }),
  race({
    name: "a pending promise and a timer",
    enters: ["a timeout", "a rejection after the race settled"],
    timeout: 5,
    events: [
      { event: "fire", gap: TURN },
      { event: "reject", gap: 0 },
    ],
  }),
  race({
    name: "a rejection after an abort",
    enters: ["a rejection after the race settled"],
    events: [
      { event: "abort", gap: 0 },
      { event: "reject", gap: 1 },
    ],
  }),
  race({
    name: "a pre-aborted signal over a resolved promise",
    enters: [],
    signal: "aborted",
    before: "resolved",
    timeout: 0,
  }),
  race({
    name: "the default clock and a settled promise",
    enters: ["the default clock", "an already-settled promise and a zero timeout"],
    clock: "default",
    before: "resolved",
    timeout: 0,
  }),
  ...REASONS.map((reason, index) =>
    race({
      name: `a rejection with ${reason.name}`,
      enters: reason.error ? [] : ["a non-Error rejection"],
      reason: index,
      signal: "none",
      events: [{ event: "reject", gap: 2 }],
    })
  ),
];

oracleProperty({
  id: "turns-race-outcome",
  owns: ["src/node/utils/concurrency/withTimeout.ts#raceWithAbortAndTimeout"],
  law: {
    statement:
      "For every promise, signal and timeout on a HostClock, the result is aborted when the signal is already aborted at the call, and otherwise the first event observed: a value gives ok, a rejection is rethrown as the same Error, or as Error(String(x), { cause: x }) for a value x that is not an Error, an abort gives aborted, and the timer gives timeout; an already-settled promise wins over a zero timeout. After it settles, the listener is removed, the timer is cancelled with unref set, and no later rejection is reported as unhandled.",
    authority: `withTimeout.ts ("Observe its rejection even when cancellation won before we were called, so late failures cannot go unhandled"; "an already-settled promise wins over a simultaneous timeout"), withTimeout.test.ts (precedence, rejection and unref cases). ${DECISION}, Q4 B: a rejection that is not an Error is rethrown as Error(String(x), { cause: x }).`,
    limits: `timeoutMs lies between 0 and 2^31-1 (${DECISION}, Q3 A). A rejection value whose String() throws is not generated. The default clock's timer is not observed, only the fake clock's.`,
  },
  histories: {
    arbitrary: raceHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [...RACE_STATES],
    constructed: RACES,
  },
  model: raceModel,
  reached: (plan) => raceReach(plan),
  driver: driveRace,
  check: (plan, trace, outcome) => firstOf(raceOutcome(plan, trace, outcome)),
  calibrations: [
    {
      name: "ok for a pre-aborted signal over a resolved promise",
      law: "the race's outcome",
      history: { constructed: "a pre-aborted signal over a resolved promise" },
      corrupt: corrupting(
        (observation) => observation.checkpoint === "outcome",
        () => ({ kind: "ok", value: "value" })
      ),
    },
  ],
});
