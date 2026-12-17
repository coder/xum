import * as fsp from "node:fs/promises";
import path from "node:path";

import { Err, Ok, type Result } from "@/common/types/result";
import { isWorktreeRuntime } from "@/common/types/runtime";
import type { FrontendWorkspaceMetadata, WorkspaceMetadata } from "@/common/types/workspace";
import { listProjectMetadataRelativePaths } from "@/common/compat/legacyMux";
import { isMultiProject } from "@/common/utils/multiProject";
import type { Config, SecretsStore } from "@/node/config";
import { WorktreeRuntime } from "@/node/runtime/WorktreeRuntime";
import {
  runProjectLifecycleHook,
  type ProjectLifecycleHookResult,
} from "@/node/services/projectLifecycleHooks";
import { log } from "@/node/services/log";
import { isWorkspaceTrustedForSharedExecution } from "@/node/services/utils/workspaceTrust";
import { projectAutomationDisabled } from "@/node/utils/projectAutomation";
import { execFileAsync } from "@/node/utils/disposableExec";

/**
 * Eligibility decision for a kept-worktree cleanup pass. The reasons are user-facing (the manual
 * "Clean generated outputs" action reports them), so they stay short and actionable.
 */
export type KeptWorktreeCleanupDecision = { eligible: true } | { eligible: false; reason: string };

export type CleanupCandidateMetadata = WorkspaceMetadata &
  Partial<Pick<FrontendWorkspaceMetadata, "namedWorkspacePath" | "transcriptOnly">>;

/**
 * Whether this workspace's checkout may run its project's `.xum/cleanup` hook.
 *
 * Only managed worktrees qualify: shared-checkout sub-agents (taskIsolation "none"), scratch
 * workspaces, transcript-only entries (checkout already gone) and multi-project workspaces
 * (several projects share one checkout; per-project init semantics differ) never do.
 */
export function decideKeptWorktreeCleanup(
  metadata: CleanupCandidateMetadata
): KeptWorktreeCleanupDecision {
  if (metadata.kind === "scratch") {
    return { eligible: false, reason: "Scratch workspaces have no managed worktree" };
  }
  if (metadata.taskIsolation === "none") {
    return {
      eligible: false,
      reason: "Shared-checkout sub-agents do not own a managed worktree",
    };
  }
  if (!isWorktreeRuntime(metadata.runtimeConfig)) {
    return {
      eligible: false,
      reason: "Kept-worktree cleanup is only supported for worktree runtimes",
    };
  }
  if (metadata.transcriptOnly) {
    return { eligible: false, reason: "This workspace's checkout directory is missing" };
  }
  if (Array.isArray(metadata.projects) && metadata.projects.length > 1) {
    return { eligible: false, reason: "Multi-project workspaces are not supported for cleanup" };
  }
  if (typeof metadata.namedWorkspacePath !== "string") {
    return { eligible: false, reason: "This workspace has no persisted checkout path" };
  }
  return { eligible: true };
}

const GIT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether the checkout holds an executable `.xum/cleanup` hook file. Only regular executable
 * files count: a symlinked or non-regular hook is treated as no hook (nothing gets probed or
 * executed through it).
 */
