/**
 * The grammars, plans, model, drivers and checks of `bashOutputLimits.oracle.ts`: everything but
 * its `oracleProperty` calls, so a probe can sample histories and judge them without registering
 * tests. The oracle file states the laws; the prose here says why each part predicts them.
 */

import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";
import { differs, pass, violation, type Verdict } from "@tanstack/oracles";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { ExecOptions, ExecStream } from "@/node/runtime/Runtime";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createBashTool } from "@/node/services/tools/bash";
import { formatBashOutputReport } from "@/node/services/tools/bashTaskReport";
import { sanitizeUnknownForProviderOutput } from "@/common/utils/providerOutputSanitization";
import { BashToolResultSchema } from "@/common/utils/tools/toolDefinitions";
import type { ToolConfiguration } from "@/common/utils/tools/tools";

export const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
export const DESCRIPTION =
  'toolDefinitions.ts, the bash description ("Output over 300 lines, 1024 bytes per line, or 16384 bytes total FAILS with no partial output")';

// The documented limits (toolLimits.ts), restated: the model shares no constant with production.
export const MAX_LINES = 300;
export const MAX_LINE_BYTES = 1024;
export const MAX_DISPLAY_BYTES = 16384;
export const MAX_FILE_BYTES = 102400;
export const PAGE_BYTES = 16384;
/** The status a shell gets from SIGPIPE: 128 + 13. */
export const SIGPIPE_STATUS = 141;
/**
 * How much an endless command writes at most: ten times the file limit. A tool that stops reading
 * at a hard limit closes its streams long before; one that reads on lets the command reach this
 * ceiling, and the command then exits and marks itself not stopped.
 */
export const ENDLESS_CEILING = 10 * MAX_FILE_BYTES;
/** The block an endless command writes past its plan: a pipe's 64 KiB, or one line if longer. */
export const ENDLESS_BLOCK_BYTES = 65536;
/**
 * The chunks the tool may get the command to write past the chunk that ends the stop line: the
 * next one when that line ends in a CR (a CRLF may follow), and one its stream reader buffers.
 */
export const CHUNKS_PAST_THE_STOP = 2;

/** The trace a check reads. */
export type Observations = readonly { checkpoint: string; value: unknown }[];

// ---------------------------------------------------------------------------------------------
// Bytes: the pieces lines are built from, and what the model makes of them.
// ---------------------------------------------------------------------------------------------

export type Bytes = readonly number[];
export const ascii = (text: string): Bytes => Array.from(text, (char) => char.charCodeAt(0));

/**
 * The byte pieces a line is built from. Each one is a case the safe text must get right: plain
 * and multi-byte text, a tab, SGR color (which goes), a CSI that is not SGR and an SGR cut short
 * (whose ESC shows as an escape), NUL and other controls, U+FFFD written as UTF-8, bytes outside
 * UTF-8 (a lone 0xFF, a Latin-1 é, a truncated emoji), C1 controls (which the sanitizer counts),
 * backticks and a space (for the task report's fence and trim). The first and last C1 control and
 * the no-break space just past them pin the C1 range at both ends.
 */
export const PIECES: readonly Bytes[] = [
  ascii("word "),
  ascii("x".repeat(60)),
  [0xc3, 0xa9], // é
  [0xf0, 0x9f, 0x98, 0x80], // 😀
  [0xe4, 0xb8, 0xad], // 中
  ascii("\t"),
  ascii("\x1b[1;32m"),
  ascii("\x1b[0m"),
  ascii("\x1b[K"),
  ascii("\x1b[31"),
  [0x00],
  [0x07],
  [0x7f],
  [0xef, 0xbf, 0xbd], // U+FFFD
  [0xff],
  [0xe9],
  [0xf0, 0x9f],
  [0xc2, 0x85], // U+0085, a C1 control
  ascii("```"),
  ascii("`"),
  ascii(" "),
  [0xc2, 0x80], // U+0080, the first C1 control
  [0xc2, 0x9f], // U+009F, the last C1 control
  [0xc2, 0xa0], // U+00A0, a no-break space: past the C1 range, so it stays
];
export const PIECE = {
  word: 0,
  run: 1,
  eAcute: 2,
  emoji: 3,
  cjk: 4,
  tab: 5,
  sgr: 6,
  sgrReset: 7,
  csi: 8,
  cutSgr: 9,
  nul: 10,
  bel: 11,
  del: 12,
  replacement: 13,
  ff: 14,
  latin1: 15,
  cutEmoji: 16,
  c1: 17,
  fence: 18,
  backtick: 19,
  space: 20,
  c1First: 21,
  c1Last: 22,
  noBreakSpace: 23,
} as const;

/** How a written line ends: LF, CRLF, a lone CR, or not at all (the next line continues it). */
export const END_BYTES: readonly Bytes[] = [[0x0a], [0x0d, 0x0a], [0x0d], []];
export const END = { lf: 0, crlf: 1, cr: 2, none: 3 } as const;

/**
 * Unicode 15 Table 3-7, the well-formed UTF-8 byte sequences: a lead byte range, then the range of
 * each continuation byte. A byte that starts none of them, or a sequence cut short, is a byte
 * outside UTF-8.
 */
export const WELL_FORMED: readonly (readonly (readonly [number, number])[])[] = [
  [[0x00, 0x7f]],
  [
    [0xc2, 0xdf],
    [0x80, 0xbf],
  ],
  [
    [0xe0, 0xe0],
    [0xa0, 0xbf],
    [0x80, 0xbf],
  ],
  [
    [0xe1, 0xec],
    [0x80, 0xbf],
    [0x80, 0xbf],
  ],
  [
    [0xed, 0xed],
    [0x80, 0x9f],
    [0x80, 0xbf],
  ],
  [
    [0xee, 0xef],
    [0x80, 0xbf],
    [0x80, 0xbf],
  ],
  [
    [0xf0, 0xf0],
    [0x90, 0xbf],
    [0x80, 0xbf],
    [0x80, 0xbf],
  ],
  [
    [0xf1, 0xf3],
    [0x80, 0xbf],
    [0x80, 0xbf],
    [0x80, 0xbf],
  ],
  [
    [0xf4, 0xf4],
    [0x80, 0x8f],
    [0x80, 0xbf],
    [0x80, 0xbf],
  ],
];

/** One unit of a line: a well-formed character with its bytes, or one byte outside UTF-8. */
export type Unit = { char: string; bytes: Bytes } | { invalid: number };

/** The length of the well-formed sequence at `at`, or 0 when its first byte starts none. */
export function wellFormedLength(bytes: Bytes, at: number): number {
  const form = WELL_FORMED.find((ranges) =>
    ranges.every(([low, high], offset) => {
      const byte = bytes[at + offset];
      return byte !== undefined && byte >= low && byte <= high;
    })
  );
  return form?.length ?? 0;
}

export function unitsOf(bytes: Bytes): Unit[] {
  const units: Unit[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = wellFormedLength(bytes, at);
    if (length === 0) {
      units.push({ invalid: bytes[at] });
      at += 1;
      continue;
    }
    const sequence = bytes.slice(at, at + length);
    // The code point: the lead byte's payload bits, then six bits from each continuation byte.
    const leadBits = [0x7f, 0x1f, 0x0f, 0x07][length - 1];
    const codePoint = sequence
      .slice(1)
      .reduce((value, byte) => value * 64 + (byte & 0x3f), sequence[0] & leadBits);
    units.push({ char: String.fromCodePoint(codePoint), bytes: sequence });
    at += length;
  }
  return units;
}

/** Characters the provider sanitizer counts against a string: C0 but tab, LF and CR, DEL, C1, U+FFFD. */
export function isUnsafe(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code < 0x20 && char !== "\t" && char !== "\n" && char !== "\r") ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xfffd
  );
}

export const escapeBytes = (bytes: Bytes): string =>
  bytes.map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");

/** Where the ANSI SGR sequence (ESC [ digits, ";" and ":" ... m) that starts at `at` ends, or -1. */
export function sgrEnd(units: readonly Unit[], at: number): number {
  const charAt = (index: number) => {
    const unit = units[index];
    return unit !== undefined && "char" in unit ? unit.char : undefined;
  };
  if (charAt(at) !== "\x1b" || charAt(at + 1) !== "[") return -1;
  for (let index = at + 2; index < units.length; index++) {
    const char = charAt(index);
    if (char === "m") return index;
    if (char === undefined || !/^[0-9;:]$/.test(char)) return -1;
  }
  return -1;
}

/**
 * A line's safe text (decision DQ4 B): character by character, an SGR sequence goes, and every
 * unsafe character and byte outside UTF-8 shows as the `\xHH` escapes of its bytes.
 */
export function safeText(bytes: Bytes): string {
  const units = unitsOf(bytes);
  let text = "";
  for (let index = 0; index < units.length; index++) {
    const end = sgrEnd(units, index);
    if (end >= 0) {
      index = end;
      continue;
    }
    const unit = units[index];
    if ("invalid" in unit) text += escapeBytes([unit.invalid]);
    else text += isUnsafe(unit.char) ? escapeBytes(unit.bytes) : unit.char;
  }
  return text;
}

// ---------------------------------------------------------------------------------------------
// Foreground histories: writes of repeated lines on stdout or stderr, in chunks.
// ---------------------------------------------------------------------------------------------

export type Stream = 0 | 1;

/**
 * A run of one line (pieces after "x" padding up to `size` bytes), `repeat` times. Each run is a
 * write of its own, unless it joins the write before it on the same stream: then one chunk can
 * hold the end of one line and different lines after it.
 */
export interface Segment {
  pieces: number[];
  size: number;
  end: number;
  repeat: number;
  stream: number;
  joins: boolean;
}
export interface ForegroundHistory {
  segments: Segment[];
  status: number;
  chunk: number;
  /** The command writes its last segment's line until its streams close (as `yes` does). */
  endless: boolean;
}

