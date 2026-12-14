import type { BashToolArgs } from "@/common/types/tools";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import type { BackgroundProcessMonitorConfig } from "@/node/services/backgroundProcessManager";
import type { DurableWatcherSpec } from "@/node/services/bashMonitorRegistryStore";
import { watcherRunMonitor } from "@/node/services/watchers/watcherFilter";
import { isWatcherName, WATCHER_NAME_RULE } from "@/node/services/watchers/watcherName";

export const MAX_DURABLE_SCRIPT_BYTES = 64 * 1024;
const DEFAULT_EXPIRY_HOURS = 168;

type MonitorArgs = NonNullable<BashToolArgs["monitor"]>;
type DurableArgs = NonNullable<MonitorArgs["durable"]>;

interface DurableWatcherInput {
  name: string;
  script: string;
  monitor: MonitorArgs & { durable: DurableArgs };
  timeoutSecs: BashToolArgs["timeout_secs"];
  outsideSandboxReason: string | null | undefined;
  nowMs: number;
}

/** Why this bash call cannot arm a durable watcher; null when it can. */
function refusal(config: ToolConfiguration, input: DurableWatcherInput): string | null {
  const refusals: Array<[boolean, string]> = [
    [
      input.timeoutSecs != null,
      "A durable watcher restarts after exit. Use monitor.durable.expires_in_hours instead of timeout_secs, or use a plain monitor.",
    ],
    [config.watchers == null, "Durable watchers are not available here."],
    [!isWatcherName(input.name), WATCHER_NAME_RULE],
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
  ];
  return refusals.find(([refused]) => refused)?.[1] ?? null;
}

function durableSpec(input: DurableWatcherInput): DurableWatcherSpec {
  const { durable } = input.monitor;
  const expiryHours = durable.expires_in_hours ?? DEFAULT_EXPIRY_HOURS;
  return {
    name: input.name,
    script: input.script,
    context: durable.context ?? "reset",
    ...(expiryHours > 0
      ? { expiresAt: new Date(input.nowMs + expiryHours * 3_600_000).toISOString() }
      : {}),
    cooldownMs: input.monitor.cooldown_ms ?? 1000,
    ...(input.monitor.max_events != null ? { maxEvents: input.monitor.max_events } : {}),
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
