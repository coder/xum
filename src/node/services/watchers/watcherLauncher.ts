import type { Secret } from "@/common/types/secrets";
import { secretsToRecord } from "@/common/types/secrets";
import type { ProjectsConfig } from "@/common/types/project";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { getErrorMessage } from "@/common/utils/errors";
import { getProjects, isMultiProject } from "@/common/utils/multiProject";
import { getRuntimeType, getXumEnv } from "@/node/runtime/initHook";
import type { Runtime } from "@/node/runtime/Runtime";
import { agentSandboxPolicyPublished } from "@/node/runtime/sandbox/agentSandboxTargets";
import {
  createRuntimeForWorkspace,
  resolveWorkspaceExecutionPath,
} from "@/node/runtime/runtimeHelpers";
import {
  ensureScratchDirForSpec,
  mergeSecretsOverXumEnv,
  resolveScratchDirSpec,
} from "@/node/runtime/runtimeScratchDir";
import {
  processIdSuffix,
  SPAWN_REFUSED_WHILE_SEALED_ERROR,
  type BackgroundProcessManager,
} from "@/node/services/backgroundProcessManager";
import type { DurableWatcherSpec } from "@/node/services/bashMonitorRegistryStore";
import { log } from "@/node/services/log";
import {
  WorkspaceMutationInProgressError,
  type WorkspaceUseLease,
  type WorkspaceUseLeases,
} from "@/node/services/workspaceUseLeases";
import { resolveBashLaunchEnv } from "@/node/services/tools/bashLaunchEnv";
import { isWorkspaceTrustedForSharedExecution } from "@/node/services/utils/workspaceTrust";
import { projectAutomationDisabled } from "@/node/utils/projectAutomation";

import type { DurableRecord, WatcherLaunchResult } from "./durableWatchers";
import { watcherRunMonitor } from "./watcherFilter";
import { SERVER_AUTH_TOKEN_ENV_NAMES } from "@/common/constants/xumToolBridge";

export interface WatcherLauncherDeps {
  leases: Pick<WorkspaceUseLeases, "hold">;
  processes: Pick<BackgroundProcessManager, "spawn" | "reserveIdsBelow" | "terminate">;
  saved(workspaceId: string, processId: string): Promise<boolean>;
  sessionsDir: string;
  getWorkspace(workspaceId: string): Promise<WorkspaceMetadata | undefined>;
  getProjectsConfig(): ProjectsConfig["projects"];
  getSecrets(metadata: WorkspaceMetadata): Secret[];
  /** The AI proxy variables the bash tool adds (TurnRequestBuilder.bashAiProxyEnv). */
  aiProxyEnv?(
    workspaceId: string,
    runtimeType: ReturnType<typeof getRuntimeType>,
    secretKeys: readonly string[]
  ): Promise<Record<string, string> | undefined>;
}

function isTrusted(deps: WatcherLauncherDeps, metadata: WorkspaceMetadata): boolean {
  return (
    isWorkspaceTrustedForSharedExecution(metadata, deps.getProjectsConfig()) &&
    !projectAutomationDisabled()
  );
}

/** The env a bash tool call in this workspace would get, minus the turn's own variables. */
async function runEnv(
  deps: WatcherLauncherDeps,
  metadata: WorkspaceMetadata,
  runtime: Runtime,
  cwd: string
) {
  const runtimeType = getRuntimeType(metadata.runtimeConfig);
  const scratchDir = await ensureScratchDirForSpec(
    runtime,
    await resolveScratchDirSpec({
      runtimeConfig: metadata.runtimeConfig,
      workspaceId: metadata.id,
      sessionsDir: deps.sessionsDir,
      runtime,
    })
  );
  const secrets = await secretsToRecord(deps.getSecrets(metadata));
  const trusted = isTrusted(deps, metadata);
  const xumEnv = {
    ...getXumEnv(metadata.projectPath, runtimeType, metadata.name, {
      workspaceId: metadata.id,
      scratchDir,
    }),
    // Only a trusted workspace gets the proxy pair, as in the bash tool.
    ...(trusted ? await deps.aiProxyEnv?.(metadata.id, runtimeType, Object.keys(secrets)) : {}),
  };
  const launchEnv = await resolveBashLaunchEnv({
    runtime,
    cwd,
    trusted,
    projects: getProjects(metadata),
  });
  return {
    trusted,
    prelude: launchEnv.prelude,
    env: { ...mergeSecretsOverXumEnv(xumEnv, secrets), ...launchEnv.hooksEnv },
    pathEnv: launchEnv.pathEnv,
  };
}

function runsHere(runtime: Runtime, metadata: WorkspaceMetadata): boolean {
  return runtime.location === "local" && !isMultiProject(metadata);
}

