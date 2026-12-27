import {
  ExternalLink,
  GitPullRequest,
  Loader2,
  Check,
  X,
  AlertCircle,
  CircleDot,
  Rocket,
} from "lucide-react";
import type { GitHubPRLinkWithStatus, GitHubPRStatus } from "@/common/types/links";
import { Tooltip, TooltipTrigger, TooltipContent } from "../Tooltip/Tooltip";
import { Button } from "../Button/Button";
import { cn } from "@/common/lib/utils";

interface PRLinkBadgeProps {
  prLink: GitHubPRLinkWithStatus;
  onRefresh?: () => void;
  className?: string;
}

/**
 * Get status color class based on PR merge state.
 * When refreshing with cached status, we keep the existing color rather than fading to muted.
 */
export function getStatusColorClass(prLink: GitHubPRLinkWithStatus): string {
  // When loading without cached status, show muted
  if (prLink.loading && !prLink.status) return "text-muted";
  if (prLink.error) return "text-danger-soft";
  if (!prLink.status) return "text-muted";

  const { state, mergeable, mergeStateStatus, isDraft, hasFailedChecks, hasPendingChecks } =
    prLink.status;

  if (state === "MERGED") return "text-purple-500";
  if (state === "CLOSED") return "text-danger-soft";
  if (isDraft || mergeStateStatus === "DRAFT") return "text-muted";

  if (prLink.status.mergeQueueEntry != null) return "text-warning";

  if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") return "text-danger-soft";

  if (mergeStateStatus === "CLEAN") return "text-success-text";
  if (mergeStateStatus === "BEHIND") return "text-warning";

  // Prefer check rollup when available; fall back to mergeStateStatus.
  if (hasFailedChecks) return "text-danger-soft";
  if (hasPendingChecks) return "text-warning";
  // GitHub marks UNSTABLE for non-passing states (including pending), so only treat it
  // as failing when rollup doesn't already say pending/failed.
  if (mergeStateStatus === "UNSTABLE") return "text-danger-soft";

  if (mergeStateStatus === "BLOCKED" || mergeStateStatus === "HAS_HOOKS") {
    return "text-warning";
  }

  return "text-muted";
}

/**
 * Get status icon based on PR state.
 * When refreshing with cached status, we show the cached status icon (not a spinner).
 */
export function StatusIcon({ prLink }: { prLink: GitHubPRLinkWithStatus }) {
  // Only show spinner when loading without any cached status
  if (prLink.loading && !prLink.status) {
    return <Loader2 className="h-3 w-3 animate-spin" />;
  }
  if (prLink.error) {
    return <AlertCircle className="h-3 w-3" />;
  }
  if (!prLink.status) {
    return <GitPullRequest className="h-3 w-3" />;
  }

  const { state, mergeable, mergeStateStatus, isDraft, hasFailedChecks, hasPendingChecks } =
    prLink.status;

  if (state === "MERGED") {
    return <Check className="h-3 w-3" />;
  }
  if (state === "CLOSED") {
    return <X className="h-3 w-3" />;
  }

  if (isDraft || mergeStateStatus === "DRAFT") {
    return <GitPullRequest className="h-3 w-3" />;
  }

  if (prLink.status.mergeQueueEntry != null) {
    return <Rocket className="h-3 w-3" />;
  }

  if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") {
    return <X className="h-3 w-3" />;
  }

  if (mergeStateStatus === "CLEAN") {
    return <Check className="h-3 w-3" />;
  }

  // Prefer check rollup when available; fall back to mergeStateStatus.
  if (hasFailedChecks) {
    return <X className="h-3 w-3" />;
  }
  if (hasPendingChecks || mergeStateStatus === "BLOCKED") {
    return <CircleDot className="h-3 w-3" />;
  }
  // GitHub marks UNSTABLE for non-passing states (including pending), so only treat it
  // as failing when rollup doesn't already say pending/failed.
  if (mergeStateStatus === "UNSTABLE") {
    return <X className="h-3 w-3" />;
  }

  return <GitPullRequest className="h-3 w-3" />;
}

type MergeStateLabels = Partial<Record<GitHubPRStatus["mergeStateStatus"], string>>;

/** Merge states that say more than the checks do. */
const DECISIVE_MERGE_STATES: MergeStateLabels = {
  DIRTY: "Has merge conflicts",
  BEHIND: "Behind base branch",
  CLEAN: "Ready to merge",
};

const OTHER_MERGE_STATES: MergeStateLabels = {
  // GitHub marks UNSTABLE for non-passing states (including pending), so the checks go first.
  UNSTABLE: "Checks failing",
  BLOCKED: "Merge blocked",
  HAS_HOOKS: "Merge blocked",
};

function getChecksLabel(status: GitHubPRStatus): string | undefined {
  if (status.hasFailedChecks) return "Checks failing";
  return status.hasPendingChecks ? "Checks pending" : undefined;
}

function getOpenLabel(status: GitHubPRStatus): string {
  if (status.mergeable === "CONFLICTING") return "Has merge conflicts";
  return (
    DECISIVE_MERGE_STATES[status.mergeStateStatus] ??
    getChecksLabel(status) ??
    OTHER_MERGE_STATES[status.mergeStateStatus] ??
    "Open"
  );
}

function getMergeQueueLabel(position: number | null): string {
  return position != null ? `In merge queue (position ${position + 1})` : "In merge queue";
}

/** The pull request's state in words; null before its first status. */
export function getStatusLabel(prLink: GitHubPRLinkWithStatus): string | null {
  if (prLink.error) return `Error: ${prLink.error}`;
  if (!prLink.status) return null;

  const { state, isDraft, mergeQueueEntry } = prLink.status;
  if (isDraft) return "Draft PR";
  if (mergeQueueEntry != null) return getMergeQueueLabel(mergeQueueEntry.position);
  if (state === "MERGED") return "Merged";
  if (state === "CLOSED") return "Closed";
  return getOpenLabel(prLink.status);
}

/**
 * Format PR tooltip content
 */
export function getTooltipContent(prLink: GitHubPRLinkWithStatus): string {
  // When refreshing with cached status, don't show "Loading..." - show the cached status
  if (prLink.loading && !prLink.status) return "Loading PR status...";
  const label = getStatusLabel(prLink);
  if (prLink.error && label) return label;
  if (!prLink.status) return `PR #${prLink.number}`;

  const { title, headRefName, baseRefName } = prLink.status;
  return [title || `PR #${prLink.number}`, label, `${headRefName} → ${baseRefName}`].join("\n");
}

export function PRLinkBadge({ prLink, className }: PRLinkBadgeProps) {
  const colorClass = getStatusColorClass(prLink);
  // Show pulse effect when refreshing with cached status (optimistic UI)
  const isRefreshing = prLink.loading && prLink.status != null;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            // shrink-0 because the mobile touch-target rule puts an explicit `min-width` on links,
            // replacing the flex min-content floor and letting the label spill over its neighbour.
            "h-6 shrink-0 gap-1 px-2 text-xs font-medium",
            colorClass,
            isRefreshing && "animate-pulse",
            className
          )}
          asChild
        >
          <a href={prLink.url} target="_blank" rel="noopener noreferrer">
            <StatusIcon prLink={prLink} />
            <span>PR #{prLink.number}</span>
            <ExternalLink className="h-3 w-3 opacity-50" />
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent align="center" className="whitespace-pre-line">
        {getTooltipContent(prLink)}
      </TooltipContent>
    </Tooltip>
  );
}
