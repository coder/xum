import * as fs from "fs/promises";
import { canBindMountHostPathsIntoContainers } from "./runtimeScratchDir";
import * as path from "path";
import { Writable } from "stream";
import assert from "@/common/utils/assert";
import { nodeReadableToWeb } from "@/node/utils/nodeReadableToWeb";
import type {
  RuntimeCreateFlags,
  WorkspaceCreationParams,
  WorkspaceCreationResult,
  WorkspaceForkParams,
  WorkspaceForkResult,
  WorkspaceInitParams,
  WorkspaceInitResult,
  ExecOptions,
  ExecStream,
  EnsureReadyResult,
  EnsureReadyOptions,
  FileStat,
  ReadFileOptions,
  RuntimeLocation,
} from "./Runtime";
import { RuntimeError, WORKSPACE_REPO_MISSING_ERROR } from "./Runtime";
import { buildGuardedCommand, buildShellPathExport } from "./shellEnv";
import { LocalBaseRuntime } from "./LocalBaseRuntime";
import { isContainerUnavailableExit } from "./containerExecFailure";
import { WorktreeManager } from "@/node/worktree/WorktreeManager";
import { shescape, streamToString } from "./streamUtils";
import {
  readHostGitconfig,
  resolveGhToken,
  resolveHostCredentialEnv,
  resolveCoderAgentMount,
  resolveGitdirMount,
  resolveSshAgentForwarding,
  type BindMount,
} from "./credentialForwarding";
import {
  devcontainerUp,
  devcontainerDown,
  spawnDevcontainer,
  type DevcontainerStopResult,
} from "./devcontainerCli";
import { findInitHookRelativePath, runInitHookOnRuntime, runWorkspaceInitHook } from "./initHook";
import { DisposableProcess, forceCloseStdio, killProcessTree } from "@/node/utils/disposableExec";
import { EXIT_CODE_ABORTED, EXIT_CODE_TIMEOUT } from "@/common/constants/exitCodes";
import { NON_INTERACTIVE_ENV_VARS } from "@/common/constants/env";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { isGitRepository, stripTrailingSlashes } from "@/node/utils/pathUtils";
import { getAtomicWriteTempPath } from "./atomicWriteTempPath";
import {
  createExecMarker,
  PendingStops,
  stopMarkedCommand,
  withoutExecMarkerKey,
  type ExecMarker,
} from "./remoteExecMarker";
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

const FILE_PATH_ENV = "XUM_INTERNAL_FILE_PATH";
const TEMP_FILE_PATH_ENV = "XUM_INTERNAL_TEMP_FILE_PATH";

export interface DevcontainerRuntimeOptions {
  srcBaseDir: string;
  configPath: string;
  shareCredentials?: boolean;
  /**
   * Host session scratch dir to bind-mount at the same path (the workspace's $XUM_SCRATCH_DIR).
   * Set by the runtime factory only when it knows the workspace id and the container daemon can
   * see host paths (canBindMountHostPathsIntoContainers). Mounts apply when a container is
   * created; an existing container keeps its mounts until rebuilt.
   */
  scratchMountDir?: string;
}

/**
 * Devcontainer runtime implementation.
 *
 * This runtime creates git worktrees on the host and runs commands inside
 * a devcontainer built from the project's devcontainer.json configuration.
 *
 * Architecture:
 * - Worktree operations (create/delete/fork) → WorktreeManager (host filesystem)
 * - Command execution (exec) → devcontainer exec (inside container)
 * - File I/O → host fs (worktree is bind-mounted into container)
 * - ensureReady → devcontainer up (starts/rebuilds container as needed)
 */
/** Names a workspace's devcontainer by the host-path label Docker matches it with. */
export function containerLabel(workspacePath: string): string {
  return `devcontainer container labeled devcontainer.local_folder=${workspacePath}`;
}

export class DevcontainerRuntime extends LocalBaseRuntime {
  override get location(): RuntimeLocation {
    return "devcontainer";
  }

  /** Runtime.mode. A prototype getter, like `location`, so subclasses and Object.create doubles inherit it. */
  // eslint-disable-next-line @typescript-eslint/class-literal-property-style -- same as location: Object.create(X.prototype) doubles would read undefined from a readonly field
  get mode(): "devcontainer" {
    return "devcontainer";
  }

  private readonly worktreeManager: WorktreeManager;
  private readonly configPath: string;
  /** In-container stops started by aborts and timeouts and not finished yet (#6923). */
  private readonly pendingStops = new PendingStops();

  // Cached env used for credential forwarding
  private lastCredentialEnv?: Record<string, string>;
  private readonly shareCredentials: boolean;
  private readonly scratchMountDir?: string;
  private scratchMountReady = false;

  // Cached container requirements (mounts + env), computed by computeContainerRequirements()
  private containerMounts: BindMount[] = [];
  private containerEnv: Record<string, string> = {};

