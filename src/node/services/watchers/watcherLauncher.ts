import type { Secret } from "@/common/types/secrets";
import { secretsToRecord } from "@/common/types/secrets";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { ProjectsConfig } from "@/common/types/project";
import { getErrorMessage } from "@/common/utils/errors";
import { resolveBashDisplayName } from "@/common/utils/tools/bashDisplayName";
import { getProjects, isMultiProject } from "@/common/utils/multiProject";
import { getRuntimeType, getXumEnv } from "@/node/runtime/initHook";
import type { Runtime } from "@/node/runtime/Runtime";
import { createRuntimeForWorkspace } from "@/node/runtime/runtimeHelpers";
import {
  ensureScratchDirForSpec,
  mergeSecretsOverXumEnv,
  resolveScratchDirSpec,
} from "@/node/runtime/runtimeScratchDir";
import {
  SPAWN_REFUSED_WHILE_SEALED_ERROR,
  type BackgroundProcessManager,
} from "@/node/services/backgroundProcessManager";
import { resolveBashLaunchEnv } from "@/node/services/tools/bashLaunchEnv";
import { isWorkspaceTrustedForSharedExecution } from "@/node/services/utils/workspaceTrust";
import { isErrnoWithCode } from "@/node/utils/fs";
import { projectAutomationDisabled } from "@/node/utils/projectAutomation";

