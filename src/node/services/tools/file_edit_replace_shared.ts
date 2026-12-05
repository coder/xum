/**
 * Shared implementation for file edit replace tools
 *
 * These helpers are used by both string-based and line-based replace tools,
 * providing the core logic while keeping the tool definitions simple for AI providers.
 */

import {
  EDIT_FAILED_NOTE_PREFIX,
  NOTE_READ_FILE_FIRST_RETRY,
  type FileEditReplaceStringToolArgs,
} from "@/common/types/tools";

import { convertNewlines, detectFileEol, normalizeNewlinesToLF } from "./eol";

interface OperationMetadata {
  edits_applied: number;
  lines_replaced?: number;
  line_delta?: number;
}

export interface OperationResult {
  success: true;
  newContent: string;
  metadata: OperationMetadata;
}

export interface OperationError {
  success: false;
  error: string;
  note?: string; // Agent-only message (not displayed in UI)
}

export type OperationOutcome = OperationResult | OperationError;

// Re-export schema-derived types for backward compatibility.
// Local code previously imported StringReplaceArgs from this module.
export type StringReplaceArgs = FileEditReplaceStringToolArgs;

const MAX_WHITESPACE_HINT_TOKENS = 200;

/**
 * The agent-note hint for a search string that is missing from the file only because its
 * whitespace differs (#2732): tabs vs spaces, trailing spaces or line breaks. It names the
 * 1-based line where the whitespace-insensitive match starts, so the model can copy the exact
 * text. The edit itself stays exact: the hint never applies the near match.
 */
export function whitespaceMismatchHint(content: string, needle: string): string | undefined {
  // Without whitespace the needle is a literal that the exact search already missed.
  if (!/\s/u.test(needle) || needle.trim() === "") return undefined;
  const tokens = needle.trim().split(/\s+/u);
  // The search costs about file length x token count on a failed edit, so a huge needle gets the
  // generic note instead of a slow (or stack-overflowing) regex.
  if (tokens.length > MAX_WHITESPACE_HINT_TOKENS) return undefined;
  // Each whitespace run in the needle may be any whitespace (or none) in the file. Tokens hold
  // no whitespace, so no two `\s*` are adjacent.
  const pattern = new RegExp(tokens.map(escapeRegExp).join("\\s*"), "gu");
  const match = pattern.exec(content);
  if (match === null) return undefined;
  // Two near matches: naming the first could send the retry to the wrong block. The search for
  // the second starts one character in, so one that overlaps the first (`a a` in `aaa`) counts.
  pattern.lastIndex = match.index + 1;
  if (pattern.exec(content) !== null) return undefined;
  const line = content.slice(0, match.index).split("\n").length;
  return `It matches the text at line ${line} only when whitespace is ignored: the indentation (tabs vs spaces), trailing spaces or line breaks differ. Read the file around line ${line}, copy its exact whitespace, then retry.`;
}

function oldStringNotFoundNote(content: string, oldString: string): string {
  const next = whitespaceMismatchHint(content, oldString) ?? NOTE_READ_FILE_FIRST_RETRY;
  return `${EDIT_FAILED_NOTE_PREFIX} The old_string does not exist in the file. ${next}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// One line break of the file, whole: a `\r\n`, or a `\r` or `\n` that is not half of one.
const LINE_BREAK = String.raw`(?:\r\n|\r(?!\n)|(?<!\r)\n)`;

/**
 * The copies of `text` in a file, wherever each of its line breaks (`\r\n`, `\r` or `\n`) stands
 * for any one break of the file (#1580): LF text matches a CRLF file, a line copied with its
 * `\r` matches the whole `\r\n`, and no match starts or ends inside a `\r\n`. Global, so
 * `lastIndex` steps through the copies.
 */
export function anyBreakPattern(text: string): RegExp {
  return new RegExp(
    normalizeNewlinesToLF(text).split("\n").map(escapeRegExp).join(LINE_BREAK),
    "g"
  );
}

/**
 * Handle string-based replacement
 */
export function handleStringReplace(
  args: StringReplaceArgs,
  originalContent: string
): OperationOutcome {
  const replaceCount = args.replace_count ?? 1;
  const pattern = anyBreakPattern(args.old_string);
  const replacement = convertNewlines(args.new_string, detectFileEol(originalContent));

  const first = pattern.exec(originalContent);
  if (first === null) {
    return {
      success: false,
      error: "old_string not found in file. The text to replace must exist in the file.",
      note: oldStringNotFoundNote(originalContent, args.old_string),
    };
  }
  // The copies replace_count counts, left to right without overlap.
  const copies = originalContent.split(pattern).length - 1;

  // A count of 1 asks for the one place old_string is: a copy that overlaps it (`aa` twice in
  // `aaa`) is a second place too, so the search for one starts a character after the first.
  pattern.lastIndex = first.index + 1;
  if (replaceCount === 1 && pattern.exec(originalContent) !== null) {
    return {
      success: false,
      error: `old_string matches more than one place in the file (${copies} without counting overlaps). Either expand the context to make it unique or set replace_count to -1 to replace every copy.`,
      note: `${EDIT_FAILED_NOTE_PREFIX} The old_string matched more than one location. Add more surrounding context to make it unique, or set replace_count=-1 to replace all occurrences.`,
    };
  }

  if (replaceCount > copies) {
    return {
      success: false,
      error: `replace_count is ${replaceCount} but old_string only appears ${copies} time(s) in the file.`,
      note: `${EDIT_FAILED_NOTE_PREFIX} The replace_count=${replaceCount} is too high. Retry with replace_count=${copies} or -1.`,
    };
  }

  // The replacement goes in as a literal (no `$&`), and the copies are found in the original text,
  // so matching never resumes inside just-inserted text when new_string contains old_string.
  const limit = replaceCount === -1 ? copies : replaceCount;
  let replaced = 0;
  const newContent = originalContent.replace(pattern, (copy) => {
    if (replaced === limit) return copy;
    replaced++;
    return replacement;
  });

  return {
    success: true,
    newContent,
    metadata: {
      edits_applied: replaced,
    },
  };
}
