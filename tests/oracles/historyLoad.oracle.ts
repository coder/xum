/**
 * This oracle owns the promise of a workspace's chat history on disk: whatever chat.jsonl and
 * its archive hold, the provider, chat-open, full and tail reads return exactly the readable rows
 * they owe, an append comes back from every read as one new line, every new row gets a sequence no
 * row held, rotation moves each sealed row into the archive once, and no call waits on a lock its
 * caller holds or leaves a file handle open. It owns those reads, `appendToHistory`, sequence
 * allocation, the removals that move it (`deleteMessage`, `deleteMessages`,
 * `truncateAfterMessage`, `truncateHistory`) and sealed-history rotation in
 * `src/node/services/historyService.ts`, the provider scanner in `historyScanner.ts`,
 * `lineAppendBytes`' torn-tail newline and `appendChat`'s file mode in
 * `historyAppendProvenance.ts`, and the two boundary predicates in `compactionBoundary.ts`. Out of
 * scope, each for a later oracle (Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06,
 * HL-S A): the scanner's reset-evidence probes and plain-row fast path, the append receipts and
 * their certification, truncate-transaction recovery and context-reset fencing (the last three are
 * the HistoryServiceParts a test may replace), and the page, since and status reads.
 *
 * ```ts
 * getHistoryFromLatestBoundary(ws) // → the rows from the latest boundary on, archive first
 * getHistoryWindowFromLatestBoundary(ws, { maxRows }) // → the newest of those rows
 * iterateFullHistory(ws, "forward", visit) // → every row of the archive and chat.jsonl
 * getLastMessages(ws, n) // → the last n of those rows
 * appendToHistory(ws, m) // → Ok; every later read ends with m + workspaceId
 * appendToHistory(ws, m) // → m.metadata.historySequence above every safe sequence held
 * appendToHistory(ws, boundary) // → chat.jsonl starts at boundary; the rows before it archived
 * ```
 *
 * A line `\uFEFF{"id":"s",...,"compactionBoundary":true,...}` opens chat.jsonl after rotation
 * sealed the rows before it into the archive. Is it a row? `JSON.parse` refuses the byte order
 * mark, so a reader that skips it finds no boundary in chat.jsonl and reads the sealed epoch
 * back from the archive; a reader that trims it starts at the boundary. Every read must decide
 * the same way, and the rule is JavaScript's `trim()`.
 *
 * Three parts make the behavior. The row: a line that, trimmed, parses as a message (a string
 * `id`, a role of user, assistant or system, `metadata` absent or a plain object, `parts` that
 * pass the parts schema). Every other line (torn, malformed, blank, invalid UTF-8, any other JSON
 * value) is no row and no read returns it. The start: the latest durable boundary (an assistant
 * row with `compactionBoundary: true`, `compacted` of true, user, idle or heartbeat and a positive
 * integer epoch, or an assistant row with `contextBoundaryKind: "reset"`), or just past the latest
 * reset floor (a user row with that reset kind, or an unreadable line holding the reset marker),
 * across the archive and then chat.jsonl. A durable compaction boundary whose line is over the
 * service's boundary ceiling (SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES unless the oracle sets a
 * smaller one) is no start; it is still a row. The oracle sets 3 MiB, above the 1 MiB line limit,
 * since one read of a boundary over the default 64 MiB outlasts the driver's deadline. The
 * sequence: a new row's `historySequence` is a safe integer above every safe non-negative sequence
 * a row or the floor file's `next - 1` held, where a floor `next` of exactly 2^53 holds
 * Number.MAX_SAFE_INTEGER; other unsafe, negative, fractional and non-numeric values count for
 * nothing and come back unchanged.
 *
 * For every chat.jsonl and archive of the grammar, getHistoryFromLatestBoundary returns exactly the
 * rows from the start on in file order, getHistoryWindowFromLatestBoundary the newest of them (the
 * whole epoch when its lines fit `maxRows` and `maxBytes` raw row bytes, else the newest lines that
 * fit both, trimmed to the first user row after an assistant row, or "not-windowable"), and
 * iterateFullHistory and getLastMessages(n) every row and the last n ("rows"). For every file and
 * valid message m, appendToHistory returns Ok and sets m's sequence, and every later read, on the
 * same service and after a restart, returns the earlier rows then m with the workspace id, never
 * merged with torn bytes before it ("append round-trips"). Each new sequence is a safe integer
 * above every safe sequence held, no two equal,
 * also after this build's removals and a restart, and an append after a removal that is not refused
 * returns Ok; an explicit sequence below the next one, or unsafe, and an append whose next sequence
 * would pass Number.MAX_SAFE_INTEGER are refused with the files unchanged and an Err that names the
 * refused sequence as a whole number, so "1e+300" names no 1, 3 or 0 ("sequences are fresh"). No
 * read, no append of a valid message and no removal throws or returns Err, but for that refusal and
 * a removal's Err that names a row it did not find, and a read right after a removal returns the
 * rows the removal left ("no brick").
 * After a service's first getHistoryFromLatestBoundary and after every accepted boundary append,
 * chat.jsonl holds no row before its latest durable boundary, and the archive gains every sealed
 * row it did not already hold, exactly once; it already holds a byte-for-byte copy of one of its
 * lines whose sequence is at most its newest. Rotation leaves both files unchanged when the rows
 * before that boundary hold Number.MAX_SAFE_INTEGER ahead of a lower safe sequence, since no floor
 * can hold it ("rotation"). An accepted append that is no boundary adds exactly one line to
 * chat.jsonl, after a newline that ends a torn last line ("one line"). A live service never issues
 * a sequence it issued before, even after an older build removed its newest rows without raising
 * the floor, and no service issues one that a service accepted before it ran this build's removal
 * ("live counter"). No call acquires a lock its caller holds ("no lock re-entry"), and
 * every read and append closes every file handle it opens ("handles close"). When one of a read's
 * or an append's file system calls fails, the call returns Err or the result it returns when no
 * call fails, and closes every handle it opened; a provider or window read whose chat.jsonl or
 * archive is replaced or resized while it runs returns Err naming "History changed during provider
 * read" and no rows ("fail closed"). A row reads back as written, but for the documented
 * normalizations: `cmuxMetadata` becomes `muxMetadata`, `idleCompacted` becomes `compacted:
 * "idle"`, and a tool payload nested deeper than the bound becomes the rejection text.
 *
 * For every k ≥ 1 and each direction, a visitor of iterateFullHistory that returns false once it
 * has received k rows is called no more; the call returns Ok, and the visitor received, in calls
 * of at least one row each, the first rows of that direction: at least k of them, or all of them
 * when there are fewer ("early stop").
 *
 * The model is the plan's list of lines, each tagged by the grammar with what a reader must see
 * (row, boundary, reset floor, garbage floor or no row) and, for a row, the value it reads back
 * as; the expected reads, windows, sequences and the rows of each file after rotation follow from
 * that list and the appends alone. The histories are files of good rows, valid and malformed
 * boundaries, torn, malformed, blank and invalid UTF-8 lines, non-message JSON, rows wrapped in
 * whitespace JSON accepts or only `trim()` accepts, rows at the 1 MiB line limit, one byte over it
 * and at 3 MiB, a row whose newline falls on a 64 KiB scan-chunk edge, malformed, huge and
 * out-of-order sequences, a missing final newline, an optional archive that rotation left behind
 * a boundary (with or without chat.jsonl), and a floor file (or a directory, a link or an
 * oversized file in its place); then appends (with and without an explicit sequence), appends on
 * a second live backend over the same files, and restarts. The rotation law adds crash-replay
 * copies of the archive's last lines before the seal, a repaired row that keeps the archive's
 * newest sequence in other bytes, and an archive whose last line has no newline (the early-stop
 * law's archive may also end in a row without one); the sequences law adds this build's removals
 * (deleteMessages and truncateAfterMessage of chat.jsonl's newest row, truncateHistory at 1.0); the
 * live-counter law adds an older build that removes chat.jsonl's newest row and this build's
 * deleteMessages; the fail-closed law fails one call of a read or an append (a plain row or a
 * boundary) with EIO, at a SessionFiles member or a method of a handle it opened but its close, or
 * right after one of a provider or window read's handle reads renames a new chat.jsonl into place
 * or appends a row to it.
 * Constructed histories put the rotated BOM boundary, every non-message JSON value, sequences at
 * 2^53 - 2, 2^53 and 1e300 in a row, the floor file and the input, a floor that leaves just the
 * room the appends need, one at Number.MAX_SAFE_INTEGER and one of exactly 2^53, each removal of
 * the row at Number.MAX_SAFE_INTEGER before a restart and a stale append, truncateHistory at 1.0
 * over an archive, floor files no build wrote, appends with no chat.jsonl or an empty one, a torn
 * tail with two appends, a stale boundary append before chat.jsonl rotated, a second backend's
 * append between two appends, an oversized boundary, an oversized malformed one and one that is no
 * JSON, an oversized row among the unreadable lines after a garbage floor (the provider scan never
 * parses it), a newline at a scan chunk's first byte, both reset floors, a garbage-only file, a
 * boundary with malformed parts, a BOM-wrapped replay copy, an archive torn at its end (for the
 * early-stop law also after a row), an archive of lines but no rows, and a load whose rotation
 * seals the newest sequence ahead of an older one (past a linked floor file, a floor directory, a
 * floor FIFO, a floor socket, and at Number.MAX_SAFE_INTEGER, with rivals that seal it last, twice,
 * in a line that is no row, or ahead of no lower safe sequence) into every campaign. The driver
 * runs real HistoryServices on a temporary root, through a SessionFiles that counts open handles
 * and SessionLocks that refuse a lock already held, and records every read, every append's result
 * and each file's lines.
 *
 * Under umask 022, every history file a call creates or rewrites (chat.jsonl, chat-archive.jsonl,
 * history-sequence-floor.json) has mode 0o600 when the call returns ("file modes"). The session
 * directory's 0o700 keeps them from other users today, so this law is a second layer; the files a
 * history starts with are written at 0o600, and only POSIX modes are judged.
 *
 * For every append, removal and rotation whose history write lock is reclaimed while it runs, the
 * call leaves the session directory as the successor left it, but for removing its own temporary
 * files, and an append or removal reclaimed before it changes chat.jsonl or the archive returns Err
 * ("reclaimed lock"). Its histories are files of the grammar and appends, restarts and this build's
 * removals, and only the last call is reclaimed: an append, a removal, or after a restart the
 * provider read that rotates at load. The successor marks the holder dead, as a lock is lost
 * in-process, takes the lock after one of the call's file system calls returns while the lock file
 * exists, and appends one row to chat.jsonl, changing nothing else. The last append runs as
 * appendToHistory, or as appendManyToHistory of one row, which replaces chat.jsonl whole
 * (appendChat's atomic branch). An append reclaimed after it changed the files may return Ok
 * because its receipt is best effort, and an Err would invite a replay of an accepted row.
 *
 * Limits: reset floors come only from the two shapes above, so no other line holds reset evidence
 * and no reset row is over the line limit. An oversized message right after a garbage floor stays
 * excluded with the floor's unreadable run when its own JSON holds a `"reset"` value token or it
 * lies between a marker's key and its value (fail-closed). Outside the rotation law no row repeats
 * byte for byte across the archive and chat.jsonl, and outside it and the early-stop law the
 * archive ends in a newline, as rotation leaves it. How rows split into a visitor's calls is free.
 * Safe sequences in the archive a history starts with increase in file order and stay below
 * chat.jsonl's (the archive's newest sequence is read from its tail; rotation reserves the
 * sequences it seals in the floor file), and outside the live-counter law no writer removes rows
 * without raising the floor. No history calls deleteMessage, truncateAfterMessage of an archived
 * row or truncateHistory below 1.0, so the sequences law owns their own branches without judging
 * them. The driver runs one call at a time, so a call that acquires a held lock re-enters it. No
 * lock is contended but by the reclaimed-lock law's successor, and outside the fail-closed law no
 * file is replaced while a read runs and no file system call fails.
 */

