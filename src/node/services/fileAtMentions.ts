import * as fs from "fs/promises";
import * as path from "path";

import { extractAtMentions, type AtMention } from "@/common/utils/atMentions";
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
const KEPT_LINE_UNITS = MAX_LINE_BYTES + 4;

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

function isAbsolutePathAny(filePath: string): boolean {
  if (filePath.startsWith("/") || filePath.startsWith("\\")) return true;
  // Windows drive letter paths (e.g., C:\foo or C:/foo)
  return /^[A-Za-z]:[\\/]/.test(filePath);
}

/** True when a path relative to the root leaves it. `..notes.md` is a name inside the root. */
function leavesRoot(relative: string, pathModule: typeof path.posix): boolean {
  return (
    relative === ".." || relative.startsWith(`..${pathModule.sep}`) || pathModule.isAbsolute(relative)
  );
}

/**
 * The mention's path resolved against the workspace root, or null when it is absolute,
 * home-relative, the root itself, or outside the root as spelled. Links are checked later.
 */
function resolveWorkspaceFilePath(
  runtime: Runtime,
  workspacePath: string,
  filePath: string
): string | null {
  if (isAbsolutePathAny(filePath) || filePath.startsWith("~")) return null;

  // SSH uses POSIX paths; local runtime can use the platform resolver.
  const pathModule = runtime instanceof SSHRuntime ? path.posix : path;
  const cleaned = runtime instanceof SSHRuntime ? filePath.replace(/\\/g, "/") : filePath;

  const resolved = pathModule.resolve(workspacePath, cleaned);
  const relative = pathModule.relative(workspacePath, resolved);
  return relative === "" || leavesRoot(relative, pathModule) ? null : resolved;
}

/**
 * True when the file lies inside the workspace once links are followed, so a link out of the
 * root injects nothing. A host-local runtime asks the host's realpath, which needs no command;
 * any other runtime runs the containment probe. A path that resolves to nothing, and a probe
 * that fails, read as outside.
 */
async function isInsideWorkspaceOnceLinksAreFollowed(
  runtime: Runtime,
  workspacePath: string,
  filePath: string
): Promise<boolean> {
  try {
    if (runtime.location !== "local") {
      return (await inspectContainmentOnRuntime(runtime, workspacePath, filePath)).withinRoot;
    }
    const [root, real] = await Promise.all([fs.realpath(workspacePath), fs.realpath(filePath)]);
    return !leavesRoot(path.relative(root, real), path);
  } catch {
    return false;
  }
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
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) return line;
  let bytes = 0;
  let end = 0;
  for (const character of line) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > MAX_LINE_BYTES) break;
    end += character.length;
  }
  return line.slice(0, end);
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
    return renderMuxFileBlock({ filePath, rangeLabel, fence, lines: lines.slice(0, shown), truncated });
  }
  return null;
}

type MentionRead =
  | { kind: "whole"; content: string }
  | { kind: "window"; lines: string[]; pastEnd: boolean }
  | { kind: "too-big" };

/**
 * Stream lines `first`..`last` of a file, keeping KEPT_LINE_UNITS of each, after the bytes
 * already read. Lines before `first` are only counted, so a range deep in a big file costs no
 * memory, and the read stops once it has passed `last`.
 */
async function readLineWindow(
  head: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: number,
  last: number
): Promise<{ lines: string[]; pastEnd: boolean }> {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let lineNumber = 1;
  let current = "";
  const take = (text: string): boolean => {
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      const inWindow = lineNumber >= first;
      if (inWindow && current.length < KEPT_LINE_UNITS) {
        const piece = newline === -1 ? text.slice(from) : text.slice(from, newline);
        current += piece.slice(0, KEPT_LINE_UNITS - current.length);
      }
      if (newline === -1) return false;
      if (inWindow) lines.push(current);
      current = "";
      lineNumber += 1;
      from = newline + 1;
      if (lineNumber > last) return true;
    }
  };
  for (const chunk of head) {
    if (take(decoder.decode(chunk, { stream: true }))) return { lines, pastEnd: false };
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (take(decoder.decode(value, { stream: true }))) return { lines, pastEnd: false };
  }
  take(decoder.decode());
  if (lineNumber >= first) lines.push(current);
  return { lines, pastEnd: lineNumber < first };
}

/**
 * Read a mentioned file. Only a regular file is read (a FIFO's open would block forever, a
 * device never ends), at most MAX_FILE_SIZE bytes of it whole; past that, a mention with a
 * range streams just its lines. Returns null when the file cannot be read.
 */
async function readMentionedFile(
  runtime: Runtime,
  filePath: string,
  mention: AtMention
): Promise<MentionRead | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = runtime.readFile(filePath, undefined, { requireRegularFile: true }).getReader();
    const head: Uint8Array[] = [];
    let size = 0;
    while (size <= MAX_FILE_SIZE) {
      const { done, value } = await reader.read();
      if (done) return { kind: "whole", content: new TextDecoder().decode(Buffer.concat(head)) };
      head.push(value);
      size += value.byteLength;
    }
    if (!mention.range) return { kind: "too-big" };
    const { startLine, endLine } = mention.range;
    // One line past the 500 kept, so a longer range reads as truncated.
    const last = Math.min(endLine, startLine + MAX_LINES_PER_FILE);
    return { kind: "window", ...(await readLineWindow(head, reader, startLine, last)) };
  } catch {
    return null;
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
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
    const resolvedPath = mention.rangeError
      ? null
      : resolveWorkspaceFilePath(options.runtime, options.workspacePath, mention.path);
    // One file under several spellings (`a.ts`, `./a.ts`, `src/../a.ts`) is one mention.
    const lines = mention.range ? `${mention.range.startLine}-${mention.range.endLine}` : "";
    const key = resolvedPath === null ? `token:${mention.token}` : `${resolvedPath}#${lines}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // The cap counts attempts, valid or not, so a message of many @words reads few paths.
    if (attempted === MAX_MENTION_FILES) {
      pastCap += 1;
      continue;
    }
    attempted += 1;

    if (resolvedPath === null) continue;
    if (
      !(await isInsideWorkspaceOnceLinksAreFollowed(
        options.runtime,
        options.workspacePath,
        resolvedPath
      ))
    ) {
      continue;
    }

    let stat;
    try {
      stat = await options.runtime.stat(resolvedPath);
    } catch {
      continue;
    }

    const read = await readMentionedFile(options.runtime, resolvedPath, mention);
    if (read === null) continue;
    if (read.kind === "too-big") {
      push({
        token: mention.token,
        resolvedPath,
        block: `<mux-file path="${escapeAttribute(mention.path)}" omitted="larger than 1 MB; mention a line range" />`,
      });
      continue;
    }

    const requestedStart = mention.range?.startLine ?? 1;
    let requested: string[];
    if (read.kind === "whole") {
      const all = read.content === "" ? [] : read.content.split("\n");
      if (all.length > 0 && requestedStart > all.length) continue;
      requested = all.slice(requestedStart - 1, mention.range?.endLine ?? all.length);
    } else {
      if (read.pastEnd) continue;
      requested = read.lines;
    }
    requested = requested.map((line) => line.replace(/\r$/, ""));
    // A NUL byte marks a binary file: injecting it would only feed the model noise.
    if ((read.kind === "whole" ? read.content : requested.join("\n")).includes("\u0000")) continue;

    const block = fitMuxFileBlock(
      mention.path,
      requested,
      requestedStart,
      MAX_TOTAL_BYTES - totalBytes
    );
    if (block === null) continue;
    push({
      token: mention.token,
      resolvedPath,
      block,
      ...(read.kind === "whole"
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
