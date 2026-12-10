/**
 * This oracle owns the promise that turns are taken one at a time, in call order, per key, and
 * that a cancelled waiter never gets a turn, checked on what `KeyedTurnQueue.run`,
 * `MutexMap.withLock`, `AsyncMutex` and `AsyncSemaphore` give their callers and on the outcome of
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
 * a few microtasks later, and an abort in between cancels it.
 *
 * Three parts make the behavior. The turnstile: each key is a line with a capacity (1, or the
 * semaphore's limit); a caller takes a free place when nobody waits, or joins the end of the
 * line. The handoff: a leaving holder's place goes to the first waiter at that moment, so nobody
 * barges past it. The race: the first of value, rejection, abort and timer to be observed wins,
 * and an abort before the call wins outright.
 *
 * The laws, for every history: one at a time (no more than the capacity hold at once, and a
 * nested same-key call waits for the outer one); call order and progress (a key's jobs start in
 * call order, skipping cancelled waiters, semaphore waiters resume in arrival order, and at each
 * drain the holders are exactly the earliest uncancelled callers); keys don't wait on each other
 * (a key beside others sees what it sees alone); a cancelled waiter never starts (a queue call
 * whose signal aborts before its job is called gets null, its job is never called, and the calls
 * behind it still wait for the running job); a started job's outcome is the call's outcome (its
 * value or the same rejection, and a failing job passes the turn on); an idle key leaves nothing
 * behind (no map entry, an unlocked mutex, a semaphore that admits its limit at once); handles and
 * peeking (tryAcquire and isLocked read the turnstile, a second mutex dispose changes nothing, a
 * second slot release throws AssertionError and changes nothing); no throw on valid input (a
 * semaphore limit must be a positive integer); and the race's outcome (a non-Error rejection comes
 * back as `Error(String(x), { cause: x })`, and no listener, timer or unhandled rejection stays).
 *
 * The driver records every call it makes (arrive, end, abort, release again, tryAcquire,
 * isLocked) and every drain, and the models replay them. The lock turnstile is exact. The keyed
 * one cannot know how many microtasks pass between a job's end and the next call, which no doc
 * fixes, so until a drain that caller is eligible and an abort on it is a free choice: the check
 * takes the choice production made and holds the rest of the history to it, while the
 * cancelled-waiter law demands that no job is called with its signal aborted. Keys-don't-wait runs
 * each key again alone, its steps at the same moments. Histories are up to 24 operations on up to
 * 3 keys (with `__proto__`; mutex map keys include NaN, an object, 0 and -0), each followed by 0
 * to 6 microtasks or a drain; race histories set a promise state, a signal and a timeout on a fake
 * HostClock, and order the events. Constructed histories put the handoff abort at every offset
 * from 0 to 6, the #5309 barging step, the semaphore's inversion, stale releases, a re-entrant
 * call, 10,000 keys, each rejection value, an abort that nothing follows and a rejection after a
 * pre-aborted call into every campaign. The driver reads the private maps through one cast, and
 * counts unhandled rejections.
 *
 * Limits: a timeoutMs outside 0 to 2^31-1 is not generated. A semaphore waiter and a caller that
 * took a free slot may resume in either order: one release hands its slot to the waiter, a second
 * frees one that the caller takes. A nested call is not awaited (it deadlocks, as the docs say). A
 * cancelled waiter keeps its link until the job ahead of it ends. Mutex map keys compare as a Map
 * compares them, which is observed, not stated. Jobs resolve strings and reject with Errors or
 * strings; a rejection value whose String() throws is not generated.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  driveAlone,
  driveLimit,
  driveManyKeys,
  driveRace,
  driveTurns,
} from "./concurrencyTurnsDriver";
import {
  DRAIN,
  TURN,
  besides,
  callOrder,
  cancelledNeverStarts,
  entryHistory,
  eventsByRun,
  firstOf,
  handlesAndPeeking,
  LIMITS,
  RACE_STATES,
  REASONS,
  idleLeavesNothing,
  keyedHistory,
  linesOf,
  lockHistory,
  manyKeysHistory,
  oneAtATime,
  queueHistory,
  raceHistory,
  raceModel,
  raceOutcome,
  raceReach,
  resolveTurns,
  startedOutcome,
  turnHistory,
  turnModel,
  turnReach,
  valueOf,
  type EntryHistory,
  type EntryPlan,
  type IdleHistory,
  type IdlePlan,
  type Input,
  type JobKind,
  type ManyKeysHistory,
  type Primitive,
  type RaceHistory,
  type Step,
  type TimedStep,
  type TurnExpected,
  type TurnHistory,
  type TurnPlan,
} from "./concurrencyTurnsModel";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";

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
    turns(
      "queue",
      1,
      at(arrive()),
      at(arrive("ok"), 0),
      at(arrive("ok")),
      at(abort(1)),
      at(end(0))
    ),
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
  build: (): TurnHistory =>
    turns("mutexMap", 1, at(arrive("nested")), at(arrive("ok"), 0), at(end(0))),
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
  build: (): TurnHistory =>
    turns(primitive, 1, at(arrive()), at(arrive()), at(end(0), 0), at(arrive())),
});
const INVERSION = {
  name: "a semaphore of 2: two releases and an arrival in one step behind a waiter",
  enters: ["a free place beside a handoff", "two callers on one line"],
  build: (): TurnHistory =>
    turns(
      "semaphore",
      2,
      at(arrive()),
      at(arrive()),
      at(arrive()),
      at(end(0), 0),
      at(end(1), 0),
      at(arrive())
    ),
};
const STALE_RELEASE = (primitive: "mutex" | "semaphore") => ({
  name: `a stale ${primitive} release after the place moved on`,
  enters: ["stale release", "two callers on one line"],
  build: (): TurnHistory =>
    turns(
      primitive,
      1,
      at(arrive()),
      at(arrive()),
      at(end(0), 0),
      at(again(0)),
      at(again(0), 0),
      // A stale dispose that freed the lock shows here: isLocked false, a handle to a second
      // holder, or the lock handed to the waiter while call 1 still holds it.
      ...(primitive === "mutex" ? [at({ op: "peek" }, 0), at({ op: "try" })] : []),
      at(arrive()),
      at(again(0)),
      at(end(1))
    ),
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

/** A constructed history as one property sees it: entering only the states that property declares. */
const declaredOnly = <H>(
  states: readonly string[],
  histories: readonly { name: string; enters: readonly string[]; build: () => H }[]
) =>
  histories.map((history) => ({
    ...history,
    enters: history.enters.filter((state) => states.includes(state)),
  }));

