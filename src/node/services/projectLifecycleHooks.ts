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
  XUM_LIFECYCLE_HOOK_RAN_MARKER,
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

/** The projects whose checkout holds an executable hook for this invocation. */
export interface ProjectLifecycleHookResult {
  ranProjects: string[];
  /**
   * Projects whose hook ran and exited non-zero, or whose execution threw. Cleanup callers refuse
   * to report success while this is non-empty; archive and delete log it only.
   */
  failedProjects: string[];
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
        const candidates = listProjectMetadataRelativePaths(options.hook);
        // The marker proves the hook file was found and is about to execute: a caller can
        // detect "a cleanup hook actually ran" from the buffered output after the fact.
        // Execute only the preferred executable file. Missing hooks need no separate remote probe.
        const command =
          candidates
            .map((candidate, index) => {
              const hookPath = shellQuote(candidate);
              return `${index === 0 ? "if" : "elif"} [ -f ${hookPath} ] && [ -x ${hookPath} ]; then echo ${XUM_LIFECYCLE_HOOK_RAN_MARKER}; exec ${hookPath}`;
            })
            .join("; ") + "; fi";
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
        const ran = result.stdout.includes(XUM_LIFECYCLE_HOOK_RAN_MARKER);
        if (ran) {
          ranProjects.push(project.projectPath);
        }
        if (ran && result.exitCode !== 0) {
          // A missing hook exits 0 without the marker; only a hook that ran can fail the pass.
          failedProjects.push(project.projectPath);
          log.warn("Project lifecycle hook failed", {
            workspaceId: metadata.id,
            projectPath: project.projectPath,
            hook: options.hook,
            exitCode: result.exitCode,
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
