/**
 * The rules of the text edit tools (file_edit_replace_string, file_edit_insert) as a model, for
 * fileEditTools.tear.test.ts: generated files and edits, and what each edit must do. Ported from
 * the fileEditTools oracle's model, which reads only lines, break style, BOM flag and edit text,
 * never production. Its rules, their authority (Decisions by Thomas Kosiewski, GitHub ThomasK33,
 * 2026-12-05 and 2026-12-06; the oracle program lead under his delegation, 2026-12-06 and
 * 2026-12-09; PR #1580; #2732; #3763) and limits are stated in the test file's header.
 */
import { gen, type Gen } from "@anomaly/tear/pbt";

// file_edit_replace_shared.ts: a needle of more tokens than this gets the generic note.
export const MAX_HINT_TOKENS = 200;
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
// fileCommon.ts MAX_FILE_SIZE: the size a file may have and still be edited.
export const MAX_FILE_BYTES = 1024 * 1024;
// Single-letter words before LETTERS_LINE: as many as put its place at the step budget's last
// step, and the most that keep the file, LETTERS_LINE and its LF within the size limit.
const WORDS_AT_THE_BUDGET = HINT_STEP_BUDGET / MAX_HINT_TOKENS - 1;
const WORDS_TO_THE_LIMIT = Math.floor((MAX_FILE_BYTES - LETTERS_LINE.length - 1) / 2);
export const BOM = "\xEF\xBB\xBF";
// Byte runs that are not UTF-8: a Latin-1 é, a lone continuation byte, an encoded surrogate
// (CESU-8), an overlong `/`, a truncated four-byte sequence and a byte UTF-8 never uses.
const INVALID: readonly string[] = ["\xE9", "\x80", "\xED\xA0\x80", "\xC0\xAF", "\xF0\x9F", "\xFF"];

/** Bytes as a string of one character per byte (latin1), so observations stay plain data. */
const utf8Bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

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
export interface History {
  kind: FileKind;
  file: FileHistory;
  /** For an invalid file: the line whose start gets which INVALID run. */
  invalid: { line: number; bytes: number };
  random: number[];
  /** For a words file: how many single-letter words its first line holds. */
  words: number;
  edit: ReplaceHistory | InsertHistory;
}

const nat = (max: number) => gen.int({ min: 0, max });
const spellingGen: Gen<Spelling> = gen.constantFrom<Spelling>("lf", "crlf", "cr", "mix");
const whitespaceGen = (changed: number): Gen<Whitespace> =>
  gen.frequency([
    { weight: 10 - changed, gen: gen.constant<Whitespace>("kept") },
    { weight: changed, gen: gen.constantFrom<Whitespace>("tabs", "spaces", "joined", "trailing") },
  ]);
const needleGen = (changed: number): Gen<NeedleHistory> =>
  gen.record({
    source: gen.frequency([
      { weight: 49, gen: gen.constantFrom<NeedleHistory["source"]>("lf", "lf", "file", "text") },
      { weight: 1, gen: gen.constant<NeedleHistory["source"]>("flood") },
    ]),
    at: nat(600),
    length: nat(16),
    whole: gen.frequency([
      { weight: 9, gen: gen.constant(false) },
      { weight: 1, gen: gen.constant(true) },
    ]),
    text: nat(TEXTS.length - 1),
    spelling: spellingGen,
    whitespace: whitespaceGen(changed),
  });
const editTextGen: Gen<EditText> = gen.record({
  text: nat(TEXTS.length - 1),
  spelling: spellingGen,
});
const countGen: Gen<Count> = gen.constantFrom<Count>("absent", null, 1, 2, 3, 4, -1, 0, -2);
const replaceGen = (changed: number): Gen<ReplaceHistory> =>
  gen.record({
    kind: gen.constant<"replace">("replace"),
    old: needleGen(changed),
    replacement: editTextGen,
    wrapsOld: gen.frequency([
      { weight: 4, gen: gen.constant(false) },
      { weight: 1, gen: gen.constant(true) },
    ]),
    count: countGen,
  });
const insertGen = (changed: number): Gen<InsertHistory> =>
  gen.record({
    kind: gen.constant<"insert">("insert"),
    anchor: gen.constantFrom<AnchorKind>("after", "before", "after", "before", "none", "both"),
    at: needleGen(changed),
    content: editTextGen,
  });
