/**
 * Flush-aware process exit shared by headless CLI entry points (xum run, xum workflow,
 * xum trust). Dependency-free so src/cli/index.ts can import it statically
 * without defeating its lazy-loading of heavy subcommand modules.
 *
 * Bun reports no backpressure on a piped stdout or stderr: write() returns false, yet
 * writableNeedDrain stays false and writableLength reads 0. An exit that trusted those
 * fields ran process.exit() at once and dropped everything past the pipe's first 64 KB,
 * so a `xum run --json` whose last events carried images lost its tail, run-complete
 * included, and Terminal-Bench voided the trial. Instead, each tracked stream counts its
 * writes until their callbacks run, and exit waits for that count to reach zero.
 */

interface WriteTracker {
  pending: number;
  idleWaiters: Array<() => void>;
}

const trackers = new WeakMap<NodeJS.WriteStream, WriteTracker>();

function track(stream: NodeJS.WriteStream): void {
  if (trackers.has(stream)) return;
  const tracker: WriteTracker = { pending: 0, idleWaiters: [] };
  trackers.set(stream, tracker);
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  stream.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    const encoding = typeof encodingOrCallback === "function" ? undefined : encodingOrCallback;
    tracker.pending += 1;
    return write(chunk, encoding, (error?: Error | null) => {
      tracker.pending -= 1;
      if (tracker.pending === 0) for (const waiter of tracker.idleWaiters.splice(0)) waiter();
      if (typeof done === "function") (done as (error?: Error | null) => void)(error);
    });
  }) as NodeJS.WriteStream["write"];
}

/** Counts stdout and stderr writes from here on; call it before the command writes output. */
export function trackStdioWrites(): void {
  track(process.stdout);
  track(process.stderr);
}

/** Resolves once every tracked write has been handed to the OS, or the stream errors or closes. */
function whenWritten(stream: NodeJS.WriteStream): Promise<void> {
  const tracker = trackers.get(stream);
  if (tracker == null || tracker.pending === 0) return Promise.resolve();
  return new Promise((resolve) => {
    tracker.idleWaiters.push(resolve);
    stream.once("error", () => resolve());
    stream.once("close", () => resolve());
  });
}

/**
 * Exits once stdout and stderr hold no unwritten output, or after timeoutMs: a broken pipe or
 * stuck backpressure must not keep a completed headless command alive.
 */
export function exitAfterStdoutFlush(exitCode: number, timeoutMs = 1000): void {
  let exited = false;
  const exit = () => {
    if (exited) return;
    exited = true;
    process.exit(exitCode);
  };
  // Ref'd on purpose: the pending writes alone may not keep the event loop alive.
  setTimeout(exit, timeoutMs);
  void Promise.all([whenWritten(process.stdout), whenWritten(process.stderr)]).then(exit);
}
