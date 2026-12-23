import * as fsp from "node:fs/promises";
import path from "node:path";

import { Err, Ok, type Result } from "@/common/types/result";
import { isWorktreeRuntime } from "@/common/types/runtime";
import type { FrontendWorkspaceMetadata, WorkspaceMetadata } from "@/common/types/workspace";
import { expandTilde } from "@/node/runtime/tildeExpansion";
import { realpathKeepingBackslash } from "@/node/utils/fs";
import { getProjects, isMultiProject } from "@/common/utils/multiProject";
import type { Config, SecretsStore } from "@/node/config";
import { WorktreeRuntime } from "@/node/runtime/WorktreeRuntime";
import {
  resolveKeptWorktreeHook,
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
  if (
    isMultiProject(metadata) ||
    getProjects(metadata).some((project) => project.projectPath !== metadata.projectPath)
  ) {
    return { eligible: false, reason: "Multi-project workspaces are not supported for cleanup" };
  }
  if (typeof metadata.namedWorkspacePath !== "string") {
    return { eligible: false, reason: "This workspace has no persisted checkout path" };
  }
  return { eligible: true };
}

const GIT_PROBE_TIMEOUT_MS = 10_000;

export async function resolveManagedCheckout(
  metadata: CleanupCandidateMetadata
): Promise<Result<string>> {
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
  if (
    !path.isAbsolute(checkoutPath) ||
    checkoutPath !== path.resolve(expectedPath) ||
    metadata.name.split(path.sep).includes("..")
  ) {
    return Err("The checkout path does not match the workspace's managed worktree path");
  }

  return canonicalCheckout(expandTilde(runtimeConfig.srcBaseDir), checkoutPath);
}

async function canonicalCheckout(base: string, checkoutPath: string): Promise<Result<string>> {
  // The configured source base itself may be aliased (e.g. /var on macOS). Below it every
  // component belongs to Xum, so no redirect is permitted, even to another linked worktree.
  const relative = path.relative(base, checkoutPath);
  const canonicalBase = await realpathKeepingBackslash(base).catch(() => null);
  if (
    !canonicalBase ||
    !relative ||
    relative.split(path.sep).includes("..") ||
    path.isAbsolute(relative)
  ) {
    return Err("The checkout is outside the managed source directory");
  }
  let resolvedCheckout = canonicalBase;
  for (const segment of relative.split(path.sep)) {
    resolvedCheckout = path.join(resolvedCheckout, segment);
    const stat = await fsp.lstat(resolvedCheckout).catch(() => null);
    if (!stat?.isDirectory())
      return Err("The checkout path is missing or contains a symbolic link");
  }

  return Ok(resolvedCheckout);
}

export async function verifyCleanupCheckoutOwnership(
  metadata: CleanupCandidateMetadata
): Promise<Result<void>> {
  const checkout = await resolveManagedCheckout(metadata);
  if (!checkout.success) return checkout;
  const resolvedCheckout = checkout.data;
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
  const backlink = await fsp
    .readFile(path.join(checkoutGitDir, "gitdir"), "utf8")
    .catch(() => null);
  if (
    !backlink ||
    path.resolve(checkoutGitDir, backlink.trimEnd()) !== path.join(resolvedCheckout, ".git")
  ) {
    return Err("The linked worktree registration does not point back to this checkout");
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
    return trimmed.length > 0 ? await realpathKeepingBackslash(trimmed) : null;
  } catch {
    return null;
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
   * unverified path can never launch project code. Symlinked or non-regular hooks fail closed.
   */
  async probe(metadata: CleanupCandidateMetadata): Promise<ProjectLifecycleHookResult> {
    const empty: ProjectLifecycleHookResult = { ranProjects: [], failedProjects: [] };
    if (projectAutomationDisabled()) return empty;
    if (isMultiProject(metadata)) return empty;
    const config = this.config.loadConfigOrDefault();
    if (!isWorkspaceTrustedForSharedExecution(metadata, config.projects)) return empty;
    const checkoutPath = metadata.namedWorkspacePath;
    if (typeof checkoutPath !== "string") return empty;
    try {
      const hook = await resolveKeptWorktreeHook(checkoutPath, "cleanup");
      return hook ? { ranProjects: [metadata.projectPath], failedProjects: [] } : empty;
    } catch (error) {
      log.warn("Cannot inspect kept-worktree cleanup hook", { workspaceId: metadata.id, error });
      return { ranProjects: [], failedProjects: [metadata.projectPath] };
    }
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
