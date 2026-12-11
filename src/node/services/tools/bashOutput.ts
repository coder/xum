import * as path from "node:path";
import { BASH_MAX_LINE_BYTES, BASH_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { formatBytes } from "@/common/utils/formatBytes";
import { shellQuote } from "@/common/utils/shell";
import type { HostFiles } from "@/node/services/hostFiles/hostFiles";
import { isErrnoWithCode } from "@/node/utils/fs";

/**
 * A bash-only call's output as the model sees it. The result shows at most BASH_MAX_TOTAL_BYTES:
 * the whole output when it fits, else its first and last half at whole lines with a marker in
 * between that names the omitted lines and the command that prints them from the saved log. A
 * line over BASH_MAX_LINE_BYTES is clipped with a marker, and output never stops at it.
 */

/**
 * Unicode Table 3-7, the well-formed UTF-8 byte sequences, over a line's bytes as Latin-1
 * characters, or else one byte that starts none of them (captured).
 */
const UTF8_SEQUENCE_OR_STRAY_BYTE =
  /[\xc2-\xdf][\x80-\xbf]|\xe0[\xa0-\xbf][\x80-\xbf]|[\xe1-\xec\xee\xef][\x80-\xbf]{2}|\xed[\x80-\x9f][\x80-\xbf]|\xf0[\x90-\xbf][\x80-\xbf]{2}|[\xf1-\xf3][\x80-\xbf]{3}|\xf4[\x80-\x8f][\x80-\xbf]{2}|([\x80-\xff])/g;

/** An ANSI SGR (color and style) sequence: ESC [ parameters m. */
// eslint-disable-next-line no-control-regex -- the sequence starts with the ESC control character
const SGR_SEQUENCE = /\x1b\[[0-9;:]*m/g;

/**
 * What the provider sanitizer counts against a string, but tab: C0 controls, DEL, C1 controls and
 * U+FFFD (a line holds no LF or CR).
 */
// eslint-disable-next-line no-control-regex -- it matches control characters on purpose
const UNSAFE_CHARACTER = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\ufffd]/g;

const escapeBytes = (text: string, encoding: BufferEncoding): string =>
  Array.from(
    Buffer.from(text, encoding),
    (byte) => `\\x${byte.toString(16).padStart(2, "0")}`
  ).join("");

/**
 * A line's text as the model sees it, from its bytes (one Latin-1 character per byte). Each
 * well-formed UTF-8 sequence becomes its character and every other byte its `\xHH` escape; then
 * ANSI SGR sequences go, and every C0 control but tab, DEL, C1 control and U+FFFD shows as the
 * escapes of its bytes. The provider sanitizer replaces a string that holds too many of those, so it
 * passes the line unchanged instead of dropping the whole output.
 */
export function safeOutputText(line: string): string {
  return line
    .replace(UTF8_SEQUENCE_OR_STRAY_BYTE, (sequence: string, stray: string | undefined) =>
      stray === undefined
        ? Buffer.from(sequence, "latin1").toString("utf8")
        : escapeBytes(stray, "latin1")
    )
    .replace(SGR_SEQUENCE, "")
    .replace(UNSAFE_CHARACTER, (char) => escapeBytes(char, "utf8"));
}

/** Where a bash-only call's full output is saved: in the workspace's session folder, on this host. */
export function bashOutputDir(workspaceSessionDir: string): string {
  return path.join(workspaceSessionDir, "host", "bash-output");
}

const HALF_BYTES = BASH_MAX_TOTAL_BYTES / 2;

/** A recorded line: its first bytes, enough to show it clipped, and its whole byte count. */
interface KeptLine {
  start: string;
  bytes: number;
}

function keptLine(raw: string): KeptLine {
  return {
    start: raw.length > BASH_MAX_LINE_BYTES ? raw.slice(0, BASH_MAX_LINE_BYTES + 1) : raw,
    bytes: raw.length,
  };
}

/** A shown line: its text, its shown byte count and its output byte count, with the line ends. */
interface ShownLine {
  text: string;
  bytes: number;
  outputBytes: number;
  clipped: boolean;
}

/**
 * The length of the first `maxBytes` bytes of `line` (one Latin-1 character per byte), backed off
 * so no UTF-8 sequence is split.
 */
function clipLength(line: string, maxBytes: number): number {
  let end = maxBytes;
  // A byte 10xxxxxx continues a sequence: cut before the byte that starts it.
  while (end > 0 && (line.charCodeAt(end) & 0xc0) === 0x80) end--;
  return end > 0 ? end : maxBytes;
}

function shownLine(line: KeptLine): ShownLine {
  const clipped = line.bytes > BASH_MAX_LINE_BYTES;
  const kept = clipped ? clipLength(line.start, BASH_MAX_LINE_BYTES) : line.bytes;
  const text = clipped
    ? `${safeOutputText(line.start.slice(0, kept))}[… ${formatBytes(line.bytes - kept)} clipped]`
    : safeOutputText(line.start);
  return { text, bytes: Buffer.byteLength(text, "utf8") + 1, outputBytes: line.bytes + 1, clipped };
}

/** The lines from the start (or, with `fromEnd`, from the end) that fit in `maxBytes`. */
function linesWithin(lines: readonly KeptLine[], maxBytes: number, fromEnd: boolean): ShownLine[] {
  const taken: ShownLine[] = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = shownLine(lines[fromEnd ? lines.length - 1 - i : i]);
    if (bytes + line.bytes > maxBytes) break;
    taken.push(line);
    bytes += line.bytes;
  }
  return fromEnd ? taken.reverse() : taken;
}

