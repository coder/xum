/**
 * Shared exec-backed file I/O for runtimes whose file operations run shell
 * commands (RemoteRuntime and DevcontainerRuntime's in-container fallback).
 * Callers own command construction and path canonicalization via the
 * startExec factory; these helpers own the streaming, abort, and error
 * plumbing so all exec-backed runtimes behave identically.
 */

import type { ExecStream, FileStat } from "./Runtime";
import { RuntimeError, isRuntimeRetryableTransportError } from "./Runtime";
import { getErrorMessage } from "@/common/utils/errors";
import { READ_RETRY_TIMEOUT_SECS } from "@/constants/runtimeReads";
import { log } from "@/node/services/log";
import { streamToString } from "./streamUtils";

/** Starts the exec for one file operation; must honor the given signal. */
type StartExec = (abortSignal: AbortSignal) => Promise<ExecStream>;

/**
 * Starts one attempt of an idempotent read (`attempt` 0, then 1 for the single
 * retry). Pass `readAttemptTimeoutSecs(attempt, …)` as the exec timeout, and
 * read only a regular file on the retry (`buildRegularFileReadCommand`): the
 * failed attempt may already have consumed a FIFO's or device's data, so
 * re-reading one is not replay-safe.
 */
type StartReadExec = (abortSignal: AbortSignal, attempt: number) => Promise<ExecStream>;

/** Exec timeout for a read attempt: the caller's own on the first, the short bound on the retry. */
export function readAttemptTimeoutSecs(attempt: number, firstAttemptSecs: number): number {
  return attempt === 0 ? firstAttemptSecs : Math.min(firstAttemptSecs, READ_RETRY_TIMEOUT_SECS);
}

/**
 * Whether a failed read attempt gets its one retry: only a transport failure
 * (one blip: connection reset, channel refused under MaxSessions, a pool
 * refusal) and only when the caller has not aborted — an abort can surface as
 * a transport error too. Permission errors, missing files and permanent SSH
 * failures (rejected credentials, host key; #5034) never retry.
 */
function shouldRetryRead(error: unknown, abortSignal: AbortSignal | undefined): boolean {
  return abortSignal?.aborted !== true && isRuntimeRetryableTransportError(error);
}

/**
 * Runs the one retry. When it fails too, the FIRST failure is what callers
 * see, so a retry never turns a retryable transport error into something
 * else (for example "not a regular file" for a FIFO, which the retry refuses
 * to re-read): the result is never worse than without the retry.
 */
async function retryOrRethrow<T>(
  firstError: unknown,
  what: string,
  retry: () => Promise<T>
): Promise<T> {
  log.debug(`Retrying ${what} after a transport failure`, firstError);
  try {
    return await retry();
  } catch (retryError) {
    log.debug(`Retry of ${what} failed too`, retryError);
    throw firstError;
  }
}

/**
 * Whether a non-zero exit is the transport's own failure (e.g. OpenSSH exit
 * 255) rather than the command's. Such failures become RuntimeError
 * "network" so callers never read an unreachable host as a missing file.
 */
export type ClassifyTransportExit = (exitCode: number, stderr: string) => boolean;

/**
 * A failed exec-backed read or stat: transport first (host unreachable), then
 * positively identified absence, then everything else (permission denied, I/O
 * errors), which callers must not read as a missing file (#4827).
 *
 * Absence needs the tool's OWN diagnostic line (`cat: …`/`stat: …`, pinned to
 * English by LC_ALL=C): OpenSSH can print `Warning: Identity file … not
 * accessible: No such file or directory` on a connection that still works, so
 * a bare substring match would turn a permission error into "missing".
 * uutils coreutils (the default since Ubuntu 25.10) ends the line with the
 * errno, e.g. `… No such file or directory (os error 2)`.
 */
