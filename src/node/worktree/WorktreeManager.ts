import { randomUUID } from "crypto";
import * as fsPromises from "fs/promises";
import * as path from "path";
import type {
  PendingMaterialization,
  WorkspaceCreationResult,
  WorkspaceForkParams,
  WorkspaceForkResult,
  InitLogger,
} from "@/node/runtime/Runtime";
import assert from "@/common/utils/assert";
import { listLocalBranches, cleanStaleLock, getCurrentBranch } from "@/node/git";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { execAsync, execFileAsync, type ExecFileAsyncOptions } from "@/node/utils/disposableExec";
import { getBashPath } from "@/node/utils/main/bashPath";
import { getProjectName } from "@/node/utils/runtime/helpers";
import { getErrorMessage } from "@/common/utils/errors";
import { shellQuote } from "@/common/utils/shell";
import { expandTilde } from "@/node/runtime/tildeExpansion";
import { toPosixPath } from "@/node/utils/paths";
import { log } from "@/node/services/log";
import {
  gitHooksAllowed,
  gitNoRepoAutomationEnv,
  gitNoRepoAutomationEnvForLocalRepo,
} from "@/node/utils/gitNoHooksEnv";
import {
  WORKTREE_CREATE_FETCH_REUSE_MS,
  WORKTREE_CREATE_FETCH_TIMEOUT_MS,
  WORKTREE_DELETE_GIT_TIMEOUT_MS,
} from "@/constants/terminationTimeouts";
import { syncLocalGitSubmodules } from "@/node/runtime/submoduleSync";
import { syncXumignoreFiles } from "./xumignore";
import { GitProgressParser, isGitProgressLine } from "./gitProgress";
import { realpathKeepingBackslash } from "@/node/utils/fs";

type GitExecOptions = Pick<ExecFileAsyncOptions, "env" | "signal" | "timeoutMs"> | undefined;

function isAbortError(_error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted ?? false;
}

/**
 * `git --version` capability results keyed by the PATH the probe inherits. Every sub-agent fork
 * creates a workspace, and each probe is a process spawn that blocks the event loop on a large
 * backend. WorktreeManager is constructed per runtime instance, so the cache is module-level.
 * `git` resolves through PATH, so the same PATH means the same binary for the backend's
 * lifetime; replacing git in place at the same path needs a backend restart to re-probe (an
 * upgrade just keeps the safe eager-creation path until then). Probe errors and cancellations
 * are not cached, so a missing git is probed again next time.
 */
const nativeHookRunnerSupportByPath = new Map<string, boolean>();
// Distinguish an unset PATH from an empty one; NUL cannot appear in an environment value.
const UNSET_PATH_KEY = "\u0000unset";

/** What a deferred origin sync's notes report when it leaves the reserved branch alone. */
const DEFERRED_SYNC_FALLBACK = "keeping the branch at its current commit";

/**
 * Per repository; module-level because each runtime constructs its own manager. Serializes
 * rewrites of the workspace branch map, which is written whole, and `git branch -m`, which moves
 * a branch's reflog through one fixed temporary file (logs/refs/.tmp-renamed-log): two at once
 * drop a mapping or fail one rename. Worktree creations named in the backend rename their branch
 * as soon as their checkout is done, so their renames can meet. Also serializes every other
 * write of a branch's config section through .git/config.lock (`worktree add -b`,
 * `branch --set-upstream-to`, `branch -d`): creations that share one origin fetch all reach
 * them in the same tick.
 */
const branchRefLocks = new MutexMap<string>();

type OriginFetchOutcome =
  | { kind: "fetched" }
  | { kind: "timed-out" }
  | { kind: "not-on-origin" }
  | { kind: "failed"; message: string };

interface SharedOriginFetch {
  readonly source: string;
  readonly outcome: Promise<OriginFetchOutcome>;
  settledAtMs?: number;
  waiters: number;
  readonly controller: AbortController;
}

const originFetches = new Map<string, SharedOriginFetch>();

function sweepOriginFetches(now: number): void {
  for (const [key, { settledAtMs }] of originFetches) {
    if (settledAtMs !== undefined && now - settledAtMs >= WORKTREE_CREATE_FETCH_REUSE_MS) {
      originFetches.delete(key);
    }
  }
}

/**
 * Keys a fetch by the ref it writes, refs/remotes/origin/<branch> in the repository's common git
 * dir. `source` is the worktree and the origin URL git contacts from it: only creations from one
 * worktree share a fetch, because per-worktree config (upload-pack, URL rewrites, transport) can
 * make the same URL reach another repository, and a changed origin fetches again.
 */
async function originFetchTarget(
  projectPath: string,
  trunkBranch: string,
  signal: AbortSignal | undefined
): Promise<{ key: string; source: string }> {
  const options = signal ? { signal } : undefined;
  using repoProc = execFileAsync(
    "git",
    ["-C", projectPath, "rev-parse", "--show-toplevel", "--git-common-dir"],
    options
  );
  using urlProc = execFileAsync(
    "git",
    // get-url applies url.<base>.insteadOf, so the key names the repository git contacts.
    ["-C", projectPath, "remote", "get-url", "origin"],
    options
  );
  const [[worktree, repository], originUrl] = await Promise.all([
    repoProc.result
      .then(async ({ stdout }) => {
        const [toplevel = "", commonDir = ""] = stdout.trim().split("\n");
        return [toplevel, await realpathKeepingBackslash(path.resolve(projectPath, commonDir))];
      })
      // An unreadable repository fails the fetch itself, which falls back to local refs.
      .catch(() => [path.resolve(projectPath), path.resolve(projectPath)]),
    // get-url exits 2 when the repository has no origin.
    urlProc.result.then(
      ({ stdout }) => stdout.trim(),
      () => ""
    ),
  ]);
  return {
    key: JSON.stringify([repository, trunkBranch]),
    source: JSON.stringify([worktree, originRemoteIdentity(originUrl, worktree)]),
  };
}

/**
 * Git resolves a relative local remote path against each worktree's top level, so one raw URL
 * can name a different remote per worktree. Local means what git's url_is_local_not_ssh means:
 * no scheme, and no colon before the first slash.
 */
function originRemoteIdentity(url: string, worktree: string): string {
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  const local = !url.includes("://") && (colon === -1 || (slash !== -1 && slash < colon));
  return local && !path.isAbsolute(url) ? path.resolve(worktree, url) : url;
}

function leaveOriginFetchAndStopIfAbandoned(key: string, entry: SharedOriginFetch): void {
  entry.waiters -= 1;
  if (entry.waiters > 0 || entry.settledAtMs !== undefined) return;
  if (originFetches.get(key) === entry) originFetches.delete(key);
  entry.controller.abort();
}

interface OriginSyncParams {
  projectPath: string;
  branchName: string;
  trunkBranch: string;
  initLogger: InitLogger;
  abortSignal?: AbortSignal;
  checkoutAbortSignal?: AbortSignal;
}

const PROTECTED_BRANCH_NAMES = ["main", "master", "trunk", "develop", "default"];
const MISSING_WORKTREE_ERROR_PATTERNS = ["not a working tree", "does not exist", "no such file"];

export class WorktreeManager {
  private readonly srcBaseDir: string;
  private readonly fetchTimeoutMs: number;

  constructor(srcBaseDir: string, options?: { fetchTimeoutMs?: number }) {
    // Expand tilde to actual home directory path for local file system operations
    this.srcBaseDir = expandTilde(srcBaseDir);
    this.fetchTimeoutMs = options?.fetchTimeoutMs ?? WORKTREE_CREATE_FETCH_TIMEOUT_MS;
  }

  getWorkspacePath(projectPath: string, workspaceName: string): string {
    const projectName = getProjectName(projectPath);
    return path.join(this.srcBaseDir, projectName, workspaceName);
  }

