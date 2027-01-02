import { ORPCError } from "@orpc/server";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  CliOriginSchema,
  CliReceiptSchema,
  CliRunSchema,
  CliSendSchema,
  CliStatusSchema,
  type CliOrigin,
  type CliOutcome,
  type CliReceipt,
} from "@/common/orpc/schemas/workspaceCli";
import { stableStringify } from "@/common/utils/stableStringify";
import type { ORPCContext } from "@/node/orpc/context";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { ensurePrivateDir, isErrnoWithCode } from "@/node/utils/fs";
import writeFileAtomic from "@/node/utils/writeFileAtomic";

export type CliServices = Pick<
  ORPCContext,
  | "config"
  | "workspaceService"
  | "taskService"
  | "aiService"
  | "historyService"
  | "initStateManager"
>;
export interface CliCallbacks {
  assertActive?: () => void;
  /** The run's workspace exists. From here on, a receipt names it, whatever happens to the send. */
  created(workspaceId: string): Promise<void>;
  started(workspaceId: string): Promise<void>;
  dispatched?(workspaceId: string, messageId: string): Promise<void>;
  finish(outcome: CliOutcome): Promise<void>;
}
const operationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), input: CliRunSchema }),
  z.object({ kind: z.literal("send"), input: CliSendSchema }),
]);
type Operation = z.infer<typeof operationSchema>;
const recordSchema = z.object({
  digest: z.string(),
  owner: z.string(),
  origin: CliOriginSchema,
  // Keep the command until the work owner has published its terminal result. A
  // crash after reservation is not permission to submit a second time.
  pending: operationSchema.optional(),
  messageId: z.string().optional(),
  receipt: CliReceiptSchema.optional(),
});
export type CliRequestRecord = z.infer<typeof recordSchema>;
interface Accepted {
  workspaceId: string;
  state: "queued" | "running";
}
type Dispatch = (callbacks: CliCallbacks) => Promise<Accepted>;
export const isCliOutcome = (receipt: CliReceipt): receipt is CliOutcome =>
  receipt.state !== "queued" && receipt.state !== "running";

function unknownRequest() {
  return new ORPCError("CONFLICT", {
    message: "Request outcome unknown. The command was not repeated.",
  });
}

function requestWorkspace(row: CliRequestRecord) {
  return (
    row.receipt?.workspaceId ??
    (row.pending?.kind === "send" ? row.pending.input.workspaceId : undefined)
  );
}

function advancesReceipt(
  previous: CliReceipt | undefined,
  next: CliReceipt,
  messageId?: string
): boolean {
  if (!previous) return true;
  if (isCliOutcome(previous)) return false;
  if (previous.state === "running" && next.state === "queued") return false;
  // Dispatch adds the engine message ID to an already running receipt.
  return previous.state !== next.state || messageId != null;
}

/** A request belongs to the installation, not the connection that is watching it.
 * The endpoint owner is the sole writer. The task / turn still owns execution. */
export class CliReceipts {
  private readonly dir: string;
  private readonly owner = randomUUID();
  private readonly submissions = new MutexMap<string>();
  private readonly writes = new MutexMap<string>();
  private readonly readers = new Map<string, Set<() => void>>();

