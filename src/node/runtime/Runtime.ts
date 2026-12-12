import type { RuntimeConfig, RuntimeMode } from "@/common/types/runtime";
import type { RuntimeStatusEvent as StreamRuntimeStatusEvent } from "@/common/types/stream";
import type { Result } from "@/common/types/result";
import type { HolderEvidence } from "@/node/utils/concurrency/processLiveness";
import type { ProcessGroupMembers } from "@/node/utils/processGroup";
import type {
  AgentSandboxPolicy,
  AgentSandboxPolicyInput,
} from "@/node/runtime/sandbox/agentSandboxTargets";

/**
 * Runtime abstraction for executing tools in different environments.
 *
 * DESIGN PRINCIPLE: Keep this interface minimal and low-level.
 * - Prefer streaming primitives over buffered APIs
 * - Implement shared helpers (utils/runtime/) that work across all runtimes
 * - Avoid duplicating helper logic in each runtime implementation
 *
 * This interface allows tools to run locally, in Docker containers, over SSH, etc.
 */

/**
 * PATH TERMINOLOGY & HIERARCHY
 *
 * srcBaseDir (base directory for all workspaces):
 *   - Where mux stores ALL workspace directories
 *   - Local: ~/.xum/src (tilde expanded to full path by LocalRuntime)
 *   - SSH: /home/user/workspace (tilde paths are allowed and are resolved before use)
 *
 * Workspace Path Computation:
 *   {srcBaseDir}/{projectName}/{workspaceName}
 *
 *   - projectName: basename(projectPath)
 *     Example: "/Users/me/git/my-project" → "my-project"
 *
 *   - workspaceName: branch name or custom name
 *     Example: "feature-123" or "main"
 *
 * Full Example (Local):
 *   srcBaseDir:    ~/.xum/src (expanded to /home/user/.mux/src)
 *   projectPath:   /Users/me/git/my-project (local git repo)
 *   projectName:   my-project (extracted)
 *   workspaceName: feature-123
 *   → Workspace:   /home/user/.mux/src/my-project/feature-123
 *
 * Full Example (SSH):
 *   srcBaseDir:    /home/user/workspace (absolute path required)
 *   projectPath:   /Users/me/git/my-project (local git repo)
 *   projectName:   my-project (extracted)
 *   workspaceName: feature-123
 *   → Workspace:   /home/user/workspace/my-project/feature-123
 */

/**
 * Options for executing a command
 */
export interface ExecOptions {
  /** Working directory for command execution */
  cwd: string;
  /** Environment variables to inject */
  env?: Record<string, string>;
  /** Host-namespace paths to translate before exposing them as environment variables. */
  pathEnv?: Record<string, string>;
  /**
   * Base environment taken from the Xum host process before `env` is applied.
   * "inherit" (default) passes all of process.env; "minimal" passes only
   * pickMinimalChildEnv's allowlist (#6509: managed plugin stdio MCP servers
   * must not inherit the user's shell secrets). Only host-local runtimes read the
   * host environment, so remote runtimes ignore this field.
   */
  hostEnv?: "inherit" | "minimal";
  /**
   * Host variables the command must not inherit (the instance API token in bash with the
   * `xum tool` bridge). Only host-local runtimes read the host environment.
   */
  unsetHostEnv?: readonly string[];
  /**
   * Timeout in seconds.
   *
   * When provided, prevents zombie processes by ensuring spawned processes are killed.
   * Even long-running commands should have a reasonable upper bound (e.g., 3600s for 1 hour).
   *
   * When omitted, no timeout is applied - use only for internal operations like
   * spawning background processes that are designed to run indefinitely.
   */
  timeout?: number;
  /** Abort signal for cancellation */
  abortSignal?: AbortSignal;
  /** Force PTY allocation (SSH only - adds -t flag) */
  forcePTY?: boolean;
  /**
   * Runs the command outside the macOS agent sandbox (local runtimes only). "off" is for MCP
   * servers, which the user configured and which start outside the sandbox, a bash call the
   * user approved to run outside it once, and Xum's own git that the sandbox would block: the
   * submodule checkout when Xum creates a worktree, which needs the user's PATH (git-lfs).
   * "internal" is for fixed Xum-internal scripts that never run agent or repo code (plan file
   * moves, temp cleanup, skill path probes, the removal of a patch dry-run worktree): while the
   * sandbox is on for any project they take bash and their tools from the system folders,
   * because the inherited PATH can hold a folder that sandboxed commands write. Agent-reachable
   * paths (bash, background bash, tool hooks, the init hook, web_fetch) never set it otherwise.
   */
  sandbox?: "off" | "internal";
  /**
   * Workspace folders the sandbox opens like cwd: the checkouts of a multi-project workspace, or
   * the workspace of a background command that starts in /tmp and cd's into it.
   */
  sandboxRoots?: string[];
  /**
   * Files the sandbox also opens for reads, like extraReadPaths: the chat transcript that a Cursor
   * hook gets in `transcript_path`, which is in Xum's home folder, and a tool hook's payload files.
   */
  sandboxReadPaths?: string[];
  /**
   * The projects of a multi-project workspace: a command there can change each checkout, so the
   * sandbox applies the strictest of their settings.
   */
  sandboxProjectPaths?: string[];
  /**
   * Hands the end of the sandbox's network allow list to the caller (local runtimes, when the
   * sandbox applies). Without it the list ends when the command's shell exits, so a command that
   * leaves a process running after that (background bash) passes this and calls `release` once
   * that process ends. `release` may run more than once.
   */
  keepSandboxNetwork?: (release: () => void) => void;
  /**
   * Leaves the processes the command's shell starts in its process group (`sleep 2 &`) running
   * after the shell exits, as a terminal does, and returns ExecStream.processGroup to wait for
   * them. An abort kills the group until it drains, and the sandbox's network allow list lasts
   * until then. Host-local Unix runtimes only; others ignore it and kill the group at the exit.
   */
  keepProcessGroup?: boolean;
}

