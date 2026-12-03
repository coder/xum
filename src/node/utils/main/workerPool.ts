import assert from "node:assert";
import { Worker } from "node:worker_threads";
import { resolveWorkerScriptPath } from "@/node/utils/workerScriptPath";
import { log } from "@/node/services/log";
import type { EncodingName, TokenizerWorkerData } from "./tokenizer.worker";

interface WorkerRequest {
  messageId: number;
  taskName: string;
  data: unknown;
}

interface WorkerSuccessResponse {
  messageId: number;
  result: unknown;
}

interface WorkerErrorResponse {
  messageId: number;
  error: {
    message: string;
    stack?: string;
  };
}

type WorkerResponse = WorkerSuccessResponse | WorkerErrorResponse;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface EncodingWorker {
  worker: Worker;
  pending: Map<number, PendingRequest>;
  // Set once the worker dies (e.g., failed to load); later calls reject immediately.
  error: Error | null;
}

let messageIdCounter = 0;

// In production the worker sits beside this file in dist/; tests on Bun load the .ts source.
const workerPath = resolveWorkerScriptPath(__filename, "tokenizer.worker");

// One worker per encoding, spawned on first use: loading an encoding is seconds of synchronous CPU
// (o200k_base ~10 s), so a shared worker would block every other encoding's counts behind it (#4816).
const encodingWorkers = new Map<EncodingName, EncodingWorker>();

function spawnWorker(encoding: EncodingName): EncodingWorker {
  assert(!encodingWorkers.has(encoding), `Tokenizer worker for '${encoding}' already exists`);
  const workerData: TokenizerWorkerData = { encoding };
  const entry: EncodingWorker = {
    worker: new Worker(workerPath, { workerData }),
    pending: new Map(),
    error: null,
  };
  encodingWorkers.set(encoding, entry);

  const failAll = (error: Error) => {
    entry.error = error;
    for (const pending of entry.pending.values()) {
      pending.reject(error);
    }
    entry.pending.clear();
  };

  // Handle messages from worker
  entry.worker.on("message", (response: WorkerResponse) => {
    const pending = entry.pending.get(response.messageId);
    if (!pending) {
      log.error(`No pending promise for messageId ${response.messageId}`);
      return;
    }

    entry.pending.delete(response.messageId);

    if ("error" in response) {
      const error = new Error(response.error.message);
      error.stack = response.error.stack;
      pending.reject(error);
    } else {
      pending.resolve(response.result);
    }
  });

  // Handle worker errors
  entry.worker.on("error", (error: Error) => {
    log.error(`Tokenizer worker (${encoding}) error:`, error);
    failAll(error);
  });

  // Handle worker exit
  entry.worker.on("exit", (code) => {
    if (code !== 0) {
      log.error(`Tokenizer worker (${encoding}) stopped with exit code ${code}`);
      failAll(new Error(`Worker stopped with exit code ${code}`));
    }
  });

  // Don't block process exit
  entry.worker.unref();
  return entry;
}

/**
 * Run a task on the worker thread that serves `encoding`, spawning it on first use.
 * Spawning is synchronous here, so concurrent calls can never create two workers for one encoding.
 * @param encoding The encoding whose worker should run the task
 * @param taskName The name of the task to run (e.g., "countTokensBatch", "ready")
 * @param data The data to pass to the task
 * @returns A promise that resolves with the task result
 */
export function run<T>(encoding: EncodingName, taskName: string, data: unknown): Promise<T> {
  const entry = encodingWorkers.get(encoding) ?? spawnWorker(encoding);

  // If worker already died (e.g., failed to load), reject immediately
  // This prevents hanging promises when the worker is not available
  if (entry.error) {
    return Promise.reject(entry.error);
  }

  const messageId = messageIdCounter++;
  const request: WorkerRequest = { messageId, taskName, data };

  return new Promise<T>((resolve, reject) => {
    entry.pending.set(messageId, {
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    entry.worker.postMessage(request);
  });
}
