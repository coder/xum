/**
 * This oracle owns the promise of a workspace's chat history on disk: whatever chat.jsonl and
 * its archive hold, the provider, chat-open, full and tail reads return exactly the readable rows
 * they owe, an append comes back from every read, and every new row gets a sequence no row held.
 * It owns those reads and `appendToHistory` in `src/node/services/historyService.ts`, the
 * provider scanner in `historyScanner.ts`, `appendChat`'s torn-tail newline, and the two
 * boundary predicates in `compactionBoundary.ts`.
 *
 * ```ts
 * getHistoryFromLatestBoundary(ws) // → the rows from the latest boundary on, archive first
 * getHistoryWindowFromLatestBoundary(ws, { maxRows }) // → the newest of those rows
 * iterateFullHistory(ws, "forward", visit) // → every row of the archive and chat.jsonl
 * getLastMessages(ws, n) // → the last n of those rows
 * appendToHistory(ws, m) // → Ok; every later read ends with m + workspaceId
 * appendToHistory(ws, m) // → m.metadata.historySequence above every safe sequence held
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
 * across the archive and then chat.jsonl. The sequence: a new row's `historySequence` is a safe
 * integer above every safe non-negative sequence a row or the floor file's `next - 1` held;
 * unsafe, negative, fractional and non-numeric values count for nothing and come back unchanged.
 *
 * For every chat.jsonl and archive of the grammar, getHistoryFromLatestBoundary returns exactly
 * the rows from the start on in file order, getHistoryWindowFromLatestBoundary the newest of them
 * (the whole epoch when its lines fit `maxRows`, else the kept newest lines trimmed to the first
 * user row after an assistant row, or "not-windowable"), and iterateFullHistory and
 * getLastMessages(n) every row and the last n ("rows"). For every file and valid message m,
 * appendToHistory returns Ok and sets m's sequence, and every later read, on the same service and
 * after a restart, returns the earlier rows then m with the workspace id, never merged with torn
 * bytes before it ("append round-trips"). Each new sequence is a safe integer above every safe
 * sequence held, no two equal, and an explicit sequence below the next one, or unsafe, is refused
 * with the files unchanged ("sequences are fresh"). No read and no append of a valid message
 * throws or returns Err ("no brick"). A row reads back as written, but for the documented
 * normalizations: `cmuxMetadata` becomes `muxMetadata`, `idleCompacted` becomes
 * `compacted: "idle"`, and a tool payload nested deeper than the bound becomes the rejection text.
 *
 * The model is the plan's list of lines, each tagged by the grammar with what a reader must see
 * (row, boundary, reset floor, garbage floor or no row) and, for a row, the value it reads back
 * as; the expected reads, windows and sequences follow from that list and the appends alone.
 * The histories are files of good rows, valid and malformed boundaries, torn, malformed, blank and
 * invalid UTF-8 lines, non-message JSON, rows wrapped in whitespace JSON accepts or only `trim()`
 * accepts, rows at the 1 MiB line limit, one byte over it and at 3 MiB, malformed, huge and
 * out-of-order sequences, a missing final newline, an optional archive that rotation left behind
 * a boundary (with or without chat.jsonl), and a floor file (or a directory, a link or an
 * oversized file in its place); then appends (with and without an explicit sequence), appends on
 * a second live backend over the same files, and restarts. Constructed histories put the rotated
 * BOM boundary, every non-message JSON value, sequences at 2^53 - 2, 2^53 and 1e300 in a row, the
 * floor file and the input, a floor that leaves just the room the appends need, floor files no
 * build wrote, appends with no chat.jsonl or an empty one, a torn tail with two appends, a second
 * backend's append between two appends, an oversized boundary, both reset floors, a garbage-only
 * file and a boundary with malformed parts into every campaign. The driver runs a real HistoryService on a temporary root
 * and records every read and every append's result.
 *
 * Limits: reset floors come only from the two shapes above, so no other line holds reset evidence
 * and no reset row is over the line limit. No row repeats byte for byte across the archive and
 * chat.jsonl (rotation drops such a crash-replay copy). Safe sequences in the archive increase in
 * file order and stay below chat.jsonl's, as rotation copies them (the archive's newest sequence
 * is read from its tail), no writer removes rows without raising the floor, and a history never
 * needs a sequence past Number.MAX_SAFE_INTEGER. The archive ends in a newline, as rotation leaves
 * it. No file is replaced while a read runs, no lock is contended and no file system call fails.
 */

