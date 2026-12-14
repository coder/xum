import type { ProjectConfig } from "@/common/types/project";

/**
 * Load-time backfill of `creatorWorkspaceId` for rows written before the field existed. A legacy
 * row names its creator from what it already records: a sub-agent's `parentWorkspaceId`, else a
 * delegated target's creation mark (which the public create API cannot write). A task(kind:
 * workspace) target whose mark is gone names its creator only through its owner's handle record,
 * which WorkspaceTurnManager.backfillDelegatedTargetCreators reads at startup.
 *
 * Only a creator whose row exists is named, and never the row itself. A row that has the field
 * keeps it, so a second run changes nothing. A malformed value (hand edit, corruption) is dropped
 * first, so one bad row cannot fail validation of the project list. No other field is touched:
 * `parentWorkspaceId` and every `task*` field stay for older builds. Returns whether any row
 * changed, so load persists the backfill.
 */
export function backfillCreatorWorkspaceIds(projects: Map<string, ProjectConfig>): boolean {
  const workspaceIds = new Set<string>();
  for (const project of projects.values()) {
    for (const workspace of project.workspaces) {
      if (workspace.id) workspaceIds.add(workspace.id);
    }
  }

  let changed = false;
  for (const project of projects.values()) {
    for (const workspace of project.workspaces) {
      const stored: unknown = workspace.creatorWorkspaceId;
      if (typeof stored === "string" && stored.length > 0) continue;
      if (Object.hasOwn(workspace, "creatorWorkspaceId")) {
        delete workspace.creatorWorkspaceId;
        changed = true;
      }
      const creatorId = workspace.parentWorkspaceId ?? workspace.delegatedCreation?.ownerWorkspaceId;
      if (creatorId == null || creatorId === workspace.id || !workspaceIds.has(creatorId)) continue;
      workspace.creatorWorkspaceId = creatorId;
      changed = true;
    }
  }
  return changed;
}
