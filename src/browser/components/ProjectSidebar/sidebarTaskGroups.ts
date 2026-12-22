import {
  getCreatorWorkspaceId,
  getSidebarParentWorkspaceId,
  isSidebarSubAgentInProgress,
  isWorkspaceDelegatedActivityActive,
  type DelegatedActivityOptions,
} from "@/browser/utils/ui/workspaceFiltering";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { hasCompletedAgentReport } from "@/common/utils/agentTaskCompletion";
import { formatTaskGroupHeader } from "@/common/utils/tools/taskGroups";

/** Sidebar-local distinction between best-of task groups and workflow runs. */
export type SidebarGroupKind = "bestOf" | "workflow";

export function formatSidebarTaskGroupHeader(
  kind: SidebarGroupKind,
  totalCount: number,
  title: string
): string {
  if (kind === "workflow") {
    return `Workflow · ${title}`;
  }
  return formatTaskGroupHeader(totalCount, title);
}

export function formatSidebarTaskGroupItemsLabel(kind: SidebarGroupKind): string {
  if (kind === "workflow") {
    return "Tasks";
  }
  return "Candidates";
}

/** Compact fallback header label for workflow runs spawned before workflowName existed. */
export function shortenWorkflowRunId(runId: string): string {
  return runId.length > 12 ? `${runId.slice(0, 12)}…` : runId;
}

/**
 * Build the namespaced storage key for a workflow-run group (D7:
 * `workflow:<parent>:<runId>`). Constructed from two call sites that must
 * agree byte-for-byte because they key the same group maps - keep the format
 * in one helper so the two never drift apart.
 */
function workflowGroupStorageKey(parentWorkspaceId: string, runId: string): string {
  return `workflow:${parentWorkspaceId}:${runId}`;
}

export interface SidebarTaskGroupModel {
  /**
   * Persisted-expansion key, namespaced per D7: task:<parent>:<groupId> or
   * workflow:<parent>:<runId>. Also used as the synthetic row-node id, so it
   * must never collide with workspace ids.
   */
  storageKey: string;
  /** Raw group identity (bestOf groupId or workflow runId), used in testids. */
  id: string;
  kind: SidebarGroupKind;
  parentWorkspaceId: string;
  /** Workspace id of the first visible member; the header renders at that row's position. */
  anchorId: string;
  /** Members among the given rows, in display order. */
  displayMembers: FrontendWorkspaceMetadata[];
  /** The other known members, in display order: they fold into the group's finished line. */
  finishedMembers: FrontendWorkspaceMetadata[];
  /** All known members (visible or not) for aggregate counts. */
  allMembers: FrontendWorkspaceMetadata[];
  title: string;
  totalCount: number;
  /**
   * Members whose turn finished, or null when the rows cannot show it: a created best-of
   * candidate's turn status lives in its creator's handle records, never on its row.
   */
  completedCount: number | null;
  runningCount: number;
  queuedCount: number;
  interruptedCount: number;
  /** Active workflow-run header retained between transient worker steps; not a member-task count. */
  runActiveWithoutMembers?: boolean;
  /** True while any member is queued or actively working: drives default expansion (D6). */
  hasActiveMember: boolean;
}

export interface SidebarTaskGroupsResult {
  groupsByStorageKey: Map<string, SidebarTaskGroupModel>;
  /** Maps every member workspace id to its group key so non-anchor rows are suppressed. */
  memberGroupStorageKeyByWorkspaceId: Map<string, string>;
}

interface GroupDescriptor {
  id: string;
  kind: SidebarGroupKind;
  parentWorkspaceId: string;
  storageKey: string;
}

/**
 * Best-of candidates group under their creator: task(kind: "workspace", n)
 * candidates are root rows with no parent, and a sub-agent's creator is its
 * parent, so sub-agent groups keep their storage key.
 */
function getBestOfGroupDescriptor(
  workspace: FrontendWorkspaceMetadata,
  bestOfGroupId: string
): GroupDescriptor | null {
  const creatorWorkspaceId = getCreatorWorkspaceId(workspace);
  if (!creatorWorkspaceId || (workspace.bestOf?.total ?? 1) < 2) {
    return null;
  }
  return {
    id: bestOfGroupId,
    kind: "bestOf",
    parentWorkspaceId: creatorWorkspaceId,
    storageKey: `task:${creatorWorkspaceId}:${bestOfGroupId}`,
  };
}

