// Tear property test for calculateRetryDelay, ported from tests/oracles/retryClasses.oracle.ts
// ("a retry delay needs usable inputs"): the calculateBackoffDelay and calculateRetryDelay
// docstrings say the delay is the backoff (1 s doubling, capped at 60 s), or a longer Retry-After
// bounded by MAX_RETRY_AFTER_DELAY_MS, and that unusable inputs are refused.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  calculateBackoffDelay,
  calculateRetryDelay,
  MAX_RETRY_AFTER_DELAY_MS,
} from "@/common/utils/messages/retryState";

const badRetryAfter = gen.constantFrom(
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -1,
  -0.5
);
const usableRetryAfter = gen.option(
  gen.oneOf(gen.int({ min: 0, max: 700_000 }), gen.constantFrom(0, 0.5, MAX_RETRY_AFTER_DELAY_MS))
);

propTest(
  "calculateRetryDelay: the backoff or a longer bounded Retry-After, and it refuses unusable inputs",
  { seed: 1 },
  property(
    gen.int({ min: 0, max: 12 }),
    usableRetryAfter,
    badRetryAfter,
    gen.constantFrom(-1, 0.5, Number.NaN),
    (attempt, retryAfter, bad, badAttempt) => {
      const backoff = calculateBackoffDelay(attempt);
      const delay = calculateRetryDelay(attempt, retryAfter ?? undefined);
      expect(Number.isFinite(delay), "finite").toBe(true);
      expect(backoff, "backoff doubles from 1 s and caps at 60 s").toBe(
        Math.min(1000 * 2 ** attempt, 60_000)
      );
      if (retryAfter == null) expect(delay, "no Retry-After: the backoff").toBe(backoff);
      else
        expect(delay, "the longer of the backoff and the bounded Retry-After").toBe(
          Math.max(backoff, Math.min(retryAfter, MAX_RETRY_AFTER_DELAY_MS))
        );
      expect(() => calculateRetryDelay(attempt, bad), "an unusable Retry-After throws").toThrow();
      expect(
        () => calculateRetryDelay(badAttempt, retryAfter ?? undefined),
        "an unusable attempt throws"
      ).toThrow();
    }
  )
);
