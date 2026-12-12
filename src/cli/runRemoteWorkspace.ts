/**
 * The workspace `xum run` creates for a Docker or SSH runtime before its first turn.
 */
import type { RuntimeConfig } from "@/common/types/runtime";
import { detectRepositoryDefaultBranch, getCurrentBranch, listLocalBranches } from "@/node/git";
import type { Runtime } from "@/node/runtime/Runtime";
import { execFileAsync } from "@/node/utils/disposableExec";
import type { RunCleanupStep } from "./runCleanup";

/** The branch origin's HEAD names, whether or not a local branch has that name. */
async function originHeadBranch(projectDir: string): Promise<string | null> {
  try {
    using proc = execFileAsync("git", [
      "-C",
      projectDir,
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const { stdout } = await proc.result;
    return stdout.trim().replace(/^origin\//, "") || null;
  } catch {
    // No origin remote, its HEAD was never recorded, or not a git repository.
    return null;
  }
}

/** A conventional trunk name the repo has locally, else the checked-out branch. */
async function localTrunkBranch(projectDir: string): Promise<string> {
  // Outside a git repository there are no branches; workspace creation reports that.
  const branches = await listLocalBranches(projectDir).catch((): string[] => []);
  const trunk = await detectRepositoryDefaultBranch(projectDir, branches);
  return trunk ?? (await getCurrentBranch(projectDir)) ?? "main";
}

/**
 * The branch the run's checkout starts from: origin's HEAD, else a trunk the repo has. A fixed
 * "main" fallback broke repositories with no origin whose trunk is master.
 */
export async function detectRunTrunkBranch(projectDir: string): Promise<string> {
  return (await originHeadBranch(projectDir)) ?? (await localTrunkBranch(projectDir));
}

/**
 * A Docker workspace is named by the project and branch it was created under (its container
 * name derives from them), so the session registers it under them, and teardown removes it.
 */
export interface RunDockerWorkspace {
  runtime: Runtime;
  projectPath: string;
  workspaceName: string;
}

/** The Docker workspace a run created, or null for the other runtimes. */
export function runDockerWorkspace(
  runtimeConfig: RuntimeConfig,
  runtime: Runtime,
  projectPath: string,
  workspaceName: string
): RunDockerWorkspace | null {
  return runtimeConfig.type === "docker" ? { runtime, projectPath, workspaceName } : null;
}

async function removeDockerWorkspace(workspace: RunDockerWorkspace): Promise<void> {
  const deleted = await workspace.runtime.deleteWorkspace(
    workspace.projectPath,
    workspace.workspaceName,
    true
  );
  if (!deleted.success) throw new Error(deleted.error);
}

/**
 * The run's container is as ephemeral as its config, so teardown removes it. It is kept with
 * --keep-background-processes, whose processes it would kill.
 */
export function removeDockerWorkspaceSteps(
  workspace: RunDockerWorkspace | null,
  keepBackgroundProcesses: boolean
): RunCleanupStep[] {
  if (workspace == null || keepBackgroundProcesses) return [];
  return [{ name: "dockerWorkspace.delete", run: () => removeDockerWorkspace(workspace) }];
}
