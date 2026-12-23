/**
 * Every sidebar row shares one grid: [arrow][status slot][title], one step further right per
 * nesting level. Rows without nested rows keep the arrow column empty, so titles line up.
 */
const SIDEBAR_ARROW_CENTER_X_PX = 12;
const SIDEBAR_DEPTH_INDENT_PX = 16;
/** Deeper rows stop indenting, or their titles would leave the sidebar. */
const SIDEBAR_MAX_INDENT_DEPTH = 8;
export const SIDEBAR_LEADING_SLOT_SIZE_PX = 16;
/** From the arrow's center to the left edge of the status slot. */
const SIDEBAR_LEADING_SLOT_OFFSET_PX = 8;
/** Half the drawn arrow plus a gap: a connector ends before the arrow, not under it. */
const SIDEBAR_ARROW_CLEARANCE_PX = 7;

/** Center of the arrow, and of the rail that joins the row to the rows nested under it. */
export function getSidebarArrowCenterX(depth?: number): number {
  const safeDepth = typeof depth === "number" && Number.isFinite(depth) ? Math.max(0, depth) : 0;
  return (
    SIDEBAR_ARROW_CENTER_X_PX +
    Math.min(SIDEBAR_MAX_INDENT_DEPTH, safeDepth) * SIDEBAR_DEPTH_INDENT_PX
  );
}

export function getSidebarItemPaddingLeft(depth?: number): number {
  return getSidebarArrowCenterX(depth) + SIDEBAR_LEADING_SLOT_OFFSET_PX;
}

export function getSidebarLeadingSlotCenterX(depth?: number): number {
  return getSidebarItemPaddingLeft(depth) + SIDEBAR_LEADING_SLOT_SIZE_PX / 2;
}

/** The rail a nested row branches off: its parent's. */
export function getParentRailX(depth: number): number {
  return getSidebarArrowCenterX(Math.max(0, depth - 1));
}

/** Where the branch into a nested row ends: at its arrow, else at its status dot. */
export function getConnectorEndX(depth: number, hasArrow: boolean): number {
  return hasArrow
    ? getSidebarArrowCenterX(depth) - SIDEBAR_ARROW_CLEARANCE_PX
    : getSidebarLeadingSlotCenterX(depth);
}
