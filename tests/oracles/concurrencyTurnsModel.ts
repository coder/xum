/**
 * The model, grammar and checks of the turn-queue oracle (concurrencyTurns.oracle.ts): the turn
 * histories and the race histories, the plan, the turnstile and race models, the reach states and
 * the checks of laws 1 to 9. Nothing here imports production code; the driver
 * (concurrencyTurnsDriver.ts) runs the plans against it.
 */
import fc from "fast-check";
import { differs, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";

// ---------------------------------------------------------------------------------------------
// Turn histories: the queue, the mutex map, the mutex and the semaphore share one grammar.
// ---------------------------------------------------------------------------------------------

/** A gap of DRAIN lets every queued task run; a gap of 0 to 6 lets that many microtasks pass. */
export const DRAIN = 7;
export const MAX_STEPS = 24;
/** The queue's keys. `__proto__` is a key like any other. */
export const QUEUE_KEYS = ["a", "b", "__proto__"] as const;
/** The mutex map's keys: any value, compared as a `Map` compares keys (0 and -0 are one key). */
export const OBJECT_KEY = { name: "an object key" };
export const MAP_KEYS: readonly unknown[] = ["a", "__proto__", Number.NaN, 0, -0, OBJECT_KEY];

/** What a caller's job does once it is called (a lock holder: gated holds, ok releases at once). */
export type JobKind = "gated" | "ok" | "reject" | "reject-value" | "throw" | "nested";
export type Primitive = "queue" | "mutexMap" | "mutex" | "semaphore";
export type Step =
  | { op: "arrive"; key: number; job: JobKind; preAborted: boolean }
  | { op: "end"; call: number; reject: boolean }
  | { op: "abort"; call: number }
  | { op: "again"; call: number }
  | { op: "try" }
  | { op: "peek" };
export interface TimedStep {
  step: Step;
  gap: number;
}
export interface TurnHistory {
  primitive: Primitive;
  limit: number;
  steps: TimedStep[];
}

export const gapArb = fc.oneof(
  { arbitrary: fc.constant(0), weight: 3 },
  { arbitrary: fc.integer({ min: 1, max: DRAIN - 1 }), weight: 3 },
  { arbitrary: fc.constant(DRAIN), weight: 2 }
);
export const callRef = fc.nat({ max: MAX_STEPS - 1 });
// Key 0 takes half the arrivals, so most histories queue several callers on one key.
export const keyArb = (keys: number) =>
  keys === 1
    ? fc.constant(0)
    : fc.oneof(
        { arbitrary: fc.constant(0), weight: keys - 1 },
        { arbitrary: fc.integer({ min: 1, max: keys - 1 }), weight: keys - 1 }
      );
export const arriveArb = (
  keys: number,
  jobs: readonly JobKind[],
  preAborted: fc.Arbitrary<boolean>
) =>
  fc.record({
    op: fc.constant("arrive" as const),
    key: keyArb(keys),
    job: fc.constantFrom(...jobs),
    preAborted,
  });
export const endArb = fc.record({
  op: fc.constant("end" as const),
  call: callRef,
  reject: fc.boolean(),
});
export const abortArb = fc.record({ op: fc.constant("abort" as const), call: callRef });
export const againArb = fc.record({ op: fc.constant("again" as const), call: callRef });
export const tryArb = fc.record({ op: fc.constant("try" as const) });
export const peekArb = fc.record({ op: fc.constant("peek" as const) });

export const KEYED_JOBS: readonly JobKind[] = [
  "gated",
  "ok",
  "reject",
  "reject-value",
  "throw",
  "nested",
];
export const LOCK_JOBS: readonly JobKind[] = ["gated", "ok"];
export const rarely = fc.oneof(
  { arbitrary: fc.constant(false), weight: 9 },
  { arbitrary: fc.constant(true), weight: 1 }
);

export const queueStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(QUEUE_KEYS.length, KEYED_JOBS, rarely), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: abortArb, weight: 2 }
);
export const mutexMapStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(MAP_KEYS.length, KEYED_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 }
);
export const mutexStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(1, LOCK_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: againArb, weight: 1 },
  { arbitrary: tryArb, weight: 1 },
  { arbitrary: peekArb, weight: 1 }
);
export const semaphoreStep: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: arriveArb(1, LOCK_JOBS, fc.constant(false)), weight: 4 },
  { arbitrary: endArb, weight: 3 },
  { arbitrary: againArb, weight: 1 }
);