/** The process group of a command run with ExecOptions.keepProcessGroup. */
export interface ExecProcessGroup {
  /** The group ID: the shell's PID (exec spawns the shell detached). */
  readonly pgid: number;
  /** Resolves once the shell exited and no live process is left in its group. Never rejects. */
  readonly drained: Promise<void>;
  /** Whether the last check found the group drained. */
  isDrained(): boolean;
  /** Up to `limit` of the group's live processes, and their count. */
  members(limit: number): Promise<ProcessGroupMembers>;
}

export type BackgroundMonitorProbeResult<T> =
  | { success: true; value: T }
  | { success: false; error: string };

/** Host-local evidence of a child process, and how it ended once it exited. */
export interface LocalChildProcess extends HolderEvidence {
  /**
   * Set when the child exits: the signal that ended it, else null. A local exec reports a signal
   * death as exit code 0, so a migrated handle's exitedBySignal reads the signal here.
   */
  exitSignal?: NodeJS.Signals | null;
}

/**
 * Handle to a background process.
 * Abstracts away whether process is local or remote.
 *
 * Output is written directly to a unified output.log file by shell redirection.
 * This handle is for lifecycle management and output directory operations.
 */
export interface BackgroundHandle {
  /** Output directory containing output.log, meta.json, exit_code */
  readonly outputDir: string;
  /** Host-local process evidence retained after exit. */
  readonly localProcess?: LocalChildProcess;

  /**
   * Get the exit code if the process has exited.
   * Returns null if still running.
   * Async because SSH needs to read remote exit_code file.
   */
  getExitCode(): Promise<number | null>;

  /** Strict exit-code probe used only by monitor polling. */
  getExitCodeForMonitor?(): Promise<BackgroundMonitorProbeResult<number | null>>;

  /**
   * After exit: whether the handle has evidence that a signal ended the process, whatever exit
   * code it recorded. False without evidence, including when the evidence cannot be read.
   */
  exitedBySignal(): Promise<boolean>;

  /**
   * Terminate the process (SIGTERM → wait → SIGKILL).
   */
  terminate(): Promise<void>;

  /**
   * Clean up resources (called after process exits or on error).
   */
  dispose(): Promise<void>;

  /**
   * Write meta.json to the output directory.
   */
  writeMeta(metaJson: string): Promise<void>;

  /**
   * Get the current size of output.log in bytes.
   * Used to tail output without reading the entire file.
   */
  getOutputFileSize(): Promise<number>;

  /**
   * Read output from output.log at the given byte offset.
   * Returns the content read and the new offset (for incremental reads).
   * Works on both local and SSH runtimes by using runtime.exec() internally.
   * With `maxBytes`, loads at most that many bytes (plus up to 3 to finish a UTF-8 character),
   * so paging through a large log reads each byte from disk once. Such a bounded read also holds
   * back an incomplete UTF-8 character at its end (a running process can write one in two
   * writes), unless `final` says no more output can complete it (the drain after exit).
   */
  readOutput(
    offset: number,
    maxBytes?: number,
    options?: OutputReadOptions
  ): Promise<BackgroundOutputRead>;

  /** Strict output probe used only by monitor polling. */
  readOutputForMonitor?(
    offset: number
  ): Promise<BackgroundMonitorProbeResult<{ content: string; newOffset: number }>>;
}

/** Options of BackgroundHandle.readOutput. */
export interface OutputReadOptions {
  /** No more output can come (the drain after exit): take an incomplete character too. */
  final?: boolean;
}

/** One read of a background process's output.log. */
export interface BackgroundOutputRead {
  /** The bytes from the requested offset up to newOffset, decoded as UTF-8. */
  content: string;
  newOffset: number;
  /** The file size the read saw: newOffset < fileSize when a bounded read left output unread. */
  fileSize: number;
}

/**
 * Streaming result from executing a command
 */
export interface ExecStream {
  /** Host-local child identity for later migration and liveness checks. */
  localProcess?: LocalChildProcess;
  /** Standard output stream */
  stdout: ReadableStream<Uint8Array>;
  /** Standard error stream */
  stderr: ReadableStream<Uint8Array>;
  /** Standard input stream */
  stdin: WritableStream<Uint8Array>;
  /** Promise that resolves with exit code when process completes */
  exitCode: Promise<number>;
  /** Promise that resolves with wall clock duration in milliseconds */
  duration: Promise<number>;
  /**
   * Set when the command runs in the macOS agent sandbox: what the sandbox blocked, read once the
   * command exited. `failed` allows a short bounded wait for the system log.
   */
  sandboxDenials?: (failed: boolean) => Promise<string[]>;
  /** Set for a command run with ExecOptions.keepProcessGroup on a runtime that keeps it. */
  processGroup?: ExecProcessGroup;
}

