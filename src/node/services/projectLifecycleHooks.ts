import * as fs from "node:fs/promises";
import path from "node:path";
import { isErrnoWithCode } from "@/node/utils/fs";
import { listProjectMetadataRelativePaths } from "@/common/compat/legacyMux";
import { secretsToRecord } from "@/common/types/secrets";
import type { FrontendWorkspaceMetadata, WorkspaceMetadata } from "@/common/types/workspace";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { getErrorMessage } from "@/common/utils/errors";
import { getProjects, isMultiProject } from "@/common/utils/multiProject";
import { shellQuote } from "@/common/utils/shell";
import {
  WORKSPACE_LIFECYCLE_HOOK_MAX_OUTPUT_BYTES,
  WORKSPACE_LIFECYCLE_HOOK_TIMEOUT_SECS,
} from "@/constants/workspaceHooks";
import type { Config, SecretsStore } from "@/node/config";
import { getRuntimeType, getXumEnv } from "@/node/runtime/initHook";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { resolveWorkspaceRootPath } from "@/node/runtime/runtimeHelpers";
import { log } from "@/node/services/log";
import { isWorkspaceTrustedForSharedExecution } from "@/node/services/utils/workspaceTrust";
import { getWorkspacePathHintForProject } from "@/node/services/workspaceProjectRepos";
import { projectAutomationDisabled } from "@/node/utils/projectAutomation";
import { execBuffered } from "@/node/utils/runtime/helpers";

interface ProjectLifecycleHookOptions {
  hook: "archive" | "delete" | "cleanup";
  workspaceId: string;
  workspacePath?: string;
  metadata?: WorkspaceMetadata & Partial<Pick<FrontendWorkspaceMetadata, "namedWorkspacePath">>;
  config: Config;
  secretsStore: Pick<SecretsStore, "getEffectiveSecrets">;
}

export interface ProjectLifecycleHookResult {
  /** Only kept-worktree cleanup probes for an executable hook before running it. */
  ranProjects: string[];
  /**
   * Projects whose hook failed, was terminated, or could not be executed. Cleanup callers refuse
   * to report success while this is non-empty; archive and delete log it only.
   */
  failedProjects: string[];
}

export async function resolveKeptWorktreeHook(
  checkoutPath: string,
  hook: "cleanup" | "init"
): Promise<string | null> {
  for (const candidate of listProjectMetadataRelativePaths(hook)) {
    const file = path.join(checkoutPath, candidate);
    try {
      const directory = await fs.lstat(path.dirname(file));
      if (!directory.isDirectory()) throw new Error(`Unsafe hook directory for ${candidate}`);
      const stat = await fs.lstat(file);
      if (!stat.isFile()) throw new Error(`Unsafe project hook: ${candidate}`);
      if ((stat.mode & 0o111) !== 0) return candidate;
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) throw error;
    }
  }
  return null;
}

function lifecycleCommand(hook: "archive" | "delete"): string {
  return (
    listProjectMetadataRelativePaths(hook)
      .map((candidate, index) => {
        const file = shellQuote(candidate);
        return `${index === 0 ? "if" : "elif"} [ -f ${file} ] && [ -x ${file} ]; then exec ${file}`;
      })
      .join("; ") + "; fi"
  );
}

async function projectHookCommand(
  hook: ProjectLifecycleHookOptions["hook"],
  checkoutPath: string | undefined
): Promise<string | null> {
  if (hook !== "cleanup") return lifecycleCommand(hook);
  if (!checkoutPath) return null;
  const candidate = await resolveKeptWorktreeHook(checkoutPath, "cleanup");
  if (!candidate) return null;
  const file = shellQuote(candidate);
  return `[ ! -L ${shellQuote(path.dirname(candidate))} ] && [ ! -L ${file} ] && [ -f ${file} ] && exec ${file}`;
}

