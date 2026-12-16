// Tear property tests for RetryManager's run count and its agreement with the retry tables,
// ported from tests/oracles/retryClasses.oracle.ts ("bounded types stay bounded"). The limits are
// read from the tables' own functions (getConsecutiveAutoRetryLimit, isNonRetryable*): the run
// rule is the law's ("the first k start a retry and the next abandons; a deferred retry or a
// repeated report counts nothing, another type or a success starts the count over, and a restart
// after a used-up run starts none"); the k values themselves are checked in
// turnEngine/streamErrors.tear.test.ts.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  getConsecutiveAutoRetryLimit,
  isNonRetryableSendError,
  isNonRetryableStreamError,
  isProviderConfigFixableError,
  isStartupAbandonReason,
} from "@/common/utils/messages/retryEligibility";
import { calculateRetryDelay } from "@/common/utils/messages/retryState";
import { makeTestEffectRunner } from "./di/testEffectRunner";
import { RetryManager, type RetryStatusEvent } from "./retryManager";

// Every type a failure can reach RetryManager with, plus names that collide with Object's own.
const TYPE_NAMES = [
  "api",
  "request_too_large",
  "rate_limit",
  "server_error",
  "network",
  "unknown",
  "retry_failed",
  "stream_truncated",
  "runtime_start_failed",
  "empty_output",
  "authentication",
  "quota",
  "model_not_found",
  "context_exceeded",
  "context_budget_blocked",
  "aborted",
  "runtime_not_ready",
  "model_refusal",
  "agent_resolution",
  "reasoning_rejected",
  "session_tape_replay",
  "plugin_blocked",
  "request_rejected",
  "api_key_not_found",
  "oauth_not_connected",
  "provider_disabled",
  "provider_not_supported",
  "model_not_available",
  "invalid_model_string",
  "incompatible_workspace",
  "task_checkout_unsanitized",
  "context_budget_exceeded",
  "plan_review_feedback_edit_blocked",
  "constructor",
  "__proto__",
  "toString",
];
const typeName = gen.constantFrom(...TYPE_NAMES);
const neverRetried = (type: string) =>
  isNonRetryableStreamError({ type }) || isNonRetryableSendError({ type });
const FORCE_FLAG = "__MUX_FORCE_ALL_RETRYABLE";

function firstAnswer(type: string, retryAfterMs?: number): RetryStatusEvent[] {
  const events: RetryStatusEvent[] = [];
  const manager = new RetryManager(
    "w",
    () => Promise.resolve(),
    (event) => events.push(event)
  );
  try {
    manager.handleStreamFailure({ type, ...(retryAfterMs != null ? { retryAfterMs } : {}) });
  } finally {
    manager.dispose();
  }
  return events;
}

propTest(
  "RetryManager's first answer agrees with the retry tables",
  { seed: 1 },
  property(typeName, gen.option(gen.int({ min: 0, max: 400_000 })), (type, retryAfter) => {
    const events = firstAnswer(type, retryAfter ?? undefined);
    const limit = getConsecutiveAutoRetryLimit(type);
    const abandons = neverRetried(type) || limit === 0;
    expect(events.length, "one answer").toBe(1);
    if (abandons) {
      expect(events[0], "a never-retried type abandons, naming itself").toEqual({
        type: "auto-retry-abandoned",
        reason: type,
      });
    } else {
      expect(
        events[0],
        "a retried type schedules attempt 1 after calculateRetryDelay"
      ).toMatchObject({
        type: "auto-retry-scheduled",
        attempt: 1,
        delayMs: calculateRetryDelay(1, retryAfter ?? undefined),
      });
    }
    if (limit !== undefined)
      expect(Number.isInteger(limit) && limit >= 0, "a limit is a count").toBe(true);
    // A restart must not start a retry that a never-retried type or a bounded run forbids.
    if (neverRetried(type) || limit !== undefined)
      expect(isStartupAbandonReason(type), "startup honors the marker").toBe(true);
    // A config-fixable type is one the user must fix first: never retried.
    if (isProviderConfigFixableError(type))
      expect(neverRetried(type), "config-fixable is never retried").toBe(true);
  })
);

propTest(
  "the force-all-retryable debug flag makes every type retryable and unbounded",
  { seed: 1 },
  property(typeName, (type) => {
    const flags = globalThis as Record<string, unknown>;
    flags[FORCE_FLAG] = true;
    try {
      expect(neverRetried(type), "not never-retried").toBe(false);
      expect(getConsecutiveAutoRetryLimit(type), "no limit").toBeUndefined();
      expect(firstAnswer(type)[0]?.type, "scheduled").toBe("auto-retry-scheduled");
    } finally {
      delete flags[FORCE_FLAG];
    }
  })
);

// Runs: a sequence of reports, retries that fire, deferred retries, successes and restarts on one
// RetryManager on a test clock. "again" reports the type of the run in progress, so runs get long
// enough to reach their limits; a report while a retry still sleeps is a repeat of that failure.
const RUN_TYPES = [
  "api",
  "request_too_large",
  "rate_limit",
  "network",
  "quota",
  "model_not_found",
  "api_key_not_found",
  "unknown",
];
type Step =
  | { op: "fail"; type: string }
  | { op: "again" }
  | { op: "deferred" }
  | { op: "fire" }
  | { op: "success" }
  | { op: "restart" };