function getGroupDescriptor(
  workspace: FrontendWorkspaceMetadata,
  hasChildren: (workspaceId: string) => boolean
): GroupDescriptor | null {
  // Leaf-only rule (D4): a member that spawned its own sub-agents falls out of
  // the group and renders as a normal subtree.
  if (hasChildren(workspace.id)) {
    return null;
  }

  // bestOf grouping wins when both are present (D3).
  const bestOfGroupId = workspace.bestOf?.groupId;
  if (bestOfGroupId) {
    return getBestOfGroupDescriptor(workspace, bestOfGroupId);
  }

  const parentWorkspaceId = workspace.parentWorkspaceId;
  const workflowRunId = workspace.workflowTask?.runId;
  if (!parentWorkspaceId || !workflowRunId) {
    return null;
  }
  return {
    id: workflowRunId,
    kind: "workflow",
    parentWorkspaceId,
    storageKey: workflowGroupStorageKey(parentWorkspaceId, workflowRunId),
  };
}

/**
 * Storage key of the workflow group a workspace would belong to, ignoring the
 * leaf-only rule (used for liveness tracking and force-visibility, where the
 * cheap metadata-only check is sufficient).
 */
export function getWorkflowGroupStorageKey(workspace: FrontendWorkspaceMetadata): string | null {
  const parentWorkspaceId = workspace.parentWorkspaceId;
  const runId = workspace.workflowTask?.runId;
  // bestOf grouping wins when both are present (D3).
  if (!parentWorkspaceId || !runId || workspace.bestOf?.groupId) {
    return null;
  }
  return workflowGroupStorageKey(parentWorkspaceId, runId);
}

/**
 * Collect workflow groups that currently have a non-terminal member. The
 * sidebar caches their run-level group model per session so a header can stay
 * mounted across step gaps after transient worker workspaces are deleted.
 */
export function collectActiveWorkflowGroupKeys(
  workspaces: FrontendWorkspaceMetadata[],
  options: DelegatedActivityOptions = {}
): Set<string> {
  const keys = new Set<string>();
  for (const workspace of workspaces) {
    const key = getWorkflowGroupStorageKey(workspace);
    if (key == null || keys.has(key)) {
      continue;
    }
    if (isSidebarSubAgentInProgress(workspace, options)) {
      keys.add(key);
    }
  }
  return keys;
}

function sortBestOfMembers(members: FrontendWorkspaceMetadata[]): FrontendWorkspaceMetadata[] {
  return [...members].sort(
    (left, right) =>
      (left.bestOf?.index ?? Number.MAX_SAFE_INTEGER) -
        (right.bestOf?.index ?? Number.MAX_SAFE_INTEGER) || left.id.localeCompare(right.id)
  );
}

function sortWorkflowMembers(members: FrontendWorkspaceMetadata[]): FrontendWorkspaceMetadata[] {
  // Spawn order: workflow steps run over time, so creation time is the
  // natural reading order for a run's tasks.
  return [...members].sort(
    (left, right) =>
      (left.createdAt ?? "").localeCompare(right.createdAt ?? "") || left.id.localeCompare(right.id)
  );
}

/** A group's members by state. Live work wins over a retained report (a reawakened child). */
function countTaskGroupMembers(
  members: readonly FrontendWorkspaceMetadata[],
  options: DelegatedActivityOptions
): Pick<
  SidebarTaskGroupModel,
  "completedCount" | "runningCount" | "queuedCount" | "interruptedCount"
> {
  let completedCount = 0;
  let runningCount = 0;
  let queuedCount = 0;
  let interruptedCount = 0;
  for (const member of members) {
    if (isWorkspaceDelegatedActivityActive(member, options)) {
      runningCount += 1;
    } else if (member.taskExecutionStatus === "queued" || member.taskStatus === "queued") {
      queuedCount += 1;
    } else if (hasCompletedAgentReport(member)) {
      completedCount += 1;
    } else if (member.taskStatus === "interrupted") {
      interruptedCount += 1;
    }
  }
  return {
    // A created candidate (task(kind: "workspace"), no parent) never carries a report.
    completedCount: members.some((member) => member.parentWorkspaceId == null)
      ? null
      : completedCount,
    runningCount,
    queuedCount,
    interruptedCount,
  };
}

/**
 * Compute the task groups of one ordered list of rows. A group forms from its first row and
 * gathers the others under one header at that row's position: workflow steps spawn over time, and
 * best-of candidates drift apart as each one works and finishes (D5/D6).
 */
