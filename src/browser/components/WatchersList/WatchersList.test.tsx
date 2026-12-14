import "../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { GlobalWindow } from "happy-dom";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import { APIProvider } from "@/browser/contexts/API";
import { createTestApiClient } from "@/browser/testUtils";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import type { Result } from "@/common/types/result";
import { formatWatcherDetail, WatchersList } from "./WatchersList";

const workspaceId = "ws-watchers";

function watcher(name: string): WatcherListItem {
  return {
    name,
    taskId: `watch:${name}`,
    processId: name,
    createdAt: new Date().toISOString(),
    running: true,
    failures: 0,
  };
}

function renderOpenList(watchers: WatcherListItem[]) {
  const stop = mock(
    (_input: { workspaceId: string; name: string }): Promise<Result<void>> =>
      Promise.resolve({ success: true, data: undefined })
  );
  // eslint-disable-next-line @typescript-eslint/require-await
  async function* snapshots() {
    yield { watchers };
  }
  const subscribe = () => Promise.resolve(snapshots());
  const view = render(
    <APIProvider client={createTestApiClient({ workspace: { watchers: { subscribe, stop } } })}>
      <TooltipProvider>
        <WatchersList workspaceId={workspaceId} />
      </TooltipProvider>
    </APIProvider>
  );
  const row = (name: string) => {
    const element = view.getByText(name).closest<HTMLElement>("[tabindex]");
    if (element == null) throw new Error(`no focusable row for ${name}`);
    return element;
  };
  return { view, stop, row };
}

describe("WatchersList", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    globalThis.window = new GlobalWindow({ url: "http://localhost" }) as unknown as Window &
      typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    cleanup();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("Backspace on a focused row stops that watcher only; other keys stop nothing", async () => {
    const { view, stop, row } = renderOpenList([watcher("CI"), watcher("TestFlight")]);
    fireEvent.click(await view.findByRole("button", { name: /2 watchers/ }));

    const target = row("TestFlight");
    target.focus();
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(target, { key: "Backspace" });

    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(stop.mock.calls[0]?.[0]).toEqual({ workspaceId, name: "TestFlight" });
  });

  test("a restarted watcher with past failures shows Running; Backoff is for one waiting to retry", async () => {
    const { view } = renderOpenList([
      { ...watcher("CI"), failures: 1 },
      { ...watcher("Deploy"), running: false, failures: 2 },
    ]);
    fireEvent.click(await view.findByRole("button", { name: /2 watchers/ }));

    const badge = (name: string) =>
      view.getByText(name).closest("[data-watcher-row]")?.querySelector("[data-watcher-badge]")
        ?.textContent;
    expect(badge("CI")).toBe("Running");
    expect(badge("Deploy")).toBe("Backoff");
  });

  test("retry and expiry count down while the open panel receives no new snapshot", async () => {
    const now = Date.now();
    const { view, row } = renderOpenList([
      {
        ...watcher("CI"),
        running: false,
        failures: 1,
        nextRunAt: new Date(now + 2000).toISOString(),
      },
      { ...watcher("Deploy"), expiresAt: new Date(now + 10000).toISOString() },
    ]);
    const chip = await view.findByRole("button", { name: /2 watchers/ });
    const timers = jest as typeof jest & { advanceTimersByTime: (ms: number) => void };
    timers.useFakeTimers();
    try {
      timers.setSystemTime(now);
      fireEvent.click(chip);
      expect(row("CI").textContent).toContain("2s");
      expect(row("Deploy").textContent).toContain("10s");
      act(() => timers.advanceTimersByTime(2000));
      expect(row("CI").textContent).toContain("due now");
      expect(row("Deploy").textContent).toContain("8s");
    } finally {
      timers.useRealTimers();
    }
  });

  test("an overdue run reads due now, and an expiry two days out or more reads in days", () => {
    const nowMs = Date.parse("2026-12-11T00:00:00Z");
    const detail = formatWatcherDetail(
      {
        ...watcher("CI"),
        running: false,
        failures: 1,
        nextRunAt: new Date(nowMs - 1000).toISOString(),
        expiresAt: new Date(nowMs + 168 * 3_600_000).toISOString(),
      },
      nowMs
    );
    expect(detail).toContain("next run due now");
    expect(detail).toContain("expires in 7d");
    const soon = formatWatcherDetail(
      { ...watcher("CI"), expiresAt: new Date(nowMs + 47 * 3_600_000).toISOString() },
      nowMs
    );
    expect(soon).toContain("expires in 47h");
    const almostWeek = formatWatcherDetail(
      { ...watcher("CI"), expiresAt: new Date(nowMs + 168 * 3_600_000 - 60_000).toISOString() },
      nowMs
    );
    expect(almostWeek).toContain("expires in 6d");
  });

  test("cleanup takes precedence over running and backoff, without advertising a next run", async () => {
    const { view } = renderOpenList([
      { ...watcher("CI"), stopping: true },
      {
        ...watcher("Deploy"),
        stopping: true,
        running: false,
        failures: 2,
        nextRunAt: new Date().toISOString(),
      },
    ]);
    fireEvent.click(await view.findByRole("button", { name: /2 watchers/ }));

    expect(view.getAllByText("Stopping")).toHaveLength(2);
    expect(view.queryByText(/next run/)).toBeNull();
  });

  test.each(["failure result", "rejected RPC"])(
    "Stop reports a %s on the affected watcher and allows retry during cleanup",
    async (failure) => {
      const { view, stop, row } = renderOpenList([
        watcher("CI"),
        { ...watcher("Deploy"), stopping: true },
      ]);
      if (failure === "failure result") {
        stop.mockResolvedValueOnce({ success: false, error: "Process still running" });
      } else {
        stop.mockRejectedValueOnce(new Error("Process still running"));
      }
      fireEvent.click(await view.findByRole("button", { name: /2 watchers/ }));
      const button = view.getByRole("button", { name: "Stop watcher Deploy" });
      fireEvent.click(button);

      const alert = await view.findByRole("alert");
      expect(row("Deploy").contains(alert)).toBe(true);
      expect(alert.textContent).toContain("Process still running");
      fireEvent.click(button);
      await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
      expect(stop.mock.calls.map(([input]) => input)).toEqual([
        { workspaceId, name: "Deploy" },
        { workspaceId, name: "Deploy" },
      ]);
    }
  );
});