// ---------------------------------------------------------------------------------------------
// Laws 1 to 7: the turnstile.
// ---------------------------------------------------------------------------------------------

const turnCheck =
  (
    law: (
      plan: TurnPlan,
      trace: readonly Observation[],
      expected: TurnExpected
    ) => Iterable<Verdict | undefined>
  ) =>
  (plan: TurnPlan, trace: readonly Observation[], expected: TurnExpected): Verdict =>
    firstOf(law(plan, trace, expected));
/** Moves a corrupted copy of one observation into a trace. */
const corrupting =
  (
    pick: (observation: Observation) => boolean,
    change: (value: Record<string, unknown>) => unknown
  ) =>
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
    measured: besides([
      "two callers on one line",
      "re-entrant call",
      "release and arrival in one step",
    ]),
    constructed: declaredOnly(
      ["two callers on one line", "re-entrant call", "release and arrival in one step"],
      [
        CANCELLED_BETWEEN,
        REENTRANT_MAP,
        UNCONDITIONAL_DELETE,
        BARGING("mutex"),
        BARGING("semaphore"),
        INVERSION,
      ]
    ),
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
    constructed: declaredOnly(
      [
        "release and arrival in one step",
        "a free place beside a handoff",
        "abort at handoff",
        "cancelled waiter between callers",
      ],
      [
        BARGING("mutex"),
        BARGING("semaphore"),
        INVERSION,
        HANDOFF_ABORTS[3],
        HANDOFF_ABORTS[4],
        CANCELLED_BETWEEN,
      ]
    ),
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
    constructed: declaredOnly(
      ["idle key before the end", "0 and -0 on one line", "abort at handoff"],
      [IDLE_KEY, MAP_KEY_VALUES, HANDOFF_ABORTS[3]]
    ),
  },
  resolve: resolveTurns,
  model: (plan) => linesOf(plan),
  reached: (plan, trace) =>
    turnReach(
      plan,
      trace.filter((observation) => (observation.value as { run?: string }).run === "together"),
      turnModel(
        plan,
        trace.filter((observation) => (observation.value as { run?: string }).run === "together")
      )
    ),
  driver: driveAlone,
  check: (plan, trace, lines) => {
    const law = "keys don't wait on each other";
    const runs = eventsByRun(plan, trace);
    return firstOf(
      lines.map((line) =>
        differs(
          "start",
          law,
          runs.get(`together ${line}`) ?? [],
          runs.get(`alone ${line}`) ?? [],
          `line ${line} beside the other keys did not match line ${line} alone`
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
    constructed: declaredOnly(
      [
        "abort at handoff",
        "pre-aborted call",
        "abort while running",
        "cancelled waiter between callers",
        "re-entrant call",
      ],
      [...HANDOFF_ABORTS, PRE_ABORTED, ABORT_WHILE_RUNNING, CANCELLED_BETWEEN, REENTRANT_CANCELLED]
    ),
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
    limits:
      "A job resolves a string, or rejects with an Error or a string; other values are not generated.",
  },
  histories: {
    arbitrary: keyedHistory,
    runs: 40,
    fixedSeeds: [1],
    states: ["a job that throws", "a non-Error rejection", "abort while running"],
    measured: besides(["a job that throws", "a non-Error rejection", "abort while running"]),
    constructed: declaredOnly(
      ["a job that throws", "a non-Error rejection", "abort while running"],
      [FAILING_JOBS("queue"), FAILING_JOBS("mutexMap"), ABORT_WHILE_RUNNING]
    ),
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

const MANY_KEYS = (many: ManyKeysHistory["many"]) => ({
  name: `10,000 keys of a ${many} that each run once`,
  enters: ["many keys"],
  build: (): IdleHistory => ({ many, keys: 10_000 }),
});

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
    arbitrary: fc.oneof(
      { arbitrary: turnHistory, weight: 9 },
      { arbitrary: manyKeysHistory, weight: 1 }
    ),
    runs: 40,
    fixedSeeds: [1],
    states: ["idle key before the end", "many keys", "stale release"],
    measured: [...besides(["idle key before the end", "stale release"])],
    constructed: declaredOnly(
      ["idle key before the end", "many keys", "stale release"],
      [IDLE_KEY, MANY_KEYS("queue"), MANY_KEYS("mutexMap"), STALE_RELEASE("semaphore"), INVERSION]
    ),
  },
  resolve: (history: IdleHistory): IdlePlan =>
    "many" in history ? history : resolveTurns(history),
  model: (plan, trace) => ("many" in plan ? undefined : turnModel(plan, trace)),
  reached: (plan, trace, expected) =>
    "many" in plan || expected === undefined ? ["many keys"] : turnReach(plan, trace, expected),
  driver: (plan, observe) =>
    "many" in plan ? driveManyKeys(plan, observe) : driveTurns(plan, observe),
  check: (plan, trace, expected) => {
    if ("many" in plan || expected === undefined) {
      const left = (
        trace.find((observation) => observation.checkpoint === "drain")?.value as
          | { left: number }
          | undefined
      )?.left;
      return (
        differs(
          "drain",
          "an idle key leaves nothing behind",
          left,
          0,
          "keys that ran once kept an entry"
        ) ?? pass
      );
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
  owns: [
    "src/node/utils/concurrency/asyncMutex.ts",
    "src/node/utils/concurrency/asyncSemaphore.ts",
  ],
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
    constructed: declaredOnly(
      ["stale release", "tryAcquire during a handoff"],
      [STALE_RELEASE("mutex"), STALE_RELEASE("semaphore"), TRY_DURING_HANDOFF]
    ),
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
          index === first
            ? { ...observation, value: { ...(observation.value as object), got: true } }
            : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Law 8: no throw on valid input, across every entry point, and the semaphore's limit.
// ---------------------------------------------------------------------------------------------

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
    constructed: declaredOnly(
      ["a valid limit", "an invalid limit"],
      [...LIMITS.map(LIMIT_OF), LIMIT_OF(1), LIMIT_OF(3)]
    ),
  },
  resolve: (history: EntryHistory): EntryPlan =>
    history.entry === "turns" ? { entry: "turns", turns: resolveTurns(history.turns) } : history,
  // A limit is valid when it is a whole number of at least 1.
  model: (plan) => (plan.entry === "limit" ? plan.limit >= 1 && plan.limit % 1 === 0 : true),
  reached: (plan, _trace, valid) =>
    plan.entry === "limit"
      ? [valid ? "a valid limit" : "an invalid limit"]
      : [plan.entry === "race" ? "a race" : "a turn history"],
  driver: (plan, observe) =>
    plan.entry === "turns"
      ? driveTurns(plan.turns, observe)
      : plan.entry === "race"
        ? driveRace(plan.race, observe)
        : driveLimit(plan.limit, observe),
  check: (plan, trace, valid) => {
    const law = "no throw on valid input";
    const thrown = trace.find((observation) => observation.checkpoint === "throw");
    if (thrown !== undefined)
      return violation(
        "throw",
        `an entry point threw ${(thrown.value as { threw: string }).threw}`,
        law
      );
    if (plan.entry !== "limit") return pass;
    const threw = (
      trace.find((observation) => observation.checkpoint === "construct")?.value as
        | { threw: string | null }
        | undefined
    )?.threw;
    if (valid)
      return threw === null
        ? pass
        : violation("construct", `limit ${plan.limit} threw ${threw}`, law);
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
    name: "an abort that wins over a pending promise and an armed timer",
    enters: ["an abort that nothing follows"],
    timeout: 5,
    events: [{ event: "abort", gap: 1 }],
  }),
  race({
    name: "a pre-aborted signal over a promise that rejects later",
    enters: ["a rejection after the race settled"],
    signal: "aborted",
    events: [{ event: "reject", gap: 1 }],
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
    constructed: declaredOnly([...RACE_STATES], RACES),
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
