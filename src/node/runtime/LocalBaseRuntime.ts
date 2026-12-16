import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "child_process";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";
import type { Readable } from "stream";
import { Writable } from "stream";

import type {
  Runtime,
  ExecOptions,
  ExecProcessGroup,
  ExecStream,
  FileStat,
  WorkspaceCreationParams,
  WorkspaceCreationResult,
  WorkspaceInitParams,
  WorkspaceInitResult,
  WorkspaceForkParams,
  WorkspaceForkResult,
  InitLogger,
  EnsureReadyResult,
  LocalChildProcess,
  ReadFileOptions,
  RuntimeLocation,
} from "./Runtime";
import { RuntimeError as RuntimeErrorClass } from "./Runtime";
import { NON_INTERACTIVE_ENV_VARS } from "@/common/constants/env";
import { getBashPath } from "@/node/utils/main/bashPath";
import { shellQuote } from "@/common/utils/shell";
import { EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";
import { DisposableProcess, forceCloseStdio, killProcessTree } from "@/node/utils/disposableExec";
import { expandTilde } from "./tildeExpansion";
import {
  createLineBufferedLoggers,
  findInitHookRelativePath,
  runWorkspaceInitHook,
} from "./initHook";
import { getErrorMessage } from "@/common/utils/errors";
import { getAtomicWriteTempPath } from "./atomicWriteTempPath";
import { buildShellExport } from "./shellEnv";
import { localExecEnv, stripSandboxedChildEnv } from "./childProcessEnv";
import {
  agentSandboxDenialsAfterExit,
  wrapForAgentSandbox,
  type AgentSandboxWrap,
  type WrapForAgentSandboxOptions,
} from "./sandbox/macosSandbox";
import {
  agentSandboxApplies,
  agentSandboxSettingsFor,
  anyAgentSandboxEnabled,
  buildStrictestAgentSandboxPolicy,
  type AgentSandboxPolicy,
  type AgentSandboxPolicyInput,
} from "./sandbox/agentSandboxTargets";
import { isPathAtOrUnder, PROTECTED_BASH } from "./sandbox/sandboxPaths";
import { nodeReadableToWeb } from "@/node/utils/nodeReadableToWeb";
import { agentCgroupEnrollmentLineForProject } from "./agentCgroupEnrollment";
import {
  getSelfIdentity,
  linuxBirth,
  type HolderEvidence,
} from "@/node/utils/concurrency/processLiveness";
import { isErrnoWithCode } from "@/node/utils/fs";
import {
  hasProcessGroups,
  listProcessGroupMembers,
  ProcessGroupCheck,
  watchProcessGroupDrain,
  type ProcessGroupDrain,
} from "@/node/utils/processGroup";

/**
 * Acquire a regular file for ReadFileOptions.requireRegularFile.
 *
 * O_NONBLOCK makes open() of a writer-less FIFO return at once instead of
 * blocking in the kernel (which would park a libuv worker that no abort can
 * release); it has no effect on reads of a regular file. The type check is an
 * fstat on the descriptor we just acquired, so whatever the path points at
 * afterwards cannot change what is streamed.
 *
 * Ownership: this function owns the handle until the stream is created; on
 * classification failure or an abort observed before hand-off it closes the
 * handle itself. After hand-off the stream owns it (autoClose on end/error/
 * destroy) and nothing else may close it.
 */
async function openRegularFileStream(
  filePath: string,
  resolvedPath: string,
  abortSignal?: AbortSignal
): Promise<Readable> {
  // O_NONBLOCK is undefined on Windows; a plain open is the best we can do there.
  const nonblock = fs.constants.O_NONBLOCK ?? 0;
  const handle = await fsPromises.open(resolvedPath, fs.constants.O_RDONLY | nonblock);
  try {
    if (abortSignal?.aborted) {
      throw new RuntimeErrorClass(`Read of ${filePath} aborted`, "file_io");
    }
    const stat = await handle.stat();
    if (abortSignal?.aborted) {
      throw new RuntimeErrorClass(`Read of ${filePath} aborted`, "file_io");
    }
    if (!stat.isFile()) {
      throw new RuntimeErrorClass(`${filePath} is not a regular file`, "file_io");
    }
    // Inside the try so a construction failure still closes the handle; once
    // this returns, the stream owns the handle (autoClose).
    return handle.createReadStream({ autoClose: true });
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

/**
 * Wrap a (possibly lazily acquired) node Readable as a pull-based web stream
 * with abort and cancel plumbing. `acquire` runs inside start(); a failure
 * there surfaces as a file_io RuntimeError on the stream.
 */
function wrapNodeReadable(
  filePath: string,
  acquire: () => Readable | Promise<Readable>,
  abortSignal?: AbortSignal
): ReadableStream<Uint8Array> {
  // Set once acquisition succeeds; abort/cancel arriving earlier are replayed
  // right after acquisition so the source is never left open.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;

  // r19: honor caller aborts (kernel deadline, workspace removal), not just
  // consumer cancellation — a FIFO or blocked network-mounted file can
  // stall before yielding enough bytes for a consumer-side ceiling to
  // cancel, leaving the pending read and its fd blocked forever. Aborting
  // cancels the inner reader, which destroys the node stream and settles
  // the pinned READ. It cannot release a kernel-blocked OPEN — only the
  // nonblocking acquisition in openRegularFileStream avoids that.
  const onAbort = () => {
    void reader?.cancel(abortSignal?.reason).catch(() => undefined);
  };
  if (abortSignal?.aborted) {
    onAbort();
  } else {
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  }
  const cleanupAbortForwarder = () => {
    abortSignal?.removeEventListener("abort", onAbort);
  };

  // Pull-based (not an eager start loop): consumers control the read rate
  // (backpressure), and cancellation can reach the source — the old eager
  // loop had no cancel callback, so a cancelled wrapper (e.g. mux.load's
  // byte ceiling on /dev/zero) abandoned the reader and leaked the open
  // file handle (r18).
  return new ReadableStream<Uint8Array>({
    start: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      try {
        const nodeStream = await acquire();
        const webStream = nodeReadableToWeb(nodeStream);
        reader = webStream.getReader();
        if (cancelled || abortSignal?.aborted) {
          // Landed while acquiring (reader did not exist yet): release the source now.
          void reader.cancel(abortSignal?.reason).catch(() => undefined);
        }
      } catch (err) {
        cleanupAbortForwarder();
        controller.error(
          err instanceof RuntimeErrorClass
            ? err
            : new RuntimeErrorClass(
                `Failed to read file ${filePath}: ${getErrorMessage(err)}`,
                "file_io",
                err
              )
        );
      }
    },
    pull: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
      try {
        // start() either set the reader or errored the stream (pull is not called then).
        if (!reader) {
          throw new Error("reader missing after start");
        }
        const { done, value } = await reader.read();
        // reader.cancel() settles a pinned read as {done: true}; surface
        // the abort as an error rather than a clean EOF so consumers do
        // not mistake a truncated read for the whole file.
        if (abortSignal?.aborted) {
          cleanupAbortForwarder();
          controller.error(new RuntimeErrorClass(`Read of ${filePath} aborted`, "file_io"));
          return;
        }
        if (done) {
          cleanupAbortForwarder();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        cleanupAbortForwarder();
        controller.error(
          new RuntimeErrorClass(
            `Failed to read file ${filePath}: ${getErrorMessage(err)}`,
            "file_io",
            err
          )
        );
      }
    },
    cancel: async (reason: unknown) => {
      cancelled = true;
      cleanupAbortForwarder();
      // Destroys the underlying node stream and closes the fd.
      await reader?.cancel(reason);
    },
  });
}

/**
 * Temp root of every host-local runtime (tempDir()): /tmp on Unix, TEMP on Windows.
 * Deliberately not os.tmpdir(): that follows TMPDIR (macOS /var/folders/...), and host-local
 * background-process records must live under one root that every backend on the host derives
 * the same way (localBgRecordsRoot in backgroundProcessExecutor).
 */
export function localRuntimeTempRoot(): string {
  return process.platform === "win32" ? (process.env.TEMP ?? "C:\\Temp") : "/tmp";
}

/** Capture host-local evidence without substituting the owner's birth. */
export function getLocalProcessEvidence(pid: number | undefined): HolderEvidence | undefined {
  if (pid === undefined) return undefined;
  return { pid, identity: { ...getSelfIdentity(), birth: linuxBirth(pid) } };
}

/**
 * The evidence of an exec's child, which records the signal that ended it. Its exit listener is
 * added before exec's own, so the signal is set when exitCode resolves. A plain field, not a
 * getter: the evidence outlives the exec, and a closure over the exec would keep it alive.
 */
function trackLocalChild(childProcess: ChildProcess): LocalChildProcess | undefined {
  const evidence: LocalChildProcess | undefined = getLocalProcessEvidence(childProcess.pid);
  if (evidence != null) {
    childProcess.once("exit", (_code, signal) => {
      evidence.exitSignal = signal;
    });
  }
  return evidence;
}

function throwIfAbortedBeforeExec(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new RuntimeErrorClass("Operation aborted before execution", "exec");
  }
}

/**
 * Spawns `bash -c script` through `start`, or sandbox-exec when `sandboxed` is set, and frees the
 * sandbox registration when the process fails to start, and when it ends unless `keepNetwork`
 * takes that over (ExecOptions.keepSandboxNetwork).
 */
function spawnWithSandbox<T extends ChildProcess>(
  sandboxed: AgentSandboxWrap | null,
  input: {
    bashPath: string;
    script: string;
    env: NodeJS.ProcessEnv;
    keepNetwork?: (release: () => void) => void;
  },
  start: (command: string, args: string[], env: NodeJS.ProcessEnv) => T
): T {
  if (sandboxed === null) return start(input.bashPath, ["-c", input.script], input.env);
  let proc: T;
  try {
    // Only the keys srt and sandboxToolEnv() add go on top of Xum's own env, so srt cannot
    // bring back a key that Xum strips.
    proc = start(sandboxed.command, sandboxed.args, {
      ...stripSandboxedChildEnv(input.env),
      ...sandboxed.env,
    });
  } catch (error) {
    sandboxed.dispose();
    throw error;
  }
  proc.once("error", sandboxed.dispose);
  if (input.keepNetwork === undefined) proc.once("exit", sandboxed.dispose);
  else input.keepNetwork(sandboxed.dispose);
  return proc;
}

/**
 * How long the process group of an exec lives: until its shell exits, which kills it, or with
 * ExecOptions.keepProcessGroup (Unix) until its last process exits (ExecStream.processGroup).
 */
interface ExecGroupLifetime {
  /** spawnWithSandbox's keepNetwork: who ends the sandbox's network allow list. */
  readonly keepNetwork: ((release: () => void) => void) | undefined;
  /** Runs at the shell's exit. */
  atShellExit(pid: number): void;
  /** Kills the group, on an abort or the timeout. */
  kill(child: ChildProcess, pid: number): void;
  /**
   * Starts watching the group of the spawned shell: the ExecStream field that names it, and when
   * an abort has nothing left to kill.
   */
  track(
    pid: number | undefined,
    shellExit: Promise<number>
  ): { field: Pick<ExecStream, "processGroup">; ended: Promise<unknown> };
}

function execGroupLifetime(options: ExecOptions): ExecGroupLifetime {
  return options.keepProcessGroup === true && hasProcessGroups()
    ? new KeptGroupLifetime(options.keepSandboxNetwork)
    : shellGroupLifetime(options.keepSandboxNetwork);
}

/** Every exec but a kept one: the shell's exit kills its group. */
function shellGroupLifetime(keepNetwork: ExecOptions["keepSandboxNetwork"]): ExecGroupLifetime {
  return {
    keepNetwork,
    // Kill the full process tree to prevent hangs when scripts spawn background jobs.
    //
    // On Unix we can kill the whole group via process.kill(-pid).
    // On Windows we must use taskkill to avoid leaking child processes.
    atShellExit: (pid) => killProcessTree(pid),
    kill: (_child, pid) => killProcessTree(pid),
    track: (_pid, shellExit) => ({ field: {}, ended: shellExit.catch(() => undefined) }),
  };
}

/** ExecOptions.keepProcessGroup: the group outlives its shell. */
class KeptGroupLifetime implements ExecGroupLifetime {
  private releaseNetwork: (() => void) | undefined;
  readonly keepNetwork: (release: () => void) => void;

  constructor(callerKeepsNetwork: ExecOptions["keepSandboxNetwork"]) {
    // The network allow list ends with the group, unless the caller ends it.
    this.keepNetwork = callerKeepsNetwork ?? ((release) => (this.releaseNetwork = release));
  }

  atShellExit(): void {
    // The processes the shell started run on.
  }

  kill(child: ChildProcess, pid: number): void {
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(pid);
      return;
    }
    // After the shell's exit another process can take its PID: signal only the group.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group drained.
    }
  }

  track(
    pid: number | undefined,
    shellExit: Promise<number>
  ): { field: Pick<ExecStream, "processGroup">; ended: Promise<unknown> } {
    // A shell that failed to spawn has no group.
    if (pid === undefined) return { field: {}, ended: shellExit.catch(() => undefined) };
    const processGroup = keptProcessGroup(new ProcessGroupCheck(pid), shellExit);
    void processGroup.drained.then(() => this.releaseNetwork?.());
    return { field: { processGroup }, ended: processGroup.drained };
  }
}

