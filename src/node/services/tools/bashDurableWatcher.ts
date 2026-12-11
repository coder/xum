import type { BashToolArgs } from "@/common/types/tools";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { BackgroundProcessMonitorConfig } from "@/node/services/backgroundProcessManager";
import type { DurableWatcherSpec } from "@/node/services/bashMonitorRegistryStore";
import { watcherRunMonitor } from "@/node/services/watchers/watcherFilter";

export const MAX_DURABLE_SCRIPT_BYTES = 64 * 1024;
const DEFAULT_EXPIRY_HOURS = 168;

type MonitorArgs = NonNullable<BashToolArgs["monitor"]>;
type DurableArgs = NonNullable<MonitorArgs["durable"]>;

interface DurableWatcherInput {
  name: string;
  script: string;
  monitor: MonitorArgs & { durable: DurableArgs };
  outsideSandboxReason: string | null | undefined;
  timeoutSecs: number | null | undefined;
  nowMs: number;
}

/** Why this bash call cannot arm a durable watcher; null when it can. */
function refusal(config: ToolConfiguration, input: DurableWatcherInput): string | null {
  const refusals: Array<[boolean, string]> = [
    [config.watchers == null, "Durable watchers are not available here."],
    [
      config.enableAgentReport === true,
      "Durable watchers are not available in sub-agent workspaces. Use a plain monitor, or ask the parent to arm the watcher.",
    ],
    [
      (config.projects?.length ?? 1) > 1,
      "Durable watchers do not run in multi-project workspaces. Use a plain monitor.",
    ],
    [
      config.runtime?.location !== "local",
      "Durable watchers run only on local and worktree runtimes. Use a plain monitor here.",
    ],
    // Xum starts every later run with no user to approve it.
    [
      input.outsideSandboxReason != null,
      "A durable watcher always runs inside the sandbox. Drop outside_sandbox_reason, or use a plain monitor.",
    ],
    [
      Buffer.byteLength(input.script, "utf8") > MAX_DURABLE_SCRIPT_BYTES,
      `A durable watcher script must be at most ${MAX_DURABLE_SCRIPT_BYTES} bytes; put the logic in a script file.`,
    ],
    [
      checkOutlivesExpiry(input.monitor.durable),
      "every_secs is longer than the watcher's expiry (expires_in_hours, default 168), so the check would run only once. Raise expires_in_hours, or set it to 0 so the watcher never expires.",
    ],
  ];
  return refusals.find(([refused]) => refused)?.[1] ?? null;
}

/** A check due only after its watcher expires never runs a second time. */
function checkOutlivesExpiry(durable: DurableArgs): boolean {
  const hours = durable.expires_in_hours ?? DEFAULT_EXPIRY_HOURS;
  return hours > 0 && durable.every_secs != null && durable.every_secs > hours * 3600;
}

/** A check run is bounded by its timeout; max_events ends only a kept-alive watcher. */
function runLimits(input: DurableWatcherInput): Partial<DurableWatcherSpec> {
  const everySecs = input.monitor.durable.every_secs;
  if (everySecs != null) return { everySecs, timeoutSecs: input.timeoutSecs ?? everySecs };
  return input.monitor.max_events != null ? { maxEvents: input.monitor.max_events } : {};
}

function durableSpec(input: DurableWatcherInput): DurableWatcherSpec {
  const { durable } = input.monitor;
  const expiryHours = durable.expires_in_hours ?? DEFAULT_EXPIRY_HOURS;
  return {
    name: input.name,
    script: input.script,
    context: durable.context ?? "reset",
    ...(durable.note != null ? { note: durable.note } : {}),
    ...(expiryHours > 0
      ? { expiresAt: new Date(input.nowMs + expiryHours * 3_600_000).toISOString() }
      : {}),
    cooldownMs: input.monitor.cooldown_ms ?? 1000,
    ...runLimits(input),
    failures: 0,
  };
}

/** The monitor of a durable watcher's first run, or why the call cannot arm one. */
function armDurableWatcher(
  config: ToolConfiguration,
  input: DurableWatcherInput
): { monitor: BackgroundProcessMonitorConfig } | { error: string } {
  const refused = refusal(config, input);
  if (refused != null) return { error: refused };
  const monitor = watcherRunMonitor(
    input.monitor.filter,
    input.monitor.filter_exclude ?? false,
    durableSpec(input)
  );
  if ("error" in monitor) {
    return {
      error: `A durable watcher's filter must be RE2 syntax (no backreferences or lookarounds): ${monitor.error}`,
    };
  }
  return { monitor };
}

/** A durable watcher's first-run monitor (none for a call without one), or why the call cannot arm one. */
export function durableWatcherMonitor(
  config: ToolConfiguration,
  input: Omit<DurableWatcherInput, "monitor"> & { monitor: BashToolArgs["monitor"] }
): { monitor?: BackgroundProcessMonitorConfig } | { error: string } {
  const durable = input.monitor?.durable;
  if (input.monitor == null || durable == null) return {};
  return armDurableWatcher(config, { ...input, monitor: { ...input.monitor, durable } });
}
