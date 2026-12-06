import * as fs from "fs/promises";
import * as path from "path";

import {
  extractAtMentions,
  type AtMention,
  type AtMentionLineRange,
} from "@/common/utils/atMentions";
import type { Runtime } from "@/node/runtime/Runtime";
import { SSHRuntime } from "@/node/runtime/SSHRuntime";
import { MAX_FILE_SIZE } from "@/node/services/tools/fileCommon";
import { inspectContainmentOnRuntime } from "@/node/services/tools/runtimeSkillPathUtils";

const MAX_MENTION_FILES = 10;

// Conservative guards for model context.
const MAX_TOTAL_BYTES = 64 * 1024; // 64KB across all injected files
const MAX_BYTES_PER_FILE = 32 * 1024; // 32KB per file
const MAX_LINES_PER_FILE = 500;
const MAX_LINE_BYTES = 4 * 1024;
// A streamed line keeps this many UTF-16 units: more than MAX_LINE_BYTES bytes, so a kept line
// still shows whether its full text needs a cut.
const KEPT_LINE_UNITS = MAX_LINE_BYTES + 1;
// truncateLine encodes into this buffer: what fits is the longest prefix of whole characters.
const LINE_BUFFER = new Uint8Array(MAX_LINE_BYTES);
const LINE_ENCODER = new TextEncoder();

const FENCE_LANGUAGES: Record<string, string> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".jsx": "jsx",
  ".json": "json",
  ".md": "md",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".sh": "sh",
  ".py": "py",
  ".go": "go",
  ".rs": "rs",
  ".css": "css",
  ".html": "html",
};

/**
 * The mention's path resolved against the workspace root, and whether it lies under the root as
 * spelled (the root itself does not). Links are checked later.
 */
function resolveWorkspaceFilePath(
  runtime: Runtime,
  workspacePath: string,
  filePath: string
): { resolved: string; inside: boolean } {
  // SSH uses POSIX paths; local runtime can use the platform resolver.
  const pathModule = runtime instanceof SSHRuntime ? path.posix : path;
  const cleaned = runtime instanceof SSHRuntime ? filePath.replace(/\\/g, "/") : filePath;
  const root = pathModule.resolve(workspacePath);
  const resolved = pathModule.resolve(root, cleaned);
  return { resolved, inside: resolved.startsWith(root + pathModule.sep) };
}

/**
 * True when the file lies inside the workspace once links are followed, so a link out of the
 * root injects nothing. A host-local runtime asks the host's realpath, which needs no command;
 * any other runtime runs the containment probe. Throws when the path resolves to nothing.
 */
async function isInsideWorkspaceOnceLinksAreFollowed(
  runtime: Runtime,
  workspacePath: string,
  filePath: string
): Promise<boolean> {
  if (runtime.location !== "local") {
    return (await inspectContainmentOnRuntime(runtime, workspacePath, filePath)).withinRoot;
  }
  const [root, real] = await Promise.all([fs.realpath(workspacePath), fs.realpath(filePath)]);
  return real.startsWith(root + path.sep);
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The longest prefix of whole characters within MAX_LINE_BYTES, so no cut adds U+FFFD. */
function truncateLine(line: string): string {
  return line.slice(0, LINE_ENCODER.encodeInto(line, LINE_BUFFER).read);
}

function renderMuxFileBlock(options: {
  filePath: string;
  rangeLabel: string;
  fence: string;
  lines: readonly string[];
  truncated: boolean;
}): string {
  const lang = FENCE_LANGUAGES[path.extname(options.filePath).toLowerCase()] ?? "";
  const truncatedAttr = options.truncated ? ' truncated="true"' : "";
  return (
    `<mux-file path="${escapeAttribute(options.filePath)}" range="${options.rangeLabel}"${truncatedAttr}>\n` +
    `${options.fence}${lang}\n` +
    `${options.lines.join("\n")}\n` +
    `${options.fence}\n` +
    `</mux-file>`
  );
}

/**
 * The block for the requested lines (from `startLine`) that fits `room` bytes: as many lines as
 * fit the line, per-file and room budgets, with its truncated note counted, or null when not one
 * line fits. Cutting to fit, rather than dropping the block, keeps the user's mention visible.
 */
function fitMuxFileBlock(
  filePath: string,
  requested: readonly string[],
  startLine: number,
  room: number
): string | null {
  const capped = requested.slice(0, MAX_LINES_PER_FILE);
  const lines = capped.map(truncateLine);
  const longestBacktickRun = Math.max(
    0,
    ...lines.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length))
  );
  // A fence longer than any backtick run in the content, so the file cannot close it.
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  const prefixBytes = [0];
  for (const line of lines) {
    prefixBytes.push(prefixBytes[prefixBytes.length - 1] + Buffer.byteLength(line, "utf8"));
  }

  for (let shown = lines.length; shown >= Math.min(1, lines.length); shown--) {
    const contentBytes = prefixBytes[shown] + Math.max(0, shown - 1);
    if (contentBytes > MAX_BYTES_PER_FILE) continue;
    const truncated =
      requested.length > capped.length ||
      shown < lines.length ||
      lines.slice(0, shown).some((line, index) => line !== capped[index]);
    const rangeLabel = shown === 0 ? "empty" : `L${startLine}-L${startLine + shown - 1}`;
    const frame = renderMuxFileBlock({ filePath, rangeLabel, fence, lines: [], truncated });
    if (Buffer.byteLength(frame, "utf8") + contentBytes > room) continue;
    return renderMuxFileBlock({
      filePath,
      rangeLabel,
      fence,
      lines: lines.slice(0, shown),
      truncated,
    });
  }
  return null;
}