export const historyOf = (
  primitive: Primitive,
  limit: fc.Arbitrary<number>,
  step: fc.Arbitrary<Step>
): fc.Arbitrary<TurnHistory> =>
  fc.record({
    primitive: fc.constant(primitive),
    limit,
    steps: fc.array(fc.record({ step, gap: gapArb }), { minLength: 1, maxLength: MAX_STEPS }),
  });
export const queueHistory = historyOf("queue", fc.constant(1), queueStep);
export const mutexMapHistory = historyOf("mutexMap", fc.constant(1), mutexMapStep);
export const mutexHistory = historyOf("mutex", fc.constant(1), mutexStep);
export const semaphoreHistory = historyOf(
  "semaphore",
  fc.integer({ min: 1, max: 3 }),
  semaphoreStep
);
export const keyedHistory = fc.oneof(queueHistory, mutexMapHistory);
export const lockHistory = fc.oneof(mutexHistory, semaphoreHistory);
export const turnHistory = fc.oneof(queueHistory, mutexMapHistory, mutexHistory, semaphoreHistory);

// ---------------------------------------------------------------------------------------------
// The plan: every caller gets an id in arrival order, and a nested job's inner call an id after
// them. A step that names a call names one that arrived before it.
// ---------------------------------------------------------------------------------------------

