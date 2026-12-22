import type { WorkspaceSidebarState } from "@/browser/stores/WorkspaceStore";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import type { ProjectConfig } from "@/common/types/project";
import { hasCompletedAgentReport } from "@/common/utils/agentTaskCompletion";
import { assert } from "@/common/utils/assert";
import { buildCreatorTree, creatorClaimOf } from "@/common/utils/creatorTree";
import { comparePinnedOrder, isWorkspacePinned } from "@/common/utils/pin";

interface WorkspaceGroupConfig {
  id: string;
}

/**
 * The lifecycle owner, never a CLI source. The backend names a sub-agent's creator only while its
 * parent row exists, so a sub-agent without the link names its parent here: a parent that is
 * gone then reads as a creator that is not listed.
 */
export function getCreatorWorkspaceId(
  workspace: Pick<FrontendWorkspaceMetadata, "creatorWorkspaceId" | "parentWorkspaceId">
): string | undefined {
  return creatorClaimOf(workspace);
}

/** A CLI run nests like a created workspace without joining the source's archive cascade. */
export function getSidebarParentWorkspaceId(
  workspace: FrontendWorkspaceMetadata
): string | undefined {
  return getCreatorWorkspaceId(workspace) ?? workspace.sourceWorkspaceId;
}

/**
 * The row that stands in for this one while "hide sub-agents" is on. Agents also delegate through
 * created workspaces and CLI runs, which have no parentWorkspaceId, so those hide as well. A chat
 * the user pinned stays: the pin asks for it to be listed.
 */
function getHiddenRowParentId(workspace: FrontendWorkspaceMetadata): string | undefined {
  if (workspace.parentWorkspaceId != null) return workspace.parentWorkspaceId;
  return isWorkspacePinned(workspace) ? undefined : getSidebarParentWorkspaceId(workspace);
}

/**
 * Where each listed workspace sits in the sidebar tree: the ID of the creator it nests under, or
 * undefined at top level. A workspace nests under its creator when that creator is listed and
 * placed. Without one, a sub-agent is dropped (no entry), so hundreds of old sub-agents of
 * archived creators stay hidden; any other workspace renders at top level. A creator cycle counts
 * as no creator.
 */
function placeInCreatorTree(
  workspaces: readonly FrontendWorkspaceMetadata[]
): Map<string, string | undefined> {
  // A repeated id in config (#4550) lists one metadata object twice (buildSortedWorkspacesByProject
  // looks each row's metadata up by id), so either entry names the same creator.
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  // Resolve both kinds of links together so even mixed cycles are safe. Project only IDs:
  // the returned workspaces retain their real ownership and independent actions.
  const listedCreatorIds = buildCreatorTree(
    workspaces.map((workspace) => ({
      id: workspace.id,
      creatorWorkspaceId: getSidebarParentWorkspaceId(workspace),
    }))
  ).creatorById;
  const creatorById = new Map<string, string | undefined>();
  const dropped = new Set<string>();

  // Places the workspace after its creator: under it once the creator is placed, else at top
  // level or, for a sub-agent, dropped. The creator links are acyclic, so the recursion ends at a
  // top-level row or a dropped one; each row is decided once.
  const place = (workspace: FrontendWorkspaceMetadata): void => {
    if (creatorById.has(workspace.id) || dropped.has(workspace.id)) return;
    const creatorId = listedCreatorIds.get(workspace.id);
    const creator = creatorId != null ? byId.get(creatorId) : undefined;
    if (creator != null) place(creator);
    if (creator != null && creatorById.has(creator.id)) {
      creatorById.set(workspace.id, creator.id);
    } else if (workspace.parentWorkspaceId != null) {
      dropped.add(workspace.id);
    } else {
      creatorById.set(workspace.id, undefined);
    }
  };

  for (const workspace of workspaces) {
    place(workspace);
  }
  return creatorById;
}

/**
 * A top-level row whose stored creator is a listed row (a creator cycle, or a creator the sidebar
 * dropped) as a view copy without that link. Callers place the rows they get again (the depth map,
 * the filter that hides sub-agents), and once a hidden member of a cycle is gone, the cycle's
 * other stored links read as a chain. Only this sidebar view's copy changes.
 */
function asTopLevelRow(
  workspace: FrontendWorkspaceMetadata,
  listedIds: ReadonlySet<string>
): FrontendWorkspaceMetadata {
  const creatorId = getSidebarParentWorkspaceId(workspace);
  if (creatorId == null || !listedIds.has(creatorId)) return workspace;
  return { ...workspace, creatorWorkspaceId: undefined, sourceWorkspaceId: undefined };
}