/**
 * The group of a shell run with ExecOptions.keepProcessGroup, watched for its drain from the
 * shell's exit. A shell that failed to start leaves no group to wait for.
 */
function keptProcessGroup(check: ProcessGroupCheck, shellExit: Promise<number>): ExecProcessGroup {
  let drain: ProcessGroupDrain | undefined;
  let failedToStart = false;
  return {
    pgid: check.pgid,
    drained: shellExit.then(
      () => {
        drain = watchProcessGroupDrain(check);
        return drain.drained;
      },
      () => {
        failedToStart = true;
      }
    ),
    isDrained: () => failedToStart || drain?.isDrained() === true,
    members: (limit) => listProcessGroupMembers(check.pgid, limit),
  };
}

function sandboxDenialsField(
  sandboxed: AgentSandboxWrap | null
): Pick<ExecStream, "sandboxDenials"> {
  if (sandboxed === null) return {};
  return {
    sandboxDenials: (failed: boolean) => agentSandboxDenialsAfterExit(sandboxed.commandId, failed),
  };
}

function killInitHook(proc: ChildProcess): void {
  if (proc.pid !== undefined) {
    killProcessTree(proc.pid);
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

/**
 * The folders a write must create to hold a file in `folder`, deepest first: `folder` and each
 * folder above it that is missing (ENOENT), up to the first entry that is not. The walk takes one
 * step per name at most, and a path too long for the file system (ENAMETOOLONG) is not missing,
 * so the walk keeps at most as many folders as a path of PATH_MAX holds: a request with thousands
 * of names past that costs one lstat.
 */
async function foldersToCreate(folder: string): Promise<string[]> {
  const missing: string[] = [];
  let each = folder;
  for (const _name of folder.split(path.sep)) {
    if (!(await isMissing(each))) break;
    missing.push(each);
    each = path.dirname(each);
  }
  return missing;
}

/** Whether nothing (no file, folder or link) is at `entry`, and a write may create it there. */
function isMissing(entry: string): Promise<boolean> {
  return fsPromises.lstat(entry).then(
    () => false,
    (error: unknown) => isErrnoWithCode(error, "ENOENT")
  );
}

/**
 * Removes the folders a failed write created (foldersToCreate's list, deepest first). Each goes
 * with rmdir, never a recursive rm, so a folder that a concurrent writer filled stays, and so do
 * the folders above it; a folder the write never reached is skipped.
 */
async function removeCreatedFolders(created: readonly string[]): Promise<void> {
  for (const folder of created) {
    await fsPromises.rmdir(folder).catch(() => undefined);
  }
}

/** The symlinks a write follows before it gives up, as Linux's own ELOOP limit does. */
const MAX_WRITE_SYMLINK_HOPS = 40;

/**
 * The file a write to `canonicalPath` (absolute) replaces: its realpath, so the write keeps every
 * symlink on the way. Rejects when the path names nothing (the write then creates the path).
 *
 * On POSIX this is realpath(3) walked by hand, one name at a time with lstat and readlink, because
 * Bun breaks both shortcuts: its fs.realpath turns a backslash, an ordinary name character there,
 * into a slash (Node keeps it), so under Bun (`xum run`, Terminal-Bench) a write to `a\b.txt`
 * overwrote `a/b.txt` when both existed; and its fs.createWriteStream drops a `..` with the name
 * before it, as path.normalize does, where the kernel would resolve a symlinked folder first. So
 * the walk applies each `..` to the part it has already resolved, and returns a path without one.
 */
async function writeTarget(canonicalPath: string): Promise<string> {
  if (path.sep !== "/") {
    return fsPromises.realpath(canonicalPath);
  }
  // The names still to walk, the next one last.
  const pending = canonicalPath.split("/").reverse();
  let resolved = "";
  let hops = 0;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const step = await walkName(resolved, name);
    if (typeof step === "string") {
      resolved = step;
      continue;
    }
    if (++hops > MAX_WRITE_SYMLINK_HOPS) {
      throw new Error(`Too many symlinks to write through: ${canonicalPath}`);
    }
    if (step.link.startsWith("/")) {
      resolved = "";
    }
    pending.push(...step.link.split("/").reverse());
  }
  return resolved === "" ? "/" : resolved;
}

/**
 * One name of writeTarget's walk from `resolved` (a path free of symlinks and `..`): the path it
 * leads to, or the link it names, whose own names the walk takes next.
 */
async function walkName(resolved: string, name: string): Promise<string | { link: string }> {
  if (name === "" || name === ".") {
    return resolved;
  }
  if (name === "..") {
    return resolved.slice(0, resolved.lastIndexOf("/"));
  }
  const next = `${resolved}/${name}`;
  return (await fsPromises.lstat(next)).isSymbolicLink()
    ? { link: await fsPromises.readlink(next) }
    : next;
}

// The PATH of Xum's own commands outside the agent sandbox: macOS System Integrity Protection
// keeps these folders read-only, also for extraWritePaths. /usr/local/bin is not one of them
// (Homebrew on Intel owns it).
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * Abstract base class for local runtimes (both WorktreeRuntime and LocalRuntime).
 *
 * Provides shared implementation for:
 * - exec() - Command execution with streaming I/O
 * - readFile() - File reading with streaming
 * - writeFile() - Atomic file writes with streaming
 * - stat() - File statistics
 * - resolvePath() - Path resolution with tilde expansion
 * - normalizePath() - Path normalization
 *
 * Subclasses must implement workspace-specific methods:
 * - getWorkspacePath()
 * - createWorkspace()
 * - initWorkspace()
 * - deleteWorkspace()
 * - renameWorkspace()
 * - forkWorkspace()
 */

export abstract class LocalBaseRuntime implements Runtime {
  /** Runtime.location. A prototype getter, so subclasses and Object.create doubles inherit it. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- a readonly field is set by the constructor, so Object.create(X.prototype) doubles (mcpServerManager.test.ts) would read undefined
  get location(): RuntimeLocation {
    return "local";
  }

  /**
   * The config path of the project whose agent resource limit binds this runtime's commands, or
   * undefined when it is not known; those commands get only the limit that all projects share.
   */
  protected agentCgroupProjectPath(): string | undefined {
    return undefined;
  }

  /** This runtime's workspace checkout, when it is known. */
  protected sandboxCheckoutRoot(): string | undefined {
    return undefined;
  }

  /**
   * `roots`, plus the checkout when the command works in it: the cwd of a workspace for a
   * sub-project is a folder inside the checkout, and git and edits there need the rest of it.
   */
  private withCheckoutRoot(cwd: string, roots: readonly string[] | undefined): string[] {
    const listed = [...(roots ?? [])];
    const checkout = this.sandboxCheckoutRoot();
    if (checkout === undefined) return listed;
    const inCheckout = [cwd, ...listed].some((root) =>
      isPathAtOrUnder(path.resolve(root), path.resolve(checkout))
    );
    return inCheckout ? [...listed, checkout] : listed;
  }

  /**
   * The bash and the env of a call that opts out of an agent sandbox that applies: approved bash
   * calls, MCP servers and Xum's own commands. Bash sources the file that BASH_ENV names before
   * the script, and it defines the exported bash functions (`BASH_FUNC_git%%`) whatever BASH_ENV
   * and PATH are, and either can run a file that a sandboxed command wrote in the workspace (Codex
   * review), so no opt-out keeps them. Each runs PROTECTED_BASH, and Xum's fixed scripts also skip
   * the inherited PATH, which can hold a folder that sandboxed commands write (an activated
   * <workspace>/.venv/bin), so a planted `rm` or `bash` never runs unsandboxed. This holds while the sandbox is on for any project: a
   * sandboxed command of one project can write those files for a call of another, and a runtime
   * for a new worktree's path finds no project at all (Codex review).
   */
  private sandboxOptOut(
    cwd: string,
    options: ExecOptions
  ): { bashPath: string; env: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv } {
    const inherited = { bashPath: getBashPath(), env: (env: NodeJS.ProcessEnv) => env };
    if (options.sandbox === undefined) return inherited;
    if (
      !this.sandboxOnAnywhere() &&
      !agentSandboxApplies(this, { cwd, otherProjectPaths: options.sandboxProjectPaths })
    ) {
      return inherited;
    }
    const withoutBashStartup = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
      ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("BASH_FUNC_"))),
      BASH_ENV: "",
    });
    if (options.sandbox === "off") return { bashPath: PROTECTED_BASH, env: withoutBashStartup };
    return {
      bashPath: PROTECTED_BASH,
      env: (env) => ({ ...withoutBashStartup(env), PATH: SYSTEM_PATH }),
    };
  }

  private sandboxOnAnywhere(): boolean {
    return this.location === "local" && process.platform === "darwin" && anyAgentSandboxEnabled();
  }

  async exec(command: string, options: ExecOptions): Promise<ExecStream> {
    const startTime = performance.now();

    throwIfAbortedBeforeExec(options.abortSignal);

    // Use the specified working directory (must be a specific workspace path)
    const cwd = options.cwd;

    // Check if working directory exists before spawning
    // This prevents confusing ENOENT errors from spawn()
    try {
      await fsPromises.access(cwd);
    } catch (err) {
      throw new RuntimeErrorClass(`Working directory does not exist: ${cwd}`, "exec", err);
    }
    // An abort during the check above fires no listener (none is added until after the spawn), so
    // without this second check the process would start and run to its end after the abort.
    throwIfAbortedBeforeExec(options.abortSignal);

    const optOut = this.sandboxOptOut(cwd, options);
    const bashPath = optOut.bashPath;

    // Match RemoteRuntime behavior: ensure non-interactive env vars are set inside the shell.
    //
    // Why not rely solely on `env`?
    // - On Windows, env var casing and shell startup state can be surprising.
    // - These are non-sensitive vars that we want to guarantee for git/editor safety.
    const nonInteractivePrelude = Object.entries(NON_INTERACTIVE_ENV_VARS)
      .map(([key, value]) => buildShellExport(key, value))
      .join("\n");

    // Expand host-side with the same semantics as local file I/O: expandTilde
    // routes ~/.xum (and legacy homes) through getXumHome, which in-shell $HOME
    // expansion would miss (XUM_ROOT, dev suffix), and relative values resolve
    // against the exec cwd, matching the shell's $PWD when the exports run.
    const pathEnvPrelude = Object.entries(options.pathEnv ?? {})
      .map(([key, value]) => buildShellExport(key, path.resolve(cwd, expandTilde(value))))
      .join("\n");
    const script = `${agentCgroupEnrollmentLineForProject(this.agentCgroupProjectPath())}${nonInteractivePrelude}\n${pathEnvPrelude}\n${command}`;

    const callerEnv = options.env ?? {};
    const { env: mergedEnv, path: effectivePath } = localExecEnv(
      callerEnv,
      options.hostEnv,
      options.unsetHostEnv
    );
    const childEnv = optOut.env({
      ...mergedEnv,
      ...NON_INTERACTIVE_ENV_VARS,
      PATH: effectivePath,
    });

    // Null when the sandbox is off, not on macOS, or the caller opts out. Throws (and runs
    // nothing) when the sandbox applies but cannot start: it never falls back to running
    // unsandboxed.
    const sandboxed = await this.wrapForSandbox(cwd, script, {
      bashPath,
      abortSignal: options.abortSignal,
      optOut: options.sandbox !== undefined,
      workspaceRoots: options.sandboxRoots,
      readPaths: options.sandboxReadPaths,
      scratchDir: callerEnv.XUM_SCRATCH_DIR,
      pathEnv: effectivePath,
      otherProjectPaths: options.sandboxProjectPaths,
      env: childEnv,
    });

    const groupLifetime = execGroupLifetime(options);
    const childProcess = spawnWithSandbox(
      sandboxed,
      { bashPath, script, env: childEnv, keepNetwork: groupLifetime.keepNetwork },
      (spawnCommand, spawnArgs, env): ChildProcessWithoutNullStreams =>
        spawn(spawnCommand, spawnArgs, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          // CRITICAL: Spawn as detached process group leader to enable cleanup of background processes.
          // When a bash script spawns background processes (e.g., `sleep 100 &`), we need to kill
          // the entire process group (including all backgrounded children) via process.kill(-pid).
          // NOTE: detached:true does NOT cause bash to wait for background jobs when using 'exit' event
          // instead of 'close' event. The 'exit' event fires when bash exits, ignoring background children.
          detached: true,
          // Prevent console window from appearing on Windows (WSL bash spawns steal focus otherwise)
          windowsHide: true,
        })
    );

    const localProcess = trackLocalChild(childProcess);

    // Wrap in DisposableProcess for automatic cleanup
    const disposable = new DisposableProcess(childProcess);

    // Convert Node.js streams to Web Streams. Not Readable.toWeb: on Bun 1.4.3 it can throw an
    // uncaught error when the bash tool cancels a reader on output overflow (nodeReadableToWeb).
    const stdout = nodeReadableToWeb(childProcess.stdout);
    const stderr = nodeReadableToWeb(childProcess.stderr);
    // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
    const stdin = Writable.toWeb(childProcess.stdin) as unknown as WritableStream<Uint8Array>;

    // No stream cleanup in DisposableProcess - streams close naturally when process exits
    // bash.ts handles cleanup after waiting for exitCode

    // Track if we killed the process due to timeout or abort
    let timedOut = false;
    let aborted = false;

    // Create promises for exit code and duration
    // Uses special exit codes (EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT) for expected error conditions
    const exitCode = new Promise<number>((resolve, reject) => {
      // Use 'exit' event instead of 'close' to handle background processes correctly.
      // The 'close' event waits for ALL child processes (including background ones) to exit,
      // which causes hangs when users spawn background processes like servers.
      // The 'exit' event fires when the main bash process exits, which is what we want.
      childProcess.on("exit", (code) => {
        // Clean up any background processes (process group cleanup), unless the group is kept
        // (ExecOptions.keepProcessGroup). This prevents zombie processes when scripts spawn
        // background tasks.
        if (childProcess.pid !== undefined) groupLifetime.atShellExit(childProcess.pid);

        // Check abort first (highest priority)
        if (aborted || options.abortSignal?.aborted) {
          resolve(EXIT_CODE_ABORTED);
          return;
        }
        // Check if we killed the process due to timeout
        if (timedOut) {
          resolve(EXIT_CODE_TIMEOUT);
          return;
        }
        resolve(code ?? 0);
        // Cleanup runs automatically via DisposableProcess
      });

      childProcess.on("error", (err) => {
        reject(new RuntimeErrorClass(`Failed to execute command: ${err.message}`, "exec", err));
      });
    });

    const duration = exitCode.then(() => performance.now() - startTime);
    const group = groupLifetime.track(childProcess.pid, exitCode);

    // Avoid unhandled promise rejections in fire-and-forget exec() callsites.
    // Callers that await these promises will still observe the rejection.
    void exitCode.catch(() => undefined);
    void duration.catch(() => undefined);

    // Register process group cleanup with DisposableProcess
    // This ensures ALL background children are killed when process exits
    disposable.addCleanup(() => {
      if (childProcess.pid === undefined) return;

      // Kill the full process tree (see shellGroupLifetime).
      groupLifetime.kill(childProcess, childProcess.pid);

      forceCloseStdio(childProcess);
    });

    // Handle abort signal
    const onAbort = () => {
      aborted = true;
      disposable[Symbol.dispose](); // Kill process and run cleanup
    };
    options.abortSignal?.addEventListener("abort", onAbort, { once: true });
    // An abort kills a kept group until it drains, after its shell's exit too.
    void group.ended.finally(() => {
      options.abortSignal?.removeEventListener("abort", onAbort);
    });

    // Handle timeout
    if (options.timeout !== undefined) {
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        disposable[Symbol.dispose](); // Kill process and run cleanup
      }, options.timeout * 1000);

      // The deadline lasts as long as the command's group: a kept group's (ExecOptions
      // .keepProcessGroup) processes are still the command after its shell exits. Past the
      // shell's exit the timer no longer keeps the host process alive.
      void exitCode.catch(() => undefined).finally(() => timeoutHandle.unref());
      void group.ended.finally(() => clearTimeout(timeoutHandle));
    }

    return {
      stdout,
      stderr,
      stdin,
      exitCode,
      duration,
      localProcess,
      ...sandboxDenialsField(sandboxed),
      ...group.field,
    };
  }

  agentSandboxPolicy(input: AgentSandboxPolicyInput): AgentSandboxPolicy | null {
    // Devcontainer commands run in the container, which the macOS sandbox does not cover.
    if (this.location !== "local" || process.platform !== "darwin") return null;
    const settings = agentSandboxSettingsFor(
      this.agentCgroupProjectPath(),
      input.otherProjectPaths
    );
    if (settings === null) return null;
    return buildStrictestAgentSandboxPolicy(settings, {
      ...input,
      workspaceRoots: this.withCheckoutRoot(input.cwd, input.workspaceRoots),
    });
  }

  /** The sandboxed spawn of `script` in `cwd`, or null; see wrapForAgentSandbox(). */
  protected async wrapForSandbox(
    cwd: string,
    script: string,
    options: WrapForAgentSandboxOptions
  ): Promise<AgentSandboxWrap | null> {
    if (this.location !== "local") return null;
    try {
      const sandboxed = await wrapForAgentSandbox(this.agentCgroupProjectPath(), cwd, script, {
        ...options,
        workspaceRoots: this.withCheckoutRoot(cwd, options.workspaceRoots),
      });
      // Nothing spawns it, so nothing else frees its network list registration.
      if (options.abortSignal?.aborted) sandboxed?.dispose();
      throwIfAbortedBeforeExec(options.abortSignal);
      return sandboxed;
    } catch (error) {
      if (error instanceof RuntimeErrorClass) throw error;
      throwIfAbortedBeforeExec(options.abortSignal);
      throw new RuntimeErrorClass(getErrorMessage(error), "exec", error);
    }
  }

  /** wrapForSandbox() for the init hook, which logs a sandbox that cannot start and runs nothing. */
  private async wrapInitHookForSandbox(
    workspacePath: string,
    script: string,
    initLogger: InitLogger,
    options: WrapForAgentSandboxOptions
  ): Promise<{ ok: true; sandboxed: AgentSandboxWrap | null } | { ok: false }> {
    try {
      return { ok: true, sandboxed: await this.wrapForSandbox(workspacePath, script, options) };
    } catch (error) {
      initLogger.logStderr(`Error running init hook: ${getErrorMessage(error)}`);
      initLogger.logComplete(options.abortSignal?.aborted ? EXIT_CODE_ABORTED : -1);
      return { ok: false };
    }
  }

  readFile(
    filePath: string,
    abortSignal?: AbortSignal,
    options?: ReadFileOptions
  ): ReadableStream<Uint8Array> {
    const resolvedPath = path.resolve(expandTilde(filePath));
    if (options?.requireRegularFile) {
      return wrapNodeReadable(
        filePath,
        () => openRegularFileStream(filePath, resolvedPath, abortSignal),
        abortSignal
      );
    }
    // Default: exactly the historical fs.createReadStream(path). FIFOs, devices
    // and sockets keep their native semantics here, including a kernel-blocking
    // open() on a writer-less FIFO — callers that cannot tolerate that opt in
    // to requireRegularFile above.
    const nodeStream = fs.createReadStream(resolvedPath);
    return wrapNodeReadable(filePath, () => nodeStream, abortSignal);
  }

  writeFile(filePath: string, _abortSignal?: AbortSignal): WritableStream<Uint8Array> {
    // Note: _abortSignal ignored for local operations (fast, no need for cancellation)
    const canonicalPath = path.resolve(expandTilde(filePath));
    let tempPath: string;
    let writer: WritableStreamDefaultWriter<Uint8Array>;
    let resolvedPath: string;
    let originalMode: number | undefined;
    // A write that fails leaves no folder of its own: its temp file goes, then the folders it
    // created (the file-tool path oracle's failed-write law).
    let createdFolders: string[] = [];
    const failWrite = async (error: unknown): Promise<never> => {
      await fsPromises.unlink(tempPath).catch(() => undefined);
      await removeCreatedFolders(createdFolders);
      throw error;
    };

    return new WritableStream<Uint8Array>({
      async start() {
        // Resolve symlinks to write through them (preserves the symlink)
        try {
          resolvedPath = await writeTarget(canonicalPath);
          // Save original permissions to restore after write
          const stat = await fsPromises.stat(resolvedPath);
          originalMode = stat.mode;
        } catch {
          resolvedPath = canonicalPath;
          originalMode = undefined;
        }

        // Create parent directories if they don't exist, then open the temp file. Node refuses
        // a NUL in the file's name only here, after the folders exist, so a failure removes them.
        const parentDir = path.dirname(resolvedPath);
        createdFolders = await foldersToCreate(parentDir);
        try {
          await fsPromises.mkdir(parentDir, { recursive: true });
          // Use a unique temp path so parallel writers never race on the same
          // intermediate file before the final atomic rename.
          tempPath = getAtomicWriteTempPath(resolvedPath);
          const nodeStream = fs.createWriteStream(tempPath);
          const webStream = Writable.toWeb(nodeStream) as WritableStream<Uint8Array>;
          writer = webStream.getWriter();
        } catch (error) {
          await removeCreatedFolders(createdFolders);
          throw error;
        }
      },
      async write(chunk: Uint8Array) {
        await writer.write(chunk).catch(failWrite);
      },
      async close() {
        // Close the writer and rename to final location
        await writer.close().catch(failWrite);
        try {
          // If we have original permissions, apply them to temp file before rename
          if (originalMode !== undefined) {
            await fsPromises.chmod(tempPath, originalMode);
          }
          await fsPromises.rename(tempPath, resolvedPath);
        } catch (err) {
          await failWrite(
            new RuntimeErrorClass(
              `Failed to write file ${filePath}: ${getErrorMessage(err)}`,
              "file_io",
              err
            )
          );
        }
      },
      async abort(reason?: unknown) {
        // Clean up temp file on abort
        await writer.abort();
        try {
          await fsPromises.unlink(tempPath);
        } catch {
          // Ignore errors cleaning up temp file
        }
        await removeCreatedFolders(createdFolders);
        throw new RuntimeErrorClass(
          `Failed to write file ${filePath}: ${String(reason)}`,
          "file_io"
        );
      },
    });
  }

  async stat(filePath: string, _abortSignal?: AbortSignal): Promise<FileStat> {
    // Note: _abortSignal ignored for local operations (fast, no need for cancellation)
    const resolvedPath = path.resolve(expandTilde(filePath));
    try {
      const stats = await fsPromises.stat(resolvedPath);
      return {
        size: stats.size,
        modifiedTime: stats.mtime,
        isDirectory: stats.isDirectory(),
      };
    } catch (err) {
      throw new RuntimeErrorClass(
        `Failed to stat ${filePath}: ${getErrorMessage(err)}`,
        "file_io",
        err
      );
    }
  }

  async ensureDir(dirPath: string, abortSignal?: AbortSignal): Promise<void> {
    if (abortSignal?.aborted) {
      throw new RuntimeErrorClass("Operation aborted before directory creation", "file_io");
    }
    const resolvedPath = path.resolve(expandTilde(dirPath));
    try {
      await fsPromises.mkdir(resolvedPath, { recursive: true });
    } catch (err) {
      throw new RuntimeErrorClass(
        `Failed to create directory ${dirPath}: ${getErrorMessage(err)}`,
        "file_io",
        err
      );
    }
  }

  resolvePath(filePath: string): Promise<string> {
    // Expand tilde to actual home directory path
    const expanded = expandTilde(filePath);

    // Resolve to absolute path (handles relative paths like "./foo")
    return Promise.resolve(path.resolve(expanded));
  }

  normalizePath(targetPath: string, basePath: string): string {
    // For local runtime, use Node.js path resolution (`.` resolves to basePath itself).
    // Expand tildes before resolving (~ is not expanded by path.resolve)
    const expanded = expandTilde(targetPath.trim());
    return path.resolve(basePath, expanded);
  }

  // Abstract methods that subclasses must implement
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

  /**
   * Get the runtime's temp directory.
   * Uses OS temp dir on local systems.
   */
  tempDir(): Promise<string> {
    return Promise.resolve(localRuntimeTempRoot());
  }

  getXumHome(): string {
    return "~/.xum";
  }

  /**
   * Local runtimes are always ready.
   */
  ensureReady(): Promise<EnsureReadyResult> {
    return Promise.resolve({ ready: true });
  }

  protected initLocalWorkspace(params: WorkspaceInitParams, runtimeType: "local" | "worktree") {
    return runWorkspaceInitHook({
      params,
      runtimeType,
      findHookRelativePath: () => findInitHookRelativePath(this, params.workspacePath),
      runHook: ({ hookRelativePath, xumEnv, initLogger, abortSignal }) =>
        this.runInitHook(
          params.workspacePath,
          this.normalizePath(hookRelativePath, params.workspacePath),
          xumEnv,
          initLogger,
          abortSignal
        ),
    });
  }

  /**
   * Helper to run .xum/init hook if it exists and is executable.
   * Shared between WorktreeRuntime and LocalRuntime.
   * @param workspacePath - Path to the workspace directory
   * @param xumEnv - Canonical XUM_ variables plus legacy MUX_ aliases
   * @param initLogger - Logger for streaming output
   * @param abortSignal - Optional abort signal
   */
  protected async runInitHook(
    workspacePath: string,
    hookPath: string,
    xumEnv: Record<string, string>,
    initLogger: InitLogger,
    abortSignal?: AbortSignal
  ): Promise<void> {
    initLogger.logStep(`Running init hook: ${hookPath}`);

    if (abortSignal?.aborted) {
      initLogger.logComplete(EXIT_CODE_ABORTED);
      return;
    }

    const loggers = createLineBufferedLoggers(initLogger);
    const bashPath = getBashPath();
    const script = `${agentCgroupEnrollmentLineForProject(this.agentCgroupProjectPath())}${shellQuote(hookPath)}`;
    const hookEnv: NodeJS.ProcessEnv = { ...process.env, ...xumEnv };
    // The init hook is agent-reachable (a repo file), so it runs in the sandbox like bash does.
    const wrap = await this.wrapInitHookForSandbox(workspacePath, script, initLogger, {
      bashPath,
      abortSignal,
      // No scratchDir: the init hook gets none from Xum, so an XUM_SCRATCH_DIR here is a secret.
      pathEnv: hookEnv.PATH,
      env: hookEnv,
    });
    if (!wrap.ok) return;

    return new Promise<void>((resolve) => {
      const proc = spawnWithSandbox(
        wrap.sandboxed,
        { bashPath, script, env: hookEnv },
        (command, args, env) =>
          spawn(command, args, {
            cwd: workspacePath,
            stdio: ["ignore", "pipe", "pipe"],
            env,
            // Prevent console window from appearing on Windows
            windowsHide: true,
            // Spawn as a detached process group leader so we can reliably cancel the hook.
            detached: true,
          })
      );

      let aborted = false;

      const onAbort = () => {
        aborted = true;
        killInitHook(proc);
      };

      abortSignal?.addEventListener("abort", onAbort, { once: true });
      if (abortSignal?.aborted) {
        onAbort();
      }

      proc.stdout.on("data", (data: Buffer) => {
        loggers.stdout.append(data.toString());
      });

      proc.stderr.on("data", (data: Buffer) => {
        loggers.stderr.append(data.toString());
      });

      proc.on("close", (code) => {
        abortSignal?.removeEventListener("abort", onAbort);

        // Flush any remaining buffered output
        loggers.stdout.flush();
        loggers.stderr.flush();

        initLogger.logComplete(aborted || abortSignal?.aborted ? EXIT_CODE_ABORTED : (code ?? 0));
        resolve();
      });

      proc.on("error", (err) => {
        abortSignal?.removeEventListener("abort", onAbort);

        if (aborted || abortSignal?.aborted) {
          initLogger.logComplete(EXIT_CODE_ABORTED);
          resolve();
          return;
        }

        initLogger.logStderr(`Error running init hook: ${err.message}`);
        initLogger.logComplete(-1);
        resolve();
      });
    });
  }
}