export interface CallSpec {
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
export type PlanStep =
  | { op: "arrive" | "end" | "abort" | "again" | "try"; call: number; reject: boolean; gap: number }
  | { op: "peek" | "pause"; gap: number };
export interface TurnPlan {
  primitive: Primitive;
  capacity: number;
  calls: CallSpec[];
  steps: PlanStep[];
}

export const sameValueZero = (left: unknown, right: unknown): boolean =>
  left === right || (Number.isNaN(left) && Number.isNaN(right));
/** A mutex-map key joins the line of the first key a `Map` treats as the same. */
export const mapLine = (key: number): number =>
  MAP_KEYS.findIndex((other) => sameValueZero(other, MAP_KEYS[key]));
export const isKeyed = (primitive: Primitive): boolean =>
  primitive === "queue" || primitive === "mutexMap";

export function resolveTurns(history: TurnHistory): TurnPlan {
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
    const { key, line } = calls[outer];
    calls[outer].inner = calls.length;
    calls.push({ key, line, job: "ok", preAborted: false, signal: outer });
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

export type Observe = (checkpoint: string, value: unknown) => void;
export type Input =
  | { input: "arrive" | "abort" | "again" | "try"; call: number }
  | { input: "end"; call: number; reject: boolean }
  | { input: "peek" };
/** What a call settled with: its job's value, its job's failure (and whether it is the same value), or null. */
export type Settled = { value: string } | { cancelled: true } | { failed: string; same: boolean };

export const describeFailure = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);
export const valueOf = (call: number): string => `v${call}`;
/** A job's own failure: an Error, or for "reject-value" a value that is not one. */
export const failureOf = (job: JobKind, call: number): unknown =>
  job === "reject-value" ? `r${call}` : new Error(`e${call}`);
export const gatedJob = (job: JobKind): boolean => job === "gated" || job === "nested";
export const lineOfStep = (plan: TurnPlan, step: PlanStep): number | undefined =>
  "call" in step ? plan.calls[step.call].line : undefined;

// ---------------------------------------------------------------------------------------------
// The turnstile. Each line has a capacity (1, or the semaphore's limit). A caller takes a free
// place when nobody waits, or joins the end of the line. When a holder leaves, the first waiter
// takes its place at that moment (the handoff). A cancelled waiter leaves the line and never
// holds. The model reads only the driver's inputs and the positions of its drains.
// ---------------------------------------------------------------------------------------------

export const inputsOf = (trace: readonly Observation[]) =>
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
export interface LockModel {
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
export function lockModel(plan: TurnPlan, trace: readonly Observation[]): LockModel {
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

export type Status = "waiting" | "eligible" | "running" | "done" | "cancelled";
export interface Drained {
  started: number[];
  settled: number[];
  busy: number[];
}
/** One member of the keyed turnstile's allowed set. */
export interface KeyedWorld {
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
export function keyedWorld(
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

export interface Started {
  call: number;
  at: number;
  aborted: boolean;
  running: number;
}
export interface Seen {
  starts: Started[];
  started: Set<number>;
  settles: Map<number, { at: number; outcome: Settled }>;
  drains: { at: number; entries: number[] }[];
  throws: { call: number; threw: string }[];
  tries: boolean[];
  peeks: boolean[];
  agains: (string | null)[];
}
export function seenIn(trace: readonly Observation[]): Seen {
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
export const startedBefore = (seen: Seen, at: number): number[] =>
  seen.starts
    .filter((start) => start.at < at)
    .map((start) => start.call)
    .sort((left, right) => left - right);
/** A lock's holders before trace position `at`: resumed, and not released yet. */
export function holdersBefore(trace: readonly Observation[], at: number): number[] {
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
export type TurnExpected =
  | { kind: "keyed"; world: (calledFirst: (call: number) => boolean) => KeyedWorld }
  | { kind: "lock"; model: LockModel };
export const turnModel = (plan: TurnPlan, trace: readonly Observation[]): TurnExpected =>
  isKeyed(plan.primitive)
    ? { kind: "keyed", world: (calledFirst) => keyedWorld(plan, trace, calledFirst) }
    : { kind: "lock", model: lockModel(plan, trace) };
/** The member of the allowed set that production chose: each raced call started or it did not. */
export const worldOf = (expected: TurnExpected & { kind: "keyed" }, seen: Seen) =>
  expected.world((call) => seen.started.has(call));
export const firstOf = (verdicts: Iterable<Verdict | undefined>): Verdict => {
  for (const verdict of verdicts)
    if (verdict !== undefined && verdict.kind !== "pass") return verdict;
  return pass;
};

export function* oneAtATime(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "one at a time";
  if (expected.kind === "keyed") {
    for (const start of seenIn(trace).starts)
      if (start.running > 1)
        yield violation(
          "start",
          `call ${start.call} started while another job of its key ran`,
          law
        );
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
      yield violation(
        "start",
        `${holding.size} callers held a lock of ${plan.capacity} places`,
        law
      );
  }
}

export function* callOrder(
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

export function* cancelledNeverStarts(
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
      yield violation(
        "start",
        `call ${start.call} passed the job ahead of a cancelled waiter`,
        law
      );
  }
}

export function* startedOutcome(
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
        yield violation(
          "drain",
          `call ${call}'s job ended, but the call had not settled by drain ${index}`,
          law
        );
  }
}

export function* idleLeavesNothing(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "an idle key leaves nothing behind";
  const seen = seenIn(trace);
  if (expected.kind === "keyed") {
    const world = worldOf(expected, seen);
    for (const [index, drained] of world.drains.entries()) {
      const left = (seen.drains[index]?.entries ?? []).filter(
        (line) => !drained.busy.includes(line)
      );
      if (left.length > 0)
        yield violation(
          "drain",
          `at drain ${index}, idle lines ${left.join(", ")} kept an entry`,
          law
        );
    }
    return;
  }
  // The idle probe comes after the last caller released and a drain.
  const probe = plan.calls.length;
  if (plan.primitive === "mutex") {
    if (seen.peeks.at(-1) !== false) yield violation("peek", "the idle mutex read as locked", law);
    if (seen.tries.at(-1) !== true)
      yield violation("try", "tryAcquire failed on the idle mutex", law);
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

export function* handlesAndPeeking(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): Generator<Verdict | undefined> {
  const law = "handles and peeking";
  if (expected.kind !== "lock") return;
  const seen = seenIn(trace);
  const model = expected.model;
  yield differs(
    "try",
    law,
    seen.tries,
    model.tries,
    "tryAcquire did not take exactly the free lock"
  );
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

export const linesOf = (plan: TurnPlan): number[] =>
  [...new Set(plan.calls.map((call) => call.line))].sort((left, right) => left - right);

/** Each line's starts and settles, with the number of drains before each, per run. */
export function eventsByRun(plan: TurnPlan, trace: readonly Observation[]): Map<string, unknown[]> {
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
export const TURN = 4;
/** What a promise rejects with: Errors pass through as themselves, other values are wrapped. */
export const REASONS: readonly { name: string; error: boolean; make: () => unknown }[] = [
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
export type RaceEvent =
  | { event: "resolve" | "reject" | "abort"; gap: number }
  | { event: "fire"; gap: number };
export interface RaceHistory {
  clock: "fake" | "default";
  /** The promise before the call: pending, or already settled. */
  before: "pending" | "resolved" | "rejected";
  reason: number;
  signal: "none" | "live" | "aborted";
  /** timeoutMs, or null for none. A timeout outside 0 to 2^31-1 is not generated. */
  timeout: number | null;
  events: RaceEvent[];
}
export const MAX_TIMEOUT = 2 ** 31 - 1;
export const timeoutArb = fc.oneof(
  fc.constant(null),
  fc.constant(0),
  fc.integer({ min: 1, max: MAX_TIMEOUT })
);
export const raceEventArb: fc.Arbitrary<RaceEvent> = fc.oneof(
  fc.record({
    event: fc.constantFrom("resolve" as const, "reject" as const, "abort" as const),
    gap: fc.integer({ min: 0, max: TURN }),
  }),
  // A timer fires in a turn of its own, never inside the step that armed it.
  fc.record({ event: fc.constant("fire" as const), gap: fc.constant(TURN) })
);
export const reasonArb = fc.nat({ max: REASONS.length - 1 });
export const fakeClockRace: fc.Arbitrary<RaceHistory> = fc.record({
  clock: fc.constant("fake" as const),
  before: fc.constantFrom("pending" as const, "resolved" as const, "rejected" as const),
  reason: reasonArb,
  signal: fc.constantFrom("none" as const, "live" as const, "aborted" as const),
  timeout: timeoutArb,
  events: fc.array(raceEventArb, { maxLength: 4 }),
});
// The default clock arms a real timer, so its histories settle without waiting for one: the
// promise has settled already, or the signal had aborted.
export const defaultClockRace: fc.Arbitrary<RaceHistory> = fc.record({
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
export const raceHistory = fc.oneof(
  { arbitrary: fakeClockRace, weight: 4 },
  { arbitrary: defaultClockRace, weight: 1 }
);

export type RaceOutcome =
  | { kind: "ok"; value: unknown }
  | { kind: "timeout" | "aborted" | "pending" }
  | { kind: "rejected"; same: boolean; message: string | null; cause: "same" | "other" | "none" };

/**
 * The race's model: the first event observed wins, and an abort before the call wins outright.
 * An abort or a timer is observed in the step that makes it; a promise's settlement half a
 * microtask after it settles (or after the call, for a promise that had settled already), so a
 * settlement and an abort in one step go to the abort, and an abort a microtask later loses.
 */
export const OK: RaceOutcome = { kind: "ok", value: "value" };
export function raceModel(plan: RaceHistory): RaceOutcome {
  if (plan.signal === "aborted") return { kind: "aborted" };
  const reason = REASONS[plan.reason];
  const rejected = (): RaceOutcome =>
    reason.error
      ? { kind: "rejected", same: true, message: null, cause: "none" }
      : { kind: "rejected", same: false, message: String(reason.make()), cause: "same" };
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

export function* raceOutcome(
  plan: RaceHistory,
  trace: readonly Observation[],
  outcome: RaceOutcome
): Generator<Verdict | undefined> {
  const law = "the race's outcome";
  const read = (checkpoint: string) =>
    trace.find((observation) => observation.checkpoint === checkpoint)?.value;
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

export const TURN_STATES = [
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
export type TurnState = (typeof TURN_STATES)[number];
export const besides = (states: readonly string[]): string[] =>
  TURN_STATES.filter((state) => !states.includes(state));

export function turnReach(
  plan: TurnPlan,
  trace: readonly Observation[],
  expected: TurnExpected
): TurnState[] {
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
      if (input?.input === "again" && handedBy.get(input.call) === true)
        reached.add("stale release");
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
        if (
          input?.input === "arrive" &&
          granted < at &&
          at < resumed &&
          model.grantedAt.get(input.call) === at
        )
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
    if ([...arrived].some((line) => !drained.busy.includes(line)))
      reached.add("idle key before the end");
  });
  const mapKeys = new Set(plan.calls.map((call) => call.key));
  if (plan.primitive === "mutexMap" && mapKeys.has(3) && mapKeys.has(4))
    reached.add("0 and -0 on one line");
  return [...reached];
}

// ---------------------------------------------------------------------------------------------
// Law 6's many-key histories and law 8's entry histories.
// ---------------------------------------------------------------------------------------------

/** Many keys that each run once: every one of them must leave the map. */
export interface ManyKeysHistory {
  many: "queue" | "mutexMap";
  keys: number;
}
export const manyKeysHistory: fc.Arbitrary<ManyKeysHistory> = fc.record({
  many: fc.constantFrom("queue" as const, "mutexMap" as const),
  keys: fc.integer({ min: 1, max: 10_000 }),
});
export type IdleHistory = TurnHistory | ManyKeysHistory;
export type IdlePlan = TurnPlan | ManyKeysHistory;
export type EntryHistory =
  | { entry: "turns"; turns: TurnHistory }
  | { entry: "race"; race: RaceHistory }
  | { entry: "limit"; limit: number };
export type EntryPlan =
  | { entry: "turns"; turns: TurnPlan }
  | { entry: "race"; race: RaceHistory }
  | { entry: "limit"; limit: number };
export const LIMITS = [
  0,
  -0,
  -1,
  0.5,
  1.5,
  2 ** 31,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_VALUE,
  Number.NaN,
];
export const entryHistory: fc.Arbitrary<EntryHistory> = fc.oneof(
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
export const RACE_STATES = [
  "settle and abort in one step",
  "an already-settled promise and a zero timeout",
  "a non-Error rejection",
  "a rejection after the race settled",
  "the default clock",
  "a timeout",
  "an abort that nothing follows",
] as const;
export function raceReach(plan: RaceHistory): string[] {
  const reached = new Set<string>();
  const outcome = raceModel(plan);
  plan.events.forEach((event, index) => {
    const next = plan.events[index + 1];
    if (
      (event.event === "resolve" || event.event === "reject") &&
      next?.event === "abort" &&
      next.gap === 0
    )
      reached.add("settle and abort in one step");
  });
  if (plan.before === "resolved" && plan.timeout === 0)
    reached.add("an already-settled promise and a zero timeout");
  if (outcome.kind === "rejected" && !REASONS[plan.reason].error)
    reached.add("a non-Error rejection");
  if (
    outcome.kind !== "rejected" &&
    (plan.before === "rejected" || plan.events.some((event) => event.event === "reject"))
  )
    reached.add("a rejection after the race settled");
  if (plan.clock === "default") reached.add("the default clock");
  if (outcome.kind === "timeout") reached.add("a timeout");
  // Only the abort's own cleanup can then remove the listener and cancel the timer: no later
  // settlement or timer runs the cleanup a second time.
  if (
    outcome.kind === "aborted" &&
    plan.signal === "live" &&
    plan.before === "pending" &&
    plan.events.every((event) => event.event === "abort")
  )
    reached.add("an abort that nothing follows");
  return [...reached];
}