const step = gen.oneOf<Step>([
  typeName.map((type): Step => ({ op: "fail", type })),
  gen.constantFrom(...RUN_TYPES).map((type): Step => ({ op: "fail", type })),
  gen.constantFrom<Step>(
    { op: "again" },
    { op: "again" },
    { op: "again" },
    { op: "again" },
    { op: "again" },
    { op: "again" },
    { op: "fire" },
    { op: "fire" },
    { op: "fire" },
    { op: "fire" },
    { op: "fire" },
    { op: "fire" },
    { op: "deferred" },
    { op: "success" },
    { op: "restart" }
  ),
]);

propTest(
  "bounded types stay bounded: the first k of a run retry, the next abandons",
  { seed: 1 },
  property(gen.array(step, { minLength: 1, maxLength: 40 }), async (steps) => {
    const clock = makeTestEffectRunner();
    let events: RetryStatusEvent[] = [];
    let starts = 0;
    const fresh = () =>
      new RetryManager(
        "w",
        () => {
          starts++;
          return Promise.resolve();
        },
        (event) => events.push(event),
        clock.runner
      );
    let manager = fresh();
    // What the test sent: the run in progress and whether a retry still sleeps.
    const sent: { run: { type: string; count: number } | null; pending: boolean } = {
      run: null,
      pending: false,
    };
    const exhausted = (type: string) => {
      const k = getConsecutiveAutoRetryLimit(type);
      return k !== undefined && sent.run?.type === type && sent.run.count > k;
    };
    try {
      for (const s of steps) {
        events = [];
        starts = 0;
        if (s.op === "fire") {
          await clock.adjust(60_000);
          expect(starts, "a sleeping retry starts once when it fires").toBe(sent.pending ? 1 : 0);
          sent.pending = false;
        } else if (s.op === "success") {
          manager.handleStreamSuccess();
          sent.run = null;
          sent.pending = false;
          for (const t of RUN_TYPES)
            expect(manager.hasExhaustedRetryLimit(t), `a success resets ${t}`).toBe(false);
        } else if (s.op === "restart") {
          const type = sent.run?.type ?? "api";
          if (manager.hasExhaustedRetryLimit(type))
            expect(isStartupAbandonReason(type), "a restart honors a used-up run").toBe(true);
          manager.dispose();
          manager = fresh();
          sent.run = null;
          sent.pending = false;
        } else if (s.op === "deferred") {
          manager.handleStreamFailure({ type: "unknown", deferred: true });
          expect(events[0]?.type, "a deferred retry is retried and counts nothing").toBe(
            "auto-retry-scheduled"
          );
          sent.pending = true;
        } else {
          const type: string = s.op === "again" ? (sent.run?.type ?? "api") : s.type;
          manager.handleStreamFailure({ type });
          // A report while the retry still sleeps is another report of the same failed request.
          if (sent.run?.type !== type) sent.run = { type, count: 1 };
          else if (!sent.pending) sent.run = { type, count: sent.run.count + 1 };
          const k = getConsecutiveAutoRetryLimit(type);
          const abandons = neverRetried(type) || (k !== undefined && sent.run.count > k);
          expect(
            events[0]?.type,
            `${type} failure ${sent.run.count}: the first k retry, the next abandons`
          ).toBe(abandons ? "auto-retry-abandoned" : "auto-retry-scheduled");
          sent.pending = !abandons;
          for (const t of RUN_TYPES)
            expect(manager.hasExhaustedRetryLimit(t), `exhausted flag of ${t}`).toBe(exhausted(t));
        }
        expect(manager.isRetryPending, "pending matches what the test sent").toBe(sent.pending);
        // A deferred retry, a fire or a repeat counts nothing: every flag stays what the run says.
        for (const t of RUN_TYPES)
          expect(manager.hasExhaustedRetryLimit(t), `exhausted flag of ${t} after ${s.op}`).toBe(
            exhausted(t)
          );
      }
    } finally {
      manager.dispose();
      await clock.dispose();
    }
  })
    // The oracle's constructed runs: two request_too_large failures, the first reported twice, and
    // a restart; a deferred retry and a repeat inside a run of eleven api failures.
    .example([
      [
        { op: "fail", type: "request_too_large" },
        { op: "again" },
        { op: "fire" },
        { op: "again" },
        { op: "deferred" },
        { op: "fire" },
        { op: "restart" },
      ],
    ])
    .example([
      [
        ...Array.from({ length: 5 }, (): Step[] => [
          { op: "fail", type: "api" },
          { op: "fire" },
        ]).flat(),
        { op: "deferred" },
        { op: "fire" },
        { op: "again" },
        ...Array.from({ length: 6 }, (): Step[] => [{ op: "fire" }, { op: "again" }]).flat(),
        { op: "restart" },
      ],
    ])
);
