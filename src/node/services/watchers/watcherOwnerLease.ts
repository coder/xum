import {
  acquireCrossProcessLock,
  CrossProcessLockTimeoutError,
  inspectCrossProcessLock,
} from "@/node/utils/main/crossProcessLock";

/** One try for a Xum root's watcher owner lease: its release, or who holds it. */
export type WatcherOwnerLease = () => Promise<
  { release: () => Promise<void> } | { holder: string }
>;

/**
 * The lease that lets one Xum process of a root (the desktop app or `xum server`, which may
 * share one) run its durable watchers. Its holder is never taken over while it lives; a dead
 * holder's lease is taken by the next try.
 */
export function watcherOwnerLease(lockPath: string): WatcherOwnerLease {
  return async () => {
    try {
      const release = await acquireCrossProcessLock({
        lockPath,
        acquireTimeoutMs: 0,
        staleMs: 60_000,
        timeoutMessage: "Another Xum process runs this root's durable watchers.",
      });
      return { release };
    } catch (error) {
      if (!(error instanceof CrossProcessLockTimeoutError)) throw error;
      const state = await inspectCrossProcessLock(lockPath);
      return { holder: state.state === "held" ? state.holder : "an unknown holder" };
    }
  };
}

/** An arm or stop in a Xum process that does not hold its root's watcher owner lease. */
export class WatcherOwnerError extends Error {
  constructor(holder: string) {
    super(
      `Another Xum process on this Xum root runs its durable watchers, so this one cannot arm or stop them; their lease is held by ${holder}. Use that process, or quit it: this one takes over within 30 seconds.`
    );
    this.name = "WatcherOwnerError";
  }
}

/** An arm or stop that this Xum process refuses because it is shutting down its watchers. */
export class WatcherShutdownError extends Error {
  constructor() {
    super(
      "This Xum process is shutting down its durable watchers, so it cannot arm or stop one now. Try again once Xum is running."
    );
    this.name = "WatcherShutdownError";
  }
}