export function computeSidebarTaskGroups(params: {
  /** The rows to group: a list's unfinished rows, or its finished ones. */
  rows: readonly FrontendWorkspaceMetadata[];
  /** Every row of the list, used for totals, finished members and the leaf-only rule. */
  allRows: readonly FrontendWorkspaceMetadata[];
  hasActiveBashMonitor?: (workspaceId: string) => boolean;
  isWorkspaceLiveActive?: (workspaceId: string) => boolean;
}): SidebarTaskGroupsResult {
  // A group renders only leaves. Keep any member with nested rows, including CLI runs,
  // in the tree so its children still have a visible parent.
  const creatorIds = new Set<string>();
  for (const workspace of params.allRows) {
    const creatorId = getSidebarParentWorkspaceId(workspace);
    if (creatorId != null) {
      creatorIds.add(creatorId);
    }
  }
  const hasChildren = (workspaceId: string) => creatorIds.has(workspaceId);

  const descriptorsByStorageKey = new Map<string, GroupDescriptor>();
  const allMembersByStorageKey = new Map<string, FrontendWorkspaceMetadata[]>();
  for (const workspace of params.allRows) {
    const descriptor = getGroupDescriptor(workspace, hasChildren);
    if (!descriptor) {
      continue;
    }
    descriptorsByStorageKey.set(descriptor.storageKey, descriptor);
    const members = allMembersByStorageKey.get(descriptor.storageKey) ?? [];
    members.push(workspace);
    allMembersByStorageKey.set(descriptor.storageKey, members);
  }

  const visibleMembersByStorageKey = new Map<string, FrontendWorkspaceMetadata[]>();
  for (const workspace of params.rows) {
    const descriptor = getGroupDescriptor(workspace, hasChildren);
    if (!descriptor) {
      continue;
    }
    const members = visibleMembersByStorageKey.get(descriptor.storageKey) ?? [];
    members.push(workspace);
    visibleMembersByStorageKey.set(descriptor.storageKey, members);
  }

  const groupsByStorageKey = new Map<string, SidebarTaskGroupModel>();
  const memberGroupStorageKeyByWorkspaceId = new Map<string, string>();

  for (const [storageKey, visibleMembers] of visibleMembersByStorageKey) {
    const descriptor = descriptorsByStorageKey.get(storageKey);
    if (!descriptor || visibleMembers.length === 0) {
      continue;
    }
    const allMembers = allMembersByStorageKey.get(storageKey) ?? visibleMembers;

    if (descriptor.kind !== "workflow" && allMembers.length < 2) {
      continue;
    }

    const { completedCount, runningCount, queuedCount, interruptedCount } = countTaskGroupMembers(
      allMembers,
      {
        isWorkspaceLiveActive: params.isWorkspaceLiveActive,
        hasActiveBashMonitor: params.hasActiveBashMonitor,
      }
    );
    const hasActiveMember = runningCount > 0 || queuedCount > 0;

    const sortMembers = descriptor.kind === "workflow" ? sortWorkflowMembers : sortBestOfMembers;
    const visibleMemberIds = new Set(visibleMembers.map((member) => member.id));

    let title: string;
    let totalCount: number;
    if (descriptor.kind === "workflow") {
      const workflowName = allMembers.find((member) => member.workflowTask?.workflowName != null)
        ?.workflowTask?.workflowName;
      title = workflowName ?? shortenWorkflowRunId(descriptor.id);
      // No up-front total for workflow runs; count live members only.
      totalCount = allMembers.length;
    } else {
      const sortedAllMembers = sortBestOfMembers(allMembers);
      title = sortedAllMembers[0]?.title ?? sortedAllMembers[0]?.name ?? "Task group";
      totalCount = Math.max(
        sortedAllMembers[0]?.bestOf?.total ?? allMembers.length,
        allMembers.length
      );
    }

    const anchorId = visibleMembers[0]?.id;
    if (anchorId == null) {
      continue;
    }

    groupsByStorageKey.set(storageKey, {
      storageKey,
      id: descriptor.id,
      kind: descriptor.kind,
      parentWorkspaceId: descriptor.parentWorkspaceId,
      anchorId,
      displayMembers: sortMembers(visibleMembers),
      finishedMembers: sortMembers(allMembers.filter((member) => !visibleMemberIds.has(member.id))),
      allMembers,
      title,
      totalCount,
      runningCount,
      queuedCount,
      interruptedCount,
      hasActiveMember,
      completedCount,
    });
    for (const member of allMembers) {
      memberGroupStorageKeyByWorkspaceId.set(member.id, storageKey);
    }
  }

  return { groupsByStorageKey, memberGroupStorageKeyByWorkspaceId };
}