/**
 * File statistics
 */
export interface FileStat {
  /** File size in bytes */
  size: number;
  /** Last modified time */
  modifiedTime: Date;
  /** True if path is a directory (false implies regular file for our purposes) */
  isDirectory: boolean;
}

/**
 * Optional constraints for Runtime.readFile. Absent ⇒ every runtime reads exactly as before
 * (FIFOs, devices and sockets stream with their native semantics).
 */
export interface ReadFileOptions {
  /**
   * Refuse anything that is not a regular file (or a symlink to one) with a `file_io`
   * RuntimeError whose message contains "not a regular file".
   *
   * Why: a plain open() of a FIFO with no writer blocks in the kernel; in Node that parks a
   * libuv threadpool worker, and a handful of such reads (plan-file readers all hit the same
   * path) exhaust the pool so unrelated fs/DNS/zlib work stalls process-wide. An abort signal
   * cannot settle a kernel-blocked open — only a nonblocking acquisition can. The check is done
   * on the ACQUIRED descriptor (fstat / `/dev/fd/N`), never as a stat-then-open pre-check, so a
   * path swapped between check and read cannot change what is streamed.
   *
   * Acquisition: on POSIX, local runtimes open with O_NONBLOCK, so a FIFO cannot block it.
   * Exec-backed runtimes open inside the exec's shell after an advisory precheck: a path replaced
   * by a writer-less FIFO between precheck and open can still block that shell, as the plain
   * `cat` did for any FIFO (cleanup bounds: see buildRegularFileReadCommand).
   */
  requireRegularFile?: boolean;
}

/**
 * Logger for streaming workspace initialization events to frontend.
 * Used to report progress during workspace creation and init hook execution.
 */
export interface InitLogger {
  /** Log a creation step (e.g., "Creating worktree", "Syncing files") */
  logStep(message: string): void;
  logProgress?(label: string, percent: number): void;
  /** Log stdout line from init hook */
  logStdout(line: string): void;
  /** Log stderr line from init hook */
  logStderr(line: string): void;
  /** Report init hook completion */
  logComplete(exitCode: number): void;
  /** Signal that the init hook is about to run (starts timeout window). */
  enterHookPhase?(): void;
}

/**
 * Parameters for workspace creation
 */
export interface WorkspaceCreationParams {
  /** Absolute path to project directory on local machine */
  projectPath: string;
  /** Branch name to checkout in workspace */
  branchName: string;
  /** Trunk branch to base new branches on */
  trunkBranch: string;
  /** Directory name to use for workspace (typically branch name) */
  directoryName: string;
  /** Optional explicit start point (commit/branch/ref) for the checkout branch. */
  startPoint?: string;
  /**
   * When true, skip origin fetch / fast-forward logic and preserve the requested start point.
   * Used for deterministic restore flows.
   */
  skipRemoteSync?: boolean;
  /** Optional persisted workspace path override for legacy layouts. */
  workspacePathOverride?: string;
  /** Logger for streaming creation progress and init hook output */
  initLogger: InitLogger;
  /** Optional abort signal for cancellation */
  abortSignal?: AbortSignal;
  /** Optional environment variables for checkout-time auth or transport settings */
  env?: Record<string, string>;
  /** Whether the project is trusted — when false, git hooks are disabled */
  trusted?: boolean;
  /**
   * Return once the checkout is reserved and leave populating its files (and any origin fetch)
   * to materializeWorkspace(), so that work streams to a workspace that is already announced.
   * Runtimes whose creation never populates files ignore this.
   */
  deferMaterialization?: boolean;
}

/** Creation-time decisions materializeWorkspace() needs to finish a deferred checkout. */
export interface PendingMaterialization {
  /** The branch already existed and should fast-forward to origin/<trunkBranch> once checked out. */
  fastForwardFromOrigin: boolean;
  /**
   * Set when the reservation skipped the origin fetch so the workspace could be announced
   * without waiting on the network: materializeWorkspace() fetches origin/<trunkBranch> before
   * the checkout and then updates the branch.
   */
  deferredOriginSync?: {
    /** The branch existed before this creation; it fast-forwards after the checkout. */
    existingBranch: boolean;
    /**
     * Tip of the branch this creation made from the trunk. The branch moves to the fetched
     * origin/<trunkBranch> only while it still points here. Absent when nothing may move it
     * (an existing branch, or an explicit start point).
     */
    createdBranchTip?: string;
    /** The created branch started from origin/<trunkBranch>, so its upstream is already set. */
    createdFromOrigin: boolean;
  };
}

/** Init params for materializeWorkspace(), plus how far a cancellation may reach. */
export interface WorkspaceMaterializeParams extends WorkspaceInitParams {
  /**
   * When given, the only signal the file checkout honours; abortSignal still cancels every
   * later phase, so an owner that keeps a cancelled checkout gets whole files.
   */
  checkoutAbortSignal?: AbortSignal;
}

