import {
  RuntimeError,
  isRuntimeTransportError,
  type Runtime,
  type ExecOptions,
  type ReadFileOptions,
} from "@/node/runtime/Runtime";
import { streamToString, streamToStringCapped } from "@/node/runtime/streamUtils";
import { PlatformPaths } from "@/node/utils/paths.main";
import { isIgnorableStreamError } from "@/node/utils/streamErrors";
// Type-only: planLocation imports remoteProjectLayout, which imports getProjectName from here.
import type { PlanFileLocation } from "@/node/utils/runtime/planLocation";

/**
 * Convenience helpers for working with streaming Runtime APIs.
 * These provide simple string-based APIs on top of the low-level streaming primitives.
 */

/**
 * Extract project name from a project path
 * Works for both local paths and remote paths
 */
export function getProjectName(projectPath: string): string {
  return PlatformPaths.getProjectName(projectPath);
}

/**
 * Result from executing a command with buffered output
 */
export interface ExecResult {
  /** Standard output */
  stdout: string;
  /** Standard error */
  stderr: string;
  /** A local exec keeps its legacy zero exit code on signal death. */
  exitSignal?: NodeJS.Signals;
  exitCode: number;
  /** Wall clock duration in milliseconds */
  duration: number;
}

/**
 * Execute a command and buffer all output into strings
 */
export async function execBuffered(
  runtime: Runtime,
  command: string,
  options: ExecOptions & {
    stdin?: string;
    /**
     * A script can exit before it has read all of `stdin` (an early `exit`). The write then fails
     * with EPIPE, at a moment that depends on the input's size and the Bun version. When set, that
     * is not an error: the exit code says what happened. Never set it for a command whose result
     * depends on all of its input, such as a file write.
     */
    stdinMayGoUnread?: boolean;
    /**
     * When set, stdout and stderr are each capped at this many raw bytes while
     * reading (excess is drained and discarded), bounding memory on commands
     * with unbounded output. Pair with `timeout` to also bound duration.
     */
    maxOutputBytes?: number;
  }
): Promise<ExecResult> {
  const stream = await runtime.exec(command, options);

  // Write stdin if provided
  if (options.stdin !== undefined) {
    const writer = stream.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(options.stdin));
      await writer.close();
    } catch (err) {
      writer.releaseLock();
      if (!(options.stdinMayGoUnread && isIgnorableStreamError(err))) throw err;
    }
  } else {
    // Close stdin immediately if no input
    await stream.stdin.close();
  }

  // Read stdout and stderr concurrently
  const readStream =
    options.maxOutputBytes !== undefined
      ? // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
        (s: ReadableStream<Uint8Array>) => streamToStringCapped(s, options.maxOutputBytes!)
      : streamToString;
  const [stdout, stderr, exitCode, duration] = await Promise.all([
    readStream(stream.stdout),
    readStream(stream.stderr),
    stream.exitCode,
    stream.duration,
  ]);

  const exitSignal = stream.localProcess?.exitSignal;
  return { stdout, stderr, exitCode, duration, ...(exitSignal ? { exitSignal } : {}) };
}

/**
 * Read file contents as a UTF-8 string
 */
/**
 * Throw a transport failure when a buffered exec probe failed because the host
 * was unreachable, so callers never read it as an empty listing or a missing
 * path (#4438). Other non-zero exits are left to the caller's handling.
 */
export function throwIfTransportFailure(
  runtime: Runtime,
  result: { exitCode: number; stderr: string },
  action: string
): void {
  if (result.exitCode !== 0 && runtime.isTransportFailureExit?.(result.exitCode, result.stderr)) {
    throw new RuntimeError(`${action}: ${result.stderr.trim()}`, "network");
  }
}

export async function readFileString(
  runtime: Runtime,
  path: string,
  abortSignal?: AbortSignal,
  options?: ReadFileOptions
): Promise<string> {
  const stream = runtime.readFile(path, abortSignal, options);
  return streamToString(stream);
}

/** A file's bytes as stored, for a caller that must decode them itself. */
export async function readFileBytes(
  runtime: Runtime,
  path: string,
  abortSignal?: AbortSignal
): Promise<Uint8Array> {
  // Response reads the stream to its end and rejects with the stream's own error.
  return new Uint8Array(await new Response(runtime.readFile(path, abortSignal)).arrayBuffer());
}

/**
 * Write string contents to a file atomically
 */
export async function writeFileString(
  runtime: Runtime,
  path: string,
  content: string,
  abortSignal?: AbortSignal
): Promise<void> {
  const stream = runtime.writeFile(path, abortSignal);
  const writer = stream.getWriter();
  try {
    await writer.write(new TextEncoder().encode(content));
    await writer.close();
  } catch (err) {
    writer.releaseLock();
    throw err;
  }
}

/**
 * Every path that holds a workspace's plan (see PlanFileLocation), in read order. An SSH row's
 * location has its plan path only: its one-shot migration already ran (planLocation.ts).
 */
export function planReadPaths(location: PlanFileLocation): string[] {
  return location.legacyIdPath === undefined
    ? [location.planPath]
    : [location.planPath, location.legacyIdPath];
}

/**
 * Result from reading a plan file with legacy migration support
 */
export interface ReadPlanResult {
  /** Plan file content (empty string if file doesn't exist) */
  content: string;
  /** Whether a plan file exists */
  exists: boolean;
  /** The canonical plan file path (new format) */
  path: string;
}

/**
 * Read a workspace's plan from its location (planLocation.ts): planPath, else (local and container
 * rows) the legacy-by-id path, moved to planPath since it is provably this workspace's.
 */
