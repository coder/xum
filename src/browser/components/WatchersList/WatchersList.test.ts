import { describe, expect, test } from "bun:test";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { formatWatcherDetail, watcherBadge } from "./WatchersList";

const MINUTE_MS = 60_000;

function watcher(overrides: Partial<WatcherListItem> = {}): WatcherListItem {
  return {
    name: "TestFlight watcher",
    taskId: "watch:TestFlight watcher",
    everySecs: 600,
    state: "active",
    pausedBy: null,
    running: false,
    runStartedAt: null,
    nextRunAt: new Date(Date.now() + 6 * MINUTE_MS).toISOString(),
    failures: 0,
    lastExitAt: new Date(Date.now() - 4 * MINUTE_MS).toISOString(),
    wakes: 3,
    wakesLast24h: 3,
    expiresAt: null,
    createdAt: new Date(Date.now() - 120 * MINUTE_MS).toISOString(),
    ...overrides,
  };
}

describe("watcherBadge", () => {
  test("paused outranks backoff, and backoff outranks a run in progress", () => {
    expect(watcherBadge(watcher({ state: "paused", failures: 2, running: true }))).toBe("Paused");
    expect(watcherBadge(watcher({ failures: 2, running: true }))).toBe("Backoff");
    expect(watcherBadge(watcher({ running: true }))).toBe("Running");
    expect(watcherBadge(watcher())).toBe("Waiting");
  });
});

describe("formatWatcherDetail", () => {
  test("a kept-alive watcher shows when its current run started, and no start without a run", () => {
    const keptAlive = { everySecs: null, lastExitAt: null };
    const running = watcher({
      ...keptAlive,
      running: true,
      runStartedAt: new Date(Date.now() - 5 * MINUTE_MS).toISOString(),
    });
    const paused = watcher({ ...keptAlive, state: "paused", pausedBy: "wake-cap" });

    expect(formatWatcherDetail(running)).toStartWith("kept alive · started 5m ago · ");
    expect(formatWatcherDetail(paused)).toStartWith(
      "paused at the daily wake limit · kept alive · 3 wakes"
    );
  });
});
