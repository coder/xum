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
 * Whether the workspace or one of its agent-task ancestors is workflow-owned or a best-of
 * candidate. task_send_message refuses such a sender and such a target whoever the other end is
 * (TaskService.refusePeerSendByIsolation): workflow tasks hand results to the workflow journal,
 * and candidates stay independent of the parent that picks among them. So the prompt of such a
 * task names no creator to message.
 */
export function isMessagingIsolatedUsingIndex(
  index: AgentTaskIndex,
  workspaceId: string,
  legacyBestOfGroup: (workspaceId: string) => unknown
): boolean {
  let current = workspaceId;
  // Same depth bound as isDescendantAgentTaskUsingParentById; a cycle in damaged config ends it.
  for (let depth = 0; depth < 32; depth++) {
    const entry = index.byId.get(current);
    if (entry == null) return false;
    if (entry.workflowTask != null || (entry.bestOf ?? legacyBestOfGroup(current)) != null) {
      return true;
    }
    const parent = index.parentById.get(current);
    if (parent == null) return false;
    current = parent;
  }
  return false;
}

export function isDescendantAgentTaskUsingParentById(
  parentById: Map<string, string>,
  ancestorWorkspaceId: string,
  taskId: string
): boolean {
  let current = taskId;
  for (let i = 0; i < 32; i++) {
    const parent = parentById.get(current);
    if (!parent) return false;
    if (parent === ancestorWorkspaceId) return true;
    current = parent;
  }

  throw new Error(
    `isDescendantAgentTaskUsingParentById: possible parentWorkspaceId cycle starting at ${taskId}`
  );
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
  // Same depth bound as isDescendantAgentTaskUsingParentById, but best effort: a cycle in
  // damaged config yields no child instead of throwing into a resume.
  for (let depth = 0; depth < 32; depth++) {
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

  const stack: string[] = [...(index.childrenByParent.get(workspaceId) ?? [])];
  while (stack.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
    const next = stack.pop()!;
    const entry = index.byId.get(next);
    if (entry != null && isActiveAgentTaskEntry(entry, isStreaming)) {
      return true;
    }
    const children = index.childrenByParent.get(next);
    if (children) {
      for (const child of children) {
        stack.push(child);
      }
    }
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
