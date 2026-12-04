import type {
  IndexedPartRow,
  SearchHit,
  SearchParams,
  SessionCursor,
  SessionSummary,
} from "./historyIndexQueries";
import type { Coverage, HistoryIndexLimits, ScopeEntry } from "./historyIndexStore";

/**
 * Messages between HistoryIndexService (main thread) and historyIndexWorker.ts, which owns the
 * database. A query names its scope: the worker catches those sessions up within `budgetMs`
 * first, then answers from the index and reports how much of the scope it covered.
 */

interface ScopedRequest {
  scope: ScopeEntry[];
  budgetMs: number;
}

export interface HistoryIndexRequests {
  init: { request: { dbPath: string; limits?: HistoryIndexLimits }; response: null };
  // evicting (here and on each query): the size cap has work left, so the service schedules
  // more slices.
  catchUp: { request: ScopedRequest; response: { coverage: Coverage; evicting: boolean } };
  search: {
    request: ScopedRequest & { params: Omit<SearchParams, "workspaceIds"> };
    response: {
      coverage: Coverage;
      evicting: boolean;
      hits: SearchHit[];
      hasMore: boolean;
      match: "all" | "any";
    };
  };
  listSessions: {
    request: ScopedRequest & {
      params: {
        sinceMs?: number | null;
        untilMs?: number | null;
        after?: SessionCursor | null;
        limit: number;
      };
    };
    response: {
      coverage: Coverage;
      evicting: boolean;
      sessions: SessionSummary[];
      next: SessionCursor | null;
    };
  };
  read: {
    request: ScopedRequest & {
      params: {
        workspaceId: string;
        from: { seq: number; part: number };
        toSeq?: number | null;
        limit: number;
      };
    };
    response: { coverage: Coverage; evicting: boolean; parts: IndexedPartRow[]; hasMore: boolean };
  };
  remove: { request: { workspaceIds: string[] }; response: null };
  retain: { request: { workspaceIds: string[] }; response: null };
  shutdown: { request: Record<string, never>; response: null };
}

export type HistoryIndexTask = keyof HistoryIndexRequests;

export interface HistoryIndexWorkerRequest<T extends HistoryIndexTask = HistoryIndexTask> {
  messageId: number;
  task: T;
  data: HistoryIndexRequests[T]["request"];
}

export type HistoryIndexWorkerResponse =
  | { messageId: number; result: unknown }
  | { messageId: number; error: { message: string; stack?: string } };