async function hasExecutableHookFile(checkoutPath: string): Promise<boolean> {
  for (const candidate of listProjectMetadataRelativePaths("cleanup")) {
    const stat = await fsp.lstat(path.join(checkoutPath, candidate)).catch(() => null);
    if (!stat) continue;
    if (!stat.isFile() || (stat.mode & 0o111) === 0) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Proves the checkout a cleanup hook would run in is exactly the managed worktree this runtime
 * derives for the workspace, is not entered through a symlink, and is linked as a git worktree of
 * the workspace's project. Cleanup executes project code with the workspace's full secrets env, so
 * a persisted path that was tampered with (or never was a managed worktree) must be refused
 * instead of probed or executed.
 */
export async function verifyCleanupCheckoutOwnership(
  metadata: CleanupCandidateMetadata
): Promise<Result<void>> {
  const runtimeConfig = metadata.runtimeConfig;
  if (!isWorktreeRuntime(runtimeConfig)) {
    return Err("Kept-worktree cleanup is only supported for worktree runtimes");
  }
  const checkoutPath = metadata.namedWorkspacePath;
  if (typeof checkoutPath !== "string") {
    return Err("This workspace has no persisted checkout path");
  }

  const expectedPath = new WorktreeRuntime(runtimeConfig.srcBaseDir).getWorkspacePath(
    metadata.projectPath,
    metadata.name
  );
  const resolvedCheckout = path.resolve(checkoutPath);
  if (resolvedCheckout !== path.resolve(expectedPath)) {
    return Err("The checkout path does not match the workspace's managed worktree path");
  }

  const components = await verifyRealDirectoryComponents(resolvedCheckout);
  if (!components.success) return components;

  // A managed worktree links its repository through a regular .git file, never a directory.
  const gitLink = await fsp.lstat(path.join(resolvedCheckout, ".git")).catch(() => null);
  if (!gitLink?.isFile()) {
    return Err("The checkout's .git entry is missing or not a regular worktree link file");
  }

  return await verifyGitWorktreeLink(metadata.projectPath, resolvedCheckout);
}

/** Proves the checkout's git links point at the project repository's registered worktrees. */
async function verifyGitWorktreeLink(
  projectPath: string,
  resolvedCheckout: string
): Promise<Result<void>> {
  const checkoutGitDir = await gitRevParse(resolvedCheckout, "--git-dir");
  const checkoutCommonDir = await gitRevParse(resolvedCheckout, "--git-common-dir");
  const projectCommonDir = await gitRevParse(projectPath, "--git-common-dir");
  if (!projectCommonDir || checkoutCommonDir !== projectCommonDir) {
    return Err(
      projectCommonDir
        ? "The checkout is not linked to the project's git repository"
        : "Could not read the checkout's git repository links"
    );
  }
  if (
    !checkoutGitDir ||
    path.dirname(checkoutGitDir) !== path.join(projectCommonDir, "worktrees")
  ) {
    return Err("The checkout is not a linked git worktree of the project repository");
  }
  if (!(await listsWorktree(projectPath, resolvedCheckout))) {
    return Err("The project repository does not list this checkout as one of its worktrees");
  }
  return Ok(undefined);
}

/** Walks the path's components with lstat: no symlink components, and the target is a directory. */
async function verifyRealDirectoryComponents(root: string): Promise<Result<void>> {
  let accumulated = "";
  let lastStat: Awaited<ReturnType<typeof fsp.lstat>> | null = null;
  for (const segment of root.split(path.sep)) {
    if (segment.length === 0) {
      if (accumulated === "") {
        accumulated = path.sep;
      }
      continue;
    }
    accumulated = path.join(accumulated, segment);
    lastStat = await fsp.lstat(accumulated).catch(() => null);
    if (!lastStat) {
      return Err(`The checkout path component does not exist: ${accumulated}`);
    }
    if (lastStat.isSymbolicLink()) {
      return Err("The checkout path contains a symbolic link component");
    }
  }
  if (!lastStat?.isDirectory()) {
    return Err("The checkout path is not a directory");
  }
  return Ok(undefined);
}

async function gitRevParse(
  cwd: string,
  ref: "--git-dir" | "--git-common-dir"
): Promise<string | null> {
  try {
    using proc = execFileAsync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", ref], {
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
    });
    const { stdout } = await proc.result;
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

async function listsWorktree(projectPath: string, checkoutPath: string): Promise<boolean> {
  try {
    using proc = execFileAsync("git", ["-C", projectPath, "worktree", "list", "--porcelain"], {
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
    });
    const { stdout } = await proc.result;
    return stdout.split("\n").some((line) => line === `worktree ${checkoutPath}`);
  } catch {
    return false;
  }
}

/**
 * Runs a workspace's `.xum/cleanup` project hooks through the shared lifecycle-hook runner and
 * reports which projects actually had an executable hook. Persisting the need-to-re-init marker
 * is the caller's job, done BEFORE `run` so a partial cleanup can never leave a workspace that
 * looks ready while its generated outputs are gone.
 */
export class KeptWorktreeCleanupRunner {
  constructor(
    private readonly config: Config,
    private readonly secretsStore: Pick<SecretsStore, "getEffectiveSecrets">
  ) {}

  /**
   * Which of the workspace's projects hold an executable `.xum/cleanup` hook. Nothing is executed
   * and no shell runs: hook candidates are lstat'ed in the checkout directly, so probing an
   * unverified path can never launch project code. A hook that is a symlink or not a regular file
   * skips cleanly rather than being probed or run.
   */
  async probe(metadata: CleanupCandidateMetadata): Promise<ProjectLifecycleHookResult> {
    const empty: ProjectLifecycleHookResult = { ranProjects: [], failedProjects: [] };
    if (projectAutomationDisabled()) return empty;
    if (isMultiProject(metadata)) return empty;
    const config = this.config.loadConfigOrDefault();
    if (!isWorkspaceTrustedForSharedExecution(metadata, config.projects)) return empty;
    const checkoutPath = metadata.namedWorkspacePath;
    if (typeof checkoutPath !== "string") return empty;
    if (await hasExecutableHookFile(checkoutPath)) {
      return { ranProjects: [metadata.projectPath], failedProjects: [] };
    }
    return empty;
  }

  /** Execute the `.xum/cleanup` hooks. Failures are logged, never thrown (archive stays successful). */
  async run(metadata: WorkspaceMetadata): Promise<ProjectLifecycleHookResult> {
    const result = await runProjectLifecycleHook({
      hook: "cleanup",
      workspaceId: metadata.id,
      metadata,
      config: this.config,
      secretsStore: this.secretsStore,
    });
    if (result.ranProjects.length > 0) {
      log.info("Kept-worktree cleanup hooks ran", {
        workspaceId: metadata.id,
        projectPaths: result.ranProjects,
      });
    }
    if (result.failedProjects.length > 0) {
      log.warn("Kept-worktree cleanup hooks failed", {
        workspaceId: metadata.id,
        projectPaths: result.failedProjects,
      });
    }
    return result;
  }
}
