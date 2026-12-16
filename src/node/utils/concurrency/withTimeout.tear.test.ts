// Property test (tear pbt under bun test): raceWithAbortAndTimeout settles with the first of value,
// rejection, abort and timer to be observed, and an abort before the call wins outright. An abort
// or a timer is observed in the step that makes it, a promise's settlement a microtask after it
// settles (or after the call, for one that had settled already): a settlement and an abort in one
// step go to the abort. A rejection that is not an Error comes back as Error(String(x), { cause: x }),
// and no abort listener, armed timer or unhandled rejection stays behind.
// Authority: withTimeout.ts ("Observe its rejection even when cancellation won before we were
// called"; "an already-settled promise wins over a simultaneous timeout"), withTimeout.test.ts, and
// the decision by Thomas Kosiewski (2026-12-06, Q3 A: timeoutMs within 0 to 2^31-1; Q4 B: the
// wrapped rejection).
import { expect } from "bun:test";
import { getEventListeners } from "node:events";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { HostClock } from "@/node/utils/hostClock";
import { raceWithAbortAndTimeout } from "./withTimeout";

/** A gap of 0 to 3 microtasks, or TURN: a later turn of the event loop. */
const TURN = 4;
const MAX_TIMEOUT = 2 ** 31 - 1;
const REASONS: ReadonlyArray<{ error: boolean; make: () => unknown }> = [
  { error: true, make: () => new Error("boom") },
  { error: true, make: () => new TypeError("bad input") },
  { error: true, make: () => new DOMException("stopped", "AbortError") },
  { error: false, make: () => "boom" },
  { error: false, make: () => ({ code: "EPIPE" }) },
  { error: false, make: () => undefined },
  { error: false, make: () => null },
  { error: false, make: () => 0 },
  { error: false, make: () => Symbol("why") },
];
interface Event {
  event: "resolve" | "reject" | "abort" | "fire";
  gap: number;
}
interface Race {
  clock: "fake" | "default";
  before: "pending" | "resolved" | "rejected";
  reason: number;
  signal: "none" | "live" | "aborted";
  timeout: number | null;
  events: Event[];
}
type Outcome = { kind: "ok" | "timeout" | "aborted" | "pending" } | { kind: "rejected" };