const fileGen = (styles: readonly Style[]): Gen<FileHistory> =>
  gen.record({
    lines: gen.array(nat(LINES.length - 1), { maxLength: MAX_LINES }),
    style: gen.constantFrom(...styles),
    crlfAt: gen.array(gen.bool(), { minLength: MAX_LINES, maxLength: MAX_LINES }),
    crAt: gen.array(gen.bool(), { minLength: MAX_LINES, maxLength: MAX_LINES }),
    finalBreak: gen.bool(),
    bom: gen.bool(),
  });
export const EVERY_STYLE: readonly Style[] = ["lf", "crlf", "mixed", "cr", "mixed-cr"];
/** Mostly text files; every other kind of path now and then. */
const kindGen: Gen<FileKind> = gen.frequency([
  { weight: 12, gen: gen.constant<FileKind>("text") },
  {
    weight: 1,
    gen: gen.constantFrom<FileKind>("empty", "missing", "directory", "invalid", "random"),
  },
]);
/** A generated history: any path state, any break style, a replace or an insert. */
export const historyGen = (changed = 2): Gen<History> =>
  gen.record({
    kind: kindGen,
    file: fileGen(EVERY_STYLE),
    invalid: gen.record({ line: nat(MAX_LINES - 1), bytes: nat(INVALID.length - 1) }),
    random: gen.array(nat(255), { maxLength: 40 }),
    words: nat(4),
    edit: gen.oneOf(replaceGen(changed), insertGen(changed)),
  });

export interface Segment {
  text: string;
  brk: "" | "\n" | "\r\n" | "\r";
}
export type PlanFile =
  | { kind: "missing" }
  | { kind: "directory" }
  | { kind: "text"; segments: Segment[]; bom: boolean; bytes: string }
  | { kind: "invalid"; bytes: string }
  | { kind: "random"; bytes: string };
export type PlanEdit =
  | {
      tool: "file_edit_replace_string";
      oldString: string;
      newString: string;
      count: Count;
    }
  | { tool: "file_edit_insert"; anchor: AnchorKind; at: string; content: string };