/**
 * What a mentioned file gives: its whole text, the lines a range names in a file over 1 MB, "too
 * big" for a file over 1 MB that a mention without a range names, or "nothing" when the file
 * cannot be read or the range starts past its end.
 */
type MentionRead = { content: string } | { lines: string[] } | "too big" | "nothing";

/**
 * Lines `first`..`last` of a file fed chunk by chunk, keeping KEPT_LINE_UNITS of each. Lines
 * before `first` are counted, not kept, so a range deep in a big file costs no memory.
 */
function lineWindow(first: number, last: number) {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let lineNumber = 1;
  let current = "";
  return {
    lines,
    /** Feeds one chunk, up to the end of line `last`. */
    take(chunk: Uint8Array): void {
      // The rest of the current line, then one piece per newline: each starts a line.
      for (const [index, piece] of decoder.decode(chunk, { stream: true }).split("\n").entries()) {
        if (index > 0) {
          if (lineNumber >= first) lines.push(current);
          current = "";
          lineNumber += 1;
        }
        if (lineNumber > last) return;
        current += piece.slice(0, KEPT_LINE_UNITS - current.length);
      }
    },
    /** True once line `last` has ended, with `lines` complete. */
    get done(): boolean {
      return lineNumber > last;
    },
    /** Ends the file: its last line joins the window, or null when it ended before `first`. */
    end(): string[] | null {
      if (lineNumber < first) return null;
      lines.push(current);
      return lines;
    },
  };
}

/** The stream's chunks; leaving a loop over them early cancels the stream. */
async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel();
  }
}

/**
 * Read a mentioned file. Only a regular file is read (a FIFO's open would block forever, a
 * device never ends), at most MAX_FILE_SIZE bytes of it whole; past that, a mention with a
 * range streams just its lines.
 */
async function readMentionedFile(
  runtime: Runtime,
  filePath: string,
  mention: AtMention
): Promise<MentionRead> {
  try {
    const chunks = chunksOf(runtime.readFile(filePath, undefined, { requireRegularFile: true }));
    const head: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of chunks) {
      head.push(chunk);
      size += chunk.byteLength;
      if (size > MAX_FILE_SIZE) {
        return mention.range ? await readRange(head, chunks, mention.range) : "too big";
      }
    }
    return { content: new TextDecoder().decode(Buffer.concat(head)) };
  } catch {
    return "nothing";
  }
}

/** The chunks already read, then the rest of the stream. */
async function* thenRest(
  head: readonly Uint8Array[],
  rest: AsyncGenerator<Uint8Array>
): AsyncGenerator<Uint8Array> {
  yield* head;
  yield* rest;
}

/** The lines a range names in a file over 1 MB: from the bytes read so far, then the rest. */
async function readRange(
  head: readonly Uint8Array[],
  rest: AsyncGenerator<Uint8Array>,
  range: AtMentionLineRange
): Promise<MentionRead> {
  // One line past the 500 kept, so a longer range reads as truncated.
  const window = lineWindow(
    range.startLine,
    Math.min(range.endLine, range.startLine + MAX_LINES_PER_FILE)
  );
  for await (const chunk of thenRest(head, rest)) {
    window.take(chunk);
    if (window.done) return { lines: window.lines };
  }
  const lines = window.end();
  return lines === null ? "nothing" : { lines };
}

/**
 * Result of materializing a single @file mention.
 */
