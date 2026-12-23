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
 * its child or run exists, again each time it starts another. A malformed row is skipped at
 * read time.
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
import {
  getSelfIdentity,
  parseProcessIdentity,
  type HolderEvidence,
} from "@/node/utils/concurrency/processLiveness";

export const BRIDGE_CALL_LOG_FILE = "bridge-calls.jsonl";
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
    /**
     * Written by a build whose stop leaves a cut call open and whose next start settles it
     * (lostHolders.ts). An older build's open call is no such cut: there a crash left it open for
     * good, and its children ran on and reported as wakes.
     */
    holdsAcrossRestart: z.literal(true).optional(),
    /**
     * The Xum process that ran the call: while it lives (another backend on this root), the call
     * is not cut, whatever its age.
     */
    holderProcess: z
      .object({ pid: z.number().int(), identity: z.record(z.string(), z.unknown()) })
      .optional(),
  }),
  z.object({ ...RowBase, kind: z.literal("spawned"), work: StartedWorkSchema }),
  /** A waiting send's message reached its child; what the child reported before answered earlier. */
  z.object({ ...RowBase, kind: z.literal("delivered") }),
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

function logPath(sessionDir: string): string {
  return path.join(sessionDir, BRIDGE_CALL_LOG_FILE);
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
  | {
      kind: "start";
      input: unknown;
      processId: string | null;
      holdsAcrossRestart?: true;
      holderProcess?: { pid: number; identity: Record<string, unknown> };
    }
  | { kind: "spawned"; work: StartedWork }
  | { kind: "delivered" }
  | { kind: "end"; input: unknown; output: unknown; ui_only: unknown; ok: boolean };

/**
 * The most a row keeps of one payload (an input, an output, a ui_only part) as JSON. Three such
 * payloads keep a row under the 1 MiB that history readers skip rows past.
 */
const MAX_PAYLOAD_BYTES = 256 * 1024;

/** What a row stores in place of a payload past MAX_PAYLOAD_BYTES. */
export interface TruncatedPayload {
  truncated: true;
  /** The payload's size as JSON. */
  bytes: number;
}

/** A payload as a row stores it; `saved` is false when it could not be written as JSON. */
function storedPayload(value: unknown): { value: unknown; saved: boolean } {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    return { value: { error: `not saved: ${getErrorMessage(error)}` }, saved: false };
  }
  const bytes = json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  if (bytes <= MAX_PAYLOAD_BYTES) return { value, saved: true };
  const truncated: TruncatedPayload = { truncated: true, bytes };
  return { value: truncated, saved: true };
}

/** The row body with each payload bounded; a result that could not be saved ends as failed. */
function storedBody(body: RowBody): RowBody {
  if (body.kind === "spawned" || body.kind === "delivered") return body;
  const input = storedPayload(body.input);
  if (body.kind === "start") return { ...body, input: input.value };
  const output = storedPayload(body.output);
  const uiOnly = storedPayload(body.ui_only);
  return {
    kind: "end",
    input: input.value,
    output: output.value,
    ui_only: uiOnly.value,
    ok: body.ok && input.saved && output.saved && uiOnly.saved,
  };
}

export interface BridgeCallLogDirs {
  sessionsDir: string;
}

/** Writes the side log of every workspace in one sessions folder. */
export class BridgeCallLog {
  private readonly journals = new Map<string, Journal<BridgeCallRow>>();

  constructor(private readonly dirs: BridgeCallLogDirs) {}

  private sessionDir(workspaceId: string): string {
    return path.join(this.dirs.sessionsDir, workspaceId);
  }

  async start(key: BridgeCallKey, input: unknown, processId: string | null): Promise<void> {
    await this.append(key, {
      kind: "start",
      input,
      processId,
      holdsAcrossRestart: true,
      holderProcess: { pid: process.pid, identity: { ...getSelfIdentity() } },
    });
  }

  /** A waiting send's message reached its child (BridgeCallRecoveryFacts.deliveredTs). */
  async delivered(key: BridgeCallKey): Promise<void> {
    await this.append(key, { kind: "delivered" });
  }

  async spawned(key: BridgeCallKey, work: StartedWork): Promise<void> {
    await this.append(key, { kind: "spawned", work });
  }