  // Cached from devcontainer up output
  private remoteHomeDir?: string;
  private remoteWorkspaceFolder?: string;
  private remoteUser?: string;

  // Current workspace context (set during postCreateSetup/ensureReady)
  private currentWorkspacePath?: string;

  readonly createFlags: RuntimeCreateFlags = {
    deferredRuntimeAccess: true,
  };

  /**
   * Compute all mounts and env vars the container needs.
   * Called once during postCreateSetup() and ensureReady(); results cached
   * on this.containerMounts / this.containerEnv for use by exec() and getContainerEnv().
   *
   * Gitdir mount is always resolved (worktree correctness).
   * Credential env/mounts are gated behind shareCredentials.
   */
  private computeContainerRequirements(
    workspacePath: string,
    runtimeEnv?: Record<string, string>
  ): void {
    const mounts: BindMount[] = [];
    const env: Record<string, string> = {};

    // Always: bind-mount parent .git dir for worktree support.
    // Without this, git inside the container can't resolve the gitdir reference.
    const gitdirMount = resolveGitdirMount(workspacePath);
    if (gitdirMount) mounts.push(gitdirMount);

    // Scratch dir at the same path inside the container, once prepareScratchMount() created it
    // and confirmed the daemon sees host paths.
    if (this.scratchMountDir && this.scratchMountReady) {
      mounts.push({ source: this.scratchMountDir, target: this.scratchMountDir });
    }

    if (this.shareCredentials) {
      // Forward host credential env (GIT_ASKPASS, GIT_SSH_COMMAND, CODER_*, git identity)
      Object.assign(env, resolveHostCredentialEnv());

      // Mount /.coder-agent/ so GIT_ASKPASS=/.coder-agent/coder resolves
      const coderMount = resolveCoderAgentMount();
      if (coderMount) mounts.push(coderMount);

      // SSH agent socket
      const ssh = resolveSshAgentForwarding("/tmp/ssh-agent.sock");
      if (ssh) {
        mounts.push({ source: ssh.hostSocketPath, target: ssh.targetSocketPath });
        env.SSH_AUTH_SOCK = ssh.targetSocketPath;
      }

      // GH_TOKEN
      const ghToken = resolveGhToken(runtimeEnv);
      if (ghToken) env.GH_TOKEN = ghToken;
    }

    this.containerMounts = mounts;
    this.containerEnv = env;
  }

  /**
   * Decide whether the next `devcontainer up` mounts the scratch dir. Docker refuses a missing
   * bind source, and a daemon that cannot see host paths (tcp://, ssh://) would fail the whole
   * `up`, so the mount is added only after both checks pass; otherwise scratch stays unavailable.
   */
  private async prepareScratchMount(): Promise<void> {
    this.scratchMountReady = false;
    if (!this.scratchMountDir) return;
    if (!(await canBindMountHostPathsIntoContainers())) return;
    try {
      await fs.mkdir(this.scratchMountDir, { recursive: true });
      this.scratchMountReady = true;
    } catch (error) {
      log.warn(
        `Could not create the devcontainer scratch dir ${this.scratchMountDir}: ${getErrorMessage(error)}`
      );
    }
  }

  /**
   * `devcontainer up` with the cached mounts and env. A VM-backed local daemon (Docker Desktop,
   * Colima) can still refuse the scratch bind source when XUM_ROOT is outside its file sharing,
   * and scratch is optional: a failure that names the scratch dir (the daemon's refusal, or the
   * CLI's failed `docker run` command line) retries once without that mount. Build failures do
   * not name it and are not retried. Scratch then stays unavailable (the mount probe fails).
   */
  private async upWithOptionalScratchMount(
    options: Omit<Parameters<typeof devcontainerUp>[0], "additionalMounts" | "remoteEnv">
  ): ReturnType<typeof devcontainerUp> {
    const up = () =>
      devcontainerUp({
        ...options,
        additionalMounts: this.containerMounts.length > 0 ? this.containerMounts : undefined,
        remoteEnv: Object.keys(this.containerEnv).length > 0 ? this.containerEnv : undefined,
      });
    try {
      return await up();
    } catch (error) {
      const scratchMountDir = this.scratchMountDir;
      if (
        !this.scratchMountReady ||
        scratchMountDir === undefined ||
        options.abortSignal?.aborted === true ||
        !getErrorMessage(error).includes(scratchMountDir)
      ) {
        throw error;
      }
      log.warn(
        `devcontainer up failed with the scratch mount ${scratchMountDir}; retrying without it: ${getErrorMessage(error)}`
      );
      this.scratchMountReady = false;
      this.refreshContainerRequirements();
      return await up();
    }
  }

  /**
   * Refresh cached container requirements from current runtime state.
   * Called at every entry boundary that may precede PTY/exec usage,
   * so credential env is always available regardless of lifecycle ordering.
   */
  private refreshContainerRequirements(
    runtimeEnv: Record<string, string> | undefined = this.lastCredentialEnv
  ): void {
    if (!this.currentWorkspacePath) {
      this.containerMounts = [];
      this.containerEnv = {};
      return;
    }

    this.computeContainerRequirements(this.currentWorkspacePath, runtimeEnv);
  }

