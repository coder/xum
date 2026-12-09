import type { MuxMessageMetadata } from "@/common/types/message";

import { toWatcherTaskId } from "@/node/services/tools/taskId";

import type { WatcherWake } from "./watcherStore";

/** Why a watcher ended, in the words its wake shows. */
const END_CAUSE_TEXT: Record<string, string> = {
  failed: "its script failed 5 runs in a row",
  exited: "its process exited with code 0",
  expired: "it expired",
};

function describeWake(wake: WatcherWake): string {
  const head = `Watcher "${wake.watcher}" (task id ${toWatcherTaskId(wake.watcher)})`;
  if (wake.kind === "ended") {
    const cause = END_CAUSE_TEXT[wake.cause ?? ""] ?? wake.cause ?? "it ended";
    const code = wake.exitCode != null ? ` (last exit code ${wake.exitCode})` : "";
    return `${head} ended: ${cause}${code}. Arm it again if you still need it.`;
  }
  const dropped = wake.dropped > 0 ? `\n(${wake.dropped} more matched lines dropped)` : "";
  return `${head} matched output in run ${wake.run}:\n${wake.lines.join("\n")}${dropped}`;
}

export function buildWatcherWakePrompt(wakes: readonly WatcherWake[]): string {
  return [
    "A durable watcher needs you. Continue from this event.",
    ...wakes.map(describeWake),
  ].join("\n\n");
}

/** The wake card of a monitor wake renders watcher wakes too; the task id names the watcher. */
export function buildWatcherWakeMetadata(
  wakes: readonly WatcherWake[]
): Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }> {
  return {
    type: "bash-monitor-wake",
    records: wakes.map((wake) => ({
      processId: toWatcherTaskId(wake.watcher),
      wakeUpdatedAt: wake.createdAt,
      kind: "match" as const,
      displayName: wake.watcher,
      filter: wake.filter,
      filterExclude: false,
      ...(wake.kind === "ended"
        ? {
            terminal: {
              status: "exited" as const,
              ...(wake.exitCode != null ? { exitCode: wake.exitCode } : {}),
            },
          }
        : {}),
    })),
  };
}
