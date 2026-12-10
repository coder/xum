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

/** A shown line: its text and its byte count with the line end. */
interface ShownLine {
  text: string;
  bytes: number;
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

function shownLine(raw: string): ShownLine {
  const clipped = raw.length > BASH_MAX_LINE_BYTES;
  const kept = clipped ? clipLength(raw, BASH_MAX_LINE_BYTES) : raw.length;
  const text = clipped
    ? `${safeOutputText(raw.slice(0, kept))}[… ${formatBytes(raw.length - kept)} clipped]`
    : safeOutputText(raw);
  return { text, bytes: Buffer.byteLength(text, "utf8") + 1, clipped };
}

/** The lines from the start (or, with `fromEnd`, from the end) that fit in `maxBytes`. */
function linesWithin(raw: readonly string[], maxBytes: number, fromEnd: boolean): ShownLine[] {
  const taken: ShownLine[] = [];
  let bytes = 0;
  for (let i = 0; i < raw.length; i++) {
    const line = shownLine(raw[fromEnd ? raw.length - 1 - i : i]);
    if (bytes + line.bytes > maxBytes) break;
    taken.push(line);
    bytes += line.bytes;
  }
  return fromEnd ? taken.reverse() : taken;
}

/** The marker for the omitted lines `first`..`last` (1-based), with the command that prints them. */
function omissionMarker(
  raw: readonly string[],
  first: number,
  last: number,
  logPath: string | undefined
): string {
  let bytes = 0;
  for (let i = first - 1; i < last; i++) bytes += raw[i].length + 1;
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`;
  const print = first === last ? `${first}p` : `${first},${last}p`;
  const follow = logPath != null ? `: sed -n '${print}' ${shellQuote(logPath)}` : "";
  return `[${range} of ${raw.length} omitted (${formatBytes(bytes)})${follow}]`;
}

export interface CappedBashOutput {
  /** Whether the shown output leaves anything out (omitted or clipped lines), so a log is needed. */
  cut: boolean;
  /** The text the result shows; the omission marker names `logPath` when one is given. */
  render: (logPath: string | undefined) => string;
}

/** Caps `raw`, the output's lines as their bytes (one Latin-1 character per byte). */
export function capBashOutput(raw: readonly string[]): CappedBashOutput {
  const all = linesWithin(raw, BASH_MAX_TOTAL_BYTES, false);
  if (all.length === raw.length) {
    return {
      cut: all.some((line) => line.clipped),
      render: () => all.map((line) => line.text).join("\n"),
    };
  }
  // Over the cap: each half holds at least one line, since a shown line is far under HALF_BYTES.
  const head = linesWithin(raw, HALF_BYTES, false);
  const tail = linesWithin(raw, HALF_BYTES, true);
  return {
    cut: true,
    render: (logPath) =>
      [
        ...head.map((line) => line.text),
        omissionMarker(raw, head.length + 1, raw.length - tail.length, logPath),
        ...tail.map((line) => line.text),
      ].join("\n"),
  };
}

/** Characters a provider's tool call ID may hold that are safe in a file name. */
const UNSAFE_FILE_NAME_CHARACTER = /[^A-Za-z0-9_-]/g;

/**
 * Saves a call's full output, `raw` lines each ended by LF, to `<callId>.log` in `dir` (see
 * bashOutputDir), and returns its path. The folders are Xum's own: a link in their place is
 * refused, and the file is created new (O_EXCL, O_NOFOLLOW), so a write never lands on a file that
 * already exists. A call ID taken already (a call run again) gets a numbered name.
 */
export async function saveBashOutputLog(
  files: HostFiles,
  dir: string,
  callId: string,
  raw: readonly string[]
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
    await handle.writeFile(Buffer.from(raw.map((line) => line + "\n").join(""), "latin1"));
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
