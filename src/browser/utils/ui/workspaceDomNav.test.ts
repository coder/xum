import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalWindow } from "happy-dom";

import {
  findAdjacentWorkspaceId,
  findNeighborWorkspaceId,
  getVisibleWorkspaceIds,
} from "./workspaceDomNav";

function appendWorkspaceRow(workspaceId: string): void {
  const row = document.createElement("div");
  row.setAttribute("data-workspace-id", workspaceId);
  row.setAttribute("data-workspace-path", `/tmp/${workspaceId}`);
  document.body.appendChild(row);
}

function renderWorkspaceRows(workspaceIds: string[]): void {
  document.body.innerHTML = "";
  workspaceIds.forEach(appendWorkspaceRow);
}

describe("workspaceDomNav", () => {
  // Restore whatever DOM globals the process had, never `undefined`: later files in the same
  // bun process can depend on them. Clearing HTMLElement broke HeldInput.test.tsx's
  // `instanceof HTMLElement` check whenever tests/ui/dom (which installs it once per process)
  // had already been imported by an earlier file (#5084).
  const globals = globalThis as unknown as Record<"window" | "document" | "HTMLElement", unknown>;
  let previous: Pick<typeof globals, "window" | "document" | "HTMLElement">;

  beforeEach(() => {
    previous = {
      window: globals.window,
      document: globals.document,
      HTMLElement: globals.HTMLElement,
    };
    const happyWindow = new GlobalWindow();
    globals.window = happyWindow;
    globals.document = happyWindow.document;
    globals.HTMLElement = happyWindow.HTMLElement;
  });

  afterEach(() => {
    globals.window = previous.window;
    globals.document = previous.document;
    globals.HTMLElement = previous.HTMLElement;
  });

  test("returns visible workspace IDs in DOM order", () => {
    renderWorkspaceRows(["alpha", "beta", "gamma"]);

    expect(getVisibleWorkspaceIds()).toEqual(["alpha", "beta", "gamma"]);
  });

  test("Ctrl+J/K step through the visible rows and wrap at the ends", () => {
    renderWorkspaceRows(["a", "b", "c"]);
    expect(findNeighborWorkspaceId("b", "next")).toBe("c");
    expect(findNeighborWorkspaceId("b", "prev")).toBe("a");
    expect(findNeighborWorkspaceId("c", "next")).toBe("a");
    expect(findNeighborWorkspaceId(undefined, "prev")).toBe("c");
  });

  test("Ctrl+J/K step from the fold that hides the open chat", () => {
    const row = (id: string) =>
      `<div data-workspace-id="${id}" data-workspace-path="/${id}"></div>`;
    // A folded workspace row holds the open chat: up lands on that row, down on the one after it.
    document.body.innerHTML = `${row("a")}<div data-folds-selection>${row("b")}</div>${row("c")}`;
    expect(findNeighborWorkspaceId("hidden", "next")).toBe("c");
    expect(findNeighborWorkspaceId("hidden", "prev")).toBe("b");
    // A finished line is no workspace row itself, so both steps leave it.
    document.body.innerHTML = `${row("a")}<div data-folds-selection></div>${row("b")}`;
    expect(findNeighborWorkspaceId("hidden", "next")).toBe("b");
    expect(findNeighborWorkspaceId("hidden", "prev")).toBe("a");
  });

  test("prefers the workspace above in the same project when archiving", () => {
    renderWorkspaceRows(["same-above", "same-current", "other-below"]);

    const projectByWorkspaceId: Record<string, string> = {
      "same-above": "/projects/same",
      "same-current": "/projects/same",
      "other-below": "/projects/other",
    };

    expect(
      findAdjacentWorkspaceId("same-current", {
        preferredProjectPath: "/projects/same",
        getProjectPath: (workspaceId) => projectByWorkspaceId[workspaceId],
      })
    ).toBe("same-above");
  });

  test("prefers the workspace below in the same project before leaving the project", () => {
    renderWorkspaceRows(["other-above", "same-current", "same-below"]);

    const projectByWorkspaceId: Record<string, string> = {
      "other-above": "/projects/other",
      "same-current": "/projects/same",
      "same-below": "/projects/same",
    };

    expect(
      findAdjacentWorkspaceId("same-current", {
        preferredProjectPath: "/projects/same",
        getProjectPath: (workspaceId) => projectByWorkspaceId[workspaceId],
      })
    ).toBe("same-below");
  });

  test("falls back to the workspace above when no same-project chat remains", () => {
    renderWorkspaceRows(["other-above", "same-current", "other-below"]);

    const projectByWorkspaceId: Record<string, string> = {
      "other-above": "/projects/other",
      "same-current": "/projects/same",
      "other-below": "/projects/other-2",
    };

    expect(
      findAdjacentWorkspaceId("same-current", {
        preferredProjectPath: "/projects/same",
        getProjectPath: (workspaceId) => projectByWorkspaceId[workspaceId],
      })
    ).toBe("other-above");
  });

  test("prefers a visible same-project chat when the current row is not rendered", () => {
    renderWorkspaceRows(["other-above", "same-below"]);

    const projectByWorkspaceId: Record<string, string> = {
      "same-current": "/projects/same",
      "other-above": "/projects/other",
      "same-below": "/projects/same",
    };

    expect(
      findAdjacentWorkspaceId("same-current", {
        preferredProjectPath: "/projects/same",
        getProjectPath: (workspaceId) => projectByWorkspaceId[workspaceId],
      })
    ).toBe("same-below");
  });
});
