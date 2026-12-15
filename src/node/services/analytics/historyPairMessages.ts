import type { HistoryPairDescriptors } from "@/node/services/historyService";

/**
 * The lease of a history pair between the analytics worker and the main thread. Only the main
 * thread may hold the history write lock (assertLockOnMainThread), so the worker asks it to pin a
 * workspace's pair, reads the descriptors, and gives the pair back:
 * worker → HistoryPairRequest, main → HistoryPairGrant, worker → HistoryPairRelease.
 */
export interface HistoryPairRequest {
  type: "openHistoryPair";
  /** Chosen by the worker, unique among its requests. */
  pairId: number;
  workspaceId: string;
  sessionDir: string;
}

/**
 * The pinned pair; or `unpinned`, why the pair is too large to read within a lease that holds the
 * history write lock (the main thread has closed it, and the worker reads it by path under no lock,
 * as analytics did before pairs were pinned); or why the main thread could not pin it. No release
 * follows `unpinned` or `error`.
 */
export type HistoryPairGrant =
  | { type: "historyPair"; pairId: number; pair: HistoryPairDescriptors }
  | { type: "historyPair"; pairId: number; unpinned: string }
  | { type: "historyPair"; pairId: number; error: string };

/** The worker no longer reads the pair, so its descriptors may close. */
export interface HistoryPairRelease {
  type: "closeHistoryPair";
  pairId: number;
}
