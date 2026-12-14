import type { FrontendWorkspaceMetadata, WorkspaceMetadata } from "@/common/types/workspace";
import { isWorktreeRuntime } from "@/common/types/runtime";
import type { Config, SecretsStore } from "@/node/config";
import {
  runProjectLifecycleHook,
  type ProjectLifecycleHookResult,
} from "@/node/services/projectLifecycleHooks";
import { log } from "@/node/services/log";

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
   * Which of the workspace's projects hold an executable `.xum/cleanup` hook. No hook is executed.
   */
  async probe(metadata: WorkspaceMetadata): Promise<ProjectLifecycleHookResult> {
    return await runProjectLifecycleHook({
      hook: "cleanup",
      probeOnly: true,
      workspaceId: metadata.id,
      metadata,
      config: this.config,
      secretsStore: this.secretsStore,
    });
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
    return result;
  }
}
