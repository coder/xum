import type { BashToolResult } from "@/common/types/tools";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { getErrorMessage } from "@/common/utils/errors";
import { agentSandboxApplies } from "@/node/runtime/sandbox/agentSandboxTargets";
import { nodeClock } from "@/node/utils/hostClock";
import {
  compileWatcherFilter,
  WATCHER_FILTER_LINE_MAX_CHARS,
} from "@/node/services/watchers/watcherFilter";
import { watcherHostRefusal } from "@/node/services/watchers/watcherLauncher";
import {
  WatcherOwnerError,
  WatcherShutdownError,
} from "@/node/services/watchers/watcherOwnerLease";
import {
  MAX_WATCHER_SCRIPT_BYTES,
  WatcherLimitError,
  WatcherWakeCapError,
  type WatcherArmInput,
  type WatcherRecord,
} from "@/node/services/watchers/watcherStore";
import type { z } from "zod";

import { toWatcherTaskId } from "./taskId";

export type BashMonitorArgs = NonNullable<z.infer<typeof TOOL_DEFINITIONS.bash.schema>["monitor"]>;

const DEFAULT_WATCHER_EXPIRY_SECS = 7 * 24 * 3600;
const DEFAULT_WATCHER_WAKE_CAP_PER_DAY = 24;

export const DURABLE_OUTSIDE_SANDBOX_REFUSAL =
  "Durable watchers always run inside the sandbox. Keep the command inside the sandbox, or use a plain (non-durable) monitor.";

function failure(error: string): BashToolResult {
  return { success: false, error, exitCode: -1, wall_duration_ms: 0 };
}

/**
 * The refusal of a durable call that asks to run outside the sandbox: a saved watcher runs
 * again with no user to approve each run, so the user is never asked. Null when the call
 * is not durable, does not ask, or no sandbox applies (the reason then changes nothing).
 */
export function durableOutsideSandboxRefusal(
  config: ToolConfiguration,
  monitor: BashMonitorArgs | null | undefined,
  reason: string | null | undefined
): BashToolResult | null {
  if (monitor?.durable == null || reason == null) return null;
  return agentSandboxApplies(config.runtime, { cwd: config.cwd })
    ? failure(DURABLE_OUTSIDE_SANDBOX_REFUSAL)
    : null;
}

/** Why this bash call cannot arm a durable watcher, or null when it can. */
function refusal(config: ToolConfiguration, script: string): string | null {
  if (config.enableAgentReport === true) {
    return "Durable watchers are not available in sub-agent workspaces. Use a plain monitor, or ask the parent to arm the watcher.";
  }
  const hostRefusal = watcherHostRefusal(config.runtime, config.projects?.length ?? 1);
  if (hostRefusal != null) return hostRefusal;
  if (Buffer.byteLength(script, "utf8") > MAX_WATCHER_SCRIPT_BYTES) {
    return `A durable watcher script must be at most ${MAX_WATCHER_SCRIPT_BYTES} bytes; put the logic in a script file.`;
  }
  return null;
}

/** Null: no daily wake cap. */
function wakeCapPerDay(cap: number | null | undefined): number | null {
  if (cap == null) return DEFAULT_WATCHER_WAKE_CAP_PER_DAY;
  return cap === 0 ? null : cap;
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
  const compiled = compileWatcherFilter(filter);
  if (!("error" in compiled)) return null;
  return `A durable watcher's filter must compile as an RE2 regex, which matches in linear time, and this one does not: ${compiled.error}. Use RE2 syntax: no backreferences such as \\1 and no lookarounds such as (?=...), or match loosely and let the script do the rest. The filter sees only the first ${WATCHER_FILTER_LINE_MAX_CHARS} characters of a line.`;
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
    ...(durable.every_secs != null ? { everySecs: durable.every_secs } : {}),
    ...(input.timeoutSecs != null ? { timeoutSecs: input.timeoutSecs } : {}),
    monitor: monitorSpec(input.monitor),
    wake: {
      context: durable.context ?? "reset",
      ...(durable.note != null ? { note: durable.note } : {}),
    },
    expiresAt: expiresAt(durable.expires_in_secs, nodeClock.nowMs()),
    wakeCapPerDay: wakeCapPerDay(durable.wake_cap_per_day),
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
    record.spec.wakeCapPerDay != null
      ? `wakes at most ${record.spec.wakeCapPerDay} times in 24 h, then pauses`
      : "no daily wake cap",
    `wake context: ${record.spec.wake.context} (full while the prompt cache is warm)`,
    `task id ${toWatcherTaskId(record.name)} (task_stop ends it)`,
  ].join("\n");
}

/** A refusal the agent can act on, unlike a failure of Xum itself. */
function isArmRefusal(error: unknown): error is Error {
  return (
    error instanceof WatcherLimitError ||
    error instanceof WatcherWakeCapError ||
    error instanceof WatcherOwnerError ||
    error instanceof WatcherShutdownError
  );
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
  let record: WatcherRecord;
  try {
    record = await watchers.arm(workspaceId, durableWatcherArmInput(config.cwd, input));
  } catch (error) {
    if (isArmRefusal(error)) return failure(error.message);
    throw error;
  }
  return {
    success: true,
    output: describeArmed(record),
    exitCode: 0,
    wall_duration_ms: Math.round(performance.now() - startedAt),
  };
}
