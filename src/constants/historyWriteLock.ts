/**
 * Generous bound on waiting for a foreign backend's write: legitimate holds
 * are one append or one read+replace of the active file (ms). A timeout
 * fails the mutation visibly instead of corrupting history. The lockfile
 * itself lives OUTSIDE the session directory (r63, historyWriteLockPath) so
 * workspace removal can hold it across its tombstone+delete critical section.
 */
export const HISTORY_WRITE_LOCK_TIMEOUT_MS = 10_000;
