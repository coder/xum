import type { ProjectConfig, Workspace } from "@/common/types/project";
import { buildCreatorTree, creatorClaimOf } from "@/common/utils/creatorTree";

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

/**
 * Removal of `removedId`, in the write that drops its row: each row that names it as creator moves
 * to its creator in the tree, or to top level when it has none. Readers then keep finding every
 * workspace's nearest creator that still exists: its usage and timing roll up there on removal
 * (rollupCreatorOf), and it nests, counts toward depth and cascades there, so no removal order
 * strands a workspace's cost. Removal is refused while the workspace has sub-agents, so this
 * moves the workspaces task(kind: "workspace") created. Only the link changes:
 * `parentWorkspaceId` and every task field stay. A row with a parent keeps the gone creator when
 * none is left, as dropping the field would name that parent instead. Returns the moved rows' IDs.
 */
export function relinkCreatedWorkspaces(
  projects: Map<string, ProjectConfig>,
  removedId: string
): string[] {
  const rows = [...projects.values()].flatMap((project) => project.workspaces);
  const nextCreatorId = buildCreatorTree(rows).creatorById.get(removedId);
  const moved: string[] = [];
  for (const row of rows) {
    if (!row.id || row.id === removedId || creatorClaimOf(row) !== removedId) continue;
    if (nextCreatorId != null) row.creatorWorkspaceId = nextCreatorId;
    else if (row.parentWorkspaceId == null) delete row.creatorWorkspaceId;
    moved.push(row.id);
  }
  return moved;
}
