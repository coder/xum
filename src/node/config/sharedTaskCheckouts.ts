import type { ProjectConfig, Workspace } from "@/common/types/project";
import { isWorkspaceArchived } from "@/common/utils/archive";

/**
 * Shared tasks borrow their nearest non-shared ancestor's checkout, so their path follows the
 * owner's current path. A task(kind: "workspace") target with isolation "none" has no parent and
 * borrows from its creator. taskTrunkBranch keeps its spawn-time value because a workspace rename does
 * not always rename the branch (SSH moves only the directory). Returns whether any path changed so
 * load can persist the repair for older builds.
 */
export function deriveSharedTaskCheckouts(projects: Map<string, ProjectConfig>): boolean {
  const workspacesById = new Map<string, Workspace>();
  for (const projectConfig of projects.values()) {
    for (const workspace of projectConfig.workspaces) {
      if (workspace.id) {
        workspacesById.set(workspace.id, workspace);
      }
    }
  }

  let changed = false;
  for (const projectConfig of projects.values()) {
    for (const workspace of projectConfig.workspaces) {
      if (workspace.taskIsolation !== "none" || checkoutLenderId(workspace) == null) {
        continue;
      }
      const ownerPath = findCheckoutOwner(workspace, workspacesById)?.path;
      // Paths are not schema-validated; ignore invalid persisted owner values.
      if (typeof ownerPath !== "string" || ownerPath.length === 0 || ownerPath === workspace.path) {
        continue;
      }
      workspace.path = ownerPath;
      changed = true;
    }
  }
  return changed;
}

function findCheckoutOwner(
  workspace: Workspace,
  workspacesById: Map<string, Workspace>
): Workspace | undefined {
  const visited = new Set<Workspace>([workspace]);
  let current = workspace;
  while (current.taskIsolation === "none") {
    const parentId = checkoutLenderId(current);
    const parent = parentId ? workspacesById.get(parentId) : undefined;
    if (!parent || visited.has(parent)) {
      return undefined;
    }
    visited.add(parent);
    current = parent;
  }
  return current;
}

function checkoutLenderId(workspace: Workspace): string | undefined {
  return workspace.parentWorkspaceId ?? workspace.creatorWorkspaceId;
}

/**
 * The task(kind: "workspace") targets that work in this workspace's checkout (isolation "none"
 * without a parent), archived ones excluded. A target borrows from every workspace on its creator
 * chain up to the checkout's owner, never by path: workspaces on two SSH hosts can share a remote
 * path. A shared creator on that chain lends too, since removing it would cut the target's link to
 * the owner (deriveSharedTaskCheckouts could no longer follow the owner's renames). Sub-agents and
 * side chats are left out, since their parent's removal and archive cover them (the descendant
 * refusal and cascade, and the side-chat discard).
 */
export function listCheckoutBorrowers(
  projects: Map<string, ProjectConfig>,
  workspaceId: string
): Workspace[] {
  const workspaces = [...projects.values()].flatMap((project) => project.workspaces);
  const workspacesById = new Map(
    workspaces.flatMap((workspace) => (workspace.id ? [[workspace.id, workspace] as const] : []))
  );
  return workspaces.filter(
    (workspace) =>
      isLivingSharedTarget(workspace) &&
      checkoutLenderIds(workspace, workspacesById).has(workspaceId)
  );
}

/** A task(kind: "workspace") target with isolation "none": shared, but not a sub-agent or side chat. */
function isSharedTarget(workspace: Workspace): boolean {
  return (
    workspace.taskIsolation === "none" &&
    workspace.parentWorkspaceId == null &&
    workspace.sideChatParentWorkspaceId == null
  );
}

function isLivingSharedTarget(workspace: Workspace): boolean {
  return (
    isSharedTarget(workspace) && !isWorkspaceArchived(workspace.archivedAt, workspace.unarchivedAt)
  );
}

/**
 * Why a shared target could not work in its checkout now: the workspace that owns the checkout is
 * archived (its archive may have deleted or snapshotted the checkout), or gone (`lender` absent).
 * Undefined for any other workspace, and while the owner is active.
 */
export function unavailableCheckoutLender(
  projects: Map<string, ProjectConfig>,
  workspaceId: string
): { lender?: Workspace } | undefined {
  const workspacesById = new Map(
    [...projects.values()].flatMap((project) =>
      project.workspaces.flatMap((workspace) =>
        workspace.id ? [[workspace.id, workspace] as const] : []
      )
    )
  );
  const target = workspacesById.get(workspaceId);
  if (target == null || !isSharedTarget(target)) return undefined;
  const owner = findCheckoutOwner(target, workspacesById);
  if (owner == null) return {};
  return isWorkspaceArchived(owner.archivedAt, owner.unarchivedAt) ? { lender: owner } : undefined;
}

/** Every workspace a shared workspace's checkout comes through, up to and including its owner. */
function checkoutLenderIds(
  workspace: Workspace,
  workspacesById: Map<string, Workspace>
): Set<string> {
  const lenderIds = new Set<string>();
  let current = workspace;
  while (current.taskIsolation === "none") {
    const lenderId = checkoutLenderId(current);
    const lender = lenderId ? workspacesById.get(lenderId) : undefined;
    if (lender?.id == null || lenderIds.has(lender.id)) break;
    lenderIds.add(lender.id);
    current = lender;
  }
  return lenderIds;
}
