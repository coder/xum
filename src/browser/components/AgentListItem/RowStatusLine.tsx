import { Loader2, MessageCircleQuestionMark } from "lucide-react";

import { WorkspaceStatusIndicator } from "../WorkspaceStatusIndicator/WorkspaceStatusIndicator";
import type { RowActivityStatus, RowStatus } from "./rowStatus";

const ACTIVITY_TEST_ID_PREFIX: Record<RowActivityStatus["source"], string> = {
  "folded-selection": "workspace-folded-selection",
  "hidden-subagents": "workspace-hidden-subagents",
  delegated: "workspace-delegated-activity",
  workflow: "workspace-workflow-activity",
  "bash-monitor": "workspace-bash-monitor-activity",
};

function ActivityLine(props: { workspaceId: string; status: RowActivityStatus }) {
  const { attention, text, icon: Icon } = props.status;
  return (
    <div
      className="text-muted flex min-w-0 items-center gap-1.5 text-xs leading-4"
      data-testid={`${ACTIVITY_TEST_ID_PREFIX[props.status.source]}-${props.workspaceId}`}
    >
      {Icon != null && <Icon className="h-3 w-3 shrink-0" strokeWidth={1.8} aria-hidden="true" />}
      {/* Activity texts embed live counts; tabular figures stop width jitter. */}
      <span className="counter-nums min-w-0 truncate">
        {attention != null && <span className="text-foreground">{attention}</span>}
        {attention != null && text != null && " · "}
        {text}
      </span>
    </div>
  );
}

/** The second line of a workspace row. */
export function RowStatusLine(props: {
  workspaceId: string;
  status: RowStatus;
  fallbackModel: string;
  isCreating: boolean;
}) {
  switch (props.status.kind) {
    case "removing":
      return (
        <div className="text-muted flex min-w-0 items-center gap-1.5 text-xs">
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          <span className="min-w-0 truncate">Deleting...</span>
        </div>
      );
    case "question":
      return (
        <div className="text-muted flex min-w-0 items-center gap-1.5 text-xs leading-4">
          <MessageCircleQuestionMark className="h-3 w-3 shrink-0" strokeWidth={1.8} />
          <span className="min-w-0 truncate">Xum has a few questions</span>
        </div>
      );
    case "activity":
      return <ActivityLine workspaceId={props.workspaceId} status={props.status} />;
    case "own":
      return (
        <WorkspaceStatusIndicator
          workspaceId={props.workspaceId}
          fallbackModel={props.fallbackModel}
          isCreating={props.isCreating}
        />
      );
  }
}
