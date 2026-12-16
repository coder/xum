export const STARTUP_RECOVERY_MAX_READ_ATTEMPTS = 4;
export const STARTUP_RECOVERY_READ_BASE_DELAY_MS = 1_000;
export const STARTUP_RECOVERY_READ_MAX_DELAY_MS = 30_000;
// Leave room for retries without blocking application startup on an unavailable session.
export const STARTUP_RECOVERY_PROBE_TIMEOUT_MS = 15_000;
/**
 * How many persisted hard Stops (Workspace.hardStoppedAt) startup reads back at once, each one
 * history scan of its row. A hard Stop stamps every owner it stops, so a large tree means many
 * stamps: a few at a time keeps the file handles and the disk reads of startup small, while a
 * row whose history never answers holds one of them until its scan settles (a scan cannot be
 * cancelled), while startup waits for it at most STARTUP_RECOVERY_PROBE_TIMEOUT_MS.
 */
export const STARTUP_HARD_STOP_READ_CONCURRENCY = 4;