import fc from "fast-check";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  CHAT_ARCHIVE_FILE_NAME,
  CHAT_FILE_NAME,
  HISTORY_SEQUENCE_FLOOR_FILE_NAME,
} from "@/common/constants/paths";
import {
  SESSION_HISTORY_COMPACTION_BOUNDARY_NEEDLE,
  SESSION_HISTORY_MAX_LINE_BYTES,
  SESSION_HISTORY_SCAN_CHUNK_BYTES,
} from "@/common/constants/contextBudget";
import { MAX_TOOL_PAYLOAD_JSON_DEPTH } from "@/constants/json";
// The rejection text is data the model must reproduce; the model calls no production code.
import { TOOL_PAYLOAD_DEPTH_REJECTION } from "@/common/utils/tools/toolPayloadDepth";
import { HistoryService } from "@/node/services/historyService";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { buildSessionLocks } from "@/node/services/sessionLocks/buildSessionLocks.testHarness";
import { SessionLocksNode } from "@/node/services/sessionLocks/nodeSessionLocks";
import type { SessionLocks } from "@/node/services/sessionLocks/sessionLocks";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { historyWriteLockPath } from "@/node/services/workspaceRemoval";
import { acquireProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { markLockOwnerDead } from "@/node/utils/concurrency/fileLockTestHelpers";

// As the bun test setup does: the approximate tokenizer, since truncateHistory below 1.0 counts
// every row's tokens, and the real one runs in a worker that only a build or Bun can load.
process.env.XUM_APPROX_TOKENIZER ??= "1";

const WS = "ws";
const MAX = Number.MAX_SAFE_INTEGER;
const MAX_BYTES = 64 * SESSION_HISTORY_MAX_LINE_BYTES;

const AGENTS =
  'AGENTS.md, Design judgment: "invalid persisted state (e.g. a malformed `chat.jsonl` line) is sanitized or filtered at load/request time, never allowed to brick a workspace or reach a provider request".';
const DECISION_TRIM =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05 (H-DQ1 B): every read applies the same whitespace rule, JavaScript's trim(), before JSON.parse (so a BOM, NBSP, U+2028, U+3000, VT or FF around a row keeps it a row; U+200B is no whitespace).";
const DECISION_FILTER =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05 (H-DQ2 A): the full and tail reads return only real messages, with the provider read's filter (isReadableHistoryMessage).";
const DECISION_SAFE =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05 (H-DQ3 B): only Number.isSafeInteger non-negative sequences count for allocation, larger ones are ignored as 99.5 is, and appendToHistory refuses an explicit unsafe sequence; (H-DQ4 A) a malformed sequence in a readable row comes back unchanged.";

const DECISION_EXHAUSTED =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06 (HL-D1): at Number.MAX_SAFE_INTEGER the no-brick law allows the one refusal the sequences law demands, an append Err that names the reason.";
const DECISION_LAWS =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06 (HL-S A): new laws HL-P1 rotation leaves no rows before the latest boundary, HL-P2 an append adds exactly one line, HL-P3 a live service never reissues a sequence, HL-P4 no call waits on a lock its caller already holds.";
const DECISION_LEAD =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DECISION_FLOOR_AT_MAX =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11 (#8562 follow-up, Option B): a floor file whose next is exactly 2^53 means every safe sequence is taken (for the floor file only; it narrows H-DQ3 B), so removing the row at Number.MAX_SAFE_INTEGER keeps that sequence taken after a restart.";
const DECISION_WHOLE_NUMBER =
  'Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (#8690 follow-up): a refusal names each sequence it owes as a whole number of its text, never as digits inside another number, so "next sequence is 1e+300" names no 1, 3 or 0.';
const DECISION_PLAIN_AFTER_REMOVAL =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (#8690 follow-up): a plain append (one that provides no sequence) after one of this build's removals must succeed with a fresh safe sequence.";
const DECISION_Q17 =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q17 = A): every read right after a removal returns Ok with the rows the removal left (none after truncateHistory 1.0; the rest after the newest row's removal).";
const DECISION_P1 =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (P1): this build's removals never brick: no removal throws or returns Err but for a row it did not find, every read right after one returns Ok, and every append after one that the sequences law does not refuse returns Ok.";
const DECISION_Q3 =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (Q3): once this build's removal runs on a service, no service accepts an append, after a restart too, at a sequence that service accepted before the removal.";
const DECISION_SEAL_AT_MAX =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11 (#8543 follow-up D1 A): rotation leaves both files unchanged when the rows before the latest boundary hold Number.MAX_SAFE_INTEGER ahead of a lower safe sequence, since no floor can hold it.";

// ---------------------------------------------------------------------------------------------
// What a reader must see of a line. The grammar tags each line it writes with its kind.
// ---------------------------------------------------------------------------------------------

/**
 * row: a readable message. boundary: a readable durable boundary (also a row). reset floor: a
 * readable user row of reset kind (a row the provider read excludes with everything before it).
 * garbage floor: an unreadable line that holds the reset marker (excluded likewise). no row: any
 * other line.
 */
type Kind = "row" | "boundary" | "reset floor" | "garbage floor" | "no row";
const isRow = (kind: Kind): boolean =>
  kind === "row" || kind === "boundary" || kind === "reset floor";

type Role = "user" | "assistant" | "system";
const ROLES: readonly Role[] = ["user", "assistant", "system"];

/** Message text bodies; the last one is written with an invalid UTF-8 byte in place of `¤`. */
const TEXTS = [
  "plain words",
  "unicode \u00e9 \u2713 \ud83c\udf0d",
  "a line separator\u2028inside",
  "\ufeffa byte order mark inside",
  "a lone \ud800 surrogate",
  'prose that quotes "contextBoundaryKind":"reset" as text',
  "invalid UTF-8 \u00a4 byte",
];
const INVALID_BYTE_TEXT = TEXTS.length - 1;
// A decoder reads the lone 0xFF byte as one replacement character.
const readText = (text: number, padding = ""): string =>
  TEXTS[text].replace("\u00a4", "\ufffd") + padding;

/** Characters around a row. JSON accepts space, tab and CR; trim() also strips the rest. */
const WRAPS: readonly { name: string; before: string; after: string; trimmed: boolean }[] = [
  { name: "none", before: "", after: "", trimmed: true },
  { name: "space before", before: " ", after: "", trimmed: true },
  { name: "tab after", before: "", after: "\t", trimmed: true },
  { name: "CR after", before: "", after: "\r", trimmed: true },
  { name: "BOM before", before: "\ufeff", after: "", trimmed: true },
  { name: "NBSP after", before: "", after: "\u00a0", trimmed: true },
  { name: "U+2028 before", before: "\u2028", after: "", trimmed: true },
  { name: "U+3000 after", before: "", after: "\u3000", trimmed: true },
  { name: "VT before", before: "\v", after: "", trimmed: true },
  { name: "FF after", before: "", after: "\f", trimmed: true },
  // U+200B is no whitespace, so the line is no row for any read.
  { name: "U+200B before", before: "\u200b", after: "", trimmed: false },
];
const BOM_WRAP = WRAPS.findIndex((wrap) => wrap.name === "BOM before");
const UNTRIMMED_WRAP = WRAPS.findIndex((wrap) => !wrap.trimmed);
const NON_JSON_WRAPS = new Set([
  "BOM before",
  "NBSP after",
  "U+2028 before",
  "U+3000 after",
  "VT before",
  "FF after",
]);

/**
 * Written sequences. "in order" and "out of order" give a safe sequence; the others count for
 * nothing. An "out of order" row in chat.jsonl holds a sequence above every later row's (a hand
 * edit or a stale partial); in the archive the grammar writes it is in order (a limit: the
 * archive's newest sequence is read from its tail). Rotation may still seal an out-of-order row
 * into the archive ("rotation at load seals an out-of-order sequence").
 */
const SEQUENCES = [
  "in order",
  "out of order",
  "missing",
  "string",
  "negative",
  "fraction",
  "2^53",
  "1e300",
  "null",
] as const;
type SequenceForm = (typeof SEQUENCES)[number];
const SEQUENCE_VALUES: Record<
  Exclude<SequenceForm, "in order" | "out of order" | "missing">,
  unknown
> = {
  string: "7",
  negative: -1,
  fraction: 2.5,
  "2^53": 2 ** 53,
  "1e300": 1e300,
  null: null,
};

/**
 * Line sizes in bytes, wrap included and newline excluded: the 1 MiB line limit and past it, and
 * a line that, last in a file after another line, puts that line's newline at the first byte of
 * the provider scan's last 64 KiB chunk.
 */
/**
 * The services' boundary row ceiling (HistoryServiceParts.boundaryRowCeiling). It lies above the
 * 1 MiB line limit, so the 1 MiB + 1 boundary is still re-read, and at the 3 MiB size, so the
 * grammar holds a boundary exactly at it and one a byte over. At the default (64 MiB) one provider
 * read of a boundary over it took 15 to 32 s, past the driver's deadline.
 */
const BOUNDARY_ROW_CEILING = 3 * SESSION_HISTORY_MAX_LINE_BYTES;

const SIZES = [
  { name: "normal", bytes: 0 },
  { name: "1 MiB", bytes: SESSION_HISTORY_MAX_LINE_BYTES },
  { name: "1 MiB + 1", bytes: SESSION_HISTORY_MAX_LINE_BYTES + 1 },
  { name: "3 MiB", bytes: BOUNDARY_ROW_CEILING },
  { name: "scan chunk - 2", bytes: SESSION_HISTORY_SCAN_CHUNK_BYTES - 2 },
  { name: "3 MiB + 1", bytes: BOUNDARY_ROW_CEILING + 1 },
] as const;

const nested = (depth: number): unknown => {
  let value: unknown = { leaf: true };
  for (let level = 1; level < depth; level++) value = { a: value };
  return value;
};
const DEEP_INPUT = nested(MAX_TOOL_PAYLOAD_JSON_DEPTH + 4);

interface Built {
  /** The JSON value the line holds, or its raw text. */
  written: unknown;
  raw?: false;
  /** What a reader returns for the row (workspaceId included). */
  read: unknown;
  /** Rewrites JSON.stringify's text of `written` into another spelling JSON.parse reads alike. */
  respell?: (json: string) => string;
}
interface BuiltRaw {
  raw: true;
  text: string | Buffer;
}
interface LineContext {
  id: string;
  role: Role;
  text: string;
  readText: string;
  /** The written historySequence; undefined leaves the key out. */
  sequence: unknown;
  variant: number;
}

const withSequence = (sequence: unknown, metadata: Record<string, unknown> = {}) =>
  sequence === undefined ? metadata : { historySequence: sequence, ...metadata };
const textParts = (text: string) => [{ type: "text", text }];
const entry = (
  id: string,
  role: Role,
  parts: unknown,
  metadata?: unknown
): Record<string, unknown> => ({
  id,
  role,
  ...(metadata === undefined ? {} : { metadata }),
  parts,
  workspaceId: WS,
});
const toolPart = (id: string, input: unknown) => ({
  type: "dynamic-tool",
  toolCallId: `call-${id}`,
  toolName: "bash",
  state: "output-available",
  input,
  output: { ok: true },
});

/**
 * The line forms. `kind` is what a reader must see when the line is read as written; a wrap that
 * trim() keeps makes any line unreadable. `resetMarker`: the line holds the reset marker, so an
 * unreadable copy of it is a garbage floor. `sized`: the line can be padded to the big sizes.
 */
interface LineForm {
  name: string;
  kind: Kind;
  resetMarker: boolean;
  sized: boolean;
  variants: number;
  build: (context: LineContext) => Built | BuiltRaw;
}

// The metadata of a plain message, and what normalizePersistedMessage (legacy.ts) makes of it.
const MESSAGE_METADATA: readonly {
  name: string;
  written: (sequence: unknown) => Record<string, unknown> | undefined;
  read: (sequence: unknown) => Record<string, unknown> | undefined;
}[] = [
  { name: "sequence only", written: (s) => withSequence(s), read: (s) => withSequence(s) },
  { name: "no metadata", written: () => undefined, read: () => undefined },
  {
    name: "cmuxMetadata",
    written: (s) => withSequence(s, { cmuxMetadata: { type: "normal" } }),
    read: (s) => withSequence(s, { muxMetadata: { type: "normal" } }),
  },
  {
    name: "cmuxMetadata beside muxMetadata",
    written: (s) =>
      withSequence(s, { cmuxMetadata: { type: "normal" }, muxMetadata: { type: "x" } }),
    read: (s) => withSequence(s, { muxMetadata: { type: "x" } }),
  },
  {
    name: "idleCompacted",
    written: (s) => withSequence(s, { compacted: true, idleCompacted: true }),
    read: (s) => withSequence(s, { compacted: "idle" }),
  },
  {
    name: "other fields",
    written: (s) => withSequence(s, { model: "anthropic:claude", timestamp: 5 }),
    read: (s) => withSequence(s, { model: "anthropic:claude", timestamp: 5 }),
  },
];

// Malformed boundary metadata: each misses one durable-boundary condition (compactionBoundary.ts).
const MALFORMED_BOUNDARIES: readonly { role: Role; metadata: Record<string, unknown> }[] = [
  {
    role: "assistant",
    metadata: { compactionBoundary: true, compacted: "user", compactionEpoch: 0 },
  },
  {
    role: "assistant",
    metadata: { compactionBoundary: true, compacted: "user", compactionEpoch: "1" },
  },
  {
    role: "assistant",
    metadata: { compactionBoundary: true, compacted: "user", compactionEpoch: 1.5 },
  },
  {
    role: "assistant",
    metadata: { compactionBoundary: true, compacted: false, compactionEpoch: 1 },
  },
  { role: "assistant", metadata: { compactionBoundary: true, compactionEpoch: 1 } },
  {
    role: "assistant",
    metadata: { compactionBoundary: true, compacted: "bogus", compactionEpoch: 1 },
  },
  { role: "user", metadata: { compactionBoundary: true, compacted: "user", compactionEpoch: 1 } },
  {
    role: "assistant",
    metadata: { compactionBoundary: "true", compacted: "user", compactionEpoch: 1 },
  },
];
const COMPACTED = [true, "user", "idle", "heartbeat"] as const;

/** `json` with its one `from` spelled `to`. */
const respellOnce = (from: string, to: string) => (json: string) => {
  const [head, ...rest] = json.split(from);
  if (rest.length !== 1) throw new Error(`expected one ${from} in ${json}`);
  return `${head}${to}${rest[0]}`;
};
// Spellings of a boundary's key and value that JSON.stringify never writes and JSON.parse reads as
// the ones it writes: a spaced colon, an escaped key letter.
const RESPELLED_COMPACTION = [
  respellOnce('"compactionBoundary":true', '"compactionBoundary" : true'),
  respellOnce('"compactionBoundary"', '"\\u0063ompactionBoundary"'),
];
const RESPELLED_RESET = respellOnce(
  '"contextBoundaryKind":"reset"',
  '"contextBoundaryKind": "reset"'
);

const NON_MESSAGES = (id: string): string[] => [
  "123",
  '"s"',
  "{}",
  "[1]",
  "null",
  "true",
  JSON.stringify({ id, role: "tool", parts: [] }),
  JSON.stringify({ id, role: "user" }),
  JSON.stringify({ id, role: "user", parts: "oops" }),
  JSON.stringify({ id: 7, role: "user", parts: [] }),
  JSON.stringify({ id, role: "user", parts: [], metadata: null }),
  JSON.stringify({ id, role: "user", parts: [], metadata: [1] }),
  JSON.stringify({ id, role: "user", parts: [{ type: "text" }] }),
  JSON.stringify({ id, role: "tool", parts: [], metadata: { historySequence: 1e6 } }),
];
const NON_MESSAGE_COUNT = NON_MESSAGES("x").length;

const LINE_FORMS: readonly LineForm[] = [
  {
    name: "message",
    kind: "row",
    resetMarker: false,
    sized: true,
    variants: MESSAGE_METADATA.length,
    build: (c) => {
      const metadata = MESSAGE_METADATA[c.variant];
      return {
        written: entry(c.id, c.role, textParts(c.text), metadata.written(c.sequence)),
        read: entry(c.id, c.role, textParts(c.readText), metadata.read(c.sequence)),
      };
    },
  },
  {
    // Sized: the status read's projection cuts an oversized row's tool payload; no other read may.
    name: "tool message",
    kind: "row",
    resetMarker: false,
    sized: true,
    variants: 1,
    build: (c) => {
      const parts = [{ type: "text", text: c.text }, toolPart(c.id, { script: "ls" })];
      const read = [{ type: "text", text: c.readText }, toolPart(c.id, { script: "ls" })];
      return {
        written: entry(c.id, "assistant", parts, withSequence(c.sequence)),
        read: entry(c.id, "assistant", read, withSequence(c.sequence)),
      };
    },
  },
  {
    // normalizePersistedMessage bounds tool payloads (toolPayloadDepth.ts boundToolPayloadDepth).
    name: "deep tool message",
    kind: "row",
    resetMarker: false,
    sized: false,
    variants: 1,
    build: (c) => ({
      written: entry(c.id, "assistant", [toolPart(c.id, DEEP_INPUT)], withSequence(c.sequence)),
      read: entry(
        c.id,
        "assistant",
        [toolPart(c.id, TOOL_PAYLOAD_DEPTH_REJECTION)],
        withSequence(c.sequence)
      ),
    }),
  },
  {
    // Sized: an oversized row that spells the boundary key is no boundary for any read.
    name: "malformed boundary",
    kind: "row",
    resetMarker: false,
    sized: true,
    variants: MALFORMED_BOUNDARIES.length,
    build: (c) => {
      const { role, metadata } = MALFORMED_BOUNDARIES[c.variant];
      return {
        written: entry(c.id, role, textParts(c.text), withSequence(c.sequence, metadata)),
        read: entry(c.id, role, textParts(c.readText), withSequence(c.sequence, metadata)),
      };
    },
  },
  {
    name: "compaction boundary",
    kind: "boundary",
    resetMarker: false,
    sized: true,
    variants: COMPACTED.length * 3,
    build: (c) => {
      const metadata = {
        compactionBoundary: true,
        compacted: COMPACTED[c.variant % COMPACTED.length],
        compactionEpoch: 1 + Math.floor(c.variant / COMPACTED.length),
      };
      return {
        written: entry(c.id, "assistant", textParts(c.text), withSequence(c.sequence, metadata)),
        read: entry(c.id, "assistant", textParts(c.readText), withSequence(c.sequence, metadata)),
      };
    },
  },
  {
    // `{ compacted: true, idleCompacted: true }` reads as `{ compacted: "idle" }` (legacy.ts).
    name: "legacy idle boundary",
    kind: "boundary",
    resetMarker: false,
    sized: false,
    variants: 1,
    build: (c) => ({
      written: entry(
        c.id,
        "assistant",
        textParts(c.text),
        withSequence(c.sequence, {
          compactionBoundary: true,
          compacted: true,
          idleCompacted: true,
          compactionEpoch: 2,
        })
      ),
      read: entry(
        c.id,
        "assistant",
        textParts(c.readText),
        withSequence(c.sequence, {
          compactionBoundary: true,
          compacted: "idle",
          compactionEpoch: 2,
        })
      ),
    }),
  },
  {
    name: "reset boundary",
    kind: "boundary",
    resetMarker: true,
    sized: false,
    variants: 1,
    build: (c) => {
      const metadata = withSequence(c.sequence, { contextBoundaryKind: "reset" });
      return {
        written: entry(c.id, "assistant", textParts(c.text), metadata),
        read: entry(c.id, "assistant", textParts(c.readText), metadata),
      };
    },
  },
  {
    name: "reset floor row",
    kind: "reset floor",
    resetMarker: true,
    sized: false,
    variants: 1,
    build: (c) => {
      const metadata = withSequence(c.sequence, { contextBoundaryKind: "reset" });
      return {
        written: entry(c.id, "user", textParts(c.text), metadata),
        read: entry(c.id, "user", textParts(c.readText), metadata),
      };
    },
  },
  {
    name: "garbage holding the reset marker",
    kind: "garbage floor",
    resetMarker: true,
    sized: false,
    variants: 2,
    build: (c) => ({
      raw: true,
      text:
        c.variant === 0
          ? 'garbage "contextBoundaryKind":"reset" garbage'
          : JSON.stringify({ id: c.id, role: "user", metadata: { contextBoundaryKind: "reset" } }),
    }),
  },
  {
    name: "malformed JSON",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: 5,
    build: (c) => ({ raw: true, text: ["not json", "{", "][", '{"id":', "{]"][c.variant] }),
  },
  {
    name: "torn row",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: 3,
    build: (c) => {
      const whole = JSON.stringify(
        entry(c.id, "user", textParts("torn"), withSequence(c.sequence))
      );
      return { raw: true, text: whole.slice(0, Math.floor((whole.length * (c.variant + 1)) / 4)) };
    },
  },
  {
    name: "blank",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: 3,
    build: (c) => ({ raw: true, text: ["", "   ", "\t"][c.variant] }),
  },
  {
    name: "invalid UTF-8 line",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: 1,
    build: () => ({ raw: true, text: Buffer.from([0xff, 0xfe, 0x7b, 0x80]) }),
  },
  {
    name: "non-message JSON",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: NON_MESSAGE_COUNT,
    build: (c) => ({ raw: true, text: NON_MESSAGES(c.id)[c.variant] }),
  },
  {
    // Rotation once sealed behind such a line (F4); no read may take it for a boundary or a row.
    name: "boundary with malformed parts",
    kind: "no row",
    resetMarker: false,
    sized: false,
    variants: 2,
    build: (c) => {
      const metadata = withSequence(c.sequence, {
        compactionBoundary: true,
        compacted: "user",
        compactionEpoch: 1,
      });
      return {
        raw: true,
        text: JSON.stringify(
          c.variant === 0
            ? entry(c.id, "assistant", "oops", metadata)
            : { id: c.id, role: "assistant", metadata, workspaceId: WS }
        ),
      };
    },
  },
  // Appended last: constructed histories name earlier forms by index.
  {
    // Every read takes a row for the boundary its parsed metadata makes it, however it is spelled.
    name: "respelled compaction boundary",
    kind: "boundary",
    resetMarker: false,
    sized: false,
    variants: RESPELLED_COMPACTION.length,
    build: (c) => {
      const metadata = withSequence(c.sequence, {
        compactionBoundary: true,
        compacted: "user",
        compactionEpoch: 1,
      });
      return {
        written: entry(c.id, "assistant", textParts(c.text), metadata),
        read: entry(c.id, "assistant", textParts(c.readText), metadata),
        respell: RESPELLED_COMPACTION[c.variant],
      };
    },
  },
  {
    name: "respelled reset boundary",
    kind: "boundary",
    resetMarker: true,
    sized: false,
    variants: 1,
    build: (c) => {
      const metadata = withSequence(c.sequence, { contextBoundaryKind: "reset" });
      return {
        written: entry(c.id, "assistant", textParts(c.text), metadata),
        read: entry(c.id, "assistant", textParts(c.readText), metadata),
        respell: RESPELLED_RESET,
      };
    },
  },
];
const formNamed = (name: string): number => LINE_FORMS.findIndex((form) => form.name === name);
const MESSAGE = formNamed("message");
const COMPACTION_BOUNDARY = formNamed("compaction boundary");
const SEALS = [
  COMPACTION_BOUNDARY,
  formNamed("reset boundary"),
  formNamed("boundary with malformed parts"),
];

// ---------------------------------------------------------------------------------------------
// File histories and their plan.
// ---------------------------------------------------------------------------------------------

interface LineHistory {
  form: number;
  variant: number;
  role: number;
  text: number;
  wrap: number;
  size: number;
  sequence: number;
}
interface FileHistory {
  archive: LineHistory[];
  /** The line that opens chat.jsonl when an archive exists: what rotation sealed behind. */
  seal: LineHistory;
  chat: LineHistory[];
  /** chat.jsonl's last line has no newline. */
  tornEnd: boolean;
  /** With an archive: chat.jsonl is gone (a hand edit; rotation always leaves the boundary). */
  noChat: boolean;
  floor: number;
  /** Where the in-order sequences start: 0, 1000, or just below Number.MAX_SAFE_INTEGER. */
  base: number;
  window: number;
  last: number;
}

// Weighted toward the ordinary: a repeated entry is a weight.
const lineHistory: fc.Arbitrary<LineHistory> = fc.record({
  form: fc.constantFrom(
    ...[MESSAGE, MESSAGE, MESSAGE, MESSAGE, MESSAGE, COMPACTION_BOUNDARY],
    ...LINE_FORMS.map((_, index) => index)
  ),
  variant: fc.nat({ max: 15 }),
  role: fc.nat({ max: ROLES.length - 1 }),
  text: fc.nat({ max: TEXTS.length - 1 }),
  wrap: fc.constantFrom(0, 0, 0, 0, 0, 0, ...WRAPS.map((_, index) => index)),
  // A line of 1 MiB or more costs seconds under the gap check's instrumentation, so one sized line
  // in 40 is big; constructed histories carry a row and a boundary over the limit (1 MiB + 1)
  // into every campaign.
  size: fc.oneof(
    { arbitrary: fc.constant(0), weight: 39 },
    { arbitrary: fc.constantFrom(1, 2, 3, 4, 5), weight: 1 }
  ),
  sequence: fc.constantFrom(0, 0, 0, 0, 0, 0, ...SEQUENCES.map((_, index) => index)),
});

const FLOORS = [
  "absent",
  "zero",
  "below the rows",
  "at the rows",
  "above the rows",
  "near the maximum",
  // A next of Number.MAX_SAFE_INTEGER: one append takes it, the next has no safe sequence left.
  "at the maximum",
  "2^53",
  "1e300",
  "string",
  "negative",
  "fraction",
  "not JSON",
  "not an object",
  // At the size bound: a floor padded with spaces to exactly 256 bytes still counts.
  "256 bytes",
  // No floor file this build wrote: over 256 bytes (its first 256 bytes a floor), a directory, a
  // FIFO (readHistorySequenceFloor opens with O_NONBLOCK, so the open waits for no writer), a Unix
  // socket (no open reads one: ENXIO), or a symbolic link to a floor (it opens with O_NOFOLLOW).
  // Each that holds text holds a next above the rows, so a read that took it would refuse an
  // append at the rows' next sequence.
  "oversized",
  "a directory",
  "a FIFO",
  "a socket",
  "a symlink",
] as const;
type FloorForm = (typeof FLOORS)[number];
/** Floor forms that hold no floor whatever their text says. */
const NO_FLOOR_FILE: ReadonlySet<FloorForm> = new Set([
  "oversized",
  "a directory",
  "a FIFO",
  "a socket",
  "a symlink",
]);
/** Floor files whose text holds no safe next. */
const MALFORMED_FLOORS: ReadonlySet<FloorForm> = new Set([
  "string",
  "negative",
  "fraction",
  "not JSON",
  "not an object",
]);
const floorNamed = (name: FloorForm): number => FLOORS.indexOf(name);

const MAX_ARCHIVE = 3;
const MAX_CHAT = 7;
const fileFields = {
  archive: fc.array(lineHistory, { maxLength: MAX_ARCHIVE }),
  seal: lineHistory,
  chat: fc.array(lineHistory, { maxLength: MAX_CHAT }),
  tornEnd: fc.boolean(),
  noChat: fc.constantFrom(false, false, false, false, false, false, false, false, false, true),
  floor: fc.constantFrom(0, 0, 0, ...FLOORS.map((_, index) => index)),
  base: fc.constantFrom(0, 0, 1, 2),
  window: fc.integer({ min: 1, max: 4 }),
  last: fc.constantFrom(1, 2, 3, 50),
};

/** One line as the driver writes it and as the model must read it. */
interface PlanLine {
  form: string;
  wrap: string;
  size: string;
  kind: Kind;
  bytes: Buffer;
  /** What a reader returns for a row. */
  read?: unknown;
  role?: Role;
  /** The written historySequence of a row (undefined when absent). */
  sequence?: unknown;
}
interface FilePlan {
  archive: PlanLine[] | null;
  /** null: no chat.jsonl at all. */
  chat: PlanLine[] | null;
  tornEnd: boolean;
  /** The archive's last line has no newline (the rotation law's grammar only). */
  archiveTornEnd?: boolean;
  floorName: FloorForm;
  /** The floor file's text, or null for none. */
  floor: string | null;
  window: number;
  last: number;
  /** The byte window's maxBytes (the rows law only). */
  windowBytes?: number;
}

/** The newest safe non-negative sequence a row of `lines` holds, or -1 (H-DQ3 B). */
function newestRowSequence(lines: readonly PlanLine[]): number {
  let newest = -1;
  for (const line of lines) {
    if (
      isRow(line.kind) &&
      Number.isSafeInteger(line.sequence) &&
      (line.sequence as number) > newest
    )
      newest = line.sequence as number;
  }
  return newest;
}

/**
 * The floor file's `next`, when it is a safe non-negative integer (H-DQ3 B) or exactly 2^53, which
 * holds Number.MAX_SAFE_INTEGER (DECISION_FLOOR_AT_MAX); else undefined.
 */
function floorNext(plan: Pick<FilePlan, "floor" | "floorName">): number | undefined {
  const floor = plan.floor;
  if (floor === null || NO_FLOOR_FILE.has(plan.floorName)) return undefined;
  try {
    const parsed: unknown = JSON.parse(floor);
    const next =
      typeof parsed === "object" && parsed !== null && "next" in parsed ? parsed.next : undefined;
    return (Number.isSafeInteger(next) && (next as number) >= 0) || next === MAX + 1
      ? (next as number)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The newest sequence the files held: the rows' and the floor's `next - 1`. */
function newestHeld(plan: FilePlan): number {
  const rows = newestRowSequence([...(plan.archive ?? []), ...(plan.chat ?? [])]);
  const next = floorNext(plan);
  return Math.max(rows, next === undefined ? -1 : next - 1);
}

const fitted = (form: LineForm, line: LineHistory) => ({
  variant: line.variant % form.variants,
  size: form.sized ? line.size : 0,
});

/** The JSON text of a built row, in its respelling if it has one. */
function spelled(built: Built): string {
  const json = JSON.stringify(built.written);
  return built.respell?.(json) ?? json;
}

/** Serialize one line; pad a sized line's text so the line has exactly the size's bytes. */
function planLine(line: LineHistory, id: string, sequence: unknown, big: boolean): PlanLine {
  const form = LINE_FORMS[line.form];
  const { variant, size } = fitted(form, line);
  const wrap = WRAPS[line.wrap];
  const target = big ? SIZES[size].bytes : 0;
  const role = ROLES[line.role];
  const render = (padding: string) => {
    const built = form.build({
      id,
      role,
      text: TEXTS[line.text] + padding,
      readText: readText(line.text, padding),
      sequence,
      variant,
    });
    const body = built.raw === true ? built.text : spelled(built);
    let bytes = Buffer.concat([
      Buffer.from(wrap.before),
      Buffer.from(body),
      Buffer.from(wrap.after),
    ]);
    if (built.raw !== true && line.text === INVALID_BYTE_TEXT) {
      const at = bytes.indexOf(Buffer.from("\u00a4"));
      if (at !== -1)
        bytes = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 2)]);
    }
    return { built, bytes };
  };
  let { built, bytes } = render("");
  if (target > bytes.length) ({ built, bytes } = render("x".repeat(target - bytes.length)));
  // A raw line is never readable; a JSON line is when trim() strips its wrap. An unreadable line
  // that holds the reset marker is a garbage floor.
  const readable = wrap.trimmed && built.raw !== true;
  const kind: Kind = readable ? form.kind : form.resetMarker ? "garbage floor" : "no row";
  return {
    form: form.name,
    wrap: wrap.name,
    size: SIZES[target === 0 ? 0 : size].name,
    kind,
    bytes,
    ...(isRow(kind) && built.raw !== true
      ? {
          read: built.read,
          role: (built.read as { role: Role }).role,
          sequence: (built.read as { metadata?: { historySequence?: unknown } }).metadata
            ?.historySequence,
        }
      : {}),
  };
}

function resolveFile(history: FileHistory, room: number): FilePlan {
  const archiveLines = history.archive.length > 0 ? [...history.archive, null] : [];
  const lines = [
    ...archiveLines.map((line, index) => ({
      line: line ?? { ...history.seal, form: SEALS[history.seal.form % SEALS.length] },
      archive: line !== null,
      id: line === null ? "seal" : `a${index}`,
    })),
    ...history.chat.map((line, index) => ({ line, archive: false, id: `c${index}` })),
  ];
  const formOf = (line: LineHistory, archive: boolean): SequenceForm => {
    const form = SEQUENCES[line.sequence];
    return form === "out of order" && archive ? "in order" : form;
  };
  // The safe sequences fill one range: in-order rows take it from the bottom up and out-of-order
  // rows from the top down. Near the maximum the range's top leaves `room` above it.
  const safe = lines.filter(({ line }) =>
    ["in order", "out of order"].includes(SEQUENCES[line.sequence])
  ).length;
  let next = [0, 1000, MAX - room - safe + 1][history.base];
  let top = next + safe - 1;
  // At most one big line per file keeps a history fast.
  let bigUsed = false;
  const planned = lines.map(({ line, archive, id }) => {
    const form = formOf(line, archive);
    const sequence =
      form === "in order"
        ? next++
        : form === "out of order"
          ? top--
          : form === "missing"
            ? undefined
            : SEQUENCE_VALUES[form];
    const big = !bigUsed && fitted(LINE_FORMS[line.form], line).size !== 0;
    if (big) bigUsed = true;
    return { archive, line: planLine(line, id, sequence, big) };
  });
  const archive = planned.filter((entry) => entry.archive).map((entry) => entry.line);
  const chat = planned.filter((entry) => !entry.archive).map((entry) => entry.line);
  const rows = newestRowSequence([...archive, ...chat]);
  const floorName = FLOORS[history.floor];
  const ceiling = MAX - room + 1;
  const floorValue: Record<FloorForm, string | null> = {
    absent: null,
    zero: JSON.stringify({ next: 0 }),
    "below the rows": JSON.stringify({ next: Math.max(0, rows) }),
    "at the rows": JSON.stringify({ next: rows + 1 }),
    "above the rows": JSON.stringify({ next: Math.min(rows + 6, ceiling) }),
    "near the maximum": JSON.stringify({ next: Math.max(rows + 1, ceiling) }),
    "at the maximum": JSON.stringify({ next: MAX }),
    "2^53": JSON.stringify({ next: 2 ** 53 }),
    "1e300": JSON.stringify({ next: 1e300 }),
    string: JSON.stringify({ next: "7" }),
    negative: JSON.stringify({ next: -1 }),
    fraction: JSON.stringify({ next: 2.5 }),
    "not JSON": "{",
    "not an object": "7",
    "256 bytes": JSON.stringify({ next: Math.min(rows + 6, ceiling) }).padEnd(256),
    oversized: JSON.stringify({ next: ceiling + 1 }).padEnd(300),
    "a directory": JSON.stringify({ next: ceiling + 1 }),
    "a FIFO": JSON.stringify({ next: ceiling + 1 }),
    "a socket": JSON.stringify({ next: ceiling + 1 }),
    "a symlink": JSON.stringify({ next: ceiling + 1 }),
  };
  return {
    archive: archive.length > 0 ? archive : null,
    chat:
      (archive.length > 0 && history.noChat) || (chat.length === 0 && !history.tornEnd)
        ? null
        : chat,
    tornEnd: history.tornEnd,
    floorName,
    floor: floorValue[floorName],
    window: history.window,
    last: history.last,
  };
}

// ---------------------------------------------------------------------------------------------
// The model of the reads.
// ---------------------------------------------------------------------------------------------

/** The model's view of a line: what a reader sees, and whether the window scan counts it. */
interface ModelLine {
  kind: Kind;
  read?: unknown;
  role?: Role;
  /** The scan counts every line with at least one byte. */
  counted: boolean;
  /**
   * The line's raw bytes without its newline, which a window's maxBytes counts. Absent for an
   * append, whose bytes the service writes; no byte budget is read after one.
   */
  size?: number;
}
type WindowView =
  | { kind: "window"; reachedEpochStart: boolean; messages: string[] }
  | { kind: "not-windowable" };
interface ExpectedReads {
  provider: string[];
  window: WindowView;
  tightWindow: WindowView;
  byteWindow: WindowView;
  full: string[];
  backward: string[];
  last: string[];
}

/** Canonical JSON (sorted keys), or a digest for a long value, so the trace stays small. */
function fingerprint(value: unknown): string {
  const text = JSON.stringify(value, (_key, field: unknown) =>
    field !== null && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : field
  );
  if (text === undefined) return String(value);
  if (text.length <= 600) return text;
  const id = typeof value === "object" && value !== null && "id" in value ? String(value.id) : "?";
  return `${id} (${text.length} chars) sha256:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

/**
 * Where the provider read starts: at the latest boundary, or just past the latest reset floor,
 * whichever comes later (historyService.ts getHistoryFromLatestBoundary; historyScanner.ts
 * findProviderHistoryStart's floors). `scanFrom` is the first line the backward scan visits.
 */
function startOf(lines: readonly ModelLine[]): { from: number; scanFrom: number } {
  for (let index = lines.length - 1; index >= 0; index--) {
    const kind = lines[index].kind;
    if (kind === "boundary") return { from: index, scanFrom: index };
    if (kind === "reset floor" || kind === "garbage floor")
      return { from: index + 1, scanFrom: index };
  }
  return { from: 0, scanFrom: 0 };
}

/** The lines the window scan visits, newest first: every counted line back to the start's line. */
function visitedLines(lines: readonly ModelLine[]): number[] {
  const { scanFrom } = startOf(lines);
  const visited: number[] = [];
  for (let index = lines.length - 1; index >= scanFrom; index--)
    if (lines[index].counted) visited.push(index);
  return visited;
}

/** How many of the newest visited lines fit both `maxRows` and `maxBytes` raw row bytes. */
function fittingLines(
  lines: readonly ModelLine[],
  visited: readonly number[],
  maxRows: number,
  maxBytes: number
): number {
  let bytes = 0;
  let fit = 0;
  for (const index of visited) {
    bytes += lines[index].size ?? 0;
    if (fit === maxRows || bytes > maxBytes) break;
    fit++;
  }
  return fit;
}

/**
 * The chat-open window (historyScanner.ts, contract of readProviderHistoryWindow): the scan counts
 * every line it visits from the end back to the start's line; an epoch whose lines fit `maxRows`
 * and `maxBytes` raw row bytes comes back whole, else the newest lines that fit both, trimmed
 * forward to the first user row after an assistant row, or "not-windowable" when there is none.
 */
function windowOf(lines: readonly ModelLine[], maxRows: number, maxBytes = Infinity): WindowView {
  const { from } = startOf(lines);
  const visited = visitedLines(lines);
  const fit = fittingLines(lines, visited, maxRows, maxBytes);
  const kept = visited
    .slice(0, fit)
    .filter((index) => index >= from)
    .reverse();
  const messages = kept.flatMap((index) => (isRow(lines[index].kind) ? [lines[index]] : []));
  if (fit === visited.length)
    return {
      kind: "window",
      reachedEpochStart: true,
      messages: messages.map((line) => fingerprint(line.read)),
    };
  const start = messages.findIndex(
    (line, index) => index > 0 && line.role === "user" && messages[index - 1].role === "assistant"
  );
  if (start === -1) return { kind: "not-windowable" };
  return {
    kind: "window",
    reachedEpochStart: false,
    messages: messages.slice(start).map((line) => fingerprint(line.read)),
  };
}

function expectedReads(
  lines: readonly ModelLine[],
  plan: { window: number; last: number; windowBytes?: number }
): ExpectedReads {
  const rows = lines.filter((line) => isRow(line.kind)).map((line) => fingerprint(line.read));
  const { from } = startOf(lines);
  return {
    provider: lines
      .slice(from)
      .filter((line) => isRow(line.kind))
      .map((line) => fingerprint(line.read)),
    window: windowOf(lines, 1000),
    tightWindow: windowOf(lines, plan.window),
    byteWindow: windowOf(lines, 1000, plan.windowBytes),
    full: rows,
    backward: [...rows].reverse(),
    last: rows.slice(-plan.last),
  };
}

/** What a reader takes a line for: a boundary over the boundary row ceiling is no start, a row. */
const readKind = (line: PlanLine): Kind =>
  line.kind === "boundary" && line.bytes.length > BOUNDARY_ROW_CEILING ? "row" : line.kind;

const modelLines = (plan: FilePlan): ModelLine[] =>
  [...(plan.archive ?? []), ...(plan.chat ?? [])].map((line) => ({
    kind: readKind(line),
    read: line.read,
    role: line.role,
    counted: line.bytes.length > 0,
    size: line.bytes.length,
  }));

// ---------------------------------------------------------------------------------------------
// The driver.
// ---------------------------------------------------------------------------------------------

/** A call's record: what it returned, its Err, what it threw, or that it never settled. */
type Outcome<T> = { ok: T } | { err: string } | { threw: string } | { hung: string };

/** The calls that broke the lock and handle laws, each at its checkpoint, in call order. */
interface Audits {
  /** Calls that acquired a lock their own caller held. */
  reentries: string[];
  /** Calls that left a file handle they opened open. */
  leaks: string[];
}

interface Root {
  service: HistoryService;
  /** Another HistoryService over the same files: a restart, or a second live backend. */
  restart: () => HistoryService;
  dir: string;
  root: string;
  /** The file of the workspace's history write lock. */
  lockPath: string;
  /** Charge the re-entries and leaked handles since the last call to `checkpoint`. */
  audit: (checkpoint: string) => void;
  audits: Audits;
  cleanup: () => Promise<void>;
}

const scrub = (text: string, root: string) => text.split(root).join("<root>").slice(0, 300);

/**
 * A call that has not settled by then never will. A lock the service acquires while its caller
 * holds it fails at once (heldLocks), so this deadline only stops a call that loops or waits on
 * something else; legal calls settle in seconds, even over a 3 MiB line under the gap check's
 * instrumentation. The history stops there (every later call would wait on the same thing), so
 * its failure comes before half its test's limit and is reported in time.
 */
const SETTLE_MS = 30_000;

async function attempt<T, R>(
  root: Root,
  checkpoint: string,
  call: () => Promise<{ success: true; data: T } | { success: false; error: string }>,
  view: (data: T) => R
): Promise<Outcome<R>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = (async () => call())();
  // The call may still settle after the deadline, against a root that cleanup removed.
  pending.catch(() => undefined);
  const hung = new Promise<"hung">((resolve) => {
    timer = setTimeout(() => resolve("hung"), SETTLE_MS);
  });
  try {
    const result = await Promise.race([pending, hung]);
    if (result === "hung") return { hung: `the call did not settle in ${SETTLE_MS / 1000} s` };
    return result.success ? { ok: view(result.data) } : { err: scrub(result.error, root.root) };
  } catch (error) {
    return {
      threw: scrub(
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        root.root
      ),
    };
  } finally {
    clearTimeout(timer);
    root.audit(checkpoint);
  }
}

/** A call that hung ends the history, once its outcome is recorded. */
function endIfHung(outcome: Outcome<unknown>): void {
  if ("hung" in outcome) throw new Error(outcome.hung);
}

/** The SessionFiles of the services, counting the handles they open and have not closed. */
/** The FIFOs the driver made, which no process ever writes. */
const FIFOS = new Set<string>();

/** Whether an open with these flags waits for a FIFO's other end: read or write only, blocking. */
function waitsForOtherEnd(flags: unknown): boolean {
  const access = fsConstants.O_WRONLY | fsConstants.O_RDWR;
  if (typeof flags === "number")
    return (flags & fsConstants.O_NONBLOCK) === 0 && (flags & access) !== fsConstants.O_RDWR;
  return typeof flags !== "string" || !flags.includes("+");
}

function countedFiles(files: SessionFiles): { files: SessionFiles; open: () => number } {
  let open = 0;
  const openHandle: SessionFiles["promises"]["open"] = async (...args) => {
    // No process writes the driver's FIFOs, so a blocking open of one would never end; as with a
    // held lock (heldLocks), it throws at once and is charged to the call.
    const [target, flags] = args;
    if (FIFOS.has(String(target)) && waitsForOtherEnd(flags)) {
      if ((await fs.lstat(String(target)).catch(() => null))?.isFIFO())
        throw new Error(`opened the FIFO ${String(target)} so that it waits for its other end`);
    }
    const handle = await files.promises.open(...args);
    open++;
    const close = handle.close.bind(handle);
    let closed = false;
    // A close counts when it is called, so a close the caller does not await still counts.
    handle.close = () => {
      if (!closed) open--;
      closed = true;
      return close();
    };
    return handle;
  };
  return {
    files: { ...files, promises: { ...files.promises, open: openHandle } },
    open: () => open,
  };
}

/**
 * The SessionLocks of the services, refusing a lock that is already held. The driver runs one
 * call at a time, so a held lock is held by the caller itself: waiting on it would never end (the
 * in-process mutex) or end only at the lock's timeout (the lock file), so the acquisition throws
 * at once and is charged to the call.
 */
function heldLocks(locks: SessionLocks, reentered: string[]): SessionLocks {
  const held = new Set<string>();
  const take = (key: string) => {
    if (held.has(key)) {
      reentered.push(key);
      throw new Error(`acquired ${key}, which its caller holds`);
    }
    held.add(key);
  };
  return {
    ...locks,
    workspaceFiles: {
      withLock: async (key, operation) => {
        take(`the workspace mutex of ${key}`);
        try {
          return await locks.workspaceFiles.withLock(key, operation);
        } finally {
          held.delete(`the workspace mutex of ${key}`);
        }
      },
    },
    acquireProcessFileLock: async (options) => {
      const key = `the lock file ${path.basename(options.lockPath)}`;
      take(key);
      let lock: Awaited<ReturnType<SessionLocks["acquireProcessFileLock"]>>;
      try {
        lock = await locks.acquireProcessFileLock(options);
      } catch (error) {
        held.delete(key);
        throw error;
      }
      return {
        assertStillOwned: () => lock.assertStillOwned(),
        [Symbol.asyncDispose]: async () => {
          held.delete(key);
          await lock[Symbol.asyncDispose]();
        },
      };
    },
  };
}

const CEILING_PARTS = { boundaryRowCeiling: BOUNDARY_ROW_CEILING };
const DECISION_BOUNDARY_CEILING =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (P4): a durable compaction boundary over the service's boundary ceiling is no start, and the oracle lowers the ceiling through HistoryServiceParts.boundaryRowCeiling.";

/** `wrap`, when given, is a layer under the counting one (the reclaim law's successor). */
async function openRoot(
  plan: FilePlan,
  wrap?: (files: SessionFiles) => SessionFiles
): Promise<Root> {
  const created = await createTestHistoryService();
  const dir = path.join(created.config.sessionsDir, WS);
  // A workspace with no history files has no session directory yet; the first append makes it.
  if (plan.archive || plan.chat || plan.floor !== null) await fs.mkdir(dir, { recursive: true });
  const joined = (lines: readonly PlanLine[], newline: boolean) =>
    Buffer.concat(
      lines.flatMap((line, index) =>
        index < lines.length - 1 || newline ? [line.bytes, Buffer.from("\n")] : [line.bytes]
      )
    );
  // The files a history starts with are private, as the service leaves its own ("file modes").
  const PRIVATE = { mode: 0o600 } as const;
  if (plan.archive)
    await fs.writeFile(
      path.join(dir, CHAT_ARCHIVE_FILE_NAME),
      joined(plan.archive, !(plan.archiveTornEnd ?? false)),
      PRIVATE
    );
  if (plan.chat)
    await fs.writeFile(path.join(dir, CHAT_FILE_NAME), joined(plan.chat, !plan.tornEnd), PRIVATE);
  const floorPath = path.join(dir, HISTORY_SEQUENCE_FLOOR_FILE_NAME);
  const listening: net.Server[] = [];
  if (plan.floorName === "a directory") await fs.mkdir(floorPath);
  // Node has no mkfifo; a FIFO with no writer blocks an open without O_NONBLOCK.
  else if (plan.floorName === "a FIFO") {
    execFileSync("mkfifo", [floorPath]);
    FIFOS.add(floorPath);
  } else if (plan.floorName === "a socket") {
    // A listening server keeps its socket file until it closes, which cleanup does.
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(floorPath, resolve);
    });
    listening.push(server);
  } else if (plan.floorName === "a symlink" && plan.floor !== null) {
    await fs.writeFile(path.join(dir, "floor-target.json"), plan.floor, PRIVATE);
    await fs.symlink("floor-target.json", floorPath);
  } else if (plan.floor !== null) await fs.writeFile(floorPath, plan.floor, PRIVATE);
  const reentered: string[] = [];
  const counted = countedFiles(wrap ? wrap(created.files) : created.files);
  const locks = heldLocks(buildSessionLocks(SessionLocksNode), reentered);
  const audits: Audits = { reentries: [], leaks: [] };
  let charged = 0;
  let leaked = 0;
  // The first service joins the workspace id to sessionsDir; every later one asks a locator for
  // the session directory (HistorySessionLocation takes either), so both lead to the same files.
  const located = {
    rootDir: created.config.rootDir,
    getSessionDir: (workspaceId: string) => path.join(created.config.sessionsDir, workspaceId),
  };
  return {
    service: new HistoryService(created.config, counted.files, locks, CEILING_PARTS),
    restart: () => new HistoryService(located, counted.files, locks, CEILING_PARTS),
    dir,
    root: created.tempDir,
    lockPath: historyWriteLockPath(created.config.rootDir, WS),
    audit: (checkpoint) => {
      if (reentered.length > charged)
        audits.reentries.push(`${checkpoint}: ${reentered.slice(charged).join(", ")}`);
      charged = reentered.length;
      const open = counted.open();
      if (open > leaked) audits.leaks.push(`${checkpoint}: ${open - leaked} left open`);
      leaked = Math.max(leaked, open);
    },
    audits,
    cleanup: async () => {
      for (const server of listening) await new Promise((resolve) => server.close(resolve));
      await created.cleanup();
    },
  };
}

/** A window as the model writes it; any kind but a window keeps its value, so a wrong one differs. */
const windowView = (
  data:
    | { kind: "window"; reachedEpochStart: boolean; messages: unknown[] }
    | { kind: "not-windowable" }
): WindowView =>
  data.kind === "window"
    ? {
        kind: "window",
        reachedEpochStart: data.reachedEpochStart,
        messages: data.messages.map(fingerprint),
      }
    : { kind: data.kind };

const READS = ["provider", "window", "tight window", "full", "full backward", "last"] as const;
/**
 * The rows law also reads a window that its byte budget binds (`plan.windowBytes`). Only file
 * histories have one: the model knows no appended row's bytes.
 */
const ROWS_READS = [...READS, "byte window"] as const;
type Read = (typeof ROWS_READS)[number];

/** `reads` (default every read), each recorded at `<label>: <read>`. */
async function observeReads(
  root: Root,
  service: HistoryService,
  label: string,
  plan: FilePlan & { ops?: readonly unknown[] },
  observe: (checkpoint: string, value: unknown) => void,
  reads: readonly Read[] = READS
): Promise<void> {
  const calls = readCalls(root, service, plan);
  for (const read of reads) {
    const checkpoint = `${label}: ${read}`;
    const outcome = await calls[read](checkpoint);
    observe(checkpoint, outcome);
    endIfHung(outcome);
  }
}

/** Each read as a call that records its outcome, viewed as the model writes it. */
function readCalls(
  root: Root,
  service: HistoryService,
  plan: FilePlan & { ops?: readonly unknown[] }
): Record<Read, (checkpoint: string) => Promise<Outcome<unknown>>> {
  // No read owes more rows than the files have lines plus the appends; a read that goes on past
  // that (a loop that never ends) is stopped there, so its trace stays small and still differs.
  const bound =
    (plan.archive?.length ?? 0) + (plan.chat?.length ?? 0) + (plan.ops?.length ?? 0) + 1;
  const collect = (direction: "forward" | "backward") => async () => {
    const seen: unknown[] = [];
    const result = await service.iterateFullHistory(WS, direction, (chunk) => {
      seen.push(...chunk);
      return seen.length <= bound;
    });
    return result.success ? { success: true as const, data: seen } : result;
  };
  return {
    provider: (checkpoint) =>
      attempt(
        root,
        checkpoint,
        () => service.getHistoryFromLatestBoundary(WS),
        (data) => data.map(fingerprint)
      ),
    window: (checkpoint) =>
      attempt(
        root,
        checkpoint,
        () =>
          service.getHistoryWindowFromLatestBoundary(WS, { maxRows: 1000, maxBytes: MAX_BYTES }),
        windowView
      ),
    "tight window": (checkpoint) =>
      attempt(
        root,
        checkpoint,
        () =>
          service.getHistoryWindowFromLatestBoundary(WS, {
            maxRows: plan.window,
            maxBytes: MAX_BYTES,
          }),
        windowView
      ),
    "byte window": (checkpoint) =>
      attempt(
        root,
        checkpoint,
        () =>
          service.getHistoryWindowFromLatestBoundary(WS, {
            maxRows: 1000,
            maxBytes: plan.windowBytes ?? MAX_BYTES,
          }),
        windowView
      ),
    full: (checkpoint) =>
      attempt(root, checkpoint, collect("forward"), (data) => data.map(fingerprint)),
    "full backward": (checkpoint) =>
      attempt(root, checkpoint, collect("backward"), (data) => data.map(fingerprint)),
    last: (checkpoint) =>
      attempt(
        root,
        checkpoint,
        () => service.getLastMessages(WS, plan.last),
        (data) => data.map(fingerprint)
      ),
  };
}

const expectedFor = (expected: ExpectedReads, read: Read): unknown =>
  ({
    provider: expected.provider,
    window: expected.window,
    "tight window": expected.tightWindow,
    "byte window": expected.byteWindow,
    full: expected.full,
    "full backward": expected.backward,
    last: expected.last,
  })[read];

function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

/** The outcome at `checkpoint`; a call that threw breaks "no brick" before any other law. */
function outcomeAt<T>(
  observations: readonly Observation[],
  checkpoint: string,
  law: string
): { outcome: { ok: T } | { err: string } } | { verdict: Verdict } {
  const outcome = observed(observations, checkpoint) as Outcome<T> | undefined;
  if (outcome === undefined)
    return { verdict: violation(checkpoint, "the driver recorded no result", law) };
  if ("threw" in outcome)
    return { verdict: violation(checkpoint, `the call threw ${outcome.threw}`, "no brick") };
  if ("hung" in outcome) return { verdict: violation(checkpoint, outcome.hung, "no brick") };
  return { outcome };
}

/** `law` at every read under `label`; a read that returns Err breaks "no brick". */
function checkReads(
  observations: readonly Observation[],
  label: string,
  expected: ExpectedReads,
  law: string,
  reads: readonly Read[] = READS
): Verdict | undefined {
  for (const read of reads) {
    const checkpoint = `${label}: ${read}`;
    const result = outcomeAt<unknown>(observations, checkpoint, law);
    if ("verdict" in result) return result.verdict;
    if ("err" in result.outcome)
      return violation(checkpoint, `the read returned Err ${result.outcome.err}`, "no brick");
    const difference = differs(checkpoint, law, result.outcome.ok, expectedFor(expected, read));
    if (difference) return difference;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// "rows": every read of every file.
// ---------------------------------------------------------------------------------------------

/**
 * A file history of the rows law: a byte budget for the byte window, set from the newest `window`
 * lines the scan visits, so the budget binds at a line the plan chooses.
 */
interface RowsHistory extends FileHistory {
  /** The newest `window` visited lines' raw bytes exactly, one byte less, or one more. */
  byteBudget: "exact" | "short" | "over";
}
const rowsHistory: fc.Arbitrary<RowsHistory> = fc.record({
  ...fileFields,
  byteBudget: fc.constantFrom("exact", "exact", "short", "over"),
});
const resolveRows = (history: RowsHistory): FilePlan => {
  const plan = resolveFile(history, 0);
  const lines = modelLines(plan);
  const newest = visitedLines(lines).slice(0, history.window);
  const bytes = newest.reduce((sum, index) => sum + (lines[index].size ?? 0), 0);
  const slack = { exact: 0, short: -1, over: 1 }[history.byteBudget];
  return { ...plan, windowBytes: Math.max(0, bytes + slack) };
};

/** Line kinds where the provider read's backward scan of chat.jsonl stops. */
const STARTS: ReadonlySet<string> = new Set(["boundary", "reset floor", "garbage floor"]);

/** Where the byte window's budget binds: before the epoch's start, and exactly at a line. */
function byteWindowReached(lines: readonly ModelLine[], maxBytes: number | undefined): string[] {
  if (maxBytes === undefined) return [];
  const visited = visitedLines(lines);
  const fit = fittingLines(lines, visited, 1000, maxBytes);
  if (fit === visited.length) return [];
  const kept = visited.slice(0, fit).reduce((sum, index) => sum + (lines[index].size ?? 0), 0);
  return [
    "window cut by its byte budget",
    ...(kept === maxBytes ? ["window at an exact byte fit"] : []),
  ];
}

const fileReached = (plan: FilePlan): string[] => {
  const lines = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  const model = modelLines(plan);
  const chatModel = (plan.chat ?? []).map(readKind);
  const tight = windowOf(model, plan.window);
  const lastChat = plan.chat?.at(-1);
  const newestStartIndex = (plan.chat ?? []).findLastIndex((line) => STARTS.has(readKind(line)));
  const newestStart = plan.chat?.[newestStartIndex];
  return [
    ...(newestStart?.kind === "boundary" && newestStart.bytes.length === BOUNDARY_ROW_CEILING
      ? ["provider read starts at a boundary at the ceiling"]
      : []),
    ...(lines.some((line) => line.kind === "boundary" && readKind(line) === "row")
      ? ["boundary over the ceiling"]
      : []),
    ...(lines.some((line) => isRow(line.kind) && NON_JSON_WRAPS.has(line.wrap))
      ? ["row in non-JSON whitespace"]
      : []),
    ...(plan.archive && plan.chat?.[0]?.kind === "boundary" && plan.chat[0].wrap === "BOM before"
      ? ["BOM before a rotated boundary"]
      : []),
    ...(lines.some((line) => line.form === "non-message JSON") ? ["non-message JSON"] : []),
    ...(plan.archive &&
    !chatModel.some(
      (kind) => kind === "boundary" || kind === "reset floor" || kind === "garbage floor"
    )
      ? ["provider read from the archive"]
      : []),
    // The provider read scans chat.jsonl backward and stops at the newest boundary or floor, so
    // an oversized line counts only where that scan reaches it.
    ...(newestStart?.kind === "boundary" &&
    newestStart.bytes.length > SESSION_HISTORY_MAX_LINE_BYTES
      ? ["provider read starts at an oversized boundary"]
      : []),
    ...((plan.chat ?? [])
      .slice(newestStartIndex + 1)
      .some((line) => line.kind === "row" && line.bytes.length > SESSION_HISTORY_MAX_LINE_BYTES)
      ? ["provider read crosses an oversized row"]
      : []),
    ...((plan.chat ?? [])
      .slice(newestStartIndex + 1)
      .some((line) => line.kind === "row" && line.bytes.length === SESSION_HISTORY_MAX_LINE_BYTES)
      ? ["provider read crosses a row at the line limit"]
      : []),
    ...((plan.chat ?? [])
      .slice(newestStartIndex + 1)
      .some(
        (line) =>
          line.kind === "row" &&
          line.bytes.length > SESSION_HISTORY_MAX_LINE_BYTES &&
          line.bytes.includes(SESSION_HISTORY_COMPACTION_BOUNDARY_NEEDLE)
      )
      ? ["oversized row spelling the boundary key"]
      : []),
    ...((plan.chat ?? [])
      .slice(newestStartIndex + 1)
      .some(
        (line) =>
          line.kind === "no row" &&
          line.form === "compaction boundary" &&
          line.bytes.length > SESSION_HISTORY_MAX_LINE_BYTES
      )
      ? ["oversized boundary that is no JSON"]
      : []),
    ...(newlineAtChunkEdge(plan) ? ["newline at a scan-chunk edge"] : []),
    ...(lines.some((line) => line.kind === "reset floor" || line.kind === "garbage floor")
      ? ["reset floor"]
      : []),
    // The provider scan never parses a row over the line limit, so it cannot tell that row from
    // the unreadable lines after a garbage floor; the read owes it all the same.
    ...(newestStart?.kind === "garbage floor" &&
    ((plan.chat ?? []).slice(newestStartIndex + 1).find((line) => isRow(line.kind))?.bytes.length ??
      0) > SESSION_HISTORY_MAX_LINE_BYTES
      ? ["oversized row first after a garbage floor"]
      : []),
    ...(tight.kind === "window" && !tight.reachedEpochStart ? ["trimmed window"] : []),
    ...byteWindowReached(model, plan.windowBytes),
    ...(tight.kind === "not-windowable" ? ["window not windowable"] : []),
    ...(plan.tornEnd && lastChat?.form === "torn row" ? ["torn tail"] : []),
    ...(plan.tornEnd && lastChat && isRow(lastChat.kind)
      ? ["complete last row without a newline"]
      : []),
    ...(lines.some((line) => line.bytes.length === SESSION_HISTORY_MAX_LINE_BYTES)
      ? ["line of exactly 1 MiB"]
      : []),
    ...(lines.length > 0 && !lines.some((line) => isRow(line.kind)) ? ["garbage-only file"] : []),
    ...(lines.some((line) => line.form === "boundary with malformed parts")
      ? ["boundary with malformed parts"]
      : []),
    ...(lines.some(
      (line) =>
        line.form === "invalid UTF-8 line" || (isRow(line.kind) && line.bytes.includes(0xff))
    )
      ? ["invalid UTF-8"]
      : []),
    ...(plan.archive && !plan.chat ? ["archive without chat.jsonl"] : []),
  ];
};

/** A newline at the first byte of one of the provider scan's chunks of chat.jsonl. */
function newlineAtChunkEdge(plan: FilePlan): boolean {
  const chat = plan.chat ?? [];
  const bytes = Buffer.concat(
    chat.flatMap((line, index) =>
      index < chat.length - 1 || !plan.tornEnd ? [line.bytes, Buffer.from("\n")] : [line.bytes]
    )
  );
  for (
    let at = bytes.length - SESSION_HISTORY_SCAN_CHUNK_BYTES;
    at >= 0;
    at -= SESSION_HISTORY_SCAN_CHUNK_BYTES
  )
    if (bytes[at] === 10) return true;
  return false;
}

const line = (form: number, overrides: Partial<LineHistory> = {}): LineHistory => ({
  form,
  variant: 0,
  role: 0,
  text: 0,
  wrap: 0,
  size: 0,
  sequence: 0,
  ...overrides,
});
const USER = 0;
const ASSISTANT = 1;
/** Generated chat.jsonl lines without the boundaries and floors a provider read starts at. */
const withoutStarts = (chat: readonly LineHistory[]): LineHistory[] =>
  chat.filter((entry) => {
    const form = LINE_FORMS[entry.form];
    return form.kind !== "boundary" && !form.resetMarker;
  });
/** `entry` with an in-order sequence in place of an out-of-order one. */
const inOrder = (entry: LineHistory): LineHistory =>
  SEQUENCES[entry.sequence] === "out of order" ? { ...entry, sequence: 0 } : entry;
/** Put `lines` first in chat.jsonl (which exists), keeping the file within the grammar's bounds. */
const withChat = <H extends FileHistory>(generated: H, ...lines: LineHistory[]): H => ({
  ...generated,
  noChat: false,
  chat: [...lines, ...generated.chat].slice(0, MAX_CHAT),
});

const FILE_STATES = [
  "row in non-JSON whitespace",
  "BOM before a rotated boundary",
  "non-message JSON",
  "provider read from the archive",
  "provider read starts at an oversized boundary",
  "provider read crosses an oversized row",
  "provider read crosses a row at the line limit",
  "reset floor",
  "oversized row first after a garbage floor",
  "trimmed window",
  "window cut by its byte budget",
  "window at an exact byte fit",
  "provider read starts at a boundary at the ceiling",
  "boundary over the ceiling",
  "torn tail",
  "oversized row spelling the boundary key",
  "oversized boundary that is no JSON",
  "newline at a scan-chunk edge",
] as const;
const FILE_MEASURED = [
  "window not windowable",
  "complete last row without a newline",
  "line of exactly 1 MiB",
  "garbage-only file",
  "boundary with malformed parts",
  "invalid UTF-8",
  "archive without chat.jsonl",
] as const;

const FILE_CONSTRUCTED = [
  {
    // F3: a BOM before the boundary that opens chat.jsonl after rotation.
    name: "a BOM before the rotated boundary",
    enters: ["BOM before a rotated boundary", "row in non-JSON whitespace"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      seal: line(0, { wrap: BOM_WRAP }),
      noChat: false,
    }),
  },
  {
    name: "a row in each non-JSON whitespace",
    enters: ["row in non-JSON whitespace"],
    build: (generated: RowsHistory): RowsHistory =>
      withChat(
        generated,
        ...WRAPS.flatMap((wrap, index) =>
          NON_JSON_WRAPS.has(wrap.name) ? [line(MESSAGE, { wrap: index, role: index % 2 })] : []
        )
      ),
  },
  // F2: valid JSON that is no message between rows, every value in three files of the grammar.
  ...[0, 5, 10].map((first) => ({
    name: `non-message JSON values ${first} to ${Math.min(first + 4, NON_MESSAGE_COUNT - 1)} between rows`,
    enters: ["non-message JSON"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      noChat: false,
      chat: [
        line(MESSAGE),
        ...Array.from({ length: Math.min(5, NON_MESSAGE_COUNT - first) }, (_, offset) =>
          line(formNamed("non-message JSON"), { variant: first + offset })
        ),
        line(MESSAGE, { role: ASSISTANT }),
      ],
    }),
  })),
  {
    // F4: rotation sealed the archive behind a boundary whose parts are malformed.
    name: "an archive sealed behind a boundary with malformed parts",
    enters: ["provider read from the archive"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [line(MESSAGE), line(COMPACTION_BOUNDARY), line(MESSAGE, { role: ASSISTANT })],
      seal: line(2),
      noChat: false,
      chat: withoutStarts(generated.chat),
    }),
  },
  {
    name: "an oversized boundary",
    enters: ["provider read starts at an oversized boundary"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE),
        line(COMPACTION_BOUNDARY, { size: 2 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    // The oversized row spells the boundary key, so the scan must parse it to refuse it.
    name: "an oversized malformed boundary",
    enters: ["oversized row spelling the boundary key", "provider read crosses an oversized row"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE),
        line(formNamed("malformed boundary"), { size: 2 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    // It spells a compaction boundary, so the scan re-reads it; it is no JSON, so the parse
    // fails and it is no boundary and no row for any read.
    name: "an oversized boundary that is no JSON",
    enters: ["oversized boundary that is no JSON"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE),
        line(COMPACTION_BOUNDARY, { size: 2, wrap: UNTRIMMED_WRAP }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    // The first row's newline is the last chunk's first byte.
    name: "a newline at the first byte of a scan chunk",
    enters: ["newline at a scan-chunk edge"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [],
      noChat: false,
      chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT, size: 4 })],
      tornEnd: false,
    }),
  },
  {
    name: "a row one byte over the line limit",
    enters: ["provider read crosses an oversized row"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(formNamed("tool message"), { size: 2 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    // At the line limit the scan still buffers and classifies the row; one byte more streams it.
    name: "a row at the line limit",
    enters: ["provider read crosses a row at the line limit"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE, { size: 1 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    name: "both reset floors",
    enters: ["reset floor"],
    build: (generated: RowsHistory): RowsHistory =>
      withChat(
        generated,
        line(MESSAGE),
        line(formNamed("reset floor row")),
        line(MESSAGE, { role: ASSISTANT }),
        line(formNamed("garbage holding the reset marker")),
        line(MESSAGE)
      ),
  },
  {
    // #8525: unreadable lines on both sides of the row over the line limit, so the row ends the
    // run of unreadable lines that the garbage floor excludes whichever side of it they lie.
    name: "an oversized row between unreadable lines after a garbage floor",
    enters: [
      "oversized row first after a garbage floor",
      "provider read crosses an oversized row",
      "reset floor",
    ],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [],
      noChat: false,
      chat: [
        line(MESSAGE),
        line(formNamed("garbage holding the reset marker")),
        line(formNamed("malformed JSON")),
        line(MESSAGE, { role: ASSISTANT, size: 2 }),
        line(formNamed("malformed JSON"), { variant: 1 }),
        line(MESSAGE),
      ],
      tornEnd: false,
    }),
  },
  {
    name: "a tight window over turns",
    enters: ["trimmed window"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [],
      noChat: false,
      chat: [
        line(MESSAGE, { role: USER }),
        line(MESSAGE, { role: ASSISTANT }),
        line(MESSAGE, { role: USER }),
        line(MESSAGE, { role: ASSISTANT }),
        line(MESSAGE, { role: USER }),
      ],
      window: 4,
    }),
  },
  {
    // At the boundary row ceiling the boundary is re-read and starts the read.
    name: "a boundary at the boundary row ceiling",
    enters: ["provider read starts at a boundary at the ceiling"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE),
        line(COMPACTION_BOUNDARY, { size: 3 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    // A byte over the ceiling the boundary is no start, and the read starts at the one before it.
    name: "a boundary one byte over the boundary row ceiling",
    enters: ["boundary over the ceiling"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(MESSAGE),
        line(COMPACTION_BOUNDARY),
        line(MESSAGE, { role: ASSISTANT }),
        line(COMPACTION_BOUNDARY, { size: 5, variant: 1 }),
        line(MESSAGE)
      ),
      archive: [],
    }),
  },
  {
    // The budget is the newest four lines' bytes exactly: one byte less keeps three of them.
    name: "a byte budget over turns",
    enters: ["window cut by its byte budget", "window at an exact byte fit", "trimmed window"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      archive: [],
      noChat: false,
      chat: [
        line(MESSAGE, { role: USER }),
        line(MESSAGE, { role: ASSISTANT }),
        line(MESSAGE, { role: USER }),
        line(MESSAGE, { role: ASSISTANT }),
        line(MESSAGE, { role: USER }),
      ],
      window: 4,
      byteBudget: "exact",
    }),
  },
  {
    name: "a torn tail",
    enters: ["torn tail"],
    build: (generated: RowsHistory): RowsHistory => ({
      ...generated,
      noChat: false,
      chat: [...generated.chat.slice(0, MAX_CHAT - 1), line(formNamed("torn row"), { variant: 1 })],
      tornEnd: true,
    }),
  },
];

oracleProperty({
  id: "history-load-rows",
  owns: [
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.iterateForward",
    "src/node/services/historyService.ts#HistoryService.iterateBackward",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/node/services/historyScanner.ts#readProviderHistory",
    "src/node/services/historyScanner.ts#readProviderHistoryWindow",
    "src/node/services/historyScanner.ts#scanHistorySnapshot",
    "src/common/utils/messages/compactionBoundary.ts#isDurableCompactionBoundaryMarker",
    "src/common/utils/messages/compactionBoundary.ts#isDurableContextResetBoundaryMarker",
  ],
  law: {
    statement:
      "For every chat.jsonl and archive of the grammar, getHistoryFromLatestBoundary returns exactly the rows from the latest durable boundary on (or past the latest reset floor), archive first, in file order; getHistoryWindowFromLatestBoundary the newest of them (the whole epoch when its lines fit maxRows and maxBytes raw row bytes, else the newest lines that fit both, trimmed to the first user row after an assistant row, or not-windowable); iterateFullHistory (forward and backward) every row and getLastMessages(n) the last n. A row is a line that, after trim(), parses as a message (string id, role user, assistant or system, metadata absent or a plain object, parts passing the parts schema), read back with the documented normalizations; the same holds on a new service over the same files. A durable compaction boundary whose line is over the service's boundary ceiling (SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES unless the oracle sets a smaller one) is no start; it is still a row.",
    authority: `${AGENTS} historyService.ts, the docs of getHistoryFromLatestBoundary ("Read messages from a compaction boundary onward. Falls back to full history if no boundary exists"), getHistoryWindowFromLatestBoundary (with the readProviderHistoryWindow contract in historyScanner.ts) and iterateFullHistory ("Iterate over ALL messages in history (sealed archive + active chat.jsonl)"); compactionBoundary.ts isDurableCompactionBoundaryMarker ("malformed persisted boundary metadata should be ignored"); historyService.test.ts "should skip malformed JSON lines" and "does not treat malformed compactionBoundary rows as structural boundaries"; historyService.providerPrivacy.test.ts:350; normalizePersistedMessage.ts (legacy migration and tool payload depth bound); contextBudget.ts, SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES ("beyond this the row keeps the older skip-and-fall-back behavior"). ${DECISION_TRIM} ${DECISION_FILTER} ${DECISION_BOUNDARY_CEILING}`,
    limits:
      "Reset floors come only from a user row of reset kind or an unreadable line holding the reset marker, and none is over the line limit. An oversized message after a garbage floor stays excluded with the floor's unreadable run when its own JSON holds a \"reset\" value token or it lies between a marker's key and its value (fail-closed). No row repeats byte for byte across the archive and chat.jsonl. The archive ends in a newline. No file is replaced during a read (providerPrivacy:385 expects an error there). The oracle sets a ceiling of 3 MiB, above the 1 MiB line limit so that the 1 MiB + 1 boundary stays a start; at the default, one provider read of a boundary over 64 MiB took 15 to 32 s uninstrumented (measured), past the driver's 30 s deadline.",
  },
  histories: {
    arbitrary: rowsHistory,
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: [...FILE_STATES],
    measured: [...FILE_MEASURED],
    constructed: FILE_CONSTRUCTED,
  },
  resolve: resolveRows,
  reached: fileReached,
  model: (plan) => expectedReads(modelLines(plan), plan),
  driver: async (plan, observe) => {
    const root = await openRoot(plan);
    try {
      await observeReads(root, root.service, "load", plan, observe, ROWS_READS);
      await observeReads(root, root.restart(), "after a restart", plan, observe, ROWS_READS);
    } finally {
      await root.cleanup();
    }
  },
  check: (_plan, observations, expected) =>
    checkReads(observations, "load", expected, "rows", ROWS_READS) ??
    checkReads(observations, "after a restart", expected, "rows", ROWS_READS) ??
    pass,
  calibrations: [
    {
      name: "the full read keeps a non-message line",
      law: "rows",
      history: { constructed: "non-message JSON values 0 to 4 between rows" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "load: full"
            ? {
                ...observation,
                value: { ok: ["{}", ...(observation.value as { ok: string[] }).ok] },
              }
            : observation
        ),
    },
    {
      name: "the provider read brings the sealed epoch back",
      law: "rows",
      history: { constructed: "a BOM before the rotated boundary" },
      corrupt: (trace) => {
        const full = observed(trace, "load: full") as { ok: string[] };
        return trace.map((observation) =>
          observation.checkpoint === "load: provider"
            ? { ...observation, value: { ok: full.ok } }
            : observation
        );
      },
    },
    {
      name: "a boundary over the ceiling returned from that boundary",
      law: "rows",
      history: { constructed: "a boundary one byte over the boundary row ceiling" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "load: provider"
            ? {
                ...observation,
                // From the boundary over the ceiling on: its read starts two rows earlier.
                value: { ok: (observation.value as { ok: string[] }).ok.slice(2) },
              }
            : observation
        ),
    },
    {
      name: "the byte window keeps a line past its budget",
      law: "rows",
      history: { constructed: "a byte budget over turns" },
      corrupt: (trace) => {
        const window = observed(trace, "load: window");
        return trace.map((observation) =>
          observation.checkpoint === "load: byte window"
            ? { ...observation, value: window }
            : observation
        );
      },
    },
    {
      name: "the window keeps the turn the budget cut",
      law: "rows",
      history: { constructed: "a tight window over turns" },
      corrupt: (trace) => {
        const provider = observed(trace, "load: provider") as { ok: string[] };
        return trace.map((observation) =>
          observation.checkpoint === "load: tight window"
            ? {
                ...observation,
                value: {
                  ok: { kind: "window", reachedEpochStart: false, messages: provider.ok.slice(-4) },
                },
              }
            : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Appends and restarts: "append round-trips", "sequences are fresh" and "no brick".
// ---------------------------------------------------------------------------------------------

/** A message to append, without a sequence, and what a reader returns for it. */
interface AppendForm {
  name: string;
  boundary: boolean;
  build: (id: string) => { message: Record<string, unknown>; read: Record<string, unknown> };
}
const plainAppend =
  (role: Role, text: number) =>
  (id: string): { message: Record<string, unknown>; read: Record<string, unknown> } => ({
    message: { id, role, parts: textParts(TEXTS[text]) },
    read: { id, role, parts: textParts(TEXTS[text]) },
  });
const APPEND_FORMS: readonly AppendForm[] = [
  { name: "user text", boundary: false, build: plainAppend("user", 0) },
  { name: "assistant text", boundary: false, build: plainAppend("assistant", 0) },
  { name: "system text", boundary: false, build: plainAppend("system", 0) },
  { name: "unicode text", boundary: false, build: plainAppend("user", 1) },
  { name: "line separator text", boundary: false, build: plainAppend("assistant", 2) },
  { name: "byte order mark text", boundary: false, build: plainAppend("user", 3) },
  { name: "lone surrogate text", boundary: false, build: plainAppend("assistant", 4) },
  { name: "text quoting the reset marker", boundary: false, build: plainAppend("user", 5) },
  {
    name: "tool call",
    boundary: false,
    build: (id) => ({
      message: { id, role: "assistant", parts: [toolPart(id, { script: "ls" })] },
      read: { id, role: "assistant", parts: [toolPart(id, { script: "ls" })] },
    }),
  },
  {
    name: "deep tool payload",
    boundary: false,
    build: (id) => ({
      message: { id, role: "assistant", parts: [toolPart(id, DEEP_INPUT)] },
      read: { id, role: "assistant", parts: [toolPart(id, TOOL_PAYLOAD_DEPTH_REJECTION)] },
    }),
  },
  {
    name: "cmuxMetadata",
    boundary: false,
    build: (id) => ({
      message: {
        id,
        role: "user",
        parts: textParts("legacy"),
        metadata: { cmuxMetadata: { type: "normal" } },
      },
      read: {
        id,
        role: "user",
        parts: textParts("legacy"),
        metadata: { muxMetadata: { type: "normal" } },
      },
    }),
  },
  {
    name: "compaction boundary",
    boundary: true,
    build: (id) => {
      const metadata = { compactionBoundary: true, compacted: "user", compactionEpoch: 1 };
      return {
        message: { id, role: "assistant", parts: textParts("summary"), metadata },
        read: { id, role: "assistant", parts: textParts("summary"), metadata },
      };
    },
  },
  {
    name: "reset boundary",
    boundary: true,
    build: (id) => {
      const metadata = { contextBoundaryKind: "reset" };
      return {
        message: { id, role: "assistant", parts: textParts("reset"), metadata },
        read: { id, role: "assistant", parts: textParts("reset"), metadata },
      };
    },
  },
];
const appendNamed = (name: string): number => APPEND_FORMS.findIndex((form) => form.name === name);

/**
 * The sequence an append carries. "stale" is the newest sequence held, "next" one above it, and
 * "near the maximum" leaves exactly room for the appends after it below Number.MAX_SAFE_INTEGER.
 */
const APPEND_SEQUENCES = [
  "no metadata",
  "metadata without a sequence",
  "stale",
  "next",
  "near the maximum",
  "2^53",
  "1e300",
  "-1",
  "2.5",
  "Infinity",
  "NaN",
] as const;
type AppendSequence = (typeof APPEND_SEQUENCES)[number];
const UNSAFE_INPUTS: Partial<Record<AppendSequence, number>> = {
  "2^53": 2 ** 53,
  "1e300": 1e300,
  "-1": -1,
  "2.5": 2.5,
  Infinity: Number.POSITIVE_INFINITY,
  NaN: Number.NaN,
};
/** Refused: below the next sequence, or unsafe (H-DQ3 B). */
const refused = (sequence: AppendSequence): boolean =>
  sequence === "stale" || sequence in UNSAFE_INPUTS;
const consumes = (sequence: AppendSequence): boolean => !refused(sequence);
/** An append that provides no sequence, so it takes the next one. */
const plain = (sequence: AppendSequence): boolean =>
  sequence === "no metadata" || sequence === "metadata without a sequence";
const sequenceNamed = (name: AppendSequence): number => APPEND_SEQUENCES.indexOf(name);

interface OpHistory {
  /**
   * 0 to 3: append; 4: restart (a new HistoryService on the same root); 5: append on a second
   * backend (another live HistoryService on the same root, which keeps its own counter); 6 (the
   * live-counter law's grammar only): an older build removes chat.jsonl's newest row and leaves
   * the floor as it was; 7 to 9 (the sequences law's grammar only): this build removes the newest
   * row with deleteMessages (7) or truncateAfterMessage (8), or every row with truncateHistory at
   * 1.0 (9), each of which reserves the removed sequences in the floor file; 10 (the mode law's
   * grammar only): truncateHistory below 1.0, at TRUNCATE_FRACTIONS[form modulo its length],
   * which rewrites the archive and chat.jsonl that the cut leaves.
   */
  kind: number;
  form: number;
  sequence: number;
}
interface OpsHistory extends FileHistory {
  ops: OpHistory[];
}
const MAX_OPS = 3;
const RESTART = 4;
const SECOND_APPEND = 5;
const REMOVE_NEWEST = 6;
/** This build's removals, each a HistoryService method (OpHistory.kind 7 to 9). */
const REMOVALS = ["deleteMessages", "truncateAfterMessage", "truncateHistory"] as const;
type Removal = (typeof REMOVALS)[number];
const FIRST_REMOVAL = REMOVE_NEWEST + 1;
/** truncateHistory below 1.0 (OpHistory.kind 10): no grammar but the mode law's makes it. */
const PARTIAL_TRUNCATION = FIRST_REMOVAL + REMOVALS.length;
/** The fractions of the rows' tokens that a partial truncation cuts. */
const TRUNCATE_FRACTIONS = [0.1, 0.5, 0.9] as const;
const isAppend = (kind: number): boolean => kind < RESTART || kind === SECOND_APPEND;
const opFields = {
  form: fc.nat({ max: APPEND_FORMS.length - 1 }),
  sequence: fc.constantFrom(0, 0, 0, 1, 1, ...APPEND_SEQUENCES.map((_, index) => index)),
};
const opHistory: fc.Arbitrary<OpHistory> = fc.record({
  kind: fc.nat({ max: SECOND_APPEND }),
  ...opFields,
});
const opsHistory: fc.Arbitrary<OpsHistory> = fc.record({
  ...fileFields,
  ops: fc.array(opHistory, { minLength: 1, maxLength: MAX_OPS }),
});
/** The sequences law's grammar: appends, restarts and this build's removals, one op in five. */
const MAX_FRESH_OPS = 4;
const freshOps: fc.Arbitrary<OpHistory[]> = fc.array(
  fc.record({
    kind: fc.oneof(
      { arbitrary: fc.nat({ max: SECOND_APPEND }), weight: 4 },
      {
        arbitrary: fc.constantFrom(...REMOVALS.map((_, index) => FIRST_REMOVAL + index)),
        weight: 1,
      }
    ),
    ...opFields,
  }),
  { minLength: 1, maxLength: MAX_FRESH_OPS }
);
const freshOpsHistory: fc.Arbitrary<OpsHistory> = fc.record({ ...fileFields, ops: freshOps });

interface AppendOp {
  kind: "append";
  /** The append runs on the second backend. */
  second: boolean;
  form: string;
  boundary: boolean;
  sequence: AppendSequence;
  /** The message without a sequence. */
  message: Record<string, unknown>;
  /** What a reader returns for it, without its sequence and workspace id. */
  read: Record<string, unknown>;
  /** Appends after this one that take a sequence. */
  consumingAfter: number;
}
type PlanOp =
  | { kind: "restart" }
  | { kind: "remove newest" }
  | { kind: "removal"; method: Removal }
  | { kind: "partial truncation"; fraction: number }
  | AppendOp;
interface OpsPlan extends FilePlan {
  ops: PlanOp[];
  /** The newest sequence the files held before any append. */
  held: number;
}

function resolveOps(history: OpsHistory): OpsPlan {
  const appends = history.ops.filter((op) => isAppend(op.kind));
  const room = appends.filter((op) => consumes(APPEND_SEQUENCES[op.sequence])).length;
  const file = resolveFile(history, room);
  const held = newestHeld(file);
  let consumingSeen = 0;
  const ops = history.ops.map((op, index): PlanOp => {
    if (op.kind === RESTART) return { kind: "restart" };
    if (op.kind === REMOVE_NEWEST) return { kind: "remove newest" };
    if (op.kind === PARTIAL_TRUNCATION)
      return {
        kind: "partial truncation",
        fraction: TRUNCATE_FRACTIONS[op.form % TRUNCATE_FRACTIONS.length],
      };
    if (op.kind >= FIRST_REMOVAL)
      return { kind: "removal", method: REMOVALS[op.kind - FIRST_REMOVAL] };
    const form = APPEND_FORMS[op.form];
    let sequence = APPEND_SEQUENCES[op.sequence];
    // Nothing held yet: no sequence is below the next one, so a stale append is an unsafe one.
    if (sequence === "stale" && held < 0 && consumingSeen === 0) sequence = "-1";
    if (consumes(sequence)) consumingSeen++;
    const built = form.build(`new${index}`);
    return {
      kind: "append",
      second: op.kind === SECOND_APPEND,
      form: form.name,
      boundary: form.boundary,
      sequence,
      message: built.message,
      read: built.read,
      consumingAfter: room - consumingSeen,
    };
  });
  return { ...file, ops, held };
}

/** The bytes of the archive and chat.jsonl, or null for a missing file. */
interface FileBytes {
  archive: Buffer | null;
  chat: Buffer | null;
}
async function readFiles(root: Root): Promise<FileBytes> {
  const read = (name: string) => fs.readFile(path.join(root.dir, name)).catch(() => null);
  return { archive: await read(CHAT_ARCHIVE_FILE_NAME), chat: await read(CHAT_FILE_NAME) };
}
const sameBytes = (a: Buffer | null, b: Buffer | null): boolean =>
  a === null ? b === null : b !== null && a.equals(b);

/** A file's lines without their newlines; a final newline ends the last line. */
function fileLines(bytes: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, start)) {
    lines.push(bytes.subarray(start, newline));
    start = newline + 1;
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
}

/** A line's name in the traces: its string `id` when it is a JSON object, else its digest. */
function lineToken(bytes: Buffer): string {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8").trim());
    if (
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      typeof value.id === "string"
    )
      return value.id;
  } catch {
    // Not JSON: the digest names it.
  }
  return `#${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`;
}
const fileTokens = (bytes: Buffer | null): string[] | null =>
  bytes === null ? null : fileLines(bytes).map(lineToken);

type ChatEnd = "missing" | "empty" | "ends in a newline" | "torn";
const chatEnd = (bytes: Buffer | null): ChatEnd =>
  bytes === null
    ? "missing"
    : bytes.length === 0
      ? "empty"
      : bytes.at(-1) === 10
        ? "ends in a newline"
        : "torn";

/**
 * What an append added to chat.jsonl when it kept every byte before it: each added line as R (the
 * appended row) or X (any other line), joined by the newlines; null when it changed earlier bytes.
 */
function addedLines(before: Buffer | null, after: Buffer | null, id: string): string | null {
  const kept = before ?? Buffer.alloc(0);
  if (after === null || after.length < kept.length || !after.subarray(0, kept.length).equals(kept))
    return null;
  return after
    .subarray(kept.length)
    .toString("utf8")
    .split("\n")
    .map((part) => (part === "" ? "" : lineToken(Buffer.from(part)) === id ? "R" : "X"))
    .join("\n");
}

/** An older build's rewrite of chat.jsonl without its newest row; the floor stays as it was. */
/** The index of the newest of `lines` that holds an id (lineToken names a line without one "#"). */
const newestWithId = (lines: readonly Buffer[]): number =>
  lines.findLastIndex((line) => !lineToken(line).startsWith("#"));

async function removeNewestRow(root: Root): Promise<void> {
  const chatPath = path.join(root.dir, CHAT_FILE_NAME);
  const bytes = await fs.readFile(chatPath).catch(() => null);
  if (bytes === null) return;
  const lines = fileLines(bytes);
  const newest = newestWithId(lines);
  if (newest === -1) return;
  const kept = lines.filter((_, index) => index !== newest);
  const ended = bytes.at(-1) === 10;
  await fs.writeFile(
    chatPath,
    Buffer.concat(
      kept.flatMap((line, index) =>
        index < kept.length - 1 || ended ? [line, Buffer.from("\n")] : [line]
      )
    )
  );
}

/** The id of chat.jsonl's newest line that holds one, or an id no line holds. */
async function newestId(root: Root): Promise<string> {
  const bytes = await fs.readFile(path.join(root.dir, CHAT_FILE_NAME)).catch(() => null);
  const lines = bytes === null ? [] : fileLines(bytes);
  const newest = newestWithId(lines);
  return newest === -1 ? "no-such-row" : lineToken(lines[newest]);
}

/** This build's removals of the newest row (deleteMessages, truncateAfterMessage) or every row. */
const REMOVE: Record<
  Removal,
  (
    service: HistoryService,
    id: string
  ) => Promise<{ success: true; data: unknown } | { success: false; error: string }>
> = {
  deleteMessages: (service, id) => service.deleteMessages(WS, [id]),
  truncateAfterMessage: (service, id) => service.truncateAfterMessage(WS, id),
  truncateHistory: (service) => service.truncateHistory(WS, 1.0),
};

interface AppendRecord {
  outcome: Outcome<null>;
  /** The service that ran it: `service <n>` (after n restarts) or the second backend. */
  service: string;
  /** The explicit sequence the driver sent, or null. */
  sent: number | null;
  /** The caller's message after the call. */
  returned: string;
  /** The message's historySequence after the call, as a number or its text. */
  assigned: number | string;
  filesChanged: boolean;
  /** How chat.jsonl ended before the call. */
  chatBefore: ChatEnd;
  /** What the call added to chat.jsonl (addedLines). */
  chatAdded: string | null;
}

/** The message the driver sends: the plan's, with the explicit sequence when there is one. */
function messageFor(op: AppendOp, sequence: number | undefined): Record<string, unknown> {
  const message = structuredClone(op.message);
  if (op.sequence === "no metadata" && message.metadata === undefined) return message;
  const metadata = (message.metadata ?? {}) as Record<string, unknown>;
  return {
    ...message,
    metadata: sequence === undefined ? metadata : { ...metadata, historySequence: sequence },
  };
}

/** The caller's message after an accepted append: the plan's, with the sequence it was given. */
function returnedFor(op: AppendOp, assigned: number): unknown {
  const message = structuredClone(op.message);
  return {
    ...message,
    metadata: {
      ...((message.metadata ?? {}) as Record<string, unknown>),
      historySequence: assigned,
    },
  };
}

/** The explicit sequence of an append, from the newest sequence held so far. */
function explicitSequence(op: AppendOp, held: number): number | undefined {
  if (op.sequence === "stale") return held;
  if (op.sequence === "next") return held + 1;
  if (op.sequence === "near the maximum") return Math.max(held + 1, MAX - op.consumingAfter);
  return UNSAFE_INPUTS[op.sequence];
}

/** What a reclaim during the last op left (`op <i>: reclaim`). */
interface ReclaimRecord {
  reclaimed: boolean;
  /** At the reclaim, chat.jsonl or the archive differed from its bytes before the call. */
  changedBefore: boolean;
  /** The session directory's entries the call changed after the reclaim, by name. */
  changedAfter: string[];
}

/** The row the successor appends to chat.jsonl once it holds the lock. */
const SUCCESSOR_ROW = JSON.stringify({
  id: "successor",
  role: "user",
  parts: [{ type: "text", text: "the successor's row" }],
  metadata: {},
});

/** Each entry of a directory by name: a digest of a file's bytes, or what else it is. */
async function snapshotDir(dir: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  for (const name of (await fs.readdir(dir).catch(() => [])).sort()) {
    const target = path.join(dir, name);
    const stat = await fs.lstat(target);
    entries.set(
      name,
      stat.isFile()
        ? createHash("sha256")
            .update(await fs.readFile(target))
            .digest("hex")
        : stat.isSymbolicLink()
          ? `link to ${await fs.readlink(target)}`
          : "not a file"
    );
  }
  return entries;
}

/**
 * A successor that reclaims the history write lock in the middle of one call, the way a lock is
 * lost in-process (fileLockTestHelpers' markLockOwnerDead: the holder's recorded owner becomes a
 * dead pid): it takes the lock, appends a row to chat.jsonl and records the session directory.
 * It acts once the call's `at`-th file system call returns, or the first later one while the lock
 * file exists, so the call holds the lock it loses.
 */
class LockReclaim {
  private armed = false;
  private calls = 0;
  private taken: Promise<void> | undefined;
  private successor: AsyncDisposable | undefined;
  private root: Root | undefined;
  private before: { files: FileBytes; names: ReadonlySet<string> } | undefined;
  private changedBefore = false;
  private left = new Map<string, string>();

  constructor(private readonly at: number) {}

  /** The files layer that counts the call's file system calls and reclaims after one. */
  readonly wrap = (files: SessionFiles): SessionFiles => {
    const after =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        try {
          return await call(...args);
        } finally {
          await this.afterCall();
        }
      };
    const promises = { ...files.promises };
    for (const [name, call] of Object.entries(files.promises))
      if (typeof call === "function")
        (promises as Record<string, unknown>)[name] = after(
          (call as (...args: unknown[]) => Promise<unknown>).bind(files.promises)
        );
    return {
      ...files,
      promises,
      writeFileAtomic: after(files.writeFileAtomic.bind(files)),
      fsyncParentDirectory: after(files.fsyncParentDirectory.bind(files)),
      ensurePrivateDir: after(files.ensurePrivateDir.bind(files)),
    };
  };

  /** Counts from here: the last op is about to start. */
  async arm(root: Root): Promise<void> {
    this.root = root;
    this.before = {
      files: await readFiles(root),
      names: new Set((await snapshotDir(root.dir)).keys()),
    };
    this.armed = true;
  }

  private async afterCall(): Promise<void> {
    if (!this.armed || this.taken) return;
    this.calls++;
    if (this.calls < this.at || !this.root) return;
    const held = await fs.access(this.root.lockPath).then(
      () => true,
      () => false
    );
    if (!held || this.taken) return;
    this.taken = this.take(this.root);
    await this.taken;
  }

  private async take(root: Root): Promise<void> {
    const now = await readFiles(root);
    const before = this.before?.files;
    this.changedBefore =
      before !== undefined &&
      (!sameBytes(now.chat, before.chat) || !sameBytes(now.archive, before.archive));
    await markLockOwnerDead(root.lockPath);
    this.successor = await acquireProcessFileLock({
      lockPath: root.lockPath,
      timeoutMs: 1000,
      label: "successor",
    });
    await fs.mkdir(root.dir, { recursive: true });
    const torn = now.chat !== null && now.chat.length > 0 && now.chat[now.chat.length - 1] !== 10;
    await fs.appendFile(
      path.join(root.dir, CHAT_FILE_NAME),
      `${torn ? "\n" : ""}${SUCCESSOR_ROW}\n`
    );
    this.left = await snapshotDir(root.dir);
  }

  /** Stops counting and records what the call changed after the reclaim. */
  async settle(): Promise<ReclaimRecord> {
    this.armed = false;
    await this.taken;
    if (!this.taken || !this.root)
      return { reclaimed: false, changedBefore: false, changedAfter: [] };
    const now = await snapshotDir(this.root.dir);
    const names = this.before?.names ?? new Set<string>();
    const changedAfter = [...new Set([...this.left.keys(), ...now.keys()])]
      .filter(
        (name) =>
          this.left.get(name) !== now.get(name) &&
          // A file the call made before the reclaim is its own to remove, but for a history file:
          // the successor appended to chat.jsonl.
          !(
            !now.has(name) &&
            !names.has(name) &&
            !(HISTORY_FILES as readonly string[]).includes(name)
          )
      )
      .sort();
    await this.release();
    return { reclaimed: true, changedBefore: this.changedBefore, changedAfter };
  }

  async release(): Promise<void> {
    const successor = this.successor;
    this.successor = undefined;
    await successor?.[Symbol.asyncDispose]();
  }
}

const HISTORY_FILES = [
  CHAT_FILE_NAME,
  CHAT_ARCHIVE_FILE_NAME,
  HISTORY_SEQUENCE_FLOOR_FILE_NAME,
] as const;

/** What the driver records besides each append. */
interface Drive {
  /** The reads at load and after each op; none, no read at all. */
  reads: readonly Read[];
  afterRemovalsOnly?: boolean;
  /** Each file's line tokens at load and after each op (`<label>: files`). */
  files?: boolean;
  /** At the end, the calls that re-entered a lock or left a handle open. */
  audits?: boolean;
  /** Each history file's mode at load and after each op (`<label>: modes`), under umask 022. */
  modes?: boolean;
  /**
   * A successor reclaims the history write lock during the last op (LockReclaim), recorded at
   * `op <i>: reclaim`; a last op that restarts runs the new service's first provider read, which
   * rotates at load, at `op <i>: load`. With `batch`, a last op that appends on this backend runs
   * as appendManyToHistory of its one row, which takes appendChat's atomic branch.
   */
  reclaim?: { at: number; batch: boolean };
  /** Every append on this backend runs as appendManyToHistory of its one row (atomic branch). */
  batch?: boolean;
}

/** Each op at `op <i>`, and what `drive` asks for at `load` and after each op. */
async function driveOps(
  plan: OpsPlan,
  observe: (checkpoint: string, value: unknown) => void,
  drive: Drive
): Promise<void> {
  const reclaim = drive.reclaim && new LockReclaim(drive.reclaim.at);
  const root = await openRoot(plan, reclaim?.wrap);
  const after = async (service: HistoryService, label: string, removal = false) => {
    if (drive.reads.length > 0 && (!drive.afterRemovalsOnly || removal))
      await observeReads(root, service, label, plan, observe, drive.reads);
    if (drive.files) {
      const files = await readFiles(root);
      observe(`${label}: files`, {
        archive: fileTokens(files.archive),
        chat: fileTokens(files.chat),
      });
    }
    if (drive.modes) observe(`${label}: modes`, await fileModes(root));
  };
  // A umask of 022 lets a file the service creates without a mode come out group- and
  // world-readable (0o644), so the mode law can see it; umask 077 would hide it.
  const umask = drive.modes ? process.umask(0o022) : undefined;
  try {
    let service = root.service;
    let restarts = 0;
    let second: HistoryService | undefined;
    let held = plan.held;
    await after(service, "load");
    for (const [index, op] of plan.ops.entries()) {
      const reclaimed = index === plan.ops.length - 1 ? reclaim : undefined;
      await reclaimed?.arm(root);
      if (op.kind === "restart") {
        service = root.restart();
        restarts++;
        if (reclaimed) {
          const checkpoint = `op ${index}: load`;
          const loaded = service;
          const outcome = await attempt(
            root,
            checkpoint,
            () => loaded.getHistoryFromLatestBoundary(WS),
            (data) => data.map(fingerprint)
          );
          observe(checkpoint, outcome);
          endIfHung(outcome);
        }
      } else if (op.kind === "remove newest") await removeNewestRow(root);
      else if (op.kind === "removal") {
        const checkpoint = `op ${index}: ${op.method}`;
        const id = await newestId(root);
        // The row the removal names, so a check can model the rows it leaves.
        observe(`${checkpoint}: id`, id);
        const outcome = await attempt(
          root,
          checkpoint,
          () => REMOVE[op.method](service, id),
          () => null
        );
        observe(checkpoint, outcome);
        endIfHung(outcome);
      } else if (op.kind === "partial truncation") {
        const checkpoint = `op ${index}: truncateHistory at ${op.fraction}`;
        const outcome = await attempt(
          root,
          checkpoint,
          () => service.truncateHistory(WS, op.fraction),
          () => null
        );
        observe(checkpoint, outcome);
        endIfHung(outcome);
      } else {
        const sent = explicitSequence(op, held);
        const message = messageFor(op, sent);
        const before = await readFiles(root);
        const checkpoint = `op ${index}: append`;
        const outcome = await attempt(
          root,
          checkpoint,
          () =>
            (reclaimed && drive.reclaim?.batch) || (drive.batch && !op.second)
              ? service.appendManyToHistory(WS, [
                  message as unknown as Parameters<HistoryService["appendToHistory"]>[1],
                ])
              : (op.second ? (second ??= root.restart()) : service).appendToHistory(
                  WS,
                  message as unknown as Parameters<HistoryService["appendToHistory"]>[1]
                ),
          () => null
        );
        const now = await readFiles(root);
        const assigned = (message.metadata as { historySequence?: unknown } | undefined)
          ?.historySequence;
        const record: AppendRecord = {
          outcome,
          service: op.second ? "the second backend" : `service ${restarts}`,
          sent: sent ?? null,
          returned: fingerprint(message),
          assigned: typeof assigned === "number" ? assigned : String(assigned),
          filesChanged:
            !sameBytes(before.archive, now.archive) || !sameBytes(before.chat, now.chat),
          chatBefore: chatEnd(before.chat),
          chatAdded: addedLines(before.chat, now.chat, String(message.id)),
        };
        observe(checkpoint, record);
        endIfHung(outcome);
        if ("ok" in outcome && Number.isSafeInteger(assigned))
          held = Math.max(held, assigned as number);
      }
      if (reclaimed) observe(`op ${index}: reclaim`, await reclaimed.settle());
      await after(service, `op ${index}`, op.kind === "removal");
    }
  } finally {
    await reclaim?.release();
    if (drive.audits) {
      observe("lock re-entries", root.audits.reentries);
      observe("open handles", root.audits.leaks);
    }
    if (umask !== undefined) process.umask(umask);
    await root.cleanup();
  }
}

/**
 * Each history file's permission bits in octal, or null when it is absent or no regular file (a
 * directory or a link in the floor's place is no file this build wrote).
 */
async function fileModes(root: Root): Promise<Record<string, string | null>> {
  const modes: Record<string, string | null> = {};
  for (const name of HISTORY_FILES) {
    const stat = await fs.lstat(path.join(root.dir, name)).catch(() => null);
    modes[name] = stat?.isFile() ? (stat.mode & 0o777).toString(8) : null;
  }
  return modes;
}

/** What the model knows: the files' lines and the newest sequence they held. */
interface OpsModel {
  lines: ModelLine[];
  held: number;
}
const opsModel = (plan: OpsPlan): OpsModel => ({ lines: modelLines(plan), held: plan.held });

/** The appended row as a reader returns it, with the sequence the append chose. */
const appendedLine = (op: AppendOp, sequence: number): ModelLine => ({
  kind: op.boundary ? "boundary" : "row",
  read: {
    ...op.read,
    metadata: {
      ...((op.read.metadata ?? {}) as Record<string, unknown>),
      historySequence: sequence,
    },
    workspaceId: WS,
  },
  role: op.read.role as Role,
  counted: true,
});

/**
 * The model's lines once `method` returned Ok for the row named `id`: truncateHistory at 1.0 leaves
 * none, deleteMessages every line but the rows with that id, and truncateAfterMessage every line
 * but the rows from that one on. Both keep the lines that are no rows byte for byte
 * (historyService.ts serializeHistoryRewrite, and serializeHistoryTruncation's "Partial cuts are
 * not full clears"), which a window's scan still counts.
 */
function linesAfterRemoval(lines: readonly ModelLine[], method: Removal, id: string): ModelLine[] {
  if (method === "truncateHistory") return [];
  const named = (line: ModelLine) =>
    isRow(line.kind) && (line.read as { id?: unknown } | undefined)?.id === id;
  if (method === "deleteMessages") return lines.filter((line) => !named(line));
  const at = lines.findIndex(named);
  return at === -1 ? [...lines] : lines.filter((line, index) => index < at || !isRow(line.kind));
}

const recordAt = (observations: readonly Observation[], index: number): AppendRecord | undefined =>
  observed(observations, `op ${index}: append`) as AppendRecord | undefined;

/** The refusal an append owes: the sequences its Err must name. */
interface Refusal {
  because: string;
  names: number[];
}

/**
 * The refusal an append owes when `held` is the newest sequence held (H-DQ3 B; HL-D1): a stale
 * or unsafe explicit sequence, or any other append once Number.MAX_SAFE_INTEGER is held.
 */
function refusalOf(op: AppendOp, held: number): Refusal | undefined {
  if (op.sequence === "stale") return { because: "a stale sequence", names: [held, held + 1] };
  const unsafe = UNSAFE_INPUTS[op.sequence];
  if (unsafe !== undefined) return { because: `the unsafe sequence ${unsafe}`, names: [unsafe] };
  if (held >= MAX) return { because: "no safe sequence left", names: [held + 1] };
  return undefined;
}

/** Each append's refusal and the newest sequence held before it, as the driver tracked it. */
function appendStates(
  plan: OpsPlan,
  observations: readonly Observation[]
): Map<number, { held: number; refusal: Refusal | undefined }> {
  const states = new Map<number, { held: number; refusal: Refusal | undefined }>();
  let held = plan.held;
  for (const [index, op] of plan.ops.entries()) {
    if (op.kind !== "append") continue;
    states.set(index, { held, refusal: refusalOf(op, held) });
    const record = recordAt(observations, index);
    if (record && "ok" in record.outcome && Number.isSafeInteger(record.assigned))
      held = Math.max(held, record.assigned as number);
  }
  return states;
}

/**
 * The numbers a refusal's text names, each as a whole token: "next sequence is 1e+300" names
 * 1e+300 and no 1, 3 or 0 (DECISION_WHOLE_NUMBER). A token has no letter, digit or `_` on either
 * side, no `.`, `+` or `-` before it and no `.` and digit after it, so `ws3`, `0x1F` and the
 * harness's temporary root `xum-test-history-a2b3` name none of their digits, while a sentence's
 * period ends a token: "sequence 3." names 3.
 */
const numbersIn = (text: string): string[] =>
  text.match(
    /(?<![\p{L}\p{N}_.+-])-?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity|NaN)(?![\p{L}\p{N}_]|\.\p{N})/gu
  ) ?? [];

/** A violation when a refused append was accepted, changed the files or names no reason. */
function checkRefusal(
  checkpoint: string,
  record: AppendRecord,
  refusal: Refusal,
  law: string
): Verdict | undefined {
  if ("ok" in record.outcome)
    return violation(checkpoint, `an append with ${refusal.because} was accepted`, law);
  if (record.filesChanged)
    return violation(checkpoint, "a refused append changed the history files", law);
  const err = "err" in record.outcome ? record.outcome.err : "";
  const named = numbersIn(err);
  const missing = refusal.names.map(String).filter((name) => !named.includes(name));
  if (missing.length > 0)
    return violation(
      checkpoint,
      `the refusal of ${refusal.because} does not name ${missing.join(" and ")}: ${err}`,
      law
    );
  return undefined;
}

/** Op `index` is a plain append after one of this build's removals (DECISION_PLAIN_AFTER_REMOVAL). */
const plainAfterRemoval = (plan: OpsPlan, index: number): boolean => {
  const append = plan.ops[index];
  return (
    append.kind === "append" &&
    plain(append.sequence) &&
    plan.ops.slice(0, index).some((earlier) => earlier.kind === "removal")
  );
};

/** Op `index` is an append after one of this build's removals (DECISION_P1). */
const afterRemoval = (plan: OpsPlan, index: number): boolean =>
  plan.ops[index].kind === "append" &&
  plan.ops.slice(0, index).some((earlier) => earlier.kind === "removal");

/** An append on one backend between two on the other, whose counter is then stale. */
function staleCounter(plan: OpsPlan): boolean {
  const consuming = plan.ops.flatMap((op, index) =>
    op.kind === "append" && consumes(op.sequence) ? [{ second: op.second, index }] : []
  );
  return consuming.some((first, at) =>
    consuming
      .slice(at + 1)
      .some(
        (later, offset) =>
          later.second === first.second &&
          consuming
            .slice(at + 1, at + 1 + offset)
            .some((between) => between.second !== first.second) &&
          (first.second ||
            !plan.ops.slice(first.index, later.index).some((op) => op.kind === "restart"))
      )
  );
}

/** A safe sequence in chat.jsonl above a later row's. */
const outOfOrder = (lines: readonly PlanLine[]): boolean => {
  const safe = lines.flatMap((line) =>
    isRow(line.kind) && Number.isSafeInteger(line.sequence) ? [line.sequence as number] : []
  );
  return safe.some((sequence, index) => safe.slice(index + 1).some((later) => later < sequence));
};

/**
 * chat.jsonl is gone and the archive's newest row holds no safe sequence while an older row does:
 * the archive's tail scan must read past its newest row.
 */
const archiveSequenceBehindTail = (plan: FilePlan): boolean => {
  const rows = (plan.archive ?? []).filter((line) => isRow(line.kind));
  return (
    plan.chat === null && newestRowSequence(rows.slice(-1)) === -1 && newestRowSequence(rows) !== -1
  );
};

/** chat.jsonl holds a durable boundary after its first line, so the first provider read rotates. */
const rotatesAtLoad = (plan: FilePlan): boolean =>
  (plan.chat ?? []).findLastIndex((line) => line.kind === "boundary") > 0;

/**
 * A refused durable-boundary append while chat.jsonl still holds rows before its latest boundary:
 * no accepted boundary append and no removal runs before it, and the sequences law's driver reads
 * nothing, so nothing has rotated yet. The refusal must leave both files as they are.
 */
const refusedBoundaryUnrotated = (plan: OpsPlan): boolean => {
  if (!rotatesAtLoad(plan)) return false;
  for (const op of plan.ops) {
    if (op.kind === "removal" || op.kind === "remove newest") return false;
    if (op.kind !== "append" || !op.boundary) continue;
    return refused(op.sequence);
  }
  return false;
};

/**
 * Rotation at load seals an out-of-order sequence: the newest sequence leaves chat.jsonl for the
 * archive ahead of an older one, so the archive's tail no longer holds its newest sequence.
 */
const sealsOutOfOrder = (plan: FilePlan): boolean => {
  const chat = plan.chat ?? [];
  return (
    rotatesAtLoad(plan) &&
    outOfOrder(
      chat.slice(
        0,
        chat.findLastIndex((line) => line.kind === "boundary")
      )
    )
  );
};

const opsReached = (plan: OpsPlan): string[] => {
  const appends = plan.ops.flatMap((op, index) => (op.kind === "append" ? [{ op, index }] : []));
  const consuming = appends.filter(({ op }) => consumes(op.sequence));
  const lines = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  const restartIndex = plan.ops.findIndex((op) => op.kind === "restart");
  const removeIndex = plan.ops.findIndex((op) => op.kind === "remove newest");
  return [
    ...(staleCounter(plan) ? ["a second backend appended between two appends"] : []),
    ...(plan.floorName === "256 bytes" ? ["floor of exactly 256 bytes"] : []),
    ...(appends.length > 0 && (plan.chat === null || plan.chat.length === 0)
      ? ["append to a missing or empty chat.jsonl"]
      : []),
    ...(NO_FLOOR_FILE.has(plan.floorName) && consuming.length > 0
      ? ["append past a floor file no build wrote"]
      : []),
    ...(MALFORMED_FLOORS.has(plan.floorName) && consuming.length > 0
      ? ["append past a malformed floor"]
      : []),
    ...(outOfOrder(plan.chat ?? []) ? ["out-of-order sequences in chat.jsonl"] : []),
    ...(archiveSequenceBehindTail(plan) ? ["archive's newest sequence behind its newest row"] : []),
    ...(consuming.some(({ op }) => op.boundary) ? ["boundary appended"] : []),
    ...(restartIndex !== -1 && appends.some(({ index }) => index > restartIndex)
      ? ["append after a restart"]
      : []),
    ...(plan.tornEnd && plan.chat?.at(-1)?.form === "torn row" && consuming.length >= 2
      ? ["torn tail then two appends"]
      : []),
    ...(plan.tornEnd && (plan.chat?.length ?? 0) > 0 && consuming.some(({ op }) => !op.boundary)
      ? ["append after a torn last line"]
      : []),
    ...(appends.some(({ op }) => op.form === "cmuxMetadata" || op.form === "deep tool payload")
      ? ["normalized append"]
      : []),
    ...(appends.some(({ op }) => op.sequence === "next" || op.sequence === "near the maximum")
      ? ["explicit sequence accepted"]
      : []),
    ...(lines.some(
      (line) => isRow(line.kind) && (line.sequence === 2 ** 53 || line.sequence === 1e300)
    )
      ? ["huge sequence in a row"]
      : []),
    ...(lines.some((line) => isRow(line.kind) && line.sequence === MAX - 1)
      ? ["sequence just below the maximum"]
      : []),
    ...(plan.floorName === "1e300" ? ["huge floor"] : []),
    ...(plan.floorName === "2^53" ? ["floor of exactly 2^53"] : []),
    ...(plan.floorName === "above the rows" || plan.floorName === "near the maximum"
      ? ["floor above the rows"]
      : []),
    ...(plan.held + consuming.length > MAX ? ["safe sequences run out"] : []),
    ...(appends.some(({ op }) => op.sequence in UNSAFE_INPUTS) ? ["unsafe explicit sequence"] : []),
    ...(appends.some(({ op }) => op.sequence === "stale") ? ["stale explicit sequence"] : []),
    ...(refusedBoundaryUnrotated(plan) ? ["refused boundary append before any rotation"] : []),
    ...(lines.length > 0 && !lines.some((line) => isRow(line.kind)) ? ["garbage-only file"] : []),
    ...(rotatesAtLoad(plan) ? ["rotation at load"] : []),
    ...(sealsOutOfOrder(plan) ? ["rotation at load seals an out-of-order sequence"] : []),
    ...(removeIndex !== -1 &&
    appends.some(({ index }) => index < removeIndex) &&
    appends.some(({ index }) => index > removeIndex)
      ? ["append after an older build removed the newest row"]
      : []),
    ...(appends.some(({ index }) => plainAfterRemoval(plan, index))
      ? ["plain append after a removal"]
      : []),
    ...REMOVALS.flatMap((method) =>
      removesTheMaximum(plan, method)
        ? [`${method} removes the row at Number.MAX_SAFE_INTEGER, then an append`]
        : []
    ),
    // No op before it removes the archive a history starts with: only truncateHistory does.
    ...(plan.archive !== null &&
    plan.ops.some((op) => op.kind === "removal" && op.method === "truncateHistory")
      ? ["truncateHistory at 1.0 over an archive"]
      : []),
  ];
};
/**
 * A `method` removal right after the append that takes Number.MAX_SAFE_INTEGER (near the maximum,
 * with no append after it that takes a sequence), and an append after the removal.
 */
function removesTheMaximum(plan: OpsPlan, method: Removal): boolean {
  return plan.ops.some((removal, index) => {
    const before = plan.ops[index - 1];
    return (
      removal.kind === "removal" &&
      removal.method === method &&
      before?.kind === "append" &&
      before.sequence === "near the maximum" &&
      before.consumingAfter === 0 &&
      plan.held + MAX_FRESH_OPS < MAX &&
      plan.ops.slice(index + 1).some((later) => later.kind === "append")
    );
  });
}
const REMOVAL_STATES = REMOVALS.map(
  (method) => `${method} removes the row at Number.MAX_SAFE_INTEGER, then an append`
);
const OPS_MEASURED = [
  "a second backend appended between two appends",
  "floor of exactly 256 bytes",
  "append to a missing or empty chat.jsonl",
  "append past a floor file no build wrote",
  "append past a malformed floor",
  "out-of-order sequences in chat.jsonl",
  "archive's newest sequence behind its newest row",
  "boundary appended",
  "append after a restart",
  "torn tail then two appends",
  "append after a torn last line",
  "normalized append",
  "explicit sequence accepted",
  "huge sequence in a row",
  "sequence just below the maximum",
  "huge floor",
  "floor above the rows",
  "safe sequences run out",
  "unsafe explicit sequence",
  "stale explicit sequence",
  "refused boundary append before any rotation",
  "garbage-only file",
  "rotation at load",
  "rotation at load seals an out-of-order sequence",
  "append after an older build removed the newest row",
  "floor of exactly 2^53",
  "plain append after a removal",
  "truncateHistory at 1.0 over an archive",
  ...REMOVAL_STATES,
];
const op = (
  kind:
    | "append"
    | "restart"
    | "second append"
    | "remove newest"
    | Removal
    | "truncateHistory below 1.0",
  form = 0,
  sequence: AppendSequence = "no metadata"
): OpHistory => ({
  kind: {
    append: 0,
    restart: RESTART,
    "second append": SECOND_APPEND,
    "remove newest": REMOVE_NEWEST,
    deleteMessages: FIRST_REMOVAL,
    truncateAfterMessage: FIRST_REMOVAL + 1,
    truncateHistory: FIRST_REMOVAL + 2,
    "truncateHistory below 1.0": PARTIAL_TRUNCATION,
  }[kind],
  form,
  sequence: sequenceNamed(sequence),
});
/** The generated file with `ops` in place of its own. */
const withOps = <H extends OpsHistory>(generated: H, ...ops: OpHistory[]): H => ({
  ...generated,
  ops,
});
/**
 * chat.jsonl alone, its newest sequence first, then an older one and a boundary: the load's
 * rotation seals the newest sequence ahead of the older one.
 */
const sealsNewestAhead = <H extends OpsHistory>(
  generated: H,
  floor: FloorForm,
  ...ops: OpHistory[]
): H => ({
  ...withOps(generated, ...ops),
  archive: [],
  noChat: false,
  chat: [
    line(MESSAGE, { sequence: SEQUENCES.indexOf("out of order") }),
    line(MESSAGE, { role: ASSISTANT }),
    line(COMPACTION_BOUNDARY),
  ],
  tornEnd: false,
  floor: floorNamed(floor),
  base: 0,
});
// ---------------------------------------------------------------------------------------------
// "append round-trips"
// ---------------------------------------------------------------------------------------------

const ROUND_TRIP_STATES = [
  "boundary appended",
  "append after a restart",
  "torn tail then two appends",
  "normalized append",
  "explicit sequence accepted",
  "append to a missing or empty chat.jsonl",
  "floor above the rows",
  "append past a floor file no build wrote",
  "append past a malformed floor",
  "rotation at load seals an out-of-order sequence",
];

oracleProperty({
  id: "history-load-append-round-trips",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyAppendProvenance.ts#lineAppendBytes",
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
  ],
  law: {
    statement:
      "For every file of the grammar and valid message m (no sequence, or an explicit one at or above the next) while a safe sequence is left, appendToHistory returns Ok and sets m.metadata.historySequence, leaving m otherwise as sent, and every read afterwards, on the same service and after a restart, returns the earlier rows then m with workspaceId (read back with the documented normalizations); bytes torn before it never merge with m.",
    authority:
      'historyService.tornWrite.test.ts:25 ("a torn append gets a newline first, never a rewrite"); historyService.test.ts:424 (the torn crash tail); workspaceService.ts:14865 (the caller reads its message\'s assigned sequence back); normalizePersistedMessage.ts (cmuxMetadata migration and the tool payload depth bound apply at every read).',
    limits:
      "No lock contention and no file system failure. Appends are of user, assistant and system text, tool calls, legacy metadata and the two durable boundaries, never a reset floor. An append the sequences law refuses (no safe sequence left) is judged there.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 20,
    fixedSeeds: [1],
    bases: 1,
    states: ROUND_TRIP_STATES,
    measured: OPS_MEASURED.filter((state) => !ROUND_TRIP_STATES.includes(state)),
    constructed: [
      {
        name: "a boundary appended after rows, then a restart",
        enters: ["boundary appended", "append after a restart"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(
            generated,
            op("append", appendNamed("compaction boundary")),
            op("restart"),
            op("append", appendNamed("user text"))
          ),
      },
      {
        name: "a torn tail then two appends",
        enters: ["torn tail then two appends"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append", appendNamed("user text")),
            op("append", appendNamed("assistant text"))
          ),
          noChat: false,
          chat: [
            ...generated.chat.slice(0, MAX_CHAT - 1),
            line(formNamed("torn row"), { variant: 2 }),
          ],
          tornEnd: true,
        }),
      },
      {
        // The random seed of #8525: the provider read dropped the row over the line limit.
        name: "a garbage floor, an oversized row and a torn tail, then two appends",
        enters: ["torn tail then two appends"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append", appendNamed("user text")),
            op("append", appendNamed("assistant text"))
          ),
          archive: [],
          noChat: false,
          chat: [
            line(formNamed("garbage holding the reset marker")),
            line(MESSAGE, { size: 2 }),
            line(formNamed("torn row"), { variant: 2 }),
          ],
          tornEnd: true,
        }),
      },
      {
        // The random seeds of #8525's second class: the load's rotation moves the newest sequence
        // into the archive ahead of an older one, and the archive's tail holds the older one.
        name: "the newest sequence sealed ahead of an older one, then stale appends around a restart",
        enters: ["rotation at load seals an out-of-order sequence"],
        build: (generated: OpsHistory): OpsHistory =>
          sealsNewestAhead(
            generated,
            "absent",
            op("append", 0, "stale"),
            op("restart"),
            op("append", appendNamed("assistant text"), "stale")
          ),
      },
      // The same seal where the floor path holds no floor file: a link (a write through it
      // reserves nothing) or a directory.
      ...(
        [
          ["past a linked floor file", "a symlink"],
          ["past a floor directory", "a directory"],
          ["past a floor FIFO", "a FIFO"],
          ["past a floor socket", "a socket"],
        ] as const
      ).map(([named, floor]) => ({
        name: `the newest sequence sealed ahead of an older one ${named}, then a stale append`,
        enters: ["rotation at load seals an out-of-order sequence"],
        build: (generated: OpsHistory): OpsHistory =>
          sealsNewestAhead(generated, floor, op("append", 0, "stale")),
      })),
      {
        // The appends take no sequence, so the out-of-order row holds Number.MAX_SAFE_INTEGER: no
        // floor can hold it, and rotation must leave chat.jsonl as it is (DECISION_SEAL_AT_MAX).
        name: "the newest sequence sealed ahead of an older one at Number.MAX_SAFE_INTEGER, then a stale append",
        enters: ["rotation at load seals an out-of-order sequence"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...sealsNewestAhead(generated, "absent", op("append", 0, "stale")),
          base: 2,
        }),
      },
      {
        name: "legacy metadata and a deep payload appended",
        enters: ["normalized append"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(
            generated,
            op("append", appendNamed("cmuxMetadata")),
            op("append", appendNamed("deep tool payload"), "metadata without a sequence")
          ),
      },
      {
        name: "an explicit next sequence",
        enters: ["explicit sequence accepted"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(
            generated,
            op("append", appendNamed("assistant text"), "next"),
            op("append", appendNamed("user text"), "near the maximum")
          ),
      },
      // The first append of a workspace with no history files, then to an empty chat.jsonl.
      ...[false, true].map((empty) => ({
        name: empty ? "appends to an empty chat.jsonl" : "appends with no history files",
        enters: ["append to a missing or empty chat.jsonl"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
          archive: [],
          chat: [],
          tornEnd: empty,
          floor: floorNamed("absent"),
        }),
      })),
      {
        // The floor leaves exactly the room the appends need: one sequence skipped runs them out.
        name: "a floor just below the maximum, then two appends",
        enters: ["floor above the rows"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
          floor: floorNamed("near the maximum"),
          base: 0,
        }),
      },
      // The first append names the rows' next sequence, which a floor read from the file would put
      // below the next one; the second takes the counter, which a malformed floor would break.
      ...(
        [
          ["oversized", "an oversized floor file", "append past a floor file no build wrote"],
          ["a symlink", "a linked floor file", "append past a floor file no build wrote"],
          ["a FIFO", "a floor FIFO", "append past a floor file no build wrote"],
          ["a socket", "a floor socket", "append past a floor file no build wrote"],
          ["not JSON", "a floor file that is not JSON", "append past a malformed floor"],
        ] as const
      ).map(([floor, named, state]) => ({
        name: `${named}, then two appends`,
        enters: [state],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append", appendNamed("user text"), "next"),
            op("append", appendNamed("assistant text"))
          ),
          floor: floorNamed(floor),
          base: 0,
        }),
      })),
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: opsModel,
  driver: (plan, observe) => driveOps(plan, observe, { reads: READS }),
  check: (plan, observations, model) => {
    const lines = [...model.lines];
    const load = checkReads(observations, "load", expectedReads(lines, plan), "append round-trips");
    if (load) return load;
    const states = appendStates(plan, observations);
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind === "append") {
        const checkpoint = `op ${index}: append`;
        const record = recordAt(observations, index);
        if (!record)
          return violation(checkpoint, "the driver recorded no append", "append round-trips");
        if ("threw" in record.outcome)
          return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
        if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
        const refusal = states.get(index)?.refusal;
        if (refusal) {
          if ("ok" in record.outcome)
            return violation(
              checkpoint,
              `an append with ${refusal.because} was accepted`,
              "sequences are fresh"
            );
        } else {
          if ("err" in record.outcome)
            return violation(
              checkpoint,
              `the append returned Err ${record.outcome.err}`,
              "append round-trips"
            );
          if (typeof record.assigned !== "number")
            return violation(
              checkpoint,
              `the append left historySequence ${record.assigned}`,
              "append round-trips"
            );
          const returned = differs(
            checkpoint,
            "append round-trips",
            record.returned,
            fingerprint(returnedFor(op, record.assigned))
          );
          if (returned) return returned;
          lines.push(appendedLine(op, record.assigned));
        }
      }
      const reads = checkReads(
        observations,
        `op ${index}`,
        expectedReads(lines, plan),
        "append round-trips"
      );
      if (reads) return reads;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the appended row comes back without its workspace id",
      law: "append round-trips",
      history: { constructed: "a boundary appended after rows, then a restart" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 2: full"
            ? {
                ...observation,
                value: {
                  ok: (observation.value as { ok: string[] }).ok.map((row, index, rows) =>
                    index === rows.length - 1 ? row.replace(',"workspaceId":"ws"', "") : row
                  ),
                },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "sequences are fresh"
// ---------------------------------------------------------------------------------------------

const FRESH_STATES = [
  "a second backend appended between two appends",
  "floor of exactly 256 bytes",
  "out-of-order sequences in chat.jsonl",
  "archive's newest sequence behind its newest row",
  "huge sequence in a row",
  "sequence just below the maximum",
  "huge floor",
  "floor of exactly 2^53",
  "floor above the rows",
  "unsafe explicit sequence",
  "stale explicit sequence",
  "safe sequences run out",
  "plain append after a removal",
  "refused boundary append before any rotation",
  "truncateHistory at 1.0 over an archive",
  ...REMOVAL_STATES,
];

/** HL-D1: the floor leaves Number.MAX_SAFE_INTEGER, then appends run past it. */
const EXHAUSTED = [
  {
    name: "a floor at the maximum, then appends past it",
    enters: ["safe sequences run out"],
    build: (generated: OpsHistory): OpsHistory => ({
      ...withOps(generated, op("append"), op("append", 1), op("append", 0, "next")),
      floor: floorNamed("at the maximum"),
      base: 0,
    }),
  },
  {
    // After the restart the row at the maximum, not the counter, leaves no safe sequence.
    name: "a row at the maximum, then a restart and an append",
    enters: ["safe sequences run out"],
    build: (generated: OpsHistory): OpsHistory => ({
      ...withOps(generated, op("append"), op("restart"), op("append", 1)),
      floor: floorNamed("at the maximum"),
      base: 0,
    }),
  },
];

oracleProperty({
  id: "history-load-sequences-are-fresh",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.refreshSequenceCounterUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService.getMaxHistorySequence",
    "src/node/services/historyService.ts#HistoryService.getMaxRowHistorySequence",
    "src/node/services/historyService.ts#HistoryService.getNewestHistorySequence",
    "src/node/services/historyService.ts#HistoryService.readHistorySequenceFloor",
    "src/node/services/historyService.ts#parseHistorySequenceFloor",
    "src/node/services/historyService.ts#HistoryService.deleteMessage",
    "src/node/services/historyService.ts#HistoryService.deleteMessages",
    "src/node/services/historyService.ts#HistoryService.truncateAfterMessage",
    "src/node/services/historyService.ts#HistoryService.truncateHistory",
  ],
  law: {
    statement:
      'For every file of the grammar and every sequence of appends, restarts and this build\'s removals (deleteMessages and truncateAfterMessage of chat.jsonl\'s newest row, truncateHistory at 1.0), each new sequence (an append with none) is a safe integer above every safe non-negative sequence a row or the floor file (next - 1, where a next of exactly 2^53 holds Number.MAX_SAFE_INTEGER) held and every earlier append took, so no two are equal, and after one of those removals an append with none returns Ok with such a sequence and an explicit one that is not refused returns Ok; no removal throws or returns Err, but for an Err that names a row it did not find, and every read right after a removal returns Ok with the rows the removal left ("no brick"); an explicit sequence below the next one (at most the newest held), one that is no safe non-negative integer, and any append once Number.MAX_SAFE_INTEGER is held are refused with chat.jsonl and the archive unchanged and an Err that names the refused sequence (and, for one below the next, the next) as a whole number of its text, so "next sequence is 1e+300" names no 1, 3 or 0.',
    authority: `historyService.ts, the doc of reserveRemovedHistorySequencesUnderWriteLock ("Sequences are never reused in a workspace", with the user's rationale: memory citations and [id: N] markers name rows by sequence) and of refreshSequenceCounterUnderWriteLock (a foreign backend's appends); historyService.test.ts "should reject stale provided historySequence after restart" and "should ignore malformed persisted numeric sequences when initializing counters". ${DECISION_SAFE} ${DECISION_EXHAUSTED} ${DECISION_FLOOR_AT_MAX} ${DECISION_WHOLE_NUMBER} ${DECISION_PLAIN_AFTER_REMOVAL} ${DECISION_P1} ${DECISION_Q17} ${AGENTS}`,
    limits:
      "Safe sequences in the archive a history starts with increase in file order and stay below chat.jsonl's (the archive's newest sequence is read from its tail; rotation reserves the sequences it seals in the floor file). No lock contention. No writer removes rows without raising the floor (an older build may: reserveRemovedHistorySequencesUnderWriteLock's doc; the live-counter law judges that case). Of the appends that are owed no refusal, this law judges a refusal only after a removal; the round-trip and no-brick laws judge the others over histories without removals. The reads run only right after a removal, so a read that fails only after a later append goes unjudged. Of the owned removals, no history calls deleteMessage, truncateAfterMessage of an archived row or truncateHistory below 1.0, so their own branches go unjudged.",
  },
  histories: {
    arbitrary: freshOpsHistory,
    runs: 30,
    fixedSeeds: [1],
    bases: 1,
    states: FRESH_STATES,
    measured: OPS_MEASURED.filter((state) => !FRESH_STATES.includes(state)),
    constructed: [
      {
        // F1: chat.jsonl holds a@0 and b@1e300; three appends took 1e300 three times.
        name: "a huge sequence in a row, then three appends",
        enters: ["huge sequence in a row"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append"), op("append")),
          archive: [],
          noChat: false,
          chat: [
            line(MESSAGE),
            line(MESSAGE, { role: ASSISTANT, sequence: SEQUENCES.indexOf("1e300") }),
            line(MESSAGE, { sequence: SEQUENCES.indexOf("2^53") }),
          ],
          base: 0,
          floor: floorNamed("absent"),
        }),
      },
      {
        name: "deleteMessages, then an append at the next sequence",
        enters: ["plain append after a removal"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("deleteMessages"), op("append", 0, "next"), op("append")),
          archive: [],
          noChat: false,
          chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      },
      {
        // truncateHistory renames the archive to a tombstone before it removes it; a tombstone
        // left behind makes the next read's recovery rename it back, so the reads get the
        // archive's rows again (DECISION_Q17).
        name: "an archive and chat.jsonl, then truncateHistory at 1.0",
        enters: ["truncateHistory at 1.0 over an archive"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("truncateHistory"), op("append")),
          archive: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          noChat: false,
          chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      },
      ...(["deleteMessages", "truncateAfterMessage"] as const).map((method) => ({
        // The removal sets the live counter from the rows it keeps: the row at 1e300 must count
        // for nothing there too, or the stale append's refusal names 1e300 as the next sequence.
        // Base 1000 puts the next sequence at 1001, which "1e+300" does not contain.
        name: `${method} keeps a row at 1e300, then a stale and a new append`,
        enters: [
          "huge sequence in a row",
          "stale explicit sequence",
          "plain append after a removal",
        ],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op(method), op("append", 0, "stale"), op("append")),
          archive: [],
          noChat: false,
          chat: [
            line(MESSAGE, { sequence: SEQUENCES.indexOf("1e300") }),
            line(MESSAGE, { role: ASSISTANT }),
          ],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 1,
        }),
      })),
      {
        name: "a row at 2^53 - 2, then an append",
        enters: ["sequence just below the maximum"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append")),
          noChat: false,
          // All in order, so the last row takes the range's top: Number.MAX_SAFE_INTEGER - 1.
          seal: inOrder(generated.seal),
          chat: [...generated.chat.slice(0, MAX_CHAT - 1).map(inOrder), line(MESSAGE)],
          base: 2,
        }),
      },
      {
        name: "a huge floor, then appends",
        enters: ["huge floor"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("restart"), op("append")),
          floor: floorNamed("1e300"),
        }),
      },
      {
        // A next of exactly 2^53 holds Number.MAX_SAFE_INTEGER (DECISION_FLOOR_AT_MAX).
        name: "a floor of exactly 2^53, then appends",
        enters: ["floor of exactly 2^53", "safe sequences run out", "stale explicit sequence"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("restart"), op("append", 1, "stale")),
          floor: floorNamed("2^53"),
        }),
      },
      ...REMOVALS.map((method) => ({
        // The append takes Number.MAX_SAFE_INTEGER; once the removal takes its row out of
        // chat.jsonl, only the floor the removal wrote holds it.
        name: `${method} removes the row at Number.MAX_SAFE_INTEGER, then a restart and a stale append`,
        enters: [
          `${method} removes the row at Number.MAX_SAFE_INTEGER, then an append`,
          "stale explicit sequence",
        ],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append", 0, "near the maximum"),
            op(method),
            op("restart"),
            op("append", 1, "stale")
          ),
          archive: [],
          noChat: false,
          chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      })),
      {
        name: "a floor at 2^53 - 2, then two appends",
        enters: ["floor above the rows"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append")),
          floor: floorNamed("near the maximum"),
          base: 0,
        }),
      },
      {
        name: "unsafe explicit sequences",
        enters: ["unsafe explicit sequence", "sequence just below the maximum"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append", 0, "2^53"),
            op("append", 1, "near the maximum"),
            op("append", 0, "1e300")
          ),
          noChat: false,
          // All in order, so the last row takes the range's top: Number.MAX_SAFE_INTEGER - 1.
          seal: inOrder(generated.seal),
          chat: [...generated.chat.slice(0, MAX_CHAT - 1).map(inOrder), line(MESSAGE)],
          base: 2,
        }),
      },
      {
        name: "a stale sequence after a restart",
        enters: ["stale explicit sequence"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(generated, op("append"), op("restart"), op("append", 1, "stale")),
      },
      // Refusals that owe digits of 1e+300 (DECISION_WHOLE_NUMBER): 0 and 1 after one row at 0,
      // 3 (and 2) after rows at 0 to 2.
      ...[1, 3].map((rows) => ({
        name: `${rows === 1 ? "a row at 0" : `rows at 0 to ${rows - 1}`}, then a stale append`,
        enters: ["stale explicit sequence"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append", 0, "stale")),
          archive: [],
          noChat: false,
          chat: Array.from({ length: rows }, (_, index) => line(MESSAGE, { role: index % 2 })),
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      })),
      {
        // Rotation runs only after an accepted boundary append: a refused one seals nothing.
        name: "a stale boundary append before chat.jsonl rotated",
        enters: ["stale explicit sequence", "refused boundary append before any rotation"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append", appendNamed("compaction boundary"), "stale")),
          archive: [],
          noChat: false,
          chat: [line(MESSAGE), line(COMPACTION_BOUNDARY), line(MESSAGE, { role: ASSISTANT })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      },
      {
        name: "a 256-byte floor above the rows, then an append",
        enters: ["floor of exactly 256 bytes"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append")),
          floor: floorNamed("256 bytes"),
          base: 0,
        }),
      },
      {
        // A foreign backend's append lands between two of this one's (the in-lock refresh).
        name: "a second backend appends between two appends",
        enters: ["a second backend appended between two appends"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(generated, op("append"), op("second append", 1), op("append")),
      },
      {
        // The newest sequence comes first, with an older one in its chunk and another past a
        // 1 MiB row, in the next chunk.
        name: "a newer sequence before older ones and a 1 MiB row, then an append",
        enters: ["out-of-order sequences in chat.jsonl"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append")),
          archive: [],
          noChat: false,
          chat: [
            line(MESSAGE, { sequence: SEQUENCES.indexOf("out of order") }),
            line(MESSAGE, { role: ASSISTANT }),
            line(MESSAGE, { size: 1 }),
            line(MESSAGE, { role: ASSISTANT }),
          ],
          floor: floorNamed("absent"),
        }),
      },
      {
        // Without chat.jsonl the archive decides the next sequence, and its newest row holds none.
        name: "an archive whose newest row holds no sequence, without chat.jsonl, then an append",
        enters: ["archive's newest sequence behind its newest row"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append")),
          archive: [
            line(MESSAGE),
            line(MESSAGE, { role: ASSISTANT, sequence: SEQUENCES.indexOf("missing") }),
          ],
          noChat: true,
          floor: floorNamed("absent"),
        }),
      },
      ...EXHAUSTED,
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: opsModel,
  driver: (plan, observe) => driveOps(plan, observe, { reads: READS, afterRemovalsOnly: true }),
  check: (plan, observations, model) => {
    const states = appendStates(plan, observations);
    // The lines every read sees: the files, each accepted append, and what each removal left.
    let lines = [...model.lines];
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind === "removal") {
        const checkpoint = `op ${index}: ${op.method}`;
        const outcome = observed(observations, checkpoint) as Outcome<null> | undefined;
        if (!outcome) return violation(checkpoint, "the driver recorded no removal", "no brick");
        if ("threw" in outcome)
          return violation(checkpoint, `the removal threw ${outcome.threw}`, "no brick");
        if ("hung" in outcome) return violation(checkpoint, outcome.hung, "no brick");
        if ("err" in outcome && !/not found/i.test(outcome.err))
          return violation(checkpoint, `the removal returned Err ${outcome.err}`, "no brick");
        if ("ok" in outcome)
          lines = linesAfterRemoval(
            lines,
            op.method,
            String(observed(observations, `${checkpoint}: id`))
          );
        const reads = checkReads(
          observations,
          `op ${index}`,
          expectedReads(lines, plan),
          "no brick"
        );
        if (reads) return reads;
        continue;
      }
      if (op.kind !== "append") continue;
      const checkpoint = `op ${index}: append`;
      const record = recordAt(observations, index);
      if (!record)
        return violation(checkpoint, "the driver recorded no append", "sequences are fresh");
      if ("threw" in record.outcome)
        return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
      if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
      const state = states.get(index);
      const held = state?.held ?? model.held;
      const refusal = state?.refusal;
      if (!refusal && "ok" in record.outcome && typeof record.assigned === "number")
        lines.push(appendedLine(op, record.assigned));
      if (refusal) {
        const refused = checkRefusal(checkpoint, record, refusal, "sequences are fresh");
        if (refused) return refused;
        continue;
      }
      if ("err" in record.outcome || typeof record.assigned !== "number") {
        // Any other append the round trip owes but production refused judges no sequence here.
        if (!afterRemoval(plan, index)) continue;
        return violation(
          checkpoint,
          "err" in record.outcome
            ? `a plain append after a removal returned Err ${record.outcome.err}`
            : `a plain append after a removal left historySequence ${record.assigned}`,
          "sequences are fresh",
          { actual: record.outcome, expected: `Ok with a safe sequence above ${held}` }
        );
      }
      if (!Number.isSafeInteger(record.assigned) || record.assigned <= held)
        return violation(
          checkpoint,
          `the append took sequence ${record.assigned}, but ${held} was held`,
          "sequences are fresh",
          { actual: record.assigned, expected: `a safe integer above ${held}` }
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "a removal returns Err",
      law: "no brick",
      history: {
        constructed: "deleteMessages keeps a row at 1e300, then a stale and a new append",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: deleteMessages"
            ? { ...observation, value: { err: "Failed to delete messages: EIO: i/o error" } }
            : observation
        ),
    },
    {
      name: "a read after a removal returns Err",
      law: "no brick",
      history: {
        constructed: "deleteMessages keeps a row at 1e300, then a stale and a new append",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: provider"
            ? { ...observation, value: { err: "Failed to read history: EIO: i/o error" } }
            : observation
        ),
    },
    {
      // An Ok that brings the removed rows back, as a tombstone left behind does (DECISION_Q17).
      name: "a read after truncateHistory returns the archive's rows",
      law: "no brick",
      history: { constructed: "an archive and chat.jsonl, then truncateHistory at 1.0" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: full"
            ? {
                ...observation,
                value: {
                  ok: [
                    entry("a0", "user", textParts(TEXTS[0]), withSequence(0)),
                    entry("a1", "assistant", textParts(TEXTS[0]), withSequence(1)),
                  ].map(fingerprint),
                },
              }
            : observation
        ),
    },
    {
      name: "an append at the next sequence after a removal returns Err",
      law: "sequences are fresh",
      history: { constructed: "deleteMessages, then an append at the next sequence" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 1: append"
            ? {
                ...observation,
                value: {
                  ...(observation.value as AppendRecord),
                  outcome: { err: "Failed to append history: EIO: i/o error" },
                  filesChanged: false,
                  chatAdded: [],
                },
              }
            : observation
        ),
    },
    {
      name: "two appends take one sequence",
      law: "sequences are fresh",
      history: { constructed: "a huge sequence in a row, then three appends" },
      corrupt: (trace) => {
        const first = observed(trace, "op 0: append") as AppendRecord;
        return trace.map((observation) =>
          observation.checkpoint === "op 1: append"
            ? {
                ...observation,
                value: { ...(observation.value as AppendRecord), assigned: first.assigned },
              }
            : observation
        );
      },
    },
    {
      name: "a refused append still writes",
      law: "sequences are fresh",
      history: { constructed: "a stale sequence after a restart" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 2: append"
            ? {
                ...observation,
                value: { ...(observation.value as AppendRecord), filesChanged: true },
              }
            : observation
        ),
    },
    {
      // The pre-#8690 removal left the live counter at 1e300, so the plain append after it was
      // refused as unsafe (DECISION_PLAIN_AFTER_REMOVAL).
      name: "a plain append after a removal is refused",
      law: "sequences are fresh",
      difference: "a plain append after a removal returned Err",
      history: {
        constructed: "deleteMessages keeps a row at 1e300, then a stale and a new append",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 2: append"
            ? {
                ...observation,
                value: {
                  ...(observation.value as AppendRecord),
                  outcome: {
                    err: "Refusing to append historySequence 1e+300; it is not a safe non-negative integer",
                  },
                  assigned: "undefined",
                  filesChanged: false,
                },
              }
            : observation
        ),
    },
    // A refusal whose text holds an owed sequence only inside a wrong number: a digit of 1e+300,
    // as the pre-#8690 counter's "next sequence is 1e+300" did, the prefix of a longer next
    // sequence, or a digit with a letter after it, as in a hex literal (DECISION_WHOLE_NUMBER).
    ...[
      { owed: 1, wrong: "1e+300", rows: "a row at 0", err: "0; next sequence is 1e+300" },
      { owed: 0, wrong: "1e+300", rows: "a row at 0", err: "1e+300; next sequence is 1" },
      { owed: 3, wrong: "1e+300", rows: "rows at 0 to 2", err: "2; next sequence is 1e+300" },
      { owed: 3, wrong: "31", rows: "rows at 0 to 2", err: "2; next sequence is 31" },
      { owed: 0, wrong: "0x1F", rows: "a row at 0", err: "0x1F; next sequence is 1" },
    ].map(({ owed, wrong, rows, err }) => ({
      name: `a refusal names ${wrong} where ${owed} is owed`,
      law: "sequences are fresh",
      difference: `does not name ${owed}:`,
      history: { constructed: `${rows}, then a stale append` },
      corrupt: (trace: readonly Observation[]) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: append"
            ? {
                ...observation,
                value: {
                  ...(observation.value as AppendRecord),
                  outcome: { err: `Refusing to append stale historySequence ${err}` },
                },
              }
            : observation
        ),
    })),
    {
      // An Err that is no refusal but prints the harness's temporary root, whose base-36 suffix
      // (testHistoryService.ts) holds both owed sequences only glued to letters
      // (DECISION_WHOLE_NUMBER).
      name: "an Err names the owed sequences only inside a path",
      law: "sequences are fresh",
      difference: "does not name 2 and 3:",
      history: { constructed: "rows at 0 to 2, then a stale append" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: append"
            ? {
                ...observation,
                value: {
                  ...(observation.value as AppendRecord),
                  outcome: {
                    err: "Failed to append history: ENOENT: no such file or directory, open '/tmp/xum-test-history-1765800000000-a2b3/chat.jsonl'",
                  },
                },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "no brick"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "history-load-no-brick",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
  ],
  law: {
    statement:
      "For every file content of the grammar and every sequence of appends and restarts, none of the reads (getHistoryFromLatestBoundary, getHistoryWindowFromLatestBoundary, iterateFullHistory, getLastMessages) throws or returns Err, no append throws, and no append returns Err but the refusals the sequences law demands (a sequence below the next one, an unsafe one, or none left below Number.MAX_SAFE_INTEGER).",
    authority: `${AGENTS} ${DECISION_EXHAUSTED}`,
    limits: "No lock contention and no file system failure.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: ["garbage-only file", "safe sequences run out"],
    measured: OPS_MEASURED.filter(
      (state) => state !== "garbage-only file" && state !== "safe sequences run out"
    ),
    constructed: [
      ...EXHAUSTED,
      {
        name: "a garbage-only file, then appends",
        enters: ["garbage-only file"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append"),
            op("restart"),
            op("append", appendNamed("compaction boundary"))
          ),
          archive: [],
          noChat: false,
          chat: [
            line(formNamed("malformed JSON")),
            line(formNamed("non-message JSON"), { variant: 2 }),
            line(formNamed("torn row")),
            line(formNamed("invalid UTF-8 line")),
            line(formNamed("blank"), { variant: 1 }),
            line(formNamed("boundary with malformed parts")),
          ],
        }),
      },
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: () => null,
  driver: (plan, observe) => driveOps(plan, observe, { reads: READS }),
  check: (plan, observations) => {
    const states = appendStates(plan, observations);
    for (const observation of observations) {
      const outcome =
        (observation.value as { outcome?: Outcome<null> }).outcome ??
        (observation.value as Outcome<unknown>);
      if ("threw" in outcome)
        return violation(observation.checkpoint, `the call threw ${outcome.threw}`, "no brick");
      if ("hung" in outcome) return violation(observation.checkpoint, outcome.hung, "no brick");
      const index = /^op (\d+): append$/.exec(observation.checkpoint)?.[1];
      const mayRefuse = index !== undefined && states.get(Number(index))?.refusal !== undefined;
      if ("err" in outcome && !mayRefuse)
        return violation(
          observation.checkpoint,
          `the call returned Err ${outcome.err}`,
          "no brick"
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "a read returns Err",
      law: "no brick",
      history: { constructed: "a garbage-only file, then appends" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: full"
            ? { ...observation, value: { err: "Failed to iterate history" } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "rotation"
// ---------------------------------------------------------------------------------------------

interface RotationHistory extends OpsHistory {
  /** Copies of the archive's newest lines before the seal: a crash between rotation's writes. */
  replay: number;
  /**
   * Each copy starts with a space: a repaired row that keeps an archived sequence in other bytes
   * (rotateSealedHistoryUnlocked's doc), which the archive does not hold.
   */
  replayEdited: boolean;
  /**
   * After the copies, a repaired row: the archive's newest line with a safe sequence, with a space
   * before it, so it keeps an archived sequence in bytes the archive does not hold
   * (rotateSealedHistoryUnlocked: "A repaired row (especially a reset) may reuse an old sequence
   * without being archived").
   */
  repaired: boolean;
  /** A failed archive write left a torn row, without a newline, at the archive's end. */
  archiveTornEnd: boolean;
}
const rotationHistory: fc.Arbitrary<RotationHistory> = fc.record({
  ...fileFields,
  ops: fc.array(opHistory, { minLength: 1, maxLength: MAX_OPS }),
  replay: fc.constantFrom(0, 0, 1, 2, 3),
  replayEdited: fc.constantFrom(false, false, true),
  repaired: fc.constantFrom(false, false, false, true),
  archiveTornEnd: fc.constantFrom(false, false, false, true),
});

interface RotationPlan extends OpsPlan {
  /** How many of chat.jsonl's first lines replay the archive's newest lines. */
  replayed: number;
  /** The replayed lines start with a space the archive's lines do not have. */
  replayEdited: boolean;
  /** chat.jsonl's line after the replayed ones is a repaired row (RotationHistory.repaired). */
  repaired: boolean;
}

/** `line` with a space before its bytes, which JSON.parse and trim() skip. */
const spaced = (line: PlanLine): PlanLine => ({
  ...line,
  bytes: Buffer.concat([Buffer.from(" "), line.bytes]),
});

function resolveRotation(history: RotationHistory): RotationPlan {
  const plan = resolveOps(history);
  if (!plan.archive || !plan.chat)
    return { ...plan, replayed: 0, replayEdited: false, repaired: false };
  const replayed = Math.min(history.replay, plan.archive.length);
  const torn = history.archiveTornEnd
    ? [planLine(line(formNamed("torn row"), { variant: 1 }), "torn", undefined, false)]
    : [];
  const newest = plan.archive.findLast((line) => safeSequence(line.sequence) !== undefined);
  const repaired = history.repaired && newest ? [spaced(newest)] : [];
  return {
    ...plan,
    archive: [...plan.archive, ...torn],
    archiveTornEnd: history.archiveTornEnd,
    chat: [
      ...plan.archive
        .slice(plan.archive.length - replayed)
        .map((line) => (history.replayEdited ? spaced(line) : line)),
      ...repaired,
      ...plan.chat,
    ],
    replayed,
    replayEdited: history.replayEdited,
    repaired: repaired.length > 0,
  };
}

/** A line of a file as the rotation law sees it. */
interface FileLine {
  token: string;
  row: boolean;
  boundary: boolean;
  /** A row's safe non-negative sequence. */
  sequence?: number;
  /** The line's bytes without its newline; an appended row's are not known. */
  bytes?: Buffer;
  /** A newline ends it. */
  ended: boolean;
}
interface RotationModel {
  archive: FileLine[];
  chat: FileLine[];
  /** The tokens of the planned lines that are no row: the law judges rows only. */
  noRows: ReadonlySet<string>;
}
const safeSequence = (sequence: unknown): number | undefined =>
  Number.isSafeInteger(sequence) && (sequence as number) >= 0 ? (sequence as number) : undefined;
/** The rows' safe sequences (undefined for none) hold Number.MAX_SAFE_INTEGER ahead of a lower one. */
const maxAheadOfLower = (sequences: readonly (number | undefined)[]): boolean => {
  const at = sequences.indexOf(MAX);
  return at !== -1 && sequences.slice(at + 1).some((sequence) => (sequence ?? MAX) < MAX);
};

function rotationModel(plan: RotationPlan): RotationModel {
  const fileOf = (lines: readonly PlanLine[] | null, tornEnd: boolean): FileLine[] =>
    (lines ?? []).map((line, index, all) => ({
      token: lineToken(line.bytes),
      row: isRow(line.kind),
      boundary: line.kind === "boundary",
      sequence: isRow(line.kind) ? safeSequence(line.sequence) : undefined,
      bytes: line.bytes,
      ended: !tornEnd || index < all.length - 1,
    }));
  const planned = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  return {
    archive: fileOf(plan.archive, plan.archiveTornEnd ?? false),
    chat: fileOf(plan.chat, plan.tornEnd),
    noRows: new Set(
      planned.filter((line) => !isRow(line.kind)).map((line) => lineToken(line.bytes))
    ),
  };
}

/**
 * Rotation as the law states it: the lines before chat.jsonl's latest durable boundary leave it,
 * and the archive gains each but the rows it already holds (a byte-for-byte copy of one of its
 * ended lines, with a sequence at most its newest), after a newline that ends a torn last line.
 * Both files stay as they are when the sealed rows hold Number.MAX_SAFE_INTEGER ahead of a lower
 * safe sequence (DECISION_SEAL_AT_MAX).
 */
function rotate(model: RotationModel): void {
  const at = model.chat.findLastIndex((line) => line.boundary);
  if (at <= 0) return;
  const sealed = model.chat.slice(0, at);
  if (maxAheadOfLower(sealed.map((line) => line.sequence))) return;
  model.chat = model.chat.slice(at);
  const newest = Math.max(
    -1,
    ...model.archive.flatMap((line) => (line.sequence === undefined ? [] : [line.sequence]))
  );
  const holds = (line: FileLine) =>
    line.sequence !== undefined &&
    line.sequence <= newest &&
    model.archive.some(
      (kept) => kept.ended && kept.bytes !== undefined && line.bytes?.equals(kept.bytes) === true
    );
  const gained = sealed.filter((line) => !holds(line));
  if (gained.length === 0) return;
  const last = model.archive.at(-1);
  if (last) last.ended = true;
  model.archive.push(...gained);
}

interface FileTokens {
  archive: string[] | null;
  chat: string[] | null;
}

function checkRotation(
  plan: RotationPlan,
  observations: readonly Observation[],
  model: RotationModel
): Verdict {
  const state: RotationModel = {
    archive: model.archive.map((line) => ({ ...line })),
    chat: model.chat.map((line) => ({ ...line })),
    noRows: model.noRows,
  };
  // After every provider read the files must be rotated; a service's later reads find nothing
  // to rotate, as every boundary append rotates at once.
  const judge = (label: string): Verdict | undefined => {
    const read = outcomeAt<unknown>(observations, `${label}: provider`, "rotation");
    if ("verdict" in read) return read.verdict;
    rotate(state);
    const checkpoint = `${label}: files`;
    const files = observed(observations, checkpoint) as FileTokens | undefined;
    if (!files) return violation(checkpoint, "the driver recorded no files", "rotation");
    const rows = (tokens: string[] | null) =>
      (tokens ?? []).filter((token) => !state.noRows.has(token));
    const tokens = (lines: readonly FileLine[]) =>
      lines.filter((line) => line.row).map((line) => line.token);
    return (
      differs(`${checkpoint} (chat.jsonl)`, "rotation", rows(files.chat), tokens(state.chat)) ??
      differs(
        `${checkpoint} (the archive's rows, sorted)`,
        "rotation",
        rows(files.archive).sort(),
        tokens(state.archive).sort()
      )
    );
  };
  const loaded = judge("load");
  if (loaded) return loaded;
  for (const [index, op] of plan.ops.entries()) {
    if (op.kind === "append") {
      const checkpoint = `op ${index}: append`;
      const record = recordAt(observations, index);
      if (!record) return violation(checkpoint, "the driver recorded no append", "rotation");
      if ("threw" in record.outcome)
        return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
      if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
      if ("ok" in record.outcome) {
        const last = state.chat.at(-1);
        if (last) last.ended = true;
        state.chat.push({
          token: `new${index}`,
          row: true,
          boundary: op.boundary,
          sequence: safeSequence(record.assigned),
          ended: true,
        });
        if (op.boundary) rotate(state);
      }
    }
    const judged = judge(`op ${index}`);
    if (judged) return judged;
  }
  return pass;
}

/**
 * chat.jsonl alone, `sealed` before a boundary that holds no sequence, and one refused append: the
 * appends take no sequence, so the range of sealed sequences ends at Number.MAX_SAFE_INTEGER.
 */
const sealedAtMax = (generated: RotationHistory, ...sealed: LineHistory[]): RotationHistory => ({
  ...withOps(generated, op("append", 0, "stale")),
  archive: [],
  noChat: false,
  chat: [...sealed, line(COMPACTION_BOUNDARY, { sequence: SEQUENCES.indexOf("missing") })],
  tornEnd: false,
  floor: floorNamed("absent"),
  base: 2,
  replay: 0,
});

const rotationReached = (plan: RotationPlan): string[] => {
  const chat = plan.chat ?? [];
  const boundaryAt = chat.findLastIndex((line) => line.kind === "boundary");
  const replayedRows =
    boundaryAt >= plan.replayed
      ? chat
          .slice(0, plan.replayed)
          .filter((line) => isRow(line.kind) && safeSequence(line.sequence) !== undefined)
      : [];
  const boundaryAppend = plan.ops.some(
    (op) => op.kind === "append" && op.boundary && consumes(op.sequence)
  );
  const sealedSequences = chat
    .slice(0, Math.max(boundaryAt, 0))
    .map((line) => (isRow(line.kind) ? safeSequence(line.sequence) : undefined));
  return [
    ...(boundaryAt > 0 ? ["rotation at load"] : []),
    ...(boundaryAt > 0 && !plan.archive ? ["rotation creates the archive"] : []),
    ...(replayedRows.length > 0 && !plan.replayEdited ? ["replay copy dropped"] : []),
    ...(replayedRows.length > 0 && plan.replayEdited ? ["edited copy archived"] : []),
    ...(replayedRows.some((line) => line.wrap === "BOM before") && !plan.replayEdited
      ? ["BOM-wrapped replay copy"]
      : []),
    ...(boundaryAt > 0 && chat.slice(0, boundaryAt).some((line) => !isRow(line.kind))
      ? ["sealed line that is no row"]
      : []),
    ...(boundaryAt > 0 && chat[boundaryAt].form.startsWith("respelled")
      ? ["rotation at a respelled boundary"]
      : []),
    ...(plan.archiveTornEnd && (boundaryAt > 0 || boundaryAppend)
      ? ["archive torn at its end"]
      : []),
    ...(boundaryAppend ? ["boundary appended"] : []),
    ...(boundaryAt > 0 && plan.floorName === "a directory"
      ? ["rotation at load past a floor directory"]
      : []),
    ...(maxAheadOfLower(sealedSequences)
      ? ["sealed rows hold Number.MAX_SAFE_INTEGER ahead of a lower sequence"]
      : []),
    ...(plan.repaired && boundaryAt > plan.replayed ? ["repaired row archived"] : []),
    ...(sealedSequences.filter((sequence) => sequence === MAX).length > 1
      ? ["sealed rows hold Number.MAX_SAFE_INTEGER twice"]
      : []),
  ];
};
const ROTATION_STATES = [
  "rotation at load",
  "rotation creates the archive",
  "replay copy dropped",
  "edited copy archived",
  "BOM-wrapped replay copy",
  "sealed line that is no row",
  "rotation at a respelled boundary",
  "archive torn at its end",
  "boundary appended",
  "rotation at load past a floor directory",
  "sealed rows hold Number.MAX_SAFE_INTEGER ahead of a lower sequence",
  "repaired row archived",
  "sealed rows hold Number.MAX_SAFE_INTEGER twice",
];

oracleProperty({
  id: "history-load-rotation",
  owns: [
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.ensureSealedHistoryRotatedUnlocked",
    "src/node/services/historyService.ts#HistoryService.rotateSealedHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.rotateAfterBoundaryWriteUnlocked",
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
  ],
  law: {
    statement:
      "For every chat.jsonl and archive of the grammar, crash-replay copies of the archive's newest lines before the seal and an archive torn at its end included, and every sequence of appends and restarts: after a service's first getHistoryFromLatestBoundary and after every accepted durable-boundary append, chat.jsonl holds no row before its latest durable boundary and every row from it on, and the archive gains every sealed row it did not already hold, exactly once. The archive already holds a row it has a byte-for-byte copy of (newline included), with a safe sequence at most its newest. Rotation leaves both files unchanged when the rows before that boundary hold Number.MAX_SAFE_INTEGER ahead of a lower safe sequence, since no floor can hold it.",
    authority: `${DECISION_LAWS} ${DECISION_SEAL_AT_MAX} ${DECISION_LEAD} (A2): "rotation leaves no row before the latest boundary in chat.jsonl, and the archive gains every sealed row it did not already hold, exactly once" (covers crash-replay dedupe and torn-tail delimiting). historyService.ts, the docs of rotateSealedHistoryUnlocked ("a crash must never lose sealed rows, only (at worst) duplicate them, which the dedupe above heals"; "Delimit that evidence before replaying those rows") and ensureSealedHistoryRotatedUnlocked ("seals any pre-boundary prefix left in chat.jsonl"). ${DECISION_TRIM}`,
    limits:
      "Rows only: lines that are no row move byte for byte and are not judged. Rows in the archive are compared as a multiset (the rows law judges their order through the reads). Safe sequences in the archive a history starts with increase in file order. No file is replaced while a call runs, no lock is contended and no file system call fails.",
  },
  histories: {
    arbitrary: rotationHistory,
    runs: 20,
    fixedSeeds: [1],
    bases: 1,
    states: ROTATION_STATES,
    measured: [],
    constructed: [
      {
        name: "the archive's newest rows replayed before the seal",
        enters: ["rotation at load", "replay copy dropped"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
          seal: line(0),
          noChat: false,
          replay: 2,
          replayEdited: false,
        }),
      },
      {
        name: "an edited copy of the archive's newest row before the seal",
        enters: ["rotation at load", "edited copy archived"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
          seal: line(0),
          noChat: false,
          replay: 1,
          replayEdited: true,
        }),
      },
      {
        // The copy's byte order mark hides its sequence from a dedupe that does not trim.
        name: "a BOM-wrapped replay copy",
        enters: ["rotation at load", "replay copy dropped", "BOM-wrapped replay copy"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          archive: [
            line(MESSAGE, { role: USER }),
            line(MESSAGE, { role: ASSISTANT, wrap: BOM_WRAP }),
          ],
          seal: line(0),
          noChat: false,
          replay: 1,
          replayEdited: false,
        }),
      },
      {
        name: "rows and a malformed line before a boundary, with no archive",
        enters: ["rotation at load", "rotation creates the archive", "sealed line that is no row"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          archive: [],
          noChat: false,
          chat: [
            line(MESSAGE),
            line(formNamed("malformed JSON")),
            line(MESSAGE, { role: ASSISTANT }),
            line(COMPACTION_BOUNDARY),
            line(MESSAGE),
          ],
          tornEnd: false,
          replay: 0,
        }),
      },
      {
        // Rotation reserves the sequences it seals in the floor file, which takes the place of an
        // empty directory at its path rather than leaving the sealed rows in chat.jsonl.
        name: "rows before a boundary past a floor directory",
        enters: ["rotation at load", "rotation at load past a floor directory"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          noChat: false,
          chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT }), line(COMPACTION_BOUNDARY)],
          tornEnd: false,
          floor: floorNamed("a directory"),
          replay: 0,
        }),
      },
      {
        name: "Number.MAX_SAFE_INTEGER sealed ahead of a lower sequence",
        enters: [
          "rotation at load",
          "sealed rows hold Number.MAX_SAFE_INTEGER ahead of a lower sequence",
        ],
        build: (generated: RotationHistory): RotationHistory =>
          sealedAtMax(
            generated,
            line(MESSAGE, { sequence: SEQUENCES.indexOf("out of order") }),
            line(MESSAGE, { role: ASSISTANT })
          ),
      },
      // Its rivals, which rotate: the maximum sealed last, a line that is no row at the maximum,
      // a lower sequence after the maximum in a line that is no row, a row after it whose
      // sequence is no safe integer (-1 compares below the maximum), and the maximum sealed twice.
      {
        name: "Number.MAX_SAFE_INTEGER sealed last",
        enters: ["rotation at load"],
        build: (generated: RotationHistory): RotationHistory =>
          sealedAtMax(generated, line(MESSAGE), line(MESSAGE, { role: ASSISTANT })),
      },
      {
        name: "a line that is no row at Number.MAX_SAFE_INTEGER sealed ahead of a lower row",
        enters: ["rotation at load", "sealed line that is no row"],
        build: (generated: RotationHistory): RotationHistory =>
          sealedAtMax(
            generated,
            line(formNamed("boundary with malformed parts"), {
              sequence: SEQUENCES.indexOf("out of order"),
            }),
            line(MESSAGE, { role: ASSISTANT })
          ),
      },
      {
        name: "Number.MAX_SAFE_INTEGER sealed ahead of a line that is no row with a lower sequence",
        enters: ["rotation at load", "sealed line that is no row"],
        build: (generated: RotationHistory): RotationHistory =>
          sealedAtMax(
            generated,
            line(MESSAGE, { sequence: SEQUENCES.indexOf("out of order") }),
            // The non-message JSON that holds historySequence 1e6.
            line(formNamed("non-message JSON"), { variant: NON_MESSAGE_COUNT - 1 })
          ),
      },
      {
        name: "Number.MAX_SAFE_INTEGER sealed ahead of a row whose sequence is no safe integer",
        enters: ["rotation at load"],
        build: (generated: RotationHistory): RotationHistory =>
          sealedAtMax(
            generated,
            line(MESSAGE, { sequence: SEQUENCES.indexOf("out of order") }),
            line(MESSAGE, { role: ASSISTANT, sequence: SEQUENCES.indexOf("negative") })
          ),
      },
      {
        // The archive's row and the seal after it are its only lines, and the seal holds no
        // sequence, so the row holds Number.MAX_SAFE_INTEGER; its crash-replay copy and a repaired
        // row hold it too.
        name: "a replay copy and a repaired row of the archive's row at Number.MAX_SAFE_INTEGER",
        enters: [
          "rotation at load",
          "replay copy dropped",
          "repaired row archived",
          "sealed rows hold Number.MAX_SAFE_INTEGER twice",
        ],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append", 0, "stale")),
          archive: [line(MESSAGE)],
          seal: line(0, { sequence: SEQUENCES.indexOf("missing") }),
          noChat: false,
          chat: [line(COMPACTION_BOUNDARY, { sequence: SEQUENCES.indexOf("missing") })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 2,
          replay: 2,
          replayEdited: false,
          repaired: true,
          archiveTornEnd: false,
        }),
      },
      ...(["respelled compaction boundary", "respelled reset boundary"] as const).map((form) => ({
        // The key letter escaped (or the colon spaced): the provider read takes the row for the
        // boundary, so rotation must seal what precedes it.
        name: `rows before a ${form}`,
        enters: ["rotation at load", "rotation at a respelled boundary"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append")),
          archive: [],
          noChat: false,
          chat: [
            line(MESSAGE),
            line(MESSAGE, { role: ASSISTANT }),
            line(formNamed(form), { variant: 1 }),
            line(MESSAGE),
          ],
          tornEnd: false,
          replay: 0,
        }),
      })),
      {
        name: "an archive torn at its end, then a boundary appended",
        enters: ["archive torn at its end", "boundary appended"],
        build: (generated: RotationHistory): RotationHistory => ({
          ...withOps(generated, op("append"), op("append", appendNamed("compaction boundary"))),
          archive: [line(MESSAGE)],
          noChat: false,
          chat: withoutStarts(generated.chat),
          archiveTornEnd: true,
          replay: 0,
        }),
      },
    ],
  },
  resolve: resolveRotation,
  reached: rotationReached,
  model: rotationModel,
  driver: (plan, observe) => driveOps(plan, observe, { reads: ["provider"], files: true }),
  check: checkRotation,
  calibrations: [
    {
      name: "the replay copy lands in the archive twice",
      law: "rotation",
      history: { constructed: "the archive's newest rows replayed before the seal" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "load: files") return observation;
          const files = observation.value as FileTokens;
          const archive = files.archive ?? [];
          const row = archive.find((token) => !token.startsWith("#"));
          return { ...observation, value: { ...files, archive: [...archive, row] } };
        }),
    },
    {
      name: "a sealed row stays in chat.jsonl",
      law: "rotation",
      history: { constructed: "rows and a malformed line before a boundary, with no archive" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "load: files") return observation;
          const files = observation.value as FileTokens;
          return { ...observation, value: { ...files, chat: ["c0", ...(files.chat ?? [])] } };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "one line"
// ---------------------------------------------------------------------------------------------

const ONE_LINE_STATES = [
  "append after a torn last line",
  "append to a missing or empty chat.jsonl",
];

oracleProperty({
  id: "history-load-one-line",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyAppendProvenance.ts#lineAppendBytes",
  ],
  law: {
    statement:
      "For every file of the grammar and every sequence of appends and restarts, an accepted append of a message that is no durable boundary keeps every byte of chat.jsonl before it and adds exactly one line, the row and its newline, after one newline when chat.jsonl ended in a torn line.",
    authority: `${DECISION_LAWS} historyService.tornWrite.test.ts:25 ("a torn append gets a newline first, never a rewrite"); historyAppendProvenance.ts lineAppendBytes ("the newline that ends a torn last line, then the row").`,
    limits:
      "A boundary append rewrites chat.jsonl through rotation, which the rotation law judges. No lock contention and no file system failure.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: ONE_LINE_STATES,
    measured: OPS_MEASURED.filter((state) => !ONE_LINE_STATES.includes(state)),
    constructed: [
      {
        name: "a torn last line, then two appends",
        enters: ["append after a torn last line"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
          noChat: false,
          chat: [...generated.chat.slice(0, MAX_CHAT - 1), line(formNamed("torn row"))],
          tornEnd: true,
        }),
      },
      {
        name: "appends with no history files, then after a restart",
        enters: ["append to a missing or empty chat.jsonl"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("restart"), op("second append", 1)),
          archive: [],
          chat: [],
          tornEnd: false,
          floor: floorNamed("absent"),
        }),
      },
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: () => null,
  driver: (plan, observe) => driveOps(plan, observe, { reads: [] }),
  check: (plan, observations) => {
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind !== "append" || op.boundary) continue;
      const checkpoint = `op ${index}: append`;
      const record = recordAt(observations, index);
      if (!record) return violation(checkpoint, "the driver recorded no append", "one line");
      if ("threw" in record.outcome)
        return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
      if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
      if (!("ok" in record.outcome)) continue;
      const expected = record.chatBefore === "torn" ? "\nR\n" : "R\n";
      if (record.chatAdded !== expected)
        return violation(
          checkpoint,
          `the append to a chat.jsonl that was ${record.chatBefore} added ${JSON.stringify(record.chatAdded)}`,
          "one line",
          { actual: record.chatAdded, expected }
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "the append adds a blank line",
      law: "one line",
      history: { constructed: "appends with no history files, then after a restart" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: append"
            ? {
                ...observation,
                value: { ...(observation.value as AppendRecord), chatAdded: "R\n\n" },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "live counter"
// ---------------------------------------------------------------------------------------------

const MAX_LIVE_OPS = 5;
const liveOpsHistory: fc.Arbitrary<OpsHistory> = fc.record({
  ...fileFields,
  // Kinds through FIRST_REMOVAL: appends, restarts, a second backend, an older build's removal
  // and this build's deleteMessages.
  ops: fc.array(fc.record({ kind: fc.nat({ max: FIRST_REMOVAL }), ...opFields }), {
    minLength: 1,
    maxLength: MAX_LIVE_OPS,
  }),
});
const LIVE_STATES = ["append after an older build removed the newest row"];

oracleProperty({
  id: "history-load-live-counter",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService.refreshSequenceCounterUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
  ],
  law: {
    statement:
      "For every file of the grammar and every sequence of appends, restarts, a second backend's appends, an older build's removal of chat.jsonl's newest row (the floor left as it was) and this build's deleteMessages of chat.jsonl's newest row, no live HistoryService accepts an append at a sequence it accepted before, and once this build's removal runs on a service, no service accepts an append, after a restart too, at a sequence that service accepted before the removal.",
    authority: `${DECISION_LAWS} historyService.ts, the doc of reserveRemovedHistorySequencesUnderWriteLock ("Sequences are never reused in a workspace"; an older build may remove rows without raising the floor) and of refreshSequenceCounterUnderWriteLock ("Advance-only"). ${DECISION_Q3}`,
    limits:
      "Per service: after a restart, or on another backend, a sequence an older build removed may be issued again (the sequences law's limit), unless the service that accepted it later ran this build's removal. No lock contention and no file system failure.",
  },
  histories: {
    arbitrary: liveOpsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: LIVE_STATES,
    measured: OPS_MEASURED.filter((state) => !LIVE_STATES.includes(state)),
    constructed: [
      {
        name: "an append takes N, an older build removes N's row, deleteMessages removes the newest row left, a restart, an append",
        enters: ["append after an older build removed the newest row"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(
            generated,
            op("append"),
            op("remove newest"),
            op("deleteMessages"),
            op("restart"),
            op("append")
          ),
          archive: [],
          noChat: false,
          chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          tornEnd: false,
          floor: floorNamed("absent"),
          base: 0,
        }),
      },
      {
        name: "an older build removes the newest row between two appends",
        enters: ["append after an older build removed the newest row"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(generated, op("append"), op("remove newest"), op("append", 1)),
      },
      {
        // The stale sequence is the removed row's: only the live counter refuses it.
        name: "a stale sequence after an older build removed the newest row",
        enters: ["append after an older build removed the newest row"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(
            generated,
            op("append"),
            op("remove newest"),
            op("append", 1, "stale"),
            op("append")
          ),
      },
      {
        // The older build removes the second backend's row, which only its counter remembers.
        name: "the second backend appends around an older build's removal",
        enters: ["append after an older build removed the newest row"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(
            generated,
            op("append"),
            op("second append", 1),
            op("remove newest"),
            op("second append", 2)
          ),
      },
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: () => null,
  driver: (plan, observe) => driveOps(plan, observe, { reads: [] }),
  check: (plan, observations) => {
    const issued = new Map<string, Map<number, number>>();
    const reserved = new Map<number, number>();
    let restarts = 0;
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind === "restart") restarts++;
      if (op.kind === "removal")
        for (const [sequence] of issued.get(`service ${restarts}`) ?? new Map<number, number>())
          if (!reserved.has(sequence)) reserved.set(sequence, index);
      if (op.kind !== "append") continue;
      const checkpoint = `op ${index}: append`;
      const record = recordAt(observations, index);
      if (!record) return violation(checkpoint, "the driver recorded no append", "live counter");
      if ("threw" in record.outcome)
        return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
      if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
      if (!("ok" in record.outcome) || typeof record.assigned !== "number") continue;
      const removedAt = reserved.get(record.assigned);
      if (removedAt !== undefined)
        return violation(
          checkpoint,
          `${record.service} accepted sequence ${record.assigned}, which the removal at op ${removedAt} reserved`,
          "live counter"
        );
      const mine = issued.get(record.service) ?? new Map<number, number>();
      const earlier = mine.get(record.assigned);
      if (earlier !== undefined)
        return violation(
          checkpoint,
          `${record.service} accepted sequence ${record.assigned} again; it accepted it at op ${earlier}`,
          "live counter"
        );
      mine.set(record.assigned, index);
      issued.set(record.service, mine);
    }
    return pass;
  },
  calibrations: [
    {
      name: "a restart reissues the sequence this build's removal reserved",
      law: "live counter",
      history: {
        constructed:
          "an append takes N, an older build removes N's row, deleteMessages removes the newest row left, a restart, an append",
      },
      corrupt: (trace) => {
        const first = observed(trace, "op 0: append") as AppendRecord;
        return trace.map((observation) =>
          observation.checkpoint === "op 4: append"
            ? {
                ...observation,
                value: { ...(observation.value as AppendRecord), assigned: first.assigned },
              }
            : observation
        );
      },
    },
    {
      name: "the live service takes the removed sequence again",
      law: "live counter",
      history: { constructed: "an older build removes the newest row between two appends" },
      corrupt: (trace) => {
        const first = observed(trace, "op 0: append") as AppendRecord;
        return trace.map((observation) =>
          observation.checkpoint === "op 2: append"
            ? {
                ...observation,
                value: { ...(observation.value as AppendRecord), assigned: first.assigned },
              }
            : observation
        );
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "no lock re-entry" and "handles close"
// ---------------------------------------------------------------------------------------------

const AUDITED_STATES = [
  "rotation at load",
  "boundary appended",
  "append after a restart",
  "append after a torn last line",
];
const AUDITED_PATHS = [
  {
    name: "rows before a boundary, a boundary append, a restart and an append",
    enters: ["rotation at load", "boundary appended", "append after a restart"],
    build: (generated: OpsHistory): OpsHistory => ({
      ...withOps(
        generated,
        op("append", appendNamed("compaction boundary")),
        op("restart"),
        op("append")
      ),
      archive: [],
      noChat: false,
      chat: [line(MESSAGE), line(COMPACTION_BOUNDARY), line(MESSAGE, { role: ASSISTANT })],
      tornEnd: false,
    }),
  },
  {
    name: "a torn last line, then appends",
    enters: ["append after a torn last line"],
    build: (generated: OpsHistory): OpsHistory => ({
      ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
      noChat: false,
      chat: [...generated.chat.slice(0, MAX_CHAT - 1), line(formNamed("torn row"))],
      tornEnd: true,
    }),
  },
];

/** The audit at `checkpoint` must be empty; a call that threw or hung ended it early. */
function checkAudit(
  observations: readonly Observation[],
  checkpoint: "lock re-entries" | "open handles",
  law: string,
  broke: string
): Verdict {
  const audit = observed(observations, checkpoint) as string[] | undefined;
  if (audit === undefined) return violation(checkpoint, "the driver recorded no audit", law);
  if (audit.length > 0) return violation(checkpoint, `${broke}: ${audit.join("; ")}`, law);
  for (const observation of observations) {
    const outcome =
      (observation.value as { outcome?: Outcome<unknown> } | null)?.outcome ??
      (observation.value as Outcome<unknown>);
    if (typeof outcome !== "object" || outcome === null) continue;
    if ("threw" in outcome)
      return violation(observation.checkpoint, `the call threw ${outcome.threw}`, "no brick");
    if ("hung" in outcome) return violation(observation.checkpoint, outcome.hung, "no brick");
  }
  return pass;
}

oracleProperty({
  id: "history-load-no-lock-reentry",
  owns: [
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.ensureSealedHistoryRotatedUnlocked",
  ],
  law: {
    statement:
      "For every file of the grammar and every sequence of appends and restarts, no read (getHistoryFromLatestBoundary, getHistoryWindowFromLatestBoundary, iterateFullHistory, getLastMessages) and no append acquires the workspace's in-process mutex or its history write lock file while the same call holds it.",
    authority: `${DECISION_LAWS} historyService.ts, withCrossProcessWriteLock ("Always nested INSIDE the in-process history mutex, so lock order is fixed and re-entry is impossible") and ensureSealedHistoryRotatedUnlocked (it takes the write lock only outside a receipts transaction). The maintainer asked for a judgment in time; the oracle's SessionLocks refuse a held lock at once, so a re-entry fails in milliseconds instead of at a deadline.`,
    limits:
      "The driver runs one call at a time, so an acquisition of a held lock is the caller's own. No other process holds the locks, and no file system call fails.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: AUDITED_STATES,
    measured: OPS_MEASURED.filter((state) => !AUDITED_STATES.includes(state)),
    constructed: AUDITED_PATHS,
  },
  resolve: resolveOps,
  reached: opsReached,
  model: () => null,
  driver: (plan, observe) => driveOps(plan, observe, { reads: READS, audits: true }),
  check: (_plan, observations) =>
    checkAudit(
      observations,
      "lock re-entries",
      "no lock re-entry",
      "a call acquired a lock it held"
    ),
  calibrations: [
    {
      name: "a read re-enters the history write lock",
      law: "no lock re-entry",
      history: {
        constructed: "rows before a boundary, a boundary append, a restart and an append",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "lock re-entries"
            ? { ...observation, value: ["load: provider: the lock file of the history"] }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "history-load-handles-close",
  owns: [
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.rotateSealedHistoryUnlocked",
    "src/node/services/historyScanner.ts#readProviderHistory",
    "src/node/services/historyScanner.ts#readProviderHistoryWindow",
    "src/node/services/historyAppendProvenance.ts#lineAppendBytes",
  ],
  law: {
    statement:
      "For every file of the grammar and every sequence of appends and restarts, every read (getHistoryFromLatestBoundary, getHistoryWindowFromLatestBoundary, iterateFullHistory, getLastMessages) and every append closes, before it settles, every file handle it opened through the service's SessionFiles.",
    authority: `${DECISION_LEAD} (A4): "every read closes every handle it opens", counted through the injected SessionFiles; the oracle holds appends to it too.`,
    limits:
      "Handles count from SessionFiles.promises.open; readFile, appendFile and writeFileAtomic close their own. No file system call fails.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: AUDITED_STATES,
    measured: OPS_MEASURED.filter((state) => !AUDITED_STATES.includes(state)),
    constructed: AUDITED_PATHS,
  },
  resolve: resolveOps,
  reached: opsReached,
  model: () => null,
  driver: (plan, observe) => driveOps(plan, observe, { reads: READS, audits: true }),
  check: (_plan, observations) =>
    checkAudit(observations, "open handles", "handles close", "a call left a handle open"),
  calibrations: [
    {
      name: "a read leaves a handle open",
      law: "handles close",
      history: { constructed: "a torn last line, then appends" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "open handles"
            ? { ...observation, value: ["load: full: 1 left open"] }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "early stop": iterateFullHistory stops when its visitor says so.
// ---------------------------------------------------------------------------------------------

const DECISION_EARLY_STOP =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (W13 P2): a visitor of iterateFullHistory that returns false once it has received k rows is called no more, iterateFullHistory returns Ok, and the rows it received are, in order, the first rows a visitor that never stops receives, no call carrying zero rows.";

interface StopHistory extends FileHistory {
  /**
   * The archive's last line has no newline: a write that stopped before it. A row there reaches
   * iterateForward's carryover call, a line that is no row does not.
   */
  archiveTornEnd: boolean;
}
const stopHistory: fc.Arbitrary<StopHistory> = fc.record({
  ...fileFields,
  archiveTornEnd: fc.constantFrom(false, false, false, true),
});
const resolveStop = (history: StopHistory): FilePlan => {
  const plan = resolveFile(history, 0);
  return { ...plan, archiveTornEnd: plan.archive !== null && history.archiveTornEnd };
};

/** What one visitor received: each call's rows, and the calls after it returned false. */
interface StopRead {
  calls: string[][];
  afterStop: number;
}
const DIRECTIONS = ["forward", "backward"] as const;

/**
 * One iterateFullHistory call whose visitor returns false once it has received `k` rows
 * (Infinity: a visitor that never stops). Past every line the files hold it stops anyway, so a
 * read that never ends stays small and still differs.
 */
async function readUntil(
  root: Root,
  checkpoint: string,
  direction: (typeof DIRECTIONS)[number],
  k: number,
  bound: number
): Promise<Outcome<StopRead>> {
  const read: StopRead = { calls: [], afterStop: 0 };
  let received = 0;
  let stopped = false;
  return attempt(
    root,
    checkpoint,
    async () => {
      const result = await root.service.iterateFullHistory(WS, direction, (chunk) => {
        if (stopped) read.afterStop++;
        read.calls.push(chunk.map(fingerprint));
        received += chunk.length;
        stopped = received >= k || received > bound;
        return !stopped;
      });
      return result.success ? { success: true as const, data: read } : result;
    },
    (data) => data
  );
}

/**
 * Each direction once with a visitor that never stops, then once per call that read made, with
 * the smallest k that stops at that call: every k ≥ 1 stops at one of those calls (k past the rows
 * never stops), and how rows split into calls is the service's.
 */
async function driveStops(
  plan: FilePlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const root = await openRoot(plan);
  const bound = (plan.archive?.length ?? 0) + (plan.chat?.length ?? 0) + 1;
  try {
    for (const direction of DIRECTIONS) {
      const never = await readUntil(root, `${direction}: never stops`, direction, Infinity, bound);
      observe(`${direction}: never stops`, never);
      endIfHung(never);
      if (!("ok" in never)) continue;
      let before = 0;
      for (const call of never.ok.calls) {
        const k = before + 1;
        before += call.length;
        if (call.length === 0) continue;
        const checkpoint = `${direction}: stops at ${k}`;
        const outcome = await readUntil(root, checkpoint, direction, k, bound);
        observe(checkpoint, outcome);
        endIfHung(outcome);
      }
    }
  } finally {
    await root.cleanup();
  }
}

/** Every read under "early stop": Ok, no call after the false, none of zero rows, the first rows. */
function checkStops(observations: readonly Observation[], expected: ExpectedReads): Verdict {
  for (const { checkpoint } of observations) {
    const [direction, stop] = checkpoint.split(": ") as [(typeof DIRECTIONS)[number], string];
    const k = stop === "never stops" ? Infinity : Number(stop.slice("stops at ".length));
    const result = outcomeAt<StopRead>(observations, checkpoint, "early stop");
    if ("verdict" in result) return result.verdict;
    if ("err" in result.outcome)
      return violation(
        checkpoint,
        `iterateFullHistory returned Err ${result.outcome.err}`,
        "early stop"
      );
    const { calls, afterStop } = result.outcome.ok;
    if (afterStop > 0)
      return violation(
        checkpoint,
        `the visitor was called ${afterStop} more time(s) after it returned false`,
        "early stop"
      );
    if (calls.some((call) => call.length === 0))
      return violation(checkpoint, "a call carried zero rows", "early stop");
    const all = direction === "forward" ? expected.full : expected.backward;
    const received = calls.flat();
    // Until it has k rows the visitor never returns false, so it is a visitor that never stops.
    const owed = Math.min(k, all.length);
    if (received.length < owed)
      return violation(
        checkpoint,
        `the visitor received ${received.length} rows before the iteration ended, where ${owed} are owed`,
        "early stop"
      );
    const difference = differs(checkpoint, "early stop", received, all.slice(0, received.length));
    if (difference) return difference;
  }
  return pass;
}

const STOP_STATES = [
  "rows in both files",
  "a torn archive end's row before chat.jsonl's rows",
  "a file of lines but no rows",
] as const;
const STOP_MEASURED = [
  "a torn archive end that is no row",
  "a line at the line limit or over it",
  "complete last row without a newline",
] as const;

const hasRows = (lines: readonly PlanLine[] | null): boolean =>
  (lines ?? []).some((entry) => isRow(entry.kind));
const stopReached = (plan: FilePlan): string[] => {
  const archiveLast = plan.archive?.at(-1);
  const chatLast = plan.chat?.at(-1);
  const tornArchive = (plan.archiveTornEnd ?? false) && archiveLast !== undefined;
  const lines = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  return [
    ...(hasRows(plan.archive) && hasRows(plan.chat) ? ["rows in both files"] : []),
    ...(tornArchive && isRow(archiveLast.kind) && hasRows(plan.chat)
      ? ["a torn archive end's row before chat.jsonl's rows"]
      : []),
    ...([plan.archive, plan.chat].some(
      (file) => file !== null && file.some((entry) => entry.bytes.length > 0) && !hasRows(file)
    )
      ? ["a file of lines but no rows"]
      : []),
    ...(tornArchive && !isRow(archiveLast.kind) ? ["a torn archive end that is no row"] : []),
    ...(lines.some((entry) => entry.bytes.length >= SESSION_HISTORY_MAX_LINE_BYTES)
      ? ["a line at the line limit or over it"]
      : []),
    ...(plan.tornEnd && chatLast !== undefined && isRow(chatLast.kind)
      ? ["complete last row without a newline"]
      : []),
  ];
};

const STOP_CONSTRUCTED = [
  {
    name: "rows in the archive and chat.jsonl",
    enters: ["rows in both files"],
    build: (generated: StopHistory): StopHistory => ({
      ...generated,
      archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      seal: line(0),
      noChat: false,
      chat: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      tornEnd: false,
      archiveTornEnd: false,
    }),
  },
  {
    // iterateForward hands a last line without a newline to the visitor in a call of its own.
    name: "an archive torn after a row, then chat.jsonl's rows",
    enters: ["rows in both files", "a torn archive end's row before chat.jsonl's rows"],
    build: (generated: StopHistory): StopHistory => ({
      ...generated,
      archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      seal: line(0),
      noChat: false,
      chat: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      tornEnd: false,
      archiveTornEnd: true,
    }),
  },
  {
    // An archive of lines that are no row, ahead of a chat.jsonl of rows.
    name: "an archive of lines but no rows",
    enters: ["a file of lines but no rows"],
    build: (generated: StopHistory): StopHistory => ({
      ...generated,
      archive: [line(formNamed("malformed JSON")), line(formNamed("non-message JSON"))],
      seal: line(0),
      noChat: false,
      chat: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      tornEnd: false,
      archiveTornEnd: false,
    }),
  },
];

/** `trace` with the reads at `checkpoint` changed by `change`. */
const changedRead = (
  trace: readonly Observation[],
  checkpoint: string,
  change: (read: StopRead) => StopRead
): Observation[] =>
  trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: { ok: change((observation.value as { ok: StopRead }).ok) } }
      : observation
  );

oracleProperty({
  id: "history-load-early-stop",
  owns: [
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.iterateForward",
    "src/node/services/historyService.ts#HistoryService.iterateBackward",
  ],
  law: {
    statement:
      "For every chat.jsonl and archive of the grammar, each direction and every k ≥ 1, a visitor that returns false once it has received k rows is called no more; iterateFullHistory returns Ok, and the rows it received are, in order, the first rows a visitor that never stops receives, no call carrying zero rows.",
    authority: `${DECISION_EARLY_STOP} historyService.ts, the doc of iterateFullHistory ("The visitor may return \`false\` to stop iteration early"; "Called with each chunk of messages"), and the rows law for what a visitor that never stops receives.`,
    limits:
      "How rows split into calls is free, so a visitor may receive more than k rows. Until it has k rows the visitor returns true, so it receives at least k rows, or every row when there are fewer. The archive's last line may lack its newline; chat.jsonl's may too. No file is replaced during a read and no file system call fails.",
  },
  histories: {
    arbitrary: stopHistory,
    runs: 40,
    fixedSeeds: [1],
    bases: 1,
    states: [...STOP_STATES],
    measured: [...STOP_MEASURED],
    constructed: STOP_CONSTRUCTED,
  },
  resolve: resolveStop,
  reached: stopReached,
  model: (plan) => expectedReads(modelLines(plan), plan),
  driver: driveStops,
  check: (_plan, observations, expected) => checkStops(observations, expected),
  calibrations: [
    {
      name: "the visitor is called once more after it returned false",
      law: "early stop",
      history: { constructed: "rows in the archive and chat.jsonl" },
      corrupt: (trace) =>
        changedRead(trace, "forward: stops at 1", (read) => ({
          calls: [...read.calls, read.calls[0]],
          afterStop: 1,
        })),
    },
    {
      name: "a call carries zero rows",
      law: "early stop",
      history: { constructed: "an archive of lines but no rows" },
      corrupt: (trace) =>
        changedRead(trace, "forward: never stops", (read) => ({
          ...read,
          calls: [[], ...read.calls],
        })),
    },
    {
      name: "the iteration ends before chat.jsonl after a torn archive's last row",
      law: "early stop",
      history: { constructed: "an archive torn after a row, then chat.jsonl's rows" },
      corrupt: (trace) =>
        changedRead(trace, "forward: never stops", (read) => ({
          ...read,
          calls: read.calls.slice(0, -1),
        })),
    },
    {
      name: "the stopped visitor receives a row out of order",
      law: "early stop",
      history: { constructed: "rows in the archive and chat.jsonl" },
      corrupt: (trace) =>
        changedRead(trace, "backward: stops at 1", (read) => ({
          ...read,
          calls: read.calls.map((call) => [...call].reverse()),
        })),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "file modes": the history files stay private.
// ---------------------------------------------------------------------------------------------

const DECISION_FILE_MODES =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (Q2): history files stay 0o600.";

/**
 * The mode law's grammar: the sequences law's, with truncateHistory below 1.0 among the removals,
 * and in a history whose `batch` is set every append on this backend runs as appendManyToHistory.
 */
interface ModeHistory extends OpsHistory {
  /** Every append on this backend runs as appendManyToHistory of its one row (Drive.batch). */
  batch: boolean;
}
type ModePlan = OpsPlan & { batch: boolean };
const modeHistory: fc.Arbitrary<ModeHistory> = fc.record({
  ...fileFields,
  ops: fc.array(
    fc.record({
      kind: fc.oneof(
        { arbitrary: fc.nat({ max: SECOND_APPEND }), weight: 4 },
        {
          arbitrary: fc.constantFrom(
            ...REMOVALS.map((_, index) => FIRST_REMOVAL + index),
            PARTIAL_TRUNCATION
          ),
          weight: 1,
        }
      ),
      ...opFields,
    }),
    { minLength: 1, maxLength: MAX_FRESH_OPS }
  ),
  batch: fc.boolean(),
});
const resolveModes = (history: ModeHistory): ModePlan => ({
  ...resolveOps(history),
  batch: history.batch,
});

/**
 * The states the mode law needs: calls that create chat.jsonl, rotations that make the archive,
 * and partial truncations, which write the archive and chat.jsonl they leave as new files.
 */
const MODE_STATES = [
  "append to a missing or empty chat.jsonl",
  "boundary appended",
  "rotation at load",
  "append after a restart",
  "batch append to a missing or empty chat.jsonl",
  "truncateHistory below 1.0 of an archive",
  "truncateHistory below 1.0 of an archive without chat.jsonl",
];
function modesReached(plan: ModePlan): string[] {
  const [first] = plan.ops;
  const cut =
    first.kind === "partial truncation" && (plan.archive ?? []).some((line) => isRow(line.kind));
  return [
    ...opsReached(plan),
    ...(plan.batch &&
    first.kind === "append" &&
    !first.second &&
    (plan.chat === null || plan.chat.length === 0)
      ? ["batch append to a missing or empty chat.jsonl"]
      : []),
    ...(cut ? ["truncateHistory below 1.0 of an archive"] : []),
    ...(cut && plan.chat === null
      ? ["truncateHistory below 1.0 of an archive without chat.jsonl"]
      : []),
  ];
}
/** Rows in the archive for a partial truncation to cut: it keeps the newer ones. */
const ARCHIVED_ROWS = [
  line(MESSAGE, { role: USER }),
  line(MESSAGE, { role: ASSISTANT }),
  line(MESSAGE, { role: USER }),
];
/** A partial truncation of ARCHIVED_ROWS as the first op, at form 0's fraction: it cuts a row. */
const cutsTheArchive = (generated: ModeHistory, noChat: boolean): ModeHistory => ({
  ...withOps(generated, op("truncateHistory below 1.0", 0)),
  archive: ARCHIVED_ROWS,
  seal: line(COMPACTION_BOUNDARY),
  noChat,
  chat: [],
  tornEnd: false,
  floor: floorNamed("absent"),
  base: 0,
  batch: false,
});
const MODE_PATHS = [
  {
    name: "appends that create chat.jsonl, then a boundary append that makes the archive",
    enters: ["append to a missing or empty chat.jsonl", "boundary appended"],
    build: (generated: ModeHistory): ModeHistory => ({
      ...withOps(
        generated,
        op("append"),
        op("append", appendNamed("assistant text")),
        op("append", appendNamed("compaction boundary")),
        op("append")
      ),
      archive: [],
      noChat: false,
      chat: [],
      tornEnd: false,
      // No floor: one near Number.MAX_SAFE_INTEGER lets only the first append through, so no
      // rotation makes the archive whose mode the calibration reads.
      floor: floorNamed("absent"),
      base: 0,
      batch: false,
    }),
  },
  {
    ...AUDITED_PATHS[0],
    build: (generated: ModeHistory): ModeHistory => ({
      ...AUDITED_PATHS[0].build(generated),
      batch: false,
    }),
  },
  {
    // appendChat's atomic branch writes chat.jsonl whole, so the batch's first row creates it.
    name: "batch appends that create chat.jsonl",
    enters: [
      "append to a missing or empty chat.jsonl",
      "batch append to a missing or empty chat.jsonl",
    ],
    build: (generated: ModeHistory): ModeHistory => ({
      ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
      archive: [],
      noChat: false,
      chat: [],
      tornEnd: false,
      floor: floorNamed("absent"),
      base: 0,
      batch: true,
    }),
  },
  {
    name: "truncateHistory below 1.0 of an archive and chat.jsonl",
    enters: ["truncateHistory below 1.0 of an archive"],
    build: (generated: ModeHistory): ModeHistory => cutsTheArchive(generated, false),
  },
  {
    name: "truncateHistory below 1.0 of an archive without chat.jsonl",
    enters: [
      "truncateHistory below 1.0 of an archive",
      "truncateHistory below 1.0 of an archive without chat.jsonl",
    ],
    build: (generated: ModeHistory): ModeHistory => cutsTheArchive(generated, true),
  },
];

/** Every regular history file at every checkpoint has mode 0o600; a call that threw or hung ends it. */
function checkModes(observations: readonly Observation[]): Verdict {
  for (const observation of observations) {
    if (observation.checkpoint.endsWith(": modes")) {
      const open = Object.entries(observation.value as Record<string, string | null>).filter(
        ([, mode]) => mode !== null && mode !== "600"
      );
      if (open.length > 0)
        return violation(
          observation.checkpoint,
          open.map(([name, mode]) => `${name} has mode 0o${mode}`).join(", "),
          "file modes"
        );
      continue;
    }
    const outcome =
      (observation.value as { outcome?: Outcome<unknown> } | null)?.outcome ??
      (observation.value as Outcome<unknown>);
    if (typeof outcome !== "object" || outcome === null) continue;
    if ("threw" in outcome)
      return violation(observation.checkpoint, `the call threw ${outcome.threw}`, "no brick");
    if ("hung" in outcome) return violation(observation.checkpoint, outcome.hung, "no brick");
  }
  return pass;
}

oracleProperty({
  id: "history-load-file-modes",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.rotateSealedHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.deleteMessages",
    "src/node/services/historyService.ts#HistoryService.truncateAfterMessage",
    "src/node/services/historyService.ts#HistoryService.truncateHistory",
    "src/node/services/historyAppendProvenance.ts#HistoryAppendProvenance.appendChat",
  ],
  law: {
    statement:
      "For every chat.jsonl and archive of the grammar and every sequence of appends, restarts, this build's removals and rotations, run under umask 022, every history file a call creates or rewrites (chat.jsonl, chat-archive.jsonl, history-sequence-floor.json) has mode 0o600 when the call returns.",
    authority: `${DECISION_FILE_MODES} historyService.ts, reserveRemovedHistorySequencesUnderWriteLock (it writes the floor with { mode: 0o600 }).`,
    limits:
      "The files a history starts with are written by the driver at 0o600 and judged only once a call rewrites them; the directory's mode is not judged, and a directory or a link in the floor's place is no file this build wrote. The session directory's 0o700 is what keeps these files from other users today, so this law is a second layer. POSIX only. No file system call fails.",
  },
  histories: {
    arbitrary: modeHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: MODE_STATES,
    measured: [...new Set([...OPS_MEASURED, ...FRESH_STATES])].filter(
      (state) => !MODE_STATES.includes(state)
    ),
    constructed: MODE_PATHS,
  },
  resolve: resolveModes,
  reached: modesReached,
  model: () => null,
  driver: (plan, observe) =>
    driveOps(plan, observe, { reads: READS, modes: true, batch: plan.batch }),
  check: (_plan, observations) => checkModes(observations),
  calibrations: [
    {
      name: "the archive's mode after rotation reads 0o644",
      law: "file modes",
      history: {
        constructed:
          "appends that create chat.jsonl, then a boundary append that makes the archive",
      },
      corrupt: (trace) => {
        let done = false;
        return trace.map((observation) => {
          const modes = observation.value as Record<string, string | null>;
          if (done || !observation.checkpoint.endsWith(": modes") || !modes[CHAT_ARCHIVE_FILE_NAME])
            return observation;
          done = true;
          return { ...observation, value: { ...modes, [CHAT_ARCHIVE_FILE_NAME]: "644" } };
        });
      },
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "reclaimed lock": a call that loses its history write lock stops writing.
// ---------------------------------------------------------------------------------------------

const DECISION_RECLAIMED_LOCK =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (P6, Option A): a call whose history write lock is reclaimed changes no file of the successor's after the reclaim, and an append or removal reclaimed before it changed chat.jsonl or the archive returns Err.";

/** The last op's file system call after which the successor reclaims the lock, at most. */
const MAX_RECLAIM_AT = 48;
/** A batch append's read of chat.jsonl before it replaces it (appendChat's atomic branch). */
const BATCH_AT = 19;

interface ReclaimHistory extends OpsHistory {
  /** The successor reclaims after the last op's `at`-th file system call (LockReclaim). */
  at: number;
  /** A last op that appends on this backend runs as appendManyToHistory (Drive.reclaim). */
  batch: boolean;
}
type ReclaimPlan = OpsPlan & { at: number; batch: boolean };

const reclaimHistory: fc.Arbitrary<ReclaimHistory> = fc.record({
  ...fileFields,
  ops: freshOps,
  at: fc.integer({ min: 1, max: MAX_RECLAIM_AT }),
  batch: fc.boolean(),
});

function resolveReclaim(history: ReclaimHistory): ReclaimPlan {
  const plan = resolveOps(history);
  const last = plan.ops[plan.ops.length - 1];
  return {
    ...plan,
    at: history.at,
    batch: history.batch && last.kind === "append" && !last.second,
  };
}

const RECLAIM_STATES = [
  "append reclaimed before it changed the files",
  "append reclaimed after it changed the files",
  "batch append reclaimed before it changed the files",
  "batch append reclaimed after it changed the files",
  "boundary append reclaimed after it changed the files",
  "boundary append reclaimed before it changed the files",
  "removal reclaimed before it changed the files",
  "rotation at load reclaimed",
];
const RECLAIM_MEASURED = ["removal reclaimed after it changed the files", "reclaim never reached"];

/** Where the reclaim landed in the last op, from its record. */
function reclaimStates(plan: ReclaimPlan, trace: readonly Observation[]): string[] {
  const index = plan.ops.length - 1;
  const record = observed(trace, `op ${index}: reclaim`) as ReclaimRecord | undefined;
  if (!record?.reclaimed) return ["reclaim never reached"];
  const op = plan.ops[index];
  const when = record.changedBefore ? "after" : "before";
  if (op.kind === "restart") return ["rotation at load reclaimed"];
  if (op.kind === "removal") return [`removal reclaimed ${when} it changed the files`];
  if (op.kind === "append") {
    const kind = plan.batch ? "batch append" : op.boundary ? "boundary append" : "append";
    return [`${kind} reclaimed ${when} it changed the files`];
  }
  return [];
}

/** The outcome of op `index`, wherever its kind records it. */
function opOutcome(
  plan: OpsPlan,
  observations: readonly Observation[],
  index: number
): { checkpoint: string; outcome: Outcome<unknown> | undefined } {
  const op = plan.ops[index];
  if (op.kind === "append") {
    const checkpoint = `op ${index}: append`;
    return { checkpoint, outcome: recordAt(observations, index)?.outcome };
  }
  const checkpoint =
    op.kind === "removal"
      ? `op ${index}: ${op.method}`
      : op.kind === "restart" && index === plan.ops.length - 1
        ? `op ${index}: load`
        : undefined;
  return {
    checkpoint: checkpoint ?? `op ${index}`,
    outcome:
      checkpoint === undefined
        ? undefined
        : (observed(observations, checkpoint) as Outcome<unknown> | undefined),
  };
}

function checkReclaim(plan: ReclaimPlan, observations: readonly Observation[]): Verdict {
  for (const index of plan.ops.keys()) {
    const { checkpoint, outcome } = opOutcome(plan, observations, index);
    if (outcome && "threw" in outcome)
      return violation(checkpoint, `the call threw ${outcome.threw}`, "no brick");
    if (outcome && "hung" in outcome) return violation(checkpoint, outcome.hung, "no brick");
  }
  const index = plan.ops.length - 1;
  const at = `op ${index}: reclaim`;
  const record = observed(observations, at) as ReclaimRecord | undefined;
  if (!record) return violation(at, "the driver recorded no reclaim", "reclaimed lock");
  if (!record.reclaimed) return pass;
  if (record.changedAfter.length > 0)
    return violation(
      at,
      `after the reclaim the call changed ${record.changedAfter.join(", ")}`,
      "reclaimed lock",
      { actual: record.changedAfter, expected: [] }
    );
  const op = plan.ops[index];
  const { checkpoint, outcome } = opOutcome(plan, observations, index);
  if ((op.kind === "append" || op.kind === "removal") && !record.changedBefore && outcome)
    if ("ok" in outcome)
      return violation(
        checkpoint,
        "reclaimed before it changed chat.jsonl or the archive, the call returned Ok",
        "reclaimed lock",
        { actual: outcome, expected: "Err" }
      );
  return pass;
}

/** The file system call after which each constructed history reclaims, found on today's code. */
const reclaimAt = (generated: OpsHistory, at: number, ...ops: OpHistory[]): ReclaimHistory => ({
  ...withOps(generated, ...ops),
  archive: [],
  noChat: false,
  chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
  tornEnd: false,
  floor: floorNamed("absent"),
  base: 0,
  at,
  batch: false,
});

oracleProperty({
  id: "history-load-reclaimed-lock",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.rotateAfterBoundaryWriteUnlocked",
    "src/node/services/historyService.ts#HistoryService.reserveRemovedHistorySequencesUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService.ensureSealedHistoryRotatedUnlocked",
    "src/node/services/historyService.ts#HistoryService.rotateSealedHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.withCrossProcessWriteLock",
    "src/node/services/historyService.ts#HistoryService.withHistoryWriteFileLock",
    "src/node/services/historyService.ts#HistoryService.deleteMessages",
    "src/node/services/historyService.ts#HistoryService.truncateAfterMessage",
    "src/node/services/historyService.ts#HistoryService.truncateHistory",
    "src/node/services/historyService.ts#HistoryService.rewriteHistoryFilesUnlocked",
    "src/node/services/historyService.ts#HistoryService.publishHistoryUnderWriteLock",
    "src/node/services/historyAppendProvenance.ts#replaceChatIfOwned",
    "src/node/services/historyAppendProvenance.ts#appendChatIfOwned",
    "src/node/services/historyContextResetFence.ts#JournalContextResetFence.beforeAppend",
    "src/node/services/sessionFiles/ownedWrites.ts#ownedWrites",
  ],
  law: {
    statement:
      "For every append, removal and rotation whose history write lock is reclaimed while it runs, the call leaves the session directory as the successor left it, but for removing its own temporary files, and an append or removal reclaimed before it changes chat.jsonl or the archive returns Err.",
    authority: `${DECISION_RECLAIMED_LOCK} historyService.ts, ensureSealedHistoryRotatedUnlocked ("a reclaimed stale lock must stop rotation before its destructive steps") and withCrossProcessWriteLock ("Receipt finalization must also leave a successor's provenance untouched after reclamation"); fileLock.ts, the module doc (holders "expose assertStillOwned for critical sections"); fileLockTestHelpers.ts, markLockOwnerDead (a lost lock in-process).`,
    limits:
      "A read whose rotation at load is reclaimed returns what it reads. An append or removal reclaimed after it changed chat.jsonl or the archive may return Ok. The driver reclaims only after a file system call returns, so a reclaim between an ownership check and the write it guards is out of reach; no lock prevents it.",
  },
  histories: {
    arbitrary: reclaimHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: RECLAIM_STATES,
    measured: [...new Set([...OPS_MEASURED, ...FRESH_STATES, ...RECLAIM_MEASURED])].filter(
      (state) => !RECLAIM_STATES.includes(state)
    ),
    constructed: [
      {
        name: "an append reclaimed before it writes",
        enters: ["append reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 10, op("append")),
      },
      {
        name: "an append reclaimed after its row, before its receipt",
        enters: ["append reclaimed after it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 21, op("append")),
      },
      {
        name: "a batch append reclaimed before it replaces chat.jsonl",
        enters: ["batch append reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, BATCH_AT, op("append")),
          batch: true,
        }),
      },
      {
        name: "a batch append reclaimed after it replaced chat.jsonl",
        enters: ["batch append reclaimed after it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, BATCH_AT + 2, op("append")),
          batch: true,
        }),
      },
      {
        name: "deleteMessages reclaimed before it writes",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 12, op("deleteMessages")),
      },
      {
        name: "deleteMessages reclaimed before it unlinks a linked floor file",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, 18, op("deleteMessages")),
          floor: floorNamed("a symlink"),
        }),
      },
      {
        name: "deleteMessages reclaimed before it removes a floor directory",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, 18, op("deleteMessages")),
          floor: floorNamed("a directory"),
        }),
      },
      {
        name: "truncateHistory reclaimed before it renames the archive",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, 26, op("truncateHistory")),
          archive: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
          seal: line(COMPACTION_BOUNDARY),
        }),
      },
      {
        name: "truncateHistory reclaimed before it writes",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 12, op("truncateHistory")),
      },
      {
        name: "deleteMessages reclaimed after its compaction fence, before its rewrite",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 26, op("deleteMessages")),
      },
      {
        name: "truncateAfterMessage reclaimed after its compaction fence, before its rewrite",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 23, op("truncateAfterMessage")),
      },
      {
        name: "truncateHistory reclaimed after its compaction fence, before its rewrite",
        enters: ["removal reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => reclaimAt(generated, 23, op("truncateHistory")),
      },
      {
        name: "a boundary append reclaimed before its rotation writes the floor",
        enters: ["boundary append reclaimed after it changed the files"],
        build: (generated: ReclaimHistory) =>
          reclaimAt(generated, 28, op("append", appendNamed("compaction boundary"))),
      },
      {
        name: "a reset boundary append reclaimed before its compaction fence writes",
        enters: ["boundary append reclaimed before it changed the files"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, 7, op("append", appendNamed("reset boundary"))),
          chat: [],
        }),
      },
      {
        name: "a restart's first provider read reclaimed while it rotates",
        enters: ["rotation at load reclaimed"],
        build: (generated: ReclaimHistory) => ({
          ...reclaimAt(generated, 12, op("restart")),
          chat: [line(MESSAGE), line(COMPACTION_BOUNDARY), line(MESSAGE, { role: ASSISTANT })],
        }),
      },
    ],
  },
  resolve: resolveReclaim,
  reached: (plan, trace) => [...opsReached(plan), ...reclaimStates(plan, trace)],
  model: () => null,
  driver: (plan, observe) =>
    driveOps(plan, observe, { reads: [], reclaim: { at: plan.at, batch: plan.batch } }),
  check: (plan, observations) => checkReclaim(plan, observations),
  calibrations: [
    {
      name: "the call changes chat.jsonl after the reclaim",
      law: "reclaimed lock",
      history: { constructed: "a boundary append reclaimed before its rotation writes the floor" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: reclaim"
            ? {
                ...observation,
                value: { ...(observation.value as ReclaimRecord), changedAfter: [CHAT_FILE_NAME] },
              }
            : observation
        ),
    },
    {
      name: "a removal reclaimed before it wrote returns Ok",
      law: "reclaimed lock",
      history: { constructed: "deleteMessages reclaimed before it writes" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "op 0: deleteMessages"
            ? { ...observation, value: { ok: null } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "fail closed": a failing file call, or a file swapped under a provider read, never passes for
// a different result.
// ---------------------------------------------------------------------------------------------

const DECISION_FAIL_CLOSED =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15 (P5, Option A and its swap limit): a read or append whose file system call fails returns Err or the result it returns when no call fails, and closes every handle it opened; a provider or window read whose chat.jsonl or archive is replaced or resized while it runs returns Err; a swap during a load's rotation, before the provider read opens its files, is a limit.";

/** The calls the law faults: every read, and the appends (a plain row, a boundary). */
const FAULT_CALLS = [...READS, "append", "boundary append"] as const;
type FaultCall = (typeof FAULT_CALLS)[number];
/** The reads that verify their files stay put (the only calls a swap applies to). */
const SWAPPED_READS: readonly FaultCall[] = ["provider", "window", "tight window"];
const FAULT_MODES = ["fail", "replace", "resize"] as const;
type FaultMode = (typeof FAULT_MODES)[number];
/** The call's file system call (fail) or file read (a swap) where the fault lands, at most. */
const MAX_FAULT_AT = 40;

interface FaultHistory extends FileHistory {
  call: number;
  mode: number;
  at: number;
}
type FaultPlan = FilePlan & { call: FaultCall; mode: FaultMode; at: number };

const faultHistory: fc.Arbitrary<FaultHistory> = fc.record({
  ...fileFields,
  call: fc.nat({ max: FAULT_CALLS.length - 1 }),
  mode: fc.constantFrom(0, 0, 0, 1, 2),
  at: fc.integer({ min: 1, max: MAX_FAULT_AT }),
});

function resolveFault(history: FaultHistory): FaultPlan {
  const call = FAULT_CALLS[history.call];
  const mode = FAULT_MODES[history.mode];
  // Only the reads that verify their files have a swap to see; any other call is failed.
  return {
    ...resolveFile(history, 1),
    call,
    mode: SWAPPED_READS.includes(call) ? mode : "fail",
    at: history.at,
  };
}

/** Where the fault landed, at `fault`. */
interface FaultRecord {
  /** The call that failed (`promises.stat chat.jsonl`), or the swap; null when it never came. */
  landed: string | null;
}

/** A file's name without the random id of a temporary file, so two runs name it alike. */
const stableName = (file: string): string =>
  path.basename(file).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>");

const EIO = (call: string): Error =>
  Object.assign(new Error(`EIO: injected at ${call}`), { code: "EIO" });

/**
 * The faults of one call: in "fail" mode the `at`-th call of a SessionFiles member, or of a handle
 * it opened (but its close), throws EIO; in a swap mode, right after the `at`-th read of a handle
 * on chat.jsonl or the archive, chat.jsonl is replaced by rename (a new file of one row) or
 * resized (a row appended).
 */
class FileFault {
  private armed = false;
  private count = 0;
  private landed: string | null = null;
  private dir = "";

  constructor(
    private readonly mode: FaultMode,
    private readonly at: number
  ) {}

  arm(root: Root): void {
    this.dir = root.dir;
    this.armed = true;
  }

  settle(): FaultRecord {
    this.armed = false;
    return { landed: this.landed };
  }

  /** True when this call is the faulted one; it is the last the fault counts. */
  private hits(): boolean {
    if (!this.armed || this.landed !== null) return false;
    return ++this.count === this.at;
  }

  private failing<A extends unknown[], R>(label: (args: A) => string, call: (...args: A) => R) {
    return (...args: A): R => {
      if (this.mode === "fail" && this.hits()) {
        this.landed = label(args);
        throw EIO(this.landed);
      }
      return call(...args);
    };
  }

  private failingAsync<A extends unknown[], R>(
    label: (args: A) => string,
    call: (...args: A) => Promise<R>
  ) {
    return async (...args: A): Promise<R> => {
      if (this.mode === "fail" && this.hits()) {
        this.landed = label(args);
        throw EIO(this.landed);
      }
      return call(...args);
    };
  }

  private async swap(): Promise<void> {
    const chatPath = path.join(this.dir, CHAT_FILE_NAME);
    const row = JSON.stringify({
      id: "swapped",
      role: "user",
      parts: [{ type: "text", text: "a row of another file" }],
      metadata: {},
    });
    if (this.mode === "replace") {
      await fs.writeFile(`${chatPath}.swap`, `${row}\n`);
      await fs.rename(`${chatPath}.swap`, chatPath);
    } else await fs.appendFile(chatPath, `\n${row}\n`);
  }

  private handle(handle: FileHandle, target: string): FileHandle {
    const name = stableName(target);
    const swapped = name === CHAT_FILE_NAME || name === CHAT_ARCHIVE_FILE_NAME;
    const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>;
    (handle as { read: unknown }).read = async (...args: unknown[]) => {
      if (this.mode === "fail" && this.hits()) {
        this.landed = `handle.read ${name}`;
        throw EIO(this.landed);
      }
      const result = await read(...args);
      if (this.mode !== "fail" && swapped && this.hits()) {
        this.landed = `${this.mode} after read ${this.count} of ${name}`;
        await this.swap();
      }
      return result;
    };
    for (const method of ["stat", "sync", "writeFile", "write", "truncate"] as const) {
      const call = (handle as unknown as Record<string, unknown>)[method];
      if (typeof call !== "function") continue;
      (handle as unknown as Record<string, unknown>)[method] = this.failingAsync(
        () => `handle.${method} ${name}`,
        (call as (...args: unknown[]) => Promise<unknown>).bind(handle)
      );
    }
    return handle;
  }

  readonly wrap = (files: SessionFiles): SessionFiles => {
    const target = (args: unknown[]) =>
      typeof args[0] === "string" ? stableName(args[0]) : String(args[0]);
    const promises = { ...files.promises } as Record<string, unknown>;
    for (const [name, call] of Object.entries(files.promises)) {
      if (typeof call !== "function") continue;
      const bound = (call as (...args: unknown[]) => Promise<unknown>).bind(files.promises);
      promises[name] =
        name === "open"
          ? this.failingAsync(
              (args: unknown[]) => `promises.open ${target(args)}`,
              async (...args: unknown[]) =>
                this.handle((await bound(...args)) as FileHandle, String(args[0]))
            )
          : this.failingAsync((args: unknown[]) => `promises.${name} ${target(args)}`, bound);
    }
    const wrapped = { ...files, promises } as Record<string, unknown>;
    for (const [name, call] of Object.entries(files)) {
      if (name === "promises" || typeof call !== "function") continue;
      const bound = (call as (...args: unknown[]) => unknown).bind(files);
      wrapped[name] = name.endsWith("Sync")
        ? this.failing((args: unknown[]) => `${name} ${target(args)}`, bound)
        : this.failingAsync(
            (args: unknown[]) => `${name} ${target(args)}`,
            bound as (...args: unknown[]) => Promise<unknown>
          );
    }
    return wrapped as unknown as SessionFiles;
  };
}
type FileHandle = Awaited<ReturnType<SessionFiles["promises"]["open"]>>;

/** The faulted call, recorded as the model writes its result. */
async function runFaultCall(
  root: Root,
  service: HistoryService,
  plan: FaultPlan,
  checkpoint: string
): Promise<Outcome<unknown>> {
  if ((READS as readonly string[]).includes(plan.call))
    return readCalls(root, service, plan)[plan.call as Read](checkpoint);
  const form =
    APPEND_FORMS[
      appendNamed(plan.call === "boundary append" ? "compaction boundary" : "user text")
    ];
  const message = form.build("new").message as unknown as Parameters<
    HistoryService["appendToHistory"]
  >[1];
  // An append's result includes the sequence it assigned to its row: appendToHistory writes it
  // into message.metadata.historySequence, which callers read after the call. This reading of the
  // approved text's "the result it returns" (#8749) lets the law see an append that reads a failed
  // stat of chat.jsonl as no rows, which returns Ok with a sequence that a row already holds.
  return attempt(
    root,
    checkpoint,
    () => service.appendToHistory(WS, message),
    () => message.metadata?.historySequence ?? null
  );
}

/**
 * The call on a root that no fault touches (`reference`), then on a root of the same files with
 * the fault (`faulted`, `fault`, `open handles`). A swap applies to a service's second read, so no
 * rotation at load runs in the swapped one.
 */
async function driveFault(
  plan: FaultPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const warm = plan.mode !== "fail";
  const reference = await openRoot(plan);
  try {
    if (warm) await reference.service.getHistoryFromLatestBoundary(WS);
    const outcome = await runFaultCall(reference, reference.service, plan, "reference");
    observe("reference", outcome);
    endIfHung(outcome);
  } finally {
    await reference.cleanup();
  }
  const fault = new FileFault(plan.mode, plan.at);
  const root = await openRoot(plan, fault.wrap);
  try {
    if (warm) await root.service.getHistoryFromLatestBoundary(WS);
    root.audit("warm");
    fault.arm(root);
    const outcome = await runFaultCall(root, root.service, plan, "faulted");
    observe("fault", fault.settle());
    observe("faulted", outcome);
    root.audit("faulted");
    observe("open handles", root.audits.leaks);
    endIfHung(outcome);
  } finally {
    await root.cleanup();
  }
}

const isAppendCall = (call: FaultCall) => !(READS as readonly string[]).includes(call);

function faultStates(plan: FaultPlan, trace: readonly Observation[]): string[] {
  const record = observed(trace, "fault") as FaultRecord | undefined;
  const outcome = observed(trace, "faulted") as Outcome<unknown> | undefined;
  if (!record?.landed || !outcome) return ["fault never reached"];
  if (plan.mode !== "fail")
    return [`a ${plan.call === "provider" ? "provider" : "window"} read's file swapped`];
  const kind = isAppendCall(plan.call) ? "append" : "read";
  return [`a failed ${kind} returned ${"ok" in outcome ? "its result" : "Err"}`];
}

const FAULT_STATES = [
  "a failed read returned Err",
  "a failed read returned its result",
  "a failed append returned Err",
  "a failed append returned its result",
  "a provider read's file swapped",
  "a window read's file swapped",
];
const FAULT_MEASURED = ["fault never reached"];

function checkFault(plan: FaultPlan, observations: readonly Observation[]): Verdict {
  const record = observed(observations, "fault") as FaultRecord | undefined;
  const outcome = observed(observations, "faulted") as Outcome<unknown> | undefined;
  const reference = observed(observations, "reference") as Outcome<unknown> | undefined;
  if (!record || !outcome || !reference)
    return violation("faulted", "the driver recorded no faulted call", "fail closed");
  if ("threw" in reference)
    return violation("reference", `with no fault the call threw ${reference.threw}`, "fail closed");
  if ("threw" in outcome)
    return violation(
      "faulted",
      `with ${record.landed} the call threw ${outcome.threw}`,
      "fail closed"
    );
  if ("hung" in outcome) return violation("faulted", outcome.hung, "fail closed");
  const leaks = observed(observations, "open handles") as string[];
  if (leaks.length > 0)
    return violation(
      "open handles",
      `with ${record.landed} the call left ${leaks.join(", ")}`,
      "fail closed"
    );
  if (record.landed === null) return pass;
  if (plan.mode !== "fail") {
    if ("err" in outcome && outcome.err.includes("History changed during provider read"))
      return pass;
    return violation(
      "faulted",
      `after a ${record.landed} the read returned ${"ok" in outcome ? "rows" : outcome.err}`,
      "fail closed",
      { actual: outcome, expected: 'Err "History changed during provider read"' }
    );
  }
  if (!("ok" in outcome)) return pass;
  return (
    differs(
      "faulted",
      "fail closed",
      outcome,
      reference,
      `with ${record.landed} failing, the call returned another result than without it`
    ) ?? pass
  );
}

/** Two rows in chat.jsonl and no archive; the fault lands as the history names it. */
const faultAt = (
  generated: FaultHistory,
  call: FaultCall,
  mode: FaultMode,
  at: number
): FaultHistory => ({
  ...generated,
  archive: [],
  noChat: false,
  chat: [line(MESSAGE), line(MESSAGE, { role: ASSISTANT })],
  tornEnd: false,
  floor: floorNamed("absent"),
  base: 0,
  call: FAULT_CALLS.indexOf(call),
  mode: FAULT_MODES.indexOf(mode),
  at,
});

oracleProperty({
  id: "history-load-fail-closed",
  owns: [
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
    "src/node/services/historyService.ts#HistoryService.readLastMessagesFromFile",
    "src/node/services/historyService.ts#HistoryService.openHistoryFile",
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyScanner.ts#openHistorySnapshot",
    "src/node/services/historyScanner.ts#withVerifiedHistorySnapshot",
  ],
  law: {
    statement:
      'For every read and append, and every file system call in it that fails, the call returns Err or the result it returns when no call fails, and closes every handle it opened. For every provider or window read whose chat.jsonl or archive is replaced or resized while it runs, the read returns Err naming "History changed during provider read" and no rows.',
    authority: `${DECISION_FAIL_CLOSED} ${AGENTS} historyScanner.ts withVerifiedHistorySnapshot ("History changed during provider read"); historyService.providerOnePass.test.ts.`,
    limits:
      "iterateFullHistory and getLastMessages do not check that their files stay put; no file is replaced while they run. A swap comes after the read opened its files: during a load's rotation, before the provider read opens them, a swap returns the new file's rows, so the driver swaps only during a service's second read.",
  },
  histories: {
    arbitrary: faultHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: FAULT_STATES,
    measured: FAULT_MEASURED,
    constructed: [
      {
        name: "a provider read whose rotation at load fails",
        enters: ["a failed read returned its result"],
        build: (generated: FaultHistory) => ({
          ...faultAt(generated, "provider", "fail", 34),
          chat: [line(MESSAGE), line(COMPACTION_BOUNDARY), line(MESSAGE, { role: ASSISTANT })],
        }),
      },
      {
        name: "a last-messages read whose chat.jsonl stat fails",
        enters: ["a failed read returned Err"],
        build: (generated: FaultHistory) => faultAt(generated, "last", "fail", 4),
      },
      {
        name: "an append whose chat.jsonl write fails",
        enters: ["a failed append returned Err"],
        build: (generated: FaultHistory) => faultAt(generated, "append", "fail", 24),
      },
      {
        name: "an append whose stat of chat.jsonl fails in its sequence scan",
        enters: ["a failed append returned Err"],
        build: (generated: FaultHistory) => faultAt(generated, "append", "fail", 15),
      },
      {
        name: "an append whose floor read fails under a full floor",
        enters: ["a failed append returned Err"],
        build: (generated: FaultHistory) => ({
          ...faultAt(generated, "append", "fail", 19),
          floor: floorNamed("2^53"),
        }),
      },
      {
        name: "an append whose floor stat fails under a full floor",
        enters: ["a failed append returned Err"],
        build: (generated: FaultHistory) => ({
          ...faultAt(generated, "append", "fail", 20),
          floor: floorNamed("2^53"),
        }),
      },
      {
        name: "an append whose floor read fails after its open under a full floor",
        enters: ["a failed append returned Err"],
        build: (generated: FaultHistory) => ({
          ...faultAt(generated, "append", "fail", 21),
          floor: floorNamed("2^53"),
        }),
      },
      {
        name: "an append whose receipt write fails",
        enters: ["a failed append returned its result"],
        build: (generated: FaultHistory) => faultAt(generated, "append", "fail", 7),
      },
      {
        name: "chat.jsonl replaced during a provider read",
        enters: ["a provider read's file swapped"],
        build: (generated: FaultHistory) => faultAt(generated, "provider", "replace", 1),
      },
      {
        name: "chat.jsonl resized during a window read",
        enters: ["a window read's file swapped"],
        build: (generated: FaultHistory) => faultAt(generated, "window", "resize", 1),
      },
      {
        // The 5th call is iterateFullHistory's snapshot open of chat.jsonl (openHistorySnapshot):
        // only a missing file may be skipped there, or the read returns no rows as Ok. Last in the
        // list, so no seeded draw moves.
        name: "a full read whose open of chat.jsonl fails",
        enters: ["a failed read returned Err"],
        build: (generated: FaultHistory) => faultAt(generated, "full", "fail", 5),
      },
    ],
  },
  resolve: resolveFault,
  reached: (plan, trace) => faultStates(plan, trace),
  model: () => null,
  driver: (plan, observe) => driveFault(plan, observe),
  check: (plan, observations) => checkFault(plan, observations),
  calibrations: [
    {
      name: "a failed read returns fewer rows as Ok",
      law: "fail closed",
      history: { constructed: "a last-messages read whose chat.jsonl stat fails" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "faulted" ? { ...observation, value: { ok: [] } } : observation
        ),
    },
    {
      name: "a swapped provider read returns rows",
      law: "fail closed",
      history: { constructed: "chat.jsonl replaced during a provider read" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "faulted"
            ? { ...observation, value: observed(trace, "reference") }
            : observation
        ),
    },
    {
      name: "a failed append leaves a handle open",
      law: "fail closed",
      history: { constructed: "an append whose chat.jsonl write fails" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "open handles"
            ? { ...observation, value: ["faulted: 1 left open"] }
            : observation
        ),
    },
  ],
});
