/**
 * This oracle owns the promise of the text edit tools, file_edit_replace_string and
 * file_edit_insert: an edit changes only the text it names, in the file's own line endings, and an
 * edit they refuse changes nothing and says why. It is checked on the bytes read back from disk
 * after execute and on its result, and owns `handleStringReplace`, `insertContent`,
 * `createMissingFile`, `decodeEditableText`, the eol helpers and the two tools' argument schemas.
 *
 * ```ts
 * file_edit_replace_string({ path, old_string: "\nfoo", new_string: "" }) // → "a\r\nfoo\r\n" becomes "a\r\n"
 * file_edit_replace_string({ path, old_string: "k", new_string: "X", replace_count: 2 }) // → the first two k of three replaced, edits_applied 2
 * file_edit_replace_string({ path, old_string: "aa", new_string: "X" }) // → refused with an error naming old_string, the file untouched, when it holds "aaa"
 * file_edit_insert({ path, insert_after: "a\nb", content: "X" }) // → X right after the one copy; refused, the path still missing, when there is no file
 * file_edit_replace_string({ path, old_string: "x=1", new_string: "x=2" }) // → refused, every byte kept, when another line is Latin-1
 * ```
 *
 * Why does deleting a CRLF file's line with the usual `"\nfoo"` → `""` leave a bare CR? An exact
 * search finds `\nfoo` as the back half of `\r\nfoo`, so the edit takes the LF and keeps the CR:
 * `"a\r\nfoo\r\n"` becomes `"a\r\r\n"`. Bytes the returned diff never shows go the same way: a
 * lenient UTF-8 read turns a Latin-1 `é` on a line the edit never touched into U+FFFD and drops a
 * leading byte-order mark, and the write keeps both.
 *
 * Four parts make the rules. The LF reading: every `\r\n`, `\r` and `\n` of the file and of the
 * edit text is one line break, and an edit is read on the file's LF text, so a needle never starts
 * or ends inside a CRLF pair. The file's style: new text gets CRLF breaks when the file holds any
 * CRLF, LF otherwise. The one place: a replace_count of 1 and an anchor need exactly one copy, and
 * a copy that overlaps another (`aa` twice in `aaa`) or the same text in a mixed file's other
 * spelling is a second; counts of 2 and more and -1 take copies left to right without overlap.
 * The byte round trip: only UTF-8 text reads and writes back byte for byte.
 *
 * For every text file, whatever its breaks, and every accepted replace, only the matched text
 * changes: the first replace_count copies ("default 1; -1 = all") become new_string in the file's
 * style, every other byte keeps its spelling, and edits_applied counts the copies (for a file that
 * mixes breaks or holds a lone CR, Decision by the oracle program lead under delegation from Thomas
 * Kosiewski (GitHub ThomasK33), 2026-12-06). For every edit the input schema or execute refuses,
 * the path keeps its bytes, its absence or its directory ("EDIT FAILED - file was NOT modified.").
 * For every edit execute refuses, the result is an error result whose error names the cause the
 * model can act on (Decision by the oracle program lead under delegation from Thomas Kosiewski
 * (GitHub ThomasK33), 2026-12-09).
 * For every replace with k copies, replace_count decides acceptance: absent or 1 needs one place,
 * -1 needs k >= 1, a count from 2 needs count <= k. Decision by Thomas Kosiewski (GitHub ThomasK33),
 * 2026-12-05: replace_count 0 or below -1 and an empty old_string are refused, overlapping copies
 * and both spellings of a mixed file count toward the one place, and a lone `\r` is a break. For
 * every insert into an existing file, the content lands immediately before or after its anchor's
 * one place, in the file's style, every other byte kept. For every insert into a missing or empty
 * file, no anchor writes exactly the content and an anchor is refused, the path left missing or
 * empty (the same Decision).
 * For every all-CRLF (or all-LF) file and every accepted edit, written with any breaks, the line
 * ending style survives: no bare CR, no bare LF (PR #1580). For every accepted edit a leading BOM
 * stays, and every file that is not valid UTF-8 is refused untouched, its refusal advising bash
 * (the same Decision). For every needle missing only for its whitespace, the hint names the 1-based
 * start line of its one near match, and no line for zero or two (#2732). Decision by Thomas
 * Kosiewski (GitHub ThomasK33), 2026-12-06: for every needle of more than 200 tokens the note names
 * no line; for every refused edit the hint's search ends within its budget of 4 000 000 steps or
 * gives the generic note, a step being one token of one copy of the needle's tokens, joined, in
 * the file's text without its whitespace, read left to right up to the second near match; and for
 * every argument object the schema refuses, an issue names the field and the rule it broke. For
 * every argument object the schema accepts and every path state, execute returns a result its
 * result schema accepts.
 *
 * The model reads the history's lines, break style, BOM flag and edit text, never production. The
 * driver writes the bytes to a temp file, parses the arguments with the tool's own input schema
 * (the way a model's call arrives), runs execute on a local runtime, and observes the schema's
 * answer and issues, the result and the file read back from disk. The model names a refusal's
 * cause, and the check looks in the error for the words that name it: the missing path, the
 * directory, the size limit, UTF-8, the needle's field and that it is missing or not unique,
 * replace_count, both anchor fields, or the empty file. A file's breaks are all LF, all
 * CRLF, all lone CR, or a mix of CRLF, LF and lone CR. Needles are slices of the file's LF
 * text in every break spelling, slices of its stored text (`\r` included, as file_read shows it),
 * vocabulary, or a huge needle (a call's size is the model's: 200 000 line breaks, or a
 * 50 000-character word), with their whitespace reshaped for the hint. Constructed histories reach
 * the edges: the line-delete idiom, a line copied with its `\r`, an anchor once in each spelling
 * of a mixed file, copies and an anchor in a mixed file that start at a lone LF, a needle across a
 * lone CR, `aa` in `aaa`, a BOM, a Latin-1 byte on another line, counts 0 and -2, an empty
 * old_string over an emoji, a near match that starts with an emoji or whose first word also
 * starts an earlier line, a needle word that the file splits with a space, files of 1 MiB and
 * 1 MiB + 1, a file of one-letter words whose one near match the search reaches at its last step,
 * one copy past it, or a megabyte past it, a new_string holding old_string (#3763), and `$&`.
 *
 * Limits. The hint's histories hold no lone CR, so the line it names is counted by LF alone.
 * Only the local runtime is driven: SSH and Docker stream the same stored bytes into the same
 * decode. The search's time is not measured: its budget shows in the note. Of error and advice
 * text only the words that name a refusal's cause, the rule and field a schema issue names and the
 * line a hint names are judged. UTF-16 files are not judged.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { ToolExecutionOptions } from "ai";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createFileEditInsertTool } from "@/node/services/tools/file_edit_insert";
import { createFileEditReplaceStringTool } from "@/node/services/tools/file_edit_replace_string";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05";
const HINT_DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LONE_CR_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const REFUSAL_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-09";

// ---------------------------------------------------------------------------------------------
// Vocabulary. Files are lines from LINES; edit text (new_string, content, and needles that are
// not copied from the file) comes from TEXTS, written with `\n` and spelled per history.
// ---------------------------------------------------------------------------------------------

// file_edit_replace_shared.ts: a needle of more tokens than this gets the generic note.
const MAX_HINT_TOKENS = 200;
// file_edit_replace_shared.ts: the steps the hint's search may take, one per token of each copy it
// checks (HINT_DECISION).
const HINT_STEP_BUDGET = 4_000_000;
// A line of 100 whitespace-separated tokens: two of them make a needle at the hint's token cap.
const LONG_LINE = Array.from({ length: 100 }, (_, index) => `w${index}`).join(" ");
// The token cap's worth of one-letter words, the first of two letters. After a line of n
// single-letter words its letters, joined, occur n + 1 times, and only the last copy is a near
// match (the others read `aa` across two words), so the search checks a copy per word first.
const LETTERS_LINE = `aa${" a".repeat(MAX_HINT_TOKENS - 1)}`;
const LINES: readonly string[] = [
  "alpha",
  "beta",
  "gamma",
  "foo",
  "k",
  "v",
  "const total = sum(a, b);",
  "  return total;",
  "}",
  "",
  "\tif (ready) {",
  "café é",
  "中文 中",
  "😀 ok",
  "cost $& tax",
  "group $1 $$",
  "aaa",
  LONG_LINE,
  LETTERS_LINE,
];
const TEXTS: readonly string[] = [
  "X",
  "",
  "BETA\n",
  "\n",
  "one\ntwo",
  "\nfoo",
  "foo\n",
  "$&",
  "$1$$",
  "😀",
  "中\n",
  "é",
  "aaa",
  "\tx\n  y",
  "a a",
  "not in any file",
];
const named = (table: readonly string[], text: string): number => {
  const index = table.indexOf(text);
  if (index === -1) throw new Error(`no entry ${JSON.stringify(text)}`);
  return index;
};

const MAX_LINES = 8;
// Needles as long as a call may make them: 200 000 line breaks (a pattern with a group per break
// takes hundreds of megabytes to build), and a 50 000-character word and a space (V8 refuses a
// pattern that holds the word).
const FLOODS: readonly string[] = ["\n".repeat(200_000), `${"x".repeat(50_000)} y`];
const FLOOD_LENGTH = 50_000;
// fileCommon.ts MAX_FILE_SIZE: the size a file may have and still be edited.
const MAX_FILE_BYTES = 1024 * 1024;
// Single-letter words before LETTERS_LINE: as many as put its place at the step budget's last
// step, and the most that keep the file, LETTERS_LINE and its LF within the size limit.
const WORDS_AT_THE_BUDGET = HINT_STEP_BUDGET / MAX_HINT_TOKENS - 1;
const WORDS_TO_THE_LIMIT = Math.floor((MAX_FILE_BYTES - LETTERS_LINE.length - 1) / 2);
const BOM = "\xEF\xBB\xBF";
// Byte runs that are not UTF-8: a Latin-1 é, a lone continuation byte, an encoded surrogate
// (CESU-8), an overlong `/`, a truncated four-byte sequence and a byte UTF-8 never uses.
const INVALID: readonly string[] = ["\xE9", "\x80", "\xED\xA0\x80", "\xC0\xAF", "\xF0\x9F", "\xFF"];

/** Bytes as a string of one character per byte (latin1), so observations stay plain data. */
const utf8Bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

// ---------------------------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------------------------

/** "mixed": each break CRLF or LF; "cr": every break a lone CR; "mixed-cr": CRLF, LF or a lone CR. */
type Style = "lf" | "crlf" | "mixed" | "cr" | "mixed-cr";
type Spelling = "lf" | "crlf" | "cr" | "mix";
type Whitespace = "kept" | "tabs" | "spaces" | "joined" | "trailing";
type Count = "absent" | null | number;
type AnchorKind = "after" | "before" | "none" | "both";
type FileKind =
  | "text"
  | "empty"
  | "missing"
  | "directory"
  | "invalid"
  | "random"
  | "fit"
  | "over"
  | "words";

interface FileHistory {
  lines: number[];
  style: Style;
  /** In a mixed file, whether the break after each line is CRLF. */
  crlfAt: boolean[];
  /** In a mixed-cr file, whether the break after each line, when it is not CRLF, is a lone CR. */
  crAt: boolean[];
  finalBreak: boolean;
  bom: boolean;
}
/** Where an edit's needle (old_string or an anchor) comes from. */
interface NeedleHistory {
  /**
   * A slice of the file's LF text (spelled per `spelling`), of its stored text, a TEXTS entry, or
   * one of FLOODS by `text`: a model's call can be as long as it likes.
   */
  source: "lf" | "file" | "text" | "flood";
  at: number;
  length: number;
  /** The slice runs to the end of the file instead of `length` characters. */
  whole: boolean;
  text: number;
  spelling: Spelling;
  /** A change to the needle's whitespace: tabs for spaces, spaces for tabs, breaks joined... */
  whitespace: Whitespace;
}
interface EditText {
  text: number;
  spelling: Spelling;
}
interface ReplaceHistory {
  kind: "replace";
  old: NeedleHistory;
  replacement: EditText;
  /** new_string is old_string followed by the replacement text (#3763). */
  wrapsOld: boolean;
  count: Count;
}
interface InsertHistory {
  kind: "insert";
  anchor: AnchorKind;
  at: NeedleHistory;
  content: EditText;
}
interface History {
  kind: FileKind;
  file: FileHistory;
  /** For an invalid file: the line whose start gets which INVALID run. */
  invalid: { line: number; bytes: number };
  random: number[];
  /** For a words file: how many single-letter words its first line holds. */
  words: number;
  edit: ReplaceHistory | InsertHistory;
}

const spellingArb = fc.constantFrom<Spelling>("lf", "crlf", "cr", "mix");
const whitespaceArb = (changed: number) =>
  fc.oneof(
    { weight: 10 - changed, arbitrary: fc.constant<Whitespace>("kept") },
    {
      weight: changed,
      arbitrary: fc.constantFrom<Whitespace>("tabs", "spaces", "joined", "trailing"),
    }
  );