import fc from "fast-check";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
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
import { SESSION_HISTORY_MAX_LINE_BYTES } from "@/common/constants/contextBudget";
import { MAX_TOOL_PAYLOAD_JSON_DEPTH } from "@/constants/json";
// The rejection text is data the model must reproduce; the model calls no production code.
import { TOOL_PAYLOAD_DEPTH_REJECTION } from "@/common/utils/tools/toolPayloadDepth";
import type { HistoryService } from "@/node/services/historyService";
import { SessionLocksNode } from "@/node/services/sessionLocks/nodeSessionLocks";
import {
  createTestHistoryService,
  historyServiceWithLocks,
} from "@/node/services/testHistoryService";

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
 * edit or a stale partial); in the archive it is in order (a limit: the archive's newest sequence
 * is read from its tail, and rotation copies rows in order).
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

/** Line sizes in bytes, wrap included and newline excluded: the 1 MiB line limit and past it. */
const SIZES = [
  { name: "normal", bytes: 0 },
  { name: "1 MiB", bytes: SESSION_HISTORY_MAX_LINE_BYTES },
  { name: "1 MiB + 1", bytes: SESSION_HISTORY_MAX_LINE_BYTES + 1 },
  { name: "3 MiB", bytes: 3 * SESSION_HISTORY_MAX_LINE_BYTES },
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
    name: "malformed boundary",
    kind: "row",
    resetMarker: false,
    sized: false,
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
    { arbitrary: fc.constantFrom(1, 2, 3), weight: 1 }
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
  "2^53",
  "1e300",
  "string",
  "negative",
  "fraction",
  "not JSON",
  "not an object",
  // At the size bound: a floor padded with spaces to exactly 256 bytes still counts.
  "256 bytes",
  // No floor file this build wrote: over 256 bytes (its first 256 bytes a floor), a directory, or
  // a symbolic link to a floor (readHistorySequenceFloor opens with O_NOFOLLOW). Each holds a next
  // past the room the appends need, so a read that took it would run the sequences out.
  "oversized",
  "a directory",
  "a symlink",
] as const;
type FloorForm = (typeof FLOORS)[number];
/** Floor forms that hold no floor whatever their text says. */
const NO_FLOOR_FILE: ReadonlySet<FloorForm> = new Set(["oversized", "a directory", "a symlink"]);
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
const fileHistory: fc.Arbitrary<FileHistory> = fc.record(fileFields);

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
  floorName: FloorForm;
  /** The floor file's text, or null for none. */
  floor: string | null;
  window: number;
  last: number;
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