/**
 * Result from workspace creation
 */
export interface WorkspaceCreationResult {
  success: boolean;
  /** Absolute path to workspace (local path for LocalRuntime, remote path for SSHRuntime) */
  workspacePath?: string;
  error?: string;
  /** Set when deferMaterialization left populating the checkout to materializeWorkspace(). */
  pendingMaterialization?: PendingMaterialization;
  /** This creation made the branch, so undoing the creation may delete it (#4745). */
  createdBranch?: boolean;
}

/**
 * Parameters for workspace initialization
 */
export interface WorkspaceInitParams {
  /** Absolute path to project directory on local machine */
  projectPath: string;
  /** Branch name to checkout in workspace */
  branchName: string;
  /** Trunk branch to base new branches on */
  trunkBranch: string;
  /** Absolute path to workspace (from createWorkspace result) */
  workspacePath: string;
  /** Logger for streaming initialization progress and output */
  initLogger: InitLogger;
  /** Optional abort signal for cancellation */
  abortSignal?: AbortSignal;
  /** Environment variables to inject (MUX_ vars + secrets) */
  env?: Record<string, string>;

  /**
   * When true, skip running the project's .xum/init hook.
   *
   * NOTE: This skips only hook execution, not runtime provisioning.
   */
  skipInitHook?: boolean;
  /** Whether the project is trusted — when false, git hooks are disabled */
  trusted?: boolean;
}

/**
 * Result from workspace initialization
 */
export interface WorkspaceInitResult {
  success: boolean;
  error?: string;
}

/**
 * Parameters for forking an existing workspace
 */
export interface WorkspaceForkParams {
  /** Project root path (local path) */
  projectPath: string;
  /** Name of the source workspace to fork from */
  sourceWorkspaceName: string;
  /** Name for the new workspace */
  newWorkspaceName: string;
  /** Logger for streaming initialization events */
  initLogger: InitLogger;
  /** Signal to abort long-running operations (e.g. cp -R -P or git worktree add) */
  abortSignal?: AbortSignal;
  /** Optional environment variables for checkout-time auth or transport settings */
  env?: Record<string, string>;
  /** Whether the project is trusted — when false, git hooks are disabled */
  trusted?: boolean;
}

/**
 * Result of forking a workspace
 */
export interface WorkspaceForkResult {
  /** Whether the fork operation succeeded */
  success: boolean;
  /** Path to the new workspace (if successful) */
  workspacePath?: string;
  /** Branch that was forked from */
  sourceBranch?: string;
  /** This fork made the new branch, so undoing the fork may delete it (#4775). */
  createdBranch?: boolean;
  /** Error message (if failed) */
  error?: string;
  /** Runtime config for the forked workspace (if different from source) */
  forkedRuntimeConfig?: RuntimeConfig;
  /** Updated runtime config for source workspace (e.g., mark as shared) */
  sourceRuntimeConfig?: RuntimeConfig;
  /**
   * When true and success=false, don't fall back to createWorkspace.
   * Use when the runtime provisions shared infrastructure that subagents must share.
   */
  failureIsFatal?: boolean;
}

/**
 * Flags that control workspace creation behavior in WorkspaceService.
 * Allows runtimes to customize the create flow without WorkspaceService
 * needing runtime-specific conditionals.
 */
export interface RuntimeCreateFlags {
  /**
   * Skip srcBaseDir resolution before createWorkspace.
   * Use when runtime access doesn't exist until postCreateSetup (e.g., Coder).
   */
  deferredRuntimeAccess?: boolean;

  /**
   * Use config-level collision detection instead of runtime.createWorkspace.
   * Use when createWorkspace can't detect existing workspaces (host doesn't exist).
   */
  configLevelCollisionDetection?: boolean;
}

/**
 * Runtime status update payload for ensureReady progress.
 *
 * Derived from the stream schema type to keep phase/runtimeType/detail consistent
 * across backend + frontend.
 */
export type RuntimeStatusEvent = Pick<StreamRuntimeStatusEvent, "phase" | "runtimeType" | "detail">;

/**
 * Callback for runtime status updates during ensureReady().
 */
export type RuntimeStatusSink = (status: RuntimeStatusEvent) => void;

/**
 * Options for ensureReady().
 */
export interface EnsureReadyOptions {
  /**
   * Callback to emit runtime-status events for UX feedback.
   * Coder uses this to show "Starting Coder workspace..." during boot.
   */
  statusSink?: RuntimeStatusSink;

  /**
   * Abort signal to cancel long-running operations.
   */
  signal?: AbortSignal;
}

/**
 * Result of ensureReady().
 * Distinguishes between permanent failures (runtime_not_ready) and
 * transient failures (runtime_start_failed) for retry logic.
 */
export type EnsureReadyResult =
  | { ready: true }
  | {
      ready: false;
      error: string;
      errorType: "runtime_not_ready" | "runtime_start_failed";
    };

/**
 * Shared error message for missing repositories during runtime readiness checks.
 */
export const WORKSPACE_REPO_MISSING_ERROR = "Workspace setup incomplete: repository not found.";

/** See Runtime.location. */
export type RuntimeLocation = "local" | "devcontainer" | "remote";