const needleArb = (changed: number): fc.Arbitrary<NeedleHistory> =>
  fc.record({
    source: fc.oneof(
      {
        weight: 49,
        arbitrary: fc.constantFrom<NeedleHistory["source"]>("lf", "lf", "file", "text"),
      },
      { weight: 1, arbitrary: fc.constant<NeedleHistory["source"]>("flood") }
    ),
    at: fc.nat({ max: 600 }),
    length: fc.nat({ max: 16 }),
    whole: fc.oneof(
      { weight: 9, arbitrary: fc.constant(false) },
      { weight: 1, arbitrary: fc.constant(true) }
    ),
    text: fc.nat({ max: TEXTS.length - 1 }),
    spelling: spellingArb,
    whitespace: whitespaceArb(changed),
  });
const editTextArb: fc.Arbitrary<EditText> = fc.record({
  text: fc.nat({ max: TEXTS.length - 1 }),
  spelling: spellingArb,
});
const countArb = fc.constantFrom<Count>("absent", null, 1, 2, 3, 4, -1, 0, -2);
const replaceArb = (changed: number): fc.Arbitrary<ReplaceHistory> =>
  fc.record({
    kind: fc.constant("replace" as const),
    old: needleArb(changed),
    replacement: editTextArb,
    wrapsOld: fc.oneof(
      { weight: 4, arbitrary: fc.constant(false) },
      { weight: 1, arbitrary: fc.constant(true) }
    ),
    count: countArb,
  });
const insertArb = (changed: number): fc.Arbitrary<InsertHistory> =>
  fc.record({
    kind: fc.constant("insert" as const),
    anchor: fc.constantFrom<AnchorKind>("after", "before", "after", "before", "none", "both"),
    at: needleArb(changed),
    content: editTextArb,
  });
const fileArb = (styles: readonly Style[]): fc.Arbitrary<FileHistory> =>
  fc.record({
    lines: fc.array(fc.nat({ max: LINES.length - 1 }), { maxLength: MAX_LINES }),
    style: fc.constantFrom(...styles),
    crlfAt: fc.array(fc.boolean(), { minLength: MAX_LINES, maxLength: MAX_LINES }),
    crAt: fc.array(fc.boolean(), { minLength: MAX_LINES, maxLength: MAX_LINES }),
    finalBreak: fc.boolean(),
    bom: fc.boolean(),
  });
const historyArb = (
  kinds: fc.Arbitrary<FileKind>,
  styles: readonly Style[],
  edit: fc.Arbitrary<ReplaceHistory | InsertHistory>
): fc.Arbitrary<History> =>
  fc.record({
    kind: kinds,
    file: fileArb(styles),
    invalid: fc.record({
      line: fc.nat({ max: MAX_LINES - 1 }),
      bytes: fc.nat({ max: INVALID.length - 1 }),
    }),
    random: fc.array(fc.nat({ max: 255 }), { maxLength: 40 }),
    // Around the step budget, and now and then a megabyte of words.
    words: fc.oneof(
      { weight: 19, arbitrary: fc.nat({ max: 2 * WORDS_AT_THE_BUDGET }) },
      { weight: 1, arbitrary: fc.constant(WORDS_TO_THE_LIMIT) }
    ),
    edit,
  });

const SINGLE: readonly Style[] = ["lf", "crlf"];
const ANY_STYLE: readonly Style[] = ["lf", "crlf", "mixed"];
// With the files that hold a lone CR (LONE_CR_DECISION), for the laws that judge them.
const EVERY_STYLE: readonly Style[] = [...ANY_STYLE, "cr", "mixed-cr"];
const textKind = fc.constant<FileKind>("text");
const anyEdit = (changed: number) => fc.oneof(replaceArb(changed), insertArb(changed));

// ---------------------------------------------------------------------------------------------
// Plans: the bytes the driver writes, the arguments the tool gets, and what the model reads.
// ---------------------------------------------------------------------------------------------

interface Segment {
  text: string;
  brk: "" | "\n" | "\r\n" | "\r";
}
type PlanFile =
  | { kind: "missing" }
  | { kind: "directory" }
  | { kind: "text"; segments: Segment[]; bom: boolean; bytes: string }
  | { kind: "invalid"; bytes: string }
  | { kind: "random"; bytes: string };
type PlanEdit =
  | {
      tool: "file_edit_replace_string";
      oldString: string;
      newString: string;
      count: Count;
    }
  | { tool: "file_edit_insert"; anchor: AnchorKind; at: string; content: string };
interface Plan {
  file: PlanFile;
  edit: PlanEdit;
  args: Record<string, unknown>;
  /** Facts about the history that reach tags read; the model never reads them. */
  history: History;
}

const MIX: readonly string[] = ["\r\n", "\n", "\r"];
/** LF text with each break written as `spelling` says. */
function spelled(lfText: string, spelling: Spelling): string {
  let index = 0;
  return lfText.replace(/\n/g, () => {
    const brk = { lf: "\n", crlf: "\r\n", cr: "\r", mix: MIX[index % MIX.length] }[spelling];
    index++;
    return brk;
  });
}
const RESHAPED: Record<Whitespace, (text: string) => string> = {
  kept: (text) => text,
  tabs: (text) => text.replace(/ +/g, "\t"),
  spaces: (text) => text.replace(/\t/g, "  "),
  joined: (text) => text.replace(/\r\n|\r|\n/g, " "),
  trailing: (text) => text.replace(/\r\n|\r|\n/g, " $&"),
};

function breakAfter(file: FileHistory, index: number): Segment["brk"] {
  const notCrlf = file.crAt[index] ? "\r" : "\n";
  const breaks: Record<Style, Segment["brk"]> = {
    lf: "\n",
    crlf: "\r\n",
    cr: "\r",
    mixed: file.crlfAt[index] ? "\r\n" : "\n",
    "mixed-cr": file.crlfAt[index] ? "\r\n" : notCrlf,
  };
  return breaks[file.style];
}

function segmentsOf(file: FileHistory): Segment[] {
  const segments = file.lines.map((line, index): Segment => {
    const last = index === file.lines.length - 1;
    return { text: LINES[line], brk: last && !file.finalBreak ? "" : breakAfter(file, index) };
  });
  // A lone CR, then an empty line's LF, would be stored as one CRLF pair: that CR is written as LF.
  segments.forEach((segment, index) => {
    const next = segments[index + 1];
    if (segment.brk === "\r" && next?.text === "" && next.brk === "\n") segment.brk = "\n";
  });
  return segments;
}
const storedText = (segments: readonly Segment[]): string =>
  segments.map((segment) => segment.text + segment.brk).join("");
const lfTextOf = (segments: readonly Segment[]): string =>
  segments.map((segment) => segment.text + (segment.brk === "" ? "" : "\n")).join("");

/** A first line of `count` single-letter words. */
function worded(segments: Segment[], style: Style, count: number): Segment[] {
  return [
    { text: Array(count).fill("a").join(" "), brk: style === "crlf" ? "\r\n" : "\n" },
    ...segments,
  ];
}

/** A first line of `x` that brings the file to exactly `size` bytes. */
function filled(segments: Segment[], bom: boolean, style: Style, size: number): Segment[] {
  const brk = style === "crlf" ? "\r\n" : "\n";
  const rest = (bom ? BOM.length : 0) + brk.length + utf8Bytes(storedText(segments)).length;
  return [{ text: "x".repeat(size - rest), brk }, ...segments];
}

function planFile(history: History, segments: Segment[]): PlanFile {
  const bom = history.file.bom;
  const textFile = (lines: Segment[], withBom: boolean): PlanFile => ({
    kind: "text",
    segments: lines,
    bom: withBom,
    bytes: (withBom ? BOM : "") + utf8Bytes(storedText(lines)),
  });
  switch (history.kind) {
    case "text":
      return textFile(segments, bom);
    case "empty":
      return textFile([], false);
    case "missing":
      return { kind: "missing" };
    case "directory":
      return { kind: "directory" };
    case "fit":
      return textFile(filled(segments, bom, history.file.style, MAX_FILE_BYTES), bom);
    case "over":
      return textFile(filled(segments, bom, history.file.style, MAX_FILE_BYTES + 1), bom);
    case "words":
      return textFile(worded(segments, history.file.style, history.words), bom);
    case "random":
      return { kind: "random", bytes: String.fromCharCode(...history.random) };
    case "invalid": {
      const at = segments.length === 0 ? 0 : history.invalid.line % segments.length;
      return {
        kind: "invalid",
        bytes:
          (bom ? BOM : "") +
          utf8Bytes(storedText(segments.slice(0, at))) +
          INVALID[history.invalid.bytes] +
          utf8Bytes(storedText(segments.slice(at))),
      };
    }
  }
}

/**
 * A needle from the lines the history's file holds (even when the file is missing or another
 * kind): what a model that read those lines would write.
 */
function needleOf(needle: NeedleHistory, segments: readonly Segment[]): string {
  if (needle.source === "text" || needle.source === "flood")
    return RESHAPED[needle.whitespace](
      spelled(
        needle.source === "text" ? TEXTS[needle.text] : FLOODS[needle.text % FLOODS.length],
        needle.spelling
      )
    );
  // Code points, so a slice never cuts an astral character in two.
  const base = Array.from(needle.source === "lf" ? lfTextOf(segments) : storedText(segments));
  const at = base.length === 0 ? 0 : needle.at % base.length;
  const slice = base.slice(at, needle.whole ? base.length : at + needle.length).join("");
  const written = needle.source === "lf" ? spelled(slice, needle.spelling) : slice;
  return RESHAPED[needle.whitespace](written);
}

function resolve(history: History): Plan {
  const segments = segmentsOf(history.file);
  const file = planFile(history, segments);
  const edit = history.edit;
  if (edit.kind === "replace") {
    const oldString = needleOf(edit.old, segments);
    const replacement = spelled(TEXTS[edit.replacement.text], edit.replacement.spelling);
    const newString = edit.wrapsOld ? oldString + replacement : replacement;
    return {
      file,
      edit: { tool: "file_edit_replace_string", oldString, newString, count: edit.count },
      args: {
        old_string: oldString,
        new_string: newString,
        ...(edit.count === "absent" ? {} : { replace_count: edit.count }),
      },
      history,
    };
  }
  const at = needleOf(edit.at, segments);
  const content = spelled(TEXTS[edit.content.text], edit.content.spelling);
  const anchors = {
    after: { insert_after: at },
    before: { insert_before: at },
    none: {},
    both: { insert_before: at, insert_after: at },
  }[edit.anchor];
  return {
    file,
    edit: { tool: "file_edit_insert", anchor: edit.anchor, at, content },
    args: { ...anchors, content },
    history,
  };
}

// ---------------------------------------------------------------------------------------------
// The model. It reads the plan's lines and edit text, never production, and predicts the
// result from the laws: every break (`\r\n`, `\r`, `\n`) of file and edit text is one `\n`
// (F-DQ7 A), an edit is read on the file's LF text, and new text is written in the file's
// style, CRLF when the file holds any CRLF (eol.ts, F-DQ5 A).
// ---------------------------------------------------------------------------------------------

/**
 * Why an edit is refused: the cause its error must name (REFUSAL_DECISION). The schema refuses
 * before execute runs; every other cause is execute's.
 */
type Refusal =
  | "schema"
  | "missing file"
  | "directory"
  | "too large"
  | "not UTF-8"
  | "not found"
  | "not unique"
  | "count"
  | "no anchor"
  | "no text to anchor";
type Expected =
  | { verdict: "accepted"; bytes: string; editsApplied: number | null }
  | { verdict: "refused"; refusal: Refusal; near: NearMatch | null; rules: SchemaRule[] }
  | { verdict: "unknown" };
/** For a needle that does not occur: its tokens and what the hint's search finds. */
interface NearMatch {
  tokens: number;
  /** Near matches found, two at most: the search stops at the second. */
  places: number;
  /** The one near match's line, when the search found one and ran to the end. */
  line: number | null;
  /** The steps the search took. */
  steps: number;
  /** The search reached its step budget before it could tell one near match from two. */
  gaveUp: boolean;
}
/**
 * A rule of the input schema that the arguments break: an issue must name one of `fields` in its
 * path, and its message must match every pattern of `terms` (sources of RegExps).
 */
interface SchemaRule {
  fields: string[];
  terms: string[];
}

const lfOf = (text: string): string => text.replace(/\r\n|\r|\n/g, "\n");

/** Every index where `needle` starts in `text`, overlapping copies too. */
function placesOf(text: string, needle: string): number[] {
  const places: number[] = [];
  if (needle === "") return places;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) places.push(at);
  return places;
}
/** The copies of `needle` read left to right, each after the end of the one before. */
function copiesOf(text: string, needle: string): number[] {
  const copies: number[] = [];
  for (const at of placesOf(text, needle))
    if (copies.length === 0 || at >= copies[copies.length - 1] + needle.length) copies.push(at);
  return copies;
}

/** The index in the stored text of an index in the LF text: breaks stay whole. */
function storedIndex(segments: readonly Segment[], lfIndex: number): number {
  let lf = 0;
  let stored = 0;
  for (const segment of segments) {
    if (lfIndex <= lf + segment.text.length) return stored + lfIndex - lf;
    lf += segment.text.length + (segment.brk === "" ? 0 : 1);
    stored += segment.text.length + segment.brk.length;
  }
  return stored;
}

