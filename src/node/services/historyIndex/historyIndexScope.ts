import * as path from "node:path";
import type { ProjectsConfig, Workspace } from "@/common/types/project";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { projectPathOfEntry } from "@/node/config";
import type { ScopeEntry, SessionMeta } from "./historyIndexStore";

/**
 * Every registered workspace as an index scope entry, archived and sub-agent workspaces
 * included. A workspace belongs to the project its metadata reports (projectPathOfEntry, the
 * analytics attribution): its first project for a multi-project row, its own path for a scratch
 * chat, so each scratch chat is a project of one.
 */
export function allScopeEntries(
  projects: ProjectsConfig["projects"],
  sessionsDir: string
): ScopeEntry[] {
  const entries = new Map<string, ScopeEntry>();
  for (const [configProjectPath, project] of projects) {
    for (const workspace of project.workspaces) {
      const workspaceId = workspace.id;
      if (!workspaceId || entries.has(workspaceId)) continue;
      entries.set(workspaceId, {
        workspaceId,
        sessionDir: path.join(sessionsDir, workspaceId),
        meta: sessionMetaOf(configProjectPath, workspace),
      });
    }
  }
  return [...entries.values()];
}

// Config leaves unset fields out; the index stores them as SQL NULL.
const orNull = (value: string | undefined): string | null => value ?? null;

function sessionMetaOf(configProjectPath: string, workspace: Workspace): SessionMeta {
  const archived = isWorkspaceArchived(workspace.archivedAt, workspace.unarchivedAt);
  return {
    projectPath: projectPathOfEntry(configProjectPath, workspace),
    title: orNull(workspace.title),
    name: orNull(workspace.name),
    agentId: orNull(workspace.agentId ?? workspace.agentType),
    parentWorkspaceId: orNull(workspace.parentWorkspaceId),
    createdAt: orNull(workspace.createdAt),
    archivedAt: archived ? orNull(workspace.archivedAt) : null,
  };
}

/** The workspaces of the caller's project, the caller included; null when config lacks it. */
export function projectScopeOf(
  entries: readonly ScopeEntry[],
  callerWorkspaceId: string
): ScopeEntry[] | null {
  const caller = entries.find((entry) => entry.workspaceId === callerWorkspaceId);
  if (caller == null) return null;
  return entries.filter((entry) => entry.meta.projectPath === caller.meta.projectPath);
}
