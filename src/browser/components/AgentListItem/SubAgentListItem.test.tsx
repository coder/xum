import "../../../../tests/ui/dom";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { installDom } from "../../../../tests/ui/dom";
import type { AgentRowRenderMeta } from "@/browser/utils/ui/workspaceFiltering";
import { getParentRailX, getSidebarArrowCenterX } from "../sidebarItemLayout";

import { SubAgentListItem } from "./SubAgentListItem";

const NESTED: AgentRowRenderMeta = {
  depth: 2,
  rowKind: "subagent",
  connectorPosition: "middle",
  sharedTrunkActiveThroughRow: true,
  sharedTrunkActiveBelowRow: false,
  isBranchActive: false,
  ancestorTrunks: [{ depth: 1, active: true }],
};

describe("SubAgentListItem", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
  });

  afterEach(() => {
    cleanup();
    cleanupDom?.();
    cleanupDom = null;
  });

  function renderRow(meta: AgentRowRenderMeta) {
    return render(
      <SubAgentListItem meta={meta} isSelected={false}>
        <div>row</div>
      </SubAgentListItem>
    );
  }

  test("a nested row branches off its parent's rail, and each ancestor keeps its own", () => {
    const view = renderRow(NESTED);
    const railLeft = `${getParentRailX(2)}px`;
    for (const part of ["top-segment", "pass-through", "elbow"]) {
      expect(view.getByTestId(`subagent-connector-${part}`).style.left).toBe(railLeft);
    }
    expect(view.getByTestId("ancestor-trunk").style.left).toBe(`${getParentRailX(1)}px`);
    expect(view.queryByTestId("subagent-connector-child-rail")).toBeNull();
  });

  test("a top-level row draws only the rail to its unfolded rows", () => {
    const view = renderRow({
      ...NESTED,
      depth: 0,
      rowKind: "primary",
      ancestorTrunks: [],
      isUnfolded: true,
      childRail: { active: true },
    });
    expect(view.queryByTestId("subagent-connector-elbow")).toBeNull();
    const rail = view.getByTestId("subagent-connector-child-rail");
    expect(rail.style.left).toBe(`${getSidebarArrowCenterX(0)}px`);
    expect(rail.classList.contains("subagent-connector-active")).toBe(true);
  });
});
