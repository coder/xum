import { nodeClock, type HostClock } from "@/node/utils/hostClock";

export type AbortAndTimeoutResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "timeout" }
  | { kind: "aborted" };

/** What the race settles with inside: a rejection waits to be converted until it has won. */
type RaceEvent<T> = AbortAndTimeoutResult<T> | { kind: "rejected"; error: unknown };

export async function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  // clock: agent-loop callers pass their HostClock so tests can drive the
  // timeout on a TestClock; every other caller keeps nodeClock (setTimeout).
  options: { signal?: AbortSignal; timeoutMs?: number; clock?: HostClock }
): Promise<AbortAndTimeoutResult<T>> {
  const outcome = await new Promise<RaceEvent<T>>((resolve) => {
    let cancelTimer: (() => void) | undefined;
    // A promise settles once, so the first event wins. Only the promise can still call this
    // after that, and its cleanup again removes a removed listener and cancels a cancelled
    // timer, which change nothing.
    const finish = (result: RaceEvent<T>) => {
      cancelTimer?.();
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ kind: "aborted" });

    // The caller has already started this work. Observe its rejection even when
    // cancellation won before we were called, so late failures cannot go unhandled.
    promise.then(
      (value) => finish({ kind: "ok", value }),
      (error: unknown) => finish({ kind: "rejected", error })
    );
    if (options.signal?.aborted) {
      finish({ kind: "aborted" });
      return;
    }
    options.signal?.addEventListener("abort", onAbort);
    // Register settlement before arming the timer so an already-settled
    // promise wins over a simultaneous timeout.
    if (options.timeoutMs != null) {
      cancelTimer = (options.clock ?? nodeClock).setTimer(
        () => finish({ kind: "timeout" }),
        options.timeoutMs,
        { unref: true }
      );
    }
  });
  if (outcome.kind !== "rejected") return outcome;
  const { error } = outcome;
  throw error instanceof Error ? error : new Error(String(error), { cause: error });
}