/** The chunk sizes the scripted runtime hands writes over in, a pipe's 64 KiB included. */
export const CHUNK_SIZES = [1, 2, 3, 7, 64, 1000, 4096, 65536];
/** Chunks per write at most, so a small chunk size over a large write stays fast. */
export const MAX_CHUNKS_PER_WRITE = 400;
export const STATUSES = [0, 1, 7];
/** The most bytes a plan writes: twice the file limit. */
export const MAX_PLAN_BYTES = 2 * MAX_FILE_BYTES;

export const pieceArb = fc.nat({ max: PIECES.length - 1 });
export const segmentArb: fc.Arbitrary<Segment> = fc.record({
  pieces: fc.array(pieceArb, { maxLength: 6 }),
  // A line's padded size: often the per-line edges, else a short line.
  size: fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: 0, max: 80 }) },
    { weight: 1, arbitrary: fc.constantFrom(1023, 1024, 1025, 5000) }
  ),
  end: fc.nat({ max: END_BYTES.length - 1 }),
  // A write's line count: often a few lines, else the line-count edges and the file limit's reach.
  repeat: fc.oneof(
    { weight: 5, arbitrary: fc.integer({ min: 1, max: 4 }) },
    { weight: 2, arbitrary: fc.constantFrom(150, 299, 300, 301, 600) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 2400 }) }
  ),
  stream: fc.nat({ max: 1 }),
  joins: fc.boolean(),
});
export const MAX_SEGMENTS = 4;
export const foregroundArb: fc.Arbitrary<ForegroundHistory> = fc.record({
  segments: fc.array(segmentArb, { minLength: 1, maxLength: MAX_SEGMENTS }),
  status: fc.constantFrom(...STATUSES),
  chunk: fc.nat({ max: CHUNK_SIZES.length - 1 }),
  endless: fc.oneof(
    { weight: 5, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) }
  ),
});

/** A write as the command makes it: its stream and its bytes. */
export interface Write {
  stream: Stream;
  bytes: Bytes;
}
export interface ForegroundPlan {
  writes: Write[];
  status: number;
  chunk: number;
  /** The line an endless command keeps writing past its writes, or null for a command that ends. */
  endlessLine: Bytes | null;
}

/** A line's bytes: "x" padding up to `size` bytes, then the pieces, then the line end. */
export function lineBytes(segment: Segment, end: number): number[] {
  const body = segment.pieces.flatMap((piece) => [...PIECES[piece]]);
  const pad = Math.max(0, segment.size - body.length);
  return [...ascii("x".repeat(pad)), ...body, ...END_BYTES[end]];
}

/**
 * The writes of a history. Legality: a line left open when the other stream writes and this
 * stream writes again later (no line end, or a CR that a later LF could join) has no promised
 * order against the other stream's lines, so such a write's last line ends with LF instead. An
 * endless command's last write fills the plan, and the command writes that line on past it (an
 * empty line written forever writes nothing, so that command is not endless). A run that joins
 * the write before it on the same stream extends that write; the stream's bytes stay the same,
 * only the chunks change.
 */
export function resolveForeground(history: ForegroundHistory): ForegroundPlan {
  let planned = 0;
  const last = history.segments.length - 1;
  const endlessLine = history.endless
    ? lineBytes(history.segments[last], history.segments[last].end)
    : [];
  const runs = history.segments.map((segment, index): Write => {
    const stream = segment.stream as Stream;
    const next = history.segments[index + 1];
    const resumesLater =
      next !== undefined &&
      next.stream !== stream &&
      history.segments.slice(index + 2).some((later) => later.stream === stream);
    const closedEnd = resumesLater && (segment.end === END.cr || segment.end === END.none);
    const line = lineBytes(segment, segment.end);
    // Past twice the file limit nothing more is read, so a write stops there.
    const repeat = endlessLine.length > 0 && index === last ? Infinity : segment.repeat;
    const copies = Math.max(
      1,
      Math.min(repeat, Math.floor((MAX_PLAN_BYTES - planned) / Math.max(line.length, 1)))
    );
    const bytes: number[] = [];
    for (let copy = 0; copy < copies; copy++) {
      bytes.push(...(closedEnd && copy === copies - 1 ? lineBytes(segment, END.lf) : line));
    }
    planned += bytes.length;
    return { stream, bytes };
  });
  const writes: Write[] = [];
  runs.forEach((run, index) => {
    const before = writes.at(-1);
    if (history.segments[index].joins && before?.stream === run.stream) {
      writes[writes.length - 1] = { stream: run.stream, bytes: [...before.bytes, ...run.bytes] };
    } else {
      writes.push(run);
    }
  });
  return {
    writes,
    status: history.status,
    chunk: history.chunk,
    endlessLine: endlessLine.length > 0 ? endlessLine : null,
  };
}

/** One line of the output: its content bytes, the bytes of its line end, and its stream. */
export interface OutputLine {
  bytes: Bytes;
  ending: number;
  stream: Stream;
  /** The write that holds the line's last byte, which orders it against the other stream. */
  write: number;
  /** Where in that write the line's last byte (its line end's, when it has one) is. */
  lastByte: number;
}

/**
 * Each stream's lines in the order the tool reads them (decision DQ2 A: LF, CRLF and a lone CR
 * each end a line), merged in write order: streams switch only after the tool read the previous
 * write, so a line comes before every line of a later write.
 */
export function outputLines(plan: ForegroundPlan): OutputLine[] {
  const lines: OutputLine[] = [];
  for (const stream of [0, 1] as const) {
    const bytes: number[] = [];
    const writeOf: number[] = [];
    const offsetOf: number[] = [];
    plan.writes.forEach((write, index) => {
      if (write.stream !== stream) return;
      write.bytes.forEach((byte, offset) => {
        bytes.push(byte);
        writeOf.push(index);
        offsetOf.push(offset);
      });
    });
    let start = 0;
    for (let at = 0; at < bytes.length; at++) {
      if (bytes[at] !== 0x0a && bytes[at] !== 0x0d) continue;
      const ending = bytes[at] === 0x0d && bytes[at + 1] === 0x0a ? 2 : 1;
      const last = at + ending - 1;
      lines.push({
        bytes: bytes.slice(start, at),
        ending,
        stream,
        write: writeOf[last],
        lastByte: offsetOf[last],
      });
      at = last;
      start = at + 1;
    }
    if (start < bytes.length) {
      lines.push({
        bytes: bytes.slice(start),
        ending: 0,
        stream,
        write: writeOf[bytes.length - 1],
        lastByte: offsetOf[bytes.length - 1],
      });
    }
  }
  // Stable: lines of one write keep their stream's order.
  return lines.sort((a, b) => a.write - b.write);
}

/** A limit the output passed, at the line where it passed, with the numbers its note may give. */
export interface LimitPassed {
  limit: "line count" | "display bytes" | "per-line" | "file";
  line: number;
  /** The bytes (or lines, for the line count) the note may give, inclusive. */
  low: number;
  high: number;
}
export interface Expected {
  /** Every line's safe text, in the order the tool reads them. */
  texts: string[];
  /** The plan's exit status, which the command keeps unless the tool cut it short. */
  status: number;
  /** Undefined when the output is within the limits. */
  over:
    | {
        /** The limits the note may name first: two when both pass at one line. */
        first: LimitPassed[];
        /** The hard limits reading may stop at, when one is passed. */
        stop: LimitPassed[];
        /** The lines the file holds: all of them, or those before the stop. */
        fileLines: number;
      }
    | undefined;
}

/**
 * The limits verdict (decision DQ1 A: exactly 300 lines and exactly 16384 bytes pass, bytes are
 * counted as written). A line over 1024 bytes, or one that takes the total past 102400 bytes,
 * stops reading before it is kept; the tool may stop inside such a line, so the note may give any
 * count past the limit up to the whole line's. A display limit only sends the output to the file.
 */
