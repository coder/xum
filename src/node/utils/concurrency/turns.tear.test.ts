// Property tests (tear pbt under bun test): turns are taken one at a time, in call order, per key,
// and a cancelled waiter never gets a turn, on what KeyedTurnQueue.run, MutexMap.withLock,
// AsyncMutex and AsyncSemaphore give their callers. Each history is up to 24 steps, each followed
// by 0 to 6 microtasks or a drain (one turn of the event loop), checked as it runs.
// Authority: the classes' docs (keyedTurnQueue.ts "Runs jobs one at a time per key, in call order;
// jobs of different keys do not wait for each other", "when its `signal` aborts before its turn
// begins (the moment its job is called), its job never starts and `run` returns null", "Drop the
// key once it is idle"; mutexMap.ts "serialized", "different keys can run concurrently";
// asyncMutex.ts "waiters get the lock in arrival order", tryAcquire "free RIGHT NOW", `locked`
// "Stays true while a queued waiter is being handed the lock", "Disposing again is a no-op";
// asyncSemaphore.ts "At most `limit` holders", "wait FIFO", "double release asserts", "limit must
// be a positive integer") and the decision by Thomas Kosiewski (2026-12-06, Q1-Q8).
import { expect } from "bun:test";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AssertionError } from "@/common/utils/assert";
import { AsyncMutex } from "./asyncMutex";
import { AsyncSemaphore } from "./asyncSemaphore";
import { KeyedTurnQueue } from "./keyedTurnQueue";
import { MutexMap } from "./mutexMap";

const DRAIN = 7;
const MAX_STEPS = 24;
const QUEUE_KEYS = ["a", "b", "__proto__"] as const;
// Mutex map keys compare as a Map compares them: NaN is one key, and so are 0 and -0.
const OBJECT_KEY = { name: "an object key" };
const MAP_KEYS: readonly unknown[] = ["a", "__proto__", Number.NaN, 0, -0, OBJECT_KEY];
const mapLine = (key: number) =>
  MAP_KEYS.findIndex(
    (other) => Object.is(other, MAP_KEYS[key]) || (other === 0 && MAP_KEYS[key] === 0)
  );

type Job = "gated" | "ok" | "reject" | "reject-value" | "throw" | "nested";
type Step =
  | { op: "arrive"; key: number; job: Job; preAborted: boolean }
  | { op: "end"; call: number; reject: boolean }
  | { op: "abort"; call: number }
  | { op: "again"; call: number }
  | { op: "try" }
  | { op: "peek" };