  private async getGitExecOptions(
    projectPath: string,
    trusted?: boolean,
    signal?: AbortSignal
  ): Promise<GitExecOptions> {
    const env = gitHooksAllowed(trusted)
      ? undefined
      : await gitNoRepoAutomationEnvForLocalRepo(projectPath, signal);
    return env || signal ? { ...(env ? { env } : {}), ...(signal ? { signal } : {}) } : undefined;
  }

  private async supportsNativeHookRunner(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const cacheKey = process.env.PATH ?? UNSET_PATH_KEY;
    const cached = nativeHookRunnerSupportByPath.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
      using proc = execFileAsync("git", ["--version"], { signal });
      const { stdout } = await proc.result;
      signal?.throwIfAborted();
      const version = /^git version (\d+)\.(\d+)/.exec(stdout.trim());
      const supported =
        version !== null &&
        (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 36));
      nativeHookRunnerSupportByPath.set(cacheKey, supported);
      return supported;
    } catch (error) {
      // Unknown/older Git retains eager creation; cancellation must still stop creation.
      if (signal?.aborted) throw error;
      return false;
    }
  }

  private async pruneWorktreesBestEffort(
    projectPath: string,
    noHooksEnv: GitExecOptions
  ): Promise<void> {
    try {
      using pruneProc = execFileAsync("git", ["-C", projectPath, "worktree", "prune"], noHooksEnv);
      await pruneProc.result;
    } catch {
      // Ignore prune errors during cleanup/idempotent flows.
    }
  }

  private async forceRemoveWorkspaceDirectory(workspacePath: string): Promise<void> {
    // Use bash for rm -rf on Windows; shellQuote prevents injection from malicious paths.
    using rmProc = execAsync(`rm -rf ${shellQuote(toPosixPath(workspacePath))}`, {
      shell: getBashPath(),
    });
    await rmProc.result;
  }

  async createWorkspace(params: {
    projectPath: string;
    branchName: string;
    directoryName?: string;
    trunkBranch: string;
    startPoint?: string;
    skipRemoteSync?: boolean;
    workspacePathOverride?: string;
    initLogger: InitLogger;
    abortSignal?: AbortSignal;
    env?: Record<string, string>;
    trusted?: boolean;
    /** See WorkspaceCreationParams.deferMaterialization. */
    deferMaterialization?: boolean;
  }): Promise<WorkspaceCreationResult> {
    const { projectPath, branchName, trunkBranch, initLogger } = params;
    // Disable git hooks for untrusted projects (prevents post-checkout execution).
    // Filter discovery is fail-closed, but creation callers consume a
    // structured result, so translate preflight failures at this boundary.
    let noHooksEnv: GitExecOptions;
    try {
      noHooksEnv = await this.getGitExecOptions(projectPath, params.trusted, params.abortSignal);
    } catch (error) {
      return { success: false, error: getErrorMessage(error) };
    }
    const workspaceName = params.directoryName ?? branchName;
    const workspacePath =
      params.workspacePathOverride ?? this.getWorkspacePath(projectPath, workspaceName);
    const skipRemoteSync = params.skipRemoteSync === true;
    const trimmedStartPoint = params.startPoint?.trim();
    const startPoint =
      trimmedStartPoint && trimmedStartPoint.length > 0 ? trimmedStartPoint : undefined;
    let worktreeCreated = false;
    let createdBranch = false;

    // Clean up stale lock before git operations on main repo
    cleanStaleLock(projectPath);

    try {
      initLogger.logStep("Creating git worktree...");

      // Create parent directory if needed
      const parentDir = path.dirname(workspacePath);
      try {
        await fsPromises.access(parentDir);
      } catch {
        await fsPromises.mkdir(parentDir, { recursive: true });
      }

      // Check if workspace already exists
      try {
        await fsPromises.access(workspacePath);
        return {
          success: false,
          error: `Workspace already exists at ${workspacePath}`,
        };
      } catch {
        // Workspace doesn't exist, proceed with creation
      }

      // Check if branch exists locally
      const localBranches = await listLocalBranches(projectPath);
      const branchExists = localBranches.includes(branchName);

      // Remote configuration can select executable upload-pack/helper
      // commands. When repo automation is disallowed, stay entirely on local
      // refs instead of executing any repo-configured fetch behavior.
      const remoteSyncAllowed = !skipRemoteSync && gitHooksAllowed(params.trusted);
      if (!skipRemoteSync && !remoteSyncAllowed) {
        initLogger.logStep(
          "Skipping origin fetch while project automation is disabled; using local state."
        );
      }
      // A deferred creation is announced as soon as this returns, and the origin fetch can take
      // seconds on a remote server, so the reservation reads local refs only and
      // materializeWorkspace fetches before the checkout, streaming to the creation card.
      const deferOriginSync = params.deferMaterialization === true && remoteSyncAllowed;
      const shouldUseOrigin = await this.chooseOriginBase({
        projectPath,
        trunkBranch,
        initLogger,
        noHooksEnv,
        remoteSyncAllowed,
        deferOriginSync,
      });

      // Files are populated by a separate checkout (materializeWorkspace) so large repositories
      // can stream progress, and so callers may announce the workspace before populating it.
      // Restore flows may supply an exact saved commit instead of the current trunk.
      const newBranchBase = startPoint ?? (shouldUseOrigin ? `origin/${trunkBranch}` : trunkBranch);
      const addResult = await branchRefLocks.withLock(projectPath, async () => {
        using addProc = execFileAsync(
          "git",
          [
            "-C",
            projectPath,
            "worktree",
            "add",
            "--no-checkout",
            ...(branchExists
              ? [workspacePath, branchName]
              : ["-b", branchName, workspacePath, newBranchBase]),
          ],
          noHooksEnv
        );
        return await addProc.result;
      });
      createdBranch = !branchExists;
      worktreeCreated = true;
      // git reports routine progress ("Preparing worktree", "Updating files") on stderr;
      // failures surface through the thrown error below, so none of this is error output.
      for (const line of `${addResult.stdout}\n${addResult.stderr}`.split(/[\r\n]/)) {
        if (line) initLogger.logStdout(line);
      }

      const pending = await this.pendingMaterializationFor({
        projectPath,
        branchName,
        branchExists,
        startPoint,
        shouldUseOrigin,
        deferOriginSync,
        noHooksEnv,
      });
      // Older Git needs the legacy hook checkout, which briefly changes HEAD. Keep it
      // before announcement so an immediate fork cannot observe its unborn placeholder.
      const nativeHookRunner =
        !gitHooksAllowed(params.trusted) ||
        (await this.supportsNativeHookRunner(params.abortSignal));
      if (params.deferMaterialization && nativeHookRunner) {
        await this.persistWorkspaceBranchMapping(projectPath, workspaceName, branchName);
        return { success: true, workspacePath, pendingMaterialization: pending, createdBranch };
      }

      await this.materializeWorkspace(
        {
          projectPath,
          workspacePath,
          branchName,
          trunkBranch,
          initLogger,
          abortSignal: params.abortSignal,
          env: params.env,
          trusted: params.trusted,
        },
        pending,
        { legacyHookCheckout: !nativeHookRunner }
      );

      await this.persistWorkspaceBranchMapping(projectPath, workspaceName, branchName);
      return { success: true, workspacePath, createdBranch };
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      if (!isAbortError(error, params.abortSignal)) {
        for (const line of errorMessage.split(/\r?\n/)) {
          if (line) initLogger.logStderr(line);
        }
      }

      if (!worktreeCreated) {
        return {
          success: false,
          error: errorMessage,
        };
      }

      try {
        await this.rollbackFailedWorkspaceCreation({
          projectPath,
          workspacePath,
          branchName,
          createdBranch,
          trusted: params.trusted,
        });
        return {
          success: false,
          error: errorMessage,
        };
      } catch (rollbackError) {
        return {
          success: false,
          error: `${errorMessage} (rollback failed: ${getErrorMessage(rollbackError)})`,
        };
      }
    }
  }

  /**
   * Whether a new branch should start from origin/<trunk> rather than local trunk: only when
   * local trunk can fast-forward to it (otherwise the user may have unpushed work). A deferred
   * sync checks the last fetched origin/<trunk> quietly; its post-fetch check reports notes.
   */
  private async chooseOriginBase(args: {
    projectPath: string;
    trunkBranch: string;
    initLogger: InitLogger;
    noHooksEnv: GitExecOptions;
    remoteSyncAllowed: boolean;
    deferOriginSync: boolean;
  }): Promise<boolean> {
    const { projectPath, trunkBranch, noHooksEnv } = args;
    if (args.deferOriginSync) {
      return this.trunkCanFastForwardToOrigin(projectPath, trunkBranch, noHooksEnv?.signal);
    }
    if (!args.remoteSyncAllowed) return false;
    return (
      (await this.fetchOriginTrunk(
        projectPath,
        trunkBranch,
        args.initLogger,
        noHooksEnv?.signal
      )) &&
      this.canFastForwardToOrigin(projectPath, trunkBranch, args.initLogger, noHooksEnv?.signal)
    );
  }

  /** The decisions a reserved worktree hands to materializeWorkspace. */
  private async pendingMaterializationFor(args: {
    projectPath: string;
    branchName: string;
    branchExists: boolean;
    startPoint: string | undefined;
    shouldUseOrigin: boolean;
    deferOriginSync: boolean;
    noHooksEnv: GitExecOptions;
  }): Promise<PendingMaterialization> {
    // Fast-forward existing branches to origin only when local trunk can fast-forward too
    // (preserves unpushed work).
    if (!args.deferOriginSync) {
      return { fastForwardFromOrigin: args.shouldUseOrigin && args.branchExists };
    }
    // A deferred sync decides the fast-forward after its fetch.
    const pending: PendingMaterialization = { fastForwardFromOrigin: false };
    if (args.branchExists) {
      return { ...pending, deferredOriginSync: { existingBranch: true, createdFromOrigin: false } };
    }
    // An explicit start point is the base the caller asked for; the sync leaves it alone.
    if (args.startPoint !== undefined) return pending;
    using tipProc = execFileAsync(
      "git",
      ["-C", args.projectPath, "rev-parse", `refs/heads/${args.branchName}`],
      args.noHooksEnv
    );
    return {
      ...pending,
      deferredOriginSync: {
        existingBranch: false,
        createdBranchTip: (await tipProc.result).stdout.trim(),
        createdFromOrigin: args.shouldUseOrigin,
      },
    };
  }

  /**
   * Populate a worktree reserved by createWorkspace: the origin sync a deferred reservation
   * skipped, streamed checkout, .xumignore sync, optional fast-forward, submodules. Throws on
   * failure without touching the worktree; a deferred checkout is already registered, so its
   * owner decides what happens to it.
   * abortSignal cancels every phase; when checkoutAbortSignal is given it is the only signal
   * the file checkout honours, so an owner that keeps a cancelled worktree gets complete files
   * (at the reserved base, when the cancellation lands during the origin sync) while
   * everything after them still stops.
   */
  async materializeWorkspace(
    params: {
      projectPath: string;
      workspacePath: string;
      branchName: string;
      trunkBranch: string;
      initLogger: InitLogger;
      abortSignal?: AbortSignal;
      checkoutAbortSignal?: AbortSignal;
      env?: Record<string, string>;
      trusted?: boolean;
    },
    pending: PendingMaterialization,
    options?: { legacyHookCheckout?: boolean }
  ): Promise<void> {
    const { projectPath, workspacePath, branchName, trunkBranch, initLogger } = params;
    const noHooksEnv = await this.getGitExecOptions(
      projectPath,
      params.trusted,
      params.abortSignal
    );

    const fastForwardFromOrigin = await this.syncOriginBeforeCheckout(params, pending, noHooksEnv);

    initLogger.logStep("Checking out files...");
    // Git's stderr mixes progress with diagnostics. Progress streams live; diagnostics are
    // held until the exit status is known so a failure is reported as error output once,
    // rather than streamed as output and then repeated as the error.
    const output: string[] = [];
    const progress = new GitProgressParser(
      (stage, percent) => initLogger.logProgress?.(stage, percent),
      (line) => output.push(line)
    );
    const stdout: string[] = [];
    const checkoutOptions = {
      ...noHooksEnv,
      onStderrData: (chunk: string) => progress.push(chunk),
      // Smudge filters and hooks inherit git's pipes; cancelling must not hang on them.
      killTreeOnTermination: true,
    };
    let restoreHeadOnFailure = false;
    try {
      // Populate the files while HEAD still holds the branch, so no other worktree can claim it
      // for as long as the checkout streams. Hooks stay off here and run separately below.
      // Submodule repos do not exist yet in a linked worktree, so recursion would fail;
      // syncLocalGitSubmodules materializes them below, like `git worktree add` does.
      // No --force: a deferred checkout runs in an announced workspace, so anything written
      // there meanwhile (a terminal, an editor) must fail the checkout, not be overwritten.
      using populateProc = execFileAsync(
        "git",
        [
          "-C",
          workspacePath,
          "-c",
          "core.hooksPath=/dev/null",
          "checkout",
          "--quiet",
          "--progress",
          "--no-recurse-submodules",
          branchName,
        ],
        {
          ...checkoutOptions,
          signal: params.checkoutAbortSignal ?? params.abortSignal,
          // git delays progress output by 2s, which hides it for most checkouts.
          env: { ...noHooksEnv?.env, GIT_PROGRESS_DELAY: "0" },
        }
      );
      stdout.push((await populateProc.result).stdout);
      if (gitHooksAllowed(params.trusted)) {
        if (options?.legacyHookCheckout !== true) {
          // Announced worktrees can be forked while hooks run. Invoke Git's hook runner
          // with the new-worktree arguments without ever releasing or changing HEAD.
          using tipProc = execFileAsync(
            "git",
            ["-C", workspacePath, "rev-parse", "HEAD"],
            noHooksEnv
          );
          const tip = (await tipProc.result).stdout.trim();
          // A failing hook may move HEAD; retain the legacy restoration guarantee.
          restoreHeadOnFailure = true;
          using hookProc = execFileAsync(
            "git",
            [
              "-C",
              workspacePath,
              "hook",
              "run",
              "--ignore-missing",
              "post-checkout",
              "--",
              "0".repeat(tip.length),
              tip,
              "1",
            ],
            checkoutOptions
          );
          stdout.push((await hookProc.result).stdout);
        } else {
          // The files are in place; switch onto the branch from an unborn ref so trusted
          // post-checkout hooks receive the same arguments as a plain `git worktree add` (null old
          // commit, new-worktree flag). Nothing is written, so the branch is unclaimed only for the
          // instant between these two commands.
          using unbornProc = execFileAsync(
            "git",
            ["-C", workspacePath, "symbolic-ref", "HEAD", `refs/heads/xum-unborn-${randomUUID()}`],
            noHooksEnv
          );
          await unbornProc.result;
          restoreHeadOnFailure = true;
          using switchProc = execFileAsync(
            "git",
            ["-C", workspacePath, "checkout", "--no-recurse-submodules", branchName],
            checkoutOptions
          );
          stdout.push((await switchProc.result).stdout);
        }
      }
      progress.flush();
      for (const line of [...output, ...stdout.flatMap((text) => text.split(/[\r\n]/))]) {
        if (line) initLogger.logStdout(line);
      }
    } catch (error) {
      progress.flush();
      // A retained (deferred) workspace must not be left on the placeholder ref or with the
      // empty pre-checkout index: a later commit would land on the placeholder or record every
      // tracked file as deleted. Put HEAD back on the branch and rebuild the index from it,
      // leaving the working tree alone. Runs without the caller's signal because an aborted
      // checkout needs the restore most.
      const restoreOptions = noHooksEnv?.env ? { env: noHooksEnv.env } : undefined;
      try {
        if (restoreHeadOnFailure) {
          // If another worktree claimed the branch during that instant, re-attaching would
          // leave two worktrees on it; detach at the tip instead and let the error report it.
          const claimedElsewhere = (await this.listWorktreeBlocks(projectPath, restoreOptions))
            .filter((block) => this.findWorktreeBlockByPath([block], workspacePath) === undefined)
            .some((block) => this.getWorktreeBranchName(block) === branchName);
          using restoreProc = execFileAsync(
            "git",
            claimedElsewhere
              ? [
                  "-C",
                  workspacePath,
                  "update-ref",
                  "--no-deref",
                  "HEAD",
                  `refs/heads/${branchName}`,
                ]
              : ["-C", workspacePath, "symbolic-ref", "HEAD", `refs/heads/${branchName}`],
            restoreOptions
          );
          await restoreProc.result;
        }
        using resetProc = execFileAsync(
          "git",
          ["-C", workspacePath, "reset", "--quiet"],
          restoreOptions
        );
        await resetProc.result;
      } catch {
        // The checkout error below is the one worth reporting.
      }
      const diagnostics = output.filter((line) => !isGitProgressLine(line));
      throw new Error(diagnostics.length > 0 ? diagnostics.join("\n") : getErrorMessage(error));
    }

    initLogger.logStep("Worktree created successfully");

    // Sync gitignored files declared in .xumignore (e.g. .env)
    // before init hooks run so they have access to secrets/config
    initLogger.logStep("Syncing .xumignore files...");
    await syncXumignoreFiles(projectPath, workspacePath, params.abortSignal);

    if (fastForwardFromOrigin) {
      await this.fastForwardToOrigin(workspacePath, trunkBranch, initLogger, noHooksEnv);
    }

    // Worktree creation is responsible for materializing the checkout completely.
    // Skills, docs, and other repo-managed files may live inside submodules, so make
    // them available before any runtime-specific provisioning or init hooks run.
    await syncLocalGitSubmodules({
      workspacePath,
      initLogger,
      abortSignal: params.abortSignal,
      env: params.env,
      trusted: params.trusted,
    });
  }

  /**
   * The origin sync a deferred reservation skipped, run before the checkout so a new branch
   * starts from the fetched trunk. Returns whether the existing branch should fast-forward
   * after the checkout. Every fallback keeps the reserved base.
   */
  private async syncOriginBeforeCheckout(
    params: OriginSyncParams,
    pending: PendingMaterialization,
    noHooksEnv: GitExecOptions
  ): Promise<boolean> {
    const sync = pending.deferredOriginSync;
    if (sync === undefined) return pending.fastForwardFromOrigin;
    try {
      return await this.fetchAndAdvanceBranch(params, sync, noHooksEnv);
    } catch (error) {
      // Archive aborts init but not the file checkout, and parks whatever this leaves, so it
      // skips the rest of the sync and checks out complete files at the reserved base.
      // Removal aborts the checkout too and still cancels here.
      if (params.abortSignal?.aborted === true && params.checkoutAbortSignal?.aborted === false) {
        log.debug("Deferred origin sync cancelled by archive; checking out the reserved base", {
          projectPath: params.projectPath,
          branchName: params.branchName,
        });
        return false;
      }
      throw error;
    }
  }

  private async fetchAndAdvanceBranch(
    params: OriginSyncParams,
    sync: NonNullable<PendingMaterialization["deferredOriginSync"]>,
    noHooksEnv: GitExecOptions
  ): Promise<boolean> {
    const { projectPath, trunkBranch, initLogger } = params;
    const fetched = await this.fetchOriginTrunk(
      projectPath,
      trunkBranch,
      initLogger,
      noHooksEnv?.signal,
      DEFERRED_SYNC_FALLBACK
    );
    if (
      !fetched ||
      !(await this.canFastForwardToOrigin(
        projectPath,
        trunkBranch,
        initLogger,
        params.abortSignal,
        DEFERRED_SYNC_FALLBACK
      ))
    ) {
      return false;
    }
    if (sync.existingBranch) return true;
    if (sync.createdBranchTip !== undefined) {
      await this.moveCreatedBranchToOrigin(params, sync.createdBranchTip, sync, noHooksEnv);
    }
    return false;
  }

  /**
   * No checkout exists yet, so moving the ref is all it takes. The compare-and-swap leaves a
   * branch that something else moved since the reservation alone.
   */
  private async moveCreatedBranchToOrigin(
    params: OriginSyncParams,
    reservedTip: string,
    sync: { createdFromOrigin: boolean },
    noHooksEnv: GitExecOptions
  ): Promise<void> {
    const { projectPath, branchName, trunkBranch, initLogger } = params;
    try {
      using moveProc = execFileAsync(
        "git",
        [
          "-C",
          projectPath,
          "update-ref",
          `refs/heads/${branchName}`,
          `refs/remotes/origin/${trunkBranch}`,
          reservedTip,
        ],
        noHooksEnv
      );
      await moveProc.result;
    } catch (error) {
      if (isAbortError(error, params.abortSignal)) throw error;
      initLogger.logStderr(
        `Note: Could not move ${branchName} to the fetched origin/${trunkBranch} (${getErrorMessage(error)}), ${DEFERRED_SYNC_FALLBACK}`
      );
      return;
    }
    initLogger.logStep(`Started ${branchName} from the latest origin/${trunkBranch}`);
    if (sync.createdFromOrigin) return;
    // An eager creation would have branched from origin/<trunk> and tracked it.
    try {
      await branchRefLocks.withLock(projectPath, async () => {
        using upstreamProc = execFileAsync(
          "git",
          ["-C", projectPath, "branch", `--set-upstream-to=origin/${trunkBranch}`, branchName],
          noHooksEnv
        );
        await upstreamProc.result;
      });
    } catch (error) {
      if (isAbortError(error, params.abortSignal)) throw error;
      initLogger.logStderr(
        `Note: Could not set origin/${trunkBranch} as the upstream of ${branchName} (${getErrorMessage(error)})`
      );
    }
  }

  private async rollbackFailedWorkspaceCreation(args: {
    projectPath: string;
    workspacePath: string;
    branchName: string;
    createdBranch: boolean;
    trusted?: boolean;
  }): Promise<void> {
    const noHooksEnv = await this.getGitExecOptions(args.projectPath, args.trusted);

    try {
      using removeProc = execFileAsync(
        "git",
        ["-C", args.projectPath, "worktree", "remove", "--force", args.workspacePath],
        noHooksEnv
      );
      await removeProc.result;
    } catch {
      // If git refuses to remove a partially-initialized worktree (for example because a
      // submodule checkout left extra files behind), fall back to pruning metadata and
      // deleting the directory so retries do not get stuck behind a stale collision.
      await this.pruneWorktreesBestEffort(args.projectPath, noHooksEnv);
      await this.forceRemoveWorkspaceDirectory(args.workspacePath);
    }

    // Best-effort cleanup - branch deletion below will still refuse if metadata remains.
    await this.pruneWorktreesBestEffort(args.projectPath, noHooksEnv);

    if (!args.createdBranch) {
      return;
    }

    await branchRefLocks.withLock(args.projectPath, async () => {
      using deleteProc = execFileAsync(
        "git",
        ["-C", args.projectPath, "branch", "-D", args.branchName],
        noHooksEnv
      );
      await deleteProc.result;
    });
  }

  /**
   * Fetch trunk branch from origin before worktree creation.
   * Returns true if fetch succeeded (origin is available for branching).
   * `fallback` overrides what the notes say happens instead (a deferred sync keeps the
   * reserved base, which may be the last fetched origin/<trunk> rather than local trunk).
   */
  private async fetchOriginTrunk(
    projectPath: string,
    trunkBranch: string,
    initLogger: InitLogger,
    signal: AbortSignal | undefined,
    fallback = "using local branch state"
  ): Promise<boolean> {
    const outcome = await this.joinOriginFetch(projectPath, trunkBranch, initLogger, signal);
    switch (outcome.kind) {
      case "fetched":
        initLogger.logStep("Fetched latest from origin");
        return true;
      case "timed-out": {
        const seconds = Math.round(this.fetchTimeoutMs / 1000);
        initLogger.logStderr(
          `Note: Fetch from origin did not finish within ${seconds}s (Git may be waiting on a credential helper or external authentication); ${fallback}`
        );
        return false;
      }
      case "not-on-origin":
        initLogger.logStep(`Branch "${trunkBranch}" not found on origin; ${fallback}.`);
        return false;
      case "failed":
        initLogger.logStderr(`Note: Could not fetch from origin (${outcome.message}), ${fallback}`);
        return false;
    }
  }

  private async joinOriginFetch(
    projectPath: string,
    trunkBranch: string,
    initLogger: InitLogger,
    callerSignal: AbortSignal | undefined
  ): Promise<OriginFetchOutcome> {
    const { key, source } = await originFetchTarget(projectPath, trunkBranch, callerSignal);
    callerSignal?.throwIfAborted();
    const now = performance.now();
    sweepOriginFetches(now);
    let entry = originFetches.get(key);
    // A fetch from another worktree or origin wrote the same ref, so its result says nothing here.
    if (entry?.source !== source) {
      entry = this.startOriginFetch(key, source, projectPath, trunkBranch);
      originFetches.set(key, entry);
    }
    entry.waiters += 1;
    try {
      initLogger.logStep(
        entry.settledAtMs === undefined
          ? `Fetching latest from origin/${trunkBranch}...`
          : `Reusing the origin/${trunkBranch} fetch that finished ${((now - entry.settledAtMs) / 1000).toFixed(1)}s ago`
      );
      const result = await raceWithAbortAndTimeout(entry.outcome, { signal: callerSignal });
      if (result.kind !== "ok") {
        callerSignal?.throwIfAborted();
        assert(false, "joinOriginFetch: only the caller's abort ends the wait early");
      }
      return result.value;
    } finally {
      leaveOriginFetchAndStopIfAbandoned(key, entry);
    }
  }

  private startOriginFetch(
    key: string,
    source: string,
    projectPath: string,
    trunkBranch: string
  ): SharedOriginFetch {
    const controller = new AbortController();
    // A credential helper such as Coder's askpass can block the fetch indefinitely while it waits
    // for external authentication, and even a killed fetch leaves helpers holding the stdio pipes.
    const deadline = AbortSignal.timeout(this.fetchTimeoutMs);
    const run = async (): Promise<OriginFetchOutcome> => {
      try {
        using fetchProc = execFileAsync(
          "git",
          ["-C", projectPath, "fetch", "origin", trunkBranch],
          {
            signal: AbortSignal.any([controller.signal, deadline]),
            killTreeOnTermination: true,
          }
        );
        await fetchProc.result;
        return { kind: "fetched" };
      } catch (error) {
        if (deadline.aborted) {
          log.warn("Worktree creation fetch timed out", {
            projectPath,
            trunkBranch,
            timeoutMs: this.fetchTimeoutMs,
          });
          return { kind: "timed-out" };
        }
        const message = getErrorMessage(error);
        return message.includes("couldn't find remote ref")
          ? { kind: "not-on-origin" }
          : { kind: "failed", message };
      }
    };
    const entry: SharedOriginFetch = {
      outcome: run().then((outcome) => {
        entry.settledAtMs = performance.now();
        // Only origin's answer is reused: the branch, or that origin has none (the usual case for
        // a sub-agent's unpushed parent branch). After a failure or timeout the next creation
        // fetches again, so a burst never branches from local refs once the network is back. A
        // fetch from another origin that finished first no longer describes the ref this one
        // just wrote.
        const published = originFetches.get(key);
        const answered = outcome.kind === "fetched" || outcome.kind === "not-on-origin";
        if (published === entry ? !answered : published?.settledAtMs !== undefined) {
          originFetches.delete(key);
        }
        return outcome;
      }),
      source,
      waiters: 0,
      controller,
    };
    return entry;
  }

  /**
   * Check if local trunk can fast-forward to origin/<trunk>.
   * Returns true if local is behind or equal to origin (safe to use origin).
   * Returns false if local is ahead or diverged (preserve local state).
   */
  private async canFastForwardToOrigin(
    projectPath: string,
    trunkBranch: string,
    initLogger: InitLogger,
    abortSignal?: AbortSignal,
    fallback = "using local state"
  ): Promise<boolean> {
    if (await this.trunkCanFastForwardToOrigin(projectPath, trunkBranch, abortSignal)) return true;
    initLogger.logStderr(
      `Note: Local ${trunkBranch} is ahead of or diverged from origin, ${fallback}`
    );
    return false;
  }

  /** canFastForwardToOrigin without the note; also false when origin/<trunk> is missing. */
  private async trunkCanFastForwardToOrigin(
    projectPath: string,
    trunkBranch: string,
    abortSignal?: AbortSignal
  ): Promise<boolean> {
    try {
      // Check if local trunk is an ancestor of origin/trunk
      // Exit code 0 = local is ancestor (can fast-forward), non-zero = cannot
      using proc = execFileAsync(
        "git",
        ["-C", projectPath, "merge-base", "--is-ancestor", trunkBranch, `origin/${trunkBranch}`],
        abortSignal ? { signal: abortSignal } : undefined
      );
      await proc.result;
      return true; // Local is behind or equal to origin
    } catch (error) {
      if (isAbortError(error, abortSignal)) {
        throw error;
      }
      // Local is ahead or diverged - preserve local state
      return false;
    }
  }

  /**
   * Fast-forward merge to latest origin/<trunkBranch> after checkout.
   * Best-effort operation for existing branches that may be behind origin.
   */
  private async fastForwardToOrigin(
    workspacePath: string,
    trunkBranch: string,
    initLogger: InitLogger,
    noHooksEnv: GitExecOptions
  ): Promise<void> {
    try {
      initLogger.logStep("Fast-forward merging...");

      using mergeProc = execFileAsync(
        "git",
        ["-C", workspacePath, "merge", "--ff-only", `origin/${trunkBranch}`],
        noHooksEnv
      );
      await mergeProc.result;
      initLogger.logStep("Fast-forwarded to latest origin successfully");
    } catch (mergeError) {
      if (isAbortError(mergeError, noHooksEnv?.signal)) {
        throw mergeError;
      }
      // Fast-forward not possible (diverged branches) - just warn
      const errorMsg = getErrorMessage(mergeError);
      initLogger.logStderr(`Note: Fast-forward failed (${errorMsg}), using local branch state`);
    }
  }

  async renameWorkspace(
    projectPath: string,
    oldName: string,
    newName: string,
    trusted?: boolean,
    options?: { renameBranch?: boolean }
  ): Promise<
    | { success: true; oldPath: string; newPath: string; branchRenamed: boolean }
    | { success: false; error: string }
  > {
    // Clean up stale lock before git operations on main repo
    cleanStaleLock(projectPath);

    // Disable git hooks for untrusted projects
    let noHooksEnv: GitExecOptions;
    try {
      noHooksEnv = await this.getGitExecOptions(projectPath, trusted);
    } catch (error) {
      return { success: false, error: `Failed to rename workspace: ${getErrorMessage(error)}` };
    }

    // Compute workspace paths using canonical method
    const oldPath = this.getWorkspacePath(projectPath, oldName);
    const newPath = this.getWorkspacePath(projectPath, newName);

    try {
      // Move the worktree directory (updates git's internal worktree metadata)
      using moveProc = execFileAsync(
        "git",
        ["-C", projectPath, "worktree", "move", oldPath, newPath],
        noHooksEnv
      );
      await moveProc.result;

      // Rename the tracked branch only when workspace identity still follows the old workspace
      // name. Diverged workspaces keep their original branch and must not rename unrelated refs.
      // An undo passes renameBranch instead: the names alone cannot tell whether the rename it
      // reverses moved the branch (a diverged branch may equal the new name, #4779).
      const originalBranchName =
        (await this.getPersistedWorkspaceBranchName(projectPath, oldName)) ?? oldName;
      let renamedBranchName = originalBranchName;
      if (options?.renameBranch ?? originalBranchName === oldName) {
        try {
          await branchRefLocks.withLock(projectPath, async () => {
            using branchProc = execFileAsync(
              "git",
              ["-C", newPath, "branch", "-m", oldName, newName],
              noHooksEnv
            );
            await branchProc.result;
          });
          renamedBranchName = newName;
        } catch {
          // Branch rename failed - this is fine, the directory was still moved.
        }
      }

      await this.updateWorkspaceBranchMapping(projectPath, oldName, newName, renamedBranchName);
      return {
        success: true,
        oldPath,
        newPath,
        branchRenamed: renamedBranchName !== originalBranchName,
      };
    } catch (error) {
      return { success: false, error: `Failed to rename workspace: ${getErrorMessage(error)}` };
    }
  }

  /**
   * Rename only the branch of a workspace, leaving its directory and name alone. `git branch -m`
   * also moves the HEAD of the linked worktree that has the branch checked out and its
   * `branch.<name>.*` config. It refuses an existing target branch. Deletion finds the branch
   * through the persisted mapping, so the mapping moves first and moves back if the rename
   * fails. A crash between the two then leaves the mapping on the new name, which no branch has,
   * rather than on the provisional one, which a later branch could take and deletion would
   * then remove.
   */
  async renameWorkspaceBranch(
    projectPath: string,
    workspaceName: string,
    oldBranchName: string,
    newBranchName: string,
    trusted?: boolean
  ): Promise<{ success: true } | { success: false; error: string }> {
    cleanStaleLock(projectPath);
    let noHooksEnv: GitExecOptions;
    try {
      noHooksEnv = await this.getGitExecOptions(projectPath, trusted);
    } catch (error) {
      return { success: false, error: getErrorMessage(error) };
    }
    try {
      await this.persistWorkspaceBranchMapping(projectPath, workspaceName, newBranchName);
    } catch (error) {
      return { success: false, error: getErrorMessage(error) };
    }
    try {
      await branchRefLocks.withLock(projectPath, async () => {
        using branchProc = execFileAsync(
          "git",
          ["-C", projectPath, "branch", "-m", oldBranchName, newBranchName],
          noHooksEnv
        );
        await branchProc.result;
      });
      return { success: true };
    } catch (error) {
      const renameError = getErrorMessage(error);
      try {
        await this.persistWorkspaceBranchMapping(projectPath, workspaceName, oldBranchName);
      } catch (revertError) {
        return {
          success: false,
          error: `${renameError} (restoring the branch mapping to ${oldBranchName} failed: ${getErrorMessage(revertError)})`,
        };
      }
      return { success: false, error: renameError };
    }
  }

  async canDeleteWorkspaceWithoutForce(
    projectPath: string,
    workspaceName: string,
    trusted?: boolean
  ): Promise<{ success: true } | { success: false; error: string }> {
    // Match deleteWorkspace() semantics so preflight stays idempotent and non-destructive.
    cleanStaleLock(projectPath);

    const workspacePath = this.getWorkspacePath(projectPath, workspaceName);
    const isInPlace = projectPath === workspaceName;

    try {
      await fsPromises.access(workspacePath);
    } catch {
      return { success: true };
    }

    if (isInPlace) {
      return { success: true };
    }

    // Resolve the git environment only after the idempotent checks above:
    // repo-aware filter discovery fails closed when the main checkout is
    // missing or corrupted, and preflight must keep returning its declared
    // result so stale workspaces stay deletable (via force).
    let noHooksEnv: GitExecOptions;
    try {
      noHooksEnv = await this.getGitExecOptions(projectPath, trusted);
    } catch (error) {
      return {
        success: false,
        error: `Failed to inspect worktree before deletion: ${getErrorMessage(error)}`,
      };
    }

    try {
      const workspaceBlock = this.findWorktreeBlockByPath(
        await this.listWorktreeBlocks(projectPath, noHooksEnv),
        workspacePath
      );

      if (!workspaceBlock) {
        return {
          success: false,
          error: `Workspace is not registered as a git worktree: ${workspacePath}`,
        };
      }

      const isLocked = workspaceBlock.split("\n").some((line) => {
        const trimmed = line.trim();
        return trimmed === "locked" || trimmed.startsWith("locked ");
      });
      if (isLocked) {
        return {
          success: false,
          error: "Workspace is locked and requires force removal",
        };
      }
    } catch (error) {
      return {
        success: false,
        error: `Failed to inspect worktree before deletion: ${getErrorMessage(error)}`,
      };
    }

    try {
      using statusProc = execFileAsync(
        "git",
        ["-C", workspacePath, "status", "--porcelain", "--untracked-files=all"],
        noHooksEnv
      );
      const { stdout } = await statusProc.result;
      if (stdout.trim().length > 0) {
        return {
          success: false,
          error: "Workspace has uncommitted or untracked changes",
        };
      }
    } catch (error) {
      return {
        success: false,
        error: `Failed to inspect worktree before deletion: ${getErrorMessage(error)}`,
      };
    }

    return { success: true };
  }

  async deleteWorkspace(
    projectPath: string,
    workspaceName: string,
    force: boolean,
    trusted?: boolean,
    options?: { keepBranch?: boolean }
  ): Promise<{ success: true; deletedPath: string } | { success: false; error: string }> {
    // Clean up stale lock before git operations on main repo
    cleanStaleLock(projectPath);

    // Disable git hooks for untrusted projects and bound every git cleanup command.
    let repoInspectionError: string | null = null;
    let gitExecOptions: GitExecOptions;
    try {
      gitExecOptions = await this.getGitExecOptions(projectPath, trusted);
    } catch (error) {
      // Repo-aware filter discovery fails closed when the main checkout is
      // missing or corrupted. Cleanup must still work, so fall back to the
      // static automation-off environment; content-inspecting git commands
      // are skipped below while this error is set.
      repoInspectionError = getErrorMessage(error);
      gitExecOptions = { env: gitNoRepoAutomationEnv() };
    }
    const noHooksEnv: GitExecOptions = {
      ...gitExecOptions,
      timeoutMs: WORKTREE_DELETE_GIT_TIMEOUT_MS,
    };

    // In-place workspaces are identified by projectPath === workspaceName.
    // These are direct workspace directories (e.g., CLI/benchmark sessions), not git worktrees.
    const isInPlace = projectPath === workspaceName;
    const deletedPath = this.getWorkspacePath(projectPath, workspaceName);
    const branchName = isInPlace
      ? null
      : await this.getPersistedWorkspaceBranchName(projectPath, workspaceName);
    // Preserve legacy cleanup semantics for workspaces that predate branch-map persistence:
    // those always used workspaceName === branchName. Fall back to the workspace name only while
    // git still registers this workspace's checkout on that branch, which proves the branch is
    // ours. Without a map entry or a checkout nothing does: a removal retry is exactly that state
    // (the first attempt removed the checkout and dropped the entry, then deregistration or a
    // later runtime step failed), and `git branch -D <name>` would delete an unrelated user
    // branch named like the workspace directory.
    const allowWorkspaceNameFallback =
      !branchName &&
      !isInPlace &&
      (await this.isWorkspaceCheckoutOnBranch(
        projectPath,
        deletedPath,
        workspaceName.trim(),
        noHooksEnv
      ));
    const branchDeleteArgs = {
      projectPath,
      workspaceName,
      branchName,
      force,
      isInPlace,
      noHooksEnv,
      allowWorkspaceNameFallback,
    };
    const deleteBranchAndSucceed = async (pruneWorktrees = false) => {
      if (pruneWorktrees) {
        await this.pruneWorktreesBestEffort(projectPath, noHooksEnv);
      }
      if (!options?.keepBranch) await this.deleteWorkspaceBranchIfSafe(branchDeleteArgs);
      await this.deletePersistedWorkspaceBranchMapping(projectPath, workspaceName);
      return { success: true as const, deletedPath };
    };

    try {
      await fsPromises.access(deletedPath);
    } catch {
      return deleteBranchAndSucceed(!isInPlace);
    }

    // For in-place workspaces, there's no worktree to remove.
    // The workspace directory itself is the user's real project checkout.
    if (isInPlace) {
      return { success: true, deletedPath };
    }

    if (repoInspectionError !== null) {
      // Without repo-aware filter overrides, git worktree remove must not run:
      // its dirty-worktree check refreshes the index, which can execute
      // repo-configured clean filters. Force removal bypasses git content
      // inspection entirely; non-force deletion reports the blocker instead.
      if (!force) {
        return { success: false, error: `Failed to remove worktree: ${repoInspectionError}` };
      }
      try {
        await this.pruneWorktreesBestEffort(projectPath, noHooksEnv);
        await this.forceRemoveWorkspaceDirectory(deletedPath);
        return deleteBranchAndSucceed();
      } catch (rmError) {
        return {
          success: false,
          error: `Failed to remove worktree via git and rm: ${getErrorMessage(rmError)}`,
        };
      }
    }

    try {
      await this.removeGitWorktree(projectPath, deletedPath, force, noHooksEnv);
      return deleteBranchAndSucceed();
    } catch (error) {
      const message = getErrorMessage(error);

      if (this.isMissingWorktreeError(message)) {
        return deleteBranchAndSucceed(true);
      }

      if (!force) {
        return { success: false, error: `Failed to remove worktree: ${message}` };
      }

      try {
        await this.pruneWorktreesBestEffort(projectPath, noHooksEnv);
        await this.forceRemoveWorkspaceDirectory(deletedPath);
        return deleteBranchAndSucceed();
      } catch (rmError) {
        return {
          success: false,
          error: `Failed to remove worktree via git and rm: ${getErrorMessage(rmError)}`,
        };
      }
    }
  }

  private async listWorktreeBlocks(
    projectPath: string,
    noHooksEnv: GitExecOptions
  ): Promise<string[]> {
    using worktreeProc = execFileAsync(
      "git",
      ["-C", projectPath, "worktree", "list", "--porcelain"],
      noHooksEnv
    );
    const { stdout } = await worktreeProc.result;
    return stdout.split("\n\n").filter((block) => block.trim().length > 0);
  }

  private findWorktreeBlockByPath(
    worktreeBlocks: string[],
    workspacePath: string
  ): string | undefined {
    const resolvedWorkspacePath = path.resolve(workspacePath);
    return worktreeBlocks.find((block) => {
      return block.split("\n").some((line) => {
        if (!line.startsWith("worktree ")) {
          return false;
        }
        return path.resolve(line.slice("worktree ".length).trim()) === resolvedWorkspacePath;
      });
    });
  }

  /** Whether git registers a worktree at workspacePath with branchName checked out. */
  private async isWorkspaceCheckoutOnBranch(
    projectPath: string,
    workspacePath: string,
    branchName: string,
    noHooksEnv: GitExecOptions
  ): Promise<boolean> {
    try {
      const block = this.findWorktreeBlockByPath(
        await this.listWorktreeBlocks(projectPath, noHooksEnv),
        workspacePath
      );
      return block !== undefined && this.getWorktreeBranchName(block) === branchName;
    } catch (error) {
      // Unproven ownership keeps the branch.
      log.debug("Failed to list worktrees; skipping the workspace-name branch fallback", {
        projectPath,
        error: getErrorMessage(error),
      });
      return false;
    }
  }

  private getWorktreeBranchName(worktreeBlock: string): string | null {
    const branchLine = worktreeBlock
      .split("\n")
      .find((line) => line.startsWith("branch refs/heads/"));
    return branchLine ? branchLine.slice("branch refs/heads/".length).trim() || null : null;
  }

  private async persistWorkspaceBranchMapping(
    projectPath: string,
    workspaceName: string,
    branchName: string
  ): Promise<void> {
    // Divergent workspace and branch names rely on this mapping for safe stale-worktree
    // cleanup, so callers must see persistence failures instead of silently proceeding.
    await branchRefLocks.withLock(projectPath, async () => {
      const branchMap = await this.readWorkspaceBranchMap(projectPath);
      branchMap[workspaceName] = branchName;
      await this.writeWorkspaceBranchMap(projectPath, branchMap);
    });
  }

  private async updateWorkspaceBranchMapping(
    projectPath: string,
    oldWorkspaceName: string,
    newWorkspaceName: string,
    branchName: string | null
  ): Promise<void> {
    // Rename can leave the branch name different from the workspace directory, so keep the
    // mapping update on the main control path rather than silently ignoring write failures.
    await branchRefLocks.withLock(projectPath, async () => {
      const branchMap = await this.readWorkspaceBranchMap(projectPath);
      const resolvedBranchName = branchName?.trim() ?? branchMap[oldWorkspaceName]?.trim();
      delete branchMap[oldWorkspaceName];
      if (resolvedBranchName) {
        branchMap[newWorkspaceName] = resolvedBranchName;
      }
      await this.writeWorkspaceBranchMap(projectPath, branchMap);
    });
  }

  private async getPersistedWorkspaceBranchName(
    projectPath: string,
    workspaceName: string
  ): Promise<string | null> {
    const branchName = (await this.readWorkspaceBranchMap(projectPath))[workspaceName]?.trim();
    return branchName || null;
  }

  private async deletePersistedWorkspaceBranchMapping(
    projectPath: string,
    workspaceName: string
  ): Promise<void> {
    try {
      await branchRefLocks.withLock(projectPath, async () => {
        const branchMap = await this.readWorkspaceBranchMap(projectPath);
        if (!(workspaceName in branchMap)) {
          return;
        }
        delete branchMap[workspaceName];
        await this.writeWorkspaceBranchMap(projectPath, branchMap);
      });
    } catch (error) {
      log.debug("Failed to delete workspace branch mapping", {
        projectPath,
        workspaceName,
        error: getErrorMessage(error),
      });
    }
  }

  private async readWorkspaceBranchMap(projectPath: string): Promise<Record<string, string>> {
    try {
      const contents = await fsPromises.readFile(
        await this.getWorkspaceBranchMapPath(projectPath),
        "utf8"
      );
      const parsed: unknown = JSON.parse(contents);
      if (typeof parsed !== "object" || parsed === null) {
        return {};
      }
      return Object.fromEntries(
        Object.entries(parsed).filter(([workspaceName, branchName]) => {
          return (
            workspaceName.trim().length > 0 &&
            typeof branchName === "string" &&
            branchName.trim().length > 0
          );
        })
      );
    } catch {
      return {};
    }
  }

  private async writeWorkspaceBranchMap(
    projectPath: string,
    branchMap: Record<string, string>
  ): Promise<void> {
    const branchMapPath = await this.getWorkspaceBranchMapPath(projectPath);
    if (Object.keys(branchMap).length === 0) {
      await fsPromises.rm(branchMapPath, { force: true });
      return;
    }
    await fsPromises.writeFile(branchMapPath, `${JSON.stringify(branchMap, null, 2)}\n`);
  }

  private async getWorkspaceBranchMapPath(projectPath: string): Promise<string> {
    const gitPath = path.join(projectPath, ".git");

    try {
      const gitPathStat = await fsPromises.stat(gitPath);
      if (gitPathStat.isDirectory()) {
        return path.join(gitPath, "mux-workspace-branches.json");
      }

      const gitDirRef = await fsPromises.readFile(gitPath, "utf8");
      const gitDirPrefix = "gitdir:";
      const gitDirLine = gitDirRef.trim();
      if (gitDirLine.startsWith(gitDirPrefix)) {
        return path.join(
          path.resolve(projectPath, gitDirLine.slice(gitDirPrefix.length).trim()),
          "mux-workspace-branches.json"
        );
      }
    } catch {
      // Fall through to the default .git path when git metadata is unavailable.
    }

    return path.join(gitPath, "mux-workspace-branches.json");
  }

  private async deleteWorkspaceBranchIfSafe(args: {
    projectPath: string;
    workspaceName: string;
    branchName: string | null;
    force: boolean;
    isInPlace: boolean;
    noHooksEnv: GitExecOptions;
    allowWorkspaceNameFallback: boolean;
  }): Promise<void> {
    // For git worktree workspaces, workspaceName is the branch name.
    // Now that archiving exists, deleting a workspace should also delete its local branch by default.
    if (args.isInPlace) {
      return;
    }

    const branchToDelete =
      args.branchName?.trim() ?? (args.allowWorkspaceNameFallback ? args.workspaceName.trim() : "");
    if (!branchToDelete) {
      log.debug("Skipping git branch deletion: workspace branch is unknown", {
        projectPath: args.projectPath,
        workspaceName: args.workspaceName,
      });
      return;
    }

    let localBranches: string[];
    try {
      localBranches = await listLocalBranches(args.projectPath, args.noHooksEnv);
    } catch (error) {
      log.debug("Failed to list local branches; skipping branch deletion", {
        projectPath: args.projectPath,
        workspaceName: branchToDelete,
        error: getErrorMessage(error),
      });
      return;
    }

    if (!localBranches.includes(branchToDelete)) {
      log.debug("Skipping git branch deletion: branch does not exist locally", {
        projectPath: args.projectPath,
        workspaceName: branchToDelete,
      });
      return;
    }

    const protectedBranches = await this.getProtectedBranches(
      args.projectPath,
      localBranches,
      args.noHooksEnv
    );
    if (protectedBranches.has(branchToDelete)) {
      log.debug("Skipping git branch deletion: protected branch", {
        projectPath: args.projectPath,
        workspaceName: branchToDelete,
      });
      return;
    }

    if (
      await this.isBranchCheckedOutByWorktree(args.projectPath, branchToDelete, args.noHooksEnv)
    ) {
      log.debug("Skipping git branch deletion: branch still checked out by a worktree", {
        projectPath: args.projectPath,
        workspaceName: branchToDelete,
      });
      return;
    }

    const deleteFlag = args.force ? "-D" : "-d";
    try {
      await branchRefLocks.withLock(args.projectPath, async () => {
        using deleteProc = execFileAsync(
          "git",
          ["-C", args.projectPath, "branch", deleteFlag, branchToDelete],
          args.noHooksEnv
        );
        await deleteProc.result;
      });
    } catch (error) {
      // Best-effort: workspace deletion should not fail just because branch cleanup failed.
      log.debug("Failed to delete git branch after removing worktree", {
        projectPath: args.projectPath,
        workspaceName: branchToDelete,
        error: getErrorMessage(error),
      });
    }
  }

  private async getProtectedBranches(
    projectPath: string,
    localBranches: string[],
    noHooksEnv: GitExecOptions
  ): Promise<Set<string>> {
    const protectedBranches = new Set<string>(PROTECTED_BRANCH_NAMES);

    // If there's only one local branch, treat it as protected (likely trunk).
    if (localBranches.length === 1) {
      protectedBranches.add(localBranches[0]);
    }

    const currentBranch = await getCurrentBranch(projectPath, noHooksEnv);
    if (currentBranch) {
      protectedBranches.add(currentBranch);
    }

    // If origin/HEAD points at a local branch, also treat it as protected.
    try {
      using originHeadProc = execFileAsync(
        "git",
        ["-C", projectPath, "symbolic-ref", "refs/remotes/origin/HEAD"],
        noHooksEnv
      );
      const { stdout } = await originHeadProc.result;
      const ref = stdout.trim();
      const prefix = "refs/remotes/origin/";
      if (ref.startsWith(prefix)) {
        protectedBranches.add(ref.slice(prefix.length));
      }
    } catch {
      // No origin/HEAD (or not a git repo) - ignore.
    }

    return protectedBranches;
  }

  private async isBranchCheckedOutByWorktree(
    projectPath: string,
    branchName: string,
    noHooksEnv: GitExecOptions
  ): Promise<boolean> {
    try {
      const worktreeBlocks = await this.listWorktreeBlocks(projectPath, noHooksEnv);
      return worktreeBlocks.some((block) => this.getWorktreeBranchName(block) === branchName);
    } catch (error) {
      // If the worktree list fails, proceed anyway - git itself will refuse to delete a checked-out branch.
      log.debug("Failed to check worktree list before branch deletion; proceeding", {
        projectPath,
        workspaceName: branchName,
        error: getErrorMessage(error),
      });
      return false;
    }
  }

  private async removeGitWorktree(
    projectPath: string,
    workspacePath: string,
    force: boolean,
    noHooksEnv: GitExecOptions
  ): Promise<void> {
    const removeArgs = ["-C", projectPath, "worktree", "remove"];
    if (force) {
      removeArgs.push("--force");
    }
    removeArgs.push(workspacePath);

    using proc = execFileAsync("git", removeArgs, noHooksEnv);
    await proc.result;
  }

  private isMissingWorktreeError(message: string): boolean {
    const normalizedError = message.toLowerCase();
    return MISSING_WORKTREE_ERROR_PATTERNS.some((pattern) => normalizedError.includes(pattern));
  }

  async forkWorkspace(
    params: WorkspaceForkParams,
    options?: {
      /**
       * Explicit source checkout path. Overrides the name-derived path for sources whose
       * persisted path diverges from their name (e.g. isolation: "none" tasks sharing a parent
       * checkout). See WorktreeRuntime.forkWorkspace.
       */
      sourceWorkspacePath?: string;
    }
  ): Promise<WorkspaceForkResult> {
    const { projectPath, sourceWorkspaceName, newWorkspaceName, initLogger } = params;

    const sourceWorkspacePath =
      options?.sourceWorkspacePath ?? this.getWorkspacePath(projectPath, sourceWorkspaceName);

    // Get current branch from source workspace
    try {
      using proc = execFileAsync(
        "git",
        ["-C", sourceWorkspacePath, "branch", "--show-current"],
        params.abortSignal ? { signal: params.abortSignal } : undefined
      );
      const { stdout } = await proc.result;
      const sourceBranch = stdout.trim();

      if (!sourceBranch) {
        return {
          success: false,
          error: "Failed to detect branch in source workspace",
        };
      }

      // Use createWorkspace with sourceBranch as trunk to fork from source branch
      const createResult = await this.createWorkspace({
        projectPath,
        branchName: newWorkspaceName,
        directoryName: newWorkspaceName,
        trunkBranch: sourceBranch, // Fork from source branch instead of main/master
        initLogger,
        abortSignal: params.abortSignal,
        env: params.env,
        trusted: params.trusted,
      });

      if (!createResult.success || !createResult.workspacePath) {
        return {
          success: false,
          error: createResult.error ?? "Failed to create workspace",
        };
      }

      return {
        success: true,
        workspacePath: createResult.workspacePath,
        sourceBranch,
        createdBranch: createResult.createdBranch,
      };
    } catch (error) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }
}