/** Same answer as `runtime instanceof LocalBaseRuntime` (local, worktree, devcontainer). */
export function isLocalBaseRuntime(runtime: Runtime | undefined): boolean {
  return runtime?.location === "local" || runtime?.location === "devcontainer";
}

/** Same answer as `runtime instanceof RemoteRuntime` (SSH, Coder SSH, Docker). */
export function isRemoteRuntime(runtime: Runtime | undefined): boolean {
  return runtime?.location === "remote";
}

/**
 * Runtime interface - minimal, low-level abstraction for tool execution environments.
 *
 * All methods return streaming primitives for memory efficiency.
 * Use helpers in utils/runtime/ for convenience wrappers (e.g., readFileString, execBuffered).
 */
export interface Runtime {
  /**
   * Flags that control workspace creation behavior.
   * If not provided, defaults to standard behavior (no flags set).
   */
  readonly createFlags?: RuntimeCreateFlags;
  /**
   * The runtime family, for code that branches on it without importing a runtime class
   * (agent-loop files may not: local/no-host-imports). LocalBaseRuntime gives "local",
   * DevcontainerRuntime (a LocalBaseRuntime) gives "devcontainer", and RemoteRuntime gives
   * "remote", as prototype getters that subclasses and Object.create doubles inherit.
   * MultiProjectRuntime and object doubles leave it absent, as instanceof is false for them.
   */
  readonly location?: RuntimeLocation;
  /**
   * The macOS agent sandbox policy of a command of this runtime in `input.cwd`, or null when no
   * sandbox applies (off, not macOS, or not a Local or Worktree runtime). File tools check paths
   * against it, so they follow the same rules as the shell. Throws AgentSandboxStartError when
   * the sandbox applies but no safe policy exists for `input.cwd`.
   */
  agentSandboxPolicy?(input: AgentSandboxPolicyInput): AgentSandboxPolicy | null;
  /**
   * The runtime type of a workspace config (`ssh`, `docker`, `devcontainer`), for text that names
   * the runtime to a user or a model. SSHRuntime (and CoderSSHRuntime), DockerRuntime and
   * DevcontainerRuntime give it as prototype getters, like `location`. Other runtimes and
   * doubles leave it absent: fall back to `location`.
   */
  readonly mode?: RuntimeMode;
  /**
   * The runtimes this one delegates to (MultiProjectRuntime: one per project), for code that
   * must look through a wrapper without importing its class. Such a wrapper leaves `location`
   * and `mode` absent: its answer is its projects' answers. The first one runs its exec().
   */
  readonly wrappedRuntimes?: readonly Runtime[];
  /**
   * Execute a bash command with streaming I/O.
   * cwd and pathEnv values are host-namespace paths translated by the adapter.
   * @param command The bash script to execute
   * @param options Execution options (cwd, env, timeout, etc.)
   * @returns Promise that resolves to streaming handles for stdin/stdout/stderr and completion promises
   * @throws RuntimeError if execution fails in an unrecoverable way
   */
  exec(command: string, options: ExecOptions): Promise<ExecStream>;

  /**
   * Read file contents as a stream. Adapters canonicalize tilde and relative paths.
   * @param path Absolute or relative path to file
   * @param abortSignal Optional abort signal for cancellation
   * @param options Optional read constraints (see ReadFileOptions)
   * @returns Readable stream of file contents
   * @throws RuntimeError if file cannot be read
   */
  readFile(
    path: string,
    abortSignal?: AbortSignal,
    options?: ReadFileOptions
  ): ReadableStream<Uint8Array>;

  /**
   * Write file contents atomically from a stream. Adapters canonicalize tilde and relative paths.
   * @param path Absolute or relative path to file
   * @param abortSignal Optional abort signal for cancellation
   * @returns Writable stream for file contents
   * @throws RuntimeError if file cannot be written
   */
  writeFile(path: string, abortSignal?: AbortSignal): WritableStream<Uint8Array>;

  /**
   * Get file statistics. Adapters canonicalize tilde and relative paths.
   * @param path Absolute or relative path to file/directory
   * @param abortSignal Optional abort signal for cancellation
   * @returns File statistics
   * @throws RuntimeError if path does not exist or cannot be accessed
   */
  stat(path: string, abortSignal?: AbortSignal): Promise<FileStat>;

  /**
   * Ensure a directory exists (mkdir -p semantics). Adapters canonicalize tilde and relative paths.
   *
   * This intentionally lives on the Runtime abstraction so local runtimes can use
   * Node fs APIs (Windows-safe) while remote runtimes can use shell commands.
   */
  ensureDir(path: string, abortSignal?: AbortSignal): Promise<void>;

  /**
   * Resolve a path to its absolute, canonical form (expanding tildes, resolving symlinks, etc.).
   * This is used at workspace creation time to normalize srcBaseDir paths in config.
   *
   * @param path Path to resolve (may contain tildes or be relative)
   * @returns Promise resolving to absolute path
   * @throws RuntimeError if path cannot be resolved (e.g., doesn't exist, permission denied)
   *
   * @example
   * // LocalRuntime
   * await runtime.resolvePath("~/mux")      // => "/home/user/mux"
   * await runtime.resolvePath("./relative")  // => "/current/dir/relative"
   *
   * // SSHRuntime
   * await runtime.resolvePath("~/mux")      // => "/home/user/mux" (via SSH shell expansion)
   */
  resolvePath(path: string): Promise<string>;