  constructor(
    root: string,
    private readonly recover?: (row: CliRequestRecord) => Promise<CliReceipt | undefined>,
    /** A run ended, and its outcome is stored. */
    private readonly onRunEnded?: (origin: CliOrigin) => void
  ) {
    this.dir = join(root, "cli-requests");
  }
  private path(id: string) {
    return join(this.dir, `${CliStatusSchema.shape.requestId.parse(id)}.json`);
  }
  // A workspace can answer many requests. This names the one that created it, which is what
  // `xum wait <workspace>` means, and it outlives the workspace as the answer does.
  private runPath(workspaceId: string) {
    return join(this.dir, "runs", encodeURIComponent(workspaceId));
  }
  async runRequest(workspaceId: string): Promise<{ requestId: string }> {
    try {
      return { requestId: await readFile(this.runPath(workspaceId), "utf8") };
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) throw error;
      throw new ORPCError("NOT_FOUND", {
        message:
          "No xum run is recorded for this workspace. Use --request <id>, or read its chat with xum logs.",
      });
    }
  }
  private async read(id: string): Promise<CliRequestRecord | undefined> {
    try {
      const row = recordSchema.parse(JSON.parse(await readFile(this.path(id), "utf8")));
      if ((row.receipt?.requestId ?? row.pending?.input.requestId) !== id)
        throw new Error("Corrupt request identity");
      return row;
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return undefined;
      // Never replace an unreadable reservation. The work may already exist.
      throw new Error("Could not verify the original CLI request", { cause: error });
    }
  }
  private async persist(id: string, row: CliRequestRecord) {
    await writeFileAtomic(this.path(id), JSON.stringify(row), { mode: 0o600 });
    for (const wake of this.readers.get(id) ?? []) wake();
  }

  async submit(
    operation: Operation,
    origin: CliOrigin,
    dispatch: Dispatch,
    assertActive?: () => void
  ): Promise<CliReceipt> {
    const id = operation.input.requestId;
    const digest = createHash("sha256")
      .update(stableStringify({ operation, origin }))
      .digest("hex");
    // A callback can fire synchronously inside dispatch. Only submissions take
    // this lock; callbacks serialize their writes separately by the same ID.
    return this.submissions.withLock(id, async () => {
      const previous = await this.read(id);
      if (previous) {
        if (previous.digest !== digest)
          throw new ORPCError("CONFLICT", {
            message: "Request ID conflicts with an earlier command",
          });
        return this.status(id);
      }
      await ensurePrivateDir(this.dir);
      await this.persist(id, { digest, owner: this.owner, origin, pending: operation });
      assertActive?.();
      const callbacks: CliCallbacks = {
        assertActive,
        created: (workspaceId) => this.transition({ requestId: id, workspaceId, state: "queued" }),
        started: (workspaceId) => this.started(id, workspaceId),
        dispatched: (workspaceId, messageId) =>
          this.transition({ requestId: id, workspaceId, state: "running" }, messageId),
        finish: (outcome) => {
          if (outcome.requestId !== id) throw new Error("Unexpected CLI request ID");
          return this.finish(outcome);
        },
      };
      const accepted = await dispatch(callbacks);
      await this.transition({ requestId: id, ...accepted });
      return this.status(id);
    });
  }

  async started(requestId: string, workspaceId: string) {
    await this.transition({ requestId, workspaceId, state: "running" });
  }
  async finish(outcome: CliOutcome) {
    await this.transition(outcome);
  }

  private async transition(next: CliReceipt, messageId?: string) {
    const id = next.requestId;
    await this.writes.withLock(id, async () => {
      const row = await this.read(id);
      if (!row) throw new ORPCError("NOT_FOUND", { message: "CLI request not found" });
      const target = requestWorkspace(row);
      if (target != null && next.workspaceId !== target)
        throw new Error("CLI request target changed");
      if (!advancesReceipt(row.receipt, next, messageId)) return;
      if (!row.receipt) await this.recordRun(row, next);
      await this.persist(id, {
        ...row,
        receipt: next,
        messageId: messageId ?? row.messageId,
        pending: isCliOutcome(next) ? undefined : row.pending,
      });
      if (isCliOutcome(next)) this.announceRunEnd(row);
    });
  }

  private async recordRun({ pending }: CliRequestRecord, { workspaceId, requestId }: CliReceipt) {
    if (pending?.kind !== "run") return;
    const file = this.runPath(workspaceId);
    await ensurePrivateDir(dirname(file));
    await writeFileAtomic(file, requestId, { mode: 0o600 });
  }

  private announceRunEnd({ pending, origin }: CliRequestRecord) {
    if (pending?.kind === "run") this.onRunEnded?.(origin);
  }

  async status(id: string): Promise<CliReceipt> {
    const row = await this.read(id);
    if (!row) throw new ORPCError("NOT_FOUND", { message: "CLI request not found" });
    if (row.receipt && isCliOutcome(row.receipt)) return row.receipt;
    if (row.owner !== this.owner) return this.recoverStatus(row);
    if (row.receipt) return row.receipt;
    throw unknownRequest();
  }

  private async recoverStatus(row: CliRequestRecord): Promise<CliReceipt> {
    const result = await this.recover?.(row);
    if (result) {
      if (isCliOutcome(result)) await this.finish(result);
      return result;
    }
    if (row.receipt)
      return {
        ...row.receipt,
        state: "unknown",
        error: "The server restarted without proof of completion. The command was not repeated.",
      };
    throw unknownRequest();
  }

  async *follow(id: string, signal: AbortSignal): AsyncGenerator<CliReceipt> {
    if (signal.aborted) return;
    const subscribers = this.readers.get(id) ?? new Set<() => void>();
    this.readers.set(id, subscribers);
    let changed = Promise.withResolvers<void>();
    const wake = () => changed.resolve();
    subscribers.add(wake);
    signal.addEventListener("abort", wake, { once: true });
    try {
      // Subscribe before reading. An update while the reader is suspended at
      // yield resolves the same promise, so even the last update is observed.
      let previous: CliReceipt["state"] | undefined;
      while (!signal.aborted) {
        const current = await this.status(id);
        if (signal.aborted) return;
        if (previous !== current.state) yield current;
        if (isCliOutcome(current)) return;
        previous = current.state;
        await changed.promise;
        changed = Promise.withResolvers<void>();
      }
    } finally {
      signal.removeEventListener("abort", wake);
      subscribers.delete(wake);
      if (subscribers.size === 0) this.readers.delete(id);
    }
  }
}
