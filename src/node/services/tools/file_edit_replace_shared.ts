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

import { convertNewlines, detectFileEol, type FileEol } from "./eol";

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
 * A file's text with every line break spelled the file's way (`eol`: CRLF when it has one, else
 * LF), so a needle spelled that way, found in it, matches any break of the file (#1580) and never
 * starts or ends inside a `\r\n`. A needle is searched for as text, never compiled into a
 * pattern: its size is the model's to choose.
 */
export interface LineBreakView {
  eol: FileEol;
  text: string;
  /**
   * Turns `parts` (the text before, between and after copies `gap` characters long, in order) into
   * the file's own text, in place: each break the file spells otherwise is spelled back, and one
   * inside a copy goes with the copy.
   */
  restore: (parts: string[], gap: number) => void;
}

// The breaks a file of each style spells otherwise, one character each: a lone `\r` or `\n` in a
// CRLF file, and a `\r` in an LF file (which has no `\r\n`).
const OTHER_BREAKS: Record<FileEol, RegExp> = { "\r\n": /\r(?!\n)|(?<!\r)\n/, "\n": /\r/ };

export function lineBreakView(content: string): LineBreakView {
  const eol = detectFileEol(content);
  // The file between the breaks it spells otherwise. A file that spells every break one way is
  // one run, its own text, and `restore` has nothing to do (Codex security review: a view that
  // spelled every break as LF cost a 1 MiB CRLF file 2 to 4 times what main's search took).
  const runs = content.split(OTHER_BREAKS[eol]);
  return {
    eol,
    text: runs.join(eol),
    restore: (parts, gap) => {
      let k = 0;
      // Where parts[k] starts in `text`, and parts[k] up to `from` as the file spells it.
      let start = 0;
      let done = "";
      let from = 0;
      // Where the next other break is in `text`, and in the file.
      let at = 0;
      let atFile = 0;
      for (let i = 0; i !== runs.length - 1; i++) {
        at += runs[i].length;
        atFile += runs[i].length;
        // Finish the parts, and pass the copies, that end before it.
        while (start + parts[k].length + gap <= at) {
          start += parts[k].length + gap;
          parts[k] = done + parts[k].slice(from);
          k++;
          done = "";
          from = 0;
        }
        if (at < start + parts[k].length) {
          done += parts[k].slice(from, at - start) + content[atFile];
          from = at - start + eol.length;
        }
        at += eol.length;
        atFile++;
      }
      parts[k] = done + parts[k].slice(from);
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
  const needle = convertNewlines(args.old_string, file.eol);
  const replacement = convertNewlines(args.new_string, file.eol);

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

  // The copies past replace_count stay, with the text between them, in the last part. Then each
  // part reads as the file does, and one join puts the replacement between them, as main's split
  // and join does (Codex security review: a `+=` per copy took 98 MiB on a megabyte of copies).
  // The copies are found in the original text, so none is found inside a replacement that holds
  // old_string.
  const replaced = replaceCount === -1 ? copies : replaceCount;
  parts[replaced] = parts.slice(replaced).join(needle);
  parts.length = replaced + 1;
  file.restore(parts, needle.length);

  return {
    success: true,
    newContent: parts.join(replacement),
    metadata: {
      edits_applied: replaced,
    },
  };
}
