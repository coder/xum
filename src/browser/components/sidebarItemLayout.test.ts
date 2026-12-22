import { describe, expect, test } from "bun:test";

import {
  getConnectorEndX,
  getParentRailX,
  getSidebarArrowCenterX,
  getSidebarItemPaddingLeft,
  getSidebarLeadingSlotCenterX,
} from "./sidebarItemLayout";

describe("sidebarItemLayout", () => {
  test("a nested row's rail starts at its parent's arrow", () => {
    expect(getParentRailX(1)).toBe(getSidebarArrowCenterX(0));
    expect(getParentRailX(3)).toBe(getSidebarArrowCenterX(2));
  });

  test("a branch stops short of the row's arrow, or reaches its dot without one", () => {
    for (const depth of [1, 2, 3]) {
      const withArrow = getConnectorEndX(depth, true);
      expect(withArrow).toBeGreaterThan(getParentRailX(depth));
      expect(withArrow).toBeLessThan(getSidebarArrowCenterX(depth));
      expect(getConnectorEndX(depth, false)).toBe(getSidebarLeadingSlotCenterX(depth));
    }
  });

  test("malformed and very deep depths stay inside the sidebar", () => {
    expect(getSidebarItemPaddingLeft(Number.NaN)).toBe(getSidebarItemPaddingLeft(0));
    expect(getSidebarItemPaddingLeft(-1)).toBe(getSidebarItemPaddingLeft(0));
    expect(getSidebarItemPaddingLeft(100)).toBeLessThan(200);
  });
});
