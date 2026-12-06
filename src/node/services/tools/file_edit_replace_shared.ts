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
import { occurrenceOffsets } from "@/common/utils/occurrenceOffsets";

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
// A step is one token of one copy checked. Past the budget the note is the generic one; within
// it the slowest 1 MiB file found takes about 0.1 s on Node 24. Decision by Thomas Kosiewski
// (GitHub ThomasK33), 2026-12-06.
const WHITESPACE_HINT_STEP_BUDGET = 4_000_000;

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
  // Checking a place costs a step per token, so a huge needle gets the generic note.
  if (tokens.length > MAX_WHITESPACE_HINT_TOKENS) return undefined;
  const place = nearMatchPlace(content, tokens);
  if (place === undefined) return undefined;
  const line = content.slice(0, place).split("\n").length;
  return `It matches the text at line ${line} only when whitespace is ignored: the indentation (tabs vs spaces), trailing spaces or line breaks differ. Read the file around line ${line}, copy its exact whitespace, then retry.`;
}

/**
 * The one place (an index into the file) where the tokens follow one another with any whitespace
 * or none between them; undefined for no place, for two, and for a search past its step budget.
 * Tokens are not empty and hold no whitespace, so a place is a copy of the joined tokens in the
 * file's text with its whitespace taken out, where the file has whitespace inside that copy only
 * where a token starts. Knuth-Morris-Pratt finds the copies in one pass however they repeat, and
 * checking a copy takes a step per token. A crafted file holds a copy at nearly every character,
 * each failing or each a place (Codex security review: 14 s, then 0.9 s and 62 MiB, on 1 MiB), so
 * the search stops at the second place, and at the step budget before it.
 */
function nearMatchPlace(content: string, tokens: readonly string[]): number | undefined {
  const joined = tokens.join("");
  // Where each token after the first starts in `joined`: the only places inside a copy where the
  // file may hold whitespace (whitespace before or after the copy is outside it).
  const tokenStarts: number[] = [];
  let length = tokens[0].length;
  for (const token of tokens.slice(1)) {
    tokenStarts.push(length);
    length += token.length;
  }
  const file = squeezeWhitespace(content);
  let place: number | undefined;
  let steps = 0;
  for (const start of occurrenceOffsets(file.units, joined)) {
    if (steps + tokens.length > WHITESPACE_HINT_STEP_BUDGET) return undefined;
    steps += tokens.length;
    // The whitespace inside the copy, less the whitespace where its tokens start: what is left
    // lies inside a token, so the copy spans two words of the file.
    let misplaced = file.removed[start + joined.length - 1] - file.removed[start];
    for (const tokenStart of tokenStarts) {
      misplaced -= file.removed[start + tokenStart] - file.removed[start + tokenStart - 1];
    }
    if (misplaced !== 0) continue;
    // Two near matches: naming the first could send the retry to the wrong block. Places that
    // overlap (`a a` in `aaa`) count as two.
    if (place !== undefined) return undefined;
    place = start + file.removed[start];
  }
  return place;
}

/**
 * The file's UTF-16 units with its whitespace taken out, and for each how many whitespace units
 * the file holds before it: two typed arrays the size of the file, and no object per whitespace
 * run (Codex security review: a number pair and a match per run took 67 MB on 1 MiB of `a `).
 */
function squeezeWhitespace(content: string): { units: Uint16Array; removed: Int32Array } {
  const units = new Uint16Array(content.length);
  const removed = new Int32Array(content.length);
  // A sticky test reads one unit and builds nothing; every whitespace character is one unit.
  const whitespace = /\s/y;
  let kept = 0;
  for (let at = 0; at !== content.length; at++) {
    whitespace.lastIndex = at;
    if (whitespace.test(content)) continue;
    units[kept] = content.charCodeAt(at);
    removed[kept] = at - kept;
    kept++;
  }
  return { units: units.subarray(0, kept), removed };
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

// Where `lineBreakView` puts the pair after the last one: beyond any string's length, and a small
// integer, which keeps `at` on integer arithmetic (Infinity made it about twice as slow).
const NO_MORE_PAIRS = 1_073_741_823;

export function lineBreakView(content: string): LineBreakView {
  // Neither the text nor `at` keeps anything per pair, and no regex replaces a million of them
  // (Codex security review: an array of every `\r\n` and two replaces took 43 MiB on a 1 MiB
  // file of CRLF). `at` reads the pairs one at a time from a global regex's `lastIndex`, so a
  // file without one costs a single native scan.
  const pairs = /\r\n/g;
  // Past the last pair the regex would start over, so it is never tested again.
  const nextPairEnd = () => (pairs.test(content) ? pairs.lastIndex : NO_MORE_PAIRS);
  let passed = 0;
  let pairEnd = nextPairEnd();
  return {
    text: content.split("\r\n").join("\n").split("\r").join("\n"),
    at: (index) => {
      // A pair is two characters of the file and one of `text`, `passed` characters to the left.
      while (pairEnd - 2 - passed < index) {
        passed++;
        pairEnd = nextPairEnd();
      }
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

  // Each part before a replaced copy becomes the file's own text it covers, the rest of the file
  // follows the last one, and one join puts the replacement between them, as main's split and
  // join does (Codex security review: a `+=` per copy took 98 MiB on a megabyte of copies). The
  // copies are found in the original text, so none is found inside a replacement that holds
  // old_string.
  const replaced = replaceCount === -1 ? copies : replaceCount;
  let at = 0;
  for (let k = 0; k < replaced; k++) {
    const length = parts[k].length;
    parts[k] = originalContent.slice(file.at(at), file.at(at + length));
    at += length + needle.length;
  }
  parts[replaced] = originalContent.slice(file.at(at));
  parts.length = replaced + 1;

  return {
    success: true,
    newContent: parts.join(replacement),
    metadata: {
      edits_applied: replaced,
    },
  };
}
