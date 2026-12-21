/**
 * The creator tree: each workspace under the workspace that created it
 * (CREATOR_WORKSPACE_ID_DESCRIPTION). Sidebar nesting, task depth (maxTaskNestingDepth), the
 * archive cascade, cost rollup and the messaging tree all read this one tree, so a workspace that
 * task(kind: "workspace") created counts in each of them exactly as a sub-agent does.
 *
 * The tree is acyclic by construction. A row names its creator with `creatorWorkspaceId`, or, as a
 * legacy sub-agent, with `parentWorkspaceId`. That link counts only when it names another listed
 * row: a creator that is gone, the row itself, and every member of a creator cycle (damaged
 * config) read as top level, so no reader can loop or throw. A row that only points into a cycle
 * still nests under the member it names. A repeated id is read from its first row (#4550), as
 * findWorkspaceEntry reads it.
 */

export interface CreatorTreeRow {
  id?: string | null;
  creatorWorkspaceId?: unknown;
  bornWithoutDelegation?: unknown;
  delegatedCreation?: unknown;
  parentWorkspaceId?: unknown;
}

export interface CreatorTree {
  /** Each workspace's creator; absent for a top-level workspace. */
  readonly creatorById: ReadonlyMap<string, string>;
  /** Each creator's workspaces, in row order. */
  readonly childrenById: ReadonlyMap<string, readonly string[]>;
}

export interface CreatorDescendant {
  id: string;
  creatorId: string;
  /** The direct child of the walk's root whose subtree holds this workspace. */
  subtreeId: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// On disk a CLI source uses the same link as a delegated creator so older builds can still
// protect a shared checkout. Only the latter owns a lifecycle, even after a CLI source is gone.
export function isSourceOnly(row: CreatorTreeRow): boolean {
  return (
    row.bornWithoutDelegation === true &&
    row.parentWorkspaceId == null &&
    row.delegatedCreation == null
  );
}

/** The creator a row names, listed or not: its creator, else a legacy sub-agent's parent. */
export function creatorClaimOf(row: CreatorTreeRow): string | undefined {
  if (isSourceOnly(row)) return undefined;
  return nonEmptyString(row.creatorWorkspaceId) ?? nonEmptyString(row.parentWorkspaceId);
}

/**
 * IDs on a creator cycle. Each row names at most one creator, so a walk that reaches a row still
 * on its own path has closed a cycle.
 */
function creatorCycleMembers(claims: ReadonlyMap<string, string | undefined>): Set<string> {
  const onCycle = new Set<string>();
  const walked = new Set<string>();
  for (const start of claims.keys()) {
    const path: string[] = [];
    let current: string | undefined = start;
    while (current != null && claims.has(current) && !walked.has(current)) {
      walked.add(current);
      path.push(current);
      current = claims.get(current);
    }
    const cycleStart = current != null ? path.indexOf(current) : -1;
    for (const id of cycleStart >= 0 ? path.slice(cycleStart) : []) onCycle.add(id);
  }
  return onCycle;
}

/** Each listed ID's claim, read from its first row. */
function claimsOf(rows: Iterable<CreatorTreeRow>): Map<string, string | undefined> {
  const claims = new Map<string, string | undefined>();
  for (const row of rows) {
    const id = nonEmptyString(row.id);
    if (id == null || claims.has(id)) continue;
    claims.set(id, creatorClaimOf(row));
  }
  return claims;
}

export function buildCreatorTree(rows: Iterable<CreatorTreeRow>): CreatorTree {
  const claims = claimsOf(rows);
  const onCycle = creatorCycleMembers(claims);
  const creatorById = new Map<string, string>();
  const childrenById = new Map<string, string[]>();
  for (const [id, creatorId] of claims) {
    if (creatorId == null || !claims.has(creatorId) || onCycle.has(id)) continue;
    creatorById.set(id, creatorId);
    const children = childrenById.get(creatorId) ?? [];
    children.push(id);
    childrenById.set(creatorId, children);
  }
  return { creatorById, childrenById };
}

/** Creator hops above the workspace: 0 at top level. */
export function creatorDepthOf(tree: CreatorTree, workspaceId: string): number {
  let depth = 0;
  for (let id = tree.creatorById.get(workspaceId); id != null; id = tree.creatorById.get(id)) {
    depth += 1;
  }
  return depth;
}

/** The top-level workspace of the workspace's tree (itself at top level). */
export function creatorRootOf(tree: CreatorTree, workspaceId: string): string {
  let root = workspaceId;
  for (let id = tree.creatorById.get(root); id != null; id = tree.creatorById.get(id)) root = id;
  return root;
}

export function isCreatorDescendant(
  tree: CreatorTree,
  ancestorId: string,
  workspaceId: string
): boolean {
  for (let id = tree.creatorById.get(workspaceId); id != null; id = tree.creatorById.get(id)) {
    if (id === ancestorId) return true;
  }
  return false;
}

/** Every workspace below `rootId`, breadth first, each after its creator. */
export function listCreatorDescendants(tree: CreatorTree, rootId: string): CreatorDescendant[] {
  const descendants: CreatorDescendant[] = [];
  const queue: Array<{ id: string; subtreeId?: string }> = [{ id: rootId }];
  for (let creator = queue.shift(); creator != null; creator = queue.shift()) {
    for (const id of tree.childrenById.get(creator.id) ?? []) {
      const subtreeId = creator.subtreeId ?? id;
      descendants.push({ id, creatorId: creator.id, subtreeId });
      queue.push({ id, subtreeId });
    }
  }
  return descendants;
}
