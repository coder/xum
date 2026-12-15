import type { Workspace } from "@/common/types/project";
import { MessagingIsolationSchema, type MessagingIsolation } from "@/common/schemas/project";
import {
  buildCreatorTree,
  creatorClaimOf,
  listCreatorDescendants,
} from "@/common/utils/creatorTree";

interface IsolationConfig {
  projects: ReadonlyMap<string, { workspaces: Workspace[] }>;
}

/**
 * Each isolated workspace and why: it or one of its creators in the creator tree (creatorTree.ts)
 * is workflow-owned or a best-of candidate, or it kept that isolation when such a creator was
 * removed (keepIsolationOfCreatedWorkspaces). task_send_message refuses such a sender and such a
 * target unless the target is the sender's own descendant, whom a creator may always guide
 * (TaskService.refusePeerSendByIsolation): workflow tasks hand results to the workflow journal,
 * and candidates stay independent of the parent that picks among them. The walk follows creators,
 * not parentWorkspaceId, so a workspace that task(kind: "workspace") created below such a task is
 * isolated with it, as a sub-agent of it is. Workflow ownership wins where both apply. So the
 * prompt of an isolated sub-agent names no creator to message, and discovery offers it nothing.
 */
export function buildMessagingIsolation(
  config: IsolationConfig,
  legacyBestOfGroup: (workspaceId: string) => unknown
): ReadonlyMap<string, MessagingIsolation> {
  const rowById = firstRowById(config);
  const tree = buildCreatorTree(rowById.values());
  const isolation = new Map<string, MessagingIsolation>();
  const place = (id: string, inherited: MessagingIsolation | undefined) => {
    const kind = strongerIsolation(
      inherited,
      ownMessagingIsolation(rowById.get(id), legacyBestOfGroup(id))
    );
    if (kind != null) isolation.set(id, kind);
  };
  for (const topId of rowById.keys()) {
    if (tree.creatorById.has(topId)) continue;
    place(topId, undefined);
    // Breadth first, each after its creator, so a creator's isolation is known before its own.
    for (const { id, creatorId } of listCreatorDescendants(tree, topId)) {
      place(id, isolation.get(creatorId));
    }
  }
  return isolation;
}

/**
 * Removal of `removedId`: every workspace that names it as its creator keeps the isolation it
 * inherited from it. Removal moves those workspaces up (relinkCreatedWorkspaces) to a creator that
 * may carry no workflowTask or bestOf, and the removed row was the only one that did. Call it in
 * the removal's own config write, before the row goes, so no read sees a moved workspace without
 * its isolation. Mutates the rows in place.
 */
export function keepIsolationOfCreatedWorkspaces(
  config: IsolationConfig,
  removedId: string,
  legacyBestOfGroup: (workspaceId: string) => unknown
): void {
  const inherited = buildMessagingIsolation(config, legacyBestOfGroup).get(removedId);
  if (inherited == null) return;
  for (const row of [...config.projects.values()].flatMap((project) => project.workspaces)) {
    if (row.id === removedId || creatorClaimOf(row) !== removedId) continue;
    row.inheritedMessagingIsolation = strongerIsolation(inherited, row.inheritedMessagingIsolation);
  }
}

/** The first row of each id, as the creator tree and findWorkspaceEntry read it (#4550). */
function firstRowById(config: IsolationConfig): Map<string, Workspace> {
  const rowById = new Map<string, Workspace>();
  for (const workspace of [...config.projects.values()].flatMap((project) => project.workspaces)) {
    if (workspace.id && !rowById.has(workspace.id)) rowById.set(workspace.id, workspace);
  }
  return rowById;
}

/** The isolation a row's own fields ask for. */
function ownMessagingIsolation(
  row: Workspace | undefined,
  legacyBestOfGroup: unknown
): MessagingIsolation | undefined {
  if (row?.workflowTask != null) return "workflow";
  const kept = row?.inheritedMessagingIsolation;
  return (row?.bestOf ?? legacyBestOfGroup) != null ? strongerIsolation(kept, "best-of") : kept;
}

/** Workflow ownership wins over best-of. */
function strongerIsolation(
  a: MessagingIsolation | undefined,
  b: MessagingIsolation | undefined
): MessagingIsolation | undefined {
  return a === "workflow" || b === "workflow" ? "workflow" : (a ?? b);
}

/**
 * Load and save repair of the kept isolation. A value the schema does not allow (hand edit,
 * corruption) reads as "workflow", and would otherwise fail output validation of the project list.
 * The field is monotone, like remotePlanMigrated: only removal writes it, so a damaged value keeps
 * the workspace isolated. That can only refuse peer messages, never lift a refusal.
 */
export function normalizeInheritedMessagingIsolation(workspace: Workspace): Workspace {
  const kept: unknown = workspace.inheritedMessagingIsolation;
  if (kept === undefined || MessagingIsolationSchema.safeParse(kept).success) return workspace;
  return { ...workspace, inheritedMessagingIsolation: "workflow" };
}
