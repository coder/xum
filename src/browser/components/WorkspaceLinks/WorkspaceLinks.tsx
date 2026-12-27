import { useWorkspacePRs, useWorkspaceStack } from "@/browser/stores/PRStatusStore";
import { PRLinkBadge } from "../PRLinkBadge/PRLinkBadge";
import { PRListBadge } from "../PRListBadge/PRListBadge";
import { PRStackBadge } from "../PRStackBadge/PRStackBadge";

interface WorkspaceLinksProps {
  workspaceId: string;
  /** Applied to each badge so callers can hide them without leaving empty flex items. */
  className?: string;
  menuDirection?: "up" | "down";
}

export function WorkspaceLinks(props: WorkspaceLinksProps) {
  const prLinks = useWorkspacePRs(props.workspaceId);
  const workspaceStack = useWorkspaceStack(props.workspaceId);

  if (prLinks.length === 0 && !workspaceStack) {
    return null;
  }

  return (
    <>
      {prLinks.length === 1 && <PRLinkBadge prLink={prLinks[0]} className={props.className} />}
      {prLinks.length > 1 && (
        <PRListBadge
          prLinks={prLinks}
          className={props.className}
          menuDirection={props.menuDirection}
        />
      )}
      {workspaceStack && (
        <PRStackBadge
          stack={workspaceStack}
          className={props.className}
          menuDirection={props.menuDirection}
        />
      )}
    </>
  );
}
