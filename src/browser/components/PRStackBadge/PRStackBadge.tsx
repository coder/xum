import {
  AlertCircle,
  Check,
  GitBranch,
  GitPullRequest,
  Layers,
  Rocket,
  X,
  type LucideIcon,
} from "lucide-react";

import { BadgeMenu } from "@/browser/components/BadgeMenu/BadgeMenu";
import { cn } from "@/common/lib/utils";
import type { WorkspaceStackBranch, WorkspaceStackInfo } from "@/common/types/links";

export interface PRStackBadgeProps {
  stack: WorkspaceStackInfo;
  menuDirection?: "up" | "down";
  className?: string;
}

interface BranchStatusDisplay {
  Icon: LucideIcon;
  colorClass: string;
  label: string;
}

function getBranchStatusDisplay(branch: WorkspaceStackBranch): BranchStatusDisplay {
  if (!branch.pr) {
    return { Icon: GitBranch, colorClass: "text-muted", label: "No pull request" };
  }
  if (branch.pr.state === "MERGED") {
    return { Icon: Check, colorClass: "text-purple-500", label: "Merged" };
  }
  if (branch.pr.state === "CLOSED") {
    return { Icon: X, colorClass: "text-danger-soft", label: "Closed" };
  }
  if (branch.pr.isDraft) {
    return { Icon: GitPullRequest, colorClass: "text-muted", label: "Draft" };
  }
  if (branch.pr.state === "QUEUED") {
    return { Icon: Rocket, colorClass: "text-warning", label: "Queued" };
  }
  if (branch.needsRebase) {
    return { Icon: AlertCircle, colorClass: "text-warning", label: "Needs rebase" };
  }
  return { Icon: GitPullRequest, colorClass: "text-success-text", label: "Open" };
}

function StackBranchRow(props: { branch: WorkspaceStackBranch; onNavigate: () => void }) {
  const display = getBranchStatusDisplay(props.branch);
  const content = (
    <>
      <span className={cn("mt-0.5 shrink-0", display.colorClass)} aria-label={display.label}>
        <display.Icon className="h-3.5 w-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium">
          {props.branch.pr?.title ?? props.branch.branch}
        </span>
        <span className="text-muted block truncate text-[10px]">
          {props.branch.pr ? `#${props.branch.pr.number} · ` : ""}
          {props.branch.branch}
        </span>
      </span>
    </>
  );
  const className = cn(
    "flex min-w-0 items-start gap-2 px-3 py-2 text-left",
    props.branch.isCurrent && "bg-hover",
    props.branch.pr?.url && "hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
  );

  if (props.branch.pr?.url) {
    return (
      <a
        href={props.branch.pr.url}
        target="_blank"
        rel="noopener noreferrer"
        role="menuitem"
        data-testid="stack-branch-row"
        data-branch={props.branch.branch}
        aria-current={props.branch.isCurrent ? "true" : undefined}
        className={className}
        onClick={props.onNavigate}
      >
        {content}
      </a>
    );
  }

  return (
    <div
      role="menuitem"
      aria-disabled="true"
      data-testid="stack-branch-row"
      data-branch={props.branch.branch}
      aria-current={props.branch.isCurrent ? "true" : undefined}
      className={cn(className, "text-muted")}
    >
      {content}
    </div>
  );
}

export function PRStackBadge(props: PRStackBadgeProps) {
  return (
    <BadgeMenu
      label={`View stack with ${props.stack.branches.length} branches`}
      menuLabel="Pull request stack"
      menuDirection={props.menuDirection}
      className={props.className}
      trigger={
        <>
          <Layers className="h-3 w-3" />
          <span className="counter-nums">{props.stack.branches.length}</span>
        </>
      }
    >
      {(close) => (
        <>
          {[...props.stack.branches].reverse().map((branch) => (
            <StackBranchRow key={branch.branch} branch={branch} onNavigate={close} />
          ))}
          <div
            role="menuitem"
            aria-disabled="true"
            data-testid="stack-trunk-row"
            className="text-muted border-border-light flex items-center gap-2 border-t px-3 py-2 text-xs"
          >
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{props.stack.trunk}</span>
          </div>
        </>
      )}
    </BadgeMenu>
  );
}