function nonZeroExitError(
  message: string,
  exitCode: number,
  stderr: string,
  classifyExit: ClassifyTransportExit | undefined
): RuntimeError {
  if (classifyExit?.(exitCode, stderr) === true) {
    return new RuntimeError(message, "network");
  }
  const absence =
    /^(?:cat|stat): [^\n]*(No such file or directory|Not a directory)(?: \(os error \d+\))?$/m.exec(
      stderr
    );
  if (absence == null) {
    return new RuntimeError(message, "file_io");
  }
  const code = absence[1] === "Not a directory" ? "ENOTDIR" : "ENOENT";
  return new RuntimeError(message, "file_io", Object.assign(new Error(absence[0]), { code }));
}

/** `cat` with its diagnostics pinned to English, so absence stays recognizable. */
export const CAT_VIA_EXEC_COMMAND = "LC_ALL=C cat";

/**
 * Shell command for ReadFileOptions.requireRegularFile on exec-backed runtimes.
 * `quotedPath` must already be shell-safe (quoteForRemote / an env-var reference).
 *
 * Acquire the descriptor first (`exec 3<`), classify THAT descriptor via
 * `/dev/fd/3`, then stream from the same descriptor (`cat <&3`) — so the type
 * check applies to the inode actually read, never to a stat→open pre-check.
 * Exit codes: 65 open failed, 66 not a regular file, 67 `/dev/fd` missing
 * (fail closed rather than silently dropping the guarantee). stderr text
 * reaches callers through readFileViaExec's RuntimeError message.
 *
 * Acquisition is NOT nonblocking here (unlike the local runtimes' O_NONBLOCK
 * open): the leading `[ -e ] && ! [ -f ]` precheck is advisory. It fails fast
 * on a FIFO already sitting at the path, but a path replaced by a writer-less
 * FIFO between the precheck and `exec 3<` still blocks acquisition in the
 * exec's shell (not a libuv worker), as the plain `cat` blocks on any FIFO.
 * Ending that shell is the transport's job: abort, stream cancel and the exec
 * timeout end it when the signal reaches the shell; when it reaches only a
 * client (an ssh/docker exec CLI that does not forward signals), only
 * RemoteRuntime's remote `timeout -s KILL` wrapper does. DevcontainerRuntime's
 * exec has no such wrapper. See execFileIO.regularFile.test.ts. The fd-based
 * check guarantees the file type after acquisition, not a nonblocking one.
 * Requires POSIX sh + procfs/devfs `/dev/fd` (Linux, macOS) — the same
 * assumptions as the plain `cat` command.
 */
export function buildRegularFileReadCommand(quotedPath: string): string {
  return [
    `if [ -e ${quotedPath} ] && ! [ -f ${quotedPath} ]; then echo 'not a regular file' >&2; exit 66; fi`,
    `exec 3<${quotedPath} || { echo 'open failed' >&2; exit 65; }`,
    `if [ -e /dev/fd/3 ]; then [ -f /dev/fd/3 ] || { echo 'not a regular file' >&2; exit 66; }; else echo 'cannot verify regular file' >&2; exit 67; fi`,
    `cat <&3`,
  ].join("; ");
}

/**
 * A shell condition that fails, before anything is created, when the quoted path names a folder
 * (or a link to one). `mv` onto a folder moves the temp file into it and succeeds, so the remote
 * write would report success and leave a stray file, where LocalRuntime's rename fails (EISDIR).
 */
export function buildFolderRefusal(quotedPath: string): string {
  return `{ [ ! -d ${quotedPath} ] || { echo 'Is a directory' >&2; false; }; }`;
}

/**
 * A shell command that moves the quoted temp file onto the quoted path, and fails and leaves no
 * temp file when the path names a folder. buildFolderRefusal's check alone leaves a window: a
 * plain `mv` onto a folder made after it moves the temp file into the folder. `mv -T` (GNU
 * coreutils, BusyBox 1.34 and later) renames onto the path itself, and rename(2) fails onto a
 * folder. When it fails (an `mv` without -T, as on BSD; a folder; any other error), the check runs
 * again and a plain `mv` repeats any other error with its message. A folder made after that check
 * takes the temp file, which is then removed from it, since its name is the write's own.
 */