/** Whether the tokens follow one another from `start` with any whitespace or none between them. */
function fitsAt(text: string, start: number, tokens: readonly string[]): boolean {
  let at = start;
  return tokens.every((token, index) => {
    if (index > 0) while (at < text.length && /\s/.test(text[at])) at++;
    at += token.length;
    return text.startsWith(token, at - token.length);
  });
}

/**
 * Where the needle matches with each of its whitespace runs read as any whitespace or none,
 * overlapping places too, up to the second. Every such place is a copy of the needle's tokens,
 * joined, in the text with its whitespace taken out, so the search reads those copies left to
 * right, and checking one costs a step per token; a copy past HINT_STEP_BUDGET steps ends it
 * (HINT_DECISION). A needle of whitespace only has no token to match, and one over the token cap
 * is not searched.
 */
function nearMatch(text: string, needle: string): NearMatch {
  const tokens = needle.split(/\s+/).filter((token) => token !== "");
  const near: NearMatch = { tokens: tokens.length, places: 0, line: null, steps: 0, gaveUp: false };
  if (tokens.length === 0 || tokens.length > MAX_HINT_TOKENS) return near;
  const squeezed = text.replace(/\s/g, "");
  // Where in the text each character of the squeezed text sits.
  const kept: number[] = [];
  for (let at = 0; at < text.length; at++) if (!/\s/.test(text[at])) kept.push(at);
  const joined = tokens.join("");
  const starts: number[] = [];
  for (
    let copy = squeezed.indexOf(joined);
    copy !== -1 && starts.length < 2;
    copy = squeezed.indexOf(joined, copy + 1)
  ) {
    if (near.steps + tokens.length > HINT_STEP_BUDGET) {
      near.gaveUp = true;
      break;
    }
    near.steps += tokens.length;
    if (fitsAt(text, kept[copy], tokens)) starts.push(kept[copy]);
  }
  near.places = starts.length;
  if (!near.gaveUp && starts.length === 1) near.line = text.slice(0, starts[0]).split("\n").length;
  return near;
}

const refused = (
  refusal: Refusal,
  near: NearMatch | null = null,
  rules: SchemaRule[] = []
): Expected => ({ verdict: "refused", refusal, near, rules });

/**
 * The schema's refusals, each with the field and the rule an issue names: an empty old_string or
 * anchor (F-DQ2 A), replace_count 0 or below -1 (F-DQ1 A), and two anchors.
 */
function schemaRules(edit: PlanEdit): SchemaRule[] {
  // An empty string breaks a minimum length of 1: the issue says 1 or empty.
  const nonEmpty = (field: string): SchemaRule => ({
    fields: [field],
    terms: ["(?<![\\w-])1(?!\\w)|\\bempty\\b"],
  });
  const rules: SchemaRule[] = [];
  if (edit.tool === "file_edit_replace_string") {
    if (edit.oldString === "") rules.push(nonEmpty("old_string"));
    if (typeof edit.count === "number" && edit.count !== -1 && edit.count < 1)
      rules.push({
        fields: ["replace_count"],
        terms: ["(?<!\\w)-1(?!\\w)", "(?<![\\w-])1(?!\\w)"],
      });
    return rules;
  }
  const anchors = {
    after: ["insert_after"],
    before: ["insert_before"],
    none: [],
    both: ["insert_before", "insert_after"],
  }[edit.anchor];
  if (edit.at === "") rules.push(...anchors.map(nonEmpty));
  if (edit.anchor === "both")
    rules.push({ fields: anchors, terms: anchors.map((field) => `\\b${field}\\b`) });
  return rules;
}

function predict(plan: Plan): Expected {
  const edit = plan.edit;
  const rules = schemaRules(edit);
  if (rules.length > 0) return refused("schema", null, rules);
  const file = plan.file;
  if (file.kind === "random") return { verdict: "unknown" };
  // A path with no text the edit can read: each refusal names its own cause.
  if (file.kind === "directory") return refused("directory");
  if (file.kind === "invalid") return refused("not UTF-8");
  // A missing file reads as an empty one for an insert: content alone creates it.
  if (file.kind === "missing" && edit.tool === "file_edit_replace_string")
    return refused("missing file");
  if (file.kind === "text" && file.bytes.length > MAX_FILE_BYTES) return refused("too large");
  const text: { segments: Segment[]; bom: boolean } =
    file.kind === "text" ? file : { segments: [], bom: false };
  const lf = lfTextOf(text.segments);
  const stored = storedText(text.segments);
  const decoded = (text.bom ? "\uFEFF" : "") + stored;
  const style = text.segments.some((segment) => segment.brk === "\r\n") ? "\r\n" : "\n";
  const inStyle = (editText: string) => lfOf(editText).replace(/\n/g, style);
  const at = (lfIndex: number) => storedIndex(text.segments, lfIndex);
  const written = (body: string) => (text.bom ? BOM : "") + utf8Bytes(body);

  if (edit.tool === "file_edit_insert") {
    if (edit.anchor === "none")
      return decoded === ""
        ? { verdict: "accepted", bytes: utf8Bytes(edit.content), editsApplied: null }
        : refused("no anchor");
    const needle = lfOf(edit.at);
    const places = placesOf(lf, needle);
    // An empty or missing file has no text for the anchor: that, not the anchor, is the cause.
    if (places.length === 0)
      return refused(
        decoded === "" ? "no text to anchor" : "not found",
        nearMatch(decoded, edit.at)
      );
    if (places.length > 1) return refused("not unique");
    const point = at(places[0] + (edit.anchor === "after" ? needle.length : 0));
    return {
      verdict: "accepted",
      bytes: written(stored.slice(0, point) + inStyle(edit.content) + stored.slice(point)),
      editsApplied: null,
    };
  }

  const needle = lfOf(edit.oldString);
  const copies = copiesOf(lf, needle);
  if (copies.length === 0) return refused("not found", nearMatch(decoded, edit.oldString));
  const count = edit.count === "absent" || edit.count === null ? 1 : edit.count;
  if (count === 1 && placesOf(lf, needle).length > 1) return refused("not unique");
  if (count > copies.length) return refused("count");
  const replaced = count === -1 ? copies : copies.slice(0, count);
  let body = "";
  let from = 0;
  for (const start of replaced) {
    body += stored.slice(at(from), at(start)) + inStyle(edit.newString);
    from = start + needle.length;
  }
  body += stored.slice(at(from));
  return { verdict: "accepted", bytes: written(body), editsApplied: replaced.length };
}

// ---------------------------------------------------------------------------------------------
// The driver: the bytes go to a temp file, the arguments through the tool's own input schema
// (the path a model's call takes through the AI SDK), then execute; it records the schema's
// answer, the result, and the file read back from disk (the diff the result carries is blind
// to bytes it does not show).
// ---------------------------------------------------------------------------------------------

type DiskState = { kind: "missing" } | { kind: "directory" } | { kind: "file"; bytes: string };
/** What execute gave: a result (null when it returned nothing), or the error it threw. */
type Outcome = { returned: ResultData | null; valid: boolean } | { threw: string };
interface ResultData {
  success: boolean;
  error?: string;
  note?: string;
  edits_applied?: number;
}

const FILE_NAME = "edited.txt";
const CALL: ToolExecutionOptions<unknown> = {
  toolCallId: "oracle",
  messages: [],
  context: undefined,
};
const TOOLS = {
  file_edit_replace_string: createFileEditReplaceStringTool,
  file_edit_insert: createFileEditInsertTool,
};
const described = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

async function placeFile(target: string, file: PlanFile): Promise<void> {
  if (file.kind === "directory") await fs.mkdir(target);
  else if (file.kind !== "missing") await fs.writeFile(target, Buffer.from(file.bytes, "latin1"));
}
async function diskState(target: string): Promise<DiskState> {
  try {
    if ((await fs.stat(target)).isDirectory()) return { kind: "directory" };
    return { kind: "file", bytes: (await fs.readFile(target)).toString("latin1") };
  } catch {
    return { kind: "missing" };
  }
}
const stateBefore = (file: PlanFile): DiskState =>
  file.kind === "missing" || file.kind === "directory" ? file : { kind: "file", bytes: file.bytes };