// The tail never needs more lines than this: a shown line takes at least its line end.
const TAIL_LINES = HALF_BYTES;
// The log is kept in parts of about this many bytes, not one string per line.
const LOG_PART_BYTES = 64 * 1024;

/**
 * A bash-only call's output as it is read, line by line (each line its bytes, one Latin-1
 * character per byte). It keeps what the result can show (the first lines while all of them fit
 * in BASH_MAX_TOTAL_BYTES, and the last lines) and the log text in large parts, so its memory does
 * not grow with the line count: an output of empty lines holds no entry per line.
 */
export class BashOutputRecord {
  /** The lines recorded. */
  length = 0;
  private outputBytes = 0;
  private readonly head: KeptLine[] = [];
  private headShownBytes = 0;
  /** Set once a line no longer fit: the output then does not show whole. */
  private headFull = false;
  private tail: KeptLine[] = [];
  private readonly logParts: string[] = [];
  // The lines of the log part being filled, joined once it is full: appending each line to one
  // string would keep a rope node per line.
  private partLines: string[] = [];
  private partBytes = 0;

  push(raw: string): void {
    const line = keptLine(raw);
    this.length++;
    this.outputBytes += raw.length + 1;
    if (!this.headFull) {
      const shown = shownLine(line).bytes;
      this.headFull = this.headShownBytes + shown > BASH_MAX_TOTAL_BYTES;
      if (!this.headFull) {
        this.head.push(line);
        this.headShownBytes += shown;
      }
    }
    this.tail.push(line);
    if (this.tail.length > 2 * TAIL_LINES) this.tail = this.tail.slice(-TAIL_LINES);
    this.partLines.push(raw);
    this.partBytes += raw.length + 1;
    if (this.partBytes >= LOG_PART_BYTES) this.endLogPart();
  }

  /** The log text: every line, each ended by LF, in parts. */
  logText(): readonly string[] {
    this.endLogPart();
    return this.logParts;
  }

  private endLogPart(): void {
    if (this.partLines.length === 0) return;
    this.logParts.push(this.partLines.join("\n") + "\n");
    this.partLines = [];
    this.partBytes = 0;
  }

