import { parentPort } from "node:worker_threads";
import assert from "@/common/utils/assert";
import { getErrorMessage } from "@/common/utils/errors";
import { listIndexedSessions, readIndexedParts, searchIndex } from "./historyIndexQueries";
import type {
  HistoryIndexRequests,
  HistoryIndexTask,
  HistoryIndexWorkerRequest,
  HistoryIndexWorkerResponse,
} from "./historyIndexProtocol";
import { HistoryIndexStore, type Coverage, type ScopeEntry } from "./historyIndexStore";

/**
 * The only owner of the history index database. Requests run one at a time on this thread, so a
 * query never interleaves with a catch-up and never sees one half applied.
 */

let store: HistoryIndexStore | null = null;

// dry-duplicate-ok: an init-order guard like analyticsWorker's getConn, over another database.
function openStore(): HistoryIndexStore {
  assert(store, "history index worker used before init");
  return store;
}

type Handlers = {
  [T in HistoryIndexTask]: (
    data: HistoryIndexRequests[T]["request"]
  ) => HistoryIndexRequests[T]["response"];
};

/**
 * Catches the request's scope up, then answers from the sessions that are current only: a
 * session the budget left pending can still hold rows from before its latest reset or /clear.
 */
function answerFromCurrent<T>(
  data: { scope: ScopeEntry[]; budgetMs: number },
  query: (workspaceIds: string[]) => T
): T & { coverage: Coverage } {
  const { coverage, current } = openStore().catchUp(data.scope, data.budgetMs);
  return { coverage, ...query(current) };
}

const handlers: Handlers = {
  init: (data) => {
    store?.close();
    store = HistoryIndexStore.open(data.dbPath);
    return null;
  },
  catchUp: (data) => openStore().catchUp(data.scope, data.budgetMs).coverage,
  search: (data) =>
    answerFromCurrent(data, (workspaceIds) =>
      searchIndex(openStore(), { ...data.params, workspaceIds })
    ),
  listSessions: (data) =>
    answerFromCurrent(data, (workspaceIds) =>
      listIndexedSessions(openStore(), { ...data.params, workspaceIds })
    ),
  read: (data) => {
    assert(
      data.scope.some((entry) => entry.workspaceId === data.params.workspaceId),
      "a read targets a workspace in its scope"
    );
    return answerFromCurrent(data, (workspaceIds) =>
      workspaceIds.includes(data.params.workspaceId)
        ? readIndexedParts(openStore(), data.params)
        : { parts: [], hasMore: false }
    );
  },
  remove: (data) => {
    openStore().remove(data.workspaceIds);
    return null;
  },
  retain: (data) => {
    openStore().retain(data.workspaceIds);
    return null;
  },
  shutdown: () => {
    store?.close();
    store = null;
    return null;
  },
};

function handle(request: HistoryIndexWorkerRequest): HistoryIndexWorkerResponse {
  try {
    const handler = handlers[request.task] as (data: unknown) => unknown;
    return { messageId: request.messageId, result: handler(request.data) };
  } catch (error) {
    return {
      messageId: request.messageId,
      error: {
        message: getErrorMessage(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
    };
  }
}

assert(parentPort, "historyIndexWorker must run in a worker thread");
const port = parentPort;
port.on("message", (request: HistoryIndexWorkerRequest) => {
  port.postMessage(handle(request));
  // The thread ends once the database is closed; the parent waits for this exit, and
  // terminates a thread still busy when its shutdown grace runs out.
  if (request.task === "shutdown") process.exit(0);
});