/** The first event observed, by the rule above. */
function firstObserved(race: Race): Outcome {
  if (race.signal === "aborted") return { kind: "aborted" };
  let settled: { at: number; kind: "ok" | "rejected" } | undefined =
    race.before === "pending"
      ? undefined
      : { at: 0.5, kind: race.before === "resolved" ? "ok" : "rejected" };
  let tick = 0;
  for (const { event, gap } of race.events) {
    tick += gap === TURN ? 1000 : gap;
    if (settled !== undefined && settled.at < tick) return { kind: settled.kind };
    if (event === "abort" && race.signal === "live") return { kind: "aborted" };
    if (event === "fire" && race.clock === "fake" && race.timeout !== null)
      return { kind: "timeout" };
    if ((event === "resolve" || event === "reject") && settled === undefined) {
      settled = { at: tick + 0.5, kind: event === "resolve" ? "ok" : "rejected" };
    }
  }
  return settled !== undefined ? { kind: settled.kind } : { kind: "pending" };
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

const eventGen = gen.oneOf(
  gen.record({
    event: gen.constantFrom("resolve" as const, "reject" as const, "abort" as const),
    gap: gen.int({ min: 0, max: TURN }),
  }),
  // A timer fires in a turn of its own, never inside the step that armed it.
  gen.record({ event: gen.constant("fire" as const), gap: gen.constant(TURN) })
);
const timeoutGen = gen.oneOf(
  gen.constant(null),
  gen.constant(0),
  gen.int({ min: 1, max: MAX_TIMEOUT })
);
const raceBranches: Array<Gen<Race>> = [
  gen.record({
    clock: gen.constant("fake" as const),
    before: gen.constantFrom("pending" as const, "resolved" as const, "rejected" as const),
    reason: gen.int({ min: 0, max: REASONS.length - 1 }),
    signal: gen.constantFrom("none" as const, "live" as const, "aborted" as const),
    timeout: timeoutGen,
    events: gen.array(eventGen, { maxLength: 4 }),
  }),
  // The default clock arms a real timer, so these settle without one: the promise settled already.
  gen.record({
    clock: gen.constant("default" as const),
    before: gen.constantFrom("resolved" as const, "rejected" as const),
    reason: gen.int({ min: 0, max: REASONS.length - 1 }),
    signal: gen.constantFrom("none" as const, "live" as const, "aborted" as const),
    timeout: gen.int({ min: 0, max: MAX_TIMEOUT }),
    events: gen.array(
      eventGen.filter((e) => e.event !== "fire"),
      { maxLength: 3 }
    ),
  }),
];
const raceGen = gen.oneOf(raceBranches);

const race = (r: Partial<Race> & Pick<Race, "events">): Race => ({
  clock: "fake",
  before: "pending",
  reason: 0,
  signal: "live",
  timeout: 10,
  ...r,
});
/** The documented cases: precedence at one step, each rejection value, and a pre-aborted call. */
const CASES: Race[] = [
  race({
    events: [
      { event: "resolve", gap: 0 },
      { event: "abort", gap: 0 },
    ],
  }),
  race({
    events: [
      { event: "resolve", gap: 0 },
      { event: "abort", gap: 1 },
    ],
  }),
  race({ before: "resolved", timeout: 0, events: [{ event: "fire", gap: TURN }] }),
  race({ before: "rejected", signal: "aborted", reason: 3, events: [] }),
  race({ signal: "aborted", events: [{ event: "reject", gap: 1 }] }),
  race({ events: [{ event: "abort", gap: 0 }] }),
  race({
    events: [
      { event: "fire", gap: TURN },
      { event: "reject", gap: 1 },
    ],
  }),
  race({ signal: "none", timeout: null, events: [{ event: "fire", gap: TURN }] }),
  ...REASONS.map((_, reason) =>
    race({ reason, signal: "none", events: [{ event: "reject", gap: 2 }] })
  ),
  race({ clock: "default", before: "resolved", timeout: 0, events: [] }),
];

propTest(
  "the race settles with the first event observed and leaves nothing behind",
  { seed: 1, maxRuns: 200 },
  CASES.reduce(
    (prop, r) => prop.example([r]),
    property(raceGen, async (plan: Race, cx) => {
      const expected = firstObserved(plan);
      cx.collect(expected.kind);
      const saved = process.listeners("unhandledRejection");
      process.removeAllListeners("unhandledRejection");
      let unhandled = 0;
      const onUnhandled = () => {
        unhandled += 1;
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        let resolveWork!: (value: string) => void;
        let rejectWork!: (reason: unknown) => void;
        const work = new Promise<string>((resolve, reject) => {
          resolveWork = resolve;
          rejectWork = reject;
        });
        const reason = REASONS[plan.reason].make();
        if (plan.before === "resolved") resolveWork("value");
        if (plan.before === "rejected") rejectWork(reason);
        const controller = new AbortController();
        if (plan.signal === "aborted") controller.abort();
        const timers: Array<{
          ms: number;
          unref: boolean | null;
          fn: () => void;
          cancelled: boolean;
          fired: boolean;
        }> = [];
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
        const seen: { outcome: Outcome; rejection?: unknown } = { outcome: { kind: "pending" } };
        raceWithAbortAndTimeout(work, {
          ...(plan.signal === "none" ? {} : { signal: controller.signal }),
          ...(plan.timeout === null ? {} : { timeoutMs: plan.timeout }),
          ...(plan.clock === "fake" ? { clock } : {}),
        }).then(
          (raced) => {
            seen.outcome = { kind: raced.kind };
            if (raced.kind === "ok") expect(raced.value, "the race's value").toBe("value");
          },
          (error: unknown) => {
            seen.outcome = { kind: "rejected" };
            seen.rejection = error;
          }
        );
        const armsTimer =
          plan.clock === "fake" && plan.timeout !== null && plan.signal !== "aborted";
        expect(
          timers.map(({ ms, unref }) => ({ ms, unref })),
          "armed timers"
        ).toEqual(armsTimer ? [{ ms: plan.timeout ?? 0, unref: true }] : []);
        for (const { event, gap } of plan.events) {
          if (gap === TURN) await drain();
          else for (let tick = 0; tick < gap; tick += 1) await Promise.resolve();
          if (event === "resolve") resolveWork("value");
          else if (event === "reject") rejectWork(reason);
          else if (event === "abort") controller.abort();
          else
            for (const timer of timers.filter((t) => !t.cancelled && !t.fired)) {
              timer.fired = true;
              timer.fn();
            }
        }
        await drain();
        expect(seen.outcome, "the race's outcome").toEqual(expected);
        if (seen.outcome.kind === "rejected") {
          if (REASONS[plan.reason].error)
            expect(seen.rejection, "an Error rejects as itself").toBe(reason);
          else {
            expect(seen.rejection, "a non-Error rejection comes back as an Error").toBeInstanceOf(
              Error
            );
            expect((seen.rejection as Error).message, "its message").toBe(String(reason));
            expect(
              Object.is((seen.rejection as Error).cause, reason),
              "its cause is the value"
            ).toBe(true);
          }
        }
        if (seen.outcome.kind !== "pending") {
          expect(getEventListeners(controller.signal, "abort").length, "abort listeners left").toBe(
            0
          );
          expect(timers.filter((t) => !t.cancelled && !t.fired).length, "timers left armed").toBe(
            0
          );
        }
        await drain();
      } finally {
        process.off("unhandledRejection", onUnhandled);
        for (const listener of saved) process.on("unhandledRejection", listener);
      }
      expect(unhandled, "unhandled rejections").toBe(0);
    })
  )
);