interface Timed {
  step: Step;
  gap: number;
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
/** `gap` microtasks, or a drain; a gap of 0 keeps the next step in the same synchronous step. */
async function pause(gap: number, onDrain: () => void): Promise<void> {
  if (gap === DRAIN) {
    await drain();
    onDrain();
    return;
  }
  for (let tick = 0; tick < gap; tick += 1) await Promise.resolve();
}

const gapGen = gen.frequency([
  { weight: 3, gen: gen.constant(0) },
  { weight: 3, gen: gen.int({ min: 1, max: DRAIN - 1 }) },
  { weight: 2, gen: gen.constant(DRAIN) },
]);
const callRef = gen.int({ min: 0, max: 11 });
const arriveGen = (keys: number, jobs: readonly Job[], preAborted: boolean) =>
  gen.record({
    op: gen.constant("arrive" as const),
    key: gen.frequency([
      { weight: 1, gen: gen.constant(0) },
      { weight: 1, gen: gen.int({ min: 0, max: keys - 1 }) },
    ]),
    job: gen.constantFrom(...jobs),
    preAborted: preAborted
      ? gen.frequency([
          { weight: 9, gen: gen.constant(false) },
          { weight: 1, gen: gen.constant(true) },
        ])
      : gen.constant(false),
  });
const endGen = gen.record({ op: gen.constant("end" as const), call: callRef, reject: gen.bool() });
const timed = (step: Gen<Step>): Gen<Timed[]> =>
  gen.array(gen.record({ step, gap: gapGen }), { minLength: 1, maxLength: MAX_STEPS });
const KEYED_JOBS: readonly Job[] = ["gated", "ok", "reject", "reject-value", "throw", "nested"];

// ---------------------------------------------------------------------------------------------
// The queue and the mutex map.

type Settled = { value: unknown } | { cancelled: true } | { failed: unknown };

/** Runs a keyed history, checking each law as it goes; returns each call's start and settle drain. */
async function driveKeyed(kind: "queue" | "mutexMap", steps: readonly Timed[], only?: number) {
  const queue = new KeyedTurnQueue();
  const map = new MutexMap<unknown>();
  const lineOf = (key: number) => (kind === "queue" ? key : mapLine(key));
  interface Call {
    key: number;
    job: Job;
    controller: AbortController;
    gate: { promise: Promise<boolean>; open: (reject: boolean) => void };
    failure: unknown;
    called: boolean;
    abortedBeforeCall: boolean;
    ended: boolean;
    settled?: Settled;
    startedAt?: number;
    settledAt?: number;
    /** Arrival order: a nested call arrives when its outer job starts. */
    seq: number;
  }
  const calls: Call[] = [];
  let arrivals = 0;
  const running = new Map<number, number>();
  const started = new Map<number, number[]>();
  let drains = 0;

  // Ids are fixed at arrival: a nested job's inner call takes the id after its own, so a key run
  // alone numbers its calls as it did beside the others.
  const arrive = (key: number, job: Job, preAborted: boolean, reserved?: number) => {
    const id = reserved ?? calls.length;
    const inner = job === "nested" ? id + 1 : undefined;
    let open!: (reject: boolean) => void;
    const promise = new Promise<boolean>((resolve) => (open = resolve));
    const failure = job === "reject-value" ? `reason ${id}` : new Error(`failure ${id}`);
    const call: Call = {
      key,
      job,
      controller: new AbortController(),
      gate: { promise, open },
      failure,
      called: false,
      abortedBeforeCall: false,
      ended: false,
      seq: arrivals++,
    };
    calls[id] = call;
    if (inner != null) calls[inner] = undefined as unknown as Call;
    if (preAborted) {
      call.controller.abort();
      call.abortedBeforeCall = true;
    }
    const line = lineOf(key);
    const body = (): Promise<string> => {
      // Law "a cancelled waiter never starts": a queue job is never called with its signal aborted.
      if (kind === "queue")
        expect(call.controller.signal.aborted, `call ${id} called after its signal aborted`).toBe(
          false
        );
      expect(call.abortedBeforeCall, `call ${id} cancelled before its turn but called`).toBe(false);
      call.called = true;
      call.startedAt = drains;
      const count = (running.get(line) ?? 0) + 1;
      running.set(line, count);
      // Law "one at a time": one job per key, and a nested same-key call waits for the outer one.
      expect(count, `jobs running at once on key ${line}`).toBe(1);
      // Law "call order": a key's jobs start in call order.
      const order = started.get(line) ?? [];
      expect(
        order.every((earlier) => earlier < call.seq),
        `call ${id} starts after a later call`
      ).toBe(true);
      started.set(line, [...order, call.seq]);
      const leave = () => running.set(line, (running.get(line) ?? 1) - 1);
      if (inner != null) arrive(key, "ok", false, inner);
      if (job === "gated" || job === "nested" || job === "reject") {
        return call.gate.promise.then((reject) => {
          leave();
          if (reject || job === "reject") throw call.failure;
          return `v${id}`;
        });
      }
      leave();
      if (job === "throw") throw call.failure;
      if (job === "ok") return Promise.resolve(`v${id}`);
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a job may reject with a string (the documented non-Error rejection)
      return Promise.reject(call.failure);
    };
    const run =
      kind === "queue"
        ? queue.run(QUEUE_KEYS[key], call.controller.signal, body)
        : map.withLock(MAP_KEYS[key], body);
    run.then(
      (value) => {
        call.settled = value === null ? { cancelled: true } : { value };
        call.settledAt = drains;
      },
      (error: unknown) => {
        call.settled = { failed: error };
        call.settledAt = drains;
      }
    );
  };
  const end = (id: number, reject: boolean) => {
    const call = calls[id];
    if (call == null || call.ended) return;
    call.ended = true;
    call.gate.open(reject);
  };

  /** Law "call order and progress": after a drain, each key's first unsettled call runs and no later one does. */
  const atDrain = () => {
    drains += 1;
    const lines = new Set(calls.flatMap((call) => (call == null ? [] : [lineOf(call.key)])));
    for (const line of lines) {
      const open = calls
        .map((call, id) => ({ call, id }))
        .filter(({ call }) => call != null && lineOf(call.key) === line && call.settled == null)
        .sort((a, b) => a.call.seq - b.call.seq);
      // Law "a cancelled waiter never starts": its call returns null at once, not after the job ahead.
      for (const { call, id } of open) {
        if (call.abortedBeforeCall && !call.called)
          expect(call.settled, `cancelled call ${id} still waits after a drain`).toEqual({
            cancelled: true,
          });
      }
      open.forEach(({ call, id }, index) => {
        expect(
          call.called,
          `after a drain, call ${id} on key ${line} ${index === 0 ? "waits with nothing ahead" : "runs behind another"}`
        ).toBe(index === 0);
      });
    }
  };

  for (const { step, gap } of steps) {
    const target =
      step.op === "arrive"
        ? step.key
        : step.op === "try" || step.op === "peek"
          ? 0
          : calls[step.call]?.key;
    const mine = only == null || (target != null && lineOf(target) === only);
    if (step.op === "arrive" && (mine || only != null)) {
      // Alone, another key's arrival still takes its call number (as a no-op), so ids line up.
      if (mine) arrive(step.key, step.job, kind === "queue" && step.preAborted);
      else
        calls.push(
          ...(step.job === "nested" ? [undefined, undefined] : [undefined]).map(
            () => undefined as unknown as Call
          )
        );
    } else if (mine && step.op === "end") end(step.call, step.reject);
    else if (mine && step.op === "abort" && kind === "queue" && calls[step.call] != null) {
      const call = calls[step.call];
      if (!call.called) call.abortedBeforeCall = call.settled == null || call.abortedBeforeCall;
      call.controller.abort();
    }
    await pause(gap, atDrain);
  }
  // Close: open every gate (nested calls arrive while this runs), bounded by the call count.
  for (let round = 0; round <= MAX_STEPS * 2; round += 1) {
    await drain();
    atDrain();
    const open = calls.filter((call) => call != null && !call.ended);
    if (open.length === 0 && calls.every((call) => call == null || call.settled != null)) break;
    for (const call of open) end(calls.indexOf(call), false);
  }
  await drain();
  atDrain();
  calls.forEach((call, id) => {
    if (call == null) return;
    // Law "a started job's outcome is the call's outcome"; a cancelled waiter's call returns null.
    if (call.called) {
      const expected =
        call.job === "ok"
          ? { value: `v${id}` }
          : call.job === "gated" || call.job === "nested"
            ? undefined
            : { failed: call.failure };
      if (expected) expect(call.settled, `outcome of call ${id}`).toEqual(expected);
      else
        expect(
          call.settled != null &&
            ("value" in call.settled
              ? call.settled.value === `v${id}`
              : "failed" in call.settled && call.settled.failed === call.failure),
          `outcome of gated call ${id}`
        ).toBe(true);
      if (call.settled != null && "failed" in call.settled)
        expect(call.settled.failed, `call ${id} rejects with the job's own failure`).toBe(
          call.failure
        );
    } else {
      // Law "call order and progress": every uncancelled caller starts once the jobs ahead end.
      expect(
        kind === "queue" && call.controller.signal.aborted,
        `call ${id} never started though not cancelled`
      ).toBe(true);
      expect(call.settled, `cancelled call ${id}`).toEqual({ cancelled: true });
    }
  });
  // Law "an idle key leaves nothing behind".
  const entries = (
    kind === "queue"
      ? (queue as unknown as { tails: Map<unknown, unknown> }).tails
      : (map as unknown as { locks: Map<unknown, unknown> }).locks
  ).size;
  expect(entries, "entries left on idle keys").toBe(0);
  return calls.map((call) =>
    call == null
      ? null
      : {
          line: lineOf(call.key),
          startedAt: call.startedAt ?? null,
          settledAt: call.settledAt ?? null,
          settled:
            call.settled &&
            ("cancelled" in call.settled
              ? "cancelled"
              : "value" in call.settled
                ? "value"
                : "failed"),
        }
  );
}

const queueSteps = timed(
  gen.frequency([
    { weight: 4, gen: arriveGen(QUEUE_KEYS.length, KEYED_JOBS, true) },
    { weight: 3, gen: endGen },
    { weight: 2, gen: gen.record({ op: gen.constant("abort" as const), call: callRef }) },
  ])
);
const mapSteps = timed(
  gen.frequency([
    { weight: 4, gen: arriveGen(MAP_KEYS.length, KEYED_JOBS, false) },
    { weight: 3, gen: endGen },
  ])
);

const at = (step: Step, gap = DRAIN): Timed => ({ step, gap });
const arrive = (job: Job = "gated", key = 0, preAborted = false): Step => ({
  op: "arrive",
  key,
  job,
  preAborted,
});
const endStep = (call: number, reject = false): Step => ({ op: "end", call, reject });
const abort = (call: number): Step => ({ op: "abort", call });
const again = (call: number): Step => ({ op: "again", call });

/** The documented queue cases: an abort at every offset after the job ahead ends, and the rest. */
const QUEUE_CASES: Timed[][] = [
  ...[0, 1, 2, 3, 4, 5, 6].map((gap) => [
    at(arrive()),
    at(arrive("ok")),
    at(endStep(0), gap),
    at(abort(1)),
  ]),
  [
    at(arrive()),
    at(arrive("ok", 0, true), 0),
    at(arrive("ok"), 0),
    at(abort(2)),
    at(arrive("ok", 1), 0),
    at(abort(3)),
  ],
  [at(arrive()), at(abort(0)), at(endStep(0, true))],
  [at(arrive()), at(arrive("ok"), 0), at(arrive("ok")), at(abort(1)), at(endStep(0))],
  [at(arrive("nested")), at(abort(0)), at(endStep(0)), at(arrive("nested"))],
  [at(arrive("throw"), 0), at(arrive("reject-value"), 0), at(arrive("ok"))],
  [at(arrive("ok", 1)), at(arrive("gated", 0)), at(arrive("ok", 0)), at(endStep(1))],
  [at(arrive("ok", 0, true))],
];
const MAP_CASES: Timed[][] = [
  [at(arrive("nested")), at(arrive("ok"), 0), at(endStep(0))],
  [at(arrive("throw"), 0), at(arrive("reject-value"), 0), at(arrive("ok"))],
  [at(arrive()), at(arrive()), at(endStep(0)), at(arrive("ok")), at(endStep(1))],
  [
    at(arrive("gated", 2), 0),
    at(arrive("ok", 2), 0),
    at(arrive("gated", 5), 0),
    at(arrive("gated", 3), 0),
    at(arrive("ok", 4)),
    at(endStep(0), 0),
    at(endStep(2)),
    at(endStep(3)),
  ],
];

for (const [kind, steps, cases] of [
  ["queue", queueSteps, QUEUE_CASES],
  ["mutexMap", mapSteps, MAP_CASES],
] as const) {
  propTest(
    `${kind}: one job per key at a time, in call order, and a cancelled waiter never starts`,
    { seed: 1, maxRuns: 60 },
    cases.reduce(
      (prop, history) => prop.example([history]),
      property(steps, async (history: Timed[], cx) => {
        cx.collect(
          history.filter((t) => t.step.op === "arrive").length > 1
            ? "several callers"
            : "one caller"
        );
        const together = await driveKeyed(kind, history);
        // Law "keys don't wait on each other": each key alone, its steps at the same moments, starts
        // and settles at the same drains with the same outcomes.
        const lines = new Set(together.flatMap((call) => (call == null ? [] : [call.line])));
        if (lines.size < 2) return;
        for (const line of lines) {
          const alone = await driveKeyed(kind, history, line);
          const mine = (calls: typeof together) =>
            calls.map((call, id) => ({ id, call })).filter(({ call }) => call?.line === line);
          expect(mine(alone), `key ${line} alone`).toEqual(mine(together));
        }
      })
    )
  );
}

// ---------------------------------------------------------------------------------------------
// The mutex and the semaphore.

async function driveLock(primitive: "mutex" | "semaphore", limit: number, steps: readonly Timed[]) {
  const mutex = new AsyncMutex();
  const semaphore = primitive === "semaphore" ? new AsyncSemaphore(limit) : undefined;
  interface Call {
    release?: () => unknown;
    wanted: boolean;
    released: boolean;
    held: boolean;
  }
  const calls: Call[] = [];
  const resumeOrder: number[] = [];
  const holding = () => calls.filter((call) => call.held && !call.released).length;
  const unreleased = () => calls.filter((call) => !call.released).length;

  const release = (id: number) => {
    const call = calls[id];
    if (call == null || call.released) return;
    if (call.release == null) {
      call.wanted = true;
      return;
    }
    call.released = true;
    call.release();
  };
  const held = (id: number, releaseFn: () => unknown, job: Job) => {
    const call = calls[id];
    call.held = true;
    call.release = releaseFn;
    resumeOrder.push(id);
    // Law "one at a time": no more than the capacity hold at once.
    expect(holding(), `holders at once (capacity ${limit})`).toBeLessThanOrEqual(limit);
    if (call.wanted || job === "ok") release(id);
  };
  const arriveLock = (job: Job) => {
    const id = calls.length;
    calls.push({ wanted: false, released: false, held: false });
    if (semaphore == null)
      void mutex.acquire().then((lock) => held(id, () => lock[Symbol.asyncDispose](), job));
    else void semaphore.acquire().then((slot) => held(id, () => slot.release(), job));
  };
  /** Law "call order and progress": after a drain, the holders are the earliest unreleased callers. */
  const atDrain = () => {
    const open = calls.map((call, id) => ({ call, id })).filter(({ call }) => !call.released);
    open.forEach(({ call, id }, index) =>
      expect(call.held, `after a drain, caller ${id} holds`).toBe(index < limit)
    );
  };

  for (const { step, gap } of steps) {
    if (step.op === "arrive") arriveLock(step.job);
    else if (step.op === "end") release(step.call);
    else if (step.op === "again") {
      const call = calls[step.call];
      if (call?.release != null && call.released) {
        const before = { holding: holding(), locked: mutex.isLocked };
        let threw: unknown;
        try {
          call.release();
        } catch (error) {
          threw = error;
        }
        // Law "handles and peeking": a second mutex dispose is a no-op; a second slot release
        // throws AssertionError; neither changes who holds.
        if (semaphore == null) expect(threw, "a second dispose throws").toBeUndefined();
        else expect(threw, "a second release throws AssertionError").toBeInstanceOf(AssertionError);
        await Promise.resolve();
        expect(holding(), "holders after a second release").toBeGreaterThanOrEqual(
          Math.min(before.holding, 1)
        );
        if (semaphore == null)
          expect(mutex.isLocked, "isLocked after a second dispose").toBe(before.locked);
      }
    } else if (step.op === "try" && semaphore == null) {
      const free = unreleased() === 0;
      const lock = mutex.tryAcquire();
      expect(lock !== null, "tryAcquire gets the lock exactly when nobody holds or waits").toBe(
        free
      );
      if (lock !== null) {
        calls.push({ wanted: false, released: false, held: false });
        held(calls.length - 1, () => lock[Symbol.asyncDispose](), "gated");
      }
    } else if (step.op === "peek" && semaphore == null) {
      expect(mutex.isLocked, "isLocked while someone holds or waits").toBe(unreleased() > 0);
    }
    await pause(gap, atDrain);
  }
  // Close: release every handle, and each still to come as it arrives (bounded by the call count).
  for (
    let round = 0;
    round <= calls.length + 1 && calls.some((call) => !call.released);
    round += 1
  ) {
    await drain();
    atDrain();
    calls.forEach((_, id) => release(id));
  }
  await drain();
  expect(
    calls.every((call) => call.released),
    "every caller got its turn"
  ).toBe(true);
  // Grants go in arrival order: with one place, holders resume in that order too.
  if (limit === 1)
    expect(resumeOrder, "resume order").toEqual([...resumeOrder].sort((a, b) => a - b));
  // Law "an idle key leaves nothing behind": a free mutex, a semaphore that admits its limit at once.
  if (semaphore == null) {
    expect(mutex.isLocked, "idle mutex is locked").toBe(false);
    const lock = mutex.tryAcquire();
    expect(lock !== null, "idle mutex's tryAcquire").toBe(true);
    await lock?.[Symbol.asyncDispose]();
  } else {
    const slots: Array<{ release: () => void }> = [];
    for (let slot = 0; slot <= limit; slot += 1)
      void semaphore.acquire().then((s) => slots.push(s));
    await drain();
    expect(slots.length, "an idle semaphore admits exactly its limit at once").toBe(limit);
    for (const s of slots) s.release();
    await drain();
    expect(slots.length, "the next caller gets a released slot").toBe(limit + 1);
    slots.at(-1)?.release();
  }
}

const LOCK_JOBS: readonly Job[] = ["gated", "ok"];
const lockStep = (primitive: "mutex" | "semaphore") =>
  gen.frequency([
    { weight: 4, gen: arriveGen(1, LOCK_JOBS, false) },
    { weight: 3, gen: endGen },
    { weight: 1, gen: gen.record({ op: gen.constant("again" as const), call: callRef }) },
    ...(primitive === "mutex"
      ? [
          { weight: 1, gen: gen.constant({ op: "try" as const }) },
          { weight: 1, gen: gen.constant({ op: "peek" as const }) },
        ]
      : []),
  ]);
const staleRelease = (mutex: boolean): Timed[] => [
  at(arrive()),
  at(arrive()),
  at(endStep(0), 0),
  at(again(0)),
  at(again(0), 0),
  ...(mutex ? [at({ op: "peek" }, 0), at({ op: "try" })] : []),
  at(arrive()),
  at(again(0)),
  at(endStep(1)),
];
const LOCK_CASES: LockCase[] = [
  ["mutex", 1, [at(arrive()), at(arrive()), at(endStep(0), 0), at(arrive())]],
  ["semaphore", 1, [at(arrive()), at(arrive()), at(endStep(0), 0), at(arrive())]],
  [
    "semaphore",
    2,
    [at(arrive()), at(arrive()), at(arrive()), at(endStep(0), 0), at(endStep(1), 0), at(arrive())],
  ],
  ["mutex", 1, staleRelease(true)],
  ["semaphore", 1, staleRelease(false)],
  [
    "mutex",
    1,
    [
      at(arrive()),
      at(arrive()),
      at(endStep(0), 0),
      at({ op: "try" }, 0),
      at({ op: "peek" }),
      at({ op: "try" }, 0),
      at(endStep(1), 0),
      at({ op: "peek" }, 0),
      at({ op: "try" }),
    ],
  ],
];

type LockCase = ["mutex" | "semaphore", number, Timed[]];
const lockBranches: Array<Gen<LockCase>> = [
  gen.tuple(gen.constant("mutex" as const), gen.constant(1), timed(lockStep("mutex"))),
  gen.tuple(
    gen.constant("semaphore" as const),
    gen.int({ min: 1, max: 3 }),
    timed(lockStep("semaphore"))
  ),
];
const lockHistory = gen.oneOf(lockBranches);

propTest(
  "mutex and semaphore: at most the limit hold, in arrival order, and stale releases change nothing",
  { seed: 1, maxRuns: 80 },
  LOCK_CASES.reduce(
    (prop, lockCase) => prop.example([lockCase]),
    property(
      lockHistory,
      async ([primitive, limit, history]: ["mutex" | "semaphore", number, Timed[]], cx) => {
        cx.collect(primitive);
        await driveLock(primitive, limit, history);
      }
    )
  )
);

/** Law "no throw on valid input": the constructor asserts exactly when the limit is no positive integer. */
propTest(
  "a semaphore limit must be a positive integer",
  { seed: 1 },
  [1, 2, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, -0].reduce(
    (prop, limit) => prop.example([limit]),
    property(gen.oneOf(gen.int({ min: -3, max: 5 }), gen.float64()), (limit) => {
      let threw: unknown;
      try {
        new AsyncSemaphore(limit);
      } catch (error) {
        threw = error;
      }
      if (Number.isInteger(limit) && limit > 0) expect(threw, `limit ${limit}`).toBeUndefined();
      else expect(threw, `limit ${limit}`).toBeInstanceOf(AssertionError);
    })
  )
);
