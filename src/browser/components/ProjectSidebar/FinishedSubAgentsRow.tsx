import { RowArrowSlot } from "@/browser/components/AgentListItem/SubAgentArrow";
import { getSidebarItemPaddingLeft } from "@/browser/components/sidebarItemLayout";
import { stopKeyboardPropagation } from "@/browser/utils/events";
import { cn } from "@/common/lib/utils";

/** One line that folds a workspace's (or task group's) finished sub-agents. */
export function FinishedSubAgentsRow(props: {
  ownerId: string;
  count: number;
  depth: number;
  sectionId?: string;
  isExpanded: boolean;
  isSelected: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={props.isExpanded}
      data-testid={`finished-sub-agents-${props.ownerId}`}
      className={cn(
        "text-muted hover:text-foreground hover:bg-surface-secondary relative flex cursor-pointer items-center rounded-l-sm py-1 pr-2 text-[13px] leading-6 select-none [@media(pointer:coarse)]:py-2",
        props.sectionId != null && "ml-2",
        props.isSelected ? "bg-surface-secondary" : "bg-surface-primary"
      )}
      style={{ paddingLeft: getSidebarItemPaddingLeft(props.depth) }}
      onClick={props.onToggle}
      onKeyDown={(event) => {
        const opens = event.key === "ArrowRight" && !props.isExpanded;
        const closes = event.key === "ArrowLeft" && props.isExpanded;
        if (event.key === "Enter" || event.key === " " || opens || closes) {
          event.preventDefault();
          stopKeyboardPropagation(event);
          props.onToggle();
        }
      }}
    >
      <RowArrowSlot depth={props.depth} isExpanded={props.isExpanded} />
      <span className="counter-nums ml-1">{props.count} finished</span>
    </div>
  );
}
