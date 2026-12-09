import * as path from "path";

import type { ProjectRef } from "@/common/types/workspace";
import { isLocalBaseRuntime, type Runtime } from "@/node/runtime/Runtime";
import { getToolEnvPath } from "@/node/services/hooks";
import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import {
  combineGitNoRepoAutomationEnvs,
  gitHooksAllowed,
  gitNoRepoAutomationEnv,
  gitNoRepoAutomationEnvForLocalRepo,
  gitNoRepoAutomationEnvForRuntimeRepo,
  LOCAL_DISCOVERY_AUTOMATION_ERROR,
} from "@/node/utils/gitNoHooksEnv";

const TOOL_ENV_PATH_ENV = "XUM_INTERNAL_TOOL_ENV_PATH";

/** Script prelude that sources .xum/tool_env; empty without a tool_env path. */
function buildToolEnvPrelude(toolEnvPath: string | null): string {
  if (!toolEnvPath) return "";
  return `if ! source "$${TOOL_ENV_PATH_ENV}" 2>&1; then
  echo "mux: failed to source $${TOOL_ENV_PATH_ENV}" >&2
  exit 1
fi
unset ${TOOL_ENV_PATH_ENV}
`;
}

/**
 * Local discovery treats `git -C <path>` exit 128 as "not a repository" and returns only the
 * static env, so a missing directory would silently skip the repo's driver config. Fail
 * instead; remote discovery already fails on a missing cwd.
 */
async function assertLocalRepoDirectoryExists(repoPath: string): Promise<void> {
  const stats = await nodeHostFiles.promises.stat(repoPath).catch(() => null);
  if (!stats?.isDirectory()) {
    throw new Error(LOCAL_DISCOVERY_AUTOMATION_ERROR, {
      cause: new Error(`Repository directory does not exist: ${repoPath}`),
    });
  }
}

/**
 * Neutralize repo-controlled git automation when trust is absent or the benchmark kill-switch
 * is active. Repo-aware discovery covers drivers selected by highest-precedence
 * .git/info/attributes on every runtime.
 */
async function resolveHooksEnv(input: BashLaunchEnvInput): Promise<Record<string, string>> {
  if (gitHooksAllowed(input.trusted)) return {};
  // getProjects() returns one entry even for a single-project workspace, whose cwd is
  // the checkout itself (or a directory inside it). Only a multi-project cwd (the
  // _workspaces/<name> container with one <projectName> symlink per checkout) is joined
  // with project names. The threshold matches isMultiProject().
  const repoPaths =
    input.projects != null && input.projects.length > 1
      ? [...new Set(input.projects.map((project) => path.join(input.cwd, project.projectName)))]
      : [input.cwd];
  const repoEnvs: Array<Record<string, string>> = [];
  for (const repoPath of repoPaths) {
    if (isLocalBaseRuntime(input.runtime)) {
      await assertLocalRepoDirectoryExists(repoPath);
      repoEnvs.push(await gitNoRepoAutomationEnvForLocalRepo(repoPath, input.abortSignal, true));
    } else {
      repoEnvs.push(
        input.runtime != null
          ? await gitNoRepoAutomationEnvForRuntimeRepo(
              input.runtime,
              repoPath,
              input.abortSignal,
              true
            )
          : gitNoRepoAutomationEnv()
      );
    }
  }
  return combineGitNoRepoAutomationEnvs(repoEnvs);
}

export interface BashLaunchEnvInput {
  runtime: Runtime | undefined;
  cwd: string;
  trusted: boolean | undefined;
  projects?: readonly ProjectRef[];
  abortSignal?: AbortSignal;
}

export interface BashLaunchEnv {
  /** Goes before the script: sources .xum/tool_env when the project is trusted. */
  prelude: string;
  hooksEnv: Record<string, string>;
  pathEnv: Record<string, string> | undefined;
}

/**
 * The env a bash script launch needs beyond the Xum env and secrets. The bash tool and the
 * durable watcher launcher (which starts scripts with no turn) share it, so a watcher started
 * after a restart runs in the same environment as the bash call that armed it.
 */
export async function resolveBashLaunchEnv(input: BashLaunchEnvInput): Promise<BashLaunchEnv> {
  // Skip for untrusted projects: tool_env is repo-controlled code.
  const toolEnvPath =
    input.trusted === true && input.runtime
      ? await getToolEnvPath(input.runtime, input.cwd)
      : null;
  return {
    prelude: buildToolEnvPrelude(toolEnvPath),
    hooksEnv: await resolveHooksEnv(input),
    pathEnv: toolEnvPath ? { [TOOL_ENV_PATH_ENV]: toolEnvPath } : undefined,
  };
}
