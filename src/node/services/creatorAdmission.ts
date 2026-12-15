import { isWorkspaceArchived } from "@/common/utils/archive";
import { creatorClaimOf } from "@/common/utils/creatorTree";
import { judgeLifecycleMarkerOwner } from "@/node/services/lifecycleMarkerOwners";
import { findWorkspaceEntry } from "@/node/services/taskUtils";

/**
 * #4914: an upgraded parent whose config row is still id-less resolves only through its session
 * metadata (Config.findWorkspace). Its stable identity (config project key + workspace path) lets
 * a task-creation commit find that row again, so a removal of it refuses the child as well.
 */
export interface LegacyParentRow {
  projectPath: string;
  workspacePath: string;
}

/**
 * #4782: a child committed under a parent that another backend is removing (or has removed) would
 * outlive it as an orphaned row. Checked inside every task-creation config write, and inside the
 * registration write of a workspace that task(kind: "workspace") creates (`role: "creator"`),
 * since the archive cascade covers it too (#8700); the removal
 * checks for descendants after its marker claim (WorkspaceService.removeUnlocked), so either the
 * child's write sees the marker or the removal sees the child. `requireRow` refuses a parent row
 * that disappeared since preparation found it by id; `legacyRow` finds (and requires) an id-less
 * row that preparation resolved through session metadata, unless its id was persisted meanwhile.
 */
export function assertParentAdmitsChild(
  config: Parameters<typeof findWorkspaceEntry>[0],
  parentWorkspaceId: string,
  options: { requireRow: boolean; legacyRow?: LegacyParentRow; role?: "parent" | "creator" }
): void {
  const subject = `Task.create: ${options.role ?? "parent"} workspace ${parentWorkspaceId}`;
  const legacyRow = options.legacyRow;
  const parent =
    findWorkspaceEntry(config, parentWorkspaceId)?.workspace ??
    (legacyRow == null
      ? undefined
      : config.projects
          .get(legacyRow.projectPath)
          ?.workspaces.find((row) => !row.id && row.path === legacyRow.workspacePath));
  if (parent == null) {
    if (options.requireRow || legacyRow != null) {
      throw new Error(`${subject} was removed`);
    }
    return;
  }
  if (parent.pendingRemoval != null) {
    throw new Error(`${subject} is being removed (by Xum process ${parent.pendingRemoval.pid})`);
  }
  // #4928: another backend's archive checked for (active) sub-agents before its archivedAt commit
  // and cannot see this creation, so the creation sees that archive instead. Its pendingArchive
  // marker is written before it lists the sub-agents it cascades over, and this check runs inside
  // the same cross-process config lock: either this write sees the marker (or the archived row),
  // or the archive's listing sees this child. The marker of an ancestor fences this parent too,
  // since that archive cascades over it: the walk follows the creator chain the cascade reads, a
  // workspace that task(kind: "workspace") created included. The walk follows ids only: an
  // archive never marks an id-less (#4914) row (WorkspaceService.claimPendingArchive refuses to
  // archive one), and every row between the parent and a marked ancestor is one it created, which
  // creation always writes with an id. A marker whose owner process died does not refuse.
  if (isWorkspaceArchived(parent.archivedAt, parent.unarchivedAt)) {
    throw new Error(`${subject} is archived`);
  }
  const visited = new Set<string>();
  let row: typeof parent | undefined = parent;
  while (row != null) {
    const marker = row.pendingArchive;
    if (marker != null && !judgeLifecycleMarkerOwner(marker).dead) {
      throw new Error(`${subject} is being archived (by Xum process ${marker.pid})`);
    }
    const nextId: string | undefined = creatorClaimOf(row);
    if (nextId == null || visited.has(nextId)) break;
    visited.add(nextId);
    row = findWorkspaceEntry(config, nextId)?.workspace;
  }
}