  /**
   * Normalize a path for comparison purposes within this runtime's context.
   * Handles runtime-specific path semantics (local vs remote).
   *
   * @param targetPath Path to normalize (may be relative or absolute)
   * @param basePath Base path to resolve relative paths against
   * @returns Normalized path suitable for string comparison
   *
   * @example
   * // LocalRuntime
   * runtime.normalizePath(".", "/home/user") // => "/home/user"
   * runtime.normalizePath("../other", "/home/user/project") // => "/home/user/other"
   *
   * // SSHRuntime
   * runtime.normalizePath(".", "/home/user") // => "/home/user"
   * runtime.normalizePath("~/project", "~") // => "~/project"
   */
  normalizePath(targetPath: string, basePath: string): string;

  /**
   * Compute absolute workspace path from project and workspace name.
   * This is the SINGLE source of truth for workspace path computation.
   *
   * - LocalRuntime: {workdir}/{project-name}/{workspace-name}
   * - SSHRuntime: {workdir}/{project-name}/{workspace-name}
   *
   * All Runtime methods (create, delete, rename) MUST use this method internally
   * to ensure consistent path computation.
   *
   * @param projectPath Project root path (local path, used to extract project name)
   * @param workspaceName Workspace name (typically branch name)
   * @returns Absolute path to workspace directory
   */
  getWorkspacePath(projectPath: string, workspaceName: string): string;

  /**
   * Create a workspace for this runtime (fast, returns immediately)
   * - LocalRuntime: Creates git worktree (populating it can be deferred to materializeWorkspace)
   * - SSHRuntime: Creates remote directory only
   * Does NOT run init hook or sync files.
   * @param params Workspace creation parameters
   * @returns Result with workspace path or error
   */
  createWorkspace(params: WorkspaceCreationParams): Promise<WorkspaceCreationResult>;

  /**
   * Finalize runtime config after collision handling.
   * Called with final branch name (may have collision suffix).
   *
   * Use cases:
   * - Coder: derive workspace name from branch, compute SSH host
   *
   * @param finalBranchName Branch name after collision handling
   * @param config Current runtime config
   * @returns Updated runtime config, or error
   */
  finalizeConfig?(
    finalBranchName: string,
    config: RuntimeConfig
  ): Promise<Result<RuntimeConfig, string>>;

  /**
   * Validate before persisting workspace metadata.
   * Called after finalizeConfig, before editConfig.
   * May make network calls for external validation.
   *
   * Use cases:
   * - Coder: check if workspace name already exists
   *
   * IMPORTANT: This hook runs AFTER createWorkspace(). Only implement this if:
   * - createWorkspace() is side-effect-free for this runtime, OR
   * - The runtime can tolerate/clean up side effects on validation failure
   *
   * If your runtime's createWorkspace() has side effects (e.g., creates directories)
   * and validation failure would leave orphaned resources, consider whether those
   * checks belong in createWorkspace() itself instead.
   *
   * @param finalBranchName Branch name after collision handling
   * @param config Finalized runtime config
   * @returns Success, or error message
   */
  validateBeforePersist?(
    finalBranchName: string,
    config: RuntimeConfig
  ): Promise<Result<void, string>>;

  /**
   * Release what finalizeConfig/validateBeforePersist prepared for a creation that is rolled
   * back before init, so postCreateSetup never consumes it.
   *
   * Use cases:
   * - Coder: dispose the provisioning session (a short-lived deployment token) (#5113)
   *
   * Best-effort: must not throw.
   */
  releaseCreationSetup?(): Promise<void>;

  /**
   * Optional long-running setup that runs after mux persists workspace metadata.
   * Used for provisioning steps that must happen before initWorkspace but after
   * the workspace is registered (e.g., creating Coder workspaces, pulling Docker images).
   *
   * Contract:
   * - MAY take minutes (streams progress via initLogger)
   * - MUST NOT call initLogger.logComplete() - that's handled by the caller
   * - On failure: throw; caller will log error and mark init failed
   * - Runtimes with this hook expect callers to use runFullInit/runBackgroundInit
   *
   * @param params Same as initWorkspace params
   */
  postCreateSetup?(params: WorkspaceInitParams): Promise<void>;

  /**
   * Populate a checkout reserved by createWorkspace({ deferMaterialization: true }).
   * Streams progress via initLogger; throws on failure and leaves the checkout registered.
   */
  materializeWorkspace?(
    params: WorkspaceMaterializeParams,
    pending: PendingMaterialization
  ): Promise<void>;

  /**
   * Initialize workspace asynchronously (may be slow, streams progress)
   * - LocalRuntime: Runs init hook if present
   * - SSHRuntime: Syncs files, checks out branch, runs init hook
   * Streams progress via initLogger.
   * @param params Workspace initialization parameters
   * @returns Result indicating success or error
   */
  initWorkspace(params: WorkspaceInitParams): Promise<WorkspaceInitResult>;