async function drive(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-file-edit-"));
  try {
    const target = path.join(dir, FILE_NAME);
    await placeFile(target, plan.file);
    const definition = TOOL_DEFINITIONS[plan.edit.tool];
    let parsed: ReturnType<typeof definition.schema.safeParse> | undefined;
    try {
      parsed = definition.schema.safeParse({ path: FILE_NAME, ...plan.args });
      observe("schema", parsed.success);
      if (!parsed.success)
        observe(
          "issues",
          parsed.error.issues.map((issue) => ({
            path: issue.path.map(String),
            message: issue.message,
          }))
        );
    } catch (error) {
      observe("schema", { threw: described(error) });
    }
    if (parsed?.success === true) {
      const tool = TOOLS[plan.edit.tool]({
        cwd: dir,
        runtime: new LocalRuntime(dir),
        sessionLocks: nodeSessionLocks,
        runtimeTempDir: dir,
      });
      let outcome: Outcome;
      try {
        if (tool.execute === undefined) throw new Error("the tool has no execute");
        const result: unknown = await tool.execute(parsed.data, CALL);
        // Errors and diffs name the temp folder, which differs from run to run.
        const real = await fs.realpath(dir);
        outcome = {
          returned: JSON.parse(
            JSON.stringify(result ?? null)
              .split(real)
              .join("<dir>")
              .split(dir)
              .join("<dir>")
          ) as ResultData | null,
          valid: definition.resultSchema.safeParse(result).success,
        };
      } catch (error) {
        outcome = { threw: described(error) };
      }
      observe("result", outcome);
    }
    observe("file", await diskState(target));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// The check's reading of a trace.
// ---------------------------------------------------------------------------------------------

interface Issue {
  path: string[];
  message: string;
}
interface Trace {
  /** Whether the input schema accepted the arguments; a schema that threw accepted nothing. */
  schema: boolean;
  schemaThrew: string | undefined;
  /** The issues of a refusal, none when the schema accepted or threw. */
  issues: Issue[];
  outcome: Outcome | undefined;
  file: DiskState;
}
function traceOf(observations: readonly { checkpoint: string; value: unknown }[]): Trace {
  const value = (checkpoint: string) =>
    observations.find((observation) => observation.checkpoint === checkpoint)?.value;
  const schema = value("schema");
  return {
    schema: schema === true,
    schemaThrew: typeof schema === "object" ? (schema as { threw: string }).threw : undefined,
    issues: (value("issues") as Issue[] | undefined) ?? [],
    outcome: value("result") as Outcome | undefined,
    file: value("file") as DiskState,
  };
}
const returned = (trace: Trace): ResultData | null | undefined =>
  trace.outcome !== undefined && "returned" in trace.outcome ? trace.outcome.returned : undefined;
const accepted = (trace: Trace): boolean => returned(trace)?.success === true;
const refusedByTool = (trace: Trace): boolean =>
  !trace.schema || returned(trace)?.success === false;
/** The bytes on disk, or undefined when the path holds no file. */
const bytesOn = (state: DiskState): string | undefined =>
  state.kind === "file" ? state.bytes : undefined;

/** Line breaks in bytes: CRLF pairs, and CR and LF on their own. */
function breaksIn(bytes: string): { crlf: number; cr: number; lf: number } {
  const crlf = bytes.split("\r\n").length - 1;
  return {
    crlf,
    cr: bytes.split("\r").length - 1 - crlf,
    lf: bytes.split("\n").length - 1 - crlf,
  };
}

// ---------------------------------------------------------------------------------------------
// Reach: the boundary each history sits on, read from the plan and the model's prediction.
// ---------------------------------------------------------------------------------------------

const TAGS = [
  "LF file",
  "CRLF file",
  "mixed file",
  "file with a lone CR",
  "BOM file",
  "empty file",
  "missing file",
  "directory",
  "too large",
  "at the size limit",
  "not UTF-8",
  "random bytes",
  "edit text with CRLF",
  "edit text with a lone CR",
  "needle cuts a CRLF pair",
  "needle in both spellings",
  "old_string across a line break",
  "overlapping copies",
  "replace_count 1",
  "replace_count above 1",
  "replace_count -1",
  "replace_count above the copies",
  "replace_count 0 or below -1",
  "empty old_string",
  "new_string holds old_string",
  "a $ pattern in new_string",
  "insert_after",
  "insert_before",
  "no anchor",
  "two anchors",
  "anchor on a missing or empty file",
  "accepted",
  "refused",
  "needle not found",
  "not unique",
  "one near match",
  "near matches in two places",
  "no near match",
  "needle at the token cap",
  "needle over the token cap",
  "needle of whitespace only",
  "a huge needle",
  "empty anchor",
  "near match at the step budget",
  "search past the step budget",
] as const;
type Tag = (typeof TAGS)[number];

function tagsOf(plan: Plan, expected: Expected): Tag[] {
  const tags: Tag[] = [];
  const tag = (name: Tag, when: boolean) => {
    if (when) tags.push(name);
  };
  const file = plan.file;
  const edit = plan.edit;
  const needle = edit.tool === "file_edit_replace_string" ? edit.oldString : edit.at;
  const editText = edit.tool === "file_edit_replace_string" ? edit.newString : edit.content;
  if (file.kind === "text") {
    const brks = file.segments.map((segment) => segment.brk).filter((brk) => brk !== "");
    const crlf = brks.filter((brk) => brk === "\r\n").length;
    tag("LF file", brks.length > 0 && brks.every((brk) => brk === "\n"));
    tag("CRLF file", crlf > 0 && crlf === brks.length);
    tag("mixed file", new Set(brks).size > 1);
    tag("file with a lone CR", brks.includes("\r"));
    tag("BOM file", file.bom);
    tag("empty file", file.bytes === "");
    tag("too large", file.bytes.length > MAX_FILE_BYTES);
    tag("at the size limit", file.bytes.length === MAX_FILE_BYTES);
    const stored = storedText(file.segments);
    // As written, the needle starts at the LF of a CRLF pair or ends at its CR.
    tag(
      "needle cuts a CRLF pair",
      (needle.startsWith("\n") && stored.includes(`\r${needle}`)) ||
        (needle.endsWith("\r") && stored.includes(`${needle}\n`))
    );
    tag(
      "needle in both spellings",
      crlf > 0 &&
        lfOf(needle).includes("\n") &&
        placesOf(lfTextOf(file.segments), lfOf(needle)).length > placesOf(stored, needle).length &&
        placesOf(stored, needle).length > 0
    );
  }
  tag("missing file", file.kind === "missing");
  tag("directory", file.kind === "directory");
  tag("not UTF-8", file.kind === "invalid");
  tag("random bytes", file.kind === "random");
  tag("needle of whitespace only", needle !== "" && needle.trim() === "");
  tag("a huge needle", needle.length >= FLOOD_LENGTH);
  tag("edit text with CRLF", (editText + needle).includes("\r\n"));
  tag("edit text with a lone CR", /\r(?!\n)/.test(editText + needle));
  if (edit.tool === "file_edit_replace_string") {
    const count = edit.count;
    tag("empty old_string", edit.oldString === "");
    tag("replace_count 1", count === 1);
    tag("replace_count above 1", typeof count === "number" && count > 1);
    tag("replace_count -1", count === -1);
    tag("replace_count 0 or below -1", typeof count === "number" && count !== -1 && count < 1);
    tag(
      "new_string holds old_string",
      edit.oldString !== "" && edit.newString.includes(edit.oldString)
    );
    tag("a $ pattern in new_string", /\$[$&1]/.test(edit.newString));
    tag(
      "replace_count above the copies",
      expected.verdict === "refused" && expected.refusal === "count"
    );
    if (file.kind === "text" && edit.oldString !== "") {
      const lf = lfTextOf(file.segments);
      const lfNeedle = lfOf(edit.oldString);
      tag("overlapping copies", placesOf(lf, lfNeedle).length > copiesOf(lf, lfNeedle).length);
      tag(
        "old_string across a line break",
        expected.verdict === "accepted" && lfNeedle.includes("\n")
      );
    }
  } else {
    tag("insert_after", edit.anchor === "after");
    tag("insert_before", edit.anchor === "before");
    tag("no anchor", edit.anchor === "none");
    tag("two anchors", edit.anchor === "both");
    tag("empty anchor", edit.anchor !== "none" && edit.at === "");
    tag(
      "anchor on a missing or empty file",
      (edit.anchor === "after" || edit.anchor === "before") &&
        (file.kind === "missing" || (file.kind === "text" && file.bytes === ""))
    );
    if (file.kind === "text" && edit.at !== "") {
      const lf = lfTextOf(file.segments);
      tag(
        "overlapping copies",
        placesOf(lf, lfOf(edit.at)).length > copiesOf(lf, lfOf(edit.at)).length
      );
    }
  }
  tag("accepted", expected.verdict === "accepted");
  tag("refused", expected.verdict === "refused");
  if (expected.verdict === "refused") {
    tag("needle not found", expected.refusal === "not found");
    tag("not unique", expected.refusal === "not unique");
    const near = expected.near;
    if (near !== null) {
      tag("one near match", !near.gaveUp && near.places === 1);
      tag("near matches in two places", near.places > 1);
      tag("no near match", !near.gaveUp && near.places === 0);
      tag("needle at the token cap", near.tokens === MAX_HINT_TOKENS);
      tag("needle over the token cap", near.tokens > MAX_HINT_TOKENS);
      tag("near match at the step budget", near.line !== null && near.steps === HINT_STEP_BUDGET);
      tag("search past the step budget", near.gaveUp);
    }
  }
  return tags;
}

/** Declared states need constructed histories; every other tag is counted. */
const reach = (states: readonly Tag[]) => ({
  states,
  measured: TAGS.filter((name) => !states.includes(name)),
});
const reached = (plan: Plan, _trace: unknown, expected: Expected) => tagsOf(plan, expected);

// ---------------------------------------------------------------------------------------------
// Builders for constructed histories: each one is a history the arbitrary can generate.
// ---------------------------------------------------------------------------------------------

const lineList = (names: readonly string[]) => names.map((name) => named(LINES, name));
const flagsOf = (crlf: readonly boolean[] = []): boolean[] =>
  Array.from({ length: MAX_LINES }, (_, index) => crlf[index] ?? false);
function fileOf(
  style: Style,
  names: readonly string[],
  options: {
    finalBreak?: boolean;
    bom?: boolean;
    crlfAt?: readonly boolean[];
    crAt?: readonly boolean[];
  } = {}
): FileHistory {
  return {
    lines: lineList(names),
    style,
    crlfAt: flagsOf(options.crlfAt),
    crAt: flagsOf(options.crAt),
    finalBreak: options.finalBreak ?? true,
    bom: options.bom ?? false,
  };
}
const NEEDLE_DEFAULTS = {
  at: 0,
  length: 0,
  whole: false,
  text: 0,
  spelling: "lf",
  whitespace: "kept",
} as const;
const lfSlice = (
  at: number,
  length: number,
  options: { spelling?: Spelling; whitespace?: Whitespace; whole?: boolean } = {}
): NeedleHistory => ({ ...NEEDLE_DEFAULTS, source: "lf", at, length, ...options });
const storedSlice = (at: number, length: number): NeedleHistory => ({
  ...NEEDLE_DEFAULTS,
  source: "file",
  at,
  length,
});
const vocab = (
  text: string,
  options: { spelling?: Spelling; whitespace?: Whitespace } = {}
): NeedleHistory => ({
  ...NEEDLE_DEFAULTS,
  source: "text",
  text: named(TEXTS, text),
  ...options,
});
const flood = (which: number): NeedleHistory => ({
  ...NEEDLE_DEFAULTS,
  source: "flood",
  text: which,
});
const editText = (text: string, spelling: Spelling = "lf"): EditText => ({
  text: named(TEXTS, text),
  spelling,
});
const replaceOf = (
  old: NeedleHistory,
  replacement: EditText,
  count: Count = "absent",
  wrapsOld = false
): ReplaceHistory => ({ kind: "replace", old, replacement, wrapsOld, count });
const insertOf = (anchor: AnchorKind, at: NeedleHistory, content: EditText): InsertHistory => ({
  kind: "insert",
  anchor,
  at,
  content,
});
/** The generated history with its file kind, file and edit replaced. */
const built =
  (
    kind: FileKind,
    file: FileHistory,
    edit: ReplaceHistory | InsertHistory,
    invalid?: History["invalid"]
  ) =>
  (generated: History): History => ({
    ...generated,
    kind,
    file,
    edit,
    invalid: invalid ?? generated.invalid,
  });
/** A words history: `words` single-letter words on a first line, then the file's lines. */
const builtWords =
  (words: number, file: FileHistory, edit: ReplaceHistory | InsertHistory) =>
  (generated: History): History => ({ ...built("words", file, edit)(generated), words });
/** The whole of LETTERS_LINE with its spaces read as tabs, as old_string. */
const lettersReplace = replaceOf(lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"));

// ---------------------------------------------------------------------------------------------
// The laws. All share the plan, the model and the driver; each has its own histories.
// ---------------------------------------------------------------------------------------------

const ONLY_THE_MATCH = "only the matched text changes";
const REFUSAL_KEEPS = "a refusal leaves the file";
const COUNT_DECIDES = "replace_count decides acceptance";
const ONE_ANCHOR = "insert lands at its one anchor";
const MISSING_OR_EMPTY = "missing or empty file";
const STYLE_SURVIVES = "line-ending style survives";
const BYTES_STAY = "bytes outside the edit stay";
const HINT_LINE = "hint names the right line";
const LONG_NEEDLE = "a needle over the token cap names no line";
const STEP_BUDGET = "the hint's search keeps its step budget";
const SCHEMA_NAMES = "a schema issue names its field and rule";
const SAYS_WHY = "a refusal says why";
const NO_THROW = "no throw";

const COMMON = { resolve, model: predict, driver: drive, reached } as const;
const RUNS = { runs: 100, fixedSeeds: [1], bases: 2 } as const;

/** The trace with the file afterwards replaced by `bytes`. */
const withFile = (trace: readonly { checkpoint: string; value: unknown }[], bytes: string) =>
  trace.map((observation) =>
    observation.checkpoint === "file"
      ? { ...observation, value: { kind: "file", bytes } }
      : observation
  );
/** The trace with the schema's issues replaced. */
const withIssues = (trace: readonly { checkpoint: string; value: unknown }[], issues: Issue[]) =>
  trace.map((observation) =>
    observation.checkpoint === "issues" ? { ...observation, value: issues } : observation
  );
/** The trace with the tool's result replaced. */
const withResult = (trace: readonly { checkpoint: string; value: unknown }[], outcome: Outcome) =>
  trace.map((observation) =>
    observation.checkpoint === "result" ? { ...observation, value: outcome } : observation
  );

oracleProperty({
  id: "file-edit-only-the-matched-text-changes",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/eol.ts#convertNewlines",
    "src/node/services/tools/eol.ts#detectFileEol",
    "src/node/services/tools/eol.ts#normalizeNewlinesToLF",
  ],
  law: {
    statement:
      "For every text file, its breaks all LF, all CRLF, a mix of CRLF, LF and lone CR, or all lone CR, and every replace the tool accepts, the file afterwards is the model's: the first replace_count copies of old_string's LF text in the file's LF text, read left to right without overlap (all of them for -1), replaced by new_string's LF text with every break in the file's style (CRLF when it holds any, else LF), and every other byte the file's own, each break in its own spelling; and edits_applied is the number of copies replaced.",
    authority:
      'toolDefinitions.ts file_edit_replace_string: "Replace exact text in a file", replace_count "Occurrences to replace (default 1; -1 = all)"; file_edit_replace_shared.ts handleStringReplace ("CRLF files can be edited using model-generated LF strings", rebuilding from the pre-split parts so matching cannot resume inside just-inserted text, #3763); file_edit_replace_shared.test.ts replace_count tests; file_edit_replace.test.ts "matches LF args against a CRLF file and preserves CRLF". ' +
      `${DECISION}: every \\r\\n, \\r and \\n of file and edit text is one line break (F-DQ7 A). ` +
      `${LONE_CR_DECISION}: a file that mixes break styles or holds a lone CR keeps every byte outside the replaced copies, and its new text takes the file's style.`,
    limits:
      "A replace the tool refuses is the refusal and acceptance laws'. Which spelling new text in a mixed file should take, other than the file's style, is not asked.",
  },
  histories: {
    arbitrary: historyArb(textKind, EVERY_STYLE, replaceArb(1)),
    ...RUNS,
    ...reach([
      "CRLF file",
      "mixed file",
      "file with a lone CR",
      "BOM file",
      "needle cuts a CRLF pair",
      "old_string across a line break",
      "replace_count above 1",
      "replace_count -1",
      "new_string holds old_string",
      "a $ pattern in new_string",
    ]),
    constructed: [
      {
        // The CRLF line-delete idiom: `\nfoo` read as the break before foo, not half of it.
        name: "a CRLF line deleted with its leading break",
        enters: ["CRLF file", "old_string across a line break"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "foo", "beta"]),
          replaceOf(lfSlice(5, 4), editText(""))
        ),
      },
      {
        // file_read shows a CRLF file's line with its `\r`; the model copies it.
        name: "a CRLF line copied with its CR",
        enters: ["CRLF file", "needle cuts a CRLF pair"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta", "gamma"]),
          replaceOf(storedSlice(7, 5), editText("BETA\n", "cr"))
        ),
      },
      {
        name: "new_string holds old_string, replace_count 2",
        enters: ["new_string holds old_string", "replace_count above 1"],
        build: built(
          "text",
          fileOf("lf", ["foo", "foo"]),
          replaceOf(lfSlice(0, 3), editText("X"), 2, true)
        ),
      },
      {
        name: "$& in new_string",
        enters: ["a $ pattern in new_string"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "beta"]),
          replaceOf(lfSlice(0, 5), editText("$&"))
        ),
      },
      {
        name: "every copy in a CRLF file, new text in LF",
        enters: ["CRLF file", "replace_count -1"],
        build: built(
          "text",
          fileOf("crlf", ["k", "v", "k", "v"]),
          replaceOf(lfSlice(0, 1), editText("one\ntwo"), -1)
        ),
      },
      {
        name: "a BOM file",
        enters: ["BOM file"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "beta"], { bom: true }),
          replaceOf(lfSlice(6, 4), editText("X"))
        ),
      },
      {
        // `v\nk\rv\r\nk\r\n`: each copy of `\nk` starts with its break, the first a lone LF, and a
        // lone CR follows it. Both lone breaks are the CRLF file's other spelling.
        name: "copies in a mixed file that start at a lone LF, one before a lone CR",
        enters: ["mixed file", "file with a lone CR", "old_string across a line break"],
        build: built(
          "text",
          fileOf("mixed-cr", ["v", "k", "v", "k"], {
            crlfAt: [false, false, true, true],
            crAt: [false, true],
          }),
          replaceOf(lfSlice(1, 2), editText("X"), -1)
        ),
      },
      {
        name: "old_string across a lone CR in a file without CRLF",
        enters: ["file with a lone CR", "old_string across a line break"],
        build: built(
          "text",
          fileOf("cr", ["alpha", "beta", "gamma"]),
          replaceOf(lfSlice(0, 10), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const trace = traceOf(observations);
    const result = returned(trace);
    if (result?.success !== true || expected.verdict !== "accepted") return pass;
    return (
      differs(
        "file",
        ONLY_THE_MATCH,
        bytesOn(trace.file),
        expected.bytes,
        "the file afterwards is not the model's copies replaced in the file's style"
      ) ??
      differs(
        "result",
        ONLY_THE_MATCH,
        result.edits_applied,
        expected.editsApplied,
        "edits_applied is not the number of copies replaced"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the CR of the deleted break left behind",
      law: ONLY_THE_MATCH,
      history: { constructed: "a CRLF line deleted with its leading break" },
      corrupt: (trace) => withFile(trace, "alpha\r\r\nbeta\r\n"),
    },
    {
      name: "the lone CR after a copy written as CRLF",
      law: ONLY_THE_MATCH,
      history: {
        constructed: "copies in a mixed file that start at a lone LF, one before a lone CR",
      },
      corrupt: (trace) => withFile(trace, "vX\r\nvX\r\n"),
    },
    {
      name: "edits_applied counts one copy too many",
      law: ONLY_THE_MATCH,
      history: { constructed: "every copy in a CRLF file, new text in LF" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "result"
            ? {
                ...observation,
                value: {
                  ...(observation.value as { returned: ResultData; valid: boolean }),
                  returned: {
                    ...(observation.value as { returned: ResultData }).returned,
                    edits_applied: 3,
                  },
                },
              }
            : observation
        ),
    },
  ],
});

// Every file state the tools meet: text in any style, empty, missing, a directory, past and at
// the size limit, bytes that are not UTF-8 and random bytes. The size-limit files are few: each
// writes a megabyte.
const anyKind = fc.oneof(
  {
    weight: 150,
    arbitrary: fc.constantFrom<FileKind>(
      "text",
      "text",
      "text",
      "empty",
      "missing",
      "directory",
      "invalid",
      "random"
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom<FileKind>("fit", "over") }
);

oracleProperty({
  id: "file-edit-a-refusal-leaves-the-file",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/file_edit_insert.ts#createMissingFile",
    "src/node/services/tools/editableText.ts#decodeEditableText",
  ],
  law: {
    statement:
      "For every edit the tools refuse (the input schema refuses its arguments, or execute returns success:false), the path afterwards holds exactly what it held: the same bytes, still missing, or still a directory.",
    authority:
      'src/common/types/tools.ts EDIT_FAILED_NOTE_PREFIX ("EDIT FAILED - file was NOT modified."); file_edit_replace.test.ts "does not modify the file when old_string is missing" and "... is ambiguous"; file_edit_insert.test.ts "fails when guard is not found and does not modify the file"; fileCommon.ts MAX_FILE_SIZE and validateFileSize.',
    limits: "An edit that execute accepts is judged by the other laws.",
  },
  histories: {
    arbitrary: historyArb(anyKind, EVERY_STYLE, anyEdit(2)),
    ...RUNS,
    ...reach(["too large", "not UTF-8", "directory", "missing file", "not unique"]),
    constructed: [
      {
        name: "a file one byte over the size limit",
        enters: ["too large"],
        build: built("over", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "a Latin-1 byte on another line",
        enters: ["not UTF-8"],
        build: built(
          "invalid",
          fileOf("lf", ["alpha", "beta", "gamma"]),
          replaceOf(lfSlice(6, 4), editText("X")),
          { line: 0, bytes: 0 }
        ),
      },
      {
        name: "an insert into a directory",
        enters: ["directory"],
        build: built(
          "directory",
          fileOf("lf", ["alpha"]),
          insertOf("after", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "a replace in a missing file",
        enters: ["missing file"],
        build: built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "an ambiguous replace",
        enters: ["not unique"],
        build: built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
      },
    ],
  },
  ...COMMON,
  check: (plan, observations) => {
    const trace = traceOf(observations);
    if (!refusedByTool(trace)) return pass;
    return (
      differs(
        "file",
        REFUSAL_KEEPS,
        trace.file,
        stateBefore(plan.file),
        "a refused edit changed the path"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "an ambiguous replace written anyway",
      law: REFUSAL_KEEPS,
      history: { constructed: "an ambiguous replace" },
      corrupt: (trace) => withFile(trace, "X\nX\n"),
    },
  ],
});

/**
 * The words that name a refusal's cause, so the model can act on it: the error must match every
 * pattern (RegExp sources, read without case). A needle's field is old_string, or the anchor the
 * insert gave.
 */
function causeWords(edit: PlanEdit, refusal: Exclude<Refusal, "schema">): string[] {
  const field =
    edit.tool === "file_edit_replace_string"
      ? "old_string"
      : edit.anchor === "after"
        ? "insert_after"
        : "insert_before";
  const words: Record<Exclude<Refusal, "schema">, string[]> = {
    "missing file": ["no such file|not found|does not exist|missing"],
    directory: ["\\bdirectory\\b"],
    "too large": ["\\btoo large\\b"],
    "not UTF-8": ["\\bUTF-8\\b"],
    "not found": [`\\b${field}\\b`, "not found|unable to find|does not exist"],
    "not unique": [`\\b${field}\\b`, "more than one|multiple"],
    count: ["\\breplace_count\\b"],
    "no anchor": ["\\binsert_before\\b", "\\binsert_after\\b"],
    "no text to anchor": ["\\bempty\\b|\\bmissing\\b"],
  };
  return words[refusal];
}

oracleProperty({
  id: "file-edit-a-refusal-says-why",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/file_edit_insert.ts#createMissingFile",
    "src/node/services/tools/editableText.ts#decodeEditableText",
  ],
  law: {
    statement:
      "For every edit the input schema accepts and execute refuses, the result is an error result (success:false) whose error is not empty and names the cause the model can act on: the missing path, the directory, the size limit, UTF-8, the needle's field and that it is missing or not unique, replace_count, both anchor fields, or the empty file.",
    authority:
      `${REFUSAL_DECISION}: for every file edit the tools refuse, the result is an error result whose message is non-empty and names the cause the model can act on. ` +
      'file_edit_replace_shared.test.ts "file_edit_replace_string error includes agent note field" (the error contains "old_string not found"); file_edit_insert.test.ts "fails when guard matches multiple times" ("multiple times") and "fails when no guards are provided" ("Provide either insert_before or insert_after guard"); fileCommon.test.ts "should return error for files exceeding size limit" ("too large"); src/common/types/tools.ts FileEditErrorResult (error: string).',
    limits:
      "Only the words that name the cause are read: the rest of the error, its advice and the agent note are not judged. A schema refusal has no result (its issues are the schema law's), and a refusal of random bytes, whose cause the model does not predict, is judged only for a non-empty error.",
  },
  histories: {
    arbitrary: historyArb(anyKind, EVERY_STYLE, anyEdit(2)),
    ...RUNS,
    ...reach([
      "missing file",
      "directory",
      "too large",
      "not UTF-8",
      "needle not found",
      "needle of whitespace only",
      "not unique",
      "replace_count above the copies",
      "no anchor",
      "anchor on a missing or empty file",
    ]),
    // One history for each cause, and for each tool where the tools word it apart.
    constructed: [
      {
        name: "a replace in a missing file",
        enters: ["missing file"],
        build: built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "an insert into a directory",
        enters: ["directory"],
        build: built(
          "directory",
          fileOf("lf", ["alpha"]),
          insertOf("after", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "a replace in a file one byte over the size limit",
        enters: ["too large"],
        build: built("over", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "a Latin-1 byte on another line",
        enters: ["not UTF-8"],
        build: built(
          "invalid",
          fileOf("lf", ["alpha", "beta", "gamma"]),
          replaceOf(lfSlice(6, 4), editText("X")),
          { line: 0, bytes: 0 }
        ),
      },
      {
        name: "an old_string not in the file",
        enters: ["needle not found"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "beta"]),
          replaceOf(vocab("not in any file"), editText("X"))
        ),
      },
      {
        name: "an anchor not in the file",
        enters: ["needle not found"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta"]),
          insertOf("after", vocab("not in any file"), editText("X"))
        ),
      },
      // A needle of whitespace only has no token for the hint to look for.
      {
        name: "an old_string of one line break in a file without one",
        enters: ["needle not found", "needle of whitespace only"],
        build: built(
          "text",
          fileOf("lf", ["alpha"], { finalBreak: false }),
          replaceOf(vocab("\n"), editText("X"))
        ),
      },
      {
        name: "an anchor of one line break in a file without one",
        enters: ["needle not found", "needle of whitespace only"],
        build: built(
          "text",
          fileOf("lf", ["alpha"], { finalBreak: false }),
          insertOf("before", vocab("\n"), editText("X"))
        ),
      },
      {
        name: "an ambiguous replace",
        enters: ["not unique"],
        build: built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
      },
      {
        name: "an ambiguous anchor",
        enters: ["not unique"],
        build: built(
          "text",
          fileOf("lf", ["k", "k"]),
          insertOf("before", lfSlice(0, 1), editText("X"))
        ),
      },
      {
        name: "replace_count above the copies",
        enters: ["replace_count above the copies"],
        build: built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 2)),
      },
      {
        name: "no anchor in a file with text",
        enters: ["no anchor"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("none", lfSlice(0, 0), editText("X"))
        ),
      },
      {
        name: "an anchor on a missing file",
        enters: ["anchor on a missing or empty file", "missing file"],
        build: built(
          "missing",
          fileOf("lf", ["alpha"]),
          insertOf("after", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "an anchor on an empty file",
        enters: ["anchor on a missing or empty file"],
        build: built(
          "empty",
          fileOf("lf", ["alpha"]),
          insertOf("before", lfSlice(0, 5), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (plan, observations, expected) => {
    const trace = traceOf(observations);
    // A schema refusal has no result: its issues are the schema law's.
    if (!trace.schema) return pass;
    const result = returned(trace);
    const owed =
      expected.verdict === "refused" && expected.refusal !== "schema"
        ? expected.refusal
        : undefined;
    if (owed === undefined && result?.success !== false) return pass;
    if (result?.success !== false || typeof result.error !== "string" || result.error.trim() === "")
      return violation(
        "result",
        `a refused edit gave ${JSON.stringify(trace.outcome ?? null)}, not an error result with an error`,
        SAYS_WHY
      );
    if (owed === undefined) return pass;
    const error = result.error;
    const unnamed = causeWords(plan.edit, owed).filter(
      (word) => !new RegExp(word, "i").test(error)
    );
    return unnamed.length === 0
      ? pass
      : violation(
          "result",
          `the error ${JSON.stringify(error)} does not name its cause (${owed}): no ${unnamed.join(", no ")}`,
          SAYS_WHY
        );
  },
  calibrations: [
    {
      name: "a refusal with an empty error",
      law: SAYS_WHY,
      history: { constructed: "an insert into a directory" },
      corrupt: (trace) =>
        withResult(trace, { returned: { success: false, error: "" }, valid: true }),
    },
    {
      // What a refusal that came back undefined turns into in executeFileEditOperation's catch.
      name: "a refusal with a generic error",
      law: SAYS_WHY,
      history: { constructed: "an ambiguous anchor" },
      corrupt: (trace) =>
        withResult(trace, {
          returned: {
            success: false,
            error: "Failed to edit file: Cannot read properties of undefined (reading 'success')",
          },
          valid: true,
        }),
    },
    {
      name: "a refusal that returned undefined",
      law: SAYS_WHY,
      history: { constructed: "an old_string not in the file" },
      corrupt: (trace) => withResult(trace, { returned: null, valid: false }),
    },
    {
      name: "a missing old_string called ambiguous",
      law: SAYS_WHY,
      history: { constructed: "an old_string not in the file" },
      corrupt: (trace) =>
        withResult(trace, {
          returned: {
            success: false,
            error: "old_string matches more than one place in the file.",
          },
          valid: true,
        }),
    },
  ],
});

oracleProperty({
  id: "file-edit-replace-count-decides-acceptance",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/common/utils/tools/toolDefinitions.ts#FileEditReplaceStringArgsObjectSchema",
    "src/node/services/tools/eol.ts#normalizeNewlinesToLF",
  ],
  law: {
    statement:
      "For every replace, with k the copies of old_string's LF text in the file's LF text, the tool accepts exactly when replace_count is absent or 1 and k is 1 counting overlapping copies (`aa` is twice in `aaa`), replace_count is -1 and k >= 1, or 2 <= replace_count <= k counting left to right without overlap; replace_count 0 or below -1 and an empty old_string are refused, and copies count in both break spellings of a file that mixes them.",
    authority:
      'toolDefinitions.ts file_edit_replace_string: "Fails if old_string is missing, or not unique while replace_count is 1", replace_count "Occurrences to replace (default 1; -1 = all)"; file_edit_replace_shared.ts handleStringReplace. ' +
      `${DECISION}: replace_count 0 or below -1 is refused by the schema (F-DQ1 A); an empty old_string is refused by the schema (F-DQ2 A); a match must be unique across both spellings of the line ending (F-DQ5 A); for a count of 1 overlapping copies count toward uniqueness, counts of 2 and more and -1 stay left to right without overlap (F-DQ6 A); every \\r\\n, \\r and \\n of file and edit text is one line break (F-DQ7 A). ` +
      `${LONE_CR_DECISION}: files that hold a lone CR are generated.`,
    limits: "Files over the size limit are judged by the refusal law.",
  },
  histories: {
    arbitrary: historyArb(
      fc.constantFrom<FileKind>("text", "text", "text", "empty", "missing"),
      EVERY_STYLE,
      replaceArb(1)
    ),
    ...RUNS,
    ...reach([
      "overlapping copies",
      "replace_count 0 or below -1",
      "empty old_string",
      "replace_count above the copies",
      "needle in both spellings",
      "replace_count 1",
      "replace_count above 1",
      "replace_count -1",
      "file with a lone CR",
    ]),
    constructed: [
      {
        name: "aa in aaa",
        enters: ["overlapping copies"],
        build: built("text", fileOf("lf", ["aaa"]), replaceOf(lfSlice(0, 2), editText("X"))),
      },
      {
        name: "replace_count 0",
        enters: ["replace_count 0 or below -1"],
        build: built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"), 0)),
      },
      {
        name: "replace_count -2",
        enters: ["replace_count 0 or below -1"],
        build: built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"), -2)),
      },
      {
        name: "an empty old_string over an emoji",
        enters: ["empty old_string"],
        build: built("text", fileOf("lf", ["😀 ok"]), replaceOf(lfSlice(0, 0), editText("X"))),
      },
      {
        name: "replace_count above the copies",
        enters: ["replace_count above the copies", "replace_count above 1"],
        build: built(
          "text",
          fileOf("lf", ["k", "v", "k"]),
          replaceOf(lfSlice(0, 1), editText("X"), 3)
        ),
      },
      {
        name: "old_string once as written and once in CRLF",
        enters: ["needle in both spellings"],
        build: built(
          "text",
          fileOf("mixed", ["k", "v", "k", "v"], { crlfAt: [false, false, true, true] }),
          replaceOf(lfSlice(0, 3), editText("X"))
        ),
      },
      {
        // 1 is the smallest count the schema takes besides -1.
        name: "replace_count 1 on its one copy",
        enters: ["replace_count 1"],
        build: built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 1)),
      },
      {
        name: "two of three copies",
        enters: ["replace_count above 1"],
        build: built(
          "text",
          fileOf("lf", ["k", "k", "k"]),
          replaceOf(lfSlice(0, 1), editText("X"), 2)
        ),
      },
      {
        name: "every copy in a CRLF file",
        enters: ["replace_count -1"],
        build: built(
          "text",
          fileOf("crlf", ["k", "v", "k"]),
          replaceOf(lfSlice(0, 1), editText("X"), -1)
        ),
      },
      {
        name: "old_string across a lone CR in a file without CRLF",
        enters: ["file with a lone CR"],
        build: built(
          "text",
          fileOf("cr", ["alpha", "beta", "gamma"]),
          replaceOf(lfSlice(0, 10), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const trace = traceOf(observations);
    // A call that threw or returned nothing is the no-throw law's.
    if (trace.schema && returned(trace) == null) return pass;
    const owed = expected.verdict === "accepted";
    return (
      differs(
        "result",
        COUNT_DECIDES,
        accepted(trace),
        owed,
        owed
          ? "the tool refused a replace the count allows"
          : "the tool accepted a replace the count refuses"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "aa in aaa accepted",
      law: COUNT_DECIDES,
      history: { constructed: "aa in aaa" },
      corrupt: (trace) =>
        withResult(trace, { returned: { success: true, edits_applied: 1 }, valid: true }),
    },
    {
      name: "old_string across a lone CR not found",
      law: COUNT_DECIDES,
      history: { constructed: "old_string across a lone CR in a file without CRLF" },
      corrupt: (trace) =>
        withResult(trace, { returned: { success: false, error: "not found" }, valid: true }),
    },
  ],
});

oracleProperty({
  id: "file-edit-insert-lands-at-its-one-anchor",
  owns: [
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/common/utils/tools/toolDefinitions.ts#FileEditInsertArgsObjectSchema",
    "src/node/services/tools/eol.ts#convertNewlines",
    "src/node/services/tools/eol.ts#detectFileEol",
    "src/node/services/tools/eol.ts#normalizeNewlinesToLF",
  ],
  law: {
    statement:
      "For every insert into an existing file, the tool accepts exactly when it names one anchor whose LF text occurs once in the file's LF text, counting overlapping copies and both break spellings of a file that mixes them; the content, its breaks in the file's style (CRLF when the file holds any), then lands immediately before (insert_before) or after (insert_after) that copy, every other byte as it was. A non-empty file without an anchor refuses the insert.",
    authority:
      'toolDefinitions.ts file_edit_insert: "In a non-empty file, anchor with exactly one of insert_before or insert_after", "Anchors must match once", insert_before "content goes immediately before it", insert_after "content goes immediately after it"; file_edit_insert.test.ts "inserts content using insert_after guard when file uses CRLF" and "fails when guard matches multiple times". ' +
      `${DECISION}: a match must be unique across both spellings of the line ending (F-DQ5 A); overlapping copies count toward an anchor's uniqueness (F-DQ6 A); a lone \\r in edit text is a line break (F-DQ7 A). ` +
      `${LONE_CR_DECISION}: files that hold a lone CR are generated, and every byte outside the content stays.`,
    limits: "Missing and empty files are the missing-or-empty law's.",
  },
  histories: {
    arbitrary: historyArb(textKind, EVERY_STYLE, insertArb(1)),
    ...RUNS,
    ...reach([
      "insert_after",
      "insert_before",
      "no anchor",
      "two anchors",
      "overlapping copies",
      "needle in both spellings",
      "needle cuts a CRLF pair",
      "mixed file",
      "file with a lone CR",
    ]),
    constructed: [
      {
        // Twice as written and once in CRLF: three places, so no one anchor.
        name: "an anchor in a mixed file, twice as written and once in CRLF",
        enters: ["needle in both spellings", "mixed file", "insert_after"],
        build: built(
          "text",
          fileOf("mixed", ["k", "v", "k", "v", "k", "v"], {
            crlfAt: [false, false, false, false, true, true],
          }),
          insertOf("after", lfSlice(0, 3), editText("X"))
        ),
      },
      {
        // `\nk\r` copied from a CRLF file: two overlapping places in its LF text.
        name: "an anchor that cuts CRLF pairs in a CRLF file",
        enters: ["needle cuts a CRLF pair", "overlapping copies", "insert_after"],
        build: built(
          "text",
          fileOf("crlf", ["k", "k", "k"]),
          insertOf("after", storedSlice(2, 3), editText("foo\n", "crlf"))
        ),
      },
      {
        name: "aa in aaa as an anchor",
        enters: ["overlapping copies", "insert_after"],
        build: built(
          "text",
          fileOf("lf", ["aaa"]),
          insertOf("after", lfSlice(0, 2), editText("X"))
        ),
      },
      {
        name: "insert_before an anchor that starts with a CRLF break",
        enters: ["insert_before"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta", "gamma"]),
          insertOf("before", lfSlice(10, 6), editText("\nfoo"))
        ),
      },
      {
        name: "insert_after a CRLF line copied with its CR",
        enters: ["insert_after", "needle cuts a CRLF pair"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta", "gamma"]),
          insertOf("after", storedSlice(7, 5), editText("\nfoo"))
        ),
      },
      {
        // `v\nk\r\nv\r\n`: the content goes before the lone LF, which stays.
        name: "insert_before an anchor that starts at a lone LF of a CRLF file",
        enters: ["mixed file", "insert_before"],
        build: built(
          "text",
          fileOf("mixed", ["v", "k", "v"], { crlfAt: [false, true, true] }),
          insertOf("before", lfSlice(1, 2), editText("X"))
        ),
      },
      {
        name: "an anchor across a lone CR in a file without CRLF",
        enters: ["file with a lone CR", "insert_after"],
        build: built(
          "text",
          fileOf("cr", ["alpha", "beta", "gamma"]),
          insertOf("after", lfSlice(0, 10), editText("X"))
        ),
      },
      {
        name: "no anchor in a non-empty file",
        enters: ["no anchor"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("none", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "both anchors",
        enters: ["two anchors"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("both", lfSlice(0, 5), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const trace = traceOf(observations);
    if (trace.schema && returned(trace) == null) return pass;
    const owed = expected.verdict === "accepted";
    return (
      differs(
        "result",
        ONE_ANCHOR,
        accepted(trace),
        owed,
        owed
          ? "the tool refused an insert at one anchor"
          : "the tool accepted an insert without one anchor"
      ) ??
      (owed
        ? differs(
            "file",
            ONE_ANCHOR,
            bytesOn(trace.file),
            expected.bytes,
            "the content did not land at its anchor in the file's style"
          )
        : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "content inserted at the CRLF copy of a doubled anchor",
      law: ONE_ANCHOR,
      history: { constructed: "an anchor in a mixed file, twice as written and once in CRLF" },
      corrupt: (trace) =>
        withFile(
          withResult(trace, { returned: { success: true }, valid: true }),
          "k\nv\nk\nv\nk\r\nvX\r\n"
        ),
    },
  ],
});

oracleProperty({
  id: "file-edit-missing-or-empty-file",
  owns: [
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/file_edit_insert.ts#createMissingFile",
  ],
  law: {
    statement:
      "For every insert into a missing or empty file: without an anchor the missing file is created holding exactly the content and the empty file is filled with exactly it; with an anchor both are refused, and the path stays missing or empty.",
    authority:
      'toolDefinitions.ts file_edit_insert: "a missing or empty file is written without one"; PR #3220; file_edit_insert.test.ts "creates a new file without requiring create flag or guards" and "populates an empty existing file without requiring guards". ' +
      `${DECISION}: an anchor on a missing file is refused (F-DQ3 A).`,
    limits: "A missing file's parent folder exists in every history.",
  },
  histories: {
    arbitrary: historyArb(fc.constantFrom<FileKind>("missing", "empty"), ANY_STYLE, insertArb(1)),
    ...RUNS,
    ...reach(["missing file", "empty file", "anchor on a missing or empty file", "no anchor"]),
    constructed: [
      {
        name: "content creates a missing file",
        enters: ["missing file", "no anchor"],
        build: built(
          "missing",
          fileOf("lf", ["alpha"]),
          insertOf("none", lfSlice(0, 5), editText("foo\n", "crlf"))
        ),
      },
      {
        name: "an anchor on a missing file",
        enters: ["missing file", "anchor on a missing or empty file"],
        build: built(
          "missing",
          fileOf("lf", ["alpha"]),
          insertOf("after", lfSlice(0, 5), editText("foo\n"))
        ),
      },
      {
        name: "content fills an empty file",
        enters: ["empty file", "no anchor"],
        build: built(
          "empty",
          fileOf("lf", []),
          insertOf("none", lfSlice(0, 0), editText("one\ntwo", "mix"))
        ),
      },
      {
        name: "an anchor on an empty file",
        enters: ["empty file", "anchor on a missing or empty file"],
        build: built(
          "empty",
          fileOf("lf", ["alpha"]),
          insertOf("before", lfSlice(0, 5), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (plan, observations, expected) => {
    const trace = traceOf(observations);
    if (trace.schema && returned(trace) == null) return pass;
    const owed = expected.verdict === "accepted";
    return (
      differs(
        "result",
        MISSING_OR_EMPTY,
        accepted(trace),
        owed,
        owed
          ? "the tool refused to write a missing or empty file"
          : "the tool accepted an anchor on a missing or empty file"
      ) ??
      differs(
        "file",
        MISSING_OR_EMPTY,
        trace.file,
        owed ? { kind: "file", bytes: expected.bytes } : stateBefore(plan.file),
        owed
          ? "the file does not hold exactly the content"
          : "the path no longer is missing or empty"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "an anchor on a missing file creates it",
      law: MISSING_OR_EMPTY,
      history: { constructed: "an anchor on a missing file" },
      corrupt: (trace) =>
        withFile(withResult(trace, { returned: { success: true }, valid: true }), "foo\n"),
    },
  ],
});

oracleProperty({
  id: "file-edit-line-ending-style-survives",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/eol.ts#convertNewlines",
    "src/node/services/tools/eol.ts#detectFileEol",
    "src/node/services/tools/eol.ts#normalizeNewlinesToLF",
  ],
  law: {
    statement:
      "For every file with line breaks that are all CRLF (or all LF) and every edit the tools accept, whatever breaks its text uses (\\n, \\r\\n, \\r or a mix), every line break in the file afterwards is CRLF (or LF): no bare CR and no bare LF.",
    authority:
      'PR #1580 (ecd05e4c3, CRLF files edited with LF strings keep CRLF); file_edit_replace.test.ts "matches LF args against a CRLF file and preserves CRLF"; file_edit_insert.test.ts "inserts content using insert_after guard when file uses CRLF". ' +
      `${DECISION}: a lone \\r in edit text is a line break (F-DQ7 A).`,
    limits:
      "Files that mix break styles, or hold a lone CR, have no one style to keep: the matched-text and insert laws judge their bytes. A file without a line break has no style to keep: the missing-or-empty law owns the empty file, and the matched-text law a one-line one.",
  },
  histories: {
    arbitrary: historyArb(textKind, SINGLE, anyEdit(1)),
    ...RUNS,
    ...reach([
      "CRLF file",
      "LF file",
      "edit text with a lone CR",
      "edit text with CRLF",
      "needle cuts a CRLF pair",
    ]),
    constructed: [
      {
        name: "a CRLF line deleted with its leading break",
        enters: ["CRLF file"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "foo", "beta"]),
          replaceOf(lfSlice(5, 4), editText(""))
        ),
      },
      {
        name: "a CRLF line copied with its CR",
        enters: ["CRLF file", "needle cuts a CRLF pair", "edit text with a lone CR"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta", "gamma"]),
          replaceOf(storedSlice(7, 5), editText("BETA\n", "cr"))
        ),
      },
      {
        name: "insert_before an anchor that starts with a CRLF break",
        enters: ["CRLF file"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta", "gamma"]),
          insertOf("before", lfSlice(10, 6), editText("\nfoo"))
        ),
      },
      {
        name: "CRLF and a lone CR written into an LF file",
        enters: ["LF file", "edit text with CRLF", "edit text with a lone CR"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "beta"]),
          replaceOf(lfSlice(0, 10, { spelling: "crlf" }), editText("one\ntwo", "cr"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (plan, observations) => {
    const trace = traceOf(observations);
    const after = bytesOn(trace.file);
    if (!accepted(trace) || after === undefined || plan.file.kind !== "text") return pass;
    // A file without a break has no style to keep (an empty one is filled with exactly the content).
    if (plan.file.segments.every((segment) => segment.brk === "")) return pass;
    const crlfFile = plan.file.segments.some((segment) => segment.brk === "\r\n");
    const breaks = breaksIn(after);
    const kept = crlfFile
      ? breaks.cr === 0 && breaks.lf === 0
      : breaks.cr === 0 && breaks.crlf === 0;
    return kept
      ? pass
      : violation(
          "file",
          `a ${crlfFile ? "CRLF" : "LF"} file holds ${breaks.crlf} CRLF, ${breaks.cr} bare CR and ${breaks.lf} bare LF breaks afterwards`,
          STYLE_SURVIVES
        );
  },
  calibrations: [
    {
      name: "a CRLF pair split by the edit",
      law: STYLE_SURVIVES,
      history: { constructed: "a CRLF line copied with its CR" },
      corrupt: (trace) => withFile(trace, "alpha\r\nBETA\r\n\ngamma\r\n"),
    },
  ],
});

oracleProperty({
  id: "file-edit-bytes-outside-the-edit-stay",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/editableText.ts#decodeEditableText",
  ],
  law: {
    statement:
      "For every edit the tools accept, a file that starts with a UTF-8 byte-order mark still starts with it afterwards; and every edit of a file that is not valid UTF-8 is refused and leaves its bytes untouched.",
    authority: `${DECISION}: keep the BOM; refuse a file that is not valid UTF-8 and leave it untouched, decoding with fatal: true and ignoreBOM: true as memoryService.ts does, and advise bash in the refusal (F-DQ4 A).`,
    limits:
      "The other bytes of an accepted edit are the other laws'. The refusal's advice is text, which no law reads. Encodings other than UTF-8 with a BOM (UTF-16) are not generated.",
  },
  histories: {
    arbitrary: historyArb(fc.constantFrom<FileKind>("text", "invalid"), ANY_STYLE, anyEdit(1)),
    ...RUNS,
    ...reach(["BOM file", "not UTF-8", "mixed file", "accepted"]),
    constructed: [
      {
        name: "a replace in a BOM file that mixes LF and CRLF",
        enters: ["BOM file", "mixed file", "accepted"],
        build: built(
          "text",
          fileOf("mixed", ["alpha", "beta", "gamma"], { bom: true, crlfAt: [true, false, true] }),
          replaceOf(lfSlice(6, 4), editText("BETA\n"))
        ),
      },
      {
        name: "an insert at the first line of a BOM file",
        enters: ["BOM file", "accepted"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta"], { bom: true }),
          insertOf("before", lfSlice(0, 5), editText("foo\n"))
        ),
      },
      ...INVALID.map((_, bytes) => ({
        name: `invalid UTF-8 run ${bytes} on another line`,
        enters: ["not UTF-8"],
        build: built(
          "invalid",
          fileOf("lf", ["alpha", "beta", "gamma"]),
          bytes % 2 === 0
            ? replaceOf(lfSlice(6, 4), editText("X"))
            : insertOf("after", lfSlice(6, 4), editText("X")),
          { line: 0, bytes }
        ),
      })),
    ],
  },
  ...COMMON,
  check: (plan, observations) => {
    const trace = traceOf(observations);
    if (plan.file.kind === "invalid") {
      if (trace.schema && returned(trace) == null) return pass;
      return (
        differs(
          "result",
          BYTES_STAY,
          refusedByTool(trace),
          true,
          "an edit of a file that is not UTF-8 was accepted"
        ) ??
        differs(
          "file",
          BYTES_STAY,
          trace.file,
          stateBefore(plan.file),
          "a file that is not UTF-8 changed"
        ) ??
        pass
      );
    }
    const after = bytesOn(trace.file);
    if (plan.file.kind !== "text" || !plan.file.bom || !accepted(trace) || after === undefined)
      return pass;
    return after.startsWith(BOM)
      ? pass
      : violation("file", "the byte-order mark is gone", BYTES_STAY);
  },
  calibrations: [
    {
      name: "the byte-order mark dropped",
      law: BYTES_STAY,
      history: { constructed: "an insert at the first line of a BOM file" },
      corrupt: (trace) => withFile(trace, "foo\r\nalpha\r\nbeta\r\n"),
    },
    {
      name: "a Latin-1 byte rewritten as U+FFFD",
      law: BYTES_STAY,
      history: { constructed: "invalid UTF-8 run 0 on another line" },
      corrupt: (trace) =>
        withFile(
          withResult(trace, { returned: { success: true, edits_applied: 1 }, valid: true }),
          "\xEF\xBF\xBDalpha\nX\ngamma\n"
        ),
    },
  ],
});

/** The lines a refusal's note names: `line 7` in "It matches the text at line 7 ...". */
function namedLines(note: string | undefined): number[] {
  return [
    ...new Set([...(note ?? "").matchAll(/\bline (\d+)\b/g)].map((match) => Number(match[1]))),
  ];
}
/** The trace with a refusal whose note names `line`. */
const withNamedLine = (trace: readonly { checkpoint: string; value: unknown }[], line: number) =>
  withResult(trace, {
    returned: {
      success: false,
      error: "old_string not found",
      note: `It matches the text at line ${line} only when whitespace is ignored.`,
    },
    valid: true,
  });
/** The refusal's result, and its near match, when the needle does not occur. */
function nearRefusal(
  observations: readonly { checkpoint: string; value: unknown }[],
  expected: Expected
): { note: string | undefined; near: NearMatch } | undefined {
  const result = returned(traceOf(observations));
  if (expected.verdict !== "refused" || expected.near === null || result?.success !== false)
    return undefined;
  return { note: result.note, near: expected.near };
}

// Text files, and now and then one whose first line holds single-letter words.
const hintHistories = historyArb(
  fc.oneof(
    { weight: 19, arbitrary: textKind },
    { weight: 1, arbitrary: fc.constant<FileKind>("words") }
  ),
  ANY_STYLE,
  anyEdit(6)
);

oracleProperty({
  id: "file-edit-hint-names-the-right-line",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_replace_shared.ts#whitespaceMismatchHint",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
  ],
  law: {
    statement:
      "For every edit refused because old_string or the anchor does not occur, the note names a line exactly when the needle with each whitespace run read as any whitespace or none matches exactly one place in the file (overlapping places count as two), and then it names that place's 1-based start line; zero or two places name no line.",
    authority:
      'file_edit_replace_shared.ts whitespaceMismatchHint (#2732): "It names the 1-based line where the whitespace-insensitive match starts", "Two near matches: naming the first could send the retry to the wrong block"; file_edit_replace_shared.test.ts "names the line of a whitespace-only mismatch" and "names no line when nothing matches even ignoring whitespace"; file_edit_insert.test.ts "names the line of a guard that differs only in whitespace".',
    limits:
      "A needle of more than 200 tokens, and a search that needs a step past its budget, get the generic note, which their own laws judge. A needle of whitespace only has no place. Lines are counted by LF: the hint's histories hold no lone CR.",
  },
  histories: {
    arbitrary: hintHistories,
    ...RUNS,
    ...reach([
      "one near match",
      "near matches in two places",
      "no near match",
      "needle at the token cap",
      "needle of whitespace only",
      "CRLF file",
      "near match at the step budget",
    ]),
    constructed: [
      {
        name: "spaces read as tabs on line 2",
        enters: ["one near match"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "  return total;", "beta"]),
          replaceOf(lfSlice(6, 15, { whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        // `alpha beta`: `alpha` also starts line 1, where `beta` does not follow it, so the
        // search must go on to line 3.
        name: "a near match after its first word on another line",
        enters: ["one near match"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "gamma", "alpha", "beta"]),
          replaceOf(lfSlice(12, 10, { whitespace: "joined" }), editText("X"))
        ),
      },
      {
        name: "the same near match on two lines",
        enters: ["near matches in two places"],
        build: built(
          "text",
          fileOf("lf", ["  return total;", "  return total;"]),
          replaceOf(lfSlice(0, 15, { whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        // `a a` loosened is `a\s*a`: it starts at both the first and the second `a` of `aaa`.
        name: "near matches that overlap",
        enters: ["near matches in two places"],
        build: built("text", fileOf("lf", ["aaa"]), replaceOf(vocab("a a"), editText("X"))),
      },
      {
        name: "two lines joined into one in a CRLF file",
        enters: ["one near match", "CRLF file"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta"]),
          replaceOf(lfSlice(0, 10, { whitespace: "joined" }), editText("X"))
        ),
      },
      {
        name: "an anchor with spaces read as tabs",
        enters: ["one near match"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "  return total;"]),
          insertOf("after", lfSlice(6, 15, { whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        // The second near match is searched for one character on: an emoji is two UTF-16
        // units, and the search must not find the first match again from inside it.
        name: "a near match that starts with an emoji",
        enters: ["one near match"],
        build: built(
          "text",
          fileOf("lf", ["😀 ok"], { finalBreak: false }),
          insertOf("after", lfSlice(0, 3, { whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        name: "a needle nowhere in the file",
        enters: ["no near match"],
        build: built(
          "text",
          fileOf("lf", ["alpha", "beta"]),
          replaceOf(vocab("not in any file"), editText("X"))
        ),
      },
      {
        // `$1$$` is in the file's text with its whitespace taken out, but the file splits it
        // with a space, and a whitespace run of the needle is the only place that may differ.
        name: "a word of the needle that the file splits with a space",
        enters: ["no near match"],
        build: built(
          "text",
          fileOf("lf", ["group $1 $$"]),
          replaceOf(vocab("$1$$"), editText("X"))
        ),
      },
      {
        // A needle of whitespace only has no token, so it has no near match, even in an empty
        // file, where an empty pattern would match once.
        name: "a line break as old_string in an empty file",
        enters: ["needle of whitespace only", "no near match"],
        build: built("text", fileOf("lf", []), replaceOf(vocab("\n"), editText("X"))),
      },
      {
        name: "a needle at the token cap",
        enters: ["needle at the token cap", "one near match"],
        build: built(
          "text",
          fileOf("lf", [LONG_LINE, LONG_LINE]),
          replaceOf(lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        // The search checks a copy per word of line 1, each MAX_HINT_TOKENS steps, and finds
        // its place on line 2 at the budget's last step.
        name: "a near match at the step budget's last step",
        enters: ["near match at the step budget", "one near match"],
        build: builtWords(WORDS_AT_THE_BUDGET, fileOf("lf", [LETTERS_LINE]), lettersReplace),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const refusal = nearRefusal(observations, expected);
    if (refusal === undefined || refusal.near.tokens > MAX_HINT_TOKENS || refusal.near.gaveUp)
      return pass;
    const line = refusal.near.line;
    return (
      differs(
        "result",
        HINT_LINE,
        namedLines(refusal.note),
        line === null ? [] : [line],
        line === null
          ? "the note names a line though no one place matches"
          : "the note does not name the one near match's line"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the first of two near matches named",
      law: HINT_LINE,
      history: { constructed: "the same near match on two lines" },
      corrupt: (trace) => withNamedLine(trace, 1),
    },
  ],
});

oracleProperty({
  id: "file-edit-long-needle-names-no-line",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_replace_shared.ts#whitespaceMismatchHint",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
  ],
  law: {
    statement:
      "For every edit refused because old_string or the anchor does not occur, whose needle holds more than 200 tokens (runs of characters that are not whitespace), the note names no line, however its near matches fall.",
    authority: `${HINT_DECISION}: FE-P1, "for every needle of more than 200 tokens, the note names no line" (file_edit_replace_shared.ts MAX_WHITESPACE_HINT_TOKENS).`,
    limits: "Which generic note the refusal gives is not judged.",
  },
  histories: {
    arbitrary: hintHistories,
    ...RUNS,
    ...reach(["needle over the token cap"]),
    constructed: [
      {
        // One near match, which a needle of 200 tokens would name.
        name: "a needle over the token cap",
        enters: ["needle over the token cap"],
        build: built(
          "text",
          fileOf("lf", ["alpha", LONG_LINE, LONG_LINE]),
          replaceOf(lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
        ),
      },
      {
        name: "an anchor over the token cap",
        enters: ["needle over the token cap"],
        build: built(
          "text",
          fileOf("crlf", [LETTERS_LINE, "beta"]),
          insertOf("after", lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const refusal = nearRefusal(observations, expected);
    if (refusal === undefined || refusal.near.tokens <= MAX_HINT_TOKENS) return pass;
    return (
      differs(
        "result",
        LONG_NEEDLE,
        namedLines(refusal.note),
        [],
        "the note names a line for a needle over the token cap"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the one near match of a needle over the cap named",
      law: LONG_NEEDLE,
      history: { constructed: "a needle over the token cap" },
      corrupt: (trace) => withNamedLine(trace, 2),
    },
  ],
});

oracleProperty({
  id: "file-edit-hint-search-keeps-its-step-budget",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_replace_shared.ts#whitespaceMismatchHint",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
  ],
  law: {
    statement:
      "For every edit refused because old_string or the anchor does not occur, the hint's search ends within its budget of 4 000 000 steps or gives the generic note: it reads the copies of the needle's tokens, joined, in the file's text with its whitespace taken out, left to right up to the second near match, a step is one token of one copy checked, and a search that needs a step past the budget names no line.",
    authority: `${HINT_DECISION}: FE-H Option A, the hint stops after two places and has a total step budget of a few million steps, past which it gives the generic note; FE-P3, "for every refused edit, the hint search ends within the step budget or gives the generic note". Codex security review of PR #8255: the search took 0.9 s and 62 MiB on a 1 MiB file.`,
    limits:
      "The search's time and memory are not measured: the budget shows in the note. A search that ends within the budget is judged by the hint-names-the-right-line law.",
  },
  histories: {
    arbitrary: hintHistories,
    ...RUNS,
    ...reach(["search past the step budget"]),
    constructed: [
      {
        // The search would check half a million copies, each MAX_HINT_TOKENS steps, before the
        // one near match on line 2.
        name: "a megabyte of single-letter words before the near match",
        enters: ["search past the step budget"],
        build: builtWords(WORDS_TO_THE_LIMIT, fileOf("lf", [LETTERS_LINE]), lettersReplace),
      },
      {
        name: "an anchor's near match one copy past the step budget",
        enters: ["search past the step budget"],
        build: builtWords(
          WORDS_AT_THE_BUDGET + 1,
          fileOf("lf", [LETTERS_LINE]),
          insertOf("after", lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    const refusal = nearRefusal(observations, expected);
    if (!refusal?.near.gaveUp) return pass;
    return (
      differs(
        "result",
        STEP_BUDGET,
        namedLines(refusal.note),
        [],
        "the note names a line though the search needed a step past its budget"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the near match past the budget named",
      law: STEP_BUDGET,
      history: { constructed: "a megabyte of single-letter words before the near match" },
      corrupt: (trace) => withNamedLine(trace, 2),
    },
  ],
});

oracleProperty({
  id: "file-edit-schema-issue-names-its-field-and-rule",
  owns: [
    "src/common/utils/tools/toolDefinitions.ts#FileEditReplaceStringArgsObjectSchema",
    "src/common/utils/tools/toolDefinitions.ts#FileEditInsertArgsObjectSchema",
  ],
  law: {
    statement:
      "For every argument object the input schema refuses for one of these tools' rules (an empty old_string or anchor, replace_count 0 or below -1, both anchors), an issue names the field in its path and the rule it broke in its message: the minimum length 1, the counts -1 and 1, or both anchors.",
    authority: `${HINT_DECISION}: FE-P2, "for every argument object the schema refuses, the issue names the rule it broke and the field"; toolDefinitions.ts FileEditReplaceStringArgsObjectSchema and FileEditInsertArgsObjectSchema.`,
    limits:
      "The rest of an issue's wording is not judged, nor arguments of the wrong type, which no history makes.",
  },
  histories: {
    arbitrary: historyArb(textKind, SINGLE, anyEdit(1)),
    ...RUNS,
    ...reach(["empty old_string", "replace_count 0 or below -1", "two anchors", "empty anchor"]),
    constructed: [
      {
        name: "an empty old_string",
        enters: ["empty old_string"],
        build: built("text", fileOf("lf", ["alpha"]), replaceOf(vocab(""), editText("X"))),
      },
      {
        name: "replace_count 0",
        enters: ["replace_count 0 or below -1"],
        build: built("text", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"), 0)),
      },
      {
        name: "an empty old_string with replace_count -2",
        enters: ["empty old_string", "replace_count 0 or below -1"],
        build: built("text", fileOf("lf", ["alpha"]), replaceOf(vocab(""), editText("X"), -2)),
      },
      {
        name: "both anchors",
        enters: ["two anchors"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("both", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "an empty insert_before",
        enters: ["empty anchor"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("before", lfSlice(0, 0), editText("X"))
        ),
      },
      {
        name: "both anchors empty",
        enters: ["two anchors", "empty anchor"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("both", lfSlice(0, 0), editText("X"))
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations, expected) => {
    if (expected.verdict !== "refused") return pass;
    const issues = traceOf(observations).issues;
    for (const rule of expected.rules) {
      const named = issues.some(
        (issue) =>
          rule.fields.includes(issue.path[0]) &&
          rule.terms.every((term) => new RegExp(term, "u").test(issue.message))
      );
      if (!named)
        return violation(
          "issues",
          `no issue names ${rule.fields.join(" or ")} with ${rule.terms.join(" and ")}`,
          SCHEMA_NAMES,
          { actual: issues, expected: rule }
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "the count's issue without its rule",
      law: SCHEMA_NAMES,
      history: { constructed: "replace_count 0" },
      corrupt: (trace) =>
        withIssues(trace, [{ path: ["replace_count"], message: "Invalid input" }]),
    },
    {
      name: "the anchors' issue without its field",
      law: SCHEMA_NAMES,
      history: { constructed: "both anchors" },
      corrupt: (trace) =>
        withIssues(trace, [
          { path: [], message: "Provide only one of insert_before or insert_after (not both)." },
        ]),
    },
  ],
});

oracleProperty({
  id: "file-edit-no-throw",
  owns: [
    "src/node/services/tools/file_edit_replace_shared.ts#handleStringReplace",
    "src/node/services/tools/file_edit_insert.ts#insertContent",
    "src/node/services/tools/file_edit_insert.ts#createMissingFile",
    "src/node/services/tools/editableText.ts#decodeEditableText",
    "src/common/utils/tools/toolDefinitions.ts#FileEditReplaceStringArgsObjectSchema",
    "src/common/utils/tools/toolDefinitions.ts#FileEditInsertArgsObjectSchema",
  ],
  law: {
    statement:
      "For every argument object the input schema accepts and every state of the path (missing, empty, a directory, over the size limit, any bytes), execute returns a result object, one the tool's result schema accepts, and does not throw.",
    authority:
      'file_edit_operation.ts executeFileEditOperation\'s catch ("Failed to edit file"); file_edit_insert.ts createFileEditInsertTool\'s catch ("Failed to insert content"); toolDefinitions.ts FileEditReplaceStringToolResultSchema and FileEditInsertToolResultSchema.',
    limits: "Runtimes other than the local one are not driven.",
  },
  histories: {
    arbitrary: historyArb(anyKind, EVERY_STYLE, anyEdit(2)),
    ...RUNS,
    ...reach([
      "random bytes",
      "directory",
      "too large",
      "at the size limit",
      "missing file",
      "empty file",
      "not UTF-8",
      "not unique",
      "replace_count above the copies",
      "anchor on a missing or empty file",
      "no anchor",
      "a huge needle",
    ]),
    constructed: [
      {
        name: "a replace in a file at the size limit",
        enters: ["at the size limit"],
        build: built(
          "fit",
          fileOf("crlf", ["alpha", "beta"]),
          replaceOf(lfSlice(0, 5), editText("one\ntwo"))
        ),
      },
      {
        name: "an insert in a file one byte over the size limit",
        enters: ["too large"],
        build: built(
          "over",
          fileOf("lf", ["alpha"]),
          insertOf("after", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "a replace in a directory",
        enters: ["directory"],
        build: built("directory", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "random bytes",
        enters: ["random bytes"],
        build: (generated: History): History => ({
          ...generated,
          kind: "random",
          random: [0xff, 0xfe, 0x61, 0x00, 0x0d, 0x0a, 0xc3, 0x28, 0x61],
          edit: replaceOf(vocab("aaa"), editText("X"), -1),
        }),
      },
      {
        name: "a replace in a missing file",
        enters: ["missing file"],
        build: built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
      },
      {
        name: "an insert into an empty file",
        enters: ["empty file"],
        build: built("empty", fileOf("lf", []), insertOf("none", lfSlice(0, 0), editText("X"))),
      },
      // Each refusal the edit itself returns, so a refusal that is not a result object shows.
      {
        name: "an ambiguous replace",
        enters: ["not unique"],
        build: built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
      },
      {
        name: "replace_count above the copies",
        enters: ["replace_count above the copies"],
        build: built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 2)),
      },
      {
        name: "an ambiguous anchor",
        enters: ["not unique"],
        build: built(
          "text",
          fileOf("lf", ["k", "k"]),
          insertOf("after", lfSlice(0, 1), editText("X"))
        ),
      },
      {
        name: "an anchor on an empty file",
        enters: ["anchor on a missing or empty file", "empty file"],
        build: built(
          "empty",
          fileOf("lf", ["alpha"]),
          insertOf("before", lfSlice(0, 5), editText("X"))
        ),
      },
      {
        name: "no anchor in a file with text",
        enters: ["no anchor"],
        build: built(
          "text",
          fileOf("lf", ["alpha"]),
          insertOf("none", lfSlice(0, 0), editText("X"))
        ),
      },
      {
        name: "old_string a flood of line breaks",
        enters: ["a huge needle"],
        build: built("text", fileOf("lf", ["alpha", "beta"]), replaceOf(flood(0), editText("X"))),
      },
      {
        name: "an anchor a flood of line breaks",
        enters: ["a huge needle"],
        build: built(
          "text",
          fileOf("crlf", ["alpha", "beta"]),
          insertOf("after", flood(0), editText("X"))
        ),
      },
      {
        // Not in the file, so the whitespace hint looks for it with the space loosened.
        name: "old_string a 50 000-character word and a space",
        enters: ["a huge needle"],
        build: built("text", fileOf("lf", ["alpha", "beta"]), replaceOf(flood(1), editText("X"))),
      },
      {
        name: "a Latin-1 byte on another line",
        enters: ["not UTF-8"],
        build: built(
          "invalid",
          fileOf("lf", ["alpha", "beta"]),
          insertOf("after", lfSlice(6, 4), editText("X")),
          { line: 0, bytes: 0 }
        ),
      },
    ],
  },
  ...COMMON,
  check: (_plan, observations) => {
    const trace = traceOf(observations);
    if (trace.schemaThrew !== undefined)
      return violation("schema", `the input schema threw ${trace.schemaThrew}`, NO_THROW);
    if (!trace.schema) return pass;
    const outcome = trace.outcome;
    if (outcome === undefined)
      return violation("result", "the driver recorded no result", NO_THROW);
    if ("threw" in outcome) return violation("result", `execute threw ${outcome.threw}`, NO_THROW);
    return outcome.valid
      ? pass
      : violation(
          "result",
          `the result schema refuses ${JSON.stringify(outcome.returned)}`,
          NO_THROW
        );
  },
  calibrations: [
    {
      name: "execute threw on a directory",
      law: NO_THROW,
      history: { constructed: "a replace in a directory" },
      corrupt: (trace) => withResult(trace, { threw: "Error: EISDIR" }),
    },
    {
      name: "a refusal without its error",
      law: NO_THROW,
      history: { constructed: "a replace in a missing file" },
      corrupt: (trace) => withResult(trace, { returned: { success: false }, valid: false }),
    },
  ],
});
