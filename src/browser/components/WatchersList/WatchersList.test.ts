import { describe, expect, test } from "bun:test";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { watcherBadge } from "./WatchersList";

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