export function foregroundModel(plan: ForegroundPlan): Expected {
  const lines = outputLines(plan);
  const texts = lines.map((line) => safeText(line.bytes));
  const display: LimitPassed[] = [];
  let total = 0;
  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const afterLine = total + line.bytes.length + line.ending;
    const stop: LimitPassed[] = [];
    if (line.bytes.length > MAX_LINE_BYTES) {
      stop.push({
        limit: "per-line",
        line: number,
        low: MAX_LINE_BYTES + 1,
        high: line.bytes.length,
      });
    }
    if (afterLine > MAX_FILE_BYTES) {
      stop.push({ limit: "file", line: number, low: MAX_FILE_BYTES + 1, high: afterLine });
    }
    if (stop.length > 0) {
      return {
        texts,
        status: plan.status,
        over: { first: display.length > 0 ? display : stop, stop, fileLines: index },
      };
    }
    total = afterLine;
    if (display.length === 0) {
      if (total > MAX_DISPLAY_BYTES) {
        display.push({ limit: "display bytes", line: number, low: total, high: total });
      }
      if (number > MAX_LINES) {
        display.push({ limit: "line count", line: number, low: number, high: number });
      }
    }
  }
  return {
    texts,
    status: plan.status,
    over: display.length > 0 ? { first: display, stop: [], fileLines: lines.length } : undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// The scripted runtime: a LocalRuntime whose exec plays the plan's writes as a command would.
// ---------------------------------------------------------------------------------------------

export interface Chunk {
  stream: Stream;
  bytes: Uint8Array;
  /** The write the chunk belongs to (-1 past an endless command's writes), and where it starts. */
  write: number;
  start: number;
}

/** The size of a write's chunks: the plan's, or larger so the write has at most 400 chunks. */
function chunkSize(plan: ForegroundPlan, write: Write): number {
  return Math.max(CHUNK_SIZES[plan.chunk], Math.ceil(write.bytes.length / MAX_CHUNKS_PER_WRITE));
}

/** Every chunk the command can write: its writes', then an endless command's tail to its ceiling. */
export function chunksOf(plan: ForegroundPlan): Chunk[] {
  const chunks = plan.writes.flatMap((write, index) => {
    const size = chunkSize(plan, write);
    const own: Chunk[] = [];
    for (let at = 0; at < write.bytes.length; at += size) {
      own.push({
        stream: write.stream,
        bytes: Uint8Array.from(write.bytes.slice(at, at + size)),
        write: index,
        start: at,
      });
    }
    return own;
  });
  if (plan.endlessLine === null) return chunks;
  const line = plan.endlessLine;
  const block = Uint8Array.from(
    Array.from({ length: Math.ceil(ENDLESS_BLOCK_BYTES / line.length) }, () => line).flat()
  );
  const stream = plan.writes[plan.writes.length - 1].stream;
  let total = chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
  while (total < ENDLESS_CEILING) {
    chunks.push({ stream, bytes: block, write: -1, start: 0 });
    total += block.length;
  }
  return chunks;
}

/**
 * The most bytes the command may get written when the tool stops reading at the line after the
 * file's last one: through the chunk that ends that line and CHUNKS_PAST_THE_STOP more.
 */
export function bytesThroughTheStop(plan: ForegroundPlan, fileLines: number): number {
  const line = outputLines(plan)[fileLines];
  const chunks = chunksOf(plan);
  const ending = chunks.findIndex(
    (chunk) =>
      chunk.write === line.write &&
      line.lastByte >= chunk.start &&
      line.lastByte < chunk.start + chunk.bytes.length
  );
  return chunks
    .slice(0, ending + 1 + CHUNKS_PAST_THE_STOP)
    .reduce((sum, chunk) => sum + chunk.bytes.length, 0);
}

/**
 * The command, played over two pull streams. A stream takes the next chunk only when it is that
 * stream's turn. The turn passes to the other stream a macrotask after the current stream asked
 * for more or closed, by which time the tool has handled every chunk it read; a stream closes as
 * soon as the command has nothing more to write to it. When the tool cancels the streams before
 * the command wrote everything, the command dies as a shell builtin does when its write hits a
 * closed pipe: status 141, nothing more written. Otherwise it exits with the plan's status once it
 * has written everything; an endless command that gets there reached its ceiling, so the tool
 * never stopped reading it. The command keeps its own record of that, not a timing.
 */
export class ScriptedCommand {
  status: number | undefined;
  /** The command's own record: a write hit a closed pipe, the bytes it got written, its ceiling. */
  readonly record = { brokenPipe: false, bytesWritten: 0, notStopped: false };
  readonly exit: Promise<number>;
  private resolveExit!: (code: number) => void;
  private readonly queue: Chunk[];
  private turn: Stream;
  private switching = false;
  private readonly controllers: (ReadableStreamDefaultController<Uint8Array> | undefined)[] = [
    undefined,
    undefined,
  ];
  private readonly waiting = [false, false];
  private readonly closed = [false, false];

  constructor(
    chunks: readonly Chunk[],
    private readonly planned: number,
    private readonly endless: boolean
  ) {
    this.queue = [...chunks];
    this.turn = chunks[0]?.stream ?? 0;
    this.exit = new Promise((resolve) => (this.resolveExit = resolve));
  }

  streams(): ExecStream {
    const stdout = this.readable(0);
    const stderr = this.readable(1);
    if (this.queue.length === 0) this.finish(this.planned);
    return {
      stdout,
      stderr,
      stdin: new WritableStream<Uint8Array>(),
      exitCode: this.exit,
      duration: this.exit.then(() => 0),
    };
  }

  private readable(stream: Stream): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controllers[stream] = controller;
          if (!this.queue.some((chunk) => chunk.stream === stream)) this.close(stream);
        },
        pull: () => {
          this.waiting[stream] = true;
          this.pump();
        },
        cancel: () => {
          if (this.queue.length === 0) return;
          this.record.brokenPipe = true;
          this.finish(SIGPIPE_STATUS);
        },
      },
      { highWaterMark: 0 }
    );
  }

  private pump(): void {
    const head = this.queue[0];
    if (head === undefined) return;
    if (head.stream === this.turn) {
      if (this.waiting[head.stream]) this.take();
      return;
    }
    if (this.switching || !(this.waiting[this.turn] || this.closed[this.turn])) return;
    this.switching = true;
    setImmediate(() => {
      this.switching = false;
      this.turn = head.stream;
      this.pump();
    });
  }

  private take(): void {
    const chunk = this.queue.shift();
    if (chunk === undefined) return;
    this.waiting[chunk.stream] = false;
    this.controllers[chunk.stream]?.enqueue(chunk.bytes);
    this.record.bytesWritten += chunk.bytes.length;
    if (!this.queue.some((next) => next.stream === chunk.stream)) this.close(chunk.stream);
    if (this.queue.length > 0) {
      this.pump();
      return;
    }
    this.record.notStopped = this.endless;
    this.finish(this.planned);
  }

  private close(stream: Stream): void {
    if (this.closed[stream]) return;
    this.closed[stream] = true;
    try {
      this.controllers[stream]?.close();
    } catch {
      // The tool cancelled this stream already.
    }
  }

  private finish(code: number): void {
    if (this.status !== undefined) return;
    this.status = code;
    this.queue.length = 0;
    this.close(0);
    this.close(1);
    this.resolveExit(code);
  }
}

/** A LocalRuntime whose exec of the tool's script plays a ScriptedCommand; files stay in memory. */
export class ScriptedRuntime extends LocalRuntime {
  command: ScriptedCommand | undefined;
  readonly files = new Map<string, Uint8Array>();
  next: { chunks: Chunk[]; status: number; endless: boolean } = {
    chunks: [],
    status: 0,
    endless: false,
  };

  override exec(command: string, options: ExecOptions): Promise<ExecStream> {
    // The tool runs every script as `exec </dev/null` and the script; anything else is not ours.
    if (!command.startsWith("exec </dev/null")) return super.exec(command, options);
    this.command = new ScriptedCommand(this.next.chunks, this.next.status, this.next.endless);
    return Promise.resolve(this.command.streams());
  }