  /**
   * Env vars that should be forwarded into devcontainer processes.
   * Consumed by ptyService for terminal sessions.
   */
  getContainerEnv(): Record<string, string> {
    if (this.currentWorkspacePath && Object.keys(this.containerEnv).length === 0) {
      this.refreshContainerRequirements();
    }

    return this.containerEnv;
  }

  private mapContainerPathToHost(containerPath: string): string | null {
    if (!this.remoteWorkspaceFolder || !this.currentWorkspacePath) return null;

    const remoteRoot = this.remoteWorkspaceFolder.replace(/\/+$/, "");
    if (containerPath !== remoteRoot && !containerPath.startsWith(`${remoteRoot}/`)) return null;

    const suffix = containerPath.slice(remoteRoot.length).replace(/^\/+/, "");
    return suffix.length === 0
      ? this.currentWorkspacePath
      : path.join(this.currentWorkspacePath, suffix);
  }

  private getContainerBasePath(): string {
    return this.remoteWorkspaceFolder ?? "/";
  }

  private resolveHostPathForMounted(filePath: string): string | null {
    if (this.currentWorkspacePath) {
      const normalizedFilePath = filePath.replaceAll("\\", "/");
      const normalizedHostRoot = stripTrailingSlashes(
        this.currentWorkspacePath.replaceAll("\\", "/")
      );
      if (
        normalizedFilePath === normalizedHostRoot ||
        normalizedFilePath.startsWith(`${normalizedHostRoot}/`)
      ) {
        return filePath;
      }
    }

    return this.mapContainerPathToHost(filePath);
  }

  /**
   * Expand tilde in file paths for container operations.
   * Returns unexpanded path when container user is unknown (before ensureReady).
   * Callers must check for unexpanded tilde and handle appropriately.
   */
  private expandTildeForContainer(filePath: string): string {
    if (filePath === "~" || filePath.startsWith("~/")) {
      // If we know the home directory, use it
      if (this.remoteHomeDir) {
        return filePath === "~" ? this.remoteHomeDir : this.remoteHomeDir + filePath.slice(1);
      }
      // If we know the user, derive home directory
      if (this.remoteUser !== undefined) {
        const homeDir = this.remoteUser === "root" ? "/root" : `/home/${this.remoteUser}`;
        return filePath === "~" ? homeDir : homeDir + filePath.slice(1);
      }
      // User unknown - return unexpanded to signal caller should handle
      return filePath;
    }
    return filePath;
  }

  /**
   * Check if a path contains unexpanded tilde (container user unknown).
   */
  private hasUnexpandedTilde(filePath: string): boolean {
    return filePath === "~" || filePath.startsWith("~/");
  }

  private async setupCredentials(
    env?: Record<string, string>,
    abortSignal?: AbortSignal
  ): Promise<void> {
    if (!this.shareCredentials) return;

    if (abortSignal?.aborted) {
      throw new RuntimeError("Operation aborted before credential setup", "exec");
    }

    const gitconfigContents = await readHostGitconfig();
    if (gitconfigContents) {
      const stream = await this.exec('cat > "$HOME/.gitconfig"', {
        cwd: this.getContainerBasePath(),
        timeout: 30,
        abortSignal,
      });
      const writer = stream.stdin.getWriter();
      try {
        await writer.write(gitconfigContents);
      } finally {
        writer.releaseLock();
      }
      await stream.stdin.close();
      const exitCode = await stream.exitCode;
      if (exitCode !== 0) {
        const stderr = await streamToString(stream.stderr);
        throw new RuntimeError(`Failed to copy gitconfig: ${stderr}`, "file_io");
      }
    }

    const ghToken = resolveGhToken(env);
    if (ghToken) {
      const stream = await this.exec("command -v gh >/dev/null && gh auth setup-git || true", {
        cwd: this.getContainerBasePath(),
        timeout: 30,
        env: { GH_TOKEN: ghToken },
        abortSignal,
      });
      await stream.stdin.close();
      await stream.exitCode;
    }
  }

  private async fetchRemoteHome(abortSignal?: AbortSignal): Promise<void> {
    if (!this.currentWorkspacePath) return;
    if (abortSignal?.aborted) return;
    try {
      const stream = await this.exec('printf "%s" "$HOME"', {
        cwd: this.remoteWorkspaceFolder ?? "/",
        timeout: 10,
        abortSignal,
      });
      await stream.stdin.close();
      const stdout = await streamToString(stream.stdout);
      const exitCode = await stream.exitCode;
      if (exitCode === 0 && stdout.trim()) {
        this.remoteHomeDir = stdout.trim();
      }
    } catch {
      // Best-effort; keep going if $HOME cannot be resolved
    }
  }

