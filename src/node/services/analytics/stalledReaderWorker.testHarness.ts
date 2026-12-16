/**
 * An analytics worker whose ingest stalls in the middle of reading its history pair: on "ingest"
 * it asks for the pair and reads its first byte over and over, never giving the pair back, and
 * like the real worker it runs no task while another one runs. It answers other tasks at once, and
 * exits on shutdown (after reading on for a while when stalled). A read that fails, or a descriptor that names another file,
 * means the main thread closed the pair under it; the worker then writes `readAfterCloseFile` in the
 * ingest's session dir. An ingest of `crashingWorkspaceId` throws when its pair arrives, which
 * ends the worker with an error. A query answers with this worker's thread id.
 */
import * as fs from "node:fs";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import * as path from "node:path";
import { parentPort, threadId } from "node:worker_threads";
import { getErrorMessage } from "@/common/utils/errors";
import type { HistoryPairGrant, HistoryPairRequest } from "./historyPairMessages";

export const readAfterCloseFile = "read-after-close";
export const crashingWorkspaceId = "ws-crashes-on-its-pair";

interface Task {
  messageId: number;
  taskName: string;
  data: { workspaceId?: string; sessionDir?: string };
}

const read = promisify(fs.read);
const fstat = promisify(fs.fstat);

/** Reads the pair's first byte until the read fails. */
async function stallInRead(grant: HistoryPairGrant, sessionDir: string): Promise<void> {
  if (!("pair" in grant) || grant.pair.chat === null) return;
  const { fd, dev, ino } = grant.pair.chat;
  const byte = Buffer.alloc(1);
  for (;;) {
    try {
      await read(fd, byte, 0, 1, 0);
      const stat = await fstat(fd);
      if (stat.dev !== dev || stat.ino !== ino)
        throw new Error("the descriptor names another file");
    } catch (error) {
      await writeFile(path.join(sessionDir, readAfterCloseFile), getErrorMessage(error));
      return;
    }
  }
}

/** The session dir of the ingest that stalls, once one has started. */
let sessionDirOfStall: string | null = null;
const port = parentPort;
port?.on("message", (message: Task | HistoryPairGrant | { type: "shutdown" }) => {
  if ("type" in message && message.type === "shutdown") {
    // A stalled task ends before the worker exits, as the real worker's queue runs it first.
    setTimeout(() => process.exit(0), sessionDirOfStall === null ? 0 : 100);
    return;
  }
  if ("type" in message) {
    if (sessionDirOfStall === null) return;
    if (path.basename(sessionDirOfStall) === crashingWorkspaceId) {
      throw new Error("the worker crashed while it held a pair");
    }
    void stallInRead(message, sessionDirOfStall);
    return;
  }
  if (sessionDirOfStall !== null) return;
  if (message.taskName === "ingest") {
    const { workspaceId, sessionDir } = message.data;
    if (workspaceId === undefined || sessionDir === undefined) return;
    sessionDirOfStall = sessionDir;
    port.postMessage({
      type: "openHistoryPair",
      pairId: 0,
      workspaceId,
      sessionDir,
    } satisfies HistoryPairRequest);
    return;
  }
  port.postMessage({
    messageId: message.messageId,
    result: message.taskName === "rawQuery" ? { rows: [{ threadId }] } : null,
  });
});