export interface MaterializedFileMention {
  /** The @mention token (e.g., "src/foo.ts#L1-20"); "" for the note on mentions past the cap. */
  token: string;
  /** Resolved absolute path (for recordFileState); "" for the note on mentions past the cap. */
  resolvedPath: string;
  /** The rendered <mux-file> block, or a one-line note where content is left out. */
  block: string;
  /** File content (for recordFileState). Only set when the whole file was read. */
  content?: string;
  /** File modification time in ms (for recordFileState). Only set when content is. */
  modifiedTimeMs?: number;
}

/**
 * Materialize @file mentions from a single user message into persisted snapshot blocks.
 *
 * This reads files and produces stable <mux-file> blocks that are persisted to history
 * at send time (AgentSession.materializeFileAtMentionsSnapshot). This is the ONLY path
 * that expands @file mentions — there is no request-time injection, so the provider
 * request stays a pure function of chat.jsonl. Persisting the snapshot also means:
 * 1. Future sends don't re-read the same files (prompt-cache stability)
 * 2. File changes are detected via recordFileState and surfaced as <system-file-update> notices
 *
 * Old histories that predate send-time materialization keep their @mentions as plain
 * text; they still build valid requests, just without injected file content.
 *
 * A mention that resolves to no readable file inside the workspace stays plain text (the
 * pasted text stays verbatim). A file over 1 MB without a range, and mentions past the cap,
 * get a one-line note instead, so the model learns what was left out.
 *
 * @returns Array of materialized mentions (may be empty if no valid @file mentions found)
 */
export async function materializeFileAtMentions(
  messageText: string,
  options: {
    runtime: Runtime;
    workspacePath: string;
  }
): Promise<MaterializedFileMention[]> {
  const results: MaterializedFileMention[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let attempted = 0;
  let pastCap = 0;
  const push = (result: MaterializedFileMention): void => {
    const bytes = Buffer.byteLength(result.block, "utf8");
    if (bytes > MAX_TOTAL_BYTES - totalBytes) return;
    results.push(result);
    totalBytes += bytes;
  };

  for (const mention of extractAtMentions(messageText)) {
    const target = resolveWorkspaceFilePath(options.runtime, options.workspacePath, mention.path);
    const readable = !mention.rangeError && target.inside;
    // One file under several spellings (`a.ts`, `./a.ts`, `src/../a.ts`) is one mention.
    const lines = mention.range ? `${mention.range.startLine}-${mention.range.endLine}` : "";
    const key = readable ? `${target.resolved}#${lines}` : `token:${mention.token}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // The cap counts attempts, valid or not, so a message of many @words reads few paths.
    if (attempted === MAX_MENTION_FILES) {
      pastCap += 1;
      continue;
    }
    attempted += 1;
    if (!readable) continue;

    let stat;
    try {
      const inside = await isInsideWorkspaceOnceLinksAreFollowed(
        options.runtime,
        options.workspacePath,
        target.resolved
      );
      if (!inside) continue;
      stat = await options.runtime.stat(target.resolved);
    } catch {
      continue;
    }

    const read = await readMentionedFile(options.runtime, target.resolved, mention);
    if (read === "nothing") continue;
    if (read === "too big") {
      push({
        token: mention.token,
        resolvedPath: target.resolved,
        block: `<mux-file path="${escapeAttribute(mention.path)}" omitted="larger than 1 MB; mention a line range" />`,
      });
      continue;
    }

    const requestedStart = mention.range?.startLine ?? 1;
    let requested: string[];
    if ("content" in read) {
      const all = read.content === "" ? [] : read.content.split("\n");
      if (all.length > 0 && requestedStart > all.length) continue;
      requested = all.slice(requestedStart - 1, mention.range?.endLine ?? all.length);
    } else {
      requested = read.lines;
    }
    requested = requested.map((line) => line.replace(/\r$/, ""));
    // A NUL byte marks a binary file: injecting it would only feed the model noise.
    if (("content" in read ? read.content : requested.join("\n")).includes("\u0000")) continue;

    const block = fitMuxFileBlock(
      mention.path,
      requested,
      requestedStart,
      MAX_TOTAL_BYTES - totalBytes
    );
    if (block === null) continue;
    push({
      token: mention.token,
      resolvedPath: target.resolved,
      block,
      ...("content" in read
        ? { content: read.content, modifiedTimeMs: stat.modifiedTime.getTime() }
        : {}),
    });
  }

  if (pastCap > 0) {
    push({
      token: "",
      resolvedPath: "",
      block: `<mux-file omitted="${pastCap} more @mentions; at most ${MAX_MENTION_FILES} are read" />`,
    });
  }
  return results;
}
