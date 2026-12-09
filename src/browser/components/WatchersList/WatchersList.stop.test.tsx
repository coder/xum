import "../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalWindow } from "happy-dom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import { APIProvider } from "@/browser/contexts/API";
import { createTestApiClient } from "@/browser/testUtils";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import { WatchersList } from "./WatchersList";

const workspaceId = "ws-watchers";

function watcher(name: string): WatcherListItem {
  return {
    name,
    taskId: `watch:${name}`,
    everySecs: 600,
    state: "active",
    pausedBy: null,
    running: false,
    runStartedAt: null,
    nextRunAt: new Date().toISOString(),
    failures: 0,
    lastExitAt: null,
    wakes: 0,
    wakesLast24h: 0,
    expiresAt: null,
    createdAt: new Date().toISOString(),
  };
}

async function renderOpenList() {
  const watchers = [watcher("CI watch"), watcher("TestFlight watch")];
  const stop = mock((_input: { workspaceId: string; name: string }) =>
    Promise.resolve({ success: true as const, data: undefined })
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
  fireEvent.click(await view.findByRole("button", { name: /2 watchers/ }));
  const row = (name: string) => {
    const element = view.getByText(name).closest<HTMLElement>("[tabindex]");
    if (element == null) throw new Error(`no focusable row for ${name}`);
    return element;
  };
  return { stop, row };
}

/** A subscription whose stop route sends the snapshot without the stopped watcher, as the backend does. */
async function renderLiveList(names: string[]) {
  let watchers = names.map(watcher);
  const waiting: Array<() => void> = [];
  async function* snapshots() {
    let sent: WatcherListItem[] | null = null;
    while (true) {
      if (sent !== watchers) {
        sent = watchers;
        yield { watchers };
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  }
  const stop = (input: { workspaceId: string; name: string }) => {
    watchers = watchers.filter((item) => item.name !== input.name);
    waiting.splice(0).forEach((resolve) => resolve());
    return Promise.resolve({ success: true as const, data: undefined });
  };
  const subscribe = () => Promise.resolve(snapshots());
  const view = render(
    <APIProvider client={createTestApiClient({ workspace: { watchers: { subscribe, stop } } })}>
      <TooltipProvider>
        <WatchersList workspaceId={workspaceId} />
      </TooltipProvider>
    </APIProvider>
  );
  fireEvent.click(await view.findByRole("button", { name: `${names.length} watchers` }));
  const row = (name: string) => {
    const element = view.getByText(name).closest<HTMLElement>("[tabindex]");
    if (element == null) throw new Error(`no focusable row for ${name}`);
    return element;
  };
  const focusedRowName = () =>
    document.activeElement instanceof HTMLElement
      ? (document.activeElement.dataset.watcherName ?? null)
      : null;
  const stopByKey = async (name: string) => {
    const target = row(name);
    target.focus();
    fireEvent.keyDown(target, { key: "Backspace" });
    // A failed expect() on an element prints the whole happy-dom node, which takes about a second.
    await waitFor(() => {
      if (view.queryByText(name) != null) throw new Error(`${name} is still listed`);
    });
  };
  return { stopByKey, focusedRowName };
}

describe("WatchersList keyboard", () => {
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

  test("Backspace on a focused row stops that watcher only", async () => {
    const { stop, row } = await renderOpenList();

    const target = row("TestFlight watch");
    target.focus();
    fireEvent.keyDown(target, { key: "Backspace" });

    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(stop.mock.calls[0]?.[0]).toEqual({ workspaceId, name: "TestFlight watch" });
  });

  test("stopping the focused row by key moves focus to the next row, or the previous when it was last", async () => {
    const { stopByKey, focusedRowName } = await renderLiveList(["A watch", "B watch", "C watch"]);

    await stopByKey("B watch");
    await waitFor(() => expect(focusedRowName()).toBe("C watch"));

    await stopByKey("C watch");
    await waitFor(() => expect(focusedRowName()).toBe("A watch"));
  });

  test("other keys on a focused row stop nothing", async () => {
    const { stop, row } = await renderOpenList();

    const target = row("CI watch");
    target.focus();
    fireEvent.keyDown(target, { key: "Delete" });
    fireEvent.keyDown(target, { key: "Enter" });

    expect(stop).not.toHaveBeenCalled();
  });
});