  /**
   * Rename workspace directory
   * - LocalRuntime: Uses git worktree move (worktrees managed by git)
   * - SSHRuntime: Uses mv (plain directories on remote, not worktrees)
   * Runtime computes workspace paths internally from workdir + projectPath + workspace names.
   * @param projectPath Project root path (local path, used for git commands in LocalRuntime and to extract project name)
   * @param oldName Current workspace name
   * @param newName New workspace name
   * @param abortSignal Optional abort signal for cancellation
   * @param options.renameBranch Undoing an earlier rename (#4779): rename the tracked branch back
   *   exactly when that rename reported `branchRenamed`, instead of re-deriving it from names.
   * @returns Promise resolving to Result with old/new paths on success, or error message
   */
  renameWorkspace(
    projectPath: string,
    oldName: string,
    newName: string,
    abortSignal?: AbortSignal,
    trusted?: boolean,
    options?: { renameBranch?: boolean }
  ): Promise<
    | { success: true; oldPath: string; newPath: string; branchRenamed?: boolean }
    | { success: false; error: string }
  >;

  /**
   * Rename only the git branch of a workspace; its directory and name stay. Implemented by
   * WorktreeRuntime, for a workspace created before its generated name existed. The workspace's
   * branch record moves with the branch, so deletion removes the renamed branch.
   */
  renameWorkspaceBranch?(
    projectPath: string,
    workspaceName: string,
    oldBranchName: string,
    newBranchName: string,
    trusted?: boolean
  ): Promise<{ success: true } | { success: false; error: string }>;

  /**
   * Delete workspace directory
   * - LocalRuntime: Uses git worktree remove (with --force only if force param is true)
   * - SSHRuntime: Checks for uncommitted changes unless force is true, then uses rm -rf
   * Runtime computes workspace path internally from workdir + projectPath + workspaceName.
   *
   * **CRITICAL: Implementations must NEVER auto-apply --force or skip dirty checks without explicit force=true.**
   * If workspace has uncommitted changes and force=false, implementations MUST return error.
   * The force flag is the user's explicit intent - implementations must not override it.
   *
   * @param projectPath Project root path (local path, used for git commands in LocalRuntime and to extract project name)
   * @param workspaceName Workspace name to delete
   * @param force If true, force deletion even with uncommitted changes or special conditions (submodules, etc.)
   * @param abortSignal Optional abort signal for cancellation
   * @returns Promise resolving to Result with deleted path on success, or error message
   */
  deleteWorkspace(
    projectPath: string,
    workspaceName: string,
    force: boolean,
    abortSignal?: AbortSignal,
    trusted?: boolean,
    /** keepBranch: remove only the checkout, e.g. a rollback on a branch it did not create (#4775). */
    options?: { keepBranch?: boolean }
  ): Promise<
    | { success: true; deletedPath: string }
    | {
        success: false;
        error: string;
        /**
         * Set by a runtime that deletes several things (MultiProjectRuntime, and a devcontainer's
         * container plus worktree): the disposable ones it could not delete, so a rollback can
         * name them (#4936, #5120).
         */
        leftoverPaths?: string[];
      }
  >;

  /**
   * Ensure the runtime is ready for operations.
   * - LocalRuntime: Always returns ready (no-op)
   * - DockerRuntime: Starts container if stopped
   * - SSHRuntime: Could verify connection (future)
   * - CoderSSHRuntime: Checks workspace status, starts if stopped, waits for ready
   *
   * Called automatically by AIService before streaming.
   *
   * @param options Optional config: statusSink for progress events, signal for cancellation
   * @returns Result indicating ready or failure with error type for retry decisions
   */
  ensureReady(options?: EnsureReadyOptions): Promise<EnsureReadyResult>;

  /** Check availability without starting runtimes whose SSH connection can start them. */
  isRunningWithoutStart?(abortSignal: AbortSignal): Promise<boolean>;

  /**
   * Fork an existing workspace to create a new one.
   * Creates a new workspace branching from the source workspace's current branch.
   * Capability and error behavior are runtime-defined; shared orchestration
   * (see forkOrchestrator.ts) handles policy differences between user and task forks.
   *
   * @param params Fork parameters (source workspace name, new workspace name, etc.)
   * @returns Result with new workspace path and source branch, or error
   */
  forkWorkspace(params: WorkspaceForkParams): Promise<WorkspaceForkResult>;

  /**
   * Get the runtime's temp directory (absolute path, resolved).
   * - LocalRuntime: /tmp (or OS temp dir)
   * - SSHRuntime: Resolved remote temp dir (e.g., /tmp)
   *
   * Used for background process output, temporary files, etc.
   */
  tempDir(): Promise<string>;

  /**
   * Get the mux home directory for this runtime.
   * Used for storing plan files and other mux-specific data.
   * - LocalRuntime/SSHRuntime: ~/.xum (tilde expanded by runtime)
   * - DockerRuntime: /var/mux (world-readable, avoids /root permission issues)
   */
  getXumHome(): string;

  /**
   * Env vars that should be forwarded into container processes.
   * Used by ptyService to inject credential env into devcontainer terminal sessions.
   * Returns empty record for runtimes that don't need env forwarding (local, ssh).
   */
  getContainerEnv?(): Record<string, string>;