  override writeFile(filePath: string): WritableStream<Uint8Array> {
    const parts: Uint8Array[] = [];
    return new WritableStream<Uint8Array>({
      write: (part) => {
        parts.push(part);
      },
      close: () => {
        this.files.set(filePath, Buffer.concat(parts));
      },
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The foreground driver: the real tool on the scripted runtime.
// ---------------------------------------------------------------------------------------------

/** Where the tool writes overflow files; the scripted runtime keeps them in memory. */
export const OVERFLOW_DIR = "/oracle-bash-overflow";
export const decoder = new TextDecoder();

/** The driver's record of one call: its result, or the error it threw. */
export type Outcome<T> = { returned: T } | { threw: string };
export const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

export type ResultView = Record<string, unknown>;

/**
 * The result as data that two runs share: the wall time becomes 0 (the schema still sees a
 * number), and the overflow file's path, whose name is random, becomes `<file>` where the note
 * names it.
 */
export function stableResult(
  result: ResultView,
  files: ReadonlyMap<string, Uint8Array>
): {
  result: ResultView;
  file: string | null;
} {
  const stable: ResultView = { ...result };
  if (typeof stable.wall_duration_ms === "number") stable.wall_duration_ms = 0;
  const note = stable.note;
  if (typeof note !== "string") return { result: stable, file: null };
  const named = [...files.keys()].find((filePath) => note.includes(filePath));
  if (named === undefined) return { result: stable, file: null };
  stable.note = note.replaceAll(named, "<file>");
  return { result: stable, file: decoder.decode(files.get(named)) };
}

/** A later call's output, over the line count, that the driver runs after an overflow. */
export const LATER_OVERFLOW: ForegroundPlan = {
  writes: [{ stream: 0, bytes: ascii("later\n".repeat(MAX_LINES + 1)) }],
  status: 0,
  chunk: CHUNK_SIZES.indexOf(4096),
  endlessLine: null,
};

export async function driveForeground(
  plan: ForegroundPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const runtime = new ScriptedRuntime(os.tmpdir());
  runtime.next = {
    chunks: chunksOf(plan),
    status: plan.status,
    endless: plan.endlessLine !== null,
  };
  const config: ToolConfiguration = {
    cwd: os.tmpdir(),
    runtime,
    runtimeTempDir: OVERFLOW_DIR,
    sessionLocks: nodeSessionLocks,
    workspaceId: "oracle-bash-output-limits",
    // Trusted: no git automation probe, which a scripted command has no use for.
    trusted: true,
  };
  const tool = createBashTool(config);
  const call = async (): Promise<unknown> =>
    (await tool.execute?.(
      { script: "emit", run_in_background: false, display_name: "emit", timeout_secs: 60 },
      { toolCallId: "oracle-call", messages: [], context: undefined }
    )) as unknown;
  let result: unknown;
  try {
    result = await call();
  } catch (error) {
    observe("result", { threw: describeError(error) });
    return;
  }
  if (typeof result !== "object" || result === null) {
    observe("result", { threw: `execute resolved to ${String(result)}` });
    return;
  }
  const command = runtime.command;
  // The note's file must keep this output while the stream lasts: another call of the same
  // stream that overflows too must not write over it.
  if ("note" in result) {
    runtime.next = { chunks: chunksOf(LATER_OVERFLOW), status: 0, endless: false };
    await call();
  }
  const stable = stableResult(result as ResultView, runtime.files);
  observe("result", { returned: stable.result });
  observe("file", stable.file);
  observe("command", command?.status ?? null);
  observe("writer", command?.record ?? null);
  // What the provider gets: the sanitizer runs on every tool result before a request.
  observe("provider", (sanitizeUnknownForProviderOutput(result) as ResultView).output);
}

export function observedAt(
  observations: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string
): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

/** The result, or the verdict when the call threw ("no throw, a valid result" decides that). */
export function resultOf(
  observations: readonly { checkpoint: string; value: unknown }[],
  law: string
): { result: ResultView } | { verdict: Verdict } {
  const outcome = observedAt(observations, "result") as Outcome<ResultView> | undefined;
  if (outcome === undefined)
    return { verdict: violation("result", "the driver recorded no result", law) };
  if ("threw" in outcome) {
    return { verdict: violation("result", `execute threw ${outcome.threw}`, NO_THROW) };
  }
  return { result: outcome.returned };
}

// ---------------------------------------------------------------------------------------------
// Reading the overflow note: the claims it makes, by the limit names the tool uses.
// ---------------------------------------------------------------------------------------------

export interface NamedLimit {
  limit: LimitPassed["limit"];
  line: number;
  value: number;
}

/** The limit a reason names, with its line and its count. */
export function readReason(reason: string): NamedLimit | undefined {
  const perLine = /Line (\d+) exceeded per-line limit: (\d+) bytes > 1024 bytes/.exec(reason);
  if (perLine) return { limit: "per-line", line: Number(perLine[1]), value: Number(perLine[2]) };
  const file = /exceed file preservation limit: (\d+) bytes > 102400 bytes \(at line (\d+)\)/.exec(
    reason
  );
  if (file) return { limit: "file", line: Number(file[2]), value: Number(file[1]) };
  const bytes = /exceeded display limit: (\d+) bytes > 16384 bytes \(at line (\d+)\)/.exec(reason);
  if (bytes) return { limit: "display bytes", line: Number(bytes[2]), value: Number(bytes[1]) };
  const lines = /Line count exceeded display limit: (\d+) lines/.exec(reason);
  if (lines) return { limit: "line count", line: Number(lines[1]), value: Number(lines[1]) };
  return undefined;
}

export const allows = (allowed: readonly LimitPassed[], named: NamedLimit | undefined): boolean =>
  named !== undefined &&
  allowed.some(
    (limit) =>
      limit.limit === named.limit &&
      limit.line === named.line &&
      named.value >= limit.low &&
      named.value <= limit.high
  );

export interface NoteClaims {
  reason: string | undefined;
  full: { lines: number; file: string } | undefined;
  stopped: { line: number; reason: string } | undefined;
  firstLines: { lines: number; file: string } | undefined;
}

export function readNote(note: string): NoteClaims {
  const lines = note.split("\n");
  const find = (pattern: RegExp) =>
    lines.map((line) => pattern.exec(line)).find((match) => match !== null) ?? undefined;
  const full = find(/^Full output \((\d+) lines\) saved to (.+)$/);
  const stopped = find(/^Output stopped at line (\d+) \((.+)\)/);
  const firstLines = find(/^The first (\d+) lines are saved to (.+)$/);
  return {
    reason: /^\[OUTPUT OVERFLOW - (.+)\]$/.exec(lines[0] ?? "")?.[1],
    full: full ? { lines: Number(full[1]), file: full[2] } : undefined,
    stopped: stopped ? { line: Number(stopped[1]), reason: stopped[2] } : undefined,
    firstLines: firstLines ? { lines: Number(firstLines[1]), file: firstLines[2] } : undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// Foreground reach: the states the laws need, read off the plan.
// ---------------------------------------------------------------------------------------------

/** True when some chunk ends with a CR whose LF opens the next chunk of the same write. */
export function splitsCrlf(plan: ForegroundPlan): boolean {
  return plan.writes.some((write) => {
    const size = chunkSize(plan, write);
    for (let at = size; at < write.bytes.length; at += size) {
      if (write.bytes[at - 1] === 0x0d && write.bytes[at] === 0x0a) return true;
    }
    return false;
  });
}

/**
 * True when the line reading stops at lies in one chunk, and that chunk also ends a later line
 * that passes no hard limit: the tool reads that line in the same chunk, and it must not undo the
 * stop.
 */
export function keepableLineAfterTheStop(plan: ForegroundPlan, fileLines: number): boolean {
  const lines = outputLines(plan);
  const stop = lines[fileLines];
  const size = chunkSize(plan, plan.writes[stop.write]);
  const chunkStart = Math.floor(stop.lastByte / size) * size;
  if (stop.lastByte + 1 - stop.ending - stop.bytes.length < chunkStart) return false;
  const kept = lines
    .slice(0, fileLines)
    .reduce((sum, line) => sum + line.bytes.length + line.ending, 0);
  return lines
    .slice(fileLines + 1)
    .some(
      (line) =>
        line.write === stop.write &&
        line.lastByte < chunkStart + size &&
        line.bytes.length <= MAX_LINE_BYTES &&
        kept + line.bytes.length + line.ending <= MAX_FILE_BYTES
    );
}

export function foregroundReached(plan: ForegroundPlan, expected: Expected): string[] {
  const lines = outputLines(plan);
  const total = lines.reduce((sum, line) => sum + line.bytes.length + line.ending, 0);
  const states: string[] = [];
  const bytes = plan.writes.flatMap((write) => write.bytes);
  if (expected.over === undefined) {
    states.push("within the limits");
    if (lines.length === MAX_LINES) states.push("exactly 300 lines");
    if (total === MAX_DISPLAY_BYTES) states.push("exactly 16384 bytes");
  } else if (expected.over.stop.length === 0) {
    states.push("over a display limit");
  } else {
    if (expected.over.stop.some((limit) => limit.limit === "per-line"))
      states.push("a hard stop at a long line");
    if (expected.over.stop.some((limit) => limit.limit === "file"))
      states.push("a hard stop at the file limit");
    if (
      expected.over.first[0].limit !== expected.over.stop[0].limit ||
      expected.over.first[0].line !== expected.over.stop[0].line
    ) {
      states.push("a display limit before a hard stop");
    }
    if (keepableLineAfterTheStop(plan, expected.over.fileLines)) {
      states.push("a hard stop with a keepable line after it in its chunk");
    }
  }
  if (lines.some((line) => line.ending === 2)) states.push("a CRLF line end");
  if (splitsCrlf(plan)) states.push("a CRLF across chunks");
  if (bytes.some((byte, at) => byte === 0x0d && bytes[at + 1] !== 0x0a)) states.push("a lone CR");
  if (
    lines.some((line) =>
      unitsOf(line.bytes).some(
        (unit) => "invalid" in unit || isUnsafe(unit.char) || unit.char === "\x1b"
      )
    )
  ) {
    states.push("unsafe text");
  }
  if (plan.status !== 0)
    states.push(
      expected.over === undefined ? "a failing command" : "a failing command over a limit"
    );
  const streams = new Set(
    plan.writes.filter((write) => write.bytes.length > 0).map((write) => write.stream)
  );
  if (streams.size === 2) states.push("both streams");
  else if (streams.has(1)) states.push("stderr only");
  if (plan.endlessLine !== null) states.push("an endless command");
  return states;
}

export const FOREGROUND_STATES = [
  "within the limits",
  "exactly 300 lines",
  "exactly 16384 bytes",
  "over a display limit",
  "a hard stop at a long line",
  "a hard stop at the file limit",
  "a display limit before a hard stop",
  "a hard stop with a keepable line after it in its chunk",
  "a CRLF line end",
  "a CRLF across chunks",
  "a lone CR",
  "unsafe text",
  "a failing command",
  "a failing command over a limit",
  "both streams",
  "stderr only",
  "an endless command",
];

// ---------------------------------------------------------------------------------------------
// Foreground laws: one grammar, plan, model and driver; each law its own check.
// ---------------------------------------------------------------------------------------------

export const WITHIN = "within the limits, the model sees all of it";
export const OVER = "over a limit, no partial output, and the note tells the truth";
export const STATUS = "the status is the command's";
export const NO_THROW = "no throw, a valid result";

export const segment = (
  pieces: number[],
  size: number,
  end: number,
  repeat: number,
  stream = 0,
  joins = false
): Segment => ({ pieces, size, end, repeat, stream, joins });
export const CHUNK_OF_64 = CHUNK_SIZES.indexOf(64);

/** A constructed foreground history: the base's status and chunk size, unless it names its own. */
export const built =
  (
    segments: Segment[],
    overrides: Partial<Omit<ForegroundHistory, "segments">> = {}
  ): ((base: ForegroundHistory) => ForegroundHistory) =>
  (base) => ({
    segments,
    status: overrides.status ?? base.status,
    chunk: overrides.chunk ?? base.chunk,
    endless: overrides.endless ?? false,
  });

export const WITHIN_HISTORIES = [
  {
    name: "exactly 300 lines",
    enters: ["within the limits", "exactly 300 lines"],
    build: built([segment([PIECE.word], 0, END.lf, 300)]),
  },
  {
    name: "16384 bytes with no final LF",
    enters: ["within the limits", "exactly 16384 bytes"],
    build: built([segment([], 63, END.lf, 255), segment([], 64, END.none, 1)]),
  },
  {
    name: "150 CRLF lines in 1-byte chunks",
    enters: ["within the limits", "a CRLF line end", "a CRLF across chunks"],
    build: built([segment([PIECE.word], 0, END.crlf, 150)], { chunk: 0 }),
  },
  {
    name: "300 CR progress frames",
    enters: ["within the limits", "exactly 300 lines", "a lone CR"],
    build: built([segment([PIECE.word, PIECE.emoji], 0, END.cr, 300)]),
  },
  {
    name: "every unsafe piece",
    enters: ["within the limits", "unsafe text"],
    build: built([
      segment(
        [PIECE.nul, PIECE.bel, PIECE.del, PIECE.ff, PIECE.latin1, PIECE.cutEmoji],
        0,
        END.lf,
        1
      ),
      segment(
        [PIECE.sgr, PIECE.word, PIECE.sgrReset, PIECE.csi, PIECE.cutSgr, PIECE.replacement],
        0,
        END.lf,
        1
      ),
      segment(
        [PIECE.c1, PIECE.tab, PIECE.emoji, PIECE.cjk, PIECE.eAcute, PIECE.word],
        0,
        END.lf,
        1
      ),
      segment([PIECE.c1First, PIECE.word, PIECE.c1Last, PIECE.noBreakSpace], 0, END.none, 1),
    ]),
  },
  {
    name: "colored test output with one Latin-1 byte",
    enters: ["within the limits", "unsafe text"],
    build: built([
      segment([PIECE.sgr, PIECE.word, PIECE.sgrReset], 0, END.lf, 99),
      segment([PIECE.word, PIECE.latin1], 0, END.lf, 1),
    ]),
  },
  {
    name: "both streams in turns",
    enters: ["within the limits", "both streams"],
    build: built([
      segment([PIECE.word], 0, END.lf, 2, 0),
      segment([PIECE.cjk], 0, END.cr, 2, 1),
      segment([PIECE.eAcute], 0, END.crlf, 2, 0),
      segment([PIECE.word], 0, END.none, 1, 1),
    ]),
  },
  {
    name: "a 1024-byte line that ends in an emoji, on stderr",
    enters: ["within the limits", "stderr only"],
    build: built([segment([PIECE.emoji], 1024, END.lf, 1, 1)]),
  },
];

export const OVER_HISTORIES = [
  {
    name: "16385 bytes",
    enters: ["over a display limit"],
    build: built([segment([], 63, END.lf, 255), segment([], 65, END.none, 1)]),
  },
  {
    name: "301 lines on stderr",
    enters: ["over a display limit", "stderr only"],
    build: built([segment([PIECE.word], 0, END.lf, 301, 1)]),
  },
  {
    name: "400 lines and exit 7",
    enters: ["over a display limit", "a failing command over a limit"],
    build: built([segment([PIECE.word], 0, END.lf, 400)], { status: 7 }),
  },
  {
    name: "exactly 102400 bytes",
    enters: ["over a display limit"],
    build: built([segment([], 63, END.lf, 1600)]),
  },
  {
    name: "a 1025-byte line at line 6",
    enters: ["a hard stop at a long line"],
    build: built([
      segment([PIECE.word], 0, END.lf, 5),
      segment([], 1025, END.lf, 1),
      segment([PIECE.word], 0, END.lf, 5),
    ]),
  },
  {
    name: "a 1025-byte first line with no line end",
    enters: ["a hard stop at a long line"],
    build: built([segment([], 1025, END.none, 1)]),
  },
  {
    name: "1023 bytes and an é",
    enters: ["a hard stop at a long line"],
    build: built([segment([PIECE.eAcute], 1025, END.lf, 1)]),
  },
  {
    name: "a long line and more writes, exit 7",
    enters: ["a hard stop at a long line", "a failing command over a limit"],
    build: built([segment([], 5000, END.lf, 1), segment([PIECE.word], 0, END.lf, 4)], {
      status: 7,
      chunk: CHUNK_OF_64,
    }),
  },
  {
    name: "a long line after the line count",
    enters: ["a hard stop at a long line", "a display limit before a hard stop"],
    build: built([segment([PIECE.word], 0, END.lf, 301), segment([], 5000, END.lf, 1)]),
  },
  {
    name: "150 KB of short lines",
    enters: ["a hard stop at the file limit", "a display limit before a hard stop"],
    build: built([segment([], 63, END.lf, 2400)]),
  },
  {
    name: "an endless line with no line end",
    enters: ["a hard stop at a long line", "an endless command"],
    build: built([segment([PIECE.word], 80, END.none, 1)], { endless: true }),
  },
  {
    name: "endless short lines in 64 KiB chunks, exit 7",
    enters: [
      "a hard stop at the file limit",
      "a display limit before a hard stop",
      "a failing command over a limit",
      "an endless command",
    ],
    build: built([segment([PIECE.word], 0, END.lf, 1)], {
      endless: true,
      status: 7,
      chunk: CHUNK_SIZES.indexOf(65536),
    }),
  },
  {
    name: "endless CR frames after a line on stderr",
    enters: [
      "a hard stop at the file limit",
      "a display limit before a hard stop",
      "a lone CR",
      "both streams",
      "an endless command",
    ],
    build: built([segment([PIECE.word], 0, END.lf, 1, 1), segment([PIECE.cjk], 0, END.cr, 1)], {
      endless: true,
    }),
  },
  {
    // The stop comes on stdout while the stderr reader waits: that reader must stop too, not take
    // the next write (found by a random seed in CI).
    name: "a file-limit stop on stdout while stderr waits, in 64 KiB chunks",
    enters: ["a hard stop at the file limit", "a display limit before a hard stop", "both streams"],
    build: built([segment([PIECE.run], 0, END.lf, 2149), segment([], 1023, END.lf, 65, 1)], {
      status: 0,
      chunk: CHUNK_SIZES.indexOf(65536),
    }),
  },
  {
    // The short lines come in the chunk of the long line: reading one must not undo the stop.
    name: "a long line, then short lines in its chunk",
    enters: [
      "a hard stop at a long line",
      "a hard stop with a keepable line after it in its chunk",
    ],
    build: built([segment([], 1025, END.lf, 1), segment([PIECE.word], 0, END.lf, 3, 0, true)], {
      chunk: CHUNK_SIZES.indexOf(4096),
    }),
  },
  {
    name: "a file-limit stop, then short lines in its chunk",
    enters: [
      "a hard stop at the file limit",
      "a display limit before a hard stop",
      "a hard stop with a keepable line after it in its chunk",
    ],
    build: built(
      [
        segment([], 1023, END.lf, 99),
        segment([], 1024, END.lf, 1, 0, true),
        segment([PIECE.word], 0, END.lf, 2, 0, true),
      ],
      { chunk: CHUNK_SIZES.indexOf(65536) }
    ),
  },
];

export const STATUS_HISTORIES = [
  {
    name: "exit 1 within the limits",
    enters: ["a failing command"],
    build: built([segment([PIECE.word], 0, END.lf, 3)], { status: 1 }),
  },
  ...OVER_HISTORIES.filter((history) => history.enters.includes("a failing command over a limit")),
];

export const measuredBesides = (states: readonly string[]) =>
  FOREGROUND_STATES.filter((state) => !states.includes(state));

/** A property's constructed histories: each enters the states that property declares. */
export const declaring = (
  histories: readonly {
    name: string;
    enters: string[];
    build: (base: ForegroundHistory) => ForegroundHistory;
  }[],
  states: readonly string[]
) =>
  histories.map((history) => ({
    ...history,
    enters: history.enters.filter((state) => states.includes(state)),
  }));

/** Replaces the result in a trace, for a calibration's wrong answer. */
export const withResult =
  (change: (result: ResultView) => ResultView) =>
  (trace: readonly { checkpoint: string; value: unknown }[]) =>
    trace.map((observation) =>
      observation.checkpoint === "result" && "returned" in (observation.value as object)
        ? {
            ...observation,
            value: { returned: change((observation.value as { returned: ResultView }).returned) },
          }
        : observation
    );

/** A calibration's corruption of each task report the driver recorded. */
export const withReports =
  (change: (report: string) => string) =>
  (trace: readonly { checkpoint: string; value: unknown }[]) =>
    trace.map((observation) =>
      observation.checkpoint === "reports" && "returned" in (observation.value as object)
        ? {
            ...observation,
            value: { returned: (observation.value as { returned: string[] }).returned.map(change) },
          }
        : observation
    );

// ---------------------------------------------------------------------------------------------
// Background histories: one stdout payload, read after exit or while the process still runs.
// ---------------------------------------------------------------------------------------------

export const PAGES = "background pages rebuild the output";

/** A background write: like a foreground one, padded with "x" or with "é". */
export interface BackgroundSegment {
  pieces: number[];
  size: number;
  end: number;
  repeat: number;
  pad: number;
}
export interface BackgroundHistory {
  segments: BackgroundSegment[];
  timing: number;
  tool: number;
}
export const TIMINGS = ["after exit", "while running"] as const;
export const READERS = ["task_await", "bash_output"] as const;
export interface BackgroundPlan {
  bytes: Bytes;
  timing: (typeof TIMINGS)[number];
  reader: (typeof READERS)[number];
}
/** The most bytes a background payload holds, so a history reads a bounded number of pages. */
export const MAX_BACKGROUND_BYTES = 300_000;
/** The read window (MAX_RETAINED_UNREAD_BYTES): a longer line is decided on its head. */
export const READ_WINDOW = 4 * PAGE_BYTES;

export const backgroundSegmentArb: fc.Arbitrary<BackgroundSegment> = fc.record({
  pieces: fc.array(pieceArb, { maxLength: 6 }),
  // Short lines, or lines at a page's edges, past a page with "é" across the cut, past the window.
  size: fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: 0, max: 80 }) },
    { weight: 1, arbitrary: fc.constantFrom(16383, 16384, 16385, 20001, 40000, 70000) }
  ),
  end: fc.nat({ max: END_BYTES.length - 1 }),
  repeat: fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 4 }) },
    { weight: 1, arbitrary: fc.constantFrom(150, 300, 600) }
  ),
  pad: fc.nat({ max: 1 }),
});
export const backgroundArb: fc.Arbitrary<BackgroundHistory> = fc.record({
  segments: fc.array(backgroundSegmentArb, { minLength: 1, maxLength: MAX_SEGMENTS }),
  timing: fc.nat({ max: TIMINGS.length - 1 }),
  tool: fc.nat({ max: READERS.length - 1 }),
});

