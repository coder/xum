import React from "react";
import {
  getConnectorEndX,
  getParentRailX,
  getSidebarArrowCenterX,
} from "@/browser/components/sidebarItemLayout";
import type { AgentRowRenderMeta } from "@/browser/utils/ui/workspaceFiltering";
import { cn } from "@/common/lib/utils";

interface SubAgentListItemProps {
  meta: AgentRowRenderMeta;
  isSelected: boolean;
  /** Rows of a sub-project section are indented as a whole. */
  sectionId?: string;
  children: React.ReactNode;
}

const CONNECTOR_TURN_SIZE_PX = 6;
/** The rail to the nested rows starts below the arrow it belongs to. */
const CHILD_RAIL_ARROW_GAP_PX = 9;

function getConnectorElbowPath(width: number): string {
  const maxX = Math.max(0.5, width - 0.5);
  const maxY = CONNECTOR_TURN_SIZE_PX - 0.5;
  return `M0.5 0.5 Q0.5 ${maxY} ${Math.min(maxY, maxX)} ${maxY} H${maxX}`;
}

/** Draws a row's connectors: the branch from its parent's rail, and the rail to its own rows. */
export function SubAgentListItem(props: SubAgentListItemProps) {
  const { meta } = props;
  const fillClass = props.isSelected ? "bg-border" : "bg-border-light";
  const connectorColor = props.isSelected ? "var(--color-border)" : "var(--color-border-light)";
  const getRailClasses = (isActive: boolean) =>
    cn(fillClass, "absolute w-px", isActive && "subagent-connector-active");

  const parentRailX = getParentRailX(meta.depth);
  const elbowStyle = {
    left: parentRailX,
    width: getConnectorEndX(meta.depth, meta.isUnfolded != null) - parentRailX,
  };

  return (
    <div
      className="relative"
      // Ctrl+J/K step from here while the open chat has no row of its own (workspaceDomNav.ts).
      data-folds-selection={meta.foldedSelectionTitle != null ? "" : undefined}
    >
      <div
        aria-hidden
        data-testid="subagent-connector"
        // Keep connectors above the row background so lines remain visible for
        // both selected and unselected sub-agent variants.
        className={cn(
          "pointer-events-none absolute inset-y-0 right-0 z-10",
          props.sectionId != null ? "left-2" : "left-0"
        )}
        style={{ "--connector-color": connectorColor } as React.CSSProperties}
      >
        {/* One full-height trunk per continuing ancestor, so nested rows stay visually
            connected to higher-level siblings. */}
        {meta.ancestorTrunks.map((trunk) => (
          <span
            key={trunk.depth}
            data-testid="ancestor-trunk"
            data-trunk-active={trunk.active}
            className={cn(getRailClasses(trunk.active), "inset-y-0")}
            style={{ left: getParentRailX(trunk.depth) }}
          />
        ))}
        {meta.rowKind === "subagent" && (
          <>
            <span
              data-testid="subagent-connector-top-segment"
              className={cn(getRailClasses(meta.sharedTrunkActiveThroughRow), "top-0")}
              style={{ left: parentRailX, bottom: `calc(50% + ${CONNECTOR_TURN_SIZE_PX}px)` }}
            />
            {/* Middle rows keep the trunk passing through toward the next sibling. */}
            {meta.connectorPosition === "middle" && (
              <span
                data-testid="subagent-connector-pass-through"
                className={cn(getRailClasses(meta.sharedTrunkActiveBelowRow), "bottom-0")}
                style={{ left: parentRailX, top: `calc(50% - ${CONNECTOR_TURN_SIZE_PX}px)` }}
              />
            )}
            {meta.isBranchActive ? (
              <svg
                data-testid="subagent-connector-elbow"
                className="absolute top-1/2 h-[6px] -translate-y-full"
                style={elbowStyle}
                viewBox={`0 0 ${elbowStyle.width} ${CONNECTOR_TURN_SIZE_PX}`}
              >
                <path
                  // Border dashes cannot animate their offset, so we draw the
                  // rounded elbow as an SVG path and animate stroke-dashoffset.
                  className="subagent-connector-elbow-active"
                  d={getConnectorElbowPath(elbowStyle.width)}
                />
              </svg>
            ) : (
              <span
                data-testid="subagent-connector-elbow"
                className={cn(
                  props.isSelected ? "border-border" : "border-border-light",
                  // Draw a rounded elbow instead of a hard 90-degree corner where the
                  // vertical connector turns into the sub-agent branch.
                  "absolute top-1/2 h-[6px] -translate-y-full rounded-bl-[6px] border-b border-l"
                )}
                style={elbowStyle}
              />
            )}
          </>
        )}
        {meta.childRail != null && (
          <span
            data-testid="subagent-connector-child-rail"
            className={cn(getRailClasses(meta.childRail.active), "bottom-0")}
            style={{
              left: getSidebarArrowCenterX(meta.depth),
              top: `calc(50% + ${CHILD_RAIL_ARROW_GAP_PX}px)`,
            }}
          />
        )}
      </div>
      {props.children}
    </div>
  );
}