  private mapPathForExec(filePath: string): string {
    // Issue #3709: paths embedded in exec scripts must use the container namespace.
    return this.mapHostPathToContainer(filePath) ?? filePath;
  }

  private mapHostPathToContainer(hostPath: string): string | null {
    if (!this.remoteWorkspaceFolder || !this.currentWorkspacePath) return null;

    // Normalize to forward slashes for cross-platform comparison (Windows uses backslashes)
    const normalizedHostPath = hostPath.replaceAll("\\", "/");
    const hostRoot = this.currentWorkspacePath.replaceAll("\\", "/").replace(/\/+$/, "");
    if (normalizedHostPath !== hostRoot && !normalizedHostPath.startsWith(`${hostRoot}/`))
      return null;

    const suffix = normalizedHostPath.slice(hostRoot.length).replace(/^\/+/, "");
    return suffix.length === 0
      ? this.remoteWorkspaceFolder
      : path.posix.join(this.remoteWorkspaceFolder, suffix);
  }

  /**
   * Resolve cwd for container exec, filtering out unmappable host paths.
   * Only uses options.cwd if it looks like a valid container path (POSIX absolute, no Windows drive letters).
   */
  private resolveContainerCwd(optionsCwd: string | undefined, workspaceFolder: string): string {
    // The CLI enters the configured container workspace. Cleanup must not run `up` just to learn this path.
    if (!this.remoteWorkspaceFolder && optionsCwd === workspaceFolder) return ".";
    if (optionsCwd && this.looksLikeContainerPath(optionsCwd)) {
      return optionsCwd;
    }
    return this.remoteWorkspaceFolder ?? workspaceFolder;
  }

  /**
   * Check if a path looks like a valid container path (POSIX absolute, no Windows artifacts).
   */
  private looksLikeContainerPath(p: string): boolean {
    // Reject Windows drive letters (e.g., C:\, D:/)
    if (/^[A-Za-z]:/.test(p)) return false;
    // Reject backslashes (Windows path separators)
    if (p.includes("\\")) return false;
    // Must be absolute POSIX path
    return p.startsWith("/");
  }

  constructor(options: DevcontainerRuntimeOptions) {
    super();
    this.worktreeManager = new WorktreeManager(options.srcBaseDir);
    this.configPath = options.configPath;
    this.shareCredentials = options.shareCredentials ?? false;
    this.scratchMountDir = options.scratchMountDir;
  }

  getWorkspacePath(projectPath: string, workspaceName: string): string {
    return this.worktreeManager.getWorkspacePath(projectPath, workspaceName);
  }

  async createWorkspace(params: WorkspaceCreationParams): Promise<WorkspaceCreationResult> {
    return this.worktreeManager.createWorkspace({
      projectPath: params.projectPath,
      branchName: params.branchName,
      directoryName: params.directoryName,
      trunkBranch: params.trunkBranch,
      initLogger: params.initLogger,
      abortSignal: params.abortSignal,
      env: params.env,
      trusted: params.trusted,
    });
  }

