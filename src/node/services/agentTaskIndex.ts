import assert from "node:assert/strict";
import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { normalizeAgentId } from "@/common/utils/agentIds";
import {
  isActiveWorkspaceTurnTaskStatus,
  isWorkspaceTurnTaskId,
} from "@/node/services/taskHandleStore";
import type {
  AgentTaskStatus,
  ResolvedWorkspaceAiSettings,
} from "@/node/services/taskWorkspaceSeam";

/**
 * Pure agent-task tree predicates shared by TaskService and the WorkspaceTurnManager test host.
 * They live outside TaskService so the test host reuses the production rules (queued tasks,
 * archived streams, the streaming fallback) instead of re-implementing and drifting from them.
 */

type ProjectsConfig = ReturnType<Config["loadConfigOrDefault"]>;

export type AgentTaskWorkspaceEntry = WorkspaceConfigEntry & { projectPath: string };

export interface AgentTaskIndex {
  byId: Map<string, AgentTaskWorkspaceEntry>;
  childrenByParent: Map<string, string[]>;
  parentById: Map<string, string>;
}

export const ACTIVE_AGENT_TASK_STATUSES: ReadonlySet<AgentTaskStatus> = new Set<AgentTaskStatus>([
  "queued",
  "starting",
  "running",
  "awaiting_report",
]);

export function listAgentTaskWorkspaces(config: ProjectsConfig): AgentTaskWorkspaceEntry[] {
  const tasks: AgentTaskWorkspaceEntry[] = [];
  for (const [projectPath, project] of config.projects) {
    for (const workspace of project.workspaces) {
      if (!workspace.id) continue;
      if (!workspace.parentWorkspaceId) continue;
      tasks.push({ ...workspace, projectPath });
    }
  }
  return tasks;
}

/**
 * Duplicate workspace ids (#4550): config repairs a repeated id under one project key on load
 * (#6717), but not an id repeated across project keys. So every id resolves to its FIRST row in
 * config order, the row findWorkspaceEntry returns. Later duplicates are ignored here, including
 * a later task row whose first occurrence is not a task. Otherwise the ancestor chains that fan
 * out reports, tombstones and settlement receipts, and the subtrees that cascades walk, would
 * follow a row that no lookup names. The rule is deterministic, and the index changes no rows.
 */
export function buildAgentTaskIndex(config: ProjectsConfig): AgentTaskIndex {
  const byId = new Map<string, AgentTaskWorkspaceEntry>();
  const childrenByParent = new Map<string, string[]>();
  const parentById = new Map<string, string>();

  const seenIds = new Set<string>();
  for (const [projectPath, project] of config.projects) {
    for (const workspace of project.workspaces) {
      if (!workspace.id || seenIds.has(workspace.id)) continue;
      seenIds.add(workspace.id);
      if (!workspace.parentWorkspaceId) continue;
      const task: AgentTaskWorkspaceEntry = { ...workspace, projectPath };
      const taskId = workspace.id;
      byId.set(taskId, task);
      const parent = workspace.parentWorkspaceId;
      parentById.set(taskId, parent);
      const list = childrenByParent.get(parent) ?? [];
      list.push(taskId);
      childrenByParent.set(parent, list);
    }
  }

  return { byId, childrenByParent, parentById };
}

/**
 * The most parent hops a walk takes. Damaged config can make sub-agents name each other as
 * parent; real chains stop far below this (maxTaskNestingDepth).
 */
export const MAX_PARENT_CHAIN_HOPS = 32;

/**
 * Where a walk up the parentWorkspaceId links stops. A healthy chain reaches a top-level
 * workspace; in damaged config it comes back to a workspace it passed (a cycle), or runs past
 * MAX_PARENT_CHAIN_HOPS, deeper than any task tree nests.
 */
export type ParentChainEnd =
  | { kind: "top_level" }
  | { kind: "cycle"; backTo: string }
  | { kind: "too_deep" };

export interface ParentChain {
  /** The workspaces the links pass through, nearest first, each once and never the start. */
  ancestors: string[];
  end: ParentChainEnd;
}