  async end(
    key: BridgeCallKey,
    body: { input: unknown; output: unknown; ui_only: unknown; ok: boolean }
  ): Promise<void> {
    await this.append(key, { kind: "end", ...body });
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
        (seq): BridgeCallRow => ({
          seq,
          id: rowId(key.callId, body),
          callId: key.callId,
          messageId: key.messageId,
          parentToolCallId: key.parentToolCallId,
          toolName: key.toolName,
          ts: Date.now(),
          ...storedBody(body),
        }),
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
}

/** What startup recovery reads of a call besides its record (lostHolders.ts). */
export interface BridgeCallRecoveryFacts {
  /** Its start row says a restart that cut it leaves it open for the next start (start row). */
  holdsAcrossRestart: boolean;
  /** The process that ran it, when its start row names one. */
  holderProcess: HolderEvidence | null;
  /** When the call first recorded its work (its first spawned row); null before that. */
  workTs: number | null;
  /** When a waiting send delivered its message (its delivered row); null before that. */
  deliveredTs: number | null;
}

/** A call's record and its recovery facts. */
export interface BridgeCallForRecovery {
  record: BridgeCallRecord;
  facts: BridgeCallRecoveryFacts;
}

/** The bridged calls of one workspace, in the order they started. Malformed rows are skipped. */
export async function readBridgeCalls(sessionDir: string): Promise<BridgeCallRecord[]> {
  return (await readBridgeCallsForRecovery(sessionDir)).map((call) => call.record);
}

/** readBridgeCalls, with what startup recovery reads of each call. */
export async function readBridgeCallsForRecovery(
  sessionDir: string
): Promise<BridgeCallForRecovery[]> {
  const calls = new Map<string, BridgeCallForRecovery>();
  for (const row of await journalOf(sessionDir).read()) {
    let call = calls.get(row.callId);
    if (call === undefined) {
      call = { record: newRecord(row), facts: newFacts() };
      calls.set(row.callId, call);
    }
    applyRow(call, row);
  }
  return [...calls.values()];
}

function newFacts(): BridgeCallRecoveryFacts {
  return { holdsAcrossRestart: false, holderProcess: null, workTs: null, deliveredTs: null };
}

function newRecord(row: BridgeCallRow): BridgeCallRecord {
  return {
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
}

function holderEvidenceOf(
  holder: { pid: number; identity: Record<string, unknown> } | undefined
): HolderEvidence | null {
  return holder != null
    ? { pid: holder.pid, identity: parseProcessIdentity(holder.identity) }
    : null;
}

function applyRow({ record, facts }: BridgeCallForRecovery, row: BridgeCallRow): void {
  if (row.kind === "start") {
    record.input = row.input;
    record.processId = row.processId;
    facts.holdsAcrossRestart = row.holdsAcrossRestart === true;
    facts.holderProcess = holderEvidenceOf(row.holderProcess);
  } else if (row.kind === "spawned") {
    record.work = row.work;
    facts.workTs ??= row.ts;
  } else if (row.kind === "delivered") {
    facts.deliveredTs ??= row.ts;
  } else {
    record.input = row.input;
    record.result = { output: row.output, ui_only: row.ui_only, ok: row.ok, ts: row.ts };
  }
}

/**
 * Keeps only the rows whose bash call's message survives: truncation and forks drop the rows of
 * the messages they removed, and a full Clear drops them all. Holds the lock appends take, so no
 * row is lost to a racing append.
 */
export async function dropBridgeCallsOfMessages(
  sessionDir: string,
  removedMessageIds: ReadonlySet<string> | "all"
): Promise<void> {
  if (removedMessageIds !== "all" && removedMessageIds.size === 0) return;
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
    const kept = survivingLines(lines, removedMessageIds);
    if (kept.length === lines.length) return;
    await nodeSessionFiles.writeFileAtomic(file, kept.map((line) => `${line}\n`).join(""));
  } catch (error) {
    log.warn("[xum-tool-bridge] could not drop the bridge calls of removed messages", {
      sessionDir,
      error: getErrorMessage(error),
    });
  }
}

/** The log lines whose bash call's message survives; a malformed line goes too. */
function survivingLines(
  lines: readonly string[],
  removedMessageIds: ReadonlySet<string> | "all"
): string[] {
  if (removedMessageIds === "all") return [];
  return lines.filter((line) => {
    const row = parseRow(line);
    return row !== undefined && !removedMessageIds.has(row.messageId);
  });
}

/**
 * A row's journal ID; a read keeps the first row of each ID. A call's successive spawned rows name
 * more and more children (each create that succeeds adds one), so their count tells them apart.
 */
function rowId(callId: string, body: RowBody): string {
  if (body.kind !== "spawned") return `${callId}:${body.kind}`;
  const count = body.work.kind === "tasks" ? body.work.taskIds.length : 1;
  return `${callId}:spawned:${count}`;
}

function parseRow(line: string): BridgeCallRow | undefined {
  try {
    const parsed = BridgeCallRowSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
