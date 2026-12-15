import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { createMuxMessage } from "@/common/types/message";
import { Config } from "@/node/config";
import { HistoryService } from "@/node/services/historyService";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import {
  backend,
  boundary,
  gate,
  type Hooks,
} from "@/node/services/historyService.foreignBackend.testHarness";
import { historyWriteLockPath } from "@/node/services/workspaceRemoval";
import * as fileLock from "@/node/utils/concurrency/fileLock";
import type { ProviderCacheHitModelRow } from "@/common/orpc/schemas/analytics";
import {
  ASSUMED_HISTORY_READ_BYTES_PER_MS,
  AnalyticsService,
  AnalyticsWorkerReplacedError,
  aggregateProviderCacheHitRows,
} from "./analyticsService";
import { crashingWorkspaceId, readAfterCloseFile } from "./stalledReaderWorker.testHarness";

describe("aggregateProviderCacheHitRows", () => {
  test("rolls model rows up to providers using weighted token ratios", () => {
    const rows: ProviderCacheHitModelRow[] = [
      {
        model: "openai:gpt-4o",
        cached_tokens: 20,
        total_prompt_tokens: 100,
        response_count: 4,
      },
      {
        model: "openai:gpt-4.1",
        cached_tokens: 30,
        total_prompt_tokens: 60,
        response_count: 3,
      },
      {
        model: "anthropic:claude-sonnet-4-5",
        cached_tokens: 24,
        total_prompt_tokens: 40,
        response_count: 2,
      },
    ];

    expect(aggregateProviderCacheHitRows(rows)).toEqual([
      {
        provider: "anthropic",
        cacheHitRatio: 0.6,
        responseCount: 2,
      },
      {
        provider: "openai",
        cacheHitRatio: 0.3125,
        responseCount: 7,
      },
    ]);
  });

  test("buckets missing or malformed model providers under unknown", () => {
    const rows: ProviderCacheHitModelRow[] = [
      {
        model: "",
        cached_tokens: 10,
        total_prompt_tokens: 20,
        response_count: 1,
      },
      {
        model: "unknown",
        cached_tokens: 10,
        total_prompt_tokens: 0,
        response_count: 2,
      },
      {
        model: "custom-model-without-provider",
        cached_tokens: 5,
        total_prompt_tokens: 10,
        response_count: 1,
      },
    ];

    expect(aggregateProviderCacheHitRows(rows)).toEqual([
      {
        provider: "unknown",
        cacheHitRatio: 25 / 30,
        responseCount: 4,
      },
    ]);
  });

  test("normalizes gateway model prefixes before provider grouping", () => {
    const rows: ProviderCacheHitModelRow[] = [
      {
        model: "openrouter:openai/gpt-4.1",
        cached_tokens: 12,
        total_prompt_tokens: 30,
        response_count: 2,
      },
    ];

    expect(aggregateProviderCacheHitRows(rows)).toEqual([
      {
        provider: "openai",
        cacheHitRatio: 0.4,
        responseCount: 2,
      },
    ]);
  });
});

describe("AnalyticsService.dispose", () => {
  test("waits for the worker to exit after posting shutdown so DuckDB closes before process exit", async () => {
    const service = new AnalyticsService({ rootDir: "/tmp/unused" } as unknown as Config);
    const fakeWorker = new EventEmitter() as EventEmitter & {
      postMessage: (message: unknown) => void;
      unref: () => void;
    };
    const posted: unknown[] = [];
    fakeWorker.postMessage = (message: unknown) => {
      posted.push(message);
    };
    fakeWorker.unref = () => undefined;
    (service as unknown as { worker: unknown }).worker = fakeWorker;

    let disposed = false;
    const disposePromise = service.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(posted).toEqual([{ type: "shutdown" }]);
    // The worker is still closing DuckDB: dispose must not resolve yet.
    expect(disposed).toBe(false);

    fakeWorker.emit("exit", 0);
    await disposePromise;
    expect(disposed).toBe(true);
  });

  test("dispose does not wait on a worker that already exited", async () => {
    const service = new AnalyticsService({ rootDir: "/tmp/unused" } as unknown as Config);
    const fakeWorker = new EventEmitter() as EventEmitter & {
      postMessage: (message: unknown) => void;
      unref: () => void;
    };
    fakeWorker.postMessage = () => undefined;
    fakeWorker.unref = () => undefined;
    const internals = service as unknown as {
      worker: unknown;
      onWorkerExit: (code: number) => void;
    };
    internals.worker = fakeWorker;
    fakeWorker.on("exit", internals.onWorkerExit);
    // The worker crashed earlier; nothing is left to close and no exit event will follow.
    fakeWorker.emit("exit", 1);

    let disposed = false;
    const disposePromise = service.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toBe(true);
    await disposePromise;
  });
});

