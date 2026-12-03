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
import { HistoryIndexStore } from "./historyIndexStore";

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

const ids = (scope: ReadonlyArray<{ workspaceId: string }>) =>
  scope.map((entry) => entry.workspaceId);

const handlers: Handlers = {
  init: (data) => {
    store?.close();
    store = HistoryIndexStore.open(data.dbPath);
    return null;
  },
  catchUp: (data) => openStore().catchUp(data.scope, data.budgetMs),
  search: (data) => {
    const coverage = openStore().catchUp(data.scope, data.budgetMs);
    return {
      coverage,
      ...searchIndex(openStore(), { ...data.params, workspaceIds: ids(data.scope) }),
    };
  },
  listSessions: (data) => {
    const coverage = openStore().catchUp(data.scope, data.budgetMs);
    return {
      coverage,
      ...listIndexedSessions(openStore(), { ...data.params, workspaceIds: ids(data.scope) }),
    };
  },
  read: (data) => {
    assert(
      data.scope.some((entry) => entry.workspaceId === data.params.workspaceId),
      "a read targets a workspace in its scope"
    );
    const coverage = openStore().catchUp(data.scope, data.budgetMs);
    return { coverage, ...readIndexedParts(openStore(), data.params) };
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
});