export function buildMoveOntoPath(quotedTempPath: string, quotedPath: string): string {
  const removeTaken = [
    `TAKEN=${quotedTempPath}`,
    `TAKEN=${quotedPath}/\${TAKEN##*/}`,
    `{ [ ! -e "$TAKEN" ] || { rm -f "$TAKEN"; echo 'Is a directory' >&2; false; }; }`,
  ].join(" && ");
  return `{ mv -T ${quotedTempPath} ${quotedPath} 2>/dev/null || { ${buildFolderRefusal(quotedPath)} && mv ${quotedTempPath} ${quotedPath} && ${removeTaken}; }; }`;
}

/**
 * Read file contents as a stream via exec.
 */
export function readFileViaExec(
  filePath: string,
  startExec: StartReadExec,
  abortSignal?: AbortSignal,
  classifyExit?: ClassifyTransportExit
): ReadableStream<Uint8Array> {
  // Internal controller so CANCELLING the returned stream kills the remote
  // cat: the eager pump below has no other path to the exec, and without
  // it a cancelled wrapper (e.g. mux.load's byte ceiling) left cat blocked
  // until its 300s timeout, accumulating remote processes (r18). The
  // caller's abortSignal forwards into the same controller.
  const readAbort = new AbortController();
  const forwardAbort = () => readAbort.abort();
  if (abortSignal?.aborted) {
    readAbort.abort();
  } else {
    abortSignal?.addEventListener("abort", forwardAbort, { once: true });
  }
  const cleanupAbortForwarder = () => {
    abortSignal?.removeEventListener("abort", forwardAbort);
  };

  return new ReadableStream<Uint8Array>({
    cancel: () => {
      readAbort.abort();
      cleanupAbortForwarder();
    },
    start: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      // A retry is only safe before the consumer has seen any bytes: a second
      // cat would repeat them.
      let delivered = false;
      const readOnce = async (attempt: number) => {
        const stream = await startExec(readAbort.signal, attempt);
        const reader = stream.stdout.getReader();
        const exitCodePromise = stream.exitCode;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          delivered = true;
          controller.enqueue(value);
        }

        const code = await exitCodePromise;
        if (code !== 0) {
          const stderr = await streamToString(stream.stderr);
          throw nonZeroExitError(
            `Failed to read file ${filePath}: ${stderr}`,
            code,
            stderr,
            classifyExit
          );
        }
      };
      try {
        try {
          await readOnce(0);
        } catch (err) {
          if (delivered || !shouldRetryRead(err, readAbort.signal)) throw err;
          await retryOrRethrow(err, `read of ${filePath}`, () => readOnce(1));
        }

        controller.close();
      } catch (err) {
        if (err instanceof RuntimeError) {
          controller.error(err);
        } else {
          controller.error(
            new RuntimeError(
              `Failed to read file ${filePath}: ${getErrorMessage(err)}`,
              "file_io",
              err instanceof Error ? err : undefined
            )
          );
        }
      } finally {
        // Natural completion/error: stop listening on the caller's signal
        // so long-lived signals don't accumulate forwarders.
        cleanupAbortForwarder();
      }
    },
  });
}

/**
 * Write file contents atomically via exec. The exec starts lazily on the
 * first write, so an abort before any chunk never spawns a process.
 */