  /**
   * Build and start the devcontainer after workspace creation.
   * This runs `devcontainer up` which builds the image and starts the container.
   */
  async postCreateSetup(params: WorkspaceInitParams): Promise<void> {
    const { workspacePath, initLogger, abortSignal, env } = params;

    initLogger.logStep("Building devcontainer...");

    this.lastCredentialEnv = env;
    this.currentWorkspacePath = workspacePath;
    await this.prepareScratchMount();
    this.refreshContainerRequirements(env);

    try {
      const result = await this.upWithOptionalScratchMount({
        workspaceFolder: workspacePath,
        configPath: this.configPath,
        initLogger,
        abortSignal,
      });

      // Cache container info
      this.remoteWorkspaceFolder = result.remoteWorkspaceFolder;
      this.remoteUser = result.remoteUser;
      this.currentWorkspacePath = workspacePath;
      await this.fetchRemoteHome(abortSignal);

      await this.setupCredentials(env, abortSignal);

      initLogger.logStep("Devcontainer ready");
    } catch (error) {
      throw new Error(`Failed to start devcontainer: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Run .xum/init hook inside the devcontainer.
   */
  async initWorkspace(params: WorkspaceInitParams): Promise<WorkspaceInitResult> {
    return runWorkspaceInitHook({
      params,
      runtimeType: "devcontainer",
      findHookRelativePath: () =>
        findInitHookRelativePath(this, this.remoteWorkspaceFolder ?? params.workspacePath),
      runHook: async ({ hookRelativePath, xumEnv, initLogger, abortSignal }) => {
        const containerWorkspacePath = this.remoteWorkspaceFolder ?? params.workspacePath;
        const hookPath = `${containerWorkspacePath}/${hookRelativePath}`;
        await runInitHookOnRuntime(
          this,
          hookPath,
          containerWorkspacePath,
          xumEnv,
          initLogger,
          abortSignal
        );
      },
    });
  }

  /**
   * Stops the processes of an aborted or timed-out exec inside the container (#6923). The
   * abort's or timeout's result does not wait for it, so a slow or broken container cannot delay
   * that answer; failures are logged. Not for the stop command itself (`enabled` false): its own
   * timeout would start another stop, every 10 s, while the container engine hangs.
   */
  private stopInContainer(marker: ExecMarker, workspaceFolder: string, enabled: boolean): void {
    if (!enabled) return;
    this.pendingStops.track(
      stopMarkedCommand(
        (script) => this.exec(script, { cwd: workspaceFolder, timeout: 10 }, false),
        marker,
        "Devcontainer"
      ),
      "Devcontainer"
    );
  }

  /** Resolves once every in-container stop started so far has finished. */
  awaitPendingStops(): Promise<void> {
    return this.pendingStops.settled();
  }

  /**
   * Execute a command inside the devcontainer.
   * Overrides LocalBaseRuntime.exec() to use `devcontainer exec`.
   */
  override exec(
    command: string,
    options: ExecOptions,
    // Internal: `false` for the stop command itself (see stopInContainer).
    stopOnCleanup = true
  ): Promise<ExecStream> {
    const startTime = performance.now();

    // Short-circuit if already aborted
    if (options.abortSignal?.aborted) {
      throw new RuntimeError("Operation aborted before execution", "exec");
    }

    // Build devcontainer exec args
    const workspaceFolder = this.currentWorkspacePath;
    if (!workspaceFolder) {
      throw new RuntimeError("Devcontainer not initialized. Call ensureReady() first.", "exec");
    }

    const args = ["exec", "--workspace-folder", workspaceFolder];

    if (this.configPath) {
      args.push("--config", this.configPath);
    }

    // Merge cached container credential env + caller env + non-interactive vars.
    // Spread order: container env (lowest) < caller env < NON_INTERACTIVE (highest).
    // The marker key is reserved: a caller's value would hide the command from a stop (#6923).
    const mappedPathEnv = withoutExecMarkerKey(
      Object.fromEntries(
        Object.entries(options.pathEnv ?? {}).map(([key, value]) => [
          key,
          this.mapPathForExec(value),
        ])
      )
    );
    const envVars = withoutExecMarkerKey({
      ...this.containerEnv,
      ...options.env,
      ...mappedPathEnv,
      ...NON_INTERACTIVE_ENV_VARS,
    });
    for (const [key, value] of Object.entries(envVars)) {
      args.push("--remote-env", `${key}=${value}`);
    }
    // Every process of this exec in the container carries the marker, so an abort or timeout can
    // stop them: killing the local `devcontainer exec` leaves them running (#6923).
    const marker = createExecMarker();
    args.push("--remote-env", marker);

    // Build the full command with cd
    // Map host workspace path to container path; fall back to container workspace if unmappable
    const mappedCwd = options.cwd ? this.mapHostPathToContainer(options.cwd) : null;
    const cwd = mappedCwd ?? this.resolveContainerCwd(options.cwd, workspaceFolder);
    const pathEnvPrelude = Object.entries(mappedPathEnv)
      .map(([key, value]) =>
        buildShellPathExport(key, value, (envValue) => shescape.quote(envValue))
      )
      .join(" && ");
    // A failed cd/export skips every line of the command (#5192).
    const fullCommand = buildGuardedCommand(
      [`cd ${shescape.quote(cwd)}`, pathEnvPrelude].filter(Boolean),
      command
    );
    args.push("--", "bash", "-c", fullCommand);

    const childProcess = spawnDevcontainer(args, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
      cwd: workspaceFolder,
    });

    const disposable = new DisposableProcess(childProcess);

    // Register cleanup to kill process tree and force-close stdio on timeout/abort.
    disposable.addCleanup(() => {
      if (childProcess.pid === undefined) return;
      killProcessTree(childProcess.pid);
      forceCloseStdio(childProcess);
      this.stopInContainer(marker, workspaceFolder, stopOnCleanup);
    });

    // Convert Node.js streams to Web Streams. Not Readable.toWeb: on Bun 1.4.3 it can throw an
    // uncaught error when the bash tool cancels a reader on output overflow (nodeReadableToWeb).
    assert(childProcess.stdout, "spawned with piped stdout");
    assert(childProcess.stderr, "spawned with piped stderr");
    const stdout = nodeReadableToWeb(childProcess.stdout);
    const stderr = nodeReadableToWeb(childProcess.stderr);
    // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
    const stdin = Writable.toWeb(childProcess.stdin!) as unknown as WritableStream<Uint8Array>; // eslint-disable-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line

    let timedOut = false;
    let aborted = false;

    const exitCode = new Promise<number>((resolve, reject) => {
      childProcess.on("exit", (code) => {
        if (childProcess.pid !== undefined) {
          killProcessTree(childProcess.pid);
        }

        if (aborted || options.abortSignal?.aborted) {
          resolve(EXIT_CODE_ABORTED);
          return;
        }
        if (timedOut) {
          resolve(EXIT_CODE_TIMEOUT);
          return;
        }
        resolve(code ?? 0);
      });

      childProcess.on("error", (err) => {
        reject(
          new RuntimeError(`Failed to execute devcontainer exec: ${err.message}`, "exec", err)
        );
      });
    });

    const duration = exitCode.then(() => performance.now() - startTime);
    void exitCode.catch(() => undefined);
    void duration.catch(() => undefined);

    // Handle timeout
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (options.timeout && options.timeout > 0) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        disposable[Symbol.dispose]();
      }, options.timeout * 1000);

      void exitCode
        .catch(() => undefined)
        .finally(() => {
          if (timeoutId) clearTimeout(timeoutId);
        });
    }

    // Handle abort signal
    const abortHandler = () => {
      aborted = true;
      disposable[Symbol.dispose]();
    };
    options.abortSignal?.addEventListener("abort", abortHandler, { once: true });
    if (options.abortSignal?.aborted) {
      abortHandler();
    }
    void exitCode
      .catch(() => undefined)
      .finally(() => {
        options.abortSignal?.removeEventListener("abort", abortHandler);
      });

    return Promise.resolve({
      stdout,
      stderr,
      stdin,
      exitCode,
      duration,
    });
  }

  override readFile(
    filePath: string,
    abortSignal?: AbortSignal,
    options?: ReadFileOptions
  ): ReadableStream<Uint8Array> {
    const hostPath = this.resolveHostPathForMounted(filePath);
    if (hostPath) {
      return super.readFile(hostPath, abortSignal, options);
    }
    return readFileViaExec(
      filePath,
      (signal, attempt) =>
        // Unmounted paths only exist inside the container, so the regular-file
        // check must run there too (env-var quoting as for the plain cat). The
        // retry reads only a regular file: see readFileViaExec's StartReadExec.
        this.exec(
          options?.requireRegularFile === true || attempt > 0
            ? buildRegularFileReadCommand(`"$${FILE_PATH_ENV}"`)
            : `${CAT_VIA_EXEC_COMMAND} "$${FILE_PATH_ENV}"`,
          {
            cwd: this.getContainerBasePath(),
            pathEnv: { [FILE_PATH_ENV]: filePath },
            timeout: readAttemptTimeoutSecs(attempt, 300),
            abortSignal: signal,
          }
        ),
      abortSignal,
      (exitCode, stderr) => this.isTransportFailureExit(exitCode, stderr)
    );
  }

  override writeFile(filePath: string, abortSignal?: AbortSignal): WritableStream<Uint8Array> {
    const hostPath = this.resolveHostPathForMounted(filePath);
    if (hostPath) {
      return super.writeFile(hostPath, abortSignal);
    }
    return writeFileViaExec(
      filePath,
      (signal) =>
        this.exec(
          // A failed move removes the temp file, as RemoteRuntime's write does.
          `${buildFolderRefusal(`"$${FILE_PATH_ENV}"`)} && mkdir -p "$(dirname "$${FILE_PATH_ENV}")" && cat > "$${TEMP_FILE_PATH_ENV}" && { ${buildMoveOntoPath(`"$${TEMP_FILE_PATH_ENV}"`, `"$${FILE_PATH_ENV}"`)} || { STATUS=$?; rm -f "$${TEMP_FILE_PATH_ENV}"; (exit $STATUS); }; }`,
          {
            cwd: this.getContainerBasePath(),
            pathEnv: {
              [FILE_PATH_ENV]: filePath,
              [TEMP_FILE_PATH_ENV]: getAtomicWriteTempPath(filePath),
            },
            timeout: 300,
            abortSignal: signal,
          }
        ),
      abortSignal
    );
  }

  override stat(filePath: string, abortSignal?: AbortSignal): Promise<FileStat> {
    const hostPath = this.resolveHostPathForMounted(filePath);
    if (hostPath) {
      return super.stat(hostPath, abortSignal);
    }
    return statViaExec(
      filePath,
      (attempt) =>
        this.exec(`${STAT_VIA_EXEC_COMMAND} "$${FILE_PATH_ENV}"`, {
          cwd: this.getContainerBasePath(),
          pathEnv: { [FILE_PATH_ENV]: filePath },
          timeout: readAttemptTimeoutSecs(attempt, 10),
          abortSignal,
        }),
      (exitCode, stderr) => this.isTransportFailureExit(exitCode, stderr),
      abortSignal
    );
  }

  /** See Runtime.isTransportFailureExit: a stopped or missing container is not a missing file. */
  isTransportFailureExit(exitCode: number, stderr: string): boolean {
    return isContainerUnavailableExit(exitCode, stderr);
  }

  override ensureDir(dirPath: string, abortSignal?: AbortSignal): Promise<void> {
    const hostPath = this.resolveHostPathForMounted(dirPath);
    if (hostPath) {
      return super.ensureDir(hostPath, abortSignal);
    }
    return ensureDirViaExec(dirPath, () =>
      this.exec(`mkdir -p "$${FILE_PATH_ENV}"`, {
        cwd: this.getContainerBasePath(),
        pathEnv: { [FILE_PATH_ENV]: dirPath },
        timeout: 10,
        abortSignal,
      })
    );
  }

  /**
   * A file tool's `~` is the container user's home, as for bash and resolvePath: a path outside
   * the workspace mount is read and written in the container, where the plan file lives
   * (planStorage.ts). Before ensureReady the container user is unknown, and `~` keeps the host's
   * meaning.
   */
  override normalizePath(targetPath: string, basePath: string): string {
    const target = targetPath.trim();
    // expandTildeForContainer changes only a `~` path whose container home it knows.
    const containerPath = this.expandTildeForContainer(target);
    // resolve, not normalize: trailing slashes drop, as they do for every other path.
    return containerPath === target
      ? super.normalizePath(target, basePath)
      : path.posix.resolve(containerPath);
  }

  override async resolvePath(filePath: string): Promise<string> {
    let expanded = this.expandTildeForContainer(filePath);

    if (this.hasUnexpandedTilde(expanded)) {
      await this.fetchRemoteHome();
      if (this.remoteHomeDir) {
        expanded = filePath === "~" ? this.remoteHomeDir : this.remoteHomeDir + filePath.slice(1);
      } else {
        throw new RuntimeError(
          `Failed to resolve path ${filePath}: container home directory unavailable`,
          "exec"
        );
      }
    }

    // Resolve relative paths against container workspace (avoid host cwd leakage)
    if (!expanded.startsWith("/")) {
      const basePath = this.remoteWorkspaceFolder ?? "/";
      return path.posix.resolve(basePath, expanded);
    }

    // For absolute paths, resolve using posix (container is Linux)
    return path.posix.resolve(expanded);
  }

  override tempDir(): Promise<string> {
    const workspaceRoot = this.remoteWorkspaceFolder ?? this.currentWorkspacePath;
    if (!workspaceRoot) {
      return super.tempDir();
    }

    const tmpPath = this.remoteWorkspaceFolder
      ? path.posix.join(workspaceRoot, ".xum", "tmp")
      : path.join(workspaceRoot, ".xum", "tmp");
    return Promise.resolve(tmpPath);
  }

  /**
   * Ensure the devcontainer is ready for operations.
   * Runs `devcontainer up` which starts the container if stopped,
   * or rebuilds if the container was deleted.
   */
  override async ensureReady(options?: EnsureReadyOptions): Promise<EnsureReadyResult> {
    if (!this.currentWorkspacePath) {
      return {
        ready: false,
        error: "Workspace path not set. Call postCreateSetup() first.",
        errorType: "runtime_not_ready",
      };
    }

    const statusSink = options?.statusSink;
    statusSink?.({
      phase: "checking",
      runtimeType: "devcontainer",
      detail: "Checking repository...",
    });

    const hasRepo = await isGitRepository(this.currentWorkspacePath);
    if (!hasRepo) {
      statusSink?.({
        phase: "error",
        runtimeType: "devcontainer",
        detail: WORKSPACE_REPO_MISSING_ERROR,
      });
      return {
        ready: false,
        error: WORKSPACE_REPO_MISSING_ERROR,
        errorType: "runtime_not_ready",
      };
    }

    try {
      statusSink?.({
        phase: "starting",
        runtimeType: "devcontainer",
        detail: "Starting devcontainer...",
      });

      // Create a minimal logger for ensureReady (we don't want verbose output here)
      const silentLogger = {
        logStep: (_message: string) => {
          /* silent */
        },
        logStdout: (_line: string) => {
          /* silent */
        },
        logStderr: (line: string) => log.debug("devcontainer up stderr:", { line }),
        logComplete: (_exitCode: number) => {
          /* silent */
        },
      };

      await this.prepareScratchMount();
      this.refreshContainerRequirements();
      const result = await this.upWithOptionalScratchMount({
        workspaceFolder: this.currentWorkspacePath,
        configPath: this.configPath,
        initLogger: silentLogger,
        abortSignal: options?.signal,
      });

      // Update cached info (container may have been rebuilt)
      this.remoteWorkspaceFolder = result.remoteWorkspaceFolder;
      this.remoteUser = result.remoteUser;
      await this.fetchRemoteHome(options?.signal);

      await this.setupCredentials(this.lastCredentialEnv, options?.signal);

      statusSink?.({ phase: "ready", runtimeType: "devcontainer" });
      return { ready: true };
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      statusSink?.({ phase: "error", runtimeType: "devcontainer", detail: errorMsg });

      return {
        ready: false,
        error: errorMsg,
        errorType: "runtime_not_ready",
      };
    }
  }

  async renameWorkspace(
    projectPath: string,
    oldName: string,
    newName: string,
    _abortSignal?: AbortSignal,
    trusted?: boolean,
    options?: { renameBranch?: boolean }
  ): Promise<
    | { success: true; oldPath: string; newPath: string; branchRenamed?: boolean }
    | { success: false; error: string }
  > {
    // Remove the container before the rename: its labels reference the old path. A stopped one
    // is removed too, and a failed removal refuses the rename before the worktree moves (#5137):
    // the container would otherwise survive with this workspace's files, including its plan, and
    // a later workspace at the old path would reuse it.
    const oldPath = this.getWorkspacePath(projectPath, oldName);
    const containerStop = await devcontainerDown(oldPath, this.configPath, {
      includeStopped: true,
    }).catch(
      (error: unknown): DevcontainerStopResult => ({
        kind: "error",
        message: getErrorMessage(error),
      })
    );
    if (containerStop.kind === "error") {
      return {
        success: false,
        error: `Failed to remove the ${containerLabel(oldPath)}: ${containerStop.message}`,
      };
    }

    // Rename worktree on host
    const result = await this.worktreeManager.renameWorkspace(
      projectPath,
      oldName,
      newName,
      trusted,
      options
    );

    if (result.success) {
      // Update current workspace path if this was the active workspace
      if (this.currentWorkspacePath === oldPath) {
        this.currentWorkspacePath = result.newPath;
      }
    }

    return result;
  }

  async deleteWorkspace(
    projectPath: string,
    workspaceName: string,
    force: boolean,
    _abortSignal?: AbortSignal,
    trusted?: boolean,
    options?: { keepBranch?: boolean }
  ): Promise<
    | { success: true; deletedPath: string }
    | { success: false; error: string; leftoverPaths?: string[] }
  > {
    const workspacePath = this.getWorkspacePath(projectPath, workspaceName);

    // Stop and remove the container, which is labeled with the host path. A stopped one is
    // removed too (#5124): it still holds the workspace's files, and a later workspace at this
    // path would reuse it.
    const containerStop = await devcontainerDown(workspacePath, this.configPath, {
      includeStopped: true,
    }).catch(
      (error: unknown): DevcontainerStopResult => ({
        kind: "error",
        message: getErrorMessage(error),
      })
    );

    const containerLeftover = containerLabel(workspacePath);
    // A container that is still there is not a clean delete: removal and rollbacks report it, and
    // name it so the user can remove it (#5120); a later workspace at this path would reuse it.
    // A non-forced delete then stops before the host worktree, so the caller keeps the workspace
    // and a retry deletes both: deleting the worktree first would drop its branch mapping, and a
    // retry would then fall back to deleting the branch named after the workspace, which may not
    // be this workspace's. A forced delete (rollbacks, forced removal) is not retried on the same
    // entry, so it still removes the worktree.
    // The message names the container and what forcing would leave (#5143): the user sees it
    // before choosing a forced removal, which deletes the worktree and so can no longer reach the
    // container to delete the plan inside it.
    if (containerStop.kind === "error" && !force) {
      return {
        success: false,
        error: `Failed to remove the ${containerLeftover}: ${containerStop.message}. A forced removal deletes the workspace but leaves this container, which may still hold its plan file; remove the container afterwards.`,
        leftoverPaths: [containerLeftover],
      };
    }

    // Delete worktree on host
    const hostResult = await this.worktreeManager.deleteWorkspace(
      projectPath,
      workspaceName,
      force,
      trusted,
      options
    );
    if (containerStop.kind !== "error") return hostResult;

    const errors = [`Failed to remove the devcontainer: ${containerStop.message}`];
    const leftoverPaths = [containerLeftover];
    if (!hostResult.success) {
      errors.push(hostResult.error);
      leftoverPaths.push(workspacePath);
    }
    return { success: false, error: errors.join("; "), leftoverPaths };
  }

  /**
   * Remove only the host worktree, without `devcontainer down`. For a creation rollback before
   * init: no container exists yet, and `devcontainer down` matches containers by path (#4775).
   */
  deleteHostWorktree(
    projectPath: string,
    workspaceName: string,
    force: boolean,
    trusted?: boolean,
    options?: { keepBranch?: boolean }
  ): Promise<{ success: true; deletedPath: string } | { success: false; error: string }> {
    return this.worktreeManager.deleteWorkspace(
      projectPath,
      workspaceName,
      force,
      trusted,
      options
    );
  }

  async forkWorkspace(params: WorkspaceForkParams): Promise<WorkspaceForkResult> {
    // Fork creates a new worktree - container will be built on first ensureReady
    return this.worktreeManager.forkWorkspace(params);
  }

  /**
   * Set the current workspace path for exec operations.
   * Called by workspaceService when switching to an existing workspace.
   */
  setCurrentWorkspacePath(workspacePath: string): void {
    this.currentWorkspacePath = workspacePath;
    this.refreshContainerRequirements();
  }

  /**
   * Get the remote workspace folder path (inside container).
   */
  getRemoteWorkspaceFolder(): string | undefined {
    return this.remoteWorkspaceFolder;
  }
}
