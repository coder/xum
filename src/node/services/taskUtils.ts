/**
 * Small pure helpers shared by TaskService and GitPatchArtifactService.
 * Extracted to a standalone module to avoid circular imports.
 */
import assert from "node:assert/strict";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import type { Runtime } from "@/node/runtime/Runtime";
import {
  isLocalProjectRuntime,
  isSshSharedProjectDirRuntime,
  type RuntimeConfig,
} from "@/common/types/runtime";
import type { WorkspaceRemovalDescendant } from "@/common/types/workspace";
import { hasInProcessWorkflowWork } from "@/node/services/workflows/workflowArchiveAdmission";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { execBuffered } from "@/node/utils/runtime/helpers";
import { shellQuote } from "@/common/utils/shell";
import { resolveModelFallbackChain } from "@/common/utils/ai/modelFallbacks";
import {
  buildCreatorTree,
  creatorDepthOf,
  listCreatorDescendants,
  type CreatorTree,
} from "@/common/utils/creatorTree";

export function coerceNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Whether a workspace runs in a checkout it does not own: its parent's (isolation "none"), or a
 * project directory (the local project-dir runtime, or SSH with isolation "none", where a new
 * workspace is the project directory itself). Removing it deletes no files, and what it commits is
 * already in that directory.
 */
export function runsInSharedCheckout(ws: WorkspaceConfigEntry): boolean {
  const runtimeConfig = ws.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG;
  return (
    ws.taskIsolation === "none" ||
    isLocalProjectRuntime(runtimeConfig) ||
    isSshSharedProjectDirRuntime(runtimeConfig)
  );
}