export function backgroundLine(segment: BackgroundSegment): number[] {
  const body = segment.pieces.flatMap((piece) => [...PIECES[piece]]);
  const pad = Math.max(0, segment.size - body.length);
  const padding =
    segment.pad === 1
      ? [
          ...Array.from({ length: Math.floor(pad / 2) }, () => [...PIECES[PIECE.eAcute]]).flat(),
          ...ascii("x".repeat(pad % 2)),
        ]
      : ascii("x".repeat(pad));
  return [...padding, ...body, ...END_BYTES[segment.end]];
}

export function resolveBackground(history: BackgroundHistory): BackgroundPlan {
  const bytes: number[] = [];
  for (const segment of history.segments) {
    const line = backgroundLine(segment);
    const room = Math.floor((MAX_BACKGROUND_BYTES - bytes.length) / Math.max(line.length, 1));
    for (let copy = 0; copy < Math.min(segment.repeat, room); copy++) bytes.push(...line);
  }
  return { bytes, timing: TIMINGS[history.timing], reader: READERS[history.tool] };
}

/** The decoded output with its last "\n" dropped: background reads end lines at LF only. */
export function backgroundModel(plan: BackgroundPlan): string {
  return decoder.decode(Uint8Array.from(plan.bytes)).replace(/\n$/, "");
}

