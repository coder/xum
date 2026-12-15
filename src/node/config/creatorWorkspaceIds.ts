import type { ProjectConfig, Workspace } from "@/common/types/project";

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
  const rows = [...projects.values()].flatMap((project) => project.workspaces);
  const workspaceIds = workspaceIdsOf(rows);
  let changed = false;
  for (const row of rows) {
    if (backfillRow(row, workspaceIds)) changed = true;
  }
  return changed;
}

/** The IDs of every row, for "does this creator still exist". */
export function workspaceIdsOf(rows: readonly Workspace[]): Set<string> {
  return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
}

/** Whether `creatorId` may be stored on `row`: an existing workspace other than the row itself. */
export function isNameableCreator(
  row: Workspace,
  creatorId: string | undefined,
  workspaceIds: ReadonlySet<string>
): creatorId is string {
  return creatorId != null && creatorId !== row.id && workspaceIds.has(creatorId);
}

function backfillRow(row: Workspace, workspaceIds: ReadonlySet<string>): boolean {
  const stored: unknown = row.creatorWorkspaceId;
  if (typeof stored === "string" && stored.length > 0) return false;
  const droppedMalformed = Object.hasOwn(row, "creatorWorkspaceId");
  delete row.creatorWorkspaceId;
  const creatorId = row.parentWorkspaceId ?? row.delegatedCreation?.ownerWorkspaceId;
  if (!isNameableCreator(row, creatorId, workspaceIds)) return droppedMalformed;
  row.creatorWorkspaceId = creatorId;
  return true;
}
