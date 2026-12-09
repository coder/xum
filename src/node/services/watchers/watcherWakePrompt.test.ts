import { expect, test } from "bun:test";

import type { WatcherWake } from "./watcherStore";
import { buildWatcherWakePrompt } from "./watcherWakePrompt";

function matchWake(lines: string[], dropped: number): WatcherWake {
  return {
    id: "wake-1",
    watcher: "ci",
    kind: "match",
    run: 2,
    lines,
    dropped,
    filter: "FAIL",
    filterExclude: false,
    wake: { context: "reset" },
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

// Dropped lines never reach the model, so the prompt must carry their count.
test.each([
  ["kept none of its lines", []],
  ["kept some of its lines", ["FAIL"]],
])("a match wake that %s tells the model how many lines were dropped", (_label, lines) => {
  const prompt = buildWatcherWakePrompt([matchWake(lines, 37)]);

  expect(prompt).toMatch(/\b37\b/);
});

test("a wake that pauses a watcher at its wake cap names the watcher and the cap", () => {
  const notice = buildWatcherWakePrompt([], new Map([["deploy-check", 37]])).slice(
    buildWatcherWakePrompt([]).length
  );

  expect(notice).toContain('"deploy-check"');
  expect(notice).toMatch(/\b37\b/);
});
