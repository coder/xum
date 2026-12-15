/**
 * Abstract base class for remote execution runtimes (SSH, Docker).
 *
 * Provides shared implementation for:
 * - exec() with streaming I/O, timeout/abort handling
 * - readFile(), writeFile(), stat() via exec
 * - normalizePath() for POSIX paths
 * - tempDir() returning /tmp
 *
 * Subclasses implement:
 * - spawnRemoteProcess() - how to spawn the external process (ssh/docker)
 * - getBasePath() - base directory for workspace operations
 * - quoteForRemote() - path quoting strategy
 */

import type { ChildProcess } from "child_process";
import * as path from "node:path";
import assert from "@/common/utils/assert";
import { nodeReadableToWeb } from "@/node/utils/nodeReadableToWeb";
import type {
  Runtime,
  ExecOptions,
  ExecStream,
  FileStat,
  WorkspaceCreationParams,
  WorkspaceCreationResult,
  WorkspaceInitParams,
  WorkspaceInitResult,
  WorkspaceForkParams,
  WorkspaceForkResult,
  EnsureReadyResult,
  ReadFileOptions,
  RuntimeLocation,
} from "./Runtime";
import { RuntimeError, isRuntimeTransportError } from "./Runtime";
import { LEGACY_REMOTE_MUX_HOME } from "@/common/compat/legacyMux";
import { EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";
import { log } from "@/node/services/log";
import { attachStreamErrorHandler } from "@/node/utils/streamErrors";
import { NON_INTERACTIVE_ENV_VARS } from "@/common/constants/env";
import { DisposableProcess } from "@/node/utils/disposableExec";
import { shescape } from "./streamUtils";
import {
  createExecMarker,
  PendingStops,
  stopMarkedCommand,
  withExecMarker,
  withoutExecMarkerKey,
} from "./remoteExecMarker";
import { getAtomicWriteTempPath } from "./atomicWriteTempPath";
import { buildGuardedCommand, buildShellExport, buildShellPathExport } from "./shellEnv";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import {
  buildFolderRefusal,
  buildMoveOntoPath,
  buildRegularFileReadCommand,
  CAT_VIA_EXEC_COMMAND,
  ensureDirViaExec,
  readAttemptTimeoutSecs,
  readFileViaExec,
  statViaExec,
  writeFileViaExec,
  STAT_VIA_EXEC_COMMAND,
} from "./execFileIO";

// Cap for the stderr side-buffer kept purely for error reporting on process
// failure. 16KB comfortably covers SSH/launch diagnostics while bounding memory
// on stderr-flooding commands.
const STDERR_ERROR_REPORTING_CAP_BYTES = 16 * 1024;

// PATH_MAX on Linux, counting the closing NUL. The write command refuses a longer path before it
// creates a folder, so its folder walks stay short and a hostile path costs no fork per name.
const REMOTE_PATH_MAX = 4096;

/**
 * A shell condition that sets UP to the folder above the one in variable `name`, with parameter
 * expansion (a builtin, no fork), and fails at the root or at a name with no slash. A walk takes
 * its step in its condition, so each pass shortens the string, and a step that fails ends the walk
 * instead of repeating forever.
 */
function shellFolderAbove(name: string): string {
  return `UP=\${${name}%/*} && UP=\${UP:-/} && [ "$UP" != "$${name}" ]`;
}

/**
 * Result from spawning a remote process.
 */
export interface SpawnResult {
  /** The spawned child process */
  process: ChildProcess;
  /** Optional transport-scoped exit handling (e.g., master-pool health accounting). */
  onExit?: (exitCode: number, stderr: string) => void;
  /** Optional close handling that must run even for synthetic abort/timeout exits. */
  onClose?: () => void;
  /** Optional transport-scoped spawn error handling. */
  onError?: (error: Error) => void;
}

/**
 * Abstract base class for remote execution runtimes.
 */
export abstract class RemoteRuntime implements Runtime {
  /** Runtime.location. A prototype getter, so subclasses and Object.create doubles inherit it. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- a readonly field is set by the constructor, so Object.create(X.prototype) doubles (mcpServerManager.test.ts) would read undefined
  get location(): RuntimeLocation {
    return "remote";
  }

  /** Remote stops started by aborts and not finished yet (#6923). */
  private readonly pendingStops = new PendingStops();

  /**
   * Spawn the external process for command execution.
   * SSH spawns `ssh`, Docker spawns `docker exec`.
   *
   * @param fullCommand The full shell command to execute (already wrapped in bash -c)
   * @param options Original exec options
   * @returns The spawned process and optional transport lifecycle hooks
   */
  protected abstract spawnRemoteProcess(
    fullCommand: string,
    options: ExecOptions & { deadlineMs?: number }
  ): Promise<SpawnResult>;

  /**
   * Get the base path for file operations (used as cwd for file commands).
   * SSH returns srcBaseDir, Docker returns /src.
   */
  protected abstract getBasePath(): string;

  /**
   * Quote a path for use in remote shell commands.
   * SSH uses expandTildeForSSH (handles ~ expansion), Docker uses shescape.quote.
   */
  protected abstract quoteForRemote(path: string): string;

  /**
   * Build the cd command for the given cwd.
   * SSH needs special handling for ~, Docker uses simple quoting.
   */
  protected abstract cdCommand(cwd: string): string;

  /**
   * Command prefix (e.g., "SSH" or "Docker") for logging.
   */
  protected abstract readonly commandPrefix: string;

  /**
   * #6426: a key for the host or container that holds this runtime's files, from its config only
   * (no exec). Caches of remote checkout content key on it. Undefined: no stable identity, so such
   * caches are not used.
   */
  getAgentHostKey(): string | undefined {
    return undefined;
  }

  /**
   * Execute command with streaming I/O.
   * Shared implementation that delegates process spawning to subclass.
   */
  async exec(command: string, options: ExecOptions): Promise<ExecStream> {
    const startTime = performance.now();

    // Short-circuit if already aborted
    if (options.abortSignal?.aborted) {
      throw new RuntimeError("Operation aborted before execution", "exec");
    }

    // Build command parts
    const parts: string[] = [];

    // Add cd command
    parts.push(this.cdCommand(options.cwd));

    // Add environment variable exports (user env first, then non-interactive overrides)
    // The marker key is reserved: a caller's export would hide the command from an abort's stop.
    const envVars = withoutExecMarkerKey({ ...options.env, ...NON_INTERACTIVE_ENV_VARS });
    for (const [key, value] of Object.entries(envVars)) {
      parts.push(buildShellExport(key, value, (envValue) => shescape.quote(envValue)));
    }
    for (const [key, value] of Object.entries(withoutExecMarkerKey(options.pathEnv ?? {}))) {
      parts.push(buildShellPathExport(key, value, (envValue) => shescape.quote(envValue)));
    }

    // Join the setup steps with && and skip every line of the command if one fails (#5192)
    let fullCommand = buildGuardedCommand(parts, command);

    // Wrap in bash for consistent shell behavior
    fullCommand = `bash -c ${shescape.quote(fullCommand)}`;

    // Optionally wrap with timeout
    if (options.timeout !== undefined) {
      const remoteTimeout = Math.ceil(options.timeout) + 1;
      fullCommand = `timeout -s KILL ${remoteTimeout} ${fullCommand}`;
    }

    // Every remote process of this exec carries the marker, so an abort can stop them (#6923).
    const marker = createExecMarker();
    fullCommand = withExecMarker(marker, fullCommand);

    // Spawn the remote process (SSH or Docker)
    const timeoutMs = options.timeout !== undefined ? options.timeout * 1000 : undefined;
    const deadlineMs = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
    const spawnResult = await this.spawnRemoteProcess(fullCommand, {
      ...options,
      deadlineMs,
    });
    const { process: childProcess } = spawnResult;

    // Short-lived commands can close stdin before writes/close complete.
    if (childProcess.stdin) {
      attachStreamErrorHandler(childProcess.stdin, `${this.commandPrefix} stdin`, {
        logger: log,
      });
    }

    // Wrap in DisposableProcess for cleanup
    const disposable = new DisposableProcess(childProcess);

    // Track if we killed the process due to timeout or abort
    let timedOut = false;
    let aborted = false;

    // Declared here so it's captured by the exitCode promise closure,
    // but the data listener is added AFTER nodeReadableToWeb() to avoid
    // putting the stream in flowing mode prematurely.
    let stderrForErrorReporting = "";

    // Create promises for exit code and duration immediately.
    const exitCode = new Promise<number>((resolve, reject) => {
      childProcess.on("close", (code, signal) => {
        const finalExitCode =
          aborted || options.abortSignal?.aborted
            ? EXIT_CODE_ABORTED
            : timedOut
              ? EXIT_CODE_TIMEOUT
              : (code ?? (signal ? -1 : 0));

        if (finalExitCode !== EXIT_CODE_ABORTED && finalExitCode !== EXIT_CODE_TIMEOUT) {
          spawnResult.onExit?.(finalExitCode, stderrForErrorReporting);
        }
        spawnResult.onClose?.();

        resolve(finalExitCode);
      });

      childProcess.on("error", (err) => {
        spawnResult.onError?.(err);
        // A transport-classified child failure (an SSH2 channel or connection
        // lost after acquisition, #4835) stays "network" so callers never read
        // it as a missing file. Check abort/timeout FIRST: our own kill can
        // surface the same way, and that says nothing about the transport.
        const isTransport =
          isRuntimeTransportError(err) && !aborted && !timedOut && !options.abortSignal?.aborted;
        reject(
          new RuntimeError(
            `Failed to execute ${this.commandPrefix} command: ${err.message}`,
            isTransport ? "network" : "exec",
            err
          )
        );
      });
    });

    const duration = exitCode.then(() => performance.now() - startTime);
    // A failed child rejects both promises, and callers may read neither
    // (duration) or only after draining stdout (exitCode). Mark them handled so
    // the rejection reaches awaiting callers without an unhandled-rejection
    // crash in server mode.
    exitCode.catch(() => undefined);
    duration.catch(() => undefined);

    // Handle abort signal
    if (options.abortSignal) {
      const abortSignal = options.abortSignal;
      const onAbort = () => {
        aborted = true;

        // For SSH/Docker, killing the local client too aggressively (SIGKILL) can leave the
        // remote command running. Prefer SIGTERM first so the runtime can tear down cleanly,
        // then hard-kill if it doesn't exit promptly.
        //
        // Note: SSH2's ChildProcess shim only sends a remote signal when an explicit signal
        // string is provided, so always pass SIGTERM.
        try {
          childProcess.kill("SIGTERM");
        } catch {
          // ignore
        }
        // Killing the local client does not stop the remote command (docker exec passes no
        // signal; an OpenSSH client's exit sends none), so stop it by its marker (#6923). The
        // abort's result does not wait for this: the caller asked to stop, and a slow or broken
        // remote must not delay that answer. Failures are logged inside stopMarkedCommand.
        this.pendingStops.track(
          stopMarkedCommand(
            (script) => this.exec(script, { cwd: "/", timeout: 10 }),
            marker,
            this.commandPrefix
          ),
          this.commandPrefix
        );

        const hardKillHandle = setTimeout(() => {
          const hasExited = childProcess.exitCode !== null || childProcess.signalCode !== null;
          if (hasExited) {
            return;
          }
          disposable[Symbol.dispose]();
        }, 1000);
        hardKillHandle.unref();
      };

      abortSignal.addEventListener("abort", onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
      }

      // Avoid retaining closures on long-lived abort signals once the process exits.
      void exitCode
        .catch(() => undefined)
        .finally(() => abortSignal.removeEventListener("abort", onAbort));
    }

    // Handle timeout. Include connection acquisition time in the local deadline so
    // user-configured timeouts do not silently stretch while the runtime waits for SSH capacity.
    if (timeoutMs !== undefined) {
      const remainingTimeoutMs = Math.max(0, (deadlineMs ?? Date.now()) - Date.now());
      const timeoutHandle = setTimeout(() => {
        timedOut = true;

        try {
          childProcess.kill("SIGTERM");
        } catch {
          // ignore
        }

        const hardKillHandle = setTimeout(() => {
          const hasExited = childProcess.exitCode !== null || childProcess.signalCode !== null;
          if (hasExited) {
            return;
          }
          disposable[Symbol.dispose]();
        }, 1000);
        hardKillHandle.unref();
      }, remainingTimeoutMs);

      void exitCode.catch(() => undefined).finally(() => clearTimeout(timeoutHandle));
    }

    // Convert Node.js streams to Web Streams. Not Readable.toWeb: on Bun 1.4.3 it can throw an
    // uncaught error when the bash tool cancels a reader on output overflow (nodeReadableToWeb).
    assert(childProcess.stdout, "spawned with piped stdout");
    assert(childProcess.stderr, "spawned with piped stderr");
    const stdout = nodeReadableToWeb(childProcess.stdout);
    const stderr = nodeReadableToWeb(childProcess.stderr);

    // Capture stderr for error reporting (e.g., SSH exit code 255 failures).
    // Must be AFTER nodeReadableToWeb() to avoid putting the stream in flowing mode prematurely.
    // Bounded: this side-buffer exists only for error diagnostics, and connection/launch
    // failures surface at the start of stderr. Without a cap, a command that floods stderr
    // (e.g. `yes >&2`) would grow this string without bound even when the caller reads the
    // stderr stream through a capped reader (execBuffered maxOutputBytes).
    childProcess.stderr?.on("data", (data: Buffer) => {
      if (stderrForErrorReporting.length < STDERR_ERROR_REPORTING_CAP_BYTES) {
        stderrForErrorReporting += data.toString(
          "utf-8",
          0,
          STDERR_ERROR_REPORTING_CAP_BYTES - stderrForErrorReporting.length
        );
      }
    });

    // Writable.toWeb(childProcess.stdin) is surprisingly easy to get into an invalid state
    // for short-lived remote commands (notably via SSH) where stdin may already be closed
    // by the time callers attempt `await stream.stdin.close()`.
    //
    // Wrap stdin ourselves so close() is idempotent.
    const stdin = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        const nodeStdin = childProcess.stdin;
        if (!nodeStdin || nodeStdin.destroyed) {
          return;
        }

        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            nodeStdin.off("error", onError);
            reject(err);
          };
          nodeStdin.on("error", onError);

          nodeStdin.write(Buffer.from(chunk), (err) => {
            nodeStdin.off("error", onError);
            if (err) {
              reject(err);
              return;
            }
            resolve();
          });
        });
      },
      close: async () => {
        const nodeStdin = childProcess.stdin;
        // A destroyed or ended stdin emits no further 'finish', so waiting would hang.
        if (!nodeStdin || nodeStdin.destroyed || nodeStdin.writableEnded) {
          return;
        }

        await new Promise<void>((resolve) => {
          const settle = () => {
            cleanup();
            resolve();
          };

          const cleanup = () => {
            nodeStdin.removeListener("error", settle);
            nodeStdin.removeListener("finish", settle);
            nodeStdin.removeListener("close", settle);
          };

          // Node destroys a child's stdin when the child exits. If end() is still
          // flushing then, only 'close' fires: no 'finish' and no 'error'. Without
          // the 'close' listener, close() never settled and execBuffered hung the
          // caller, so a send on an SSH, Docker or devcontainer workspace could
          // hang with no error (#7436).
          nodeStdin.once("error", settle);
          nodeStdin.once("finish", settle);
          nodeStdin.once("close", settle);

          try {
            nodeStdin.end();
          } catch {
            settle();
          }
        });
      },
      abort: () => {
        childProcess.stdin?.destroy();
      },
    });

    log.debug(`${this.commandPrefix} command: ${fullCommand}`);

    return { stdout, stderr, stdin, exitCode, duration };
  }

  /** Resolves once every remote stop started by an abort so far has finished. */
  awaitPendingStops(): Promise<void> {
    return this.pendingStops.settled();
  }

  private async resolveFilePath(filePath: string, abortSignal?: AbortSignal): Promise<string> {
    if (filePath === "~" || filePath.startsWith("~/")) {
      // `..` is text on every runtime, so `~/link/..` is the home, not the link target's parent.
      return path.posix.normalize(
        await this.resolveWithAbort(this.resolvePathOnce(filePath), abortSignal)
      );
    }
    if (path.posix.isAbsolute(filePath)) {
      return path.posix.normalize(filePath);
    }
    // A relative path names a file in the base folder.
    const basePath = await this.resolveWithAbort(
      this.resolvePathOnce(this.getBasePath()),
      abortSignal
    );
    return path.posix.resolve(path.posix.join(basePath, filePath));
  }

  /**
   * One path-resolution attempt, without any retry resolvePath adds. File
   * operations resolve inside their exec factory, which already retries once
   * (#4830); stacking a resolvePath retry on top would double the attempts.
   */
  protected resolvePathOnce(filePath: string): Promise<string> {
    return this.resolvePath(filePath);
  }

  /**
   * resolvePath has no signal path into its exec, so a canceled file operation
   * must not wait out the resolver (up to its 10s timeout): settle the caller
   * immediately and let the orphaned resolver finish in the background. The race observes the
   * resolver's rejection, so an orphan that fails later is never unhandled.
   */
  private async resolveWithAbort(
    resolution: Promise<string>,
    abortSignal?: AbortSignal
  ): Promise<string> {
    const result = await raceWithAbortAndTimeout(resolution, { signal: abortSignal });
    if (result.kind !== "ok") {
      abortSignal?.throwIfAborted();
      throw new RuntimeError("Path resolution aborted", "file_io");
    }
    return result.value;
  }

  /**
   * Read file contents as a stream via exec.
   */
  readFile(
    filePath: string,
    abortSignal?: AbortSignal,
    options?: ReadFileOptions
  ): ReadableStream<Uint8Array> {
    return readFileViaExec(
      filePath,
      async (signal, attempt) => {
        const resolvedPath = await this.resolveFilePath(filePath, signal);
        const quotedPath = this.quoteForRemote(resolvedPath);
        // The retry reads only a regular file: see readFileViaExec's StartReadExec.
        const command =
          options?.requireRegularFile === true || attempt > 0
            ? buildRegularFileReadCommand(quotedPath)
            : `${CAT_VIA_EXEC_COMMAND} ${quotedPath}`;
        return this.exec(command, {
          cwd: this.getBasePath(),
          timeout: readAttemptTimeoutSecs(attempt, 300),
          abortSignal: signal,
        });
      },
      abortSignal,
      (exitCode, stderr) => this.isTransportFailureExit(exitCode, stderr)
    );
  }

  /**
   * Whether a non-zero exit came from the transport itself (host unreachable)
   * rather than the remote command. Only runtimes whose transport reserves an
   * exit code for its own failures override this (SSH: exit 255, #4438).
   */
  isTransportFailureExit(_exitCode: number, _stderr: string): boolean {
    return false;
  }

  /**
   * Write file contents atomically via exec.
   * Uses temp file + mv for atomic write.
   */
  writeFile(filePath: string, abortSignal?: AbortSignal): WritableStream<Uint8Array> {
    return writeFileViaExec(
      filePath,
      async (signal) => {
        const resolvedPath = await this.resolveFilePath(filePath, signal);
        const quotedPath = this.quoteForRemote(resolvedPath);
        const quotedTempPath = this.quoteForRemote(getAtomicWriteTempPath(resolvedPath));
        return this.exec(this.buildWriteCommand(quotedPath, quotedTempPath), {
          cwd: this.getBasePath(),
          timeout: 300,
          abortSignal: signal,
        });
      },
      abortSignal
    );
  }

  /**
   * The atomic write command. It writes through a symlink to its target and keeps the link, keeps
   * an existing file's mode (a new file gets newFileMode()), creates the missing parent folders,
   * and renames the temp file into place. The folder is quoted, so a blank in a name does not
   * split it into other folders. A write that fails leaves no folder of its own: it removes its
   * temp file, then the folders below KEEP, the deepest entry that existed before, and keeps the
   * failure's status. One `rmdir -p` (never a recursive rm, so a folder a concurrent writer
   * filled stays, and so do the folders above it) removes them from the deepest one that exists.
   *
   * A path that names a folder is refused before anything is created, as LocalRuntime's rename
   * onto a folder fails: `mv` would move the temp file into the folder and report success. A
   * folder made after that check fails the move (buildMoveOntoPath).
   *
   * The command costs the same few forks for any path: a path of REMOTE_PATH_MAX or more is
   * refused before anything is created, and both folder walks step with parameter expansion.
   * The path and the temp path are quoted once each, into FILE and TEMP, so the command holds a
   * long path twice, not six times.
   */
  protected buildWriteCommand(quotedPath: string, quotedTempPath: string): string {
    const write = `mkdir -p "$DIR" && cat > "$TEMP" && chmod "$PERMS" "$TEMP" && ${buildMoveOntoPath(`"$TEMP"`, `"$RESOLVED"`)}`;
    const undo = [
      `STATUS=$?; rm -f "$TEMP" 2>/dev/null`,
      `P=$DIR; while [ "$P" != "$KEEP" ] && [ ! -d "$P" ] && ${shellFolderAbove("P")}; do P=$UP; done`,
      `REL=\${P#"$KEEP"}; REL=\${REL#/}`,
      `[ -z "$REL" ] || { cd -- "$KEEP" && rmdir -p -- "$REL"; } 2>/dev/null`,
      `(exit $STATUS)`,
    ].join("; ");
    return [
      `FILE=${quotedPath}`,
      `TEMP=${quotedTempPath}`,
      `{ [ \${#FILE} -lt ${REMOTE_PATH_MAX} ] || { echo "File path has ${REMOTE_PATH_MAX} characters or more" >&2; false; }; }`,
      `RESOLVED=$(readlink -f "$FILE" 2>/dev/null || echo "$FILE")`,
      buildFolderRefusal(`"$RESOLVED"`),
      `PERMS=$(stat -c '%a' "$RESOLVED" 2>/dev/null || echo ${this.newFileMode()})`,
      `DIR=$(dirname "$RESOLVED")`,
      `KEEP=$DIR`,
      `while [ ! -e "$KEEP" ] && [ ! -L "$KEEP" ] && ${shellFolderAbove("KEEP")}; do KEEP=$UP; done`,
      `{ { ${write}; } || { ${undo}; }; }`,
    ].join(" && ");
  }

  /** The mode of a file the write command creates. */
  protected newFileMode(): string {
    return "600";
  }

  /**
   * Ensure a directory exists (mkdir -p semantics).
   */
  ensureDir(dirPath: string, abortSignal?: AbortSignal): Promise<void> {
    return ensureDirViaExec(dirPath, async () => {
      const resolvedPath = await this.resolveFilePath(dirPath, abortSignal);
      return this.exec(`mkdir -p ${this.quoteForRemote(resolvedPath)}`, {
        cwd: "/",
        timeout: 10,
        abortSignal,
      });
    });
  }

  /**
   * Get file statistics via exec.
   */
  stat(filePath: string, abortSignal?: AbortSignal): Promise<FileStat> {
    return statViaExec(
      filePath,
      async (attempt) => {
        const resolvedPath = await this.resolveFilePath(filePath, abortSignal);
        return this.exec(`${STAT_VIA_EXEC_COMMAND} ${this.quoteForRemote(resolvedPath)}`, {
          cwd: this.getBasePath(),
          timeout: readAttemptTimeoutSecs(attempt, 10),
          abortSignal,
        });
      },
      (exitCode, stderr) => this.isTransportFailureExit(exitCode, stderr),
      abortSignal
    );
  }

  /**
   * Normalize path for comparison (POSIX semantics).
   * Shared between SSH and Docker.
   */
  normalizePath(targetPath: string, basePath: string): string {
    const target = targetPath.trim();
    // The base without its trailing slashes: "" for the root.
    const base = basePath.trim().replace(/\/+$/, "");

    // Handle special case: current directory
    if (target === ".") {
      return base || "/";
    }

    // An absolute path and a `~` path stand alone; any other is relative to the base.
    const standsAlone = target.startsWith("/") || target === "~" || target.startsWith("~/");
    // Every trailing slash drops (the root stays `/`), as path.resolve drops them locally, so
    // `x.txt//` names the file x.txt on every runtime.
    return (standsAlone ? target : `${base}/${target}`).replace(/(?<=.)\/+$/, "");
  }

  /**
   * Return /tmp as the temp directory for remote runtimes.
   */
  tempDir(): Promise<string> {
    return Promise.resolve("/tmp");
  }

  getXumHome(): string {
    // Remote hosts cannot be migrated safely from local startup. Keep their established
    // home path centralized as a compatibility exception until remote provisioning owns it.
    return LEGACY_REMOTE_MUX_HOME;
  }

  // Abstract methods that subclasses must implement

  /**
   * Remote runtimes are always ready (SSH connections are re-established as needed).
   * Subclasses (CoderSSHRuntime, DockerRuntime) may override for provisioning checks.
   */
  ensureReady(): Promise<EnsureReadyResult> {
    return Promise.resolve({ ready: true });
  }

  abstract resolvePath(path: string): Promise<string>;
  abstract getWorkspacePath(projectPath: string, workspaceName: string): string;
  abstract createWorkspace(params: WorkspaceCreationParams): Promise<WorkspaceCreationResult>;
  abstract initWorkspace(params: WorkspaceInitParams): Promise<WorkspaceInitResult>;
  abstract renameWorkspace(
    projectPath: string,
    oldName: string,
    newName: string,
    abortSignal?: AbortSignal
  ): Promise<
    { success: true; oldPath: string; newPath: string } | { success: false; error: string }
  >;
  abstract deleteWorkspace(
    projectPath: string,
    workspaceName: string,
    force: boolean,
    abortSignal?: AbortSignal
  ): Promise<{ success: true; deletedPath: string } | { success: false; error: string }>;
  abstract forkWorkspace(params: WorkspaceForkParams): Promise<WorkspaceForkResult>;
}
