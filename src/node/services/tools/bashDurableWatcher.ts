import type { BashToolResult } from "@/common/types/tools";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { getErrorMessage } from "@/common/utils/errors";
import { nodeClock } from "@/node/utils/hostClock";
import type { WatcherArmInput } from "@/node/services/watchers/watcherReconciler";
import {
  MAX_WATCHER_SCRIPT_BYTES,
  type WatcherRecord,
} from "@/node/services/watchers/watcherStore";
import type { z } from "zod";

import type { SandboxApproval } from "./bashSandbox";
import { toWatcherTaskId } from "./taskId";

export type BashMonitorArgs = NonNullable<z.infer<typeof TOOL_DEFINITIONS.bash.schema>["monitor"]>;

export const DEFAULT_WATCHER_EXPIRY_SECS = 7 * 24 * 3600;
export const DEFAULT_WATCHER_WAKE_CAP_PER_DAY = 24;

function failure(error: string): BashToolResult {
  return { success: false, error, exitCode: -1, wall_duration_ms: 0 };
}

/** Why this bash call cannot arm a durable watcher, or null when it can. */
function refusal(config: ToolConfiguration, script: string): string | null {
  if (config.enableAgentReport === true) {
    return "Durable watchers are not available in sub-agent workspaces. Use a plain monitor, or ask the parent to arm the watcher.";
  }
  // A devcontainer is a LocalBaseRuntime too, but its processes run in a container.
  if (config.runtime?.location !== "local") {
    return "Durable watchers run only on local and worktree runtimes. Use a plain monitor on this runtime.";
  }
  if (Buffer.byteLength(script, "utf8") > MAX_WATCHER_SCRIPT_BYTES) {
    return `A durable watcher script must be at most ${MAX_WATCHER_SCRIPT_BYTES} bytes; put the logic in a script file.`;
  }
  return null;
}

function expiresAt(expiresInSecs: number | null | undefined, now: number): string | null {
  const secs = expiresInSecs ?? DEFAULT_WATCHER_EXPIRY_SECS;
  return secs === 0 ? null : new Date(now + secs * 1000).toISOString();
}

export function compileMonitorFilter(filter: string): { pattern: RegExp } | { error: string } {
  try {
    return { pattern: new RegExp(filter) };
  } catch (error) {
    return { error: `Invalid monitor filter regex: ${getErrorMessage(error)}` };
  }
}

function filterError(filter: string): string | null {
  const compiled = compileMonitorFilter(filter);
  return "error" in compiled ? compiled.error : null;
}

/** A bash monitor argument with its defaults applied. */
export function monitorSpec(monitor: BashMonitorArgs) {
  return {
    filter: monitor.filter,
    filterExclude: monitor.filter_exclude ?? false,
    cooldownMs: monitor.cooldown_ms ?? 1000,
    ...(monitor.max_events != null ? { maxEvents: monitor.max_events } : {}),
    wakeOnExit: monitor.wake_on_exit ?? true,
  };
}

export interface ArmDurableWatcherInput {
  name: string;
  script: string;
  timeoutSecs: number | undefined;
  monitor: BashMonitorArgs;
  approval: SandboxApproval;
}

/** The watcher a bash call with monitor.durable saves. */
export function durableWatcherArmInput(
  cwd: string,
  input: ArmDurableWatcherInput
): WatcherArmInput {
  return { name: input.name, script: input.script, spec: watcherSpec(cwd, input) };
}

function watcherSpec(cwd: string, input: ArmDurableWatcherInput): WatcherArmInput["spec"] {
  const durable = input.monitor.durable ?? {};
  return {
    cwd,
    sandbox: input.approval === "approved" ? "outside" : "inside",
    ...(durable.every_secs != null ? { everySecs: durable.every_secs } : {}),
    ...(input.timeoutSecs != null ? { timeoutSecs: input.timeoutSecs } : {}),
    monitor: monitorSpec(input.monitor),
    wake: {
      context: durable.context ?? "reset",
      ...(durable.note != null ? { note: durable.note } : {}),
    },
    expiresAt: expiresAt(durable.expires_in_secs, nodeClock.nowMs()),
    wakeCapPerDay: DEFAULT_WATCHER_WAKE_CAP_PER_DAY,
  };
}

function describeArmed(record: WatcherRecord): string {
  const schedule =
    record.spec.everySecs != null
      ? `runs every ${record.spec.everySecs} s, next run at ${record.status.nextRunAt}`
      : "kept alive: Xum starts it again when it exits with an error or after a restart";
  return [
    `Watcher "${record.name}" saved. Matching lines will wake this workspace; no polling or heartbeat required.`,
    schedule,
    record.spec.expiresAt != null ? `expires at ${record.spec.expiresAt}` : "no expiry",
    `wake context: ${record.spec.wake.context} (full while the prompt cache is warm)`,
    `task id ${toWatcherTaskId(record.name)} (task_stop ends it)`,
  ].join("\n");
}

/**
 * Saves a durable watcher (bash monitor.durable) instead of starting a process: the watcher
 * reconciler starts every run, now and after each restart.
 */
export async function armDurableWatcher(
  config: ToolConfiguration,
  input: ArmDurableWatcherInput
): Promise<BashToolResult> {
  const { watchers, workspaceId } = config;
  if (watchers == null || workspaceId == null) {
    return failure("Durable watchers are not available here.");
  }
  const refused = refusal(config, input.script) ?? filterError(input.monitor.filter);
  if (refused != null) return failure(refused);
  const startedAt = performance.now();
  const record = await watchers.arm(workspaceId, durableWatcherArmInput(config.cwd, input));
  return {
    success: true,
    output: describeArmed(record),
    exitCode: 0,
    wall_duration_ms: Math.round(performance.now() - startedAt),
  };
}