/** Run project cleanup before the lifecycle operation removes its checkout or stops its runtime. */
export async function runProjectLifecycleHook(
  options: ProjectLifecycleHookOptions
): Promise<ProjectLifecycleHookResult> {
  if (projectAutomationDisabled()) return { ranProjects: [], failedProjects: [] };

  try {
    const metadata =
      options.metadata ?? (await options.config.getWorkspaceMetadataById(options.workspaceId));
    if (!metadata || metadata.kind === "scratch" || metadata.taskIsolation === "none")
      return { ranProjects: [], failedProjects: [] };
    if (
      options.hook === "archive" &&
      isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt)
    ) {
      return { ranProjects: [], failedProjects: [] };
    }
    const config = options.config.loadConfigOrDefault();
    if (!isWorkspaceTrustedForSharedExecution(metadata, config.projects)) {
      return { ranProjects: [], failedProjects: [] };
    }

    const workspacePath = metadata.namedWorkspacePath ?? options.workspacePath;
    const ranProjects: string[] = [];
    const failedProjects: string[] = [];
    for (const project of getProjects(metadata)) {
      try {
        const runtime = createRuntime(metadata.runtimeConfig, {
          projectPath: project.projectPath,
          workspaceName: metadata.name,
          workspacePath: hookWorkspacePathFor(metadata, workspacePath, project.projectPath),
        });
        const abortSignal = AbortSignal.timeout(WORKSPACE_LIFECYCLE_HOOK_TIMEOUT_SECS * 1000);
        // A cleanup hook must not restart a stopped Coder workspace through an SSH connection.
        if (runtime.isRunningWithoutStart && !(await runtime.isRunningWithoutStart(abortSignal))) {
          continue;
        }
        const env = await secretsToRecord(
          options.secretsStore.getEffectiveSecrets(project.projectPath)
        );
        const command = await projectHookCommand(options.hook, workspacePath);
        if (!command) continue;
        const result = await execBuffered(runtime, command, {
          cwd: isMultiProject(metadata)
            ? runtime.getWorkspacePath(project.projectPath, metadata.name)
            : resolveWorkspaceRootPath({ ...metadata, namedWorkspacePath: workspacePath }, runtime),
          env: {
            ...env,
            ...getXumEnv(
              project.projectPath,
              getRuntimeType(metadata.runtimeConfig),
              metadata.name,
              {
                workspaceId: metadata.id,
              }
            ),
          },
          timeout: WORKSPACE_LIFECYCLE_HOOK_TIMEOUT_SECS,
          abortSignal,
          forcePTY: true,
          maxOutputBytes: WORKSPACE_LIFECYCLE_HOOK_MAX_OUTPUT_BYTES,
        });
        if (options.hook === "cleanup") ranProjects.push(project.projectPath);
        if (result.exitCode !== 0 || result.exitSignal) {
          failedProjects.push(project.projectPath);
          log.warn("Project lifecycle hook failed", {
            workspaceId: metadata.id,
            projectPath: project.projectPath,
            hook: options.hook,
            exitCode: result.exitCode,
            exitSignal: result.exitSignal,
            stderr: result.stderr,
          });
        }
      } catch (error) {
        // Cleanup remains available when a hook fails or its checkout no longer exists.
        failedProjects.push(project.projectPath);
        log.warn("Project lifecycle hook could not run", {
          workspaceId: metadata.id,
          projectPath: project.projectPath,
          hook: options.hook,
          error: getErrorMessage(error),
        });
      }
    }
    return { ranProjects, failedProjects };
  } catch (error) {
    log.warn("Project lifecycle hook setup failed", {
      workspaceId: options.workspaceId,
      hook: options.hook,
      error: getErrorMessage(error),
    });
    return { ranProjects: [], failedProjects: [] };
  }
}

/**
 * The checkout the hook runs in for one project: the workspace's checkout, or a shared checkout's
 * per-project path hint when several projects share one workspace.
 */
function hookWorkspacePathFor(
  metadata: WorkspaceMetadata,
  workspacePath: string | undefined,
  projectPath: string
): string | undefined {
  if (!isMultiProject(metadata) || workspacePath == null) {
    return workspacePath;
  }
  return getWorkspacePathHintForProject(
    {
      workspaceId: metadata.id,
      workspaceName: metadata.name,
      workspacePath,
      runtimeConfig: metadata.runtimeConfig,
      projectPath: metadata.projectPath,
      projectName: metadata.projectName,
      projects: metadata.projects,
    },
    projectPath
  );
}
