import { GitPullRequest } from "lucide-react";

import { BadgeMenu } from "@/browser/components/BadgeMenu/BadgeMenu";
import {
  getStatusColorClass,
  getStatusLabel,
  StatusIcon,
} from "@/browser/components/PRLinkBadge/PRLinkBadge";
import { cn } from "@/common/lib/utils";
import type { GitHubPRLinkWithStatus } from "@/common/types/links";

interface PRListBadgeProps {
  prLinks: GitHubPRLinkWithStatus[];
  menuDirection?: "up" | "down";
  className?: string;
}

/** A chat's pull requests when it has more than one. */
export function PRListBadge(props: PRListBadgeProps) {
  return (
    <BadgeMenu
      label={`View ${props.prLinks.length} pull requests`}
      menuLabel="Pull requests"
      menuDirection={props.menuDirection}
      className={props.className}
      trigger={
        <>
          <GitPullRequest className="h-3 w-3" />
          <span className="counter-nums">{props.prLinks.length} PRs</span>
        </>
      }
    >
      {(close) =>
        props.prLinks.map((prLink) => (
          <a
            key={prLink.url}
            href={prLink.url}
            target="_blank"
            rel="noopener noreferrer"
            role="menuitem"
            className="hover:bg-hover focus-visible:bg-hover flex min-w-0 items-start gap-2 px-3 py-2 text-left focus-visible:outline-none"
            onClick={close}
          >
            <span className={cn("mt-0.5 shrink-0", getStatusColorClass(prLink))}>
              <StatusIcon prLink={prLink} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium">
                {prLink.status?.title ?? `PR #${prLink.number}`}
              </span>
              <span className="text-muted block truncate text-[10px]">
                {[`${prLink.repo} #${prLink.number}`, getStatusLabel(prLink)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
          </a>
        ))
      }
    </BadgeMenu>
  );
}