/** Each workspace directly under its creator, input order kept for roots and siblings. */
function flattenWorkspaceTree(
  workspaces: FrontendWorkspaceMetadata[]
): FrontendWorkspaceMetadata[] {
  const creatorById = placeInCreatorTree(workspaces);
  const listedIds = new Set(workspaces.map((workspace) => workspace.id));
  const childrenByCreator = new Map<string, FrontendWorkspaceMetadata[]>();
  const roots: FrontendWorkspaceMetadata[] = [];
  for (const workspace of workspaces) {
    if (!creatorById.has(workspace.id)) continue;
    const creatorId = creatorById.get(workspace.id);
    if (creatorId == null) {
      roots.push(asTopLevelRow(workspace, listedIds));
      continue;
    }
    const children = childrenByCreator.get(creatorId) ?? [];
    children.push(workspace);
    childrenByCreator.set(creatorId, children);
  }

  const result: FrontendWorkspaceMetadata[] = [];
  const stack = roots.slice().reverse();
  while (stack.length > 0) {
    const workspace = stack.pop();
    assert(workspace != null, "flattenWorkspaceTree: stack entries must exist while traversing");
    result.push(workspace);
    const children = childrenByCreator.get(workspace.id) ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return result;
}

export function computeWorkspaceDepthMap(
  workspaces: FrontendWorkspaceMetadata[]
): Record<string, number> {
  const creatorById = placeInCreatorTree(workspaces);
  // Creator hops in the placed tree, which is acyclic. The trees are a few levels deep, so each
  // row walks up on its own; the indent stops growing at 32.
  const depthOf = (workspaceId: string): number => {
    const creatorId = creatorById.get(workspaceId);
    return creatorId == null ? 0 : depthOf(creatorId) + 1;
  };
  return Object.fromEntries(
    workspaces.map((workspace) => [workspace.id, Math.min(depthOf(workspace.id), 32)])
  );
}

export interface WorkspaceDelegatedActivity {
  activeCount: number;
  queuedCount: number;
  workflowActiveCount: number;
  workflowQueuedCount: number;
}

export interface DelegatedActivityOptions {
  hasActiveBashMonitor?: (workspaceId: string) => boolean;
  isWorkspaceLiveActive?: (workspaceId: string) => boolean;
}

/**
 * The sidebar's "working" reading of a workspace's live store state, used as the
 * `isWorkspaceLiveActive` hint above. Shared so the composer tray and the sidebar
 * cannot drift on what counts as live activity.
 */
export function isWorkspaceSidebarStateWorking(
  state: Pick<
    WorkspaceSidebarState,
    | "canInterrupt"
    | "isStarting"
    | "activeWorkflowRunCount"
    | "activeBashMonitorCount"
    | "awaitingUserQuestion"
  >
): boolean {
  return (
    (state.canInterrupt ||
      state.isStarting ||
      state.activeWorkflowRunCount > 0 ||
      // An armed background bash monitor keeps the workspace "working" so collapsed
      // project/parent rows don't look idle while it waits to be woken.
      state.activeBashMonitorCount > 0) &&
    !state.awaitingUserQuestion
  );
}

function createEmptyDelegatedActivity(): WorkspaceDelegatedActivity {
  return {
    activeCount: 0,
    queuedCount: 0,
    workflowActiveCount: 0,
    workflowQueuedCount: 0,
  };
}

function addDelegatedActivity(
  target: WorkspaceDelegatedActivity,
  source: WorkspaceDelegatedActivity
): void {
  target.activeCount += source.activeCount;
  target.queuedCount += source.queuedCount;
  target.workflowActiveCount += source.workflowActiveCount;
  target.workflowQueuedCount += source.workflowQueuedCount;
}

function hasDelegatedActivity(activity: WorkspaceDelegatedActivity): boolean {
  return activity.activeCount > 0 || activity.queuedCount > 0;
}

export function isSidebarSubAgentRunning(
  workspace: FrontendWorkspaceMetadata,
  options: DelegatedActivityOptions = {}
): boolean {
  return (
    workspace.taskExecutionStatus === "starting" ||
    workspace.taskExecutionStatus === "running" ||
    isRunningOrStartingTaskStatus(workspace.taskStatus) ||
    options.hasActiveBashMonitor?.(workspace.id) === true ||
    getIsWorkspaceLiveActive(workspace.id, options)
  );
}

export function isActiveOrStartingTaskStatus(
  status: FrontendWorkspaceMetadata["taskStatus"]
): boolean {
  return status === "starting" || status === "running" || status === "awaiting_report";
}

export function isRunningOrStartingTaskStatus(
  status: FrontendWorkspaceMetadata["taskStatus"]
): boolean {
  return status === "starting" || status === "running";
}

export function isBlockedPreStreamTaskStatus(
  status: FrontendWorkspaceMetadata["taskStatus"]
): boolean {
  return status === "queued" || status === "starting";
}

function getIsWorkspaceLiveActive(workspaceId: string, options: DelegatedActivityOptions): boolean {
  try {
    return options.isWorkspaceLiveActive?.(workspaceId) === true;
  } catch {
    // Sidebar store teardown can race workspace metadata updates. Ignore the
    // live hint rather than making a malformed descendant brick rendering.
    return false;
  }
}

/** Queued task work that has not yet produced a completed report. */
function isWorkspaceDelegatedActivityQueued(workspace: FrontendWorkspaceMetadata): boolean {
  return (
    workspace.taskExecutionStatus === "queued" ||
    (!hasCompletedAgentReport(workspace) && workspace.taskStatus === "queued")
  );
}

export function isWorkspaceDelegatedActivityActive(
  workspace: Pick<
    FrontendWorkspaceMetadata,
    "id" | "taskStatus" | "taskExecutionStatus" | "reportedAt"
  >,
  options: DelegatedActivityOptions = {}
): boolean {
  if (
    workspace.taskExecutionStatus === "starting" ||
    workspace.taskExecutionStatus === "running" ||
    isActiveOrStartingTaskStatus(workspace.taskStatus)
  ) {
    return true;
  }
  // A report ends the agent turn, not its armed background monitors. Keep these
  // children visible while they wait for a wake, without trusting stale stream state.
  if (options.hasActiveBashMonitor?.(workspace.id) === true) {
    return true;
  }
  if (hasCompletedAgentReport(workspace)) {
    return false;
  }

  // Interrupted tasks without a finalized report can still be streaming while
  // task finalization catches up, so let the live fallback decide.
  return getIsWorkspaceLiveActive(workspace.id, options);
}

/** Children under each listed parent; a workspace whose parent is not listed is a root. */
function groupByListedParent(
  workspaceById: ReadonlyMap<string, FrontendWorkspaceMetadata>,
  parentIdOf: (workspace: FrontendWorkspaceMetadata) => string | undefined
) {
  const childrenByParentId = new Map<string, FrontendWorkspaceMetadata[]>();
  const roots: FrontendWorkspaceMetadata[] = [];
  for (const workspace of workspaceById.values()) {
    const parentId = parentIdOf(workspace);
    if (!parentId || !workspaceById.has(parentId)) {
      roots.push(workspace);
      continue;
    }

    const children = childrenByParentId.get(parentId) ?? [];
    children.push(workspace);
    childrenByParentId.set(parentId, children);
  }
  return { roots, childrenByParentId };
}

/**
 * Roll active descendant task state up to parent rows for sidebar attention.
 * The child itself is counted for its ancestors, while each child row only
 * receives counts for its own descendants so rows don't double-count themselves.
 */
export function computeDelegatedActivityByWorkspaceId(
  workspaces: readonly FrontendWorkspaceMetadata[],
  options: DelegatedActivityOptions & { hideSubAgentRows?: boolean } = {}
): Map<string, WorkspaceDelegatedActivity> {
  const workspaceById = new Map<string, FrontendWorkspaceMetadata>();
  for (const workspace of workspaces) {
    assert(
      workspace.id.length > 0,
      "computeDelegatedActivityByWorkspaceId: workspace id is required"
    );
    workspaceById.set(workspace.id, workspace);
  }

  const { roots, childrenByParentId } = groupByListedParent(
    workspaceById,
    options.hideSubAgentRows ? getHiddenRowParentId : (workspace) => workspace.parentWorkspaceId
  );

  const activityByWorkspaceId = new Map<string, WorkspaceDelegatedActivity>();
  const visited = new Set<string>();

  const getIsLiveActive = (workspaceId: string): boolean => {
    try {
      return options.isWorkspaceLiveActive?.(workspaceId) === true;
    } catch {
      // Sidebar store teardown can race workspace metadata updates. Ignore the
      // live hint rather than making a malformed descendant brick rendering.
      return false;
    }
  };

  const traverse = (
    workspace: FrontendWorkspaceMetadata,
    ancestorWorkflowOwned: boolean,
    path: Set<string>
  ): WorkspaceDelegatedActivity => {
    if (path.has(workspace.id)) {
      return createEmptyDelegatedActivity();
    }
    if (visited.has(workspace.id)) {
      return activityByWorkspaceId.get(workspace.id) ?? createEmptyDelegatedActivity();
    }

    path.add(workspace.id);
    const ownWorkflowOwned = ancestorWorkflowOwned || workspace.workflowTask != null;
    const descendantActivity = createEmptyDelegatedActivity();

    for (const child of childrenByParentId.get(workspace.id) ?? []) {
      const childWorkflowOwned = ownWorkflowOwned || child.workflowTask != null;
      if (
        isWorkspaceDelegatedActivityActive(child, {
          ...options,
          isWorkspaceLiveActive: getIsLiveActive,
        })
      ) {
        descendantActivity.activeCount += 1;
        if (childWorkflowOwned) {
          descendantActivity.workflowActiveCount += 1;
        }
      } else if (isWorkspaceDelegatedActivityQueued(child)) {
        descendantActivity.queuedCount += 1;
        if (childWorkflowOwned) {
          descendantActivity.workflowQueuedCount += 1;
        }
      }

      addDelegatedActivity(descendantActivity, traverse(child, childWorkflowOwned, path));
    }

    path.delete(workspace.id);
    visited.add(workspace.id);
    if (hasDelegatedActivity(descendantActivity)) {
      activityByWorkspaceId.set(workspace.id, descendantActivity);
    }
    return descendantActivity;
  };

  for (const root of roots) {
    traverse(root, root.workflowTask != null, new Set());
  }

  return activityByWorkspaceId;
}

/**
 * Drop rows whose ancestry reaches a root in the list (the opt-in "hide
 * sub-agents in sidebar" setting, see getHiddenRowParentId). Orphans keep
 * rendering as promoted roots, and members of malformed parent cycles stay
 * visible so corrupted metadata cannot make workspaces inaccessible.
 */
export function excludeSubAgentRows(
  workspaces: FrontendWorkspaceMetadata[]
): FrontendWorkspaceMetadata[] {
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
  const reachesRootById = new Map<string, boolean>();

  const reachesRoot = (workspace: FrontendWorkspaceMetadata, path: Set<string>): boolean => {
    const cached = reachesRootById.get(workspace.id);
    if (cached !== undefined) {
      return cached;
    }
    if (path.has(workspace.id)) {
      return false;
    }

    path.add(workspace.id);
    const parentId = getHiddenRowParentId(workspace);
    const parent = parentId != null ? byId.get(parentId) : undefined;
    const result = parent == null ? true : reachesRoot(parent, path);
    path.delete(workspace.id);

    reachesRootById.set(workspace.id, result);
    return result;
  };

  const kept = workspaces.filter((workspace) => {
    const parentId = getHiddenRowParentId(workspace);
    if (parentId == null || !byId.has(parentId)) {
      return true;
    }
    return !reachesRoot(workspace, new Set());
  });
  const keptIds = new Set(kept.map((workspace) => workspace.id));
  // A pinned workspace that a hidden row created keeps its place in the tree: it names the nearest
  // creator up the chain that stays (as a row hangs off its nearest visible creator), or none.
  // Only this sidebar view's copy changes.
  return kept.map((workspace) => {
    const creatorId = getSidebarParentWorkspaceId(workspace);
    if (creatorId == null || keptIds.has(creatorId) || !byId.has(creatorId)) return workspace;
    const visibleParentId = nearestKeptCreatorId(workspace, byId, keptIds);
    return workspace.sourceWorkspaceId != null
      ? { ...workspace, sourceWorkspaceId: visibleParentId }
      : { ...workspace, creatorWorkspaceId: visibleParentId };
  });
}

/** The first creator up `workspace`'s chain that is in `keptIds`; none past a cycle or the list. */
function nearestKeptCreatorId(
  workspace: FrontendWorkspaceMetadata,
  byId: ReadonlyMap<string, FrontendWorkspaceMetadata>,
  keptIds: ReadonlySet<string>
): string | undefined {
  const seen = new Set([workspace.id]);
  const creatorOf = (row: FrontendWorkspaceMetadata) => {
    const creatorId = getSidebarParentWorkspaceId(row);
    return creatorId != null ? byId.get(creatorId) : undefined;
  };
  for (let current = creatorOf(workspace); current != null; current = creatorOf(current)) {
    if (seen.has(current.id)) return undefined;
    if (keptIds.has(current.id)) return current.id;
    seen.add(current.id);
  }
  return undefined;
}

/**
 * Descendant census a parent row shows while its sub-agent rows are hidden,
 * mirroring the transcript's sub-agent decoration: workflow workers are
 * counted separately from user-owned sub-agents.
 */
export interface WorkspaceSubAgentsSummary {
  /** All user-owned (non-workflow) descendants, active or not. */
  subAgentCount: number;
  /** Running user-owned descendants. */
  runningSubAgentCount: number;
  /** Queued user-owned descendants. */
  queuedSubAgentCount: number;
  /** Distinct workflow runs with at least one running descendant worker. */
  runningWorkflowRunCount: number;
  /** Distinct workflow runs whose descendant workers are all queued. */
  queuedWorkflowRunCount: number;
  /** Running workflow-owned descendant workers across runs. */
  runningWorkflowAgentCount: number;
  /** Queued workflow-owned descendant workers across runs. */
  queuedWorkflowAgentCount: number;
  /**
   * IDs of the runs behind the run counts, so a parent's own active runs
   * that currently have no live worker can be reconciled instead of hidden
   * behind a concurrent run's workers.
   */
  workflowRunIds: ReadonlySet<string>;
  /** Name of the first running workflow run, or first queued run when none run. */
  workflowName?: string;
  /** Title of the first running workflow worker, the run's current step. */
  runningWorkflowStepTitle?: string;
}

interface SubAgentsSummaryOptions extends DelegatedActivityOptions {
  /**
   * Active workflow run IDs owned by a workspace, from live sidebar state.
   * Lets the rollup keep a hidden descendant's run visible while it is
   * between sequential steps and has no countable workers.
   */
  getActiveWorkflowRunIds?: (workspaceId: string) => readonly string[];
  /**
   * Workflow name for a run, from state retained beyond worker lifetimes.
   * Workers are deleted after reporting, so a run between sequential steps
   * has no descendant carrying its name.
   */
  getWorkflowRunName?: (runId: string) => string | undefined;
}

/** Roll a hidden-descendant census up to each ancestor workspace. */
export function computeSubAgentsSummaryByWorkspaceId(
  workspaces: readonly FrontendWorkspaceMetadata[],
  options: SubAgentsSummaryOptions = {}
): Map<string, WorkspaceSubAgentsSummary> {
  const workspaceById = new Map<string, FrontendWorkspaceMetadata>();
  for (const workspace of workspaces) {
    workspaceById.set(workspace.id, workspace);
  }

  const { roots, childrenByParentId } = groupByListedParent(workspaceById, getHiddenRowParentId);

  interface WorkflowRunRollup {
    hasRunning: boolean;
    name?: string;
    runningStepTitle?: string;
  }

  interface MutableSummary {
    subAgentCount: number;
    runningSubAgentCount: number;
    queuedSubAgentCount: number;
    runningWorkflowAgentCount: number;
    queuedWorkflowAgentCount: number;
    workflowRunsById: Map<string, WorkflowRunRollup>;
  }

  const result = new Map<string, WorkspaceSubAgentsSummary>();

  // Each workspace has at most one parent, so traversal from roots reaches
  // every node at most once; nodes inside parent cycles are never roots and
  // stay unreachable, so no cycle guard is needed.
  const traverse = (
    workspace: FrontendWorkspaceMetadata,
    ancestorWorkflowRunId: string | undefined
  ): MutableSummary => {
    const summary: MutableSummary = {
      subAgentCount: 0,
      runningSubAgentCount: 0,
      queuedSubAgentCount: 0,
      runningWorkflowAgentCount: 0,
      queuedWorkflowAgentCount: 0,
      workflowRunsById: new Map(),
    };

    const mergeWorkflowRun = (runId: string, rollup: WorkflowRunRollup): void => {
      const run = summary.workflowRunsById.get(runId) ?? { hasRunning: false };
      run.hasRunning ||= rollup.hasRunning;
      run.name ??= rollup.name;
      run.runningStepTitle ??= rollup.runningStepTitle;
      summary.workflowRunsById.set(runId, run);
    };

    for (const child of childrenByParentId.get(workspace.id) ?? []) {
      // Descendants of a workflow worker stay workflow-owned, matching the
      // delegated-activity rollup.
      const childWorkflowRunId = child.workflowTask?.runId ?? ancestorWorkflowRunId;
      const isRunning = isWorkspaceDelegatedActivityActive(child, options);
      const isQueued = !isRunning && isWorkspaceDelegatedActivityQueued(child);

      if (childWorkflowRunId == null) {
        summary.subAgentCount += 1;
        if (isRunning) {
          summary.runningSubAgentCount += 1;
        } else if (isQueued) {
          summary.queuedSubAgentCount += 1;
        }
      } else if (isRunning || isQueued) {
        if (isRunning) {
          summary.runningWorkflowAgentCount += 1;
        } else {
          summary.queuedWorkflowAgentCount += 1;
        }
        mergeWorkflowRun(childWorkflowRunId, {
          hasRunning: isRunning,
          name: child.workflowTask?.workflowName,
          runningStepTitle: isRunning ? (child.title ?? child.name) : undefined,
        });
      }

      const childSummary = traverse(child, childWorkflowRunId);
      summary.subAgentCount += childSummary.subAgentCount;
      summary.runningSubAgentCount += childSummary.runningSubAgentCount;
      summary.queuedSubAgentCount += childSummary.queuedSubAgentCount;
      summary.runningWorkflowAgentCount += childSummary.runningWorkflowAgentCount;
      summary.queuedWorkflowAgentCount += childSummary.queuedWorkflowAgentCount;
      for (const [runId, rollup] of childSummary.workflowRunsById) {
        mergeWorkflowRun(runId, rollup);
      }

      // A run the child owns that has no tracked worker (between sequential
      // steps) is still in progress and must count as running; runs already
      // tracked by workers keep their worker-derived state, mirroring the
      // displayed row's own-run reconciliation.
      for (const runId of options.getActiveWorkflowRunIds?.(child.id) ?? []) {
        if (!summary.workflowRunsById.has(runId)) {
          summary.workflowRunsById.set(runId, { hasRunning: true });
        }
      }
    }

    if (summary.subAgentCount > 0 || summary.workflowRunsById.size > 0) {
      let runningWorkflowRunCount = 0;
      let queuedWorkflowRunCount = 0;
      let runningWorkflowName: string | undefined;
      let queuedWorkflowName: string | undefined;
      let runningWorkflowStepTitle: string | undefined;
      for (const [runId, run] of summary.workflowRunsById) {
        const runName = run.name ?? options.getWorkflowRunName?.(runId);
        if (run.hasRunning) {
          runningWorkflowRunCount += 1;
          runningWorkflowName ??= runName;
          runningWorkflowStepTitle ??= run.runningStepTitle;
        } else {
          queuedWorkflowRunCount += 1;
          queuedWorkflowName ??= runName;
        }
      }

      result.set(workspace.id, {
        subAgentCount: summary.subAgentCount,
        runningSubAgentCount: summary.runningSubAgentCount,
        queuedSubAgentCount: summary.queuedSubAgentCount,
        runningWorkflowRunCount,
        queuedWorkflowRunCount,
        runningWorkflowAgentCount: summary.runningWorkflowAgentCount,
        queuedWorkflowAgentCount: summary.queuedWorkflowAgentCount,
        workflowRunIds: new Set(summary.workflowRunsById.keys()),
        // A queued-only run must never lend its name to the running label.
        workflowName: runningWorkflowRunCount > 0 ? runningWorkflowName : queuedWorkflowName,
        runningWorkflowStepTitle,
      });
    }
    return summary;
  };

  for (const root of roots) {
    traverse(root, root.workflowTask?.runId);
  }

  return result;
}

export interface AgentRowRenderMeta {
  depth: number;
  /** Nearest visible ancestor after inactive intermediate sub-agents are removed. */
  visibleParentWorkspaceId?: string;
  rowKind: "primary" | "subagent";
  connectorPosition: "single" | "middle" | "last";
  // Sub-agent trunks should render as a single continuous line, so each row
  // receives explicit geometry/animation flags derived from its visible sibling
  // order and the lowest running child in that sibling group.
  connectorStartsAtParent: boolean;
  sharedTrunkActiveThroughRow: boolean;
  sharedTrunkActiveBelowRow: boolean;
  // Nested sub-agents need ancestor continuation columns whenever an ancestor
  // branch has visible lower siblings, so connector rendering receives one trunk
  // descriptor per continuing ancestor depth.
  ancestorTrunks: ReadonlyArray<{ depth: number; active: boolean }>;
  hasHiddenCompletedChildren: boolean;
  visibleCompletedChildrenCount: number;
}

/**
 * Keep only active sub-agent rows in the left sidebar. Inactive persistent children remain
 * accessible through the transcript's sub-agent decoration, which is the canonical hierarchy UI.
 * Active descendants remain visible even when an intermediate persistent parent is inactive.
 */
export function filterVisibleAgentRows(
  flattenedWorkspaces: FrontendWorkspaceMetadata[],
  _expandedParentIds: ReadonlySet<string> = new Set(),
  options: DelegatedActivityOptions = {}
): FrontendWorkspaceMetadata[] {
  if (flattenedWorkspaces.length === 0) {
    return [];
  }

  const byId = new Map<string, FrontendWorkspaceMetadata>();
  for (const workspace of flattenedWorkspaces) {
    byId.set(workspace.id, workspace);
  }

  const visibilityById = new Map<string, boolean>();
  const visiting = new Set<string>();

  const isVisible = (workspace: FrontendWorkspaceMetadata): boolean => {
    const cached = visibilityById.get(workspace.id);
    if (cached !== undefined) {
      return cached;
    }

    if (visiting.has(workspace.id)) {
      // Defensive cycle handling: keep nodes visible instead of accidentally hiding them forever.
      return true;
    }

    visiting.add(workspace.id);

    // Only sub-agents hide while inactive: a workspace with a creator and no parent is a full
    // workspace and always shows.
    const parentId = workspace.parentWorkspaceId;
    if (!parentId) {
      visiting.delete(workspace.id);
      visibilityById.set(workspace.id, true);
      return true;
    }

    const parent = byId.get(parentId);
    if (!parent) {
      visiting.delete(workspace.id);
      visibilityById.set(workspace.id, true);
      return true;
    }

    // Completed children are terminal even if WorkspaceStore still has a stale live signal from
    // their final stream. Reuse the delegated-activity predicate so retained reports cannot leak
    // inactive persistent children back into the sidebar; queued work remains visible before it has
    // live runtime state.
    const visible =
      workspace.taskExecutionStatus === "queued" ||
      workspace.taskStatus === "queued" ||
      isWorkspaceDelegatedActivityActive(workspace, options);

    visiting.delete(workspace.id);
    visibilityById.set(workspace.id, visible);
    return visible;
  };

  return flattenedWorkspaces.filter((workspace) => isVisible(workspace));
}

/**
 * Build render metadata for visible rows in a flattened workspace tree.
 */
export function computeAgentRowRenderMeta(
  flattenedWorkspaces: FrontendWorkspaceMetadata[],
  _depthByWorkspaceId: Record<string, number>,
  expandedParentIds: ReadonlySet<string> = new Set(),
  options: DelegatedActivityOptions = {}
): Map<string, AgentRowRenderMeta> {
  const visibleRows = filterVisibleAgentRows(flattenedWorkspaces, expandedParentIds, options);
  const creatorById = placeInCreatorTree(flattenedWorkspaces);
  const visibleWorkspaceIds = new Set(visibleRows.map((workspace) => workspace.id));
  const visibleChildrenByParent = new Map<string, FrontendWorkspaceMetadata[]>();
  const visibleWorkspaceById = new Map<string, FrontendWorkspaceMetadata>();
  const effectiveParentByWorkspaceId = new Map<string, string>();

  for (const workspace of visibleRows) {
    visibleWorkspaceById.set(workspace.id, workspace);

    // Inactive sub-agents are hidden, so a row hangs under its nearest visible creator.
    let parentId = creatorById.get(workspace.id);
    while (parentId != null && !visibleWorkspaceIds.has(parentId)) {
      parentId = creatorById.get(parentId);
    }
    if (parentId == null) {
      continue;
    }

    effectiveParentByWorkspaceId.set(workspace.id, parentId);
    const siblings = visibleChildrenByParent.get(parentId) ?? [];
    siblings.push(workspace);
    visibleChildrenByParent.set(parentId, siblings);
  }

  const metadataByWorkspaceId = new Map<string, AgentRowRenderMeta>();

  for (const workspace of visibleRows) {
    const effectiveParentId = effectiveParentByWorkspaceId.get(workspace.id);
    const rowKind = effectiveParentId != null ? "subagent" : "primary";

    let connectorPosition: AgentRowRenderMeta["connectorPosition"] = "single";
    let connectorStartsAtParent = false;
    let sharedTrunkActiveThroughRow = false;
    let sharedTrunkActiveBelowRow = false;
    let ancestorTrunks: AgentRowRenderMeta["ancestorTrunks"] = [];

    if (effectiveParentId != null) {
      const siblings = visibleChildrenByParent.get(effectiveParentId) ?? [];
      const siblingIndex = siblings.findIndex((sibling) => sibling.id === workspace.id);
      if (siblings.length > 1) {
        connectorPosition = siblings[siblings.length - 1]?.id === workspace.id ? "last" : "middle";
      }

      if (siblingIndex >= 0) {
        connectorStartsAtParent = siblingIndex === 0;

        let lastRunningSiblingIndex = -1;
        for (let index = siblings.length - 1; index >= 0; index -= 1) {
          const sibling = siblings[index];
          if (sibling != null && isSidebarSubAgentRunning(sibling, options)) {
            lastRunningSiblingIndex = index;
            break;
          }
        }

        // Animate one shared trunk from the parent down through the lowest
        // running child, even when intermediate children are not running.
        if (lastRunningSiblingIndex >= 0) {
          sharedTrunkActiveThroughRow = siblingIndex <= lastRunningSiblingIndex;
          sharedTrunkActiveBelowRow = siblingIndex < lastRunningSiblingIndex;
        }
      }

      const continuingAncestorTrunks: Array<{ depth: number; active: boolean }> = [];
      const visitedAncestorIds = new Set<string>();
      let ancestorId: string | undefined = effectiveParentId;
      while (ancestorId && !visitedAncestorIds.has(ancestorId)) {
        visitedAncestorIds.add(ancestorId);

        const ancestorMeta = metadataByWorkspaceId.get(ancestorId);
        const ancestorDepth = ancestorMeta?.depth ?? 0;
        if (ancestorDepth > 0 && ancestorMeta?.connectorPosition === "middle") {
          continuingAncestorTrunks.push({
            depth: ancestorDepth,
            active: ancestorMeta.sharedTrunkActiveBelowRow,
          });
        }

        if (!visibleWorkspaceById.has(ancestorId)) {
          break;
        }
        ancestorId = effectiveParentByWorkspaceId.get(ancestorId);
      }

      continuingAncestorTrunks.sort((left, right) => left.depth - right.depth);
      ancestorTrunks = continuingAncestorTrunks;
    }

    const effectiveDepth =
      effectiveParentId != null
        ? (metadataByWorkspaceId.get(effectiveParentId)?.depth ?? 0) + 1
        : 0;
    metadataByWorkspaceId.set(workspace.id, {
      depth: effectiveDepth,
      ...(effectiveParentId != null ? { visibleParentWorkspaceId: effectiveParentId } : {}),
      rowKind,
      connectorPosition,
      connectorStartsAtParent,
      sharedTrunkActiveThroughRow,
      sharedTrunkActiveBelowRow,
      ancestorTrunks,
      // Inactive sub-agents are intentionally absent from the sidebar; the transcript decoration
      // is the canonical place to inspect and manage the persistent hierarchy.
      hasHiddenCompletedChildren: false,
      visibleCompletedChildrenCount: 0,
    });
  }

  return metadataByWorkspaceId;
}

/**
 * One renderable sidebar row in final visual order: either a workspace row or
 * a synthetic task-group header. Connector geometry must be derived from this
 * final order (after group coalescing pulled member rows together), otherwise
 * trunks/elbows go stale around group headers.
 */
export interface SidebarVisibleRowNode {
  id: string;
  parentId: string | undefined;
  depth: number;
  /** Drives the shared-trunk animation through this row's sibling run. */
  isRunning: boolean;
  /** Base meta whose non-connector fields (rowKind, completed-children info) are preserved. */
  baseMeta: AgentRowRenderMeta;
}

/**
 * Recompute connector geometry for the final, visible row order. Mirrors the
 * sibling/trunk rules of computeAgentRowRenderMeta but works on generic nodes
 * so synthetic group-header rows participate in the same geometry as
 * workspace rows.
 */
export function computeRowMetaForVisibleNodes(
  nodes: readonly SidebarVisibleRowNode[]
): Map<string, AgentRowRenderMeta> {
  const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
  const childrenByParentId = new Map<string, SidebarVisibleRowNode[]>();
  for (const node of nodes) {
    if (node.parentId == null) {
      continue;
    }
    const siblings = childrenByParentId.get(node.parentId) ?? [];
    siblings.push(node);
    childrenByParentId.set(node.parentId, siblings);
  }

  const metaById = new Map<string, AgentRowRenderMeta>();
  for (const node of nodes) {
    if (node.parentId == null) {
      metaById.set(node.id, { ...node.baseMeta, ancestorTrunks: [] });
      continue;
    }

    const siblings = childrenByParentId.get(node.parentId) ?? [];
    const siblingIndex = siblings.findIndex((sibling) => sibling.id === node.id);
    let connectorPosition: AgentRowRenderMeta["connectorPosition"] = "single";
    if (siblings.length > 1) {
      connectorPosition = siblings[siblings.length - 1]?.id === node.id ? "last" : "middle";
    }

    let lastRunningSiblingIndex = -1;
    for (let index = siblings.length - 1; index >= 0; index -= 1) {
      if (siblings[index]?.isRunning) {
        lastRunningSiblingIndex = index;
        break;
      }
    }

    const connectorStartsAtParent = siblingIndex === 0;
    const sharedTrunkActiveThroughRow =
      siblingIndex >= 0 && lastRunningSiblingIndex >= 0 && siblingIndex <= lastRunningSiblingIndex;
    const sharedTrunkActiveBelowRow =
      siblingIndex >= 0 && lastRunningSiblingIndex >= 0 && siblingIndex < lastRunningSiblingIndex;

    const ancestorTrunks: Array<{ depth: number; active: boolean }> = [];
    const visitedAncestorIds = new Set<string>();
    let ancestorId: string | undefined = node.parentId;
    while (ancestorId && !visitedAncestorIds.has(ancestorId)) {
      visitedAncestorIds.add(ancestorId);

      const ancestorNode = nodesById.get(ancestorId);
      if (!ancestorNode) {
        break;
      }

      const ancestorMeta = metaById.get(ancestorId);
      if (ancestorNode.depth > 0 && ancestorMeta?.connectorPosition === "middle") {
        ancestorTrunks.push({
          depth: ancestorNode.depth,
          active: ancestorMeta.sharedTrunkActiveBelowRow,
        });
      }

      ancestorId = ancestorNode.parentId;
    }
    ancestorTrunks.sort((left, right) => left.depth - right.depth);

    metaById.set(node.id, {
      ...node.baseMeta,
      depth: node.depth,
      connectorPosition,
      connectorStartsAtParent,
      sharedTrunkActiveThroughRow,
      sharedTrunkActiveBelowRow,
      ancestorTrunks,
    });
  }

  return metaById;
}

/**
 * Age thresholds for workspace filtering, in ascending order.
 * Each tier hides workspaces older than the specified duration.
 */
export const AGE_THRESHOLDS_DAYS = [1, 7, 30] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse an optional ISO timestamp string to epoch milliseconds, treating missing
 * or unparseable values as 0. Used as a sort key so absent/malformed timestamps
 * deterministically sort last (oldest) instead of leaking NaN into comparisons.
 */
function parseTimestampMs(value: string | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Ascending lexicographic comparison for use as an Array.sort tie-breaker,
 * returning the standard -1 / 0 / 1 so equal values fall through to the next
 * tie-breaker instead of short-circuiting the sort.
 */
function compareStringsAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Pinned rows float above unpinned ones in stable pin order (pinnedAt asc: new
 * pins append at the bottom of the pinned block); recency is intentionally
 * ignored for pinned rows so activity never reshuffles them. Returns the pinned
 * placement delta, or null when both rows share the same pinned status so the
 * caller can fall through to its own tie-breakers (recency, stable order, ...).
 */
function comparePinnedPlacement(
  a: FrontendWorkspaceMetadata,
  b: FrontendWorkspaceMetadata
): number | null {
  const aPinned = isWorkspacePinned(a);
  const bPinned = isWorkspacePinned(b);
  if (aPinned !== bPinned) {
    return aPinned ? -1 : 1;
  }
  if (aPinned && bPinned) {
    return comparePinnedOrder(a, b);
  }
  return null;
}

function sortWorkspaceRows(
  workspaces: FrontendWorkspaceMetadata[],
  workspaceRecency: Record<string, number>
): void {
  workspaces.sort((a, b) => {
    const pinnedPlacement = comparePinnedPlacement(a, b);
    if (pinnedPlacement !== null) {
      return pinnedPlacement;
    }

    const aTimestamp = workspaceRecency[a.id] ?? 0;
    const bTimestamp = workspaceRecency[b.id] ?? 0;
    if (aTimestamp !== bTimestamp) {
      return bTimestamp - aTimestamp;
    }

    const aCreatedAt = parseTimestampMs(a.createdAt);
    const bCreatedAt = parseTimestampMs(b.createdAt);
    if (aCreatedAt !== bCreatedAt) {
      return bCreatedAt - aCreatedAt;
    }

    const nameOrder = compareStringsAsc(a.name, b.name);
    if (nameOrder !== 0) {
      return nameOrder;
    }

    return compareStringsAsc(a.id, b.id);
  });
}

/**
 * Build a map of project paths to sorted workspace metadata lists.
 * Includes both persisted workspaces (from config) and workspaces from
 * metadata that haven't yet appeared in config (handles race condition
 * where metadata event arrives before config refresh completes).
 *
 * Workspaces are sorted by recency (most recent first).
 */
export function buildSortedWorkspacesByProject(
  projects: Map<string, ProjectConfig>,
  workspaceMetadata: Map<string, FrontendWorkspaceMetadata>,
  workspaceRecency: Record<string, number>
): Map<string, FrontendWorkspaceMetadata[]> {
  const result = new Map<string, FrontendWorkspaceMetadata[]>();
  const includedIds = new Set<string>();

  // First pass: include workspaces from persisted config
  for (const [projectPath, config] of projects) {
    const metadataList: FrontendWorkspaceMetadata[] = [];
    for (const ws of config.workspaces) {
      if (!ws.id) continue;
      const meta = workspaceMetadata.get(ws.id);
      // /side chats are ephemeral views of their main chat, never sidebar rows (like Codex,
      // where a side conversation never shows up in the thread list).
      if (meta?.sideChatParentWorkspaceId != null) continue;
      if (meta) {
        metadataList.push(meta);
        includedIds.add(ws.id);
      }
    }
    result.set(projectPath, metadataList);
  }

  // Second pass: add workspaces from metadata not yet in projects config
  // (handles race condition where metadata event arrives before config refresh completes)
  for (const [id, metadata] of workspaceMetadata) {
    if (!includedIds.has(id) && metadata.sideChatParentWorkspaceId == null) {
      const projectWorkspaces = result.get(metadata.projectPath) ?? [];
      projectWorkspaces.push(metadata);
      result.set(metadata.projectPath, projectWorkspaces);
    }
  }

  // Sort each project's workspaces by recency (sort mutates in place)
  // IMPORTANT: Include deterministic tie-breakers so Storybook visual snapshots can't
  // flip ordering when multiple workspaces have equal recency.
  for (const metadataList of result.values()) {
    sortWorkspaceRows(metadataList, workspaceRecency);
  }

  // Ensure created workspaces appear directly below their creators.
  for (const [projectPath, metadataList] of result) {
    result.set(projectPath, flattenWorkspaceTree(metadataList));
  }

  return result;
}

/** Build one globally sorted workspace tree for the optional flat sidebar. */
export function buildSortedWorkspacesFlat(
  workspaces: FrontendWorkspaceMetadata[],
  workspaceRecency: Record<string, number>
): FrontendWorkspaceMetadata[] {
  const rows = [...workspaces];
  sortWorkspaceRows(rows, workspaceRecency);
  return flattenWorkspaceTree(rows);
}

/**
 * Newest workspace by createdAt. Recency breaks ties because legacy rows share
 * one default createdAt.
 */
export function findMostRecentlyCreatedWorkspace(
  workspaces: readonly FrontendWorkspaceMetadata[],
  workspaceRecency: Record<string, number>
): FrontendWorkspaceMetadata | undefined {
  let newest: FrontendWorkspaceMetadata | undefined;
  for (const workspace of workspaces) {
    if (!newest) {
      newest = workspace;
      continue;
    }
    const createdDiff = parseTimestampMs(workspace.createdAt) - parseTimestampMs(newest.createdAt);
    if (
      createdDiff > 0 ||
      (createdDiff === 0 &&
        (workspaceRecency[workspace.id] ?? 0) > (workspaceRecency[newest.id] ?? 0))
    ) {
      newest = workspace;
    }
  }
  return newest;
}

/**
 * Order rows for the flat Multi-Project section. The rows are collected across
 * per-primary-project buckets of the sorted map, so without this pass two
 * pinned multi-project chats with different primary projects would render in
 * bucket order and a cross-primary pinned reorder would visually snap back.
 * Pinned roots float to the top in global pinnedAt order (matching every other
 * pinned block); unpinned rows keep their collected relative order (stable
 * sort), and the tree flatten restores adjacency under creators.
 *
 * Shared by the sidebar renderer and pinned-reorder block resolution so drag
 * targets always match what is on screen.
 */
export function orderMultiProjectSectionRows(
  rows: FrontendWorkspaceMetadata[]
): FrontendWorkspaceMetadata[] {
  // Unpinned rows keep their collected relative order (comparePinnedPlacement
  // returns null -> 0, and Array.sort is stable).
  const sorted = rows.slice().sort((a, b) => comparePinnedPlacement(a, b) ?? 0);
  return flattenWorkspaceTree(sorted);
}

/**
 * Format a day count for display.
 * Returns a human-readable string like "1 day", "7 days", etc.
 */
export function formatDaysThreshold(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

/**
 * Result of partitioning workspaces by age thresholds.
 * - recent: workspaces newer than the first threshold (1 day)
 * - buckets: array of workspaces for each threshold tier
 *   - buckets[0]: older than 1 day but newer than 7 days
 *   - buckets[1]: older than 7 days but newer than 30 days
 *   - buckets[2]: older than 30 days
 */
interface AgePartitionResult {
  recent: FrontendWorkspaceMetadata[];
  buckets: FrontendWorkspaceMetadata[][];
}

/**
 * Build the storage key for a tier's expanded state.
 */
export function getTierKey(projectPath: string, tierIndex: number): string {
  return `${projectPath}:${tierIndex}`;
}

/**
 * Find the next non-empty tier starting from a given index.
 * @returns The index of the next non-empty bucket, or -1 if none found.
 */
export function findNextNonEmptyTier(
  buckets: FrontendWorkspaceMetadata[][],
  startIndex: number
): number {
  for (let i = startIndex; i < buckets.length; i++) {
    if (buckets[i].length > 0) return i;
  }
  return -1;
}

/**
 * Partition workspaces into age-based buckets.
 *
 * The creator tree is preserved across tiers: a workspace nested under its
 * creator inherits the creator's tier. This keeps created rows (sub-agents
 * included) colocated with their creator instead of splitting them across recent/old
 * buckets based on each child row's individual recency.
 *
 * Workspaces older than the first threshold remain in old-age tiers, even when
 * that leaves the recent section empty.
 */
export function partitionWorkspacesByAge(
  workspaces: FrontendWorkspaceMetadata[],
  workspaceRecency: Record<string, number>,
  // The rows the creator walk may pass through, as in partitionWorkspacesBySection.
  creatorGraph: readonly FrontendWorkspaceMetadata[] = workspaces
): AgePartitionResult {
  if (workspaces.length === 0) {
    return { recent: [], buckets: AGE_THRESHOLDS_DAYS.map(() => []) };
  }

  const now = Date.now();
  const thresholdMs = AGE_THRESHOLDS_DAYS.map((d) => d * DAY_MS);
  const byId = new Map(creatorGraph.map((workspace) => [workspace.id, workspace] as const));
  const creatorById = placeInCreatorTree(creatorGraph);

  // Tier index: -1 => recent, 0..N-1 => age buckets.
  const tierByWorkspaceId = new Map<string, number>();

  const classifyByOwnRecency = (workspace: FrontendWorkspaceMetadata): number => {
    // Pinned chats never age out into the collapsed "Older than N days" buckets;
    // children inherit this tier via resolveTierIndex so the whole subtree stays visible.
    if (isWorkspacePinned(workspace)) {
      return -1;
    }

    const recencyTimestamp = workspaceRecency[workspace.id] ?? 0;
    const age = now - recencyTimestamp;

    if (age < thresholdMs[0]) {
      return -1;
    }

    for (let i = 0; i < thresholdMs.length - 1; i++) {
      if (age >= thresholdMs[i] && age < thresholdMs[i + 1]) {
        return i;
      }
    }

    return thresholdMs.length - 1;
  };

  const resolveTierIndex = (workspace: FrontendWorkspaceMetadata): number => {
    const cachedTier = tierByWorkspaceId.get(workspace.id);
    if (cachedTier !== undefined) {
      return cachedTier;
    }

    // A pinned row never ages out, even under an older creator.
    const creatorId = isWorkspacePinned(workspace) ? undefined : creatorById.get(workspace.id);
    const creator = creatorId != null ? byId.get(creatorId) : undefined;
    const tierIndex = creator ? resolveTierIndex(creator) : classifyByOwnRecency(workspace);

    tierByWorkspaceId.set(workspace.id, tierIndex);
    return tierIndex;
  };

  const recent: FrontendWorkspaceMetadata[] = [];
  const buckets: FrontendWorkspaceMetadata[][] = AGE_THRESHOLDS_DAYS.map(() => []);

  for (const workspace of workspaces) {
    const tierIndex = resolveTierIndex(workspace);
    if (tierIndex === -1) {
      recent.push(workspace);
      continue;
    }

    const safeBucketIndex =
      tierIndex >= 0 && tierIndex < buckets.length ? tierIndex : buckets.length - 1;
    buckets[safeBucketIndex].push(workspace);
  }

  return { recent, buckets };
}

// ─────────────────────────────────────────────────────────────────────────────
// Section-based workspace grouping
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Result of partitioning workspaces by section.
 * - unsectioned: workspaces not assigned to any section
 * - bySectionId: map of section ID to workspaces in that section
 */
interface SectionPartitionResult {
  unsectioned: FrontendWorkspaceMetadata[];
  bySectionId: Map<string, FrontendWorkspaceMetadata[]>;
}

/**
 * Partition workspaces by their sectionId.
 * Preserves input order within each partition.
 *
 * @param workspaces - All workspaces for the project (in display order)
 * @param sections - Section configs for the project (used to validate section IDs)
 * @returns Partitioned workspaces
 */
export function partitionWorkspacesBySection(
  workspaces: FrontendWorkspaceMetadata[],
  sections: WorkspaceGroupConfig[],
  // The rows the creator walk may pass through. Callers that partition only the shown rows pass
  // the full list: a hidden sub-agent creator still carries its row's section.
  creatorGraph: readonly FrontendWorkspaceMetadata[] = workspaces
): SectionPartitionResult {
  const sectionIds = new Set(sections.map((s) => s.id));
  const unsectioned: FrontendWorkspaceMetadata[] = [];
  const bySectionId = new Map<string, FrontendWorkspaceMetadata[]>();

  // Initialize all sections with empty arrays to ensure consistent ordering
  for (const section of sections) {
    bySectionId.set(section.id, []);
  }

  // Build workspace lookup for creator resolution
  const byId = new Map<string, FrontendWorkspaceMetadata>();
  for (const workspace of creatorGraph) {
    byId.set(workspace.id, workspace);
  }

  for (const workspace of workspaces) {
    const effectiveSectionId = resolveEffectiveSectionId(workspace, byId, sectionIds);
    if (effectiveSectionId) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      const list = bySectionId.get(effectiveSectionId)!;
      list.push(workspace);
    } else {
      unsectioned.push(workspace);
    }
  }

  return { unsectioned, bySectionId };
}

/**
 * Resolve the effective sub-project section ID for a workspace, matching how
 * the sidebar renders it: honor the workspace's own `subProjectPath` if the
 * section still exists, otherwise inherit from its creator, whose subtree it
 * renders in (sub-agent children created via the task tool do not set
 * `subProjectPath` themselves).
 *
 * Exported so keybind/command handlers can stay in sync with the renderer
 * without re-implementing the creator walk.
 */
export function resolveEffectiveSectionId(
  workspace: FrontendWorkspaceMetadata,
  byId: ReadonlyMap<string, FrontendWorkspaceMetadata>,
  sectionIds: ReadonlySet<string>
): string | undefined {
  // A creator cycle ends the walk: such rows render at top level.
  const walked = new Set<string>();
  let current: FrontendWorkspaceMetadata | undefined = workspace;
  while (current != null && !walked.has(current.id)) {
    if (current.subProjectPath && sectionIds.has(current.subProjectPath)) {
      return current.subProjectPath;
    }
    walked.add(current.id);
    const creatorId = getSidebarParentWorkspaceId(current);
    current = creatorId != null ? byId.get(creatorId) : undefined;
  }
  return undefined;
}

/**
 * Build the storage key for a section's expanded state.
 */
export function getSectionExpandedKey(projectPath: string, sectionId: string): string {
  return `section:${projectPath}:${sectionId}`;
}

/**
 * Build the storage key for a section's age tier expanded state.
 * This is separate from project-level tiers to allow per-section age collapse.
 */
export function getSectionTierKey(
  projectPath: string,
  sectionId: string,
  tierIndex: number
): string {
  return `section:${projectPath}:${sectionId}:tier:${tierIndex}`;
}