export function writeFileViaExec(
  filePath: string,
  startExec: StartExec,
  abortSignal?: AbortSignal
): WritableStream<Uint8Array> {
  let execPromise: Promise<ExecStream> | null = null;
  const writeAbortController = new AbortController();
  const abortWrite = () => writeAbortController.abort();
  if (abortSignal?.aborted) {
    writeAbortController.abort();
  } else {
    abortSignal?.addEventListener("abort", abortWrite, { once: true });
  }
  const cleanupAbortForwarder = () => {
    abortSignal?.removeEventListener("abort", abortWrite);
  };

  const getExecStream = () => {
    execPromise ??= startExec(writeAbortController.signal);
    return execPromise;
  };

  return new WritableStream<Uint8Array>({
    write: async (chunk: Uint8Array) => {
      const stream = await getExecStream();
      const writer = stream.stdin.getWriter();
      try {
        await writer.write(chunk);
      } finally {
        writer.releaseLock();
      }
    },
    close: async () => {
      try {
        const stream = await getExecStream();
        await stream.stdin.close();
        const exitCode = await stream.exitCode;

        if (exitCode !== 0) {
          const stderr = await streamToString(stream.stderr);
          throw new RuntimeError(`Failed to write file ${filePath}: ${stderr}`, "file_io");
        }
      } finally {
        cleanupAbortForwarder();
      }
    },
    abort: async (reason?: unknown) => {
      writeAbortController.abort();
      if (execPromise) {
        try {
          const stream = await execPromise;
          await stream.stdin.abort(reason).catch(() => undefined);
          await stream.exitCode.catch(() => undefined);
        } finally {
          cleanupAbortForwarder();
        }
      } else {
        cleanupAbortForwarder();
      }
      throw new RuntimeError(`Failed to write file ${filePath}: ${String(reason)}`, "file_io");
    },
  });
}

/**
 * Ensure a directory exists (mkdir -p semantics).
 */
export async function ensureDirViaExec(
  dirPath: string,
  startExec: () => Promise<ExecStream>
): Promise<void> {
  const stream = await startExec();
  await stream.stdin.close();

  const [stdout, stderr, exitCode] = await Promise.all([
    streamToString(stream.stdout),
    streamToString(stream.stderr),
    stream.exitCode,
  ]);

  if (exitCode !== 0) {
    const extra = stderr.trim() || stdout.trim();
    throw new RuntimeError(
      `Failed to create directory ${dirPath}: exit code ${exitCode}${extra ? `: ${extra}` : ""}`,
      "file_io"
    );
  }
}

// -L follows symlinks so symlinked paths report the target's type. LC_ALL=C
// pins stat(1)'s diagnostics to English: callers classify "No such file or
// directory" from stderr (workspace MCP override probes), which a localized
// remote host would otherwise render unrecognizable.
export const STAT_VIA_EXEC_COMMAND = "LC_ALL=C stat -L -c '%s %Y %F'";

/**
 * Get file statistics via exec; parses STAT_VIA_EXEC_COMMAND output.
 */
export async function statViaExec(
  filePath: string,
  startExec: (attempt: number) => Promise<ExecStream>,
  classifyExit?: ClassifyTransportExit,
  abortSignal?: AbortSignal
): Promise<FileStat> {
  try {
    return await statOnce(filePath, await startExec(0), classifyExit);
  } catch (err) {
    if (!shouldRetryRead(err, abortSignal)) throw err;
    return retryOrRethrow(err, `stat of ${filePath}`, async () =>
      statOnce(filePath, await startExec(1), classifyExit)
    );
  }
}

async function statOnce(
  filePath: string,
  stream: ExecStream,
  classifyExit: ClassifyTransportExit | undefined
): Promise<FileStat> {
  const [stdout, stderr, exitCode] = await Promise.all([
    streamToString(stream.stdout),
    streamToString(stream.stderr),
    stream.exitCode,
  ]);

  if (exitCode !== 0) {
    throw nonZeroExitError(`Failed to stat ${filePath}: ${stderr}`, exitCode, stderr, classifyExit);
  }

  const parts = stdout.trim().split(" ");
  if (parts.length < 3) {
    throw new RuntimeError(`Failed to parse stat output for ${filePath}: ${stdout}`, "file_io");
  }

  const size = parseInt(parts[0], 10);
  const mtime = parseInt(parts[1], 10);
  const fileType = parts.slice(2).join(" ");

  return {
    size,
    modifiedTime: new Date(mtime * 1000),
    isDirectory: fileType === "directory",
  };
}
