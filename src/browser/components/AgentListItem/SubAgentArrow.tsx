import { ChevronRight } from "lucide-react";

import { getSidebarArrowCenterX } from "@/browser/components/sidebarItemLayout";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { cn } from "@/common/lib/utils";

const ARROW_WIDTH_PX = 24;

/** The arrow in a row's first column. Points down while the row shows its nested rows. */
export function RowArrowIcon(props: { isExpanded: boolean }) {
  return (
    <ChevronRight
      aria-hidden="true"
      className={cn(
        "h-3.5 w-3.5 shrink-0 transition-transform duration-150",
        props.isExpanded && "rotate-90"
      )}
      strokeWidth={2.2}
    />
  );
}

/** The arrow column of a row that toggles as a whole: the row is the control, not the arrow. */
export function RowArrowSlot(props: { depth: number; isExpanded: boolean; testId?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid={props.testId}
      className="text-muted absolute inset-y-0 z-20 flex items-center justify-center"
      style={{
        left: getSidebarArrowCenterX(props.depth) - ARROW_WIDTH_PX / 2,
        width: ARROW_WIDTH_PX,
      }}
    >
      <RowArrowIcon isExpanded={props.isExpanded} />
    </span>
  );
}

/**
 * Folds or unfolds a workspace's nested rows without opening the workspace. The target covers the
 * row's full height; touch gets a wider one, over the status dot. Not a tab stop: the focused row
 * does the same with the left and right arrow keys.
 */
export function SubAgentArrow(props: {
  workspaceId: string;
  title: string;
  depth: number;
  isUnfolded: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      disabled={props.disabled}
      aria-expanded={props.isUnfolded}
      aria-label={`${props.isUnfolded ? "Hide" : "Show"} sub-agents of ${props.title}`}
      data-testid={`sub-agents-arrow-${props.workspaceId}`}
      className="text-muted hover:text-foreground hover:bg-hover absolute inset-y-0 z-30 flex w-6 cursor-pointer items-center justify-start rounded-sm border-none bg-transparent p-0 pl-[5px] [@media(pointer:coarse)]:w-9"
      style={{ left: getSidebarArrowCenterX(props.depth) - ARROW_WIDTH_PX / 2 }}
      onKeyDown={stopKeyboardPropagation}
      onDoubleClick={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        props.onToggle();
      }}
    >
      <RowArrowIcon isExpanded={props.isUnfolded} />
    </button>
  );
}
