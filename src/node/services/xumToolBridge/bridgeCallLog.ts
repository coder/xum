/**
 * The side log of `xum tool` calls (bash-only experiment): `sessions/<ws>/bridge-calls.jsonl`.
 *
 * The chat stores only what bash printed, so a turn's provider request is the same bytes live and
 * on replay. What each bridged call did (its input, its whole result, the child task or workflow
 * run it started) lives here instead, for the consumers that read tool calls. Nothing in this log
 * reaches a provider request.
 *
 * Rows are keyed by the bash call that made the bridged call: (messageId, parentToolCallId), plus
 * the bridged call's own callId. Every call gets an "end" row; a blocking call (one that waits on
 * a child task or a workflow run) also gets a "start" row before it runs and a "spawned" row once
 * its child or run exists. A malformed row is skipped at read time.
 *
 * A blocking call also keeps an open-call record (`bridge-open-calls/<callId>.json`) until it
 * ends: the bridge's tokens live in memory, so after a Xum restart no CLI can receive the result
 * of a call left open, and startup ends what each record names (endBridgeCallsLeftOpen).
 */
import * as path from "node:path";
import { z } from "zod";
import { BridgeCallStartedWorkSchema as StartedWorkSchema } from "@/common/orpc/schemas";
import type { BridgeCallRecord, BridgeCallStartedWork } from "@/common/types/stream";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { nodeSessionFiles } from "@/node/services/sessionFiles/nodeSessionFiles";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { Journal } from "@/node/utils/journal/journal";

export const BRIDGE_CALL_LOG_FILE = "bridge-calls.jsonl";
const OPEN_CALLS_DIR = "bridge-open-calls";
const REWRITE_LOCK_TIMEOUT_MS = 5_000;

export type StartedWork = BridgeCallStartedWork;
export type { BridgeCallRecord };

const RowBase = {
  seq: z.number().int().nonnegative(),
  id: z.string().min(1),
  callId: z.string().min(1),
  messageId: z.string().min(1),
  /** The bash tool call that ran `xum tool`. */
  parentToolCallId: z.string().min(1),
  toolName: z.string().min(1),
  ts: z.number(),
};

const BridgeCallRowSchema = z.discriminatedUnion("kind", [
  z.object({
    ...RowBase,
    kind: z.literal("start"),
    input: z.unknown(),
    /** The background process the bash call runs as, when it runs as one. */
    processId: z.string().nullable(),
  }),
  z.object({ ...RowBase, kind: z.literal("spawned"), work: StartedWorkSchema }),
  z.object({
    ...RowBase,
    kind: z.literal("end"),
    input: z.unknown(),
    /** The tool's result without its `ui_only` part. */
    output: z.unknown(),
    ui_only: z.unknown(),
    ok: z.boolean(),
  }),
]);
export type BridgeCallRow = z.infer<typeof BridgeCallRowSchema>;

/** The bridged call a row belongs to. */
export interface BridgeCallKey {
  workspaceId: string;
  callId: string;
  messageId: string;
  parentToolCallId: string;
  toolName: string;
}

const OpenCallSchema = z.object({
  workspaceId: z.string().min(1),
  callId: z.string().min(1),
  messageId: z.string().min(1),
  parentToolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.unknown(),
  work: StartedWorkSchema.nullable(),
  /** A shutdown already ended the call; the next start only tells its workspace. */
  endedByShutdown: z.boolean().optional(),
});
export type OpenBridgeCall = z.infer<typeof OpenCallSchema>;

function logPath(sessionDir: string): string {
  return path.join(sessionDir, BRIDGE_CALL_LOG_FILE);
}

function openCallPath(sessionDir: string, callId: string): string {
  return path.join(sessionDir, OPEN_CALLS_DIR, `${encodeURIComponent(callId)}.json`);
}

function journalOf(sessionDir: string): Journal<BridgeCallRow> {
  return new Journal<BridgeCallRow>({
    filePath: logPath(sessionDir),
    schema: BridgeCallRowSchema,
    getSeq: (row) => row.seq,
    getId: (row) => row.id,
  });
}

type RowBody =
  | { kind: "start"; input: unknown; processId: string | null }
  | { kind: "spawned"; work: StartedWork }
  | { kind: "end"; input: unknown; output: unknown; ui_only: unknown; ok: boolean };

/** Writes the side log of every workspace in one sessions folder. */
export class BridgeCallLog {
  private readonly journals = new Map<string, Journal<BridgeCallRow>>();
  private shuttingDown = false;

  constructor(private readonly sessionsDir: string) {}

  /** From now on a blocking call that fails was ended by the shutdown: its record stays. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  sessionDir(workspaceId: string): string {
    return path.join(this.sessionsDir, workspaceId);
  }

  async start(key: BridgeCallKey, input: unknown, processId: string | null): Promise<void> {
    await this.writeOpenCall({ ...key, input, work: null });
    await this.append(key, { kind: "start", input, processId });
  }

  async spawned(key: BridgeCallKey, input: unknown, work: StartedWork): Promise<void> {
    await this.writeOpenCall({ ...key, input, work });
    await this.append(key, { kind: "spawned", work });
  }

  async end(
    key: BridgeCallKey,
    body: { input: unknown; output: unknown; ui_only: unknown; ok: boolean }
  ): Promise<void> {
    await this.append(key, { kind: "end", ...body });
    const file = openCallPath(this.sessionDir(key.workspaceId), key.callId);
    const record = this.shuttingDown && !body.ok ? await readOpenCall(file, false) : null;
    if (record !== null) {
      // The next start owes the workspace a notice of what the shutdown ended.
      await this.writeOpenCall({ ...record, endedByShutdown: true });
      return;
    }
    await this.forgetOpenCall(key);
  }

  /** Drops a call's open-call record: nothing is owed for it any more. */
  async forgetOpenCall(key: Pick<BridgeCallKey, "workspaceId" | "callId">): Promise<void> {
    const file = openCallPath(this.sessionDir(key.workspaceId), key.callId);
    await nodeSessionFiles.promises.rm(file, { force: true }).catch((error: unknown) => {
      log.warn("[xum-tool-bridge] could not remove an open-call record", {
        workspaceId: key.workspaceId,
        error: getErrorMessage(error),
      });
    });
  }