import { compileWatcherFilter, WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";
import type { WatcherRecord, WatcherStore } from "./watcherStore";

export interface WatcherLauncherDeps {
  store: Pick<WatcherStore, "readScript">;
  processes: Pick<BackgroundProcessManager, "spawn">;
  sessionsDir: string;
  getWorkspace(workspaceId: string): Promise<WorkspaceMetadata | undefined>;
  getProjectsConfig(): ProjectsConfig["projects"];
  getSecrets(metadata: WorkspaceMetadata): Secret[];
  /** The AI proxy variables the bash tool adds (see TurnRequestBuilder.bashAiProxyEnv). */
  aiProxyEnv?(
    workspaceId: string,
    runtimeType: ReturnType<typeof getRuntimeType>,
    secretKeys: readonly string[]
  ): Promise<Record<string, string> | undefined>;
}

/**
 * Why a durable watcher cannot run on this host, or null when it can: the bash tool refuses to
 * arm it and the launcher refuses to start it with the same words.
 */
export function watcherHostRefusal(
  runtime: Pick<Runtime, "location"> | undefined,
  projectCount: number
): string | null {
  if (projectCount > 1) {
    return "Durable watchers do not run in multi-project workspaces yet. Use a plain monitor.";
  }
  // A devcontainer is a LocalBaseRuntime too, but its processes run in a container.
  if (runtime?.location !== "local") {
    return "Durable watchers run only on local and worktree runtimes. Use a plain monitor on this runtime.";
  }
  return null;
}

/**
 * `refused`: Xum is stopping the workspace's processes (startup session cleanup, shutdown,
 * archive); not a failed run. `script-missing`: the saved script file is gone.
 * `unsupported-host`: the workspace cannot run watchers at all (see watcherHostRefusal).
 */
interface WatcherLaunchFailure {
  ok: false;
  error: string;
  reason?: "refused" | "script-missing" | "unsupported-host";
}

export type WatcherLaunchResult =
  | { ok: true; processId: string; outputDir: string }
  | WatcherLaunchFailure;

function spawnFailure(error: string): WatcherLaunchFailure {
  return error === SPAWN_REFUSED_WHILE_SEALED_ERROR
    ? { ok: false, error, reason: "refused" }
    : { ok: false, error };
}

/**
 * Starts one run of a watcher with no turn: the same env as the bash tool (scratch dir, secrets,
 * tool_env, git automation guard, AI proxy), read fresh at each start, so the record holds no
 * secret.
 */
export class WatcherLauncher {
  constructor(private readonly deps: WatcherLauncherDeps) {}

  async launch(
    workspaceId: string,
    record: WatcherRecord,
    generation: number
  ): Promise<WatcherLaunchResult> {
    try {
      return await this.launchOrThrow(workspaceId, record, generation);
    } catch (error) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  private async launchOrThrow(
    workspaceId: string,
    record: WatcherRecord,
    generation: number
  ): Promise<WatcherLaunchResult> {
    const metadata = await this.deps.getWorkspace(workspaceId);
    if (metadata == null) return { ok: false, error: "workspace not found" };
    const runtime = createRuntimeForWorkspace(metadata);
    const refused = watcherHostRefusal(runtime, getProjects(metadata).length);
    if (refused != null) return { ok: false, error: refused, reason: "unsupported-host" };
    const runtimeType = getRuntimeType(metadata.runtimeConfig);
    const scratchDir = await ensureScratchDirForSpec(
      runtime,
      await resolveScratchDirSpec({
        runtimeConfig: metadata.runtimeConfig,
        workspaceId,
        sessionsDir: this.deps.sessionsDir,
        runtime,
        multiProject: isMultiProject(metadata),
      })
    );
    const secrets = await secretsToRecord(this.deps.getSecrets(metadata));
    const trusted =
      isWorkspaceTrustedForSharedExecution(metadata, this.deps.getProjectsConfig()) &&
      !projectAutomationDisabled();
    const xumEnv = {
      ...getXumEnv(metadata.projectPath, runtimeType, metadata.name, { workspaceId, scratchDir }),
      ...(await this.aiProxyEnv(trusted, workspaceId, runtimeType, secrets)),
    };
    const launchEnv = await resolveBashLaunchEnv({
      runtime,
      cwd: record.spec.cwd,
      trusted,
      projects: getProjects(metadata),
    });
    const script = await this.readScript(workspaceId, record);
    if (typeof script !== "string") return script;
    const spawned = await this.deps.processes.spawn(
      runtime,
      workspaceId,
      launchEnv.prelude + script,
      {
        cwd: record.spec.cwd,
        env: { ...mergeSecretsOverXumEnv(xumEnv, secrets), ...launchEnv.hooksEnv },
        pathEnv: launchEnv.pathEnv,
        // The record is read from disk (hand edits included): the process ID is a directory name.
        displayName: resolveBashDisplayName("", record.name),
        isForeground: false,
        monitor: keepAliveMonitor(record),
        timeoutSecs: record.spec.timeoutSecs,
        watcher: { name: record.name, generation },
      }
    );
    if (!spawned.success) return spawnFailure(spawned.error);
    return { ok: true, processId: spawned.processId, outputDir: spawned.outputDir };
  }

  /** Only a trusted workspace gets the AI proxy pair, as in the bash tool. */
  private async aiProxyEnv(
    trusted: boolean,
    workspaceId: string,
    runtimeType: ReturnType<typeof getRuntimeType>,
    secrets: Record<string, string>
  ): Promise<Record<string, string> | undefined> {
    if (!trusted) return undefined;
    return this.deps.aiProxyEnv?.(workspaceId, runtimeType, Object.keys(secrets));
  }

  private async readScript(
    workspaceId: string,
    record: WatcherRecord
  ): Promise<string | WatcherLaunchFailure> {
    try {
      return await this.deps.store.readScript(workspaceId, record.spec);
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) throw error;
      return { ok: false, error: getErrorMessage(error), reason: "script-missing" };
    }
  }
}

/**
 * A kept-alive watcher streams matches through a BPM monitor. A scheduled check has none: its
 * matched lines are read from the output once the run ends, so they can be compared as a whole.
 * The watcher subsystem owns every wake, so the monitor never wakes on exit.
 */
function keepAliveMonitor(record: WatcherRecord) {
  if (record.spec.everySecs != null) return undefined;
  const monitor = record.spec.monitor;
  const compiled = compileWatcherFilter(monitor.filter);
  if ("error" in compiled) throw new Error(`invalid filter: ${compiled.error}`);
  return {
    filter: monitor.filter,
    pattern: compiled.matcher,
    exclude: monitor.filterExclude,
    cooldownMs: monitor.cooldownMs,
    matchLineMaxChars: WATCHER_FILTER_LINE_MAX_CHARS,
    wakeOnExit: false,
  };
}
