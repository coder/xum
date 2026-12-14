/**
 * Persisted LRU cache for archived-workspace storage measurements.
 *
 * Stores the WorkspaceStorageInfo record (not raw walk results) so ArchivedWorkspaces can show
 * cached byte counts immediately and prevent layout flash. A workspace's entry is removed when a
 * cleanup runs from the UI, so the next fetch reflects the freed space.
 *
 * TTL: 1 day (sizes move only on cleanup or writes; cleanup removes its own entry).
 * Max entries: WORKSPACE_STORAGE_CACHE_MAX_ENTRIES
 */

import { createLRUCache } from "@/browser/utils/lruCache";
import {
  WORKSPACE_STORAGE_CACHE_ENTRY_PREFIX,
  WORKSPACE_STORAGE_CACHE_INDEX_KEY,
  WORKSPACE_STORAGE_CACHE_MAX_ENTRIES,
} from "@/common/constants/storage";
import type { WorkspaceStorageInfo } from "@/common/orpc/schemas/workspace";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export const workspaceStorageCache = createLRUCache<WorkspaceStorageInfo>({
  entryPrefix: WORKSPACE_STORAGE_CACHE_ENTRY_PREFIX,
  indexKey: WORKSPACE_STORAGE_CACHE_INDEX_KEY,
  maxEntries: WORKSPACE_STORAGE_CACHE_MAX_ENTRIES,
  ttlMs: ONE_DAY_MS,
});
