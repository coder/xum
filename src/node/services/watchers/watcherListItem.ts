import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { toWatcherTaskId } from "@/node/services/tools/taskId";

import type { WatcherRecord } from "./watcherStore";

const WAKE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function toWatcherListItem(record: WatcherRecord, nowMs: number): WatcherListItem {
  const { spec, status } = record;
  return {
    name: record.name,
    taskId: toWatcherTaskId(record.name),
    everySecs: spec.everySecs ?? null,
    state: status.state,
    pausedBy: status.pausedBy ?? null,
    running: status.run != null,
    runStartedAt: status.run?.startedAt ?? null,
    nextRunAt: status.nextRunAt,
    failures: status.failures,
    lastExitAt: status.lastExit?.at ?? null,
    wakes: status.wakes,
    wakesLast24h: status.wakeTimes.filter((at) => nowMs - at < WAKE_WINDOW_MS).length,
    expiresAt: spec.expiresAt,
    createdAt: spec.createdAt,
  };
}