  /**
   * Whether a failed exec's exit came from the transport itself (host
   * unreachable) rather than the command, e.g. OpenSSH exit 255. Callers that
   * build their own exec probes use it so an unreachable host never reads as
   * "absent" (#4438). Runtimes without such a transport omit it.
   */
  isTransportFailureExit?(exitCode: number, stderr: string): boolean;
}

/**
 * Error thrown by runtime implementations.
 *
 * `type: "network"` means a transport failure: the remote host could not be
 * reached or the channel failed, so the state of the file or command is
 * unknown. Callers must never read it as "file missing" (#4438).
 */
export class RuntimeError extends Error {
  constructor(
    message: string,
    public readonly type: "exec" | "file_io" | "network" | "unknown",
    cause?: unknown
  ) {
    // The wrapped original error travels through the NATIVE Error options bag
    // and is typed `unknown` (matching Error.cause), NOT an `Error`-typed
    // parameter property: wrap sites catch errors from Node builtins, which
    // under jest's vm sandbox come from another realm where `instanceof
    // Error` is false — an Error-typed cause forces wrap sites into
    // `err instanceof Error ? err : undefined` filters that silently drop
    // the fs error (and its ENOENT/EACCES code) that unwrapping checks need.
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "RuntimeError";
  }
}

/**
 * True when a runtime operation failed in transport (see RuntimeError), so a
 * fallback chain must stop instead of treating the target as absent.
 *
 * Callers that own an abort signal still check it first, as they already do
 * for missing-candidate fallbacks: an abort can race a real transport failure.
 */
export function isRuntimeTransportError(error: unknown): error is RuntimeError {
  return error instanceof RuntimeError && error.type === "network";
}

/**
 * SSH failures that repeating the connection cannot fix: the server rejected every key or
 * password, or the host key did not verify. OpenSSH prints these on the pool probe's stderr,
 * and the pools repeat the text after "Last error:" while in backoff, so a substring match
 * covers both. Deliberately narrow (#5034): anything unrecognized stays retryable.
 */
const PERMANENT_SSH_FAILURE_TEXTS = [
  "Permission denied (", // OpenSSH: "user@host: Permission denied (publickey,password)."
  "Too many authentication failures",
  "Host key verification failed",
  "REMOTE HOST IDENTIFICATION HAS CHANGED",
  "All configured authentication methods failed", // ssh2
  "SSH2 authentication failed", // SSH2ConnectionPool after the last key
] as const;

/**
 * True for an SSH failure that another attempt cannot fix: a rejected key or password, or a
 * failed host-key check. Both SSH pools stop their backoff wait loop on it (#5063).
 */
export function isPermanentSSHFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    // ssh2 tags authentication errors with a level (see SSH2ConnectionPool's isAuthFailure).
    if ((current as { level?: unknown }).level === "client-authentication") return true;
    const { message } = current;
    if (PERMANENT_SSH_FAILURE_TEXTS.some((text) => message.includes(text))) return true;
    current = current.cause;
  }
  return false;
}

/**
 * A transport failure that one more attempt may get past (a reset, a refused channel, a backoff
 * refusal). The bounded read retry (#4830) uses this; fallback callers keep using
 * isRuntimeTransportError, since a permanent failure still means the host is unreachable.
 */
export function isRuntimeRetryableTransportError(error: unknown): error is RuntimeError {
  return isRuntimeTransportError(error) && !isPermanentSSHFailure(error);
}

const ABSENT_PATH_CODES: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"]);

function errorCode(value: unknown): unknown {
  return value != null && typeof value === "object" && "code" in value ? value.code : undefined;
}

/**
 * True when a runtime read or stat failed because the path positively does not
 * exist (ENOENT/ENOTDIR). Local runtimes carry the fs error as `cause`;
 * exec-backed runtimes attach the same code when the tool's own diagnostic says
 * so (see execFileIO).
 */
export function isRuntimePathAbsentError(error: unknown): boolean {
  if (ABSENT_PATH_CODES.has(errorCode(error))) return true;
  // No `instanceof Error` check: fs errors can come from another realm (see RuntimeError).
  const cause = error != null && typeof error === "object" && "cause" in error ? error.cause : null;
  return ABSENT_PATH_CODES.has(errorCode(cause));
}

/**
 * True when a runtime read failed for any reason other than positively
 * identified absence: transport, permission denied, I/O error, not a regular
 * file. A fallback chain that picks the next file when one is "missing" must
 * stop on it instead of silently serving a lower-priority file (#4827).
 * Errors that are not RuntimeErrors (parse and validation errors) are out of
 * scope and keep their callers' fallback.
 *
 * Callers that own an abort signal check it first: an aborted read also fails.
 */
export function isRuntimeReadFailure(error: unknown): error is RuntimeError {
  if (isRuntimeTransportError(error)) return true;
  return (
    error instanceof RuntimeError && error.type === "file_io" && !isRuntimePathAbsentError(error)
  );
}

/**
 * Caller-facing text for a transport failure that ends an operation early. It
 * says the host was unreachable and the operation can be retried, so a model or
 * user does not read it as a missing agent or a bad argument.
 */
export function formatRuntimeUnreachableError(operation: string, error: RuntimeError): string {
  return `${operation}: the workspace runtime is unreachable (${error.message.trim()}); retry once it is reachable`;
}