  /**
   * The output as the result shows it: whole when it fits in BASH_MAX_TOTAL_BYTES, else its first
   * and last HALF_BYTES at whole lines with the omission marker between.
   */
  cap(): CappedBashOutput {
    if (!this.headFull) {
      const all = this.head.map(shownLine);
      return {
        cut: all.some((line) => line.clipped),
        render: () => all.map((line) => line.text).join("\n"),
      };
    }
    // Over the cap: each half holds at least one line, since a shown line is far under
    // HALF_BYTES, and the halves cannot meet, since all lines do not fit in two halves.
    const head = linesWithin(this.head, HALF_BYTES, false);
    const tail = linesWithin(this.tail, HALF_BYTES, true);
    const shownOutputBytes = [...head, ...tail].reduce((sum, line) => sum + line.outputBytes, 0);
    const omitted = {
      first: head.length + 1,
      last: this.length - tail.length,
      total: this.length,
      bytes: this.outputBytes - shownOutputBytes,
    };
    return {
      cut: true,
      render: (logPath) =>
        [
          ...head.map((line) => line.text),
          omissionMarker(omitted, logPath),
          ...tail.map((line) => line.text),
        ].join("\n"),
    };
  }
}

/** The marker for the omitted lines `first`..`last` (1-based), with the command that prints them. */
function omissionMarker(
  omitted: { first: number; last: number; total: number; bytes: number },
  logPath: string | undefined
): string {
  const { first, last } = omitted;
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`;
  const print = first === last ? `${first}p` : `${first},${last}p`;
  const follow = logPath != null ? `: sed -n '${print}' ${shellQuote(logPath)}` : "";
  return `[${range} of ${omitted.total} omitted (${formatBytes(omitted.bytes)})${follow}]`;
}

export interface CappedBashOutput {
  /** Whether the shown output leaves anything out (omitted or clipped lines), so a log is needed. */
  cut: boolean;
  /** The text the result shows; the omission marker names `logPath` when one is given. */
  render: (logPath: string | undefined) => string;
}

/** Characters a provider's tool call ID may hold that are safe in a file name. */
const UNSAFE_FILE_NAME_CHARACTER = /[^A-Za-z0-9_-]/g;

/**
 * Saves a call's full output, `logText` (BashOutputRecord.logText), to `<callId>.log` in `dir`
 * (see bashOutputDir), and returns its path. The folders are Xum's own: a link in their place is
 * refused, and the file is created new (O_EXCL, O_NOFOLLOW), so a write never lands on a file that
 * already exists. A call ID taken already (a call run again) gets a numbered name.
 */
export async function saveBashOutputLog(
  files: HostFiles,
  dir: string,
  callId: string,
  logText: readonly string[]
): Promise<string> {
  await files.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const folder of [path.dirname(dir), dir]) {
    if (!(await files.promises.lstat(folder)).isDirectory()) {
      throw new Error(`${folder} is not a folder`);
    }
  }
  const base = callId.replace(UNSAFE_FILE_NAME_CHARACTER, "_").slice(0, 128) || "call";
  const { handle, filePath } = await openNewLog(files, dir, base);
  try {
    // Each writeFile on a handle goes on from where the last one ended.
    for (const part of logText) await handle.writeFile(Buffer.from(part, "latin1"));
  } finally {
    await handle.close();
  }
  return filePath;
}

type FileHandle = Awaited<ReturnType<HostFiles["promises"]["open"]>>;

/** Creates `<base>.log` in `dir`, or `<base>-<n>.log` for the first n not taken. */
async function openNewLog(
  files: HostFiles,
  dir: string,
  base: string
): Promise<{ handle: FileHandle; filePath: string }> {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = files.promises.constants;
  const flags = O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW ?? 0);
  for (let attempt = 1; ; attempt++) {
    const filePath = path.join(dir, attempt === 1 ? `${base}.log` : `${base}-${attempt}.log`);
    try {
      return { handle: await files.promises.open(filePath, flags, 0o600), filePath };
    } catch (error) {
      if (attempt >= 100 || !isErrnoWithCode(error, "EEXIST")) throw error;
    }
  }
}
