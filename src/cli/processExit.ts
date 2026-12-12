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

/** The part of a writable stream that write tracking touches. */
export type TrackedStream = Pick<NodeJS.WritableStream, "write" | "once">;

type WriteCallback = (error?: Error | null) => void;
type RawWrite = (chunk: unknown, encoding: unknown, callback: WriteCallback) => boolean;

interface WriteTracker {
  pending: number;
  idleWaiters: Array<() => void>;
}

const trackers = new WeakMap<TrackedStream, WriteTracker>();

/** Returns a function that ends one counted write; later calls do nothing. */
function settlerFor(tracker: WriteTracker): () => void {
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    tracker.pending -= 1;
    if (tracker.pending === 0) for (const waiter of tracker.idleWaiters.splice(0)) waiter();
  };
}

/** write(chunk, callback) and write(chunk, encoding, callback) are both valid call shapes. */
function splitWriteArgs(
  encodingOrCallback: unknown,
  callback: unknown
): [encoding: unknown, done: WriteCallback | undefined] {
  if (typeof encodingOrCallback === "function") {
    return [undefined, encodingOrCallback as WriteCallback];
  }
  return [
    encodingOrCallback,
    typeof callback === "function" ? (callback as WriteCallback) : undefined,
  ];
}

function countedWrite(tracker: WriteTracker, write: RawWrite) {
  return (chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
    const [encoding, done] = splitWriteArgs(encodingOrCallback, callback);
    tracker.pending += 1;
    const settle = settlerFor(tracker);
    // A write that throws never calls back, so it must not stay pending and hold the exit.
    try {
      return write(chunk, encoding, (error?: Error | null) => {
        settle();
        done?.(error);
      });
    } catch (error) {
      settle();
      throw error;
    }
  };
}

/** Counts a stream's writes from here on, until their callbacks run. Idempotent per stream. */
export function trackWrites(stream: TrackedStream): void {
  if (trackers.has(stream)) return;
  const tracker: WriteTracker = { pending: 0, idleWaiters: [] };
  trackers.set(stream, tracker);
  stream.write = countedWrite(
    tracker,
    stream.write.bind(stream) as RawWrite
  ) as TrackedStream["write"];
}

/**
 * The status a shell reports for a process that SIGPIPE ended (128 + 13), as `yes | head` does.
 * Node ignores SIGPIPE, so a write to a pipe whose reader is gone fails with EPIPE instead.
 */
const CLOSED_READER_EXIT_CODE = 141;

function isEpipeError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

/**
 * Counts stdout and stderr writes from here on; call it before the command writes output. Once
 * stdout's reader is gone (`xum run --json | head`), no output can reach anyone, so the process
 * ends at once and quietly, as a SIGPIPE would end it, instead of crashing on the EPIPE.
 */
export function trackStdioWrites(): void {
  trackWrites(process.stdout);
  trackWrites(process.stderr);
  process.stdout.on("error", (error) => {
    if (!isEpipeError(error)) throw error;
    process.exit(CLOSED_READER_EXIT_CODE);
  });
}

/** Resolves once every tracked write has been handed to the OS, or the stream errors or closes. */
export function whenWritten(stream: TrackedStream): Promise<void> {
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