export async function readPlanFile(
  runtime: Runtime,
  location: PlanFileLocation
): Promise<ReadPlanResult> {
  const { planPath, legacyIdPath: legacyPath } = location;

  // Resolve tilde to absolute path for client use (editor deep links, etc.)
  // For local runtimes this expands ~ to /home/user; for SSH it resolves remotely
  const resolvedPath = await runtime.resolvePath(planPath);

  // The plan path is user/agent-writable: a FIFO (or other special file) there
  // must not block the reader, so only regular files count as a plan. Anything
  // else is reported as missing (the callers' existing "no plan file" path).
  const planReadOptions: ReadFileOptions = { requireRegularFile: true };

  // Try new path first
  try {
    const content = await readFileString(runtime, planPath, undefined, planReadOptions);
    return { content, exists: true, path: resolvedPath };
  } catch (error) {
    // An unreachable runtime is not a missing plan (#4826): callers must fail
    // visibly, not act as if no plan exists or fall back to a stale legacy one.
    if (isRuntimeTransportError(error)) throw error;
    // SSH rows have no legacy-by-id fallback once migrated (planLocation.ts).
    if (legacyPath === undefined) return { content: "", exists: false, path: resolvedPath };
    // Fall back to legacy path
    try {
      const content = await readFileString(runtime, legacyPath, undefined, planReadOptions);
      // Migrate: move to new location.
      try {
        const planDir = planPath.substring(0, planPath.lastIndexOf("/"));
        await execBuffered(
          runtime,
          'mkdir -p "$XUM_PLAN_DIR" && mv "$XUM_LEGACY_PLAN" "$XUM_PLAN"',
          {
            cwd: "/tmp",
            pathEnv: {
              XUM_PLAN_DIR: planDir,
              XUM_LEGACY_PLAN: legacyPath,
              XUM_PLAN: planPath,
            },
            timeout: 5,
            // Xum code, not agent code: moves a plan file under <xumHome>/plans.
            sandbox: "internal",
          }
        );
      } catch {
        // Migration failed, but we have the content
      }
      return { content, exists: true, path: resolvedPath };
    } catch (error) {
      if (isRuntimeTransportError(error)) throw error;
      // File doesn't exist at either location
      return { content: "", exists: false, path: resolvedPath };
    }
  }
}

/**
 * Move a plan file from one workspace name to another (e.g., during rename).
 * Silently succeeds if source file doesn't exist. Throws when the source could
 * not be probed in transport or the move itself failed, so a caller never
 * reports a moved plan that stayed behind (#4826).
 *
 * Both paths are plan paths (planLocation.ts, one directory): this moves only that file.
 */
export async function movePlanFile(
  runtime: Runtime,
  oldPath: string,
  newPath: string
): Promise<void> {
  try {
    await runtime.stat(oldPath);
  } catch (error) {
    if (isRuntimeTransportError(error)) throw error;
    // No plan file to move, that's fine
    return;
  }
  const result = await execBuffered(runtime, 'mv "$XUM_OLD_PLAN" "$XUM_NEW_PLAN"', {
    cwd: "/tmp",
    pathEnv: {
      XUM_OLD_PLAN: oldPath,
      XUM_NEW_PLAN: newPath,
    },
    timeout: 5,
    // Xum code, not agent code: moves a plan file under <xumHome>/plans.
    sandbox: "internal",
  });
  throwIfTransportFailure(runtime, result, "Failed to move plan file");
  if (result.exitCode !== 0) {
    throw new RuntimeError(
      `Failed to move plan file ${oldPath}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
      "file_io"
    );
  }
}

/**
 * Copy a plan file across runtimes (e.g., during fork where source/target may be
 * different containers). Uses separate runtime handles to avoid the identity mutation
 * bug where DockerRuntime.forkWorkspace() changes this.containerName to the target.
 * Silently succeeds if no regular source file exists at either location. Throws
 * when a source read fails in transport or the target write fails, so a fork
 * never proceeds without a plan it could not copy (#4826). Returns the target path
 * only when this copy created it, so a rollback deletes only a file it made (#4775).
 */
export async function copyPlanFileAcrossRuntimes(
  sourceRuntime: Runtime,
  targetRuntime: Runtime,
  sourceLocation: PlanFileLocation,
  targetPath: string
): Promise<string | undefined> {
  // Every path that holds the source's plan.
  for (const candidatePath of planReadPaths(sourceLocation)) {
    let content: string;
    try {
      // Same guard as readPlanFile: every fork reads this user/agent-writable path, so a FIFO
      // there must be skipped (as missing) instead of parking a reader per fork.
      content = await readFileString(sourceRuntime, candidatePath, undefined, {
        requireRegularFile: true,
      });
    } catch (error) {
      // An unreadable canonical plan must not be replaced by a stale legacy copy.
      if (isRuntimeTransportError(error)) throw error;
      continue; // Missing (or not a regular file): try the next candidate.
    }
    // A plan already at the target is not this copy's. fork() copies only after its registration
    // write holds the name in its plan directory (#5175), so no live workspace this installation's
    // config knows owns the target: the overwrite can replace only an orphan of a removed workspace
    // (older builds, failed or skipped deletions) or the plan of a row this installation cannot see
    // (another installation on the same SSH host, #5174). A filesystem-level no-clobber copy is
    // #5487. A probe that fails in transport counts as existing.
    const targetExisted = await targetRuntime.stat(targetPath).then(
      () => true,
      (error: unknown) => isRuntimeTransportError(error)
    );
    await writeFileString(targetRuntime, targetPath, content);
    return targetExisted ? undefined : targetPath;
  }
  return undefined;
}