export interface Plan {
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

export function resolve(history: History): Plan {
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
export type Refusal =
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
export type Expected =
  | { verdict: "accepted"; bytes: string; editsApplied: number | null }
  | { verdict: "refused"; refusal: Refusal; near: NearMatch | null; rules: SchemaRule[] }
  | { verdict: "unknown" };
/** For a needle that does not occur: its tokens and what the hint's search finds. */
export interface NearMatch {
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
export interface SchemaRule {
  fields: string[];
  terms: string[];
}

export const lfOf = (text: string): string => text.replace(/\r\n|\r|\n/g, "\n");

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

export function predict(plan: Plan): Expected {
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

export function causeWords(edit: PlanEdit, refusal: Exclude<Refusal, "schema">): string[] {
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

export function namedLines(note: string | undefined): number[] {
  return [
    ...new Set([...(note ?? "").matchAll(/\bline (\d+)\b/g)].map((match) => Number(match[1]))),
  ];
}

export function breaksIn(bytes: string): { crlf: number; cr: number; lf: number } {
  const crlf = bytes.split("\r\n").length - 1;
  return {
    crlf,
    cr: bytes.split("\r").length - 1 - crlf,
    lf: bytes.split("\n").length - 1 - crlf,
  };
}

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

/** The base the constructed histories edit (every field they do not set). */
const BASE: History = {
  kind: "text",
  file: fileOf("lf", []),
  invalid: { line: 0, bytes: 0 },
  random: [],
  words: 0,
  edit: replaceOf(lfSlice(0, 0), editText("X")),
};
/** Each constructed history as a change to the base. */
const BUILT: Array<[string, (generated: History) => History]> = [
  [
    "a CRLF line deleted with its leading break",
    built("text", fileOf("crlf", ["alpha", "foo", "beta"]), replaceOf(lfSlice(5, 4), editText(""))),
  ],
  [
    "a CRLF line copied with its CR",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta", "gamma"]),
      replaceOf(storedSlice(7, 5), editText("BETA\n", "cr"))
    ),
  ],
  [
    "new_string holds old_string, replace_count 2",
    built("text", fileOf("lf", ["foo", "foo"]), replaceOf(lfSlice(0, 3), editText("X"), 2, true)),
  ],
  [
    "$& in new_string",
    built("text", fileOf("lf", ["alpha", "beta"]), replaceOf(lfSlice(0, 5), editText("$&"))),
  ],
  [
    "every copy in a CRLF file, new text in LF",
    built(
      "text",
      fileOf("crlf", ["k", "v", "k", "v"]),
      replaceOf(lfSlice(0, 1), editText("one\ntwo"), -1)
    ),
  ],
  [
    "a BOM file",
    built(
      "text",
      fileOf("lf", ["alpha", "beta"], { bom: true }),
      replaceOf(lfSlice(6, 4), editText("X"))
    ),
  ],
  [
    "copies in a mixed file that start at a lone LF, one before a lone CR",
    built(
      "text",
      fileOf("mixed-cr", ["v", "k", "v", "k"], {
        crlfAt: [false, false, true, true],
        crAt: [false, true],
      }),
      replaceOf(lfSlice(1, 2), editText("X"), -1)
    ),
  ],
  [
    "old_string across a lone CR in a file without CRLF",
    built(
      "text",
      fileOf("cr", ["alpha", "beta", "gamma"]),
      replaceOf(lfSlice(0, 10), editText("X"))
    ),
  ],
  [
    "a file one byte over the size limit",
    built("over", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  [
    "a Latin-1 byte on another line",
    built(
      "invalid",
      fileOf("lf", ["alpha", "beta", "gamma"]),
      replaceOf(lfSlice(6, 4), editText("X")),
      { line: 0, bytes: 0 }
    ),
  ],
  [
    "an insert into a directory",
    built("directory", fileOf("lf", ["alpha"]), insertOf("after", lfSlice(0, 5), editText("X"))),
  ],
  [
    "a replace in a missing file",
    built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  [
    "an ambiguous replace",
    built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
  ],
  [
    "a replace in a missing file",
    built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  [
    "an insert into a directory",
    built("directory", fileOf("lf", ["alpha"]), insertOf("after", lfSlice(0, 5), editText("X"))),
  ],
  [
    "a replace in a file one byte over the size limit",
    built("over", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  [
    "a Latin-1 byte on another line",
    built(
      "invalid",
      fileOf("lf", ["alpha", "beta", "gamma"]),
      replaceOf(lfSlice(6, 4), editText("X")),
      { line: 0, bytes: 0 }
    ),
  ],
  [
    "an old_string not in the file",
    built(
      "text",
      fileOf("lf", ["alpha", "beta"]),
      replaceOf(vocab("not in any file"), editText("X"))
    ),
  ],
  [
    "an anchor not in the file",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta"]),
      insertOf("after", vocab("not in any file"), editText("X"))
    ),
  ],
  [
    "an old_string of one line break in a file without one",
    built(
      "text",
      fileOf("lf", ["alpha"], { finalBreak: false }),
      replaceOf(vocab("\n"), editText("X"))
    ),
  ],
  [
    "an anchor of one line break in a file without one",
    built(
      "text",
      fileOf("lf", ["alpha"], { finalBreak: false }),
      insertOf("before", vocab("\n"), editText("X"))
    ),
  ],
  [
    "an ambiguous replace",
    built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
  ],
  [
    "an ambiguous anchor",
    built("text", fileOf("lf", ["k", "k"]), insertOf("before", lfSlice(0, 1), editText("X"))),
  ],
  [
    "replace_count above the copies",
    built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 2)),
  ],
  [
    "no anchor in a file with text",
    built("text", fileOf("lf", ["alpha"]), insertOf("none", lfSlice(0, 0), editText("X"))),
  ],
  [
    "an anchor on a missing file",
    built("missing", fileOf("lf", ["alpha"]), insertOf("after", lfSlice(0, 5), editText("X"))),
  ],
  [
    "an anchor on an empty file",
    built("empty", fileOf("lf", ["alpha"]), insertOf("before", lfSlice(0, 5), editText("X"))),
  ],
  ["aa in aaa", built("text", fileOf("lf", ["aaa"]), replaceOf(lfSlice(0, 2), editText("X")))],
  [
    "replace_count 0",
    built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"), 0)),
  ],
  [
    "replace_count -2",
    built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"), -2)),
  ],
  [
    "an empty old_string over an emoji",
    built("text", fileOf("lf", ["😀 ok"]), replaceOf(lfSlice(0, 0), editText("X"))),
  ],
  [
    "replace_count above the copies",
    built("text", fileOf("lf", ["k", "v", "k"]), replaceOf(lfSlice(0, 1), editText("X"), 3)),
  ],
  [
    "old_string once as written and once in CRLF",
    built(
      "text",
      fileOf("mixed", ["k", "v", "k", "v"], { crlfAt: [false, false, true, true] }),
      replaceOf(lfSlice(0, 3), editText("X"))
    ),
  ],
  [
    "replace_count 1 on its one copy",
    built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 1)),
  ],
  [
    "two of three copies",
    built("text", fileOf("lf", ["k", "k", "k"]), replaceOf(lfSlice(0, 1), editText("X"), 2)),
  ],
  [
    "every copy in a CRLF file",
    built("text", fileOf("crlf", ["k", "v", "k"]), replaceOf(lfSlice(0, 1), editText("X"), -1)),
  ],
  [
    "old_string across a lone CR in a file without CRLF",
    built(
      "text",
      fileOf("cr", ["alpha", "beta", "gamma"]),
      replaceOf(lfSlice(0, 10), editText("X"))
    ),
  ],
  [
    "an anchor in a mixed file, twice as written and once in CRLF",
    built(
      "text",
      fileOf("mixed", ["k", "v", "k", "v", "k", "v"], {
        crlfAt: [false, false, false, false, true, true],
      }),
      insertOf("after", lfSlice(0, 3), editText("X"))
    ),
  ],
  [
    "an anchor that cuts CRLF pairs in a CRLF file",
    built(
      "text",
      fileOf("crlf", ["k", "k", "k"]),
      insertOf("after", storedSlice(2, 3), editText("foo\n", "crlf"))
    ),
  ],
  [
    "aa in aaa as an anchor",
    built("text", fileOf("lf", ["aaa"]), insertOf("after", lfSlice(0, 2), editText("X"))),
  ],
  [
    "insert_before an anchor that starts with a CRLF break",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta", "gamma"]),
      insertOf("before", lfSlice(10, 6), editText("\nfoo"))
    ),
  ],
  [
    "insert_after a CRLF line copied with its CR",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta", "gamma"]),
      insertOf("after", storedSlice(7, 5), editText("\nfoo"))
    ),
  ],
  [
    "insert_before an anchor that starts at a lone LF of a CRLF file",
    built(
      "text",
      fileOf("mixed", ["v", "k", "v"], { crlfAt: [false, true, true] }),
      insertOf("before", lfSlice(1, 2), editText("X"))
    ),
  ],
  [
    "an anchor across a lone CR in a file without CRLF",
    built(
      "text",
      fileOf("cr", ["alpha", "beta", "gamma"]),
      insertOf("after", lfSlice(0, 10), editText("X"))
    ),
  ],
  [
    "no anchor in a non-empty file",
    built("text", fileOf("lf", ["alpha"]), insertOf("none", lfSlice(0, 5), editText("X"))),
  ],
  [
    "both anchors",
    built("text", fileOf("lf", ["alpha"]), insertOf("both", lfSlice(0, 5), editText("X"))),
  ],
  [
    "content creates a missing file",
    built(
      "missing",
      fileOf("lf", ["alpha"]),
      insertOf("none", lfSlice(0, 5), editText("foo\n", "crlf"))
    ),
  ],
  [
    "an anchor on a missing file",
    built("missing", fileOf("lf", ["alpha"]), insertOf("after", lfSlice(0, 5), editText("foo\n"))),
  ],
  [
    "content fills an empty file",
    built("empty", fileOf("lf", []), insertOf("none", lfSlice(0, 0), editText("one\ntwo", "mix"))),
  ],
  [
    "an anchor on an empty file",
    built("empty", fileOf("lf", ["alpha"]), insertOf("before", lfSlice(0, 5), editText("X"))),
  ],
  [
    "a CRLF line deleted with its leading break",
    built("text", fileOf("crlf", ["alpha", "foo", "beta"]), replaceOf(lfSlice(5, 4), editText(""))),
  ],
  [
    "a CRLF line copied with its CR",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta", "gamma"]),
      replaceOf(storedSlice(7, 5), editText("BETA\n", "cr"))
    ),
  ],
  [
    "insert_before an anchor that starts with a CRLF break",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta", "gamma"]),
      insertOf("before", lfSlice(10, 6), editText("\nfoo"))
    ),
  ],
  [
    "CRLF and a lone CR written into an LF file",
    built(
      "text",
      fileOf("lf", ["alpha", "beta"]),
      replaceOf(lfSlice(0, 10, { spelling: "crlf" }), editText("one\ntwo", "cr"))
    ),
  ],
  [
    "a replace in a BOM file that mixes LF and CRLF",
    built(
      "text",
      fileOf("mixed", ["alpha", "beta", "gamma"], { bom: true, crlfAt: [true, false, true] }),
      replaceOf(lfSlice(6, 4), editText("BETA\n"))
    ),
  ],
  [
    "an insert at the first line of a BOM file",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta"], { bom: true }),
      insertOf("before", lfSlice(0, 5), editText("foo\n"))
    ),
  ],

