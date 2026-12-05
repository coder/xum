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
  // A needle without whitespace is one token, a literal the exact search already missed, so it
  // has no place here either. One of whitespace only has no token, and so no place.
  const tokens = needle.match(/\S+/gu);
  if (tokens === null) return undefined;
  // The search costs about file length x token count on a failed edit, so a huge needle gets the
  // generic note instead of a slow search.
  if (tokens.length > MAX_WHITESPACE_HINT_TOKENS) return undefined;
  const first = looseIndex(content, tokens, 0);
  if (first === -1) return undefined;
  // Two near matches: naming the first could send the retry to the wrong block. The search for
  // the second starts one character in, so one that overlaps the first (`a a` in `aaa`) counts.
  if (looseIndex(content, tokens, first + 1) !== -1) return undefined;
  const line = content.slice(0, first).split("\n").length;
  return `It matches the text at line ${line} only when whitespace is ignored: the indentation (tabs vs spaces), trailing spaces or line breaks differ. Read the file around line ${line}, copy its exact whitespace, then retry.`;
}

// A run of whitespace (or none) read from `lastIndex` on: sticky, so it never skips other text.
const WHITESPACE_RUN = /\s*/y;

/**
 * The first index from `from` on where the tokens follow one another with any whitespace (or
 * none) between them, or -1. There is at least one token, and none is empty or holds whitespace.
 * They are searched for as text, not as a pattern: V8 refuses a pattern that holds a word of some
 * 40 000 characters.
 */
function looseIndex(content: string, tokens: readonly string[], from: number): number {
  const [head, ...rest] = tokens;
  // `++start`: the next search starts one character on, so places that overlap count.
  for (
    let start = content.indexOf(head, from);
    start >= 0;
    start = content.indexOf(head, ++start)
  ) {
    let at = start + head.length;
    const fits = rest.every((token) => {
      WHITESPACE_RUN.lastIndex = at;
      WHITESPACE_RUN.exec(content);
      at = WHITESPACE_RUN.lastIndex + token.length;
      return content.startsWith(token, WHITESPACE_RUN.lastIndex);
    });
    if (fits) return start;
  }
  return -1;
}

/** A refused edit: its error, and the agent note that the file is unchanged and what to do next. */
function editFailed(error: string, next: string): OperationError {
  return { success: false, error, note: `${EDIT_FAILED_NOTE_PREFIX} ${next}` };
}

/**
 * A file's text with each line break (`\r\n`, or a `\r` or `\n` alone) read as one `\n` (#1580),
 * so a needle's LF text found in it matches any break of the file and never starts or ends
 * inside a `\r\n`. A needle is searched for as text, never compiled into a pattern: its size is
 * the model's to choose.
 */
export interface LineBreakView {
  text: string;
  /** The file's index for an index of `text`; ask in increasing order, it walks the file once. */
  at: (index: number) => number;
}

export function lineBreakView(content: string): LineBreakView {
  // Where each `\r\n` sits in `text`: the k-th one is k characters left of its place in the file.
  const pairs = Array.from(content.matchAll(/\r\n/g), (pair, k) => pair.index - k);
  let passed = 0;
  return {
    text: normalizeNewlinesToLF(content),
    at: (index) => {
      // Past the last pair, `pairs[passed]` is undefined and the comparison false.
      while (pairs[passed] < index) passed++;
      return index + passed;
    },
  };
}

/**
 * Handle string-based replacement
 */
export function handleStringReplace(
  args: StringReplaceArgs,
  originalContent: string
): OperationOutcome {
  const replaceCount = args.replace_count ?? 1;
  const file = lineBreakView(originalContent);
  const needle = normalizeNewlinesToLF(args.old_string);
  const replacement = convertNewlines(args.new_string, detectFileEol(originalContent));

  // The text around the copies replace_count counts, left to right without overlap.
  const parts = file.text.split(needle);
  const copies = parts.length - 1;
  if (copies === 0) {
    return editFailed(
      "old_string not found in file. The text to replace must exist in the file.",
      `The old_string does not exist in the file. ${whitespaceMismatchHint(originalContent, args.old_string) ?? NOTE_READ_FILE_FIRST_RETRY}`
    );
  }

  // A count of 1 asks for the one place old_string is: a copy that overlaps it (`aa` twice in
  // `aaa`) is a second place too, so the search for one starts a character after the first.
  if (replaceCount === 1 && file.text.includes(needle, parts[0].length + 1)) {
    return editFailed(
      `old_string matches more than one place in the file (${copies} without counting overlaps). Either expand the context to make it unique or set replace_count to -1 to replace every copy.`,
      "The old_string matched more than one location. Add more surrounding context to make it unique, or set replace_count=-1 to replace all occurrences."
    );
  }

  if (replaceCount > copies) {
    return editFailed(
      `replace_count is ${replaceCount} but old_string only appears ${copies} time(s) in the file.`,
      `The replace_count=${replaceCount} is too high. Retry with replace_count=${copies} or -1.`
    );
  }

  // The file's own text up to each replaced copy, then the replacement as a literal; the copies
  // are found in the original text, so none is found inside a replacement that holds old_string.
  const replaced = parts.slice(0, replaceCount === -1 ? copies : replaceCount);
  let newContent = "";
  let at = 0;
  for (const part of replaced) {
    newContent += originalContent.slice(file.at(at), file.at(at + part.length)) + replacement;
    at += part.length + needle.length;
  }
  newContent += originalContent.slice(file.at(at));

  return {
    success: true,
    newContent,
    metadata: {
      edits_applied: replaced.length,
    },
  };
}