/** The floor file's `next`, when it is a safe non-negative integer (H-DQ3 B), else undefined. */
function floorNext(plan: Pick<FilePlan, "floor" | "floorName">): number | undefined {
  const floor = plan.floor;
  if (floor === null || NO_FLOOR_FILE.has(plan.floorName)) return undefined;
  try {
    const parsed: unknown = JSON.parse(floor);
    const next =
      typeof parsed === "object" && parsed !== null && "next" in parsed ? parsed.next : undefined;
    return Number.isSafeInteger(next) && (next as number) >= 0 ? (next as number) : undefined;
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
    const body = built.raw === true ? built.text : JSON.stringify(built.written);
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
}
type WindowView =
  | { kind: "window"; reachedEpochStart: boolean; messages: string[] }
  | { kind: "not-windowable" };
interface ExpectedReads {
  provider: string[];
  window: WindowView;
  tightWindow: WindowView;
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

/**
 * The chat-open window (historyScanner.ts, contract of readProviderHistoryWindow): the scan counts
 * every line it visits from the end back to the start's line; an epoch whose lines fit `maxRows`
 * comes back whole, else the newest `maxRows` lines trimmed forward to the first user row after
 * an assistant row, or "not-windowable" when there is none.
 */
function windowOf(lines: readonly ModelLine[], maxRows: number): WindowView {
  const { from, scanFrom } = startOf(lines);
  const visited: number[] = [];
  for (let index = lines.length - 1; index >= scanFrom; index--)
    if (lines[index].counted) visited.push(index);
  const kept = visited
    .slice(0, maxRows)
    .filter((index) => index >= from)
    .reverse();
  const messages = kept.flatMap((index) => (isRow(lines[index].kind) ? [lines[index]] : []));
  if (visited.length <= maxRows)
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
  plan: { window: number; last: number }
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
    full: rows,
    backward: [...rows].reverse(),
    last: rows.slice(-plan.last),
  };
}

const modelLines = (plan: FilePlan): ModelLine[] =>
  [...(plan.archive ?? []), ...(plan.chat ?? [])].map((line) => ({
    kind: line.kind,
    read: line.read,
    role: line.role,
    counted: line.bytes.length > 0,
  }));

// ---------------------------------------------------------------------------------------------
// The driver.
// ---------------------------------------------------------------------------------------------

/** A call's record: what it returned, its Err, what it threw, or that it never settled. */
type Outcome<T> = { ok: T } | { err: string } | { threw: string } | { hung: string };

interface Root {
  service: HistoryService;
  restart: () => HistoryService;
  dir: string;
  root: string;
  cleanup: () => Promise<void>;
}

const scrub = (text: string, root: string) => text.split(root).join("<root>").slice(0, 300);

/**
 * A call that has not settled by then never will: a lock the service waits on itself bricks the
 * workspace as surely as a throw. Legal calls settle in seconds, even over a 3 MiB line under the
 * gap check's instrumentation. The history stops there (every later call would wait on the same
 * lock), so its failure comes before half its test's limit and is reported in time.
 */
const SETTLE_MS = 30_000;

async function attempt<T, R>(
  root: string,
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
    return result.success ? { ok: view(result.data) } : { err: scrub(result.error, root) };
  } catch (error) {
    return {
      threw: scrub(
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        root
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** A call that hung ends the history, once its outcome is recorded. */
function endIfHung(outcome: Outcome<unknown>): void {
  if ("hung" in outcome) throw new Error(outcome.hung);
}

async function openRoot(plan: FilePlan): Promise<Root> {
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
  if (plan.archive)
    await fs.writeFile(path.join(dir, CHAT_ARCHIVE_FILE_NAME), joined(plan.archive, true));
  if (plan.chat)
    await fs.writeFile(path.join(dir, CHAT_FILE_NAME), joined(plan.chat, !plan.tornEnd));
  const floorPath = path.join(dir, HISTORY_SEQUENCE_FLOOR_FILE_NAME);
  if (plan.floorName === "a directory") await fs.mkdir(floorPath);
  else if (plan.floorName === "a symlink" && plan.floor !== null) {
    await fs.writeFile(path.join(dir, "floor-target.json"), plan.floor);
    await fs.symlink("floor-target.json", floorPath);
  } else if (plan.floor !== null) await fs.writeFile(floorPath, plan.floor);
  return {
    service: created.historyService,
    restart: () => historyServiceWithLocks(created.config, SessionLocksNode),
    dir,
    root: created.tempDir,
    cleanup: created.cleanup,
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
type Read = (typeof READS)[number];

/** Every read, each recorded at `<label>: <read>`. */
async function observeReads(
  root: Root,
  service: HistoryService,
  label: string,
  plan: FilePlan & { ops?: readonly unknown[] },
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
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
  const reads: Record<Read, () => Promise<Outcome<unknown>>> = {
    provider: () =>
      attempt(
        root.root,
        () => service.getHistoryFromLatestBoundary(WS),
        (data) => data.map(fingerprint)
      ),
    window: () =>
      attempt(
        root.root,
        () =>
          service.getHistoryWindowFromLatestBoundary(WS, { maxRows: 1000, maxBytes: MAX_BYTES }),
        windowView
      ),
    "tight window": () =>
      attempt(
        root.root,
        () =>
          service.getHistoryWindowFromLatestBoundary(WS, {
            maxRows: plan.window,
            maxBytes: MAX_BYTES,
          }),
        windowView
      ),
    full: () => attempt(root.root, collect("forward"), (data) => data.map(fingerprint)),
    "full backward": () => attempt(root.root, collect("backward"), (data) => data.map(fingerprint)),
    last: () =>
      attempt(
        root.root,
        () => service.getLastMessages(WS, plan.last),
        (data) => data.map(fingerprint)
      ),
  };
  for (const read of READS) {
    const outcome = await reads[read]();
    observe(`${label}: ${read}`, outcome);
    endIfHung(outcome);
  }
}

const expectedFor = (expected: ExpectedReads, read: Read): unknown =>
  ({
    provider: expected.provider,
    window: expected.window,
    "tight window": expected.tightWindow,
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
  law: string
): Verdict | undefined {
  for (const read of READS) {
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

const resolveRows = (history: FileHistory): FilePlan => resolveFile(history, 0);

/** Line kinds where the provider read's backward scan of chat.jsonl stops. */
const STARTS: ReadonlySet<string> = new Set(["boundary", "reset floor", "garbage floor"]);

const fileReached = (plan: FilePlan): string[] => {
  const lines = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  const model = modelLines(plan);
  const chatModel = (plan.chat ?? []).map((line) => line.kind);
  const tight = windowOf(model, plan.window);
  const lastChat = plan.chat?.at(-1);
  const newestStartIndex = (plan.chat ?? []).findLastIndex((line) => STARTS.has(line.kind));
  const newestStart = plan.chat?.[newestStartIndex];
  return [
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
    ...(lines.some((line) => line.kind === "reset floor" || line.kind === "garbage floor")
      ? ["reset floor"]
      : []),
    ...(tight.kind === "window" && !tight.reachedEpochStart ? ["trimmed window"] : []),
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
  chat.filter(
    (entry) =>
      ![
        "compaction boundary",
        "legacy idle boundary",
        "reset boundary",
        "reset floor row",
        "garbage holding the reset marker",
      ].includes(LINE_FORMS[entry.form].name)
  );
/** Put `lines` first in chat.jsonl (which exists), keeping the file within the grammar's bounds. */
const withChat = (generated: FileHistory, ...lines: LineHistory[]): FileHistory => ({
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
  "reset floor",
  "trimmed window",
  "torn tail",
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
    build: (generated: FileHistory): FileHistory => ({
      ...generated,
      archive: [line(MESSAGE, { role: USER }), line(MESSAGE, { role: ASSISTANT })],
      seal: line(0, { wrap: BOM_WRAP }),
      noChat: false,
    }),
  },
  {
    name: "a row in each non-JSON whitespace",
    enters: ["row in non-JSON whitespace"],
    build: (generated: FileHistory): FileHistory =>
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
    build: (generated: FileHistory): FileHistory => ({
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
    build: (generated: FileHistory): FileHistory => ({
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
    build: (generated: FileHistory): FileHistory => ({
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
    name: "a row one byte over the line limit",
    enters: ["provider read crosses an oversized row"],
    build: (generated: FileHistory): FileHistory => ({
      ...withChat(
        { ...generated, chat: withoutStarts(generated.chat) },
        line(formNamed("tool message"), { size: 2 }),
        line(MESSAGE, { role: ASSISTANT })
      ),
      archive: [],
    }),
  },
  {
    name: "both reset floors",
    enters: ["reset floor"],
    build: (generated: FileHistory): FileHistory =>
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
    name: "a tight window over turns",
    enters: ["trimmed window"],
    build: (generated: FileHistory): FileHistory => ({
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
    name: "a torn tail",
    enters: ["torn tail"],
    build: (generated: FileHistory): FileHistory => ({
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
      "For every chat.jsonl and archive of the grammar, getHistoryFromLatestBoundary returns exactly the rows from the latest durable boundary on (or past the latest reset floor), archive first, in file order; getHistoryWindowFromLatestBoundary the newest of them (the whole epoch when its lines fit maxRows, else the kept newest lines trimmed to the first user row after an assistant row, or not-windowable); iterateFullHistory (forward and backward) every row and getLastMessages(n) the last n. A row is a line that, after trim(), parses as a message (string id, role user, assistant or system, metadata absent or a plain object, parts passing the parts schema), read back with the documented normalizations; the same holds on a new service over the same files.",
    authority: `${AGENTS} historyService.ts, the docs of getHistoryFromLatestBoundary ("Read messages from a compaction boundary onward. Falls back to full history if no boundary exists"), getHistoryWindowFromLatestBoundary (with the readProviderHistoryWindow contract in historyScanner.ts) and iterateFullHistory ("Iterate over ALL messages in history (sealed archive + active chat.jsonl)"); compactionBoundary.ts isDurableCompactionBoundaryMarker ("malformed persisted boundary metadata should be ignored"); historyService.test.ts "should skip malformed JSON lines" and "does not treat malformed compactionBoundary rows as structural boundaries"; historyService.providerPrivacy.test.ts:350; normalizePersistedMessage.ts (legacy migration and tool payload depth bound). ${DECISION_TRIM} ${DECISION_FILTER}`,
    limits:
      "Reset floors come only from a user row of reset kind or an unreadable line holding the reset marker, and none is over the line limit. No row repeats byte for byte across the archive and chat.jsonl. The archive ends in a newline. No file is replaced during a read (providerPrivacy:385 expects an error there). maxBytes never binds the window.",
  },
  histories: {
    arbitrary: fileHistory,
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
      await observeReads(root, root.service, "load", plan, observe);
      await observeReads(root, root.restart(), "after a restart", plan, observe);
    } finally {
      await root.cleanup();
    }
  },
  check: (_plan, observations, expected) =>
    checkReads(observations, "load", expected, "rows") ??
    checkReads(observations, "after a restart", expected, "rows") ??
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
const sequenceNamed = (name: AppendSequence): number => APPEND_SEQUENCES.indexOf(name);

interface OpHistory {
  /**
   * 0 to 3: append; 4: restart (a new HistoryService on the same root); 5: append on a second
   * backend (another live HistoryService on the same root, which keeps its own counter).
   */
  kind: number;
  form: number;
  sequence: number;
}
interface OpsHistory extends FileHistory {
  ops: OpHistory[];
}
const MAX_OPS = 3;
const opHistory: fc.Arbitrary<OpHistory> = fc.record({
  kind: fc.nat({ max: 5 }),
  form: fc.nat({ max: APPEND_FORMS.length - 1 }),
  sequence: fc.constantFrom(0, 0, 0, 1, 1, ...APPEND_SEQUENCES.map((_, index) => index)),
});
const opsHistory: fc.Arbitrary<OpsHistory> = fc.record({
  ...fileFields,
  ops: fc.array(opHistory, { minLength: 1, maxLength: MAX_OPS }),
});

type PlanOp =
  | { kind: "restart" }
  | {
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
    };
interface OpsPlan extends FilePlan {
  ops: PlanOp[];
  /** The newest sequence the files held before any append. */
  held: number;
}

function resolveOps(history: OpsHistory): OpsPlan {
  const appends = history.ops.filter((op) => op.kind !== 4);
  const room = appends.filter((op) => consumes(APPEND_SEQUENCES[op.sequence])).length;
  const file = resolveFile(history, room);
  const held = newestHeld(file);
  let consumingSeen = 0;
  const ops = history.ops.map((op, index): PlanOp => {
    if (op.kind === 4) return { kind: "restart" };
    const form = APPEND_FORMS[op.form];
    let sequence = APPEND_SEQUENCES[op.sequence];
    // Nothing held yet: no sequence is below the next one, so a stale append is an unsafe one.
    if (sequence === "stale" && held < 0 && consumingSeen === 0) sequence = "-1";
    if (consumes(sequence)) consumingSeen++;
    const built = form.build(`new${index}`);
    return {
      kind: "append",
      second: op.kind === 5,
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

const filesDigest = async (root: Root): Promise<string> => {
  const hash = createHash("sha256");
  for (const name of [CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME]) {
    const bytes = await fs.readFile(path.join(root.dir, name)).catch(() => null);
    hash.update(bytes === null ? "none" : `${bytes.length}:`).update(bytes ?? "");
  }
  return hash.digest("hex").slice(0, 16);
};

interface AppendRecord {
  outcome: Outcome<null>;
  /** The explicit sequence the driver sent, or null. */
  sent: number | null;
  /** The caller's message after the call. */
  returned: string;
  /** The message's historySequence after the call, as a number or its text. */
  assigned: number | string;
  filesChanged: boolean;
}

/** The message the driver sends: the plan's, with the explicit sequence when there is one. */
function messageFor(
  op: Extract<PlanOp, { kind: "append" }>,
  sequence: number | undefined
): Record<string, unknown> {
  const message = structuredClone(op.message);
  if (op.sequence === "no metadata" && message.metadata === undefined) return message;
  const metadata = (message.metadata ?? {}) as Record<string, unknown>;
  return {
    ...message,
    metadata: sequence === undefined ? metadata : { ...metadata, historySequence: sequence },
  };
}

/** The caller's message after an accepted append: the plan's, with the sequence it was given. */
function returnedFor(op: Extract<PlanOp, { kind: "append" }>, assigned: number): unknown {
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
function explicitSequence(
  op: Extract<PlanOp, { kind: "append" }>,
  held: number
): number | undefined {
  if (op.sequence === "stale") return held;
  if (op.sequence === "next") return held + 1;
  if (op.sequence === "near the maximum") return Math.max(held + 1, MAX - op.consumingAfter);
  return UNSAFE_INPUTS[op.sequence];
}

/** Each op at `op <i>`; with `reads`, every read at `load` and after each op. */
async function driveOps(
  plan: OpsPlan,
  observe: (checkpoint: string, value: unknown) => void,
  reads: boolean
): Promise<void> {
  const root = await openRoot(plan);
  try {
    let service = root.service;
    let second: HistoryService | undefined;
    let held = plan.held;
    if (reads) await observeReads(root, service, "load", plan, observe);
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind === "restart") service = root.restart();
      else {
        const sent = explicitSequence(op, held);
        const message = messageFor(op, sent);
        const before = await filesDigest(root);
        const outcome = await attempt(
          root.root,
          () =>
            (op.second ? (second ??= root.restart()) : service).appendToHistory(
              WS,
              message as unknown as Parameters<HistoryService["appendToHistory"]>[1]
            ),
          () => null
        );
        const assigned = (message.metadata as { historySequence?: unknown } | undefined)
          ?.historySequence;
        const record: AppendRecord = {
          outcome,
          sent: sent ?? null,
          returned: fingerprint(message),
          assigned: typeof assigned === "number" ? assigned : String(assigned),
          filesChanged: before !== (await filesDigest(root)),
        };
        observe(`op ${index}: append`, record);
        endIfHung(outcome);
        if ("ok" in outcome && Number.isSafeInteger(assigned))
          held = Math.max(held, assigned as number);
      }
      if (reads) await observeReads(root, service, `op ${index}`, plan, observe);
    }
  } finally {
    await root.cleanup();
  }
}

/** What the model knows: the files' lines and the newest sequence they held. */
interface OpsModel {
  lines: ModelLine[];
  held: number;
}
const opsModel = (plan: OpsPlan): OpsModel => ({ lines: modelLines(plan), held: plan.held });

/** The appended row as a reader returns it, with the sequence the append chose. */
const appendedLine = (op: Extract<PlanOp, { kind: "append" }>, sequence: number): ModelLine => ({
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

const recordAt = (observations: readonly Observation[], index: number): AppendRecord | undefined =>
  observed(observations, `op ${index}: append`) as AppendRecord | undefined;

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

const opsReached = (plan: OpsPlan): string[] => {
  const appends = plan.ops.flatMap((op, index) => (op.kind === "append" ? [{ op, index }] : []));
  const lines = [...(plan.archive ?? []), ...(plan.chat ?? [])];
  const restartIndex = plan.ops.findIndex((op) => op.kind === "restart");
  return [
    ...(staleCounter(plan) ? ["a second backend appended between two appends"] : []),
    ...(plan.floorName === "256 bytes" ? ["floor of exactly 256 bytes"] : []),
    ...(appends.length > 0 && (plan.chat === null || plan.chat.length === 0)
      ? ["append to a missing or empty chat.jsonl"]
      : []),
    ...(NO_FLOOR_FILE.has(plan.floorName) && appends.some(({ op }) => consumes(op.sequence))
      ? ["append past a floor file no build wrote"]
      : []),
    ...(outOfOrder(plan.chat ?? []) ? ["out-of-order sequences in chat.jsonl"] : []),
    ...(appends.some(({ op }) => op.boundary && consumes(op.sequence))
      ? ["boundary appended"]
      : []),
    ...(restartIndex !== -1 && appends.some(({ index }) => index > restartIndex)
      ? ["append after a restart"]
      : []),
    ...(plan.tornEnd &&
    plan.chat?.at(-1)?.form === "torn row" &&
    appends.filter(({ op }) => consumes(op.sequence)).length >= 2
      ? ["torn tail then two appends"]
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
    ...(plan.floorName === "2^53" || plan.floorName === "1e300" ? ["huge floor"] : []),
    ...(plan.floorName === "above the rows" || plan.floorName === "near the maximum"
      ? ["floor above the rows"]
      : []),
    ...(appends.some(({ op }) => op.sequence in UNSAFE_INPUTS) ? ["unsafe explicit sequence"] : []),
    ...(appends.some(({ op }) => op.sequence === "stale") ? ["stale explicit sequence"] : []),
    ...(lines.length > 0 && !lines.some((line) => isRow(line.kind)) ? ["garbage-only file"] : []),
  ];
};
const OPS_MEASURED = [
  "a second backend appended between two appends",
  "floor of exactly 256 bytes",
  "append to a missing or empty chat.jsonl",
  "append past a floor file no build wrote",
  "out-of-order sequences in chat.jsonl",
  "boundary appended",
  "append after a restart",
  "torn tail then two appends",
  "normalized append",
  "explicit sequence accepted",
  "huge sequence in a row",
  "sequence just below the maximum",
  "huge floor",
  "floor above the rows",
  "unsafe explicit sequence",
  "stale explicit sequence",
  "garbage-only file",
];
const op = (
  kind: "append" | "restart" | "second append",
  form = 0,
  sequence: AppendSequence = "no metadata"
): OpHistory => ({
  kind: { append: 0, restart: 4, "second append": 5 }[kind],
  form,
  sequence: sequenceNamed(sequence),
});
/** The generated file with `ops` in place of its own. */
const withOps = (generated: OpsHistory, ...ops: OpHistory[]): OpsHistory => ({
  ...generated,
  ops: ops.slice(0, MAX_OPS),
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
];

oracleProperty({
  id: "history-load-append-round-trips",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyAppendProvenance.ts#HistoryAppendProvenance.appendChat",
    "src/node/services/historyService.ts#HistoryService.getHistoryFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.getHistoryWindowFromLatestBoundary",
    "src/node/services/historyService.ts#HistoryService.iterateFullHistory",
    "src/node/services/historyService.ts#HistoryService.getLastMessages",
  ],
  law: {
    statement:
      "For every file of the grammar and valid message m (no sequence, or an explicit one at or above the next), appendToHistory returns Ok and sets m.metadata.historySequence, leaving m otherwise as sent, and every read afterwards, on the same service and after a restart, returns the earlier rows then m with workspaceId (read back with the documented normalizations); bytes torn before it never merge with m.",
    authority:
      'historyService.tornWrite.test.ts:25 ("a torn append gets a newline first, never a rewrite"); historyService.test.ts:424 (the torn crash tail); workspaceService.ts:14865 (the caller reads its message\'s assigned sequence back); normalizePersistedMessage.ts (cmuxMetadata migration and the tool payload depth bound apply at every read).',
    limits:
      "No lock contention and no file system failure. Appends are of user, assistant and system text, tool calls, legacy metadata and the two durable boundaries, never a reset floor. A history never needs a sequence past Number.MAX_SAFE_INTEGER.",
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
      ...(["oversized", "a symlink"] as const).map((floor) => ({
        name: `${floor === "a symlink" ? "a linked" : "an oversized"} floor file, then two appends`,
        enters: ["append past a floor file no build wrote"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("append", appendNamed("assistant text"))),
          floor: floorNamed(floor),
          base: 0,
        }),
      })),
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: opsModel,
  driver: (plan, observe) => driveOps(plan, observe, true),
  check: (plan, observations, model) => {
    const lines = [...model.lines];
    const load = checkReads(observations, "load", expectedReads(lines, plan), "append round-trips");
    if (load) return load;
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind === "append") {
        const checkpoint = `op ${index}: append`;
        const record = recordAt(observations, index);
        if (!record)
          return violation(checkpoint, "the driver recorded no append", "append round-trips");
        if ("threw" in record.outcome)
          return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
        if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
        if (refused(op.sequence)) {
          if ("ok" in record.outcome)
            return violation(
              checkpoint,
              `an append with a ${op.sequence} sequence was accepted`,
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
  "huge sequence in a row",
  "sequence just below the maximum",
  "huge floor",
  "floor above the rows",
  "unsafe explicit sequence",
  "stale explicit sequence",
];

oracleProperty({
  id: "history-load-sequences-are-fresh",
  owns: [
    "src/node/services/historyService.ts#HistoryService.appendToHistory",
    "src/node/services/historyService.ts#HistoryService.appendToHistoryUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService._appendToHistoryUnlocked",
    "src/node/services/historyService.ts#HistoryService.refreshSequenceCounterUnderWriteLock",
    "src/node/services/historyService.ts#HistoryService.getNextHistorySequence",
    "src/node/services/historyService.ts#HistoryService.getMaxHistorySequence",
    "src/node/services/historyService.ts#HistoryService.getMaxRowHistorySequence",
    "src/node/services/historyService.ts#HistoryService.getNewestHistorySequence",
    "src/node/services/historyService.ts#HistoryService.readHistorySequenceFloor",
    "src/node/services/historyService.ts#parseHistorySequenceFloor",
  ],
  law: {
    statement:
      "For every file of the grammar and every sequence of appends and restarts, each new sequence (an append with none) is a safe integer above every safe non-negative sequence a row or the floor file (next - 1) held and every earlier append took, so no two are equal; an explicit sequence below the next one (at most the newest held), or one that is no safe non-negative integer, is refused with chat.jsonl and the archive unchanged.",
    authority: `historyService.ts, the doc of reserveRemovedHistorySequencesUnderWriteLock ("Sequences are never reused in a workspace", with the user's rationale: memory citations and [id: N] markers name rows by sequence) and of refreshSequenceCounterUnderWriteLock (a foreign backend's appends); historyService.test.ts "should reject stale provided historySequence after restart" and "should ignore malformed persisted numeric sequences when initializing counters". ${DECISION_SAFE}`,
    limits:
      "Safe sequences in the archive increase in file order and stay below chat.jsonl's, as rotation copies them (the archive's newest sequence is read from its tail). A history never needs a sequence past Number.MAX_SAFE_INTEGER, so exhausting the safe range is not judged. No lock contention. No writer removes rows without raising the floor (an older build may: reserveRemovedHistorySequencesUnderWriteLock's doc).",
  },
  histories: {
    arbitrary: opsHistory,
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
        name: "a row at 2^53 - 2, then an append",
        enters: ["sequence just below the maximum"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append")),
          noChat: false,
          chat: [...generated.chat.slice(0, MAX_CHAT - 1), line(MESSAGE)],
          base: 2,
        }),
      },
      {
        name: "huge floors, then appends",
        enters: ["huge floor"],
        build: (generated: OpsHistory): OpsHistory => ({
          ...withOps(generated, op("append"), op("restart"), op("append")),
          floor: floorNamed(generated.floor % 2 === 0 ? "2^53" : "1e300"),
        }),
      },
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
          chat: [...generated.chat.slice(0, MAX_CHAT - 1), line(MESSAGE)],
          base: 2,
        }),
      },
      {
        name: "a stale sequence after a restart",
        enters: ["stale explicit sequence"],
        build: (generated: OpsHistory): OpsHistory =>
          withOps(generated, op("append"), op("restart"), op("append", 1, "stale")),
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
    ],
  },
  resolve: resolveOps,
  reached: opsReached,
  model: opsModel,
  driver: (plan, observe) => driveOps(plan, observe, false),
  check: (plan, observations, model) => {
    let held = model.held;
    for (const [index, op] of plan.ops.entries()) {
      if (op.kind !== "append") continue;
      const checkpoint = `op ${index}: append`;
      const record = recordAt(observations, index);
      if (!record)
        return violation(checkpoint, "the driver recorded no append", "sequences are fresh");
      if ("threw" in record.outcome)
        return violation(checkpoint, `the append threw ${record.outcome.threw}`, "no brick");
      if ("hung" in record.outcome) return violation(checkpoint, record.outcome.hung, "no brick");
      if (refused(op.sequence)) {
        if ("ok" in record.outcome)
          return violation(
            checkpoint,
            `an append with a ${op.sequence} sequence (${record.sent}) was accepted`,
            "sequences are fresh"
          );
        if (record.filesChanged)
          return violation(
            checkpoint,
            "a refused append changed the history files",
            "sequences are fresh"
          );
        continue;
      }
      // An append the round trip owes but production refused judges no sequence here.
      if ("err" in record.outcome || typeof record.assigned !== "number") continue;
      if (!Number.isSafeInteger(record.assigned) || record.assigned <= held)
        return violation(
          checkpoint,
          `the append took sequence ${record.assigned}, but ${held} was held`,
          "sequences are fresh",
          { actual: record.assigned, expected: `a safe integer above ${held}` }
        );
      held = record.assigned;
    }
    return pass;
  },
  calibrations: [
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
      "For every file content of the grammar and every sequence of appends and restarts, none of the reads (getHistoryFromLatestBoundary, getHistoryWindowFromLatestBoundary, iterateFullHistory, getLastMessages) throws or returns Err, no append throws, and no append of a valid message returns Err.",
    authority: `${AGENTS} The only Err an append may return is the refusal of a sequence below the next one or an unsafe one (the "sequences are fresh" law).`,
    limits: "No lock contention and no file system failure.",
  },
  histories: {
    arbitrary: opsHistory,
    runs: 10,
    fixedSeeds: [1],
    bases: 1,
    states: ["garbage-only file"],
    measured: OPS_MEASURED.filter((state) => state !== "garbage-only file"),
    constructed: [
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
  driver: (plan, observe) => driveOps(plan, observe, true),
  check: (plan, observations) => {
    for (const observation of observations) {
      const outcome =
        (observation.value as { outcome?: Outcome<null> }).outcome ??
        (observation.value as Outcome<unknown>);
      if ("threw" in outcome)
        return violation(observation.checkpoint, `the call threw ${outcome.threw}`, "no brick");
      if ("hung" in outcome) return violation(observation.checkpoint, outcome.hung, "no brick");
      const index = /^op (\d+): append$/.exec(observation.checkpoint)?.[1];
      const op = index === undefined ? undefined : plan.ops[Number(index)];
      const mayRefuse = op?.kind === "append" && refused(op.sequence);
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
