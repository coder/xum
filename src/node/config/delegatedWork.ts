import type { Workspace } from "@/common/types/project";
import { buildCreatorTree, creatorClaimOf } from "@/common/utils/creatorTree";

interface DelegatedWorkConfig {
  projects: ReadonlyMap<string, { workspaces: Workspace[] }>;
}

/** A row that runs another agent's work by its own fields: a sub-agent, or a stamped row. */
function runsDelegatedWorkItself(row: Workspace): boolean {
  return Boolean(row.parentWorkspaceId) || row.createdByDelegatedWork === true;
}

/**
 * Whether a workspace runs another agent's work by its row (ToolConfiguration.delegatedWork): it
 * is a sub-agent, carries createdByDelegatedWork, or one of its creators in the creator tree
 * does. The stamp keeps the answer once a sub-agent's removal or a damaged link cuts the chain.
 */
export function isDelegatedWorkspace(config: DelegatedWorkConfig, workspaceId: string): boolean {
  const rows = [...config.projects.values()].flatMap((project) => project.workspaces);
  const delegated = new Set(rows.filter(runsDelegatedWorkItself).map((row) => row.id));
  const tree = buildCreatorTree(rows);
  for (let id: string | undefined = workspaceId; id != null; id = tree.creatorById.get(id)) {
    if (delegated.has(id)) return true;
  }
  return false;
}

/**
 * The birth stamp of a delegated target, written in the config write that registers it: set when
 * its owner runs delegated work, so the answer no longer depends on the owner's row.
 */
export function delegatedWorkStampOf(
  config: DelegatedWorkConfig,
  ownerWorkspaceId: string
): { createdByDelegatedWork?: true } {
  return isDelegatedWorkspace(config, ownerWorkspaceId) ? { createdByDelegatedWork: true } : {};
}

/**
 * Removal of `removedId`: when it runs delegated work, every workspace that names it as its
 * creator is stamped createdByDelegatedWork. Removal moves those workspaces up
 * (relinkCreatedWorkspaces), possibly to a creator that runs no delegated work, so without the
 * stamp a turn or wake there could arm a durable watcher. Call it in the removal's own config
 * write, before the row goes. Mutates the rows in place.
 */
export function keepDelegatedWorkOfCreatedWorkspaces(
  config: DelegatedWorkConfig,
  removedId: string
): void {
  if (!isDelegatedWorkspace(config, removedId)) return;
  for (const row of [...config.projects.values()].flatMap((project) => project.workspaces)) {
    if (row.id !== removedId && creatorClaimOf(row) === removedId)
      row.createdByDelegatedWork = true;
  }
}

/**
 * Load and save repair of the stamp. It is monotone, so any value other than `true` (hand edit,
 * corruption) reads as `true`: a damaged stamp can only refuse a durable watcher, never allow one.
 */
export function normalizeDelegatedWorkStamp(workspace: Workspace): Workspace {
  if (!Object.hasOwn(workspace, "createdByDelegatedWork")) return workspace;
  const stamp: unknown = workspace.createdByDelegatedWork;
  return stamp === true ? workspace : { ...workspace, createdByDelegatedWork: true };
}
