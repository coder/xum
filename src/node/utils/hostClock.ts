/**
 * `HostClock` — the wall clock and timers of agent-loop code (phase 3 of the
 * agent-loop host refactor).
 *
 * Loop code reads time and arms timers only through this interface, so a test
 * can run the loop on Effect's `TestClock` (see `di/hostClockLive.ts`) while
 * production keeps the exact `Date.now()` / `setTimeout()` behavior of today.
 * The interface lives in `src/node/utils` so plain helpers such as
 * `raceWithAbortAndTimeout` can take it without importing the DI graph.
 */
import { MAX_TIMER_DELAY_MS } from "@/constants/timers";

export interface HostClock {
  /** Wall time in ms since the epoch. `Date.now()` in production. */
  nowMs(): number;
  /**
   * `setTimeout(fn, ms)` in production; returns the cancel (`clearTimeout`).
   * `fn` never runs before `setTimer` returns. `unref` is honored only by
   * real timers.
   */
  setTimer(fn: () => void, ms: number, options?: { unref?: boolean }): () => void;
}

/**
 * Today's behavior, verbatim. It reads the globals at each call, not at
 * import, so tests that still fake timers or patch `Date.now` keep working
 * while their production code moves onto `HostClock`.
 */
export const nodeClock: HostClock = {
  nowMs: () => Date.now(),
  setTimer: (fn, ms, options) => {
    const timer = setTimeout(fn, ms);
    if (options?.unref === true) {
      timer.unref?.();
    }
    return () => clearTimeout(timer);
  },
};

/**
 * The holder's clock, or `nodeClock` when it has none (tool configs and
 * options that tests build by hand leave the clock out).
 */
export function clockOf(holder: { readonly clock?: HostClock } | undefined): HostClock {
  return holder?.clock ?? nodeClock;
}

/**
 * The clock with bounded timers: Node fires a timer longer than MAX_TIMER_DELAY_MS at once, so
 * a longer one waits in steps of at most that, each measured on the clock's own time.
 */
export function boundedTimers(clock: HostClock): HostClock {
  return {
    nowMs: () => clock.nowMs(),
    setTimer: (fn, ms, options) => {
      if (!(ms > MAX_TIMER_DELAY_MS)) return clock.setTimer(fn, ms, options);
      const deadline = clock.nowMs() + ms;
      let cancel: () => void;
      const step = () => {
        const remaining = Math.max(0, deadline - clock.nowMs());
        cancel =
          remaining > MAX_TIMER_DELAY_MS
            ? clock.setTimer(step, MAX_TIMER_DELAY_MS, options)
            : clock.setTimer(fn, remaining, options);
      };
      step();
      return () => cancel();
    },
  };
}
