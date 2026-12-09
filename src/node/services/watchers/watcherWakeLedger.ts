import { randomUUID } from "node:crypto";

import { iso } from "./watcherRunPolicy";
import type { WatcherRecord, WatcherWake, WatchersFile } from "./watcherStore";

export function newWake(
  record: WatcherRecord,
  kind: WatcherWake["kind"],
  lines: string[],
  now: number,
  extra: { dropped?: number; cause?: string; exitCode?: number; scriptPath?: string }
): WatcherWake {
  return {
    id: randomUUID(),
    watcher: record.name,
    kind,
    run: record.status.generation,
    lines,
    dropped: extra.dropped ?? 0,
    ...(extra.cause != null ? { cause: extra.cause } : {}),
    ...(extra.exitCode != null ? { exitCode: extra.exitCode } : {}),
    ...(extra.scriptPath != null ? { scriptPath: extra.scriptPath } : {}),
    filter: record.spec.monitor.filter,
    filterExclude: record.spec.monitor.filterExclude,
    wake: record.spec.wake,
    createdAt: iso(now),
  };
}

/** Counts one delivered wake turn for each watcher in it. */
export function countDeliveredWake(file: WatchersFile, wakes: readonly WatcherWake[]): void {
  const names = new Set(wakes.map((wake) => wake.watcher));
  for (const record of file.watchers) {
    if (!names.has(record.name)) continue;
    record.status = { ...record.status, wakes: record.status.wakes + 1 };
  }
}
