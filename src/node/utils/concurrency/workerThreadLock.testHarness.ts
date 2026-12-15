/**
 * A worker thread that asks for a lock. lockOnWorkerThread runs this file as that worker; there it
 * posts a WorkerThreadLockOutcome and keeps any lock it took until the test terminates it.
 */
import { parentPort, Worker, workerData } from "node:worker_threads";
import { getErrorMessage } from "@/common/utils/errors";
import { acquireProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { acquireCrossProcessLock } from "@/node/utils/main/crossProcessLock";

export interface WorkerThreadLockRequest {
  kind: "file" | "record";
  lockPath: string;
}

export type WorkerThreadLockOutcome = { kind: "acquired" } | { kind: "refused"; message: string };

/** What a worker thread of this process gets when it asks for the lock at `lockPath`. */
export async function lockOnWorkerThread(
  request: WorkerThreadLockRequest
): Promise<WorkerThreadLockOutcome> {
  const worker = new Worker(__filename, { workerData: request });
  try {
    return await new Promise<WorkerThreadLockOutcome>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
  } finally {
    await worker.terminate();
  }
}

async function take({ kind, lockPath }: WorkerThreadLockRequest): Promise<void> {
  if (kind === "file") {
    await acquireProcessFileLock({ lockPath, timeoutMs: 2_000, label: "worker thread lock" });
  } else {
    await acquireCrossProcessLock({
      lockPath,
      acquireTimeoutMs: 2_000,
      staleMs: 60_000,
      timeoutMessage: "worker thread lock is held",
    });
  }
}

if (parentPort !== null) {
  const port = parentPort;
  take(workerData as WorkerThreadLockRequest).then(
    () => port.postMessage({ kind: "acquired" } satisfies WorkerThreadLockOutcome),
    (error: unknown) =>
      port.postMessage({
        kind: "refused",
        message: getErrorMessage(error),
      } satisfies WorkerThreadLockOutcome)
  );
}