export interface Page {
  phase: "running" | "exited";
  output: string;
  status: string;
  exitCode: number | null;
  note: string | null;
}

export async function waitForFile(filePath: string, nonEmpty: boolean): Promise<void> {
  // A bound on the driver's own wait, so a process that never gets there fails the history.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const content = await fsPromises.readFile(filePath, "utf8").catch(() => undefined);
    if (content !== undefined && (!nonEmpty || content.trim() !== "")) return;
    if (Date.now() > deadline) throw new Error(`${filePath} did not appear within 30 s`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const MAX_PAGES = 100;

/** Reads pages the way the model is told to: the next one while a page's note says to. */
export async function readPages(
  manager: BackgroundProcessManager,
  processId: string,
  workspaceId: string,
  reader: BackgroundPlan["reader"],
  phase: Page["phase"]
): Promise<Page[]> {
  const pages: Page[] = [];
  for (;;) {
    const read = await manager.getOutput(
      processId,
      undefined,
      undefined,
      0,
      undefined,
      workspaceId,
      reader
    );
    if (!read.success) throw new Error(`getOutput failed: ${read.error}`);
    const note = read.note === undefined ? null : read.note.replaceAll(processId, "<id>");
    pages.push({
      phase,
      output: read.output,
      status: read.status,
      exitCode: read.exitCode ?? null,
      note,
    });
    if (!note?.includes("Read the next part with")) return pages;
    if (pages.length >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages`);
  }
}

/** task_await reports each read of a finished process with formatBashOutputReport. */
function reportsOf(processId: string, pages: Page[]): Outcome<string[]> {
  try {
    return {
      returned: pages
        .filter((page) => page.phase === "exited")
        .map((page) =>
          formatBashOutputReport({
            processId,
            status: page.status,
            exitCode: page.exitCode ?? undefined,
            output: page.output,
          }).replaceAll(processId, "<id>")
        ),
    };
  } catch (error) {
    return { threw: describeError(error) };
  }
}

export async function driveBackground(
  plan: BackgroundPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "oracle-bash-bg-"));
  const workspaceId = `oracle-bg-${path.basename(root)}`;
  const manager = new BackgroundProcessManager(path.join(root, "bg"));
  try {
    const payload = path.join(root, "payload");
    const written = path.join(root, "written");
    const gate = path.join(root, "gate");
    await fsPromises.writeFile(payload, Uint8Array.from(plan.bytes));
    // dd copies the bytes exactly; the running process then waits on the gate file.
    const script =
      plan.timing === "after exit"
        ? `dd if='${payload}' status=none`
        : `dd if='${payload}' status=none; : > '${written}'; while [ ! -e '${gate}' ]; do sleep 0.01; done`;
    const tool = createBashTool({
      cwd: root,
      runtime: new LocalRuntime(root),
      runtimeTempDir: root,
      sessionLocks: nodeSessionLocks,
      workspaceId,
      workspaceSessionDir: root,
      backgroundProcessManager: manager,
      trusted: true,
    });
    const started = (await tool.execute?.(
      { script, run_in_background: true, display_name: "payload", timeout_secs: 60 },
      { toolCallId: "oracle-bg-call", messages: [], context: undefined }
    )) as ResultView | undefined;
    const processId = started?.backgroundProcessId;
    if (typeof processId !== "string")
      throw new Error(`no background process: ${JSON.stringify(started)}`);
    const proc = await manager.getProcess(processId);
    if (proc === null) throw new Error(`process ${processId} is not registered`);
    const pages: Page[] = [];
    if (plan.timing === "while running") {
      await waitForFile(written, false);
      pages.push(...(await readPages(manager, processId, workspaceId, plan.reader, "running")));
      await fsPromises.writeFile(gate, "");
    }
    await waitForFile(path.join(proc.outputDir, "exit_code"), true);
    pages.push(...(await readPages(manager, processId, workspaceId, plan.reader, "exited")));
    observe("pages", { returned: pages });
    observe("reports", reportsOf(processId, pages));
  } catch (error) {
    observe("pages", { threw: describeError(error) });
  } finally {
    await manager.cleanup(workspaceId);
    await fsPromises.rm(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Stopped before exit: task_stop kills a background process that waits on a gate file.
// ---------------------------------------------------------------------------------------------

export const STOPPED = "a stopped process's report gives its status and exit code";

export interface StoppedHistory {
  segments: BackgroundSegment[];
  /** 1: the script traps SIGTERM and exits 3. */
  trap: number;
  /** 1: the kill command fails, as a lost transport fails it on a remote runtime. */
  killFails: number;
  tool: number;
}
export interface StoppedPlan {
  bytes: Bytes;
  trap: boolean;
  killFails: boolean;
  reader: (typeof READERS)[number];
}
/**
 * Short lines only: a stopped process's output stays within one page, so the number of reads
 * does not depend on whether the killed shell's job-control line came before the read.
 */
const stoppedSegmentArb: fc.Arbitrary<BackgroundSegment> = fc.record({
  pieces: fc.array(pieceArb, { maxLength: 6 }),
  size: fc.integer({ min: 0, max: 80 }),
  end: fc.nat({ max: END_BYTES.length - 1 }),
  repeat: fc.integer({ min: 1, max: 4 }),
  pad: fc.nat({ max: 1 }),
});
export const stoppedArb: fc.Arbitrary<StoppedHistory> = fc.record({
  segments: fc.array(stoppedSegmentArb, { maxLength: 2 }),
  trap: fc.nat({ max: 1 }),
  killFails: fc.nat({ max: 1 }),
  tool: fc.nat({ max: READERS.length - 1 }),
});
export const stoppedBuilt =
  (segments: BackgroundSegment[], trap: number, killFails: number, tool: number) =>
  (): StoppedHistory => ({ segments, trap, killFails, tool });

export function resolveStopped(history: StoppedHistory): StoppedPlan {
  const { bytes, reader } = resolveBackground({ ...history, timing: 0 });
  return { bytes, trap: history.trap === 1, killFails: history.killFails === 1, reader };
}

export const STOPPED_STATES = [
  "stopped by a kill",
  "stopped by its own TERM trap",
  "a kill that fails",
  "no output",
];
export function stoppedReached(plan: StoppedPlan): string[] {
  const states = [
    plan.killFails
      ? "a kill that fails"
      : plan.trap
        ? "stopped by its own TERM trap"
        : "stopped by a kill",
  ];
  if (plan.bytes.length === 0) states.push("no output");
  if (plan.reader === "bash_output") states.push("read with bash_output");
  return states;
}

/** The law compares each report with the read it reports, so the model has no value of its own. */
export const stoppedModel = (_plan: StoppedPlan): null => null;

/** The local runtime, except that the kill command fails, as a lost remote transport fails it. */
class KillFailsRuntime extends LocalRuntime {
  override exec(command: string, options: ExecOptions): Promise<ExecStream> {
    if (command.startsWith("kill -15 ")) return Promise.reject(new Error("the transport is gone"));
    return super.exec(command, options);
  }
}

/** A report's lines before its fence: the process id, the status and the exit code. */
const reportHeader = (report: string): string => report.split("\n").slice(0, 4).join("\n");

export async function driveStopped(
  plan: StoppedPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "oracle-bash-stop-"));
  const workspaceId = `oracle-stop-${path.basename(root)}`;
  const manager = new BackgroundProcessManager(path.join(root, "bg"));
  const gate = path.join(root, "gate");
  let exitCodeFile: string | undefined;
  try {
    const payload = path.join(root, "payload");
    const written = path.join(root, "written");
    await fsPromises.writeFile(payload, Uint8Array.from(plan.bytes));
    const trap = plan.trap ? "trap 'exit 3' TERM; " : "";
    const script = `${trap}dd if='${payload}' status=none; : > '${written}'; while [ ! -e '${gate}' ]; do sleep 0.01; done`;
    const tool = createBashTool({
      cwd: root,
      runtime: plan.killFails ? new KillFailsRuntime(root) : new LocalRuntime(root),
      runtimeTempDir: root,
      sessionLocks: nodeSessionLocks,
      workspaceId,
      workspaceSessionDir: root,
      backgroundProcessManager: manager,
      trusted: true,
    });
    const started = (await tool.execute?.(
      { script, run_in_background: true, display_name: "payload", timeout_secs: 60 },
      { toolCallId: "oracle-stop-call", messages: [], context: undefined }
    )) as ResultView | undefined;
    const processId = started?.backgroundProcessId;
    if (typeof processId !== "string")
      throw new Error(`no background process: ${JSON.stringify(started)}`);
    // The process id and the wall time differ from run to run; the law judges neither.
    observe("start", {
      ...(JSON.parse(JSON.stringify(started).replaceAll(processId, "<id>")) as ResultView),
      ...(typeof started?.wall_duration_ms === "number" ? { wall_duration_ms: 0 } : {}),
    });
    const proc = await manager.getProcess(processId);
    if (proc === null) throw new Error(`process ${processId} is not registered`);
    exitCodeFile = path.join(proc.outputDir, "exit_code");
    await waitForFile(written, false);
    const stopped = await manager.terminate(processId, { monitorDisposition: "discard" });
    if (!stopped.success) throw new Error(`terminate failed: ${stopped.error}`);
    const pages = await readPages(manager, processId, workspaceId, plan.reader, "exited");
    // A killed shell may add a job-control line whose text varies, so only what the law judges
    // is recorded: each read's status and exit code, and each report's header.
    observe("pages", {
      returned: pages.map(({ phase, status, exitCode }) => ({ phase, status, exitCode })),
    });
    const reports = reportsOf(processId, pages);
    observe(
      "reports",
      "threw" in reports ? reports : { returned: reports.returned.map(reportHeader) }
    );
  } catch (error) {
    observe("pages", { threw: describeError(error) });
  } finally {
    // A process whose kill failed still runs: the gate ends it before its directory goes.
    await fsPromises.writeFile(gate, "");
    if (exitCodeFile !== undefined) await waitForFile(exitCodeFile, true).catch(() => undefined);
    await manager.cleanup(workspaceId);
    await fsPromises.rm(root, { recursive: true, force: true });
  }
}

/**
 * "a stopped process's report gives its status and exit code": each report after the stop names
 * the status its read returned and shows the read's exit code, or none when the process has none.
 * The start result must be one the bash tool's schema accepts ("no throw, a valid result").
 */
export function checkStopped(_plan: StoppedPlan, observations: Observations): Verdict {
  const started = BashToolResultSchema.safeParse(observedAt(observations, "start"));
  if (!started.success) return violation("start", "the schema refuses the start result", NO_THROW);
  const outcome = observedAt(observations, "pages") as
    | Outcome<Pick<Page, "status" | "exitCode">[]>
    | undefined;
  if (outcome === undefined) return violation("pages", "the driver recorded no pages", STOPPED);
  if ("threw" in outcome) return violation("pages", `the stop failed: ${outcome.threw}`, STOPPED);
  const reports = observedAt(observations, "reports") as Outcome<string[]>;
  if ("threw" in reports)
    return violation("reports", `the report failed: ${reports.threw}`, STOPPED);
  for (const [index, report] of reports.returned.entries()) {
    const page = outcome.returned[index];
    const read = readReport(report);
    const verdict =
      differs("reports", STOPPED, read.status, page.status, "the report gives another status") ??
      differs(
        "reports",
        STOPPED,
        read.exitCode,
        shownExitCode(page),
        page.exitCode === null
          ? "the report shows an exit code the process does not have"
          : "the report gives another exit code"
      );
    if (verdict !== undefined) return verdict;
  }
  return pass;
}

/** The call a capped page's note must name for its reader, with the process id as `<id>`. */
export const NEXT_CALL: Record<BackgroundPlan["reader"], string> = {
  task_await: 'task_await(task_ids: ["bash:<id>"], timeout_secs: 0)',
  bash_output: 'bash_output(process_id: "<id>", timeout_secs: 0)',
};

/** A capped page's note: the call it names, and how the next part joins this one. */
export function readNextPart(note: string | null): { call: string; join: string } | undefined {
  const match =
    /Read the next part with (.+)\. The next part (starts a new line|continues the current line)\./.exec(
      note ?? ""
    );
  if (match === null) return undefined;
  return { call: match[1], join: match[2] === "starts a new line" ? "\n" : "" };
}

/** One way to join the pages: its text, and where each page's output ends in that text. */
interface PageReading {
  text: string;
  ends: number[];
}

/**
 * Every way the pages can join. A capped page's note says how the next part joins. A page that
 * is not capped ends at a line end, so the next part starts a new line; but one that returns ""
 * may hold no line or one empty line, and its note does not say which, so both readings stay.
 */
export function pageReadings(pages: readonly Page[]): PageReading[] {
  // Each reading also keeps what joins the next part to it (null before any line).
  let readings: (PageReading & { join: string | null })[] = [{ text: "", ends: [], join: null }];
  for (const page of pages) {
    const next = readNextPart(page.note);
    const took = readings.map((reading) => {
      const text = reading.text + (reading.join ?? "") + page.output;
      return { text, ends: [...reading.ends, text.length], join: next?.join ?? "\n" };
    });
    const heldNoLine = readings.map((reading) => ({
      ...reading,
      ends: [...reading.ends, reading.text.length],
    }));
    readings = page.output === "" && next === undefined ? [...heldNoLine, ...took] : took;
  }
  return readings;
}

/** Every text the pages can join to. */
export function joinPages(pages: readonly Page[]): Set<string> {
  return new Set(pageReadings(pages).map((reading) => reading.text));
}

/**
 * A task report read back: its header fields (the exit code as the text its line shows), and the
 * text inside its fence, if it has one, which ends at the first line CommonMark reads as a closing
 * fence (up to three spaces, then at least as many backticks as the opening fence, then only
 * spaces or tabs).
 */
export function readReport(report: string): {
  processId: string | undefined;
  status: string | undefined;
  exitCode: string | undefined;
  fenced: string | undefined;
  closed: boolean;
  afterFence: string;
} {
  const lines = report.split("\n");
  const processId = /^### Bash task: (.*)$/.exec(lines[0] ?? "")?.[1];
  const status = /^status: (.*)$/.exec(lines[2] ?? "")?.[1];
  const exitCode = /^exitCode: (.*)$/.exec(lines[3] ?? "")?.[1];
  const open = lines.findIndex((line) => /^`{3,}text$/.test(line));
  if (open < 0) {
    return { processId, status, exitCode, fenced: undefined, closed: false, afterFence: "" };
  }
  const fence = (/^(`+)/.exec(lines[open]) ?? ["", ""])[1].length;
  const close = lines.findIndex((line, index) => {
    const closing = index > open ? /^ {0,3}(`+)[ \t]*$/.exec(line) : null;
    return closing !== null && closing[1].length >= fence;
  });
  const end = close < 0 ? lines.length : close;
  return {
    processId,
    status,
    exitCode,
    fenced: lines.slice(open + 1, end).join("\n"),
    closed: close >= 0,
    afterFence: lines.slice(end + 1).join("\n"),
  };
}

/** The exit code a report must show: the read's, or none when the process has none. */
const shownExitCode = (page: Pick<Page, "exitCode">): string | undefined =>
  page.exitCode === null ? undefined : String(page.exitCode);

export const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

export function backgroundReached(plan: BackgroundPlan): string[] {
  const states: string[] = [
    plan.timing === "after exit" ? "read after exit" : "read while running",
  ];
  if (plan.reader === "bash_output") states.push("read with bash_output");
  const text = decoder.decode(Uint8Array.from(plan.bytes));
  const lines = text.split("\n");
  if (utf8Length(text) > PAGE_BYTES) states.push("more than a page");
  if (lines.some((line) => utf8Length(line) > PAGE_BYTES)) states.push("a line longer than a page");
  if (lines.some((line) => utf8Length(line) > READ_WINDOW))
    states.push("a line longer than the read window");
  if (lines.some((line) => utf8Length(line) > PAGE_BYTES && line.includes("é")))
    states.push("a long line of é");
  if (text.replace(/\n$/, "").includes("\n\n")) states.push("blank lines");
  if (text.includes("```")) states.push("a fence in the output");
  if (!text.endsWith("\n") && text !== "") states.push("no final line end");
  if (lines.some((line) => utf8Length(line) === PAGE_BYTES))
    states.push("a line of exactly a page");
  if (lines.some((line) => utf8Length(line) === PAGE_BYTES + 1))
    states.push("a line one byte over a page");
  // The byte after the cut continues a character: the cut would split it.
  if (lines.some((line) => (new TextEncoder().encode(line)[PAGE_BYTES] ?? 0) >> 6 === 0b10))
    states.push("a character across the cut");
  // A running read gives such a line's head, then holds back a rest that fits the window: the
  // page after the cut can be empty (#8362).
  if (plan.timing === "while running" && utf8Length(lines[lines.length - 1]) > READ_WINDOW)
    states.push("an unended line over the read window while running");
  return states;
}

/** The states the cut law needs; the pages law only measures them. */
export const CUT_STATES = [
  "a line of exactly a page",
  "a line one byte over a page",
  "a character across the cut",
  "an unended line over the read window while running",
];

export const BACKGROUND_STATES = [
  "read after exit",
  "read while running",
  "read with bash_output",
  "more than a page",
  "a line longer than a page",
  "a line longer than the read window",
  "a long line of é",
  "blank lines",
  "a fence in the output",
  "no final line end",
];

export const bgSegment = (
  pieces: number[],
  size: number,
  end: number,
  repeat: number,
  pad = 0
): BackgroundSegment => ({
  pieces,
  size,
  end,
  repeat,
  pad,
});
export const AFTER_EXIT = 0;
export const WHILE_RUNNING = 1;
export const TASK_AWAIT = 0;
export const BASH_OUTPUT = 1;
export const backgroundBuilt =
  (segments: BackgroundSegment[], timing: number, tool: number) => (): BackgroundHistory => ({
    segments,
    timing,
    tool,
  });

// ---------------------------------------------------------------------------------------------
// The checks, one per law.
// ---------------------------------------------------------------------------------------------

/** "within the limits, the model sees all of it": the output is the safe text, whole, and the provider gets it. */
export function checkWithin(
  _plan: ForegroundPlan,
  observations: Observations,
  expected: Expected
): Verdict {
  const outcome = resultOf(observations, WITHIN);
  if ("verdict" in outcome) return outcome.verdict;
  if (expected.over !== undefined) return pass;
  const output = expected.texts.join("\n");
  return (
    differs(
      "result",
      WITHIN,
      outcome.result.output,
      output,
      "the output is not the output's safe text"
    ) ??
    differs(
      "result",
      WITHIN,
      outcome.result.note,
      undefined,
      "an output within the limits has a note"
    ) ??
    differs(
      "result",
      WITHIN,
      outcome.result.truncated,
      undefined,
      "an output within the limits is marked truncated"
    ) ??
    differs(
      "provider",
      WITHIN,
      observedAt(observations, "provider"),
      output,
      "the provider gets another output"
    ) ??
    pass
  );
}

/** "over a limit, no partial output, and the note tells the truth": the note's claims against the model and the file. */
export function checkOver(
  plan: ForegroundPlan,
  observations: Observations,
  expected: Expected
): Verdict {
  const outcome = resultOf(observations, OVER);
  if ("verdict" in outcome) return outcome.verdict;
  const over = expected.over;
  if (over === undefined) return pass;
  const { result } = outcome;
  if (result.output !== "")
    return violation("result", "an output over a limit shows part of it", OVER);
  if (typeof result.note !== "string")
    return violation("result", "an output over a limit has no note", OVER);
  const claims = readNote(result.note);
  if (!allows(over.first, readReason(claims.reason ?? ""))) {
    return violation(
      "result",
      `the note names ${JSON.stringify(claims.reason)}, not the first limit passed`,
      OVER,
      {
        actual: claims.reason,
        expected: over.first,
      }
    );
  }
  const fileClaim = over.stop.length > 0 ? claims.firstLines : claims.full;
  if (over.stop.length > 0) {
    if (claims.stopped === undefined || claims.full !== undefined) {
      return violation("result", "the note does not say where reading stopped", OVER);
    }
    if (
      claims.stopped.line !== over.fileLines + 1 ||
      !allows(over.stop, readReason(claims.stopped.reason))
    ) {
      return violation(
        "result",
        `the note says reading stopped at line ${claims.stopped.line} (${claims.stopped.reason})`,
        OVER,
        {
          actual: claims.stopped,
          expected: over.stop,
        }
      );
    }
    const stoppedReading = checkReadingStopped(plan, observations, over.fileLines);
    if (stoppedReading !== undefined) return stoppedReading;
  } else if (claims.stopped !== undefined) {
    return violation(
      "result",
      "the note says reading stopped, but the file holds every line",
      OVER
    );
  }
  if (fileClaim?.file !== "<file>") {
    return violation("result", "the note names no file the tool wrote", OVER);
  }
  return (
    differs("result", OVER, fileClaim.lines, over.fileLines, "the note gives another line count") ??
    differs(
      "result",
      OVER,
      result.truncated,
      { reason: claims.reason, totalLines: over.fileLines },
      "truncated gives another reason or line count than the note"
    ) ??
    differs(
      "file",
      OVER,
      observedAt(observations, "file"),
      expected.texts.slice(0, over.fileLines).join("\n"),
      "the file holds other text"
    ) ??
    pass
  );
}

export interface WriterRecord {
  brokenPipe: boolean;
  bytesWritten: number;
  notStopped: boolean;
}

/**
 * The note's "reading stopped" against the command's own record: an endless command must not
 * reach its ceiling, and no command may get more written than the chunks through the stop.
 */
export function checkReadingStopped(
  plan: ForegroundPlan,
  observations: Observations,
  fileLines: number
): Verdict | undefined {
  const writer = observedAt(observations, "writer") as WriterRecord | null | undefined;
  if (writer == null) return violation("writer", "the command kept no record", OVER);
  if (writer.notStopped) {
    return violation(
      "writer",
      "the note says reading stopped, but the endless command wrote to its ceiling: the tool read on",
      OVER
    );
  }
  const bound = bytesThroughTheStop(plan, fileLines);
  return writer.bytesWritten > bound
    ? violation(
        "writer",
        `the note says reading stopped at line ${fileLines + 1}, but the command got ${writer.bytesWritten} bytes written, past the ${bound} through the stop`,
        OVER,
        { actual: writer, expected: { bytesWrittenAtMost: bound } }
      )
    : undefined;
}

export const CUTS = "a page cuts only a line over a page";

/**
 * "a page cuts only a line over a page": each page whose note says the next part continues the
 * current line holds no line end, the line of the output it cuts is over a page, and the page
 * holds as much of that line as fits. The cut is where the page ends in a join of the pages that
 * gives the output, so the line is measured in the output, up to its line end: a running read can
 * hold a split line's rest back, and then the page after the cut is empty (#8363). An empty page
 * may join as no line or as one empty line, so a cut breaks the law only when it does in every
 * join that gives the output. When no join gives it, the pages law fails, and this check judges
 * only the line ends.
 */
export function checkCuts(
  _plan: BackgroundPlan,
  observations: Observations,
  expected: string
): Verdict {
  const outcome = observedAt(observations, "pages") as Outcome<Page[]> | undefined;
  if (outcome === undefined) return violation("pages", "the driver recorded no pages", CUTS);
  if ("threw" in outcome) return violation("pages", `the read failed: ${outcome.threw}`, CUTS);
  const pages = outcome.returned;
  const readings = pageReadings(pages).filter((reading) => reading.text === expected);
  for (const [index, page] of pages.entries()) {
    if (readNextPart(page.note)?.join !== "") continue;
    if (page.output.includes("\n")) {
      return violation("pages", `page ${index + 1} continues its line but holds a line end`, CUTS);
    }
    const faults = readings.map((reading) => cutFault(expected, reading.ends[index], page.output));
    const [fault] = faults;
    if (fault !== undefined && faults.every((each) => each !== undefined)) {
      return violation("pages", `page ${index + 1} ${fault}`, CUTS);
    }
  }
  return pass;
}

/** What is wrong with a cut of `output` at `at` by a page that holds `part`, if anything. */
function cutFault(output: string, at: number, part: string): string | undefined {
  const end = output.indexOf("\n", at);
  const line = output.slice(output.lastIndexOf("\n", at - 1) + 1, end < 0 ? output.length : end);
  if (utf8Length(line) <= PAGE_BYTES) {
    return `cuts a line of ${utf8Length(line)} bytes, which fits a page`;
  }
  const next = output.codePointAt(at);
  if (next === undefined) return undefined;
  const nextBytes = utf8Length(String.fromCodePoint(next));
  return utf8Length(part) + nextBytes <= PAGE_BYTES
    ? `holds ${utf8Length(part)} bytes of its line, and the next character would fit`
    : undefined;
}

/** "the status is the command's": the result's status against the scripted command's. */
export function checkStatus(
  _plan: ForegroundPlan,
  observations: Observations,
  expected: Expected
): Verdict {
  const outcome = resultOf(observations, STATUS);
  if ("verdict" in outcome) return outcome.verdict;
  const { result } = outcome;
  const stopped = (expected.over?.stop.length ?? 0) > 0;
  // The command keeps its status unless the tool closed its streams while it still wrote.
  const command = observedAt(observations, "command");
  const statuses = stopped ? [expected.status, SIGPIPE_STATUS] : [expected.status];
  if (typeof command !== "number" || !statuses.includes(command)) {
    return violation(
      "command",
      `the command exited ${String(command)}, not ${statuses.join(" or ")}`,
      STATUS
    );
  }
  const said = typeof result.note === "string" && result.note.includes("may have been cut short");
  return (
    differs("result", STATUS, result.exitCode, command, "the result gives another status") ??
    differs("result", STATUS, result.success, command === 0, "success disagrees with the status") ??
    (command !== 0 && !new RegExp(`\\b${command}\\b`).test(String(result.error))
      ? violation("result", "the error does not name the status", STATUS)
      : undefined) ??
    differs(
      "result",
      STATUS,
      said,
      stopped,
      stopped
        ? "the note does not say the command may have been cut"
        : "the note says the command may have been cut"
    ) ??
    pass
  );
}

/** "no throw, a valid result": the schema the tool declares accepts the result. */
export function checkValidResult(_plan: ForegroundPlan, observations: Observations): Verdict {
  const outcome = resultOf(observations, NO_THROW);
  if ("verdict" in outcome) return outcome.verdict;
  const parsed = BashToolResultSchema.safeParse(outcome.result);
  return parsed.success
    ? pass
    : violation(
        "result",
        `the schema refuses the result: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        NO_THROW
      );
}

/** "background pages rebuild the output": page sizes, next calls, the join and each report. */
export function checkPages(
  plan: BackgroundPlan,
  observations: Observations,
  expected: string
): Verdict {
  const outcome = observedAt(observations, "pages") as Outcome<Page[]> | undefined;
  if (outcome === undefined) return violation("pages", "the driver recorded no pages", PAGES);
  if ("threw" in outcome) return violation("pages", `the read failed: ${outcome.threw}`, PAGES);
  const pages = outcome.returned;
  for (const [index, page] of pages.entries()) {
    const bytes = utf8Length(page.output);
    if (bytes > PAGE_BYTES)
      return violation("pages", `page ${index + 1} holds ${bytes} bytes`, PAGES);
    const next = readNextPart(page.note);
    if (next !== undefined && next.call !== NEXT_CALL[plan.reader]) {
      return violation("pages", `page ${index + 1} names ${next.call}`, PAGES, {
        actual: next.call,
        expected: NEXT_CALL[plan.reader],
      });
    }
  }
  const joins = joinPages(pages);
  if (!joins.has(expected)) {
    return violation("pages", "the pages do not join to the output", PAGES, {
      actual: [...joins],
      expected,
    });
  }
  const exited = pages.filter((page) => page.phase === "exited");
  const reports = observedAt(observations, "reports") as Outcome<string[]>;
  if ("threw" in reports) return violation("reports", `the report failed: ${reports.threw}`, PAGES);
  for (const [index, report] of reports.returned.entries()) {
    const page = exited[index];
    const read = readReport(report);
    const blank = page.output.trim() === "";
    const verdict =
      differs("reports", PAGES, read.processId, "<id>", "the report names another process") ??
      differs("reports", PAGES, read.status, page.status, "the report gives another status") ??
      differs(
        "reports",
        PAGES,
        read.exitCode,
        shownExitCode(page),
        "the report gives another exit code"
      ) ??
      differs(
        "reports",
        PAGES,
        read.fenced === undefined,
        blank,
        blank ? "the report has a fence for a blank output" : "the report has no fence"
      ) ??
      differs("reports", PAGES, read.closed || blank, true, "the report's fence is not closed") ??
      differs(
        "reports",
        PAGES,
        read.fenced ?? "",
        page.output.trimEnd(),
        "the report's fence holds other text"
      ) ??
      differs("reports", PAGES, read.afterFence, "", "the report's fence closes before its end");
    if (verdict !== undefined) return verdict;
  }
  return pass;
}
