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
import { findOccurrenceOffsets } from "@/common/utils/occurrenceOffsets";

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
  // Checking a place costs a step per token, and a file can hold a place at nearly every
  // character, so a huge needle gets the generic note instead of a slow search.
  if (tokens.length > MAX_WHITESPACE_HINT_TOKENS) return undefined;
  const places = loosePlaces(content, tokens);
  // Two near matches: naming the first could send the retry to the wrong block. Places that
  // overlap (`a a` in `aaa`) count as two.
  if (places.length !== 1) return undefined;
  const line = content.slice(0, places[0]).split("\n").length;
  return `It matches the text at line ${line} only when whitespace is ignored: the indentation (tabs vs spaces), trailing spaces or line breaks differ. Read the file around line ${line}, copy its exact whitespace, then retry.`;
}

/**
 * Every place (an index into the file, ascending) where the tokens follow one another with any
 * whitespace or none between them. Tokens are not empty and hold no whitespace, so a place is the
 * joined tokens found in the file's text with its whitespace taken out, where the file has
 * whitespace inside that stretch only where a token starts. Knuth-Morris-Pratt finds every copy
 * of the joined tokens in one pass however they repeat, and each copy takes a step per token to
 * check, so a crafted file and needle cannot make the search re-read the file once per character
 * (Codex security review: 14 s on a 1 MiB file; under 0.5 s now). It collects every place, not
 * the first two: a copy that fails costs as much as one that counts, so stopping early would
 * not bound the search.
 */
function loosePlaces(content: string, tokens: readonly string[]): number[] {
  const joined = tokens.join("");
  // Where each token starts in `joined`: the only places inside a copy where the file may hold
  // whitespace (whitespace after the copy is outside it).
  const tokenStarts: number[] = [];
  let length = 0;
  for (const token of tokens) {
    tokenStarts.push(length);
    length += token.length;
  }
  const file = squeezeWhitespace(content);
  const places: number[] = [];
  // The first run of the file's other text that starts after the copy's first character. Past
  // the last run, runStarts reads undefined, which passes no comparison.
  let run = 0;
  for (const start of findOccurrenceOffsets(file.text, joined)) {
    while (file.runStarts[run] <= start) run++;
    // Pass each run that starts where a token starts, in order.
    let inside = run;
    for (const tokenStart of tokenStarts) {
      if (file.runStarts[inside] === start + tokenStart) inside++;
    }
    // A run left inside the copy starts inside a token: the copy spans two words of the file.
    if (file.runStarts[inside] < start + joined.length) continue;
    places.push(file.runAt[run - 1] + start - file.runStarts[run - 1]);
  }
  return places;
}

/**
 * The file's text with its whitespace taken out, and the runs of the rest: runStarts[r] is where
 * run r starts in that text, runAt[r] where in the file.
 */
function squeezeWhitespace(content: string): {
  text: string;
  runStarts: number[];
  runAt: number[];
} {
  const runStarts = [0];
  const runAt = [0];
  let removed = 0;
  for (const space of content.matchAll(/\s+/gu)) {
    removed += space[0].length;
    runStarts.push(space.index + space[0].length - removed);
    runAt.push(space.index + space[0].length);
  }
  return { text: content.replace(/\s+/gu, ""), runStarts, runAt };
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
