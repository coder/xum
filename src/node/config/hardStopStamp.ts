import type { Workspace } from "@/common/types/project";

/**
 * Load and save repair of Workspace.hardStoppedAt: a value that is no parsable time (a hand
 * edit, corruption) is dropped, so it reads as no Stop, as an older build's row does. A creator
 * left quiet by a bad value would miss its wakes until its next user send.
 */
export function normalizeHardStopStamp(workspace: Workspace): Workspace {
  if (!Object.hasOwn(workspace, "hardStoppedAt")) return workspace;
  if (hardStopTimeOf(workspace) != null) return workspace;
  const { hardStoppedAt: _dropped, ...rest } = workspace;
  return rest;
}

/** The stamp a rewrite of an existing row keeps from it, and no key when it has none. */
export function keptHardStopStamp(row: Workspace): { hardStoppedAt?: string } {
  return hardStopTimeOf(row) != null ? { hardStoppedAt: row.hardStoppedAt } : {};
}

/** The time of a row's hard Stop in milliseconds, when it carries a valid one. */
export function hardStopTimeOf(row: Pick<Workspace, "hardStoppedAt">): number | undefined {
  const value: unknown = row.hardStoppedAt;
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}