/**
 * Starts a watcher's next run with no turn, in the env the bash tool gives a script (scratch dir,
 * secrets, AI proxy, tool_env, git automation guard), read fresh at each start so the row holds no secret.
 * Inside the sandbox: the bash tool never arms a watcher outside it.
 */
export async function launchWatcherRun(
  deps: WatcherLauncherDeps,
  record: DurableRecord,
  durable: DurableWatcherSpec,
  admitted: () => boolean
): Promise<WatcherLaunchResult> {
  let lease: WorkspaceUseLease | undefined;
  try {
    // Exclude checkout moves from the metadata read until the registered process blocks rename.
    lease = await deps.leases.hold(record.ownerWorkspaceId, "launch");
    return await launch(deps, record, durable, admitted);
  } catch (error) {
    return {
      ok: false,
      error: getErrorMessage(error),
      refused: error instanceof WorkspaceMutationInProgressError,
    };
  } finally {
    await lease?.release().catch((error: unknown) => {
      log.warn("[watchers] failed to release launch lease", { error });
    });
  }
}

function launchRefusal(admitted: () => boolean): WatcherLaunchResult | undefined {
  // Shutdown's terminateAll sweeps only the runs spawned before it: none may start after it.
  if (!admitted()) return { ok: false, error: "watchers disposed", refused: true };
  // Security (Codex review): before startup publishes the sandbox policy, a run would start
  // unsandboxed. Refused, not failed: the next pass tries again.
  if (!agentSandboxPolicyPublished()) {
    return { ok: false, error: "the agent sandbox policy is not loaded yet", refused: true };
  }
  return undefined;
}

async function launch(
  deps: WatcherLauncherDeps,
  record: DurableRecord,
  durable: DurableWatcherSpec,
  admitted: () => boolean
): Promise<WatcherLaunchResult> {
  const metadata = await deps.getWorkspace(record.ownerWorkspaceId);
  if (metadata?.id !== record.ownerWorkspaceId) return { ok: false, error: "workspace not found" };
  const monitor = watcherRunMonitor(record.filter, record.filterExclude, durable);
  if ("error" in monitor) return { ok: false, error: monitor.error };
  // The checkout as it is now: a rename moves it, and another worktree may take the old path.
  const runtime = createRuntimeForWorkspace(metadata);
  if (!runsHere(runtime, metadata)) {
    return { ok: false, error: "durable watchers run only in local single-project workspaces" };
  }
  const cwd = resolveWorkspaceExecutionPath(metadata, runtime);
  const run = await runEnv(deps, metadata, runtime, cwd);
  const refusal = launchRefusal(admitted);
  if (refusal != null) return refusal;
  if (run.trusted !== isTrusted(deps, metadata)) {
    return { ok: false, error: "workspace trust changed during launch", refused: true };
  }
  reserveNextRunId(deps, record, durable);
  const spawned = await deps.processes.spawn(
    runtime,
    record.ownerWorkspaceId,
    run.prelude + durable.script,
    {
      cwd,
      env: run.env,
      // As the bash tool does: a run must not inherit the server's own auth token.
      unsetHostEnv: SERVER_AUTH_TOKEN_ENV_NAMES,
      pathEnv: run.pathEnv,
      displayName: durable.name,
      isForeground: false,
      monitor,
    }
  );
  if (!spawned.success) {
    const refused = spawned.error === SPAWN_REFUSED_WHILE_SEALED_ERROR;
    return { ok: false, error: spawned.error, refused };
  }
  return confirmSavedRun(deps, record.ownerWorkspaceId, spawned.processId);
}

async function confirmSavedRun(
  deps: WatcherLauncherDeps,
  workspaceId: string,
  processId: string
): Promise<WatcherLaunchResult> {
  try {
    if (!(await deps.saved(workspaceId, processId))) {
      throw new Error("Could not persist the watcher run");
    }
  } catch (error) {
    // No row names the run, so no stop finds it and the next try would start a second copy.
    await deps.processes.terminate(processId, { monitorDisposition: "discard" });
    throw error;
  }
  return { ok: true };
}

/**
 * Process IDs start over with each Xum process, so the next run takes a higher suffix than the
 * run the row names (the row is the persisted counter): a wake from before a restart never
 * names a newer run.
 */
function reserveNextRunId(
  deps: WatcherLauncherDeps,
  record: DurableRecord,
  durable: DurableWatcherSpec
): void {
  const suffix = processIdSuffix(record.processId, durable.name);
  if (Number.isFinite(suffix)) deps.processes.reserveIdsBelow(durable.name, suffix + 1);
}