  /** The open-call records of every workspace: the calls no end row closed yet. */
  async listOpenCalls(): Promise<OpenBridgeCall[]> {
    const workspaceIds = await readdirOrEmpty(this.sessionsDir);
    const calls: OpenBridgeCall[] = [];
    for (const workspaceId of workspaceIds) {
      const dir = path.join(this.sessionDir(workspaceId), OPEN_CALLS_DIR);
      for (const file of await readdirOrEmpty(dir)) {
        const record = await readOpenCall(path.join(dir, file));
        if (record?.workspaceId === workspaceId) calls.push(record);
      }
    }
    return calls;
  }

  /** Never throws: the side log must not fail the call it describes. */
  private async append(key: BridgeCallKey, body: RowBody): Promise<void> {
    const sessionDir = this.sessionDir(key.workspaceId);
    let journal = this.journals.get(sessionDir);
    if (journal === undefined) {
      journal = journalOf(sessionDir);
      this.journals.set(sessionDir, journal);
    }
    try {
      await journal.append(
        (seq) =>
          ({
            seq,
            id: `${key.callId}:${body.kind}`,
            callId: key.callId,
            messageId: key.messageId,
            parentToolCallId: key.parentToolCallId,
            toolName: key.toolName,
            ts: Date.now(),
            ...body,
          }) as BridgeCallRow,
        // A process that outlives its workspace must not recreate the removed session folder.
        { createParentDir: false }
      );
    } catch (error) {
      log.warn("[xum-tool-bridge] could not write the bridge call log", {
        workspaceId: key.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  private async writeOpenCall(record: OpenBridgeCall): Promise<void> {
    const file = openCallPath(this.sessionDir(record.workspaceId), record.callId);
    try {
      // Not recursive: a process that outlives its workspace must not recreate its folder.
      await nodeSessionFiles.promises.mkdir(path.dirname(file)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      await nodeSessionFiles.writeFileAtomic(file, JSON.stringify(record));
    } catch (error) {
      log.warn("[xum-tool-bridge] could not write an open-call record", {
        workspaceId: record.workspaceId,
        error: getErrorMessage(error),
      });
    }
  }
}

async function readdirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await nodeSessionFiles.promises.readdir(dir);
  } catch {
    return [];
  }
}

async function readOpenCall(file: string, warn = true): Promise<OpenBridgeCall | null> {
  try {
    const parsed = OpenCallSchema.safeParse(
      JSON.parse(await nodeSessionFiles.promises.readFile(file, "utf8"))
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Missing or unreadable: no record.
  }
  if (warn) log.warn("[xum-tool-bridge] skipping a malformed open-call record", { file });
  return null;
}

/** The bridged calls of one workspace, in the order they started. Malformed rows are skipped. */
export async function readBridgeCalls(sessionDir: string): Promise<BridgeCallRecord[]> {
  const records = new Map<string, BridgeCallRecord>();
  for (const row of await journalOf(sessionDir).read()) {
    let record = records.get(row.callId);
    if (record === undefined) {
      record = {
        callId: row.callId,
        messageId: row.messageId,
        parentToolCallId: row.parentToolCallId,
        toolName: row.toolName,
        input: undefined,
        ts: row.ts,
        processId: null,
        work: null,
        result: null,
      };
      records.set(row.callId, record);
    }
    if (row.kind === "start") {
      record.input = row.input;
      record.processId = row.processId;
    } else if (row.kind === "spawned") {
      record.work = row.work;
    } else {
      record.input = row.input;
      record.result = { output: row.output, ui_only: row.ui_only, ok: row.ok, ts: row.ts };
    }
  }
  return [...records.values()];
}

/**
 * Keeps only the rows whose bash call's message survives: truncation and forks drop the rows of
 * the messages they removed. Holds the lock appends take, so no row is lost to a racing append.
 */
export async function dropBridgeCallsOfMessages(
  sessionDir: string,
  removedMessageIds: ReadonlySet<string>
): Promise<void> {
  if (removedMessageIds.size === 0) return;
  const file = logPath(sessionDir);
  // Most workspaces never call `xum tool`: no log, no lock file.
  if ((await nodeSessionFiles.promises.stat(file).catch(() => null)) === null) return;
  try {
    await using _lock = await nodeSessionLocks.acquireProcessFileLock({
      lockPath: `${file}.lock`,
      timeoutMs: REWRITE_LOCK_TIMEOUT_MS,
      label: "append lock",
      createParentDir: false,
    });
    let raw: string;
    try {
      raw = await nodeSessionFiles.promises.readFile(file, "utf8");
    } catch {
      return;
    }
    const lines = raw.split("\n").filter((line) => line.trim() !== "");
    const kept = lines.filter((line) => {
      const row = parseRow(line);
      return row !== undefined && !removedMessageIds.has(row.messageId);
    });
    if (kept.length === lines.length) return;
    await nodeSessionFiles.writeFileAtomic(file, kept.map((line) => `${line}\n`).join(""));
  } catch (error) {
    log.warn("[xum-tool-bridge] could not drop the bridge calls of removed messages", {
      sessionDir,
      error: getErrorMessage(error),
    });
  }
}

function parseRow(line: string): BridgeCallRow | undefined {
  try {
    const parsed = BridgeCallRowSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
