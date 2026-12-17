export const MAX_IDLE_CLEANUP_HOURS = 720;
export const WORKTREE_CLEANUP_MODES = ["manual", "on-archive", "idle"] as const;

export type WorktreeCleanupMode = (typeof WORKTREE_CLEANUP_MODES)[number];

export const DEFAULT_WORKTREE_CLEANUP_MODE: WorktreeCleanupMode = "manual";

export function isWorktreeCleanupMode(value: unknown): value is WorktreeCleanupMode {
  return typeof value === "string" && (WORKTREE_CLEANUP_MODES as readonly string[]).includes(value);
}

/**
 * Effective cleanup mode of a project config: legacy configs without the field, and any
 * persisted junk value, mean "manual" (only the explicit archived-rows action runs).
 */
export function resolveWorktreeCleanupMode(
  value: WorktreeCleanupMode | null | undefined
): WorktreeCleanupMode {
  return isWorktreeCleanupMode(value) ? value : DEFAULT_WORKTREE_CLEANUP_MODE;
}

export function idleCleanupDue(
  hours: number | null | undefined,
  recency: number | undefined,
  now: number
): boolean {
  if (hours == null || !Number.isInteger(hours) || hours < 1 || hours > MAX_IDLE_CLEANUP_HOURS)
    return false;
  return recency != null && recency > 0 && now - recency >= hours * 60 * 60 * 1000;
}