  [
    "spaces read as tabs on line 2",
    built(
      "text",
      fileOf("lf", ["alpha", "  return total;", "beta"]),
      replaceOf(lfSlice(6, 15, { whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "a near match after its first word on another line",
    built(
      "text",
      fileOf("lf", ["alpha", "gamma", "alpha", "beta"]),
      replaceOf(lfSlice(12, 10, { whitespace: "joined" }), editText("X"))
    ),
  ],
  [
    "the same near match on two lines",
    built(
      "text",
      fileOf("lf", ["  return total;", "  return total;"]),
      replaceOf(lfSlice(0, 15, { whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "near matches that overlap",
    built("text", fileOf("lf", ["aaa"]), replaceOf(vocab("a a"), editText("X"))),
  ],
  [
    "two lines joined into one in a CRLF file",
    built(
      "text",
      fileOf("crlf", ["alpha", "beta"]),
      replaceOf(lfSlice(0, 10, { whitespace: "joined" }), editText("X"))
    ),
  ],
  [
    "an anchor with spaces read as tabs",
    built(
      "text",
      fileOf("lf", ["alpha", "  return total;"]),
      insertOf("after", lfSlice(6, 15, { whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "a near match that starts with an emoji",
    built(
      "text",
      fileOf("lf", ["😀 ok"], { finalBreak: false }),
      insertOf("after", lfSlice(0, 3, { whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "a needle nowhere in the file",
    built(
      "text",
      fileOf("lf", ["alpha", "beta"]),
      replaceOf(vocab("not in any file"), editText("X"))
    ),
  ],
  [
    "a word of the needle that the file splits with a space",
    built("text", fileOf("lf", ["group $1 $$"]), replaceOf(vocab("$1$$"), editText("X"))),
  ],
  [
    "a line break as old_string in an empty file",
    built("text", fileOf("lf", []), replaceOf(vocab("\n"), editText("X"))),
  ],
  [
    "a needle at the token cap",
    built(
      "text",
      fileOf("lf", [LONG_LINE, LONG_LINE]),
      replaceOf(lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "a near match at the step budget's last step",
    builtWords(WORDS_AT_THE_BUDGET, fileOf("lf", [LETTERS_LINE]), lettersReplace),
  ],
  [
    "a needle over the token cap",
    built(
      "text",
      fileOf("lf", ["alpha", LONG_LINE, LONG_LINE]),
      replaceOf(lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "an anchor over the token cap",
    built(
      "text",
      fileOf("crlf", [LETTERS_LINE, "beta"]),
      insertOf("after", lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "a megabyte of single-letter words before the near match",
    builtWords(WORDS_TO_THE_LIMIT, fileOf("lf", [LETTERS_LINE]), lettersReplace),
  ],
  [
    "an anchor's near match one copy past the step budget",
    builtWords(
      WORDS_AT_THE_BUDGET + 1,
      fileOf("lf", [LETTERS_LINE]),
      insertOf("after", lfSlice(0, 0, { whole: true, whitespace: "tabs" }), editText("X"))
    ),
  ],
  [
    "an empty old_string",
    built("text", fileOf("lf", ["alpha"]), replaceOf(vocab(""), editText("X"))),
  ],
  [
    "replace_count 0",
    built("text", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"), 0)),
  ],
  [
    "an empty old_string with replace_count -2",
    built("text", fileOf("lf", ["alpha"]), replaceOf(vocab(""), editText("X"), -2)),
  ],
  [
    "both anchors",
    built("text", fileOf("lf", ["alpha"]), insertOf("both", lfSlice(0, 5), editText("X"))),
  ],
  [
    "an empty insert_before",
    built("text", fileOf("lf", ["alpha"]), insertOf("before", lfSlice(0, 0), editText("X"))),
  ],
  [
    "both anchors empty",
    built("text", fileOf("lf", ["alpha"]), insertOf("both", lfSlice(0, 0), editText("X"))),
  ],
  [
    "a replace in a file at the size limit",
    built("fit", fileOf("crlf", ["alpha", "beta"]), replaceOf(lfSlice(0, 5), editText("one\ntwo"))),
  ],
  [
    "an insert in a file one byte over the size limit",
    built("over", fileOf("lf", ["alpha"]), insertOf("after", lfSlice(0, 5), editText("X"))),
  ],
  [
    "a replace in a directory",
    built("directory", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  // Bytes no rule predicts (a UTF-16 LE byte-order mark, a NUL, a CRLF, a broken UTF-8 pair): the
  // tool still returns a result its schema accepts, and a refusal leaves them as they were.
  [
    "random bytes",
    (generated: History): History => ({
      ...generated,
      kind: "random",
      random: [0xff, 0xfe, 0x61, 0x00, 0x0d, 0x0a, 0xc3, 0x28, 0x61],
      edit: replaceOf(vocab("aaa"), editText("X"), -1),
    }),
  ],
  [
    "a replace in a missing file",
    built("missing", fileOf("lf", ["alpha"]), replaceOf(lfSlice(0, 5), editText("X"))),
  ],
  [
    "an insert into an empty file",
    built("empty", fileOf("lf", []), insertOf("none", lfSlice(0, 0), editText("X"))),
  ],
  [
    "an ambiguous replace",
    built("text", fileOf("lf", ["k", "k"]), replaceOf(lfSlice(0, 1), editText("X"))),
  ],
  [
    "replace_count above the copies",
    built("text", fileOf("lf", ["k", "v"]), replaceOf(lfSlice(0, 1), editText("X"), 2)),
  ],
  [
    "an ambiguous anchor",
    built("text", fileOf("lf", ["k", "k"]), insertOf("after", lfSlice(0, 1), editText("X"))),
  ],
  [
    "an anchor on an empty file",
    built("empty", fileOf("lf", ["alpha"]), insertOf("before", lfSlice(0, 5), editText("X"))),
  ],
  [
    "no anchor in a file with text",
    built("text", fileOf("lf", ["alpha"]), insertOf("none", lfSlice(0, 0), editText("X"))),
  ],
  [
    "old_string a flood of line breaks",
    built("text", fileOf("lf", ["alpha", "beta"]), replaceOf(flood(0), editText("X"))),
  ],
  [
    "an anchor a flood of line breaks",
    built("text", fileOf("crlf", ["alpha", "beta"]), insertOf("after", flood(0), editText("X"))),
  ],
  [
    "old_string a 50 000-character word and a space",
    built("text", fileOf("lf", ["alpha", "beta"]), replaceOf(flood(1), editText("X"))),
  ],
  [
    "a Latin-1 byte on another line",
    built(
      "invalid",
      fileOf("lf", ["alpha", "beta"]),
      insertOf("after", lfSlice(6, 4), editText("X")),
      { line: 0, bytes: 0 }
    ),
  ],
  // Each run that is not UTF-8, on another line than the edit's (replace and insert by turns).
  ...INVALID.map((_, bytes): [string, (generated: History) => History] => [
    `invalid UTF-8 run ${bytes} on another line`,
    built(
      "invalid",
      fileOf("lf", ["alpha", "beta", "gamma"]),
      bytes % 2 === 0
        ? replaceOf(lfSlice(6, 4), editText("X"))
        : insertOf("after", lfSlice(6, 4), editText("X")),
      { line: 0, bytes }
    ),
  ]),
];
/** The oracle's constructed histories: the edges its header names, one each. */
export const CONSTRUCTED: ReadonlyArray<[string, History]> = BUILT.map(([name, build]) => [
  name,
  build(BASE),
]);