/**
 * The walk up a workspace's parent links. It never throws: in damaged config the ancestors are
 * the workspaces the links pass through, so a caller still reaches each of them (self-healing,
 * AGENTS.md), and `end` tells it the chain is damaged.
 */
export function parentChainOf(
  parentById: ReadonlyMap<string, string>,
  taskId: string
): ParentChain {
  const ancestors: string[] = [];
  const passed = new Set([taskId]);
  let current = taskId;
  for (let i = 0; i < MAX_PARENT_CHAIN_HOPS; i++) {
    const parent = parentById.get(current);
    if (!parent) return { ancestors, end: { kind: "top_level" } };
    if (passed.has(parent)) return { ancestors, end: { kind: "cycle", backTo: parent } };
    passed.add(parent);
    ancestors.push(parent);
    current = parent;
  }
  return { ancestors, end: { kind: "too_deep" } };
}

/**
 * Whether `ancestorWorkspaceId` is one of parentChainOf's ancestors of `taskId`, without its
 * allocations: a walk that comes back to the start has passed every workspace on its cycle, and
 * no workspace is its own descendant.
 */
export function isDescendantAgentTaskUsingParentById(
  parentById: Map<string, string>,
  ancestorWorkspaceId: string,
  taskId: string
): boolean {
  let current = taskId;
  for (let i = 0; i < MAX_PARENT_CHAIN_HOPS; i++) {
    const parent = parentById.get(current);
    if (!parent || parent === taskId) return false;
    if (parent === ancestorWorkspaceId) return true;
    current = parent;
  }
  return false;
}

/** A walk down the task tree; see descendantWalkFrom. */
export interface DescendantWalk {
  /** The task's children that the walk has not reached yet, now marked reached. */
  childrenOf: (taskId: string) => string[];
}

/**
 * A walk down from `workspaceId` that reaches each task under it once, and never the workspace
 * itself or one of its ancestors. A parentWorkspaceId cycle in damaged config makes a parent its
 * child's descendant too: without this the walk would loop forever, and holding a report for the
 * child's descendants, or stopping them, would hold it for its own parent or stop that parent.
 */
export function descendantWalkFrom(index: AgentTaskIndex, workspaceId: string): DescendantWalk {
  const reached = new Set([workspaceId, ...parentChainOf(index.parentById, workspaceId).ancestors]);
  return {
    childrenOf: (taskId) => {
      const children = (index.childrenByParent.get(taskId) ?? []).filter((id) => !reached.has(id));
      for (const id of children) reached.add(id);
      return children;
    },
  };
}

/**
 * When the owner started the sub-agent work that `taskIds` belong to: the newest creation time of
 * the owner's direct children on their ancestor paths (a grandchild's work belongs to the child
 * the owner started). Ids outside the owner's subtree, and children without a readable creation
 * time, count for nothing: undefined when none counts.
 */
export function newestOwnerChildCreatedAtMs(
  index: AgentTaskIndex,
  ownerWorkspaceId: string,
  taskIds: Iterable<string>
): number | undefined {
  let newest: number | undefined;
  for (const taskId of taskIds) {
    const childId = ownerChildOnAncestorPath(index.parentById, ownerWorkspaceId, taskId);
    const createdAtMs = Date.parse(index.byId.get(childId ?? "")?.createdAt ?? "");
    if (Number.isFinite(createdAtMs)) newest = Math.max(newest ?? createdAtMs, createdAtMs);
  }
  return newest;
}

/** The owner's direct child that `taskId` is or descends from; undefined outside the subtree. */
function ownerChildOnAncestorPath(
  parentById: Map<string, string>,
  ownerWorkspaceId: string,
  taskId: string
): string | undefined {
  let current = taskId;
  // A cycle in damaged config yields no child instead of throwing into a resume.
  for (let depth = 0; depth < MAX_PARENT_CHAIN_HOPS; depth++) {
    const parent = parentById.get(current);
    if (parent == null) return undefined;
    if (parent === ownerWorkspaceId) return current;
    current = parent;
  }
  return undefined;
}