export async function tryReadGitHeadCommitSha(
  runtime: Runtime,
  workspacePath: string
): Promise<string | undefined> {
  assert(workspacePath.length > 0, "tryReadGitHeadCommitSha: workspacePath must be non-empty");

  try {
    const result = await execBuffered(runtime, "git rev-parse HEAD", {
      cwd: workspacePath,
      timeout: 10,
    });
    if (result.exitCode !== 0) {
      return undefined;
    }

    const sha = result.stdout.trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Branch currently checked out in the workspace, or undefined when it cannot be
 * determined (no git, detached HEAD, unreachable runtime). Callers use this as
 * proof of a checkout's base branch, so "unknown" must stay distinguishable
 * from any real branch name.
 */
export async function tryReadGitCurrentBranch(
  runtime: Runtime,
  workspacePath: string
): Promise<string | undefined> {
  assert(workspacePath.length > 0, "tryReadGitCurrentBranch: workspacePath must be non-empty");

  try {
    const result = await execBuffered(runtime, "git rev-parse --abbrev-ref HEAD", {
      cwd: workspacePath,
      timeout: 10,
    });
    if (result.exitCode !== 0) {
      return undefined;
    }

    const branch = result.stdout.trim();
    // Detached HEAD reports the literal string "HEAD" — not a branch identity.
    if (branch.length === 0 || branch === "HEAD") {
      return undefined;
    }
    return branch;
  } catch {
    return undefined;
  }
}

/**
 * The branch to start from where a caller defaults to its parent workspace's branch. A local
 * worktree's branch can differ from its workspace name: create() renames an auto-named
 * workspace's branch after the workspace opens, and a slash branch's workspace name is
 * sanitized. So a worktree's branch is read from its checkout (made only then). Other runtimes,
 * a detached HEAD or an unreadable checkout keep the workspace name.
 */
export async function readWorkspaceBranch(
  runtimeConfig: RuntimeConfig,
  workspaceName: string,
  checkout: () => { runtime: Runtime; workspacePath: string }
): Promise<string> {
  if (runtimeConfig.type !== "worktree") return workspaceName;
  const { runtime, workspacePath } = checkout();
  return (await tryReadGitCurrentBranch(runtime, workspacePath)) ?? workspaceName;
}

/**
 * The branch actually checked out in a task's parent checkout. When the parent is itself an
 * isolation: "none" task, its workspace name is a synthetic agent workspace name with no real
 * branch: the shared checkout sits on the parent's own persisted taskTrunkBranch. Any other
 * parent's branch is readWorkspaceBranch's.
 */
export async function readTaskParentBranch(
  parentEntry: { workspace: WorkspaceConfigEntry } | null,
  parentMeta: { name: string; runtimeConfig: RuntimeConfig },
  checkout: () => { runtime: Runtime; workspacePath: string }
): Promise<string | undefined> {
  if (parentEntry?.workspace.taskIsolation === "none") {
    return (
      coerceNonEmptyString(parentEntry.workspace.taskTrunkBranch) ??
      coerceNonEmptyString(parentMeta.name)
    );
  }
  return coerceNonEmptyString(
    await readWorkspaceBranch(parentMeta.runtimeConfig, parentMeta.name, checkout)
  );
}

/**
 * True when the checkout's HEAD commit matches its origin ref for the given
 * branch (or no origin ref exists, making local HEAD the only base candidate);
 * false when they differ; undefined when this cannot be determined. Worktree
 * creation may branch from origin/<branch> when the local branch can
 * fast-forward, so callers must not treat a stale local checkout as the
 * authoritative base commit.
 */
export async function tryReadGitBranchMatchesOrigin(
  runtime: Runtime,
  workspacePath: string,
  branch: string
): Promise<boolean | undefined> {
  assert(
    workspacePath.length > 0,
    "tryReadGitBranchMatchesOrigin: workspacePath must be non-empty"
  );
  assert(branch.length > 0, "tryReadGitBranchMatchesOrigin: branch must be non-empty");

  const headSha = await tryReadGitHeadCommitSha(runtime, workspacePath);
  if (headSha == null) {
    return undefined;
  }
  try {
    // SECURITY: branch names are repo-controlled input (a git-valid branch can contain
    // quotes); the full revision argument must be shell-quoted before interpolation.
    const revision = shellQuote(`origin/${branch}^{commit}`);
    const result = await execBuffered(runtime, `git rev-parse --verify --quiet ${revision}`, {
      cwd: workspacePath,
      timeout: 10,
    });
    if (result.exitCode !== 0) {
      // No origin ref for this branch: the local commit is the only candidate base.
      return true;
    }
    return result.stdout.trim() === headSha;
  } catch {
    return undefined;
  }
}

/**
 * True when the checkout has no uncommitted changes (including untracked AND
 * gitignored files — an ignored local file still shadows committed state for
 * discovery-style readers) under the given pathspecs; undefined when this cannot
 * be determined (no git, unreachable runtime). Callers use this as proof that the
 * committed base equals the working tree for those paths, so "unknown" must stay
 * distinguishable from "clean".
 */
export async function tryReadGitPathsClean(
  runtime: Runtime,
  workspacePath: string,
  pathspecs: readonly string[]
): Promise<boolean | undefined> {
  assert(workspacePath.length > 0, "tryReadGitPathsClean: workspacePath must be non-empty");
  assert(pathspecs.length > 0, "tryReadGitPathsClean: pathspecs must be non-empty");

  try {
    const quoted = pathspecs.map((pathspec) => shellQuote(pathspec)).join(" ");
    const result = await execBuffered(runtime, `git status --porcelain --ignored -- ${quoted}`, {
      cwd: workspacePath,
      timeout: 10,
    });
    if (result.exitCode !== 0) {
      return undefined;
    }
    return result.stdout.trim().length === 0;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective refusal-fallback chain for a workspace's turn.
 * Task children can opt out via taskOnRefusal: "fail" (e.g. workflow verifier
 * steps that demand an honest terminal failure instead of a silent model
 * swap). Workspaces not found in config (non-task sends) keep the configured
 * chain.
 */
export function resolveWorkspaceModelFallbackChain(
  config: ReturnType<Config["loadConfigOrDefault"]>,
  workspaceId: string,
  modelString: string,
  providersConfig?: Record<string, unknown> | null
): string[] {
  assert(workspaceId.length > 0, "resolveWorkspaceModelFallbackChain: workspaceId required");
  const chain = resolveModelFallbackChain(config.modelFallbacks, modelString, providersConfig);
  if (chain.length === 0) {
    return chain;
  }
  const entry = findWorkspaceEntry(config, workspaceId);
  return entry?.workspace.taskOnRefusal === "fail" ? [] : chain;
}

export function findWorkspaceEntry(
  config: ReturnType<Config["loadConfigOrDefault"]>,
  workspaceId: string
): { projectPath: string; workspace: WorkspaceConfigEntry } | null {
  for (const [projectPath, project] of config.projects) {
    for (const workspace of project.workspaces) {
      if (workspace.id === workspaceId) {
        return { projectPath, workspace };
      }
    }
  }
  return null;
}

/**
 * Attempt compare-and-swap for a task-row write made on behalf of one attempt (stream end, report
 * publication, recovery, terminal failure, resume rollback). Evaluated inside the write's own
 * editWorkspaceEntry transform: true when the caller captured an attempt and the row now names
 * another one — another writer (e.g. a second backend) re-admitted it, so the row is theirs and
 * the write is abandoned. A write with no captured attempt (legacy/pre-identity) is never held
 * back, which keeps today's behavior for it.
 */
export function rowSupersedes(
  row: Pick<WorkspaceConfigEntry, "taskAttemptId"> | undefined,
  expectedAttemptId: string | null | undefined
): boolean {
  return expectedAttemptId != null && row?.taskAttemptId !== expectedAttemptId;
}

/** The creator tree of every row in config (src/common/utils/creatorTree.ts). */
export function buildConfigCreatorTree(
  config: ReturnType<Config["loadConfigOrDefault"]>
): CreatorTree {
  return buildCreatorTree([...config.projects.values()].flatMap((project) => project.workspaces));
}

/**
 * Task nesting depth (maxTaskNestingDepth): creator hops above the workspace, so a workspace that
 * task(kind: "workspace") created sits one level below its creator like a sub-agent. A creator
 * cycle in damaged config reads as top level instead of failing the workspace.
 */
export function getTaskDepthFromConfig(
  config: ReturnType<Config["loadConfigOrDefault"]>,
  workspaceId: string
): number {
  return creatorDepthOf(buildConfigCreatorTree(config), workspaceId);
}

/** Why a cascade stops here: these did not stop. Undefined when none is left running. */
export function stillRunningRefusal(
  running: readonly WorkspaceRemovalDescendant[],
  outcome: "archived" | "removed"
): string | undefined {
  if (running.length === 0) return undefined;
  const titles = running.map((descendant) => descendant.title).join(", ");
  return `These sub-agents did not stop in time: ${titles}. Nothing was ${outcome}; try again.`;
}

/**
 * Why a cascade must not stop the running agents of a tree: stopping a workflow's step agent
 * fails that step, and the run then goes on in a workspace that is archived or removed.
 */
export async function activeWorkflowRunRefusal(
  workspaceId: string,
  descendants: readonly WorkspaceRemovalDescendant[],
  hasActiveRuns: (workspaceId: string) => Promise<boolean>
): Promise<string | undefined> {
  const tree = [{ workspaceId, title: "this workspace" }, ...descendants];
  // A run that is only starting here has no active record yet.
  const active = await Promise.all(
    tree.map(
      async ({ workspaceId: id }) => hasInProcessWorkflowWork(id) || (await hasActiveRuns(id))
    )
  );
  const titles = tree.filter((_, i) => active[i]).map((entry) => entry.title);
  if (titles.length === 0) return undefined;
  return `A workflow run is still active in ${titles.join(", ")}. Stop the run, then try again.`;
}

/**
 * The workspaces an archive of `workspaceId` cascades over: every creator descendant, deepest
 * first, so each one is archived before its creator. Siblings keep the tree's row order.
 */
export function listArchiveCascadeOrder(
  config: ReturnType<Config["loadConfigOrDefault"]>,
  workspaceId: string
): string[] {
  const tree = buildConfigCreatorTree(config);
  const depthById = new Map<string, number>();
  const descendants = listCreatorDescendants(tree, workspaceId).map((descendant) => {
    const depth = (depthById.get(descendant.creatorId) ?? 0) + 1;
    depthById.set(descendant.id, depth);
    return { id: descendant.id, depth };
  });
  return descendants.sort((a, b) => b.depth - a.depth).map((descendant) => descendant.id);
}

/**
 * The workspace whose ledger a removed workspace's usage and timing fold into: its creator in the
 * tree, which exists by construction. Removing a creator moves the workspaces it created to its
 * own creator (relinkCreatedWorkspaces), so this is the nearest creator still there.
 */
export function rollupCreatorOf(
  config: ReturnType<Config["loadConfigOrDefault"]>,
  workspaceId: string
): string | undefined {
  return buildConfigCreatorTree(config).creatorById.get(workspaceId);
}

/**
 * The one termination protocol for sub-agent goals: every write that closes a task attempt
 * (interrupt, report, terminal failure, retirement) records the owed goal pause in the SAME
 * config write, unconditionally (never from an earlier goal snapshot), keyed by the closing
 * attempt. The writer then settles it (TaskService.settleChildGoalPause) once its locks are
 * released; a failed or interrupted settle keeps the marker, which fences every goal activation
 * (WorkspaceGoalService childActivationGate) and is retried before the task runs again.
 */
export function markChildGoalPauseOwed(workspace: WorkspaceConfigEntry): void {
  if (workspace.parentWorkspaceId == null) return;
  workspace.taskGoalPauseOwed = workspace.taskAttemptId ?? "*";
}