// The ETL runs on the analytics worker, which may take no lock of its own: the main thread pins
// each workspace's history pair and lends the worker its descriptors.
describe("AnalyticsService history reads on its worker", () => {
  const workspaceId = "ws-history-pair";
  let root: string;
  let config: Config;
  let sessionDir: string;
  let hooks: Hooks;
  let other: HistoryService;
  let service: AnalyticsService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mux-analytics-pair-"));
    config = new Config(root);
    sessionDir = path.join(config.sessionsDir, workspaceId);
    hooks = {};
    other = backend(config, workspaceId, hooks);
    const usage = (inputTokens: number) => ({
      model: "anthropic:claude-sonnet-4-20250514",
      usage: { inputTokens, outputTokens: 5, totalTokens: inputTokens + 5 },
    });
    // The archive holds u1 and a1, chat.jsonl C1, u2 and a2.
    for (const message of [
      createMuxMessage("u1", "user", "first"),
      createMuxMessage("a1", "assistant", "first reply", usage(11)),
      boundary("C1"),
      createMuxMessage("u2", "user", "second"),
      createMuxMessage("a2", "assistant", "second reply", usage(33)),
    ]) {
      expect((await other.appendToHistory(workspaceId, message)).success).toBe(true);
    }
  });

  afterEach(async () => {
    await service.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Runs after every task queued before it, as the worker runs tasks in order. */
  const inputTokens = async () =>
    (
      await service.executeRawQuery(
        `SELECT input_tokens FROM events WHERE workspace_id = '${workspaceId}' ORDER BY input_tokens`
      )
    ).rows.map((row) => Number(row.input_tokens));

  test("counts each assistant row once while another backend rotates", async () => {
    service = new AnalyticsService(config);
    service.setHistoryService(new HistoryService(config));
    expect(await inputTokens()).toEqual([11, 33]);

    // The other backend's boundary C2 seals C1, u2 and a2. It stops after appending them to the
    // archive, before it rewrites chat.jsonl without them, and goes on once the ingest has asked
    // for the history write lock, which it holds until that rewrite.
    const step = gate();
    hooks.afterClose = (file, flags) =>
      file === path.join(sessionDir, "chat-archive.jsonl") && flags === "a+"
        ? step.pass()
        : undefined;
    const rotation = other.appendToHistory(workspaceId, boundary("C2"));
    await step.reached;
    const asked = Promise.withResolvers<void>();
    const acquire = fileLock.acquireProcessFileLock;
    const lockRequests = spyOn(fileLock, "acquireProcessFileLock").mockImplementation((options) => {
      if (options.lockPath === historyWriteLockPath(root, workspaceId)) asked.resolve();
      return acquire(options);
    });
    try {
      service.ingestWorkspace(workspaceId, sessionDir);
      const ingested = inputTokens();
      await Promise.race([ingested, asked.promise]);
      step.release();
      expect((await rotation).success).toBe(true);
      expect(await ingested).toEqual([11, 33]);
    } finally {
      lockRequests.mockRestore();
    }
  });

  // On Windows a lent pair holds its workspace's history write lock, which every append of that
  // workspace waits for: a rebuild that had every workspace's pair lent at once held the last one
  // while the worker read all the others.
  test("lends the worker one pair at a time, even in a rebuild", async () => {
    for (const id of ["ws-history-pair-b", "ws-history-pair-c"]) {
      const result = await new HistoryService(config).appendToHistory(
        id,
        createMuxMessage(`${id}-a`, "assistant", "reply", {
          model: "anthropic:claude-sonnet-4-20250514",
          usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
        })
      );
      expect(result.success).toBe(true);
    }
    service = new AnalyticsService(config);
    const history = new HistoryService(config);
    const leases = { open: 0, mostOpen: 0, lent: 0 };
    service.setHistoryService({
      pinnedReadsReleaseLock: history.pinnedReadsReleaseLock,
      withHistoryPairDescriptors: (id, read) =>
        history.withHistoryPairDescriptors(id, async (pair) => {
          leases.open += 1;
          leases.lent += 1;
          leases.mostOpen = Math.max(leases.mostOpen, leases.open);
          try {
            return await read(pair);
          } finally {
            leases.open -= 1;
          }
        }),
    });
    await service.executeRawQuery("SELECT 1");
    leases.lent = 0;

    await service.rebuildAll();
    expect(leases).toEqual({ open: 0, mostOpen: 1, lent: 3 });
  });

  /**
   * A service whose worker stalls in the read of the first pair it gets (or crashes on it), with a
   * 200 ms lease unless `leaseTimeoutMs` is null (the lease the lock rule of `history` gives).
   */
  function stallingService(
    options: { history?: HistoryService; leaseTimeoutMs?: number | null } = {}
  ) {
    const leaseTimeoutMs = options.leaseTimeoutMs === undefined ? 200 : options.leaseTimeoutMs;
    service = new AnalyticsService(config, {
      ...(leaseTimeoutMs === null ? {} : { historyPairLeaseTimeoutMs: leaseTimeoutMs }),
      workerPath: path.join(import.meta.dir, "stalledReaderWorker.testHarness.ts"),
    });
    const history = options.history ?? new HistoryService(config);
    const lease = {
      lent: Promise.withResolvers<void>(),
      closed: Promise.withResolvers<void>(),
      isClosed: false,
    };
    service.setHistoryService({
      pinnedReadsReleaseLock: history.pinnedReadsReleaseLock,
      withHistoryPairDescriptors: (id, read) =>
        history
          .withHistoryPairDescriptors(id, (pair) => {
            lease.lent.resolve();
            return read(pair);
          })
          .finally(() => {
            lease.isClosed = true;
            lease.closed.resolve();
          }),
    });
    const threadOf = async () => (await service.executeRawQuery("SELECT 1")).rows[0]?.threadId;
    const readAfterClose = () =>
      fs.promises.access(path.join(sessionDir, readAfterCloseFile)).then(
        () => "read after close",
        () => "none"
      );
    return { lease, threadOf, readAfterClose };
  }

  // The worker's descriptors close only once it can no longer read them: once closed, their
  // numbers go to the next files this process opens, and its reads would return their bytes.
  test("a worker stalled in a read keeps its pair until it exits, and the next request gets a fresh worker", async () => {
    const { lease, threadOf, readAfterClose } = stallingService();
    const stalledThread = await threadOf();

    service.ingestWorkspace(workspaceId, sessionDir);
    const queued = threadOf();
    await lease.lent.promise;
    // The lease runs out while the worker reads, and the worker's tasks fail.
    expect(
      await queued.then(
        () => "answered",
        () => "failed"
      )
    ).toBe("failed");
    await lease.closed.promise;

    expect(await readAfterClose()).toBe("none");
    const freshThread = await threadOf();
    expect(freshThread).toBeDefined();
    expect(freshThread).not.toBe(stalledThread);
  });

  test("dispose closes the pair a worker holds once the worker has exited", async () => {
    const { lease, threadOf, readAfterClose } = stallingService();
    await threadOf();
    service.ingestWorkspace(workspaceId, sessionDir);
    await lease.lent.promise;

    await service.dispose();
    expect(lease.isClosed).toBe(true);
    expect(await readAfterClose()).toBe("none");
  });

  test("a worker that crashes while it holds a pair leaves it closed", async () => {
    const { lease, threadOf } = stallingService();
    await threadOf();
    service.ingestWorkspace(
      crashingWorkspaceId,
      path.join(config.sessionsDir, crashingWorkspaceId)
    );
    await lease.lent.promise;

    await lease.closed.promise;
    expect(
      await threadOf().then(
        () => "answered",
        () => "failed"
      )
    ).toBe("failed");
  });

  // On Windows the pinned pair holds the history write lock until the worker gives it back, and
  // every append of the workspace, from either backend, fails once it has waited
  // HISTORY_WRITE_LOCK_TIMEOUT_MS for that lock.
  test("with the lock held for the whole lease, a stalled worker is replaced before another backend's append times out", async () => {
    const { lease, threadOf, readAfterClose } = stallingService({
      history: new HistoryService(config, nodeSessionFiles, nodeSessionLocks, {
        pinnedReadsReleaseLock: false,
      }),
      leaseTimeoutMs: null,
    });
    await threadOf();
    service.ingestWorkspace(workspaceId, sessionDir);
    await lease.lent.promise;

    const appended = await other.appendToHistory(
      workspaceId,
      createMuxMessage("u3", "user", "third")
    );
    expect(appended.success ? "appended" : appended.error).toBe("appended");
    // It got the lock only once the stalled worker's pair had closed.
    expect(lease.isClosed).toBe(true);
    expect(await readAfterClose()).toBe("none");
  }, 20_000);

  // A lock-holding lease that runs out replaces the worker, so a pair too large to read within
  // its lease would replace the worker on every ingest and fail analytics for every workspace.
  test("with the lock held for the whole lease, a pair too large to read in half the lease is read by path, and the rest of a rebuild reads pinned pairs", async () => {
    const small = "ws-history-pair-small";
    const appended = await new HistoryService(config).appendToHistory(
      small,
      createMuxMessage(`${small}-a`, "assistant", "reply", {
        model: "anthropic:claude-sonnet-4-20250514",
        usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
      })
    );
    expect(appended.success).toBe(true);
    // Once a pair is pinned, its chat.jsonl is replaced on disk by a copy whose assistant row
    // counts other input tokens: a pinned read still sees the old file, a read by path the new one.
    const swaps = new Map<string, () => Promise<void>>();
    const swapOnPin = async (id: string, from: number, to: number) => {
      const chatPath = path.join(config.sessionsDir, id, "chat.jsonl");
      const text = await fs.promises.readFile(chatPath, "utf-8");
      const swapped = text.replace(`"inputTokens":${from},`, `"inputTokens":${to},`);
      expect(swapped).not.toBe(text);
      return async () => {
        await fs.promises.writeFile(`${chatPath}.swap`, swapped);
        await fs.promises.rename(`${chatPath}.swap`, chatPath);
      };
    };
    const leaseTimeoutMs = 400;
    const swapSmall = await swapOnPin(small, 7, 99);
    const swapLarge = await swapOnPin(workspaceId, 33, 55);
    // Over the bytes half the lease reads at the assumed speed, under those the whole lease reads.
    await fs.promises.truncate(
      path.join(sessionDir, "chat.jsonl"),
      0.75 * leaseTimeoutMs * ASSUMED_HISTORY_READ_BYTES_PER_MS
    );
    service = new AnalyticsService(config, { historyPairLeaseTimeoutMs: leaseTimeoutMs });
    const history = new HistoryService(config, nodeSessionFiles, nodeSessionLocks, {
      pinnedReadsReleaseLock: false,
    });
    service.setHistoryService({
      pinnedReadsReleaseLock: history.pinnedReadsReleaseLock,
      withHistoryPairDescriptors: (id, read) =>
        history.withHistoryPairDescriptors(id, async (pair) => {
          const swap = swaps.get(id);
          swaps.delete(id);
          await swap?.();
          return read(pair);
        }),
    });
    await service.executeRawQuery("SELECT 1");
    swaps.set(small, swapSmall);
    swaps.set(workspaceId, swapLarge);

    // A replaced worker would fail the rebuild.
    expect(await service.rebuildAll()).toEqual({ success: true, workspacesIngested: 2 });
    const tokensOf = async (id: string) =>
      (
        await service.executeRawQuery(
          `SELECT input_tokens FROM events WHERE workspace_id = '${id}' ORDER BY input_tokens`
        )
      ).rows.map((row) => Number(row.input_tokens));
    expect(await tokensOf(small)).toEqual([7]);
    expect(await tokensOf(workspaceId)).toEqual([11, 55]);
  });

  // The worker opens an unpinned pair by path as soon as it hears of it, so it hears of it only
  // once the pin has closed the pair and released the history write lock.
  test("the worker hears of a pair too large to lend only after its pin has closed and released the lock", async () => {
    const leaseTimeoutMs = 400;
    await fs.promises.truncate(
      path.join(sessionDir, "chat.jsonl"),
      0.75 * leaseTimeoutMs * ASSUMED_HISTORY_READ_BYTES_PER_MS
    );
    service = new AnalyticsService(config, { historyPairLeaseTimeoutMs: leaseTimeoutMs });
    const history = new HistoryService(config, nodeSessionFiles, nodeSessionLocks, {
      pinnedReadsReleaseLock: false,
    });
    let pinsOpen = 0;
    service.setHistoryService({
      pinnedReadsReleaseLock: history.pinnedReadsReleaseLock,
      withHistoryPairDescriptors: (id, read) => {
        pinsOpen += 1;
        return history.withHistoryPairDescriptors(id, read).finally(() => {
          pinsOpen -= 1;
        });
      },
    });
    const lockPath = historyWriteLockPath(root, workspaceId);
    const heard: Array<{ pinsOpen: number; lockFile: boolean }> = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the original, kept before the spy replaces it, is applied to the worker below.
    const post = Worker.prototype.postMessage;
    const posts = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker["postMessage"]>
    ) {
      const message: unknown = args[0];
      if (typeof message === "object" && message !== null && "unpinned" in message) {
        // eslint-disable-next-line local/no-sync-fs-methods -- the lock file must be seen as it is when the reply is posted; an async stat would race the release.
        heard.push({ pinsOpen, lockFile: fs.existsSync(lockPath) });
      }
      post.apply(this, args);
    });
    try {
      expect(await service.rebuildAll()).toEqual({ success: true, workspacesIngested: 1 });
      expect(await inputTokens()).toEqual([11, 33]);
    } finally {
      posts.mockRestore();
    }
    // The startup sync and the rebuild each read the pair by path.
    expect(heard).toEqual([
      { pinsOpen: 0, lockFile: false },
      { pinsOpen: 0, lockFile: false },
    ]);
  });

  // A lease that runs out in a new worker's startup sync replaces that worker while startWorker
  // waits on the sync, which it survives: the request that started it then finds no worker.
  test("a request whose new worker is replaced in its startup sync gets a retryable error", async () => {
    service = new AnalyticsService(config, { historyPairLeaseTimeoutMs: 1 });
    service.setHistoryService(new HistoryService(config));
    // A sparse 64 MB at the end of chat.jsonl, which the worker reads for longer than the lease.
    await fs.promises.truncate(path.join(sessionDir, "chat.jsonl"), 64 * 1024 * 1024);

    const failed = await service.executeRawQuery("SELECT 1").then(
      () => null,
      (error: unknown) => error
    );
    expect(failed).toBeInstanceOf(AnalyticsWorkerReplacedError);

    // With no history left to read, the retry runs on a fresh worker.
    await fs.promises.rm(sessionDir, { recursive: true, force: true });
    expect((await service.executeRawQuery("SELECT 1 AS one")).rowCount).toBe(1);
  });
});