export function isActiveAgentTaskEntry(
  task: WorkspaceConfigEntry,
  isStreaming: (workspaceId: string) => boolean
): boolean {
  if (isActiveWorkspaceTurnTaskStatus(task.taskExecutionStatus)) {
    return true;
  }
  const status: AgentTaskStatus = task.taskStatus ?? "running";
  if (!ACTIVE_AGENT_TASK_STATUSES.has(status)) {
    return false;
  }

  // Archive stops an active task (TaskService.stopAgentTaskForArchiveWhileTaskTreeLocked), but a
  // row archived before it did keeps its active taskStatus. Treat archived, non-streaming tasks as
  // inactive so stale status cannot keep ancestors/workspace-turn handles blocked forever.
  if (isWorkspaceArchived(task.archivedAt, task.unarchivedAt)) {
    return task.id != null && isStreaming(task.id);
  }

  return true;
}

export function countActiveAgentTasks(
  tasks: readonly WorkspaceConfigEntry[],
  runtime: {
    isStreaming: (workspaceId: string) => boolean;
    isForegroundAwaiting: (workspaceId: string) => boolean;
  }
): number {
  let activeCount = 0;
  for (const task of tasks) {
    const status: AgentTaskStatus = task.taskStatus ?? "running";
    // A reawakened persistent child is represented by its private workspace-turn handle in the
    // workspace-turn count. Charging its mirrored execution status here would count one task twice.
    if (
      isWorkspaceTurnTaskId(task.taskExecutionId) &&
      isActiveWorkspaceTurnTaskStatus(task.taskExecutionStatus)
    ) {
      continue;
    }
    // If this task workspace is blocked in a foreground wait, do not count it towards parallelism.
    // This prevents deadlocks where a task spawns a nested task in the foreground while
    // maxParallelAgentTasks is low (e.g. 1).
    // Note: StreamManager can still report isStreaming() while a tool call is executing, so
    // isStreaming is not a reliable signal for "actively doing work" here.
    if (status === "running" && task.id && runtime.isForegroundAwaiting(task.id)) {
      continue;
    }
    if (status !== "queued" && isActiveAgentTaskEntry(task, runtime.isStreaming)) {
      activeCount += 1;
      continue;
    }

    // Defensive: task status and runtime stream state can be briefly out of sync during
    // termination/cleanup boundaries. Count streaming tasks as active so we never exceed
    // the configured parallel limit.
    if (task.id && runtime.isStreaming(task.id)) {
      activeCount += 1;
    }
  }

  return activeCount;
}

export function hasActiveDescendantAgentTasksUsingIndex(
  index: AgentTaskIndex,
  workspaceId: string,
  isStreaming: (workspaceId: string) => boolean
): boolean {
  assert(
    workspaceId.length > 0,
    "hasActiveDescendantAgentTasksUsingIndex: workspaceId must be non-empty"
  );

  const walk = descendantWalkFrom(index, workspaceId);
  const stack = walk.childrenOf(workspaceId);
  for (let next = stack.pop(); next != null; next = stack.pop()) {
    const entry = index.byId.get(next);
    if (entry != null && isActiveAgentTaskEntry(entry, isStreaming)) {
      return true;
    }
    stack.push(...walk.childrenOf(next));
  }

  return false;
}

// Prefer per-agent settings so tasks inherit the correct agent defaults;
// fall back to legacy workspace settings for older configs.
export function resolveWorkspaceAISettings(
  workspace: {
    aiSettingsByAgent?: Record<string, ResolvedWorkspaceAiSettings>;
    aiSettings?: ResolvedWorkspaceAiSettings;
  },
  agentId: string | undefined
): ResolvedWorkspaceAiSettings | undefined {
  const normalizedAgentId =
    typeof agentId === "string" && agentId.trim().length > 0
      ? normalizeAgentId(agentId, "")
      : undefined;
  return (
    (normalizedAgentId ? workspace.aiSettingsByAgent?.[normalizedAgentId] : undefined) ??
    workspace.aiSettings
  );
}
