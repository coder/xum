/**
 * This oracle owns the promise that every tool result reaches the provider readable, or as one
 * marker when it is binary, with no NUL and no half character in it: checked on what
 * `sanitizeUnknownForProviderOutput(output)` returns, and on that result sanitized again. It owns
 * `src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput`.
 *
 * ```ts
 * sanitizeUnknownForProviderOutput({ ok: true, out: "line\twith tab\r\n".repeat(2000) }) // → the same object
 * sanitizeUnknownForProviderOutput("\u001b[31merror\u001b[m: bell\u0007") // → "error: bell\\u{7}"
 * sanitizeUnknownForProviderOutput({ "key\u0000": "cut \ud83d" }) // → { "key\\u{0}": "cut \ufffd" }
 * sanitizeUnknownForProviderOutput(pngReadAsUtf8)
 *   // → '[redacted binary-like provider-output; length=1907, nul=…, control=…, replacement=…; preview="…"]'
 * sanitizeUnknownForProviderOutput(sanitizeUnknownForProviderOutput(output)) // → the same JSON as one pass
 * ```
 *
 * A colored `git diff` holds 89 ESC in 895 characters, and a gzip error body read as UTF-8 holds 38
 * unsafe characters in 78: why is only the second one binary? The share counts the text that is left
 * once every CSI sequence is gone, where the diff has no unsafe character and the gzip body has 49%,
 * past the 10% line. And why does a split emoji count as unsafe when the sanitizer repairs it? The
 * next pass cannot tell the U+FFFD it wrote from one the tool wrote, and the next turn must send the
 * bytes this turn sent.
 *
 * Three parts make the behavior. The text is the string with every ECMA-48 CSI sequence (ESC `[`,
 * parameter bytes 0x30-0x3F, intermediate bytes 0x20-0x2F, a final byte 0x40-0x7E) removed in one
 * left-to-right pass. The unsafe count is the text's controls (NUL, C0 controls other than tab, LF
 * and CR, DEL, C1 controls) plus its replacements (U+FFFD and lone surrogates), and they dominate
 * when they are more than a tenth of its code points. The walk visits every key and value of plain
 * records and arrays at any depth, and copies only what changes.
 *
 * For every string of a tool output, key or value, at any depth and length, that unsafe characters
 * do not dominate, the output holds at its path its text with each lone surrogate made U+FFFD and
 * each control written `\u{<hex>}` in place, and a string with no CSI sequence, lone surrogate or
 * control comes back as it is ("readable text stays readable"). Every string they dominate becomes
 * `[redacted binary-like provider-output; length=L, nul=N, control=C, replacement=R; preview="P"]`:
 * L counts the text's code points, N, C and R its NULs, controls and replacements, and P is the
 * longest prefix of the text that fits in 64 code points with tab, LF and CR written `\t`, `\n`,
 * `\r`, each other control, U+FFFD and lone surrogate written `\u{<hex>}`, and no escape cut
 * ("binary-like strings become one marker"). Keys, array lengths, numbers, booleans, null and other
 * leaves keep their places, two keys that sanitize alike keep the first one's place and the last
 * one's value, the input never changes, and an output with nothing to change comes back as the same
 * object ("the rest stays as it was"). A media record of an image or PDF type whose base64 data and
 * other strings have nothing to change is the same record ("supported media parts pass"). No string
 * of the output holds a NUL ("no NUL reaches the request") or a lone surrogate ("no lone surrogate
 * reaches the request"), a second pass changes nothing ("sanitizing twice changes nothing"), and no
 * call throws ("no throw"). A break sends the provider a body it may reject, a result cut short, or
 * bytes that miss the prompt cache at the next turn.
 *
 * The model reads each string's token plan (printable runs, each control, CSI sequences, broken CSI
 * sequences, other escape families, U+FFFD, lone surrogates), so it counts without scanning the
 * string, and walks the planned tree to the rows the output must have. The histories are trees of
 * records (keys from a pool that collides on purpose), arrays, chains of up to 100,000 containers,
 * media records, shared containers, non-plain objects and odd leaves, plus cycles for "no throw" and
 * "the rest stays as it was". The driver flattens the output, the input before and after the call,
 * and the second pass into rows without recursion, so a 100,000-level output is observable.
 *
 * Limits: other escape families (OSC, such as an `ESC ]8;;url ESC \` hyperlink, and DCS) are not
 * removed: their ESC is escaped and their bytes count toward the line. Non-plain objects (Date, class
 * instances, Uint8Array) pass as they are, whatever their fields hold, because persisted history is
 * JSON. After a change, a cycle's back edge points to the original container: no request can carry a
 * cycle, because JSON.stringify throws on one. Speed is no law.
 */

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import { sanitizeUnknownForProviderOutput } from "@/common/utils/providerOutputSanitization";

const DQ_0606 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const LEAD_0608 =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
const HEADER =
  'providerOutputSanitization.ts header: "keep every other string at its full length", and "The next turn must repeat the exact bytes the previous turn\'s steps sent, or the Anthropic prompt cache misses".';
const LINE_RULE = ` ${LEAD_0608}: unsafe characters dominate when NUL, C0 controls other than tab, LF and CR, DEL, C1 controls, U+FFFD and lone surrogates (each counted as the U+FFFD it becomes) are more than 10% of the code points of the string's text, the text being the string without its ECMA-48 CSI sequences.`;

// ---------------------------------------------------------------------------------------------
// The law's character sets, stated once. The model classifies the code points of the tokens it
// planned, so it never scans a whole string the way production does.
// ---------------------------------------------------------------------------------------------

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);
/** NUL, C0 controls other than tab, LF and CR, DEL, and C1 controls. */
const isControl = (cp: number): boolean =>
  (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || (cp >= 0x7f && cp <= 0x9f);
const escapeOf = (cp: number): string => `\\u{${cp.toString(16)}}`;
const SHORT_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0d, "\\r"],
]);
const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;
const PREVIEW_CODE_POINTS = 64;
const MARKER_PREFIX = "[redacted binary-like provider-output; ";

// ---------------------------------------------------------------------------------------------
// Strings: a plan of tokens. A text run holds printable code points only; every other character
// comes from its own token, so the model knows each one's class without looking.
// ---------------------------------------------------------------------------------------------

type HToken =
  | { k: "text"; cps: number[]; times: number }
  | { k: "unit"; id: number }
  | { k: "csi"; params: number[]; inter: number[]; final: number }
  | { k: "broken"; params: number[]; inter: number[]; breaker: number }
  | { k: "late"; params: number[]; inter: number[]; late: number }
  | { k: "open"; params: number[]; inter: number[] }
  | { k: "lone"; unit: number };

const hex4 = (cp: number): string => cp.toString(16).toUpperCase().padStart(4, "0");
const C0_UNSAFE = [...range(0x00, 0x08), 0x0b, 0x0c, ...range(0x0e, 0x1f)];
const DEL_AND_C1 = range(0x7f, 0x9f);
/** Escape families other than CSI: the limit says they stay, with their ESC escaped. */
const FAMILIES = new Set([
  "charset designation",
  "save cursor",
  "OSC title",
  "OSC 8 hyperlink",
  "DCS",
]);
const UNITS: readonly { name: string; raw: string }[] = [
  { name: "tab", raw: "\t" },
  { name: "LF", raw: "\n" },
  { name: "CR", raw: "\r" },
  { name: "CRLF", raw: "\r\n" },
  ...[...C0_UNSAFE, ...DEL_AND_C1].map((cp) => ({
    name: `U+${hex4(cp)}`,
    raw: String.fromCodePoint(cp),
  })),
  { name: "U+FFFD", raw: "\ufffd" },
  { name: "charset designation", raw: "\u001b(B" },
  { name: "save cursor", raw: "\u001b7" },
  { name: "OSC title", raw: "\u001b]0;build\u0007" },
  { name: "OSC 8 hyperlink", raw: "\u001b]8;;https://h.test/\u001b\\" },
  { name: "DCS", raw: "\u001bPq\u001b\\" },
];
const unitId = (name: string): number => {
  const id = UNITS.findIndex((unit) => unit.name === name);
  if (id < 0) throw new Error(`no unit ${name}`);
  return id;
};

/** One token of a planned string. A `csi` token is removed; a `lone` token is one UTF-16 unit. */
interface PlanToken {
  kind: "chars" | "csi" | "lone";
  /** What the reach states count: a family or broken CSI sequence is still `chars`. */
  tag: "text" | "unit" | "family" | "csi" | "broken" | "lone";
  raw: string;
  times: number;
}
interface PlanString {
  tokens: PlanToken[];
  raw: string;
}

/** Code points as a string, one by one: a spread of a long base64 run overflows the stack. */
const fromCodePoints = (cps: readonly number[]): string =>
  cps.map((cp) => String.fromCodePoint(cp)).join("");
const csiBody = (params: readonly number[], inter: readonly number[]): string =>
  `\u001b[${fromCodePoints(params)}${fromCodePoints(inter)}`;

function planToken(token: HToken): PlanToken {
  switch (token.k) {
    case "text":
      return {
        kind: "chars",
        tag: "text",
        raw: fromCodePoints(token.cps),
        times: token.times,
      };
    case "unit": {
      const unit = UNITS[token.id];
      return {
        kind: "chars",
        tag: FAMILIES.has(unit.name) ? "family" : "unit",
        raw: unit.raw,
        times: 1,
      };
    }
    case "csi":
      return {
        kind: "csi",
        tag: "csi",
        raw: csiBody(token.params, token.inter) + String.fromCodePoint(token.final),
        times: 1,
      };
    case "broken":
      return {
        kind: "chars",
        tag: "broken",
        raw: csiBody(token.params, token.inter) + String.fromCodePoint(token.breaker),
        times: 1,
      };
    case "late":
      return {
        kind: "chars",
        tag: "broken",
        raw: csiBody(token.params, token.inter) + String.fromCodePoint(token.late),
        times: 1,
      };
    case "open":
      return { kind: "chars", tag: "broken", raw: csiBody(token.params, token.inter), times: 1 };
    case "lone":
      return { kind: "lone", tag: "lone", raw: String.fromCharCode(token.unit), times: 1 };
  }
}

/**
 * Legality: tokens that would merge into another token's class are dropped. A bare ESC before
 * `[` would open a CSI sequence the plan does not hold; a lone low surrogate right after a lone
 * high one (CSI sequences vanish between them) would pair with it; an unterminated CSI sequence
 * only ends a string, or the next token could finish it.
 */
function planString(tokens: readonly HToken[]): PlanString {
  const out: PlanToken[] = [];
  tokens.forEach((token, index) => {
    if (token.k === "open" && index !== tokens.length - 1) return;
    const planned = planToken(token);
    if (planned.raw.startsWith("[")) {
      while (out.at(-1)?.raw === "\u001b") out.pop();
    }
    if (planned.kind === "lone" && isLow(planned.raw.charCodeAt(0))) {
      const before = out.findLast((kept) => kept.kind !== "csi");
      if (before?.kind === "lone" && isHigh(before.raw.charCodeAt(0))) return;
    }
    out.push(planned);
  });
  return { tokens: out, raw: out.map((token) => token.raw.repeat(token.times)).join("") };
}

// ---------------------------------------------------------------------------------------------
// The model of one string: its text's counts, its readable form and its marker.
// ---------------------------------------------------------------------------------------------

interface Judged {
  verdict: "clean" | "readable" | "binary";
  /** What the output must hold for this string. */
  out: string;
  /** The marker this string gets when it is binary-like (computed for every string). */
  marker: string;
  length: number;
  control: number;
  replacement: number;
  /** The preview stopped before an escape that would not fit. */
  previewCutAtEscape: boolean;
  previewUsed: number;
  previewHasAstral: boolean;
}

interface Piece {
  text: string;
  size: number;
}

/** One repetition of a token: its counts, readable form and preview pieces. */
function tokenFacts(token: PlanToken): {
  length: number;
  nul: number;
  control: number;
  replacement: number;
  readable: string;
  pieces: Piece[];
} {
  if (token.kind === "csi")
    return { length: 0, nul: 0, control: 0, replacement: 0, readable: "", pieces: [] };
  if (token.kind === "lone") {
    const unit = token.raw.charCodeAt(0);
    return {
      length: 1,
      nul: 0,
      control: 0,
      replacement: 1,
      readable: "\ufffd",
      pieces: [{ text: escapeOf(unit), size: escapeOf(unit).length }],
    };
  }
  let length = 0;
  let nul = 0;
  let control = 0;
  let replacement = 0;
  let readable = "";
  const pieces: Piece[] = [];
  for (const char of token.raw) {
    const cp = char.codePointAt(0) ?? 0;
    length += 1;
    const short = SHORT_ESCAPES.get(cp);
    if (short !== undefined) {
      readable += char;
      pieces.push({ text: short, size: short.length });
    } else if (isControl(cp)) {
      control += 1;
      if (cp === 0) nul += 1;
      readable += escapeOf(cp);
      pieces.push({ text: escapeOf(cp), size: escapeOf(cp).length });
    } else if (cp === 0xfffd) {
      replacement += 1;
      readable += char;
      pieces.push({ text: escapeOf(cp), size: escapeOf(cp).length });
    } else {
      readable += char;
      pieces.push({ text: char, size: 1 });
    }
  }
  return { length, nul, control, replacement, readable, pieces };
}

const judgedStrings = new WeakMap<PlanString, Judged>();

function judge(s: PlanString): Judged {
  const known = judgedStrings.get(s);
  if (known) return known;
  let length = 0;
  let nul = 0;
  let control = 0;
  let replacement = 0;
  let readable = "";
  let removedOrReplaced = false;
  let preview = "";
  let previewUsed = 0;
  let previewOpen = true;
  let previewCutAtEscape = false;
  let previewHasAstral = false;
  for (const token of s.tokens) {
    if (token.kind !== "chars") removedOrReplaced = true;
    const facts = tokenFacts(token);
    length += facts.length * token.times;
    nul += facts.nul * token.times;
    control += facts.control * token.times;
    replacement += facts.replacement * token.times;
    readable += facts.readable.repeat(token.times);
    for (let repeat = 0; previewOpen && repeat < token.times; repeat += 1) {
      for (const piece of facts.pieces) {
        if (previewUsed + piece.size > PREVIEW_CODE_POINTS) {
          previewOpen = false;
          previewCutAtEscape = piece.text.startsWith("\\");
          break;
        }
        preview += piece.text;
        previewUsed += piece.size;
        if (piece.text.length === 2 && piece.size === 1) previewHasAstral = true;
      }
    }
  }
  const marker = `${MARKER_PREFIX}length=${length}, nul=${nul}, control=${control}, replacement=${replacement}; preview="${preview}"]`;
  const binary = 10 * (control + replacement) > length;
  const verdict = binary ? "binary" : removedOrReplaced || control > 0 ? "readable" : "clean";
  const judged: Judged = {
    verdict,
    out: binary ? marker : readable,
    marker,
    length,
    control,
    replacement,
    previewCutAtEscape,
    previewUsed,
    previewHasAstral,
  };
  judgedStrings.set(s, judged);
  return judged;
}

// ---------------------------------------------------------------------------------------------
// Trees: the history grammar and its plan.
// ---------------------------------------------------------------------------------------------

type OddKind = "undefined" | "symbol" | "function" | "bigint";
type NonPlainKind = "date" | "bytes" | "class";
type Wrap = "arr" | "rec";
type HKey = { pick: number } | { s: HToken[] };
type HData = { b64: number[]; times: number } | { s: HToken[] };
type HNode =
  | { t: "str"; s: HToken[] }
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "null" }
  | { t: "odd"; v: OddKind }
  | { t: "nonplain"; v: NonPlainKind; s: HToken[] }
  | { t: "dup" }
  | { t: "cycle"; up: number }
  | { t: "arr"; items: HNode[] }
  | { t: "rec"; entries: [HKey, HNode][]; bare: boolean }
  | { t: "media"; type: number; data: HData; filename: HToken[] | null }
  | { t: "chain"; levels: number; wrap: Wrap; key: HKey; inner: HNode };
interface History {
  root: HNode;
}

const MAX_RUN = 256;
const MAX_TIMES = 100_000;
const MAX_TOKENS = 4_096;
const DEEPEST = 100_000;
const MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
];
const isSupportedMediaType = (type: string): boolean =>
  type.startsWith("image/") || type === "application/pdf";

// Hand-built tokens for the key pool and the constructed histories.
const text = (value: string, times = 1): HToken => {
  const cps = [...value].map((char) => char.codePointAt(0) ?? 0);
  if (cps.some((cp) => isControl(cp) || SHORT_ESCAPES.has(cp) || cp === 0xfffd))
    throw new Error(`text runs are printable: ${JSON.stringify(value)}`);
  return { k: "text", cps, times };
};
const unit = (name: string): HToken => ({ k: "unit", id: unitId(name) });
const cp = (code: number): HToken => unit(`U+${hex4(code)}`);
const csi = (body: string): HToken => {
  const codes = [...body].map((char) => char.codePointAt(0) ?? 0);
  const final = codes.pop() ?? 0x6d;
  const params = codes.filter((code) => code >= 0x30 && code <= 0x3f);
  return { k: "csi", params, inter: codes.slice(params.length), final };
};
const lone = (code: number): HToken => ({ k: "lone", unit: code });

/** Keys drawn from this pool collide after sanitizing: `a` with `a` plus a CSI sequence, and more. */
const KEY_POOL: readonly HToken[][] = [
  [text("a")],
  [text("b")],
  [text("1")],
  [text("0")],
  [text("__proto__")],
  [text("constructor")],
  [text("type")],
  [],
  [text("a"), csi("0m")],
  [text("a"), cp(0)],
  [text("a\\u{0}")],
  [text("1"), csi("m")],
  [cp(0), cp(0), cp(0)],
  [text("key"), lone(0xd83d)],
  [text("key"), unit("U+FFFD")],
];

// ---- arbitraries ----

const printable = fc.oneof(
  { weight: 12, arbitrary: fc.integer({ min: 0x20, max: 0x7e }) },
  { weight: 2, arbitrary: fc.integer({ min: 0xa0, max: 0xd7ff }) },
  { weight: 1, arbitrary: fc.integer({ min: 0xe000, max: 0xfffc }) },
  { weight: 1, arbitrary: fc.integer({ min: 0xfffe, max: 0x10ffff }) }
);
const timesArb = fc.oneof(
  { weight: 9, arbitrary: fc.constant(1) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: MAX_TIMES }) }
);
const paramBytes = fc.array(fc.integer({ min: 0x30, max: 0x3f }), { maxLength: 6, size: "small" });
const interBytes = fc.array(fc.integer({ min: 0x20, max: 0x2f }), { maxLength: 2 });
// A breaker ends a CSI sequence early: anything outside 0x20-0x7E but ESC and the surrogates.
const breakerArb = fc.oneof(
  fc.integer({ min: 0x00, max: 0x1a }),
  fc.integer({ min: 0x1c, max: 0x1f }),
  fc.integer({ min: 0x7f, max: 0xd7ff }),
  fc.integer({ min: 0xe000, max: 0x10ffff })
);
const tokenArb: fc.Arbitrary<HToken> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      k: fc.constant("text" as const),
      cps: fc.array(printable, { minLength: 1, maxLength: MAX_RUN, size: "small" }),
      times: timesArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant("unit" as const),
      id: fc.integer({ min: 0, max: UNITS.length - 1 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("csi" as const),
      params: paramBytes,
      inter: interBytes,
      final: fc.integer({ min: 0x40, max: 0x7e }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("broken" as const),
      params: paramBytes,
      inter: interBytes,
      breaker: breakerArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("late" as const),
      params: paramBytes,
      inter: fc.array(fc.integer({ min: 0x20, max: 0x2f }), { minLength: 1, maxLength: 2 }),
      late: fc.integer({ min: 0x30, max: 0x3f }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("open" as const),
      params: paramBytes,
      inter: interBytes,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("lone" as const),
      unit: fc.integer({ min: 0xd800, max: 0xdfff }),
    }),
  }
);
const tokensArb = fc.array(tokenArb, { maxLength: MAX_TOKENS, size: "small" });
const keyArb: fc.Arbitrary<HKey> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ pick: fc.integer({ min: 0, max: KEY_POOL.length - 1 }) }) },
  { weight: 1, arbitrary: fc.record({ s: fc.array(tokenArb, { maxLength: 4 }) }) }
);
const bareArb = fc.oneof(
  { weight: 9, arbitrary: fc.constant(false) },
  { weight: 1, arbitrary: fc.constant(true) }
);
const levelsArb = fc.oneof(
  { weight: 60, arbitrary: fc.integer({ min: 1, max: 12 }) },
  { weight: 1, arbitrary: fc.constant(DEEPEST) }
);
const mediaArb = fc.record({
  t: fc.constant("media" as const),
  type: fc.integer({ min: 0, max: MEDIA_TYPES.length - 1 }),
  data: fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        b64: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 64, size: "small" }),
        times: timesArb,
      }),
    },
    { weight: 1, arbitrary: fc.record({ s: tokensArb }) }
  ),
  filename: fc.option(fc.array(tokenArb, { maxLength: 4 }), { nil: null }),
});

/**
 * Up to `few` items in generated trees, up to `many` in a constructed one: the second arbitrary
 * draws small arrays too, and it is what takes a long constructed list back.
 */
const wide = <T>(item: fc.Arbitrary<T>, few: number, many: number): fc.Arbitrary<T[]> =>
  fc.oneof(
    { weight: 20, arbitrary: fc.array(item, { maxLength: few }) },
    { weight: 1, arbitrary: fc.array(item, { maxLength: many, size: "small" }) }
  );

function grammar(cycles: boolean): fc.Arbitrary<History> {
  const leaf: fc.Arbitrary<HNode> = fc.oneof(
    { weight: 10, arbitrary: fc.record({ t: fc.constant("str" as const), s: tokensArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("num" as const), v: fc.double() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("bool" as const), v: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("null" as const) }) },
    {
      weight: 1,
      arbitrary: fc.record({
        t: fc.constant("odd" as const),
        v: fc.constantFrom<OddKind>("undefined", "symbol", "function", "bigint"),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        t: fc.constant("nonplain" as const),
        v: fc.constantFrom<NonPlainKind>("date", "bytes", "class"),
        s: tokensArb,
      }),
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("dup" as const) }) },
    ...(cycles
      ? [
          {
            weight: 2,
            arbitrary: fc.record({
              t: fc.constant("cycle" as const),
              up: fc.integer({ min: 1, max: 4 }),
            }),
          },
        ]
      : [])
  );
  const tree = fc.letrec<{ node: HNode }>((tie) => ({
    node: fc.oneof(
      { maxDepth: 4, depthIdentifier: "tree" },
      { weight: 6, arbitrary: leaf },
      {
        weight: 2,
        arbitrary: fc.record({
          t: fc.constant("arr" as const),
          items: wide(tie("node"), 4, 200),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          t: fc.constant("rec" as const),
          entries: wide(fc.tuple(keyArb, tie("node")), 5, 16),
          bare: bareArb,
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          t: fc.constant("chain" as const),
          levels: levelsArb,
          wrap: fc.constantFrom<Wrap>("arr", "rec"),
          key: keyArb,
          inner: tie("node"),
        }),
      },
      { weight: 1, arbitrary: mediaArb }
    ),
  }));
  return fc.record({ root: tree.node });
}
const treeHistory = grammar(false);
const cyclicHistory = grammar(true);

// ---- the plan ----

type PlanNode =
  | { t: "str"; s: PlanString }
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "null" }
  | { t: "odd"; v: OddKind; id: string }
  | { t: "nonplain"; v: NonPlainKind; s: PlanString; id: string }
  | { t: "cycle"; up: number }
  | { t: "arr"; items: PlanNode[] }
  | {
      t: "rec";
      entries: { key: PlanString; value: PlanNode }[];
      bare: boolean;
      media?: { id: string; supported: boolean; base64: boolean; dataChars: number };
    }
  | { t: "chain"; levels: number; wrap: Wrap; key: PlanString; inner: PlanNode };
interface Plan {
  root: PlanNode;
}

const NULL_NODE: PlanNode = { t: "null" };
const textKey = (value: string): PlanString => planString([text(value)]);

/**
 * The plan: tokens become strings, a `dup` becomes the very plan node of its previous sibling (so
 * the driver builds one shared container), and a `cycle` points at most as far up as there are
 * containers. Legality: a record keeps the first of two equal raw keys; a `dup` of a subtree that
 * holds a cycle becomes null, because the shared copy's back edge would point elsewhere.
 */
function resolve(history: History): Plan {
  let ids = 0;
  const nextId = (): string => `n${(ids += 1)}`;
  const holdsCycle = new WeakSet<PlanNode>();
  const visit = (node: HNode, depth: number, previous: PlanNode | undefined): PlanNode => {
    switch (node.t) {
      case "str":
        return { t: "str", s: planString(node.s) };
      case "num":
      case "bool":
        return { ...node };
      case "null":
        return NULL_NODE;
      case "odd":
        return { t: "odd", v: node.v, id: nextId() };
      case "nonplain":
        return { t: "nonplain", v: node.v, s: planString(node.s), id: nextId() };
      case "dup":
        return previous !== undefined && !holdsCycle.has(previous) ? previous : NULL_NODE;
      case "cycle": {
        if (depth === 0) return NULL_NODE;
        const planned: PlanNode = { t: "cycle", up: Math.min(node.up, depth) };
        holdsCycle.add(planned);
        return planned;
      }
      case "arr": {
        const items: PlanNode[] = [];
        for (const item of node.items) items.push(visit(item, depth + 1, items.at(-1)));
        return mark({ t: "arr", items }, items);
      }
      case "rec": {
        const seen = new Set<string>();
        const entries: { key: PlanString; value: PlanNode }[] = [];
        for (const [key, value] of node.entries) {
          const planned = planKey(key);
          if (seen.has(planned.raw)) continue;
          seen.add(planned.raw);
          entries.push({ key: planned, value: visit(value, depth + 1, entries.at(-1)?.value) });
        }
        return mark(
          { t: "rec", entries, bare: node.bare },
          entries.map((entry) => entry.value)
        );
      }
      case "media": {
        const type = MEDIA_TYPES[node.type];
        const data: PlanNode =
          "b64" in node.data
            ? { t: "str", s: textKey(base64Of(node.data.b64, node.data.times)) }
            : { t: "str", s: planString(node.data.s) };
        const entries = [
          { key: textKey("type"), value: { t: "str", s: textKey("media") } as PlanNode },
          { key: textKey("mediaType"), value: { t: "str", s: textKey(type) } as PlanNode },
          { key: textKey("data"), value: data },
          ...(node.filename === null
            ? []
            : [
                {
                  key: textKey("filename"),
                  value: { t: "str", s: planString(node.filename) } as PlanNode,
                },
              ]),
        ];
        return {
          t: "rec",
          entries,
          bare: false,
          media: {
            id: nextId(),
            supported: isSupportedMediaType(type),
            base64: "b64" in node.data,
            dataChars: data.t === "str" ? data.s.raw.length : 0,
          },
        };
      }
      case "chain": {
        const inner = visit(node.inner, depth + node.levels, undefined);
        return mark(
          { t: "chain", levels: node.levels, wrap: node.wrap, key: planKey(node.key), inner },
          [inner]
        );
      }
    }
  };
  const mark = (planned: PlanNode, children: readonly PlanNode[]): PlanNode => {
    if (children.some((child) => holdsCycle.has(child))) holdsCycle.add(planned);
    return planned;
  };
  return { root: visit(history.root, 0, undefined) };
}

const planKey = (key: HKey): PlanString => planString("pick" in key ? KEY_POOL[key.pick] : key.s);
const base64Of = (bytes: readonly number[], times: number): string =>
  Buffer.from(
    Array.from({ length: bytes.length * times }, (_, index) => bytes[index % bytes.length])
  ).toString("base64");

// ---------------------------------------------------------------------------------------------
// Rows: the flat form of a value that both the model and the driver write. A row names its parent
// row and its key, so a 100,000-level output is a list, not a recursion.
// ---------------------------------------------------------------------------------------------

type RowKey = string | number | null;
type Row =
  | { at: number; key: RowKey; is: "string"; value: string }
  | { at: number; key: RowKey; is: "number"; value: number }
  | { at: number; key: RowKey; is: "boolean"; value: boolean }
  | { at: number; key: RowKey; is: "bigint"; value: string }
  | { at: number; key: RowKey; is: "null" | "undefined" }
  | { at: number; key: RowKey; is: "symbol" | "function" | "object"; id: string }
  | { at: number; key: RowKey; is: "record" | "array"; size: number; id?: string }
  | { at: number; key: RowKey; is: "cycle"; to: number };

interface ExpectedRow {
  row: Row;
  /** The judged key the row sits under: absent for the root and for array items. */
  key?: Judged;
  /** The judged string the row holds. */
  value?: Judged;
  /** The media record's id, when it is in "supported media parts pass"'s domain. */
  media?: string;
}
interface Expected {
  rows: ExpectedRow[];
  /** The output must be the input object itself. */
  same: boolean;
  /** A cycle sits in an output that changed: the back edge points to the original (a limit). */
  cyclicChange: boolean;
}

const changedNodes = new WeakMap<PlanNode, boolean>();
/** Whether the walk must copy this node: some string or key in it is not clean. */
function changed(node: PlanNode): boolean {
  const known = changedNodes.get(node);
  if (known !== undefined) return known;
  let result = false;
  if (node.t === "str") result = judge(node.s).verdict !== "clean";
  else if (node.t === "arr") result = node.items.some(changed);
  else if (node.t === "rec")
    result = node.entries.some(
      (entry) => judge(entry.key).verdict !== "clean" || changed(entry.value)
    );
  else if (node.t === "chain")
    result = (node.wrap === "rec" && judge(node.key).verdict !== "clean") || changed(node.inner);
  changedNodes.set(node, result);
  return result;
}

/**
 * A record's output entries: its entries in the input's own key order (JavaScript puts
 * integer-like keys first), each key sanitized; two keys that sanitize alike keep the first one's
 * place and the last one's value, as an object assignment does.
 */
function outputEntries(node: Extract<PlanNode, { t: "rec" }>): { key: Judged; value: PlanNode }[] {
  const inputOrder = Object.values(
    Object.fromEntries(node.entries.map((entry, index) => [entry.key.raw, index]))
  );
  const byKey = Object.fromEntries(
    inputOrder.map((index) => [judge(node.entries[index].key).out, index])
  );
  return Object.values(byKey).map((index) => ({
    key: judge(node.entries[index].key),
    value: node.entries[index].value,
  }));
}

const inMediaDomain = (node: Extract<PlanNode, { t: "rec" }>): boolean =>
  node.media !== undefined && node.media.supported && node.media.base64 && !changed(node);

/** The model: the rows the output must have, in the order a depth-first walk writes them. */
function expect(plan: Plan): Expected {
  const rows: ExpectedRow[] = [];
  const containers: number[] = [];
  let cyclic = false;
  const emit = (node: PlanNode, at: number, key: RowKey, keyJudged: Judged | undefined): void => {
    const under = keyJudged === undefined ? {} : { key: keyJudged };
    switch (node.t) {
      case "str": {
        const value = judge(node.s);
        rows.push({ row: { at, key, is: "string", value: value.out }, value, ...under });
        return;
      }
      case "num":
        rows.push({ row: { at, key, is: "number", value: node.v }, ...under });
        return;
      case "bool":
        rows.push({ row: { at, key, is: "boolean", value: node.v }, ...under });
        return;
      case "null":
        rows.push({ row: { at, key, is: "null" }, ...under });
        return;
      case "odd":
        rows.push({ row: oddRow(node, at, key), ...under });
        return;
      case "nonplain":
        rows.push({ row: { at, key, is: "object", id: node.id }, ...under });
        return;
      case "cycle":
        cyclic = true;
        rows.push({
          row: { at, key, is: "cycle", to: containers[containers.length - node.up] },
          ...under,
        });
        return;
      case "arr": {
        const index = rows.length;
        rows.push({ row: { at, key, is: "array", size: node.items.length }, ...under });
        containers.push(index);
        node.items.forEach((item, position) => emit(item, index, position, undefined));
        containers.pop();
        return;
      }
      case "rec": {
        const entries = outputEntries(node);
        const index = rows.length;
        rows.push({
          row: { at, key, is: "record", size: entries.length },
          ...under,
          ...(node.media && inMediaDomain(node) ? { media: node.media.id } : {}),
        });
        containers.push(index);
        for (const entry of entries) emit(entry.value, index, entry.key.out, entry.key);
        containers.pop();
        return;
      }
      case "chain": {
        const chainKey = judge(node.key);
        let parent = at;
        let parentKey = key;
        let parentJudged = keyJudged;
        for (let level = 0; level < node.levels; level += 1) {
          const index = rows.length;
          rows.push({
            row: {
              at: parent,
              key: parentKey,
              is: node.wrap === "arr" ? "array" : "record",
              size: 1,
            },
            ...(parentJudged === undefined ? {} : { key: parentJudged }),
          });
          containers.push(index);
          parent = index;
          parentKey = node.wrap === "arr" ? 0 : chainKey.out;
          parentJudged = node.wrap === "arr" ? undefined : chainKey;
        }
        emit(node.inner, parent, parentKey, parentJudged);
        containers.length -= node.levels;
        return;
      }
    }
  };
  emit(plan.root, -1, null, undefined);
  return { rows, same: !changed(plan.root), cyclicChange: cyclic && changed(plan.root) };
}

const BIGINT_VALUE = 7n;
function oddRow(node: Extract<PlanNode, { t: "odd" }>, at: number, key: RowKey): Row {
  switch (node.v) {
    case "undefined":
      return { at, key, is: "undefined" };
    case "bigint":
      return { at, key, is: "bigint", value: BIGINT_VALUE.toString() };
    case "symbol":
    case "function":
      return { at, key, is: node.v, id: node.id };
  }
}

// ---------------------------------------------------------------------------------------------
// The driver: builds the input from the plan, calls production, and flattens what it returns.
// ---------------------------------------------------------------------------------------------

/** A class instance: a non-plain object whose field the sanitizer leaves alone (a limit). */
class Holder {
  constructor(readonly text: string) {}
}

function buildInput(plan: Plan, registry: Map<unknown, string>): unknown {
  const built = new Map<PlanNode, unknown>();
  const containers: object[] = [];
  const define = (record: object, key: string, value: unknown): void => {
    // As JSON.parse does: an own property, even for `__proto__`.
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };
  const make = (node: PlanNode): unknown => {
    switch (node.t) {
      case "str":
        return node.s.raw;
      case "num":
      case "bool":
        return node.v;
      case "null":
        return null;
      case "odd": {
        const value =
          node.v === "undefined"
            ? undefined
            : node.v === "bigint"
              ? BIGINT_VALUE
              : node.v === "symbol"
                ? Symbol(node.id)
                : () => node.id;
        registry.set(value, node.id);
        return value;
      }
      case "nonplain": {
        const value =
          node.v === "date"
            ? new Date(0)
            : node.v === "bytes"
              ? new Uint8Array([0, 1, 2])
              : new Holder(node.s.raw);
        registry.set(value, node.id);
        return value;
      }
      case "cycle":
        return containers[containers.length - node.up];
      case "arr": {
        const array: unknown[] = [];
        containers.push(array);
        for (const item of node.items) array.push(build(item));
        containers.pop();
        return array;
      }
      case "rec": {
        const record: object = node.bare ? (Object.create(null) as object) : {};
        containers.push(record);
        for (const entry of node.entries) define(record, entry.key.raw, build(entry.value));
        containers.pop();
        if (node.media) registry.set(record, node.media.id);
        return record;
      }
      case "chain": {
        const levels: object[] = Array.from({ length: node.levels }, () =>
          node.wrap === "arr" ? [] : {}
        );
        for (const level of levels) containers.push(level);
        const inner = build(node.inner);
        containers.length -= levels.length;
        levels.forEach((level, index) => {
          const child = index + 1 < levels.length ? levels[index + 1] : inner;
          if (Array.isArray(level)) level.push(child);
          else define(level, node.key.raw, child);
        });
        return levels[0];
      }
    }
  };
  const build = (node: PlanNode): unknown => {
    if (built.has(node)) return built.get(node);
    const value = make(node);
    built.set(node, value);
    return value;
  };
  return build(plan.root);
}

function isPlainContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function leafRow(
  value: unknown,
  at: number,
  key: RowKey,
  registry: ReadonlyMap<unknown, string>
): Row {
  switch (typeof value) {
    case "string":
      return { at, key, is: "string", value };
    case "number":
      return { at, key, is: "number", value };
    case "boolean":
      return { at, key, is: "boolean", value };
    case "undefined":
      return { at, key, is: "undefined" };
    case "bigint":
      return { at, key, is: "bigint", value: value.toString() };
    case "symbol":
      return { at, key, is: "symbol", id: registry.get(value) ?? "?" };
    case "function":
      return { at, key, is: "function", id: registry.get(value) ?? "?" };
    default:
      return value === null
        ? { at, key, is: "null" }
        : { at, key, is: "object", id: registry.get(value) ?? "?" };
  }
}

/** Depth first, without recursion; a container already on the path becomes a `cycle` row. */
function flatten(root: unknown, registry: ReadonlyMap<unknown, string>): Row[] {
  const rows: Row[] = [];
  const onPath = new Map<object, number>();
  const stack: ({ value: unknown; at: number; key: RowKey } | { leave: object })[] = [
    { value: root, at: -1, key: null },
  ];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if ("leave" in item) {
      onPath.delete(item.leave);
      continue;
    }
    const { value, at, key } = item;
    if (!isPlainContainer(value)) {
      rows.push(leafRow(value, at, key, registry));
      continue;
    }
    const back = onPath.get(value);
    if (back !== undefined) {
      rows.push({ at, key, is: "cycle", to: back });
      continue;
    }
    const index = rows.length;
    const keys: RowKey[] = Array.isArray(value)
      ? Array.from({ length: value.length }, (_, position) => position)
      : Object.keys(value);
    const id = registry.get(value);
    rows.push({
      at,
      key,
      is: Array.isArray(value) ? "array" : "record",
      size: keys.length,
      ...(id === undefined ? {} : { id }),
    });
    onPath.set(value, index);
    stack.push({ leave: value });
    for (let position = keys.length - 1; position >= 0; position -= 1) {
      const childKey = keys[position];
      const child: unknown = Array.isArray(value)
        ? value[childKey as number]
        : value[childKey as string];
      stack.push({ value: child, at: index, key: childKey });
    }
  }
  return rows;
}

type Outcome<T> = { returned: T } | { threw: string };
interface Sanitized {
  rows: Row[];
  same: boolean;
}

function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** Records the sanitized rows; `input` adds the input's rows before and after, `again` a second pass. */
const driveWith =
  (needs: { input: boolean; again: boolean }) =>
  (plan: Plan, observe: (checkpoint: string, value: unknown) => void): void => {
    const registry = new Map<unknown, string>();
    const input = buildInput(plan, registry);
    const before = needs.input ? flatten(input, registry) : [];
    const outcome = attempt(() => sanitizeUnknownForProviderOutput(input));
    if ("threw" in outcome) {
      observe("sanitize", outcome);
      return;
    }
    const sanitized: Sanitized = {
      rows: flatten(outcome.returned, registry),
      same: Object.is(outcome.returned, input),
    };
    observe("sanitize", { returned: sanitized });
    if (needs.input) observe("input", { before, after: flatten(input, registry) });
    if (needs.again) {
      const again = attempt(() =>
        flatten(sanitizeUnknownForProviderOutput(outcome.returned), registry)
      );
      observe("again", again);
    }
  };
const driveOutput = driveWith({ input: false, again: false });

// ---------------------------------------------------------------------------------------------
// The checks.
// ---------------------------------------------------------------------------------------------

const READABLE = "readable text stays readable";
const MARKER = "binary-like strings become one marker";
const REST = "the rest stays as it was";
const MEDIA = "supported media parts pass";
const NO_NUL = "no NUL reaches the request";
const TWICE = "sanitizing twice changes nothing";
const NO_THROW = "no throw";
const WELL_FORMED = "no lone surrogate reaches the request";

const observed = (observations: readonly Observation[], checkpoint: string): unknown =>
  observations.find((observation) => observation.checkpoint === checkpoint)?.value;

/** A call that threw breaks "no throw" before any other law can judge its result. */
function sanitizedOf(
  observations: readonly Observation[],
  law: string
): { value: Sanitized } | { verdict: Verdict } {
  const outcome = observed(observations, "sanitize") as Outcome<Sanitized> | undefined;
  if (outcome === undefined)
    return { verdict: violation("sanitize", "the driver recorded no result", law) };
  if ("threw" in outcome)
    return { verdict: violation("sanitize", `the call threw ${outcome.threw}`, NO_THROW) };
  return { value: outcome.returned };
}

const show = (value: unknown): string => {
  const text =
    typeof value === "string" ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

/**
 * The keys from the root to `index`, the innermost four of them when the path is long. It walks up
 * to the root, so a check calls it only for the violation it reports: called for every row, it
 * walks DEEPEST² / 2 rows for one chain of DEEPEST levels.
 */
function pathOf(rows: readonly Row[], index: number): string {
  const keys: string[] = [];
  let depth = 0;
  for (let at = index; at >= 0 && rows[at].at >= 0; at = rows[at].at) {
    depth += 1;
    if (keys.length < 4) keys.unshift(`[${show(rows[at].key)}]`);
  }
  if (depth === 0) return "the root";
  return depth > keys.length
    ? `[... ${depth - keys.length} levels]${keys.join("")}`
    : keys.join("");
}

/** For each expected row, the actual row at the same path: the same key under the aligned parent. */
function align(expected: readonly ExpectedRow[], actual: readonly Row[]): (number | undefined)[] {
  const children = new Map<number, Map<RowKey, number>>();
  actual.forEach((row, index) => {
    if (row.at < 0) return;
    let byKey = children.get(row.at);
    if (!byKey) children.set(row.at, (byKey = new Map<RowKey, number>()));
    byKey.set(row.key, index);
  });
  const mapped: (number | undefined)[] = [];
  expected.forEach(({ row }, index) => {
    if (row.at < 0) {
      mapped[index] = actual.length > 0 ? 0 : undefined;
      return;
    }
    const parent = mapped[row.at];
    mapped[index] = parent === undefined ? undefined : children.get(parent)?.get(row.key);
  });
  return mapped;
}

/**
 * "readable text stays readable" and "binary-like strings become one marker" judge the same rows,
 * each the strings on its side of the line: a key by whether a row sits under it, a value by what
 * the row holds.
 */
function checkStrings(
  observations: readonly Observation[],
  expected: Expected,
  law: string
): Verdict {
  const result = sanitizedOf(observations, law);
  if ("verdict" in result) return result.verdict;
  const actual = result.value.rows;
  const mapped = align(expected.rows, actual);
  const binarySide = law === MARKER;
  for (let index = 0; index < expected.rows.length; index += 1) {
    const { row, key, value } = expected.rows[index];
    if (row.at >= 0 && mapped[row.at] === undefined) continue;
    const at = mapped[index];
    if (at === undefined) {
      if (key !== undefined && (key.verdict === "binary") === binarySide)
        return violation(
          "sanitize",
          `${pathOf(actual, mapped[row.at] ?? 0)} has no key ${show(key.out)}`,
          law
        );
      continue;
    }
    const got = actual[at];
    if (value === undefined) continue;
    if ((value.verdict === "binary") === binarySide) {
      if (got.is !== "string" || got.value !== value.out)
        return violation(
          "sanitize",
          `${pathOf(actual, at)} holds ${show(got.is === "string" ? got.value : got)}`,
          law,
          {
            actual: got.is === "string" ? got.value : got,
            expected: value.out,
          }
        );
    } else if (
      binarySide &&
      got.is === "string" &&
      got.value !== value.out &&
      got.value.startsWith(MARKER_PREFIX)
    ) {
      return violation(
        "sanitize",
        `${pathOf(actual, at)} is at or under the line and was replaced`,
        law
      );
    }
  }
  if (binarySide) {
    const aligned = new Set(mapped);
    const replacedKey = actual.findIndex(
      (row, index) =>
        typeof row.key === "string" &&
        row.key.startsWith(MARKER_PREFIX) &&
        !aligned.has(index) &&
        aligned.has(row.at)
    );
    if (replacedKey >= 0)
      return violation(
        "sanitize",
        `the key at ${pathOf(actual, replacedKey)} was replaced by a marker`,
        law
      );
  }
  return pass;
}

const sameRow = (left: Row, right: Row): boolean => {
  const keys = Object.keys(left) as (keyof Row)[];
  return (
    keys.length === Object.keys(right).length &&
    keys.every((name) => Object.is(left[name], right[name]))
  );
};
/** The first index where two row lists differ, or undefined when they are the same. */
function firstDifference(left: readonly Row[], right: readonly Row[]): number | undefined {
  const shorter = Math.min(left.length, right.length);
  for (let index = 0; index < shorter; index += 1)
    if (!sameRow(left[index], right[index])) return index;
  return left.length === right.length ? undefined : shorter;
}

function checkRest(observations: readonly Observation[], expected: Expected): Verdict {
  const result = sanitizedOf(observations, REST);
  if ("verdict" in result) return result.verdict;
  const { rows: actual, same } = result.value;
  const input = observed(observations, "input") as { before: Row[]; after: Row[] };
  const touched = firstDifference(input.before, input.after);
  if (touched !== undefined)
    return violation(
      "input",
      `the call changed the input at ${pathOf(input.before, touched)}`,
      REST
    );
  if (same !== expected.same)
    return violation(
      "sanitize",
      expected.same
        ? "an output with nothing to change came back as a copy"
        : "an output that changed came back as the input object",
      REST
    );
  if (expected.cyclicChange) return pass;
  const mapped = align(expected.rows, actual);
  for (let index = 0; index < expected.rows.length; index += 1) {
    const { row } = expected.rows[index];
    if (row.at >= 0 && mapped[row.at] === undefined) continue;
    const at = mapped[index];
    if (at === undefined) {
      // A missing key belongs to the string laws; a missing array item is a lost item.
      if (typeof row.key === "number")
        return violation(
          "sanitize",
          `${pathOf(actual, mapped[row.at] ?? 0)} lost item ${row.key}`,
          REST
        );
      continue;
    }
    const got = actual[at];
    const where = (): string => pathOf(actual, at);
    if (got.is !== row.is)
      return violation("sanitize", `${where()} holds a ${got.is}, not a ${row.is}`, REST);
    if (
      (got.is === "record" || got.is === "array") &&
      (row.is === "record" || row.is === "array")
    ) {
      if (got.size !== row.size)
        return violation("sanitize", `${where()} has ${got.size} entries, not ${row.size}`, REST);
    } else if (got.is === "cycle" && row.is === "cycle") {
      if (got.to !== mapped[row.to])
        return violation("sanitize", `${where()} points to another container`, REST);
    } else if (
      got.is !== "string" &&
      !sameRow({ ...got, at: 0, key: null }, { ...row, at: 0, key: null })
    ) {
      return violation("sanitize", `${where()} holds ${show(got)}, not ${show(row)}`, REST, {
        actual: got,
        expected: row,
      });
    }
  }
  // Order: under each container, the aligned keys come in the model's order.
  const expectedIndexOf = new Map<number, number>();
  mapped.forEach((at, index) => {
    if (at !== undefined) expectedIndexOf.set(at, index);
  });
  const lastUnder = new Map<number, number>();
  for (let at = 1; at < actual.length; at += 1) {
    const index = expectedIndexOf.get(at);
    if (index === undefined) continue;
    const parent = actual[at].at;
    if ((lastUnder.get(parent) ?? -1) > index)
      return violation("sanitize", `the keys under ${pathOf(actual, parent)} changed order`, REST);
    lastUnder.set(parent, index);
  }
  return pass;
}

function checkMedia(observations: readonly Observation[], expected: Expected): Verdict {
  const result = sanitizedOf(observations, MEDIA);
  if ("verdict" in result) return result.verdict;
  const actual = result.value.rows;
  const mapped = align(expected.rows, actual);
  for (let index = 0; index < expected.rows.length; index += 1) {
    const media = expected.rows[index].media;
    if (media === undefined) continue;
    const at = mapped[index];
    const got = at === undefined ? undefined : actual[at];
    if (got?.is !== "record" || got.id !== media)
      return violation(
        "sanitize",
        `the media record at ${at === undefined ? "its path" : pathOf(actual, at)} is not the same record`,
        MEDIA
      );
  }
  return pass;
}

/** A constraint on every key and string the output holds. */
function checkEveryString(
  observations: readonly Observation[],
  law: string,
  bad: (value: string) => boolean,
  what: string
): Verdict {
  const result = sanitizedOf(observations, law);
  if ("verdict" in result) return result.verdict;
  const actual = result.value.rows;
  for (let index = 0; index < actual.length; index += 1) {
    const row = actual[index];
    if (typeof row.key === "string" && bad(row.key))
      return violation("sanitize", `the key at ${pathOf(actual, index)} holds ${what}`, law);
    if (row.is === "string" && bad(row.value))
      return violation("sanitize", `${pathOf(actual, index)} holds ${what}`, law);
  }
  return pass;
}
const LONE_SURROGATE = /\p{Cs}/u;

/** Container ids are identity, not JSON: a second pass may copy where the first one did not. */
const withoutIds = (rows: readonly Row[]): Row[] =>
  rows.map((row) => {
    if (row.is !== "record" && row.is !== "array") return row;
    const { id: _id, ...rest } = row;
    return rest;
  });

function checkTwice(observations: readonly Observation[]): Verdict {
  const result = sanitizedOf(observations, TWICE);
  if ("verdict" in result) return result.verdict;
  const again = observed(observations, "again") as Outcome<Row[]>;
  if ("threw" in again) return violation("again", `the second pass threw ${again.threw}`, NO_THROW);
  const first = withoutIds(result.value.rows);
  const second = withoutIds(again.returned);
  const at = firstDifference(second, first);
  return at === undefined
    ? pass
    : violation(
        "again",
        `the second pass changed ${pathOf(first, Math.min(at, first.length - 1))}`,
        TWICE,
        {
          actual: second[at],
          expected: first[at],
        }
      );
}

// ---------------------------------------------------------------------------------------------
// Real outputs (the probe's p02 set) as token plans. tokensOf reads a fixture once, to build its
// history; the model still reads only the tokens.
// ---------------------------------------------------------------------------------------------

const ESC = "\u001b";
const lines = (count: number, line: (index: number) => string): string =>
  Array.from({ length: count }, (_, index) => line(index)).join("\n") + "\n";
/** `git diff --color=always` of a 40-line file whose every fifth line changed, as git writes it. */
const GIT_DIFF =
  [
    `${ESC}[1mdiff --git a/a.txt b/a.txt${ESC}[m`,
    `${ESC}[1mindex 7fc45da..0a66f83 100644${ESC}[m`,
    `${ESC}[1m--- a/a.txt${ESC}[m`,
    `${ESC}[1m+++ b/a.txt${ESC}[m`,
    `${ESC}[36m@@ -1,39 +1,39 @@${ESC}[m`,
  ].join("\n") +
  "\n" +
  Array.from({ length: 39 }, (_, index) =>
    index % 5 === 0
      ? `${ESC}[31m-line ${index}${ESC}[m\n${ESC}[32m+${ESC}[m${ESC}[32mLINE ${index} changed${ESC}[m\n`
      : ` line ${index}${ESC}[m\n`
  ).join("");
/** `grep --color=always -n line a.txt` on that file: each SGR is followed by an erase-line CSI. */
const GREP = Array.from({ length: 40 }, (_, index) => index)
  .filter((index) => index % 5 !== 0)
  .map(
    (index) =>
      `${ESC}[32m${ESC}[K${index + 1}${ESC}[m${ESC}[K${ESC}[36m${ESC}[K:${ESC}[m${ESC}[K${ESC}[01;31m${ESC}[Kline${ESC}[m${ESC}[K ${index}\n`
  )
  .join("");
const NPM_PROGRESS =
  Array.from({ length: 100 }, (_, index) => `\r${ESC}[Kfetching package ${index}/100`).join("") +
  "\n";
const LOG_WITH_ONE_BAD_BYTE = new TextDecoder().decode(
  Buffer.concat([
    Buffer.from(
      lines(
        50,
        (index) => `2026-12-05T10:00:${String(index).padStart(2, "0")} INFO request ok id=${index}`
      )
    ),
    Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    Buffer.from(
      lines(
        49,
        (index) => `2026-12-05T10:01:${String(index).padStart(2, "0")} INFO request ok id=${index}`
      )
    ),
  ])
);
const PNG = readFileSync(new URL("../../public/icon-192.png", import.meta.url));
/** The #3287 shape: a gzip error body (gzip of `{"error":{"message":"Bad gateway","code":502}}` x20). */
const GZIP = Buffer.from(
  "H4sIAAAAAAAAA6tWSi0qyi9SsqpWyk0tLk5MT1WyUnJKTFFITyxJLU+sVNJRSs5PSVWyMjUwqq2tHlU9Giaj6USJ9rkBAK8m/wqYAwAA",
  "base64"
);
const REAL_OUTPUTS: readonly string[] = [
  GIT_DIFF,
  GREP,
  NPM_PROGRESS,
  LOG_WITH_ONE_BAD_BYTE,
  new TextDecoder().decode(PNG),
  PNG.toString("latin1"),
  new TextDecoder().decode(GZIP),
  GZIP.toString("latin1"),
];

const WHITESPACE_UNITS: ReadonlyMap<number, string> = new Map([
  [0x09, "tab"],
  [0x0a, "LF"],
  [0x0d, "CR"],
]);
function tokensOf(value: string): HToken[] {
  const tokens: HToken[] = [];
  let run: number[] = [];
  const flush = (): void => {
    for (let start = 0; start < run.length; start += MAX_RUN)
      tokens.push({ k: "text", cps: run.slice(start, start + MAX_RUN), times: 1 });
    run = [];
  };
  const cps = [...value].map((char) => char.codePointAt(0) ?? 0);
  for (let index = 0; index < cps.length; index += 1) {
    const code = cps[index];
    if (code === 0x1b && cps[index + 1] === 0x5b) {
      let next = index + 2;
      const params: number[] = [];
      const inter: number[] = [];
      while (cps[next] >= 0x30 && cps[next] <= 0x3f) params.push(cps[next++]);
      while (cps[next] >= 0x20 && cps[next] <= 0x2f) inter.push(cps[next++]);
      const end = cps.at(next);
      flush();
      if (end === undefined) tokens.push({ k: "open", params, inter });
      else if (end >= 0x40 && end <= 0x7e) tokens.push({ k: "csi", params, inter, final: end });
      else if (end >= 0x30 && end <= 0x3f) tokens.push({ k: "late", params, inter, late: end });
      else if (end === 0x1b || (end >= 0xd800 && end <= 0xdfff))
        throw new Error("no token for this fixture");
      else tokens.push({ k: "broken", params, inter, breaker: end });
      index = next;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      flush();
      tokens.push({ k: "lone", unit: code });
    } else if (WHITESPACE_UNITS.has(code)) {
      flush();
      tokens.push(unit(WHITESPACE_UNITS.get(code) ?? ""));
    } else if (isControl(code) || code === 0xfffd) {
      flush();
      tokens.push(code === 0xfffd ? unit("U+FFFD") : cp(code));
    } else {
      run.push(code);
    }
  }
  flush();
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// Constructed histories: each boundary the laws name, built as the grammar would draw it.
// ---------------------------------------------------------------------------------------------

const str = (...tokens: HToken[]): HNode => ({ t: "str", s: tokens });
const arr = (...items: HNode[]): HNode => ({ t: "arr", items });
const rec = (entries: [HToken[], HNode][], bare = false): HNode => ({
  t: "rec",
  entries: entries.map(([key, value]): [HKey, HNode] => [{ s: key }, value]),
  bare,
});
const chain = (levels: number, wrap: Wrap, key: HToken[], inner: HNode): HNode => ({
  t: "chain",
  levels,
  wrap,
  key: { s: key },
  inner,
});
const num = (v: number): HNode => ({ t: "num", v });
const repeat = (count: number, token: HToken): HToken[] =>
  Array.from({ length: count }, () => token);
const media = (type: string, data: HData, filename: HToken[] | null = null): HNode => ({
  t: "media",
  type: MEDIA_TYPES.indexOf(type),
  data,
  filename,
});
const UNSAFE_TOKENS: readonly HToken[] = [
  ...[...C0_UNSAFE, ...DEL_AND_C1].map(cp),
  unit("U+FFFD"),
  lone(0xd800),
  lone(0xdbff),
  lone(0xdc00),
  lone(0xdfff),
];
const constructed = (name: string, enters: string[], root: HNode) => ({
  name,
  enters,
  build: (): History => ({ root }),
});
/**
 * The histories one law runs, each naming only the states that law declares: a history shared by
 * several laws enters states of each, and a law may name only its own.
 */
const forLaw = (
  states: readonly string[],
  histories: readonly ReturnType<typeof constructed>[]
): ReturnType<typeof constructed>[] =>
  histories.map((history) => ({
    ...history,
    enters: history.enters.filter((state) => states.includes(state)),
  }));

const LINE = constructed(
  "the 10% line for every unsafe character",
  [
    "at the 10% line",
    "just over the line",
    "escaped in place",
    "binary-like string",
    "lone surrogate replaced",
    "U+FFFD kept",
  ],
  arr(...UNSAFE_TOKENS.flatMap((token) => [str(text("a", 9), token), str(text("a", 8), token)]))
);
// U+10000 and U+10FFFF are the pairs at both ends of the surrogate ranges (D800 DC00, DBFF DFFF):
// a pair test that is off by one there splits them into two lone halves.
const CODE_POINTS = constructed(
  "code points, not UTF-16 units, in the ratio",
  ["binary-like string", "at the 10% line"],
  arr(
    ...["\u{1f600}", "\u{10000}", "\u{10ffff}"].flatMap((pair) => [
      str(cp(0x07), text(pair, 8)),
      str(cp(0x07), text(pair, 9)),
    ])
  )
);
const WHITESPACE = constructed(
  "tab, LF and CR at 100%",
  [],
  rec([
    [
      [text("out")],
      str(
        ...Array.from({ length: 10 }, () => [
          unit("tab"),
          unit("LF"),
          unit("CR"),
          unit("CRLF"),
        ]).flat()
      ),
    ],
  ])
);
const LONG = constructed(
  "one NUL and one U+FFFD in 100,000 characters",
  ["escaped in place", "U+FFFD kept", "NUL in a string"],
  rec([
    [[text("nul")], str(text("abcd", 25_000), cp(0))],
    [[text("replacement")], str(text("abcd", 25_000), unit("U+FFFD"))],
  ])
);
const CLEAN_PAGE = str(text("plain text"));
const PNG_PART = media("image/png", { b64: [137, 80, 78, 71], times: 3 });
const DEPTH = constructed(
  "clean data and media at 8 and 9 containers",
  ["more than 8 containers", "supported media", "media under 8 containers"],
  rec([
    [[text("eight")], chain(7, "rec", [text("k")], CLEAN_PAGE)],
    [[text("nine")], chain(8, "rec", [text("k")], CLEAN_PAGE)],
    [[text("nine in arrays")], chain(8, "arr", [], CLEAN_PAGE)],
    [[text("media seven")], chain(6, "rec", [text("k")], PNG_PART)],
    [[text("media eight")], chain(7, "rec", [text("k")], PNG_PART)],
  ])
);
const PREVIEW = constructed(
  "preview edges",
  [
    "preview cut before an escape",
    "preview of 64 code points",
    "astral character in a preview",
    "lone surrogate in a marker",
    "U+FFFD in a marker",
    "binary-like string",
  ],
  arr(
    str(text("x", 63), ...repeat(8, cp(0))),
    str(text("x", 64), ...repeat(8, cp(0))),
    str(text("\u{1f600}", 70), ...repeat(8, cp(0))),
    str(unit("tab"), text("x", 61), ...repeat(8, cp(0))),
    str(...repeat(4, lone(0xd800)), text("ab")),
    str(...repeat(4, unit("U+FFFD")), text("ab"))
  )
);
const WEB_FETCH_CUT = constructed(
  "the web_fetch cut with an emoji at the boundary",
  ["lone surrogate replaced"],
  rec([
    [
      [text("content")],
      str(text("a", 65_535), lone(0xd83d), unit("LF"), unit("LF"), text("[Content truncated]")),
    ],
  ])
);
const KEYS = constructed(
  "a key with a NUL, a binary-like key and a key cut in an emoji",
  ["readable key", "binary-like key", "NUL in a key", "lone surrogate in a key"],
  rec([
    // 11 code points with one NUL, and 11 with one half emoji: both under the line, so readable.
    [[text("status cod"), cp(0)], str(text("v"))],
    [[cp(0), cp(0), cp(0)], num(1)],
    [[text("emoji key "), lone(0xd83d)], str(text("x"))],
  ])
);
const MEDIA_WITH_BINARY = constructed(
  "media with raw bytes in data, and a NUL in a filename",
  ["media with binary data", "NUL in a string"],
  arr(
    media("image/png", { s: [cp(0), text("PNG"), cp(0x01), cp(0x02), unit("U+FFFD"), cp(0x1a)] }),
    media("image/jpeg", { b64: [1, 2, 3], times: 1 }, [text("a"), cp(0)])
  )
);
const MEDIA_LONG = constructed(
  "media over 12,000 chars with a clean filename",
  ["supported media", "media over 12,000 chars"],
  rec([
    [[text("part")], media("image/png", { b64: [1, 2, 3], times: 5_000 }, [text("icon.png")])],
    [[text("pdf")], media("application/pdf", { b64: [37, 80, 68, 70], times: 1 })],
  ])
);
const EMPTY = constructed("the empty string", ["empty string"], arr(str(), rec([[[], str()]])));
const DEEP = constructed(
  "a 100,000-level tree",
  ["100,000 levels", "more than 8 containers"],
  chain(DEEPEST, "rec", [text("k")], CLEAN_PAGE)
);
const DEEP_WITH_NUL = constructed(
  "a 100,000-level tree of arrays with a NUL",
  ["100,000 levels"],
  chain(DEEPEST, "arr", [], str(text("x"), cp(0)))
);
const REAL = constructed(
  "the probe's real outputs: colored diff and grep, progress, a log with one bad byte, PNG and gzip",
  ["CSI sequence removed", "binary-like string", "U+FFFD kept"],
  arr(...REAL_OUTPUTS.map((output) => str(...tokensOf(output))))
);
const LONE_PAST_THE_LINE = constructed(
  "lone surrogates past the line, and under it",
  ["lone surrogates past the line", "lone surrogate replaced"],
  arr(
    str(...repeat(20, lone(0xd800)), text("a", 80)),
    str(...repeat(5, lone(0xd800)), text("a", 95))
  )
);
const COLLISIONS = constructed(
  "key collisions, one of them integer-like",
  ["key collision", "integer-like key moved"],
  rec([
    [[text("a"), cp(0)], num(1)],
    [[text("a\\u{0}")], num(2)],
    [[text("a"), csi("0m")], num(3)],
    [[text("a")], num(4)],
    [[text("b")], num(5)],
    [[text("1"), csi("m")], num(6)],
  ])
);
const PROTO = constructed(
  "__proto__ and constructor keys, and a null-prototype record",
  ["__proto__ key", "null-prototype record", "NUL in a string"],
  arr(
    rec([
      [[text("__proto__")], str(text("x"), cp(0))],
      [[text("constructor")], str(text("y"), cp(0x07), text("y", 20))],
      [[text("toString")], str(text("z"))],
    ]),
    rec([[[text("k")], str(text("x"), cp(0))]], true)
  )
);
// The third container changes and holds a container, so the walk maps it to itself while inside
// it: met again, it must map to its output, not to that open entry.
const SHARED = constructed(
  "a shared container",
  ["shared container"],
  arr(
    rec([[[text("k")], str(text("x"), cp(0))]]),
    { t: "dup" },
    rec([[[text("k")], CLEAN_PAGE]]),
    { t: "dup" },
    rec([
      [[text("k")], str(text("x"), cp(0))],
      [[text("inner")], arr(CLEAN_PAGE)],
    ]),
    { t: "dup" }
  )
);
const NON_PLAIN = constructed(
  "non-plain objects next to a change",
  ["non-plain object"],
  rec([
    [[text("date")], { t: "nonplain", v: "date", s: [] }],
    [[text("bytes")], { t: "nonplain", v: "bytes", s: [] }],
    [[text("holder")], { t: "nonplain", v: "class", s: [text("secret"), cp(0)] }],
    [[text("k")], str(text("x"), cp(0))],
  ])
);
const ODD = constructed(
  "odd leaves next to a change",
  ["odd leaf"],
  arr(
    { t: "odd", v: "undefined" },
    { t: "odd", v: "symbol" },
    { t: "odd", v: "function" },
    { t: "odd", v: "bigint" },
    num(Number.NaN),
    num(-0),
    str(text("x"), cp(0)),
    rec([
      [[text("u")], { t: "odd", v: "undefined" }],
      [[text("f")], { t: "odd", v: "function" }],
      [[text("k")], str(cp(0x07), text("y", 20))],
    ])
  )
);
const CLEAN = constructed(
  "a clean output",
  [],
  rec([
    [[text("ok")], { t: "bool", v: true }],
    [[text("out")], str(text("line"), unit("tab"), text("with tab"), unit("CRLF"))],
    [[text("n")], num(1)],
    [[text("nested")], arr(str(text("still useful")))],
  ])
);
const padded = (token: HToken): HNode => str(text("a", 20), token, text("b", 20));
const CSI_EDGES = constructed(
  "CSI sequences at each byte range's ends, and broken ones",
  ["CSI sequence removed", "broken CSI sequence"],
  arr(
    padded(csi("0m")),
    padded(csi("?25l")),
    padded(csi("2 q")),
    padded(csi("1/q")),
    padded(csi("@")),
    padded(csi("3~")),
    ...[0x7f, 0x00, 0x09, 0x9f, 0xa0, 0x1a, 0x1c].map((breaker) =>
      padded({ k: "broken", params: [0x31], inter: [], breaker })
    ),
    padded({ k: "late", params: [], inter: [0x20], late: 0x30 }),
    padded({ k: "late", params: [0x31], inter: [0x2f], late: 0x3f }),
    str(text("a", 20), { k: "open", params: [0x31, 0x3b], inter: [] })
  )
);
const FAMILIES_HISTORY = constructed(
  "other escape families",
  ["other escape family"],
  arr(...[...FAMILIES].map((name) => str(text("a", 30), unit(name), text("b", 30))))
);
const CYCLES = constructed(
  "a clean cycle",
  ["cycle"],
  arr(
    rec([
      [[text("self")], { t: "cycle", up: 1 }],
      [[text("k")], CLEAN_PAGE],
    ]),
    rec([[[text("up")], { t: "cycle", up: 2 }]])
  )
);
const CYCLE_WITH_NUL = constructed(
  "a cycle next to a NUL",
  ["cycle"],
  rec([
    [[text("self")], { t: "cycle", up: 1 }],
    [[text("k")], str(text("x"), cp(0))],
  ])
);

// ---------------------------------------------------------------------------------------------
// Reach: the states a plan enters, from the plan and the model's judgment of its strings.
// ---------------------------------------------------------------------------------------------

const isIntegerLike = (key: string): boolean =>
  /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < 2 ** 32 - 1;

function featuresOf(plan: Plan): Set<string> {
  const found = new Set<string>();
  const seen = new Set<PlanNode>();
  const noteString = (s: PlanString, asKey: boolean): void => {
    const judged = judge(s);
    const tags = new Set(s.tokens.map((token) => token.tag));
    const unsafe = judged.control + judged.replacement;
    if (s.raw === "") found.add("empty string");
    if (judged.verdict === "binary") {
      found.add(asKey ? "binary-like key" : "binary-like string");
      if (10 * (unsafe - 1) <= judged.length) found.add("just over the line");
      if (judged.previewCutAtEscape) found.add("preview cut before an escape");
      if (judged.previewUsed === PREVIEW_CODE_POINTS) found.add("preview of 64 code points");
      if (judged.previewHasAstral) found.add("astral character in a preview");
      if (tags.has("lone")) found.add("lone surrogate in a marker");
      if (s.tokens.some((token) => token.raw.includes("\ufffd"))) found.add("U+FFFD in a marker");
      if (tags.has("lone") && 10 * judged.control <= judged.length)
        found.add("lone surrogates past the line");
    } else {
      if (judged.verdict === "readable" && asKey) found.add("readable key");
      if (judged.control > 0) found.add("escaped in place");
      if (tags.has("csi")) found.add("CSI sequence removed");
      if (tags.has("lone")) found.add("lone surrogate replaced");
      if (tags.has("family")) found.add("other escape family");
      if (tags.has("broken")) found.add("broken CSI sequence");
      if (s.tokens.some((token) => token.raw.includes("\ufffd"))) found.add("U+FFFD kept");
    }
    if (atTheLine(judged)) found.add("at the 10% line");
    if (s.raw.includes("\u0000")) found.add(asKey ? "NUL in a key" : "NUL in a string");
    if (asKey && tags.has("lone")) found.add("lone surrogate in a key");
  };
  const walk = (node: PlanNode, depth: number): void => {
    switch (node.t) {
      case "str":
        noteString(node.s, false);
        if (depth > 8) found.add("more than 8 containers");
        return;
      case "odd":
        found.add("odd leaf");
        return;
      case "nonplain":
        found.add("non-plain object");
        return;
      case "cycle":
        found.add("cycle");
        return;
      case "arr":
        if (seen.has(node)) found.add("shared container");
        seen.add(node);
        for (const item of node.items) walk(item, depth + 1);
        return;
      case "rec": {
        if (seen.has(node)) found.add("shared container");
        seen.add(node);
        if (node.bare) found.add("null-prototype record");
        const outKeys = new Set<string>();
        for (const entry of node.entries) {
          noteString(entry.key, true);
          if (entry.key.raw === "__proto__") found.add("__proto__ key");
          const out = judge(entry.key).out;
          if (outKeys.has(out)) found.add("key collision");
          outKeys.add(out);
          if (isIntegerLike(out) && !isIntegerLike(entry.key.raw))
            found.add("integer-like key moved");
          walk(entry.value, depth + 1);
        }
        if (node.media) {
          if (!node.media.base64) found.add("media with binary data");
          if (inMediaDomain(node)) {
            found.add("supported media");
            if (node.media.dataChars > 12_000) found.add("media over 12,000 chars");
            if (depth >= 8) found.add("media under 8 containers");
          }
        }
        return;
      }
      case "chain":
        if (node.levels >= DEEPEST) found.add("100,000 levels");
        if (node.wrap === "rec") noteString(node.key, true);
        walk(node.inner, depth + node.levels);
        return;
      default:
        return;
    }
  };
  walk(plan.root, 0);
  return found;
}

const atTheLine = (judged: Judged): boolean =>
  judged.length > 0 && 10 * (judged.control + judged.replacement) === judged.length;

const reachedAmong =
  (...names: string[][]) =>
  (plan: Plan): string[] => {
    const declared = new Set(names.flat());
    return [...featuresOf(plan)].filter((name) => declared.has(name));
  };

// ---------------------------------------------------------------------------------------------
// Calibrations' wrong answers: each rewrites one observation of a clean trace.
// ---------------------------------------------------------------------------------------------

function rewrite(
  trace: readonly Observation[],
  checkpoint: string,
  change: (value: unknown) => unknown
): Observation[] {
  return trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: change(observation.value) }
      : observation
  );
}
/** Rewrite each string row of the sanitized output; `expected` is the model's row at the same index. */
function rewriteStrings(
  trace: readonly Observation[],
  plan: Plan,
  change: (value: string, expected: ExpectedRow) => string
): Observation[] {
  const rows = expect(plan).rows;
  return rewrite(trace, "sanitize", (value) => {
    const { returned } = value as { returned: Sanitized };
    return {
      returned: {
        ...returned,
        rows: returned.rows.map((row, index) =>
          row.is === "string" ? { ...row, value: change(row.value, rows[index]) } : row
        ),
      },
    };
  });
}
/** A depth cap: every container under `cap` containers becomes the old placeholder string. */
function capDepth(rows: readonly Row[], cap: number): Row[] {
  const depthOf: number[] = [];
  const kept: Row[] = [];
  const newIndex: number[] = [];
  rows.forEach((row, index) => {
    depthOf[index] = row.at < 0 ? 0 : depthOf[row.at] + 1;
    if (row.at >= 0 && (newIndex[row.at] === undefined || depthOf[row.at] >= cap)) return;
    const at = row.at < 0 ? -1 : newIndex[row.at];
    newIndex[index] = kept.length;
    kept.push(
      depthOf[index] >= cap && (row.is === "record" || row.is === "array")
        ? { at, key: row.key, is: "string", value: "[redacted deeply nested provider output]" }
        : { ...row, at }
    );
  });
  return kept;
}

// ---------------------------------------------------------------------------------------------
// The laws.
// ---------------------------------------------------------------------------------------------

const READABLE_STATES = [
  "escaped in place",
  "CSI sequence removed",
  "lone surrogate replaced",
  "U+FFFD kept",
  "readable key",
  "more than 8 containers",
  "100,000 levels",
  "at the 10% line",
  "other escape family",
  "broken CSI sequence",
  "empty string",
];
oracleProperty({
  id: "provider-output-readable-text-stays-readable",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      "For every tool output and every string in it, key or value, at any depth and any length, whose unsafe characters do not dominate, the output holds at the same path that string's text (every ECMA-48 CSI sequence removed in one left-to-right pass) with each lone surrogate replaced by U+FFFD and each NUL, other C0 control, DEL and C1 control written in place as `\\u{<lowercase hex>}`. Tab, LF, CR and U+FFFD stay as they are. A string with no CSI sequence, lone surrogate, NUL, C0, DEL or C1 control comes back as the same string.",
    authority: `${HEADER} providerOutputSanitization.test.ts (a 32 KB text is kept), and #6268 ("keeps every other string whole"). ${DQ_0606}: DQ2 B (escape unsafe characters in place, strip ANSI sequences), DQ1 B (a lone surrogate becomes U+FFFD in place), DQ3 B (clean data keeps its full length at any depth), DQ5 (keys are sanitized like values). ${LEAD_0608}: Q2 B, every CSI sequence is removed, not only SGR.${LINE_RULE}`,
    limits:
      "Only CSI sequences are removed: other escape families (OSC such as an `ESC ]8;;url ESC \\` hyperlink, and DCS) keep their bytes, with ESC escaped, and their bytes count toward the line. Non-plain objects (Date, class instances, Uint8Array) pass as they are.",
  },
  // A clean string takes no scan past the one that finds it clean: a change that only adds work fails.
  work: { ratio: 1 },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: READABLE_STATES,
    measured: ["binary-like string"],
    constructed: forLaw(READABLE_STATES, [
      LINE,
      WHITESPACE,
      LONG,
      DEPTH,
      WEB_FETCH_CUT,
      KEYS,
      EMPTY,
      DEEP,
      REAL,
      CSI_EDGES,
      FAMILIES_HISTORY,
    ]),
  },
  resolve,
  reached: reachedAmong(READABLE_STATES, ["binary-like string"]),
  model: expect,
  driver: driveOutput,
  check: (_plan, observations, expected) => checkStrings(observations, expected, READABLE),
  calibrations: [
    {
      name: "the old 12,000-character cut",
      law: READABLE,
      history: { constructed: LONG.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value) =>
          value.length > 12_000 ? value.slice(0, 12_000) : value
        ),
    },
    {
      name: "a sanitizer that drops CR",
      law: READABLE,
      history: { constructed: WHITESPACE.name },
      corrupt: (trace, plan) => rewriteStrings(trace, plan, (value) => value.replaceAll("\r", "")),
    },
    {
      name: "the whole-string marker for a long text with one NUL",
      law: READABLE,
      history: { constructed: LONG.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value, row) =>
          row.value?.control ? row.value.marker : value
        ),
    },
    {
      name: "a depth cap of 8 containers",
      law: READABLE,
      history: { constructed: DEPTH.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", (value) => {
          const { returned } = value as { returned: Sanitized };
          return { returned: { ...returned, rows: capDepth(returned.rows, 8) } };
        }),
    },
  ],
});

const MARKER_STATES = [
  "binary-like string",
  "binary-like key",
  "at the 10% line",
  "just over the line",
  "preview cut before an escape",
  "preview of 64 code points",
  "astral character in a preview",
  "lone surrogate in a marker",
];
oracleProperty({
  id: "provider-output-binary-like-strings-become-one-marker",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      'For every string of a tool output, key or value, whose unsafe characters dominate, the output at its path is exactly `[redacted binary-like provider-output; length=L, nul=N, control=C, replacement=R; preview="P"]`: L is the text\'s length in code points, N counts its NULs, C its NUL, other C0 controls, DEL and C1 controls, R its U+FFFD and lone surrogates (so C + R is the unsafe count), and P is the longest prefix of the text that fits in 64 code points with escapes counted, never cutting an escape, with tab, LF and CR written `\\t`, `\\n`, `\\r`, NUL, C0, DEL, C1, U+FFFD and lone surrogates written `\\u{<hex>}`, and every other character as itself. A string with 10 x (C + R) <= L is never replaced.',
    authority: `providerOutputSanitization.test.ts (one NUL redacts with length and nul=1; sparse controls kept, dense ones redacted). ${DQ_0606}: DQ2 B (the whole string is replaced only when unsafe characters dominate it), DQ7 (the preview is at most 64 characters with escapes included, everything outside printable text in it is escaped, and the ratio counts code points). ${LEAD_0608}: Q1 A, a lone surrogate counts under replacement= as the U+FFFD it becomes.${LINE_RULE}`,
    limits:
      "The 10% line and the marker's format come from decisions, not from what a provider rejects. The work bound is judged only under the gap report, relative to the code at that time: a plain run judges no work, and a slower rewrite that becomes the code is not rejected. It judges operator mutants only: oracle-gaps 0.0.1 never judges an authored mutant by a work bound (classify.mjs judgeAuthored omits pastBound), so a rewrite that builds the readable text before it decides, which no operator produces, is not rejected either. providerOutputSanitization.bench.ts covers the absolute cost.",
  },
  // A binary-like string is counted, then becomes the marker, with no readable text built first:
  // a change that only adds work (a deleted fast path, a count that walks more) fails (the
  // program lead's decision of 2026-12-08, under delegation from Thomas Kosiewski).
  work: { ratio: 1 },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: MARKER_STATES,
    constructed: forLaw(MARKER_STATES, [
      LINE,
      CODE_POINTS,
      WHITESPACE,
      PREVIEW,
      KEYS,
      REAL,
      LONE_PAST_THE_LINE,
    ]),
  },
  resolve,
  reached: reachedAmong(MARKER_STATES),
  model: expect,
  driver: driveOutput,
  check: (_plan, observations, expected) => checkStrings(observations, expected, MARKER),
  calibrations: [
    {
      name: "replacing at exactly 10%",
      law: MARKER,
      history: { constructed: LINE.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value, { value: judged }) =>
          judged !== undefined && atTheLine(judged) ? judged.marker : value
        ),
    },
    {
      name: "counting tab, LF and CR",
      law: MARKER,
      history: { constructed: WHITESPACE.name },
      corrupt: (trace, plan) =>
        rewriteStrings(
          trace,
          plan,
          (value) =>
            `${MARKER_PREFIX}length=${[...value].length}, nul=0, control=${[...value].length}, replacement=0; preview=""]`
        ),
    },
    {
      name: "removing only SGR sequences (grep's erase-line sequences count)",
      law: MARKER,
      history: { constructed: REAL.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value, row) =>
          row.value?.out === value && value.startsWith("2:line")
            ? `${MARKER_PREFIX}length=913, nul=0, control=192, replacement=0; preview="\\u{1b}[K2"]`
            : value
        ),
    },
    {
      name: "a length in UTF-16 units",
      law: MARKER,
      history: { constructed: CODE_POINTS.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value) => value.replace("length=9,", "length=17,")),
    },
    {
      name: "a preview past 64 code points",
      law: MARKER,
      history: { constructed: PREVIEW.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value) =>
          value.replace(`${"x".repeat(63)}"]`, `${"x".repeat(63)}\\u{0}"]`)
        ),
    },
    {
      name: "keeping the text after the preview",
      law: MARKER,
      history: { constructed: PREVIEW.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value, row) =>
          row.value?.verdict === "binary" ? `${value}${"x".repeat(8)}` : value
        ),
    },
  ],
});

const REST_STATES = [
  "key collision",
  "__proto__ key",
  "null-prototype record",
  "shared container",
  "non-plain object",
  "odd leaf",
  "cycle",
];
oracleProperty({
  id: "provider-output-the-rest-stays-as-it-was",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      "For every tool output, the output has the same keys (each sanitized like a value) in the same order, the same array lengths, and the same numbers, booleans, null, undefined, bigints, symbols, functions and non-plain objects at the same paths. Two keys that sanitize to the same key keep the first one's place and the last one's value. The input is never changed. An output with nothing to change comes back as the same object.",
    authority: `providerOutputSanitization.test.ts (an unchanged output keeps its reference; a Date is not coerced), applyToolOutputRedaction.ts ("without touching persisted history/UI"), stripWorkflowRunRecordsFromModelMessages.ts ("Returns the original array when nothing changed so prepareStep can skip the rewrite"). ${DQ_0606}: DQ5 (keys are sanitized like values). ${LEAD_0608}: Q3 A, colliding keys keep the first key's place and the last value; the walk is iterative, a container met again maps to its output and a container still being walked maps to itself.`,
    limits:
      "After a change, a cycle's back edge points to the original container, so the rows of a changed cyclic output are not compared: JSON.stringify throws on any cycle, so none reaches a request. JavaScript orders integer-like keys first, so a key that becomes integer-like moves there.",
  },
  histories: {
    arbitrary: cyclicHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: REST_STATES,
    measured: ["integer-like key moved"],
    constructed: forLaw(REST_STATES, [
      CLEAN,
      KEYS,
      COLLISIONS,
      PROTO,
      SHARED,
      NON_PLAIN,
      ODD,
      CYCLES,
      DEPTH,
    ]),
  },
  resolve,
  reached: reachedAmong(REST_STATES, ["integer-like key moved"]),
  model: expect,
  driver: driveWith({ input: true, again: false }),
  check: (_plan, observations, expected) => checkRest(observations, expected),
  calibrations: [
    {
      name: "a sanitizer that always copies",
      law: REST,
      history: { constructed: CLEAN.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", (value) => {
          const { returned } = value as { returned: Sanitized };
          return { returned: { ...returned, same: false } };
        }),
    },
    {
      name: "a sanitizer that writes into the input",
      law: REST,
      history: { constructed: KEYS.name },
      corrupt: (trace) =>
        rewrite(trace, "input", (value) => {
          const { before } = value as { before: Row[] };
          return {
            before,
            after: before.map((row) =>
              row.is === "string" ? { ...row, value: "[redacted]" } : row
            ),
          };
        }),
    },
    {
      name: "a collision that keeps the first value",
      law: REST,
      history: { constructed: COLLISIONS.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", (value) => {
          const { returned } = value as { returned: Sanitized };
          return {
            returned: {
              ...returned,
              rows: returned.rows.map((row) =>
                row.is === "number" && row.value === 2 ? { ...row, value: 1 } : row
              ),
            },
          };
        }),
    },
  ],
});

const MEDIA_STATES = ["supported media", "media over 12,000 chars", "media under 8 containers"];
oracleProperty({
  id: "provider-output-supported-media-parts-pass",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      'For every record { type: "media", mediaType, data } with an image/* or application/pdf type, whose data is base64 and whose other strings hold nothing that "readable text stays readable" changes, the output holds the same record at its path.',
    authority: `providerOutputSanitization.test.ts ("preserves supported media payloads for attachment extraction"). ${DQ_0606}: DQ6 B (the media exemption is deleted; valid base64 is never redacted). ${LEAD_0608}: L4 as rewritten for DQ6.`,
    limits: "Media records holding binary are not this law's: they are sanitized like any record.",
  },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: MEDIA_STATES,
    constructed: forLaw(MEDIA_STATES, [DEPTH, MEDIA_LONG]),
  },
  resolve,
  reached: reachedAmong(MEDIA_STATES),
  model: expect,
  driver: driveOutput,
  check: (_plan, observations, expected) => checkMedia(observations, expected),
  calibrations: [
    {
      name: "a sanitizer that cuts media data over 12,000 characters",
      law: MEDIA,
      history: { constructed: MEDIA_LONG.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", (value) => {
          const { returned } = value as { returned: Sanitized };
          return {
            returned: {
              ...returned,
              rows: returned.rows.map((row) =>
                row.is === "record" && row.id !== undefined
                  ? { at: row.at, key: row.key, is: "record", size: row.size }
                  : row.is === "string" && row.value.length > 12_000
                    ? { ...row, value: row.value.slice(0, 12_000) }
                    : row
              ),
            },
          };
        }),
    },
  ],
});

const NUL_STATES = ["NUL in a key", "NUL in a string", "media with binary data"];
oracleProperty({
  id: "provider-output-no-nul-reaches-the-request",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      "For every tool output, no key and no string in the output holds a NUL, so JSON.stringify of the output holds no \\u0000 escape.",
    authority: `stripWorkflowRunRecordsFromModelMessages.test.ts (the request holds no \\u0000) and promptCachePrefix.inTurnVsRebuild.test.ts (the in-turn step carries the redaction, not the raw bytes). ${DQ_0606}: DQ5 (keys like values), DQ6 B (media records are sanitized like any record).`,
    limits:
      "A non-plain object's fields are not read (a Date, a class instance or a Uint8Array passes whole).",
  },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: NUL_STATES,
    constructed: forLaw(NUL_STATES, [KEYS, LONG, MEDIA_WITH_BINARY, PROTO, SHARED]),
  },
  resolve,
  reached: reachedAmong(NUL_STATES),
  model: expect,
  driver: driveOutput,
  check: (_plan, observations) =>
    checkEveryString(observations, NO_NUL, (value) => value.includes("\u0000"), "a NUL"),
  calibrations: [
    {
      name: "a key that keeps its NUL",
      law: NO_NUL,
      history: { constructed: KEYS.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", (value) => {
          const { returned } = value as { returned: Sanitized };
          return {
            returned: {
              ...returned,
              rows: returned.rows.map((row) =>
                row.key === "status cod\\u{0}" ? { ...row, key: "status cod\u0000" } : row
              ),
            },
          };
        }),
    },
  ],
});

const TWICE_STATES = [
  "lone surrogates past the line",
  "binary-like string",
  "escaped in place",
  "U+FFFD in a marker",
];
oracleProperty({
  id: "provider-output-sanitizing-twice-changes-nothing",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement: "For every tool output, sanitizing the output again gives the same JSON.",
    authority: `${HEADER} Each in-turn step reruns the sanitizer over the request's tool results (StepPreparation via stripWorkflowRunRecordsFromModelMessages), and the next turn's rebuild runs it over the persisted result. ${LEAD_0608}: Q1 A keeps this law unrestricted; within one build, the in-turn and rebuild paths give the same bytes.`,
    limits:
      "Object identity is not JSON: a second pass may copy a container the first one kept, or keep one it copied.",
  },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: TWICE_STATES,
    constructed: forLaw(TWICE_STATES, [LONE_PAST_THE_LINE, PREVIEW, LINE, REAL, KEYS, COLLISIONS]),
  },
  resolve,
  reached: reachedAmong(TWICE_STATES),
  model: expect,
  driver: driveWith({ input: false, again: true }),
  check: (_plan, observations) => checkTwice(observations),
  calibrations: [
    {
      name: "the U+FFFD the sanitizer adds does not count (the second pass replaces the string)",
      law: TWICE,
      history: { constructed: LONE_PAST_THE_LINE.name },
      corrupt: (trace, plan) => {
        const first = "\ufffd".repeat(20) + "a".repeat(80);
        const swapped = rewriteStrings(trace, plan, (value, row) =>
          row.value?.verdict === "binary" ? first : value
        );
        return rewrite(swapped, "again", (value) => {
          const { returned } = value as { returned: Row[] };
          return {
            returned: returned.map((row) =>
              row.is === "string" && row.at === 0 && row.key === 0
                ? {
                    ...row,
                    value: `${MARKER_PREFIX}length=100, nul=0, control=0, replacement=20; preview="..."]`,
                  }
                : row
            ),
          };
        });
      },
    },
    {
      name: "a preview that keeps U+FFFD raw (the marker is replaced again)",
      law: TWICE,
      history: { constructed: PREVIEW.name },
      corrupt: (trace) =>
        rewrite(trace, "again", (value) => {
          const { returned } = value as { returned: Row[] };
          return {
            returned: returned.map((row) =>
              row.is === "string" && row.value.includes("\\u{fffd}\\u{fffd}")
                ? {
                    ...row,
                    value: `${MARKER_PREFIX}length=120, nul=0, control=0, replacement=4; preview="[redacted"]`,
                  }
                : row
            ),
          };
        }),
    },
  ],
});

const THROW_STATES = ["100,000 levels", "cycle", "odd leaf"];
oracleProperty({
  id: "provider-output-no-throw",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      "For every value read from JSON, and every plain value with undefined, symbols, functions, bigints, shared containers or cycles in it, at any depth, the call returns.",
    authority: `AGENTS.md (invalid persisted state is never allowed to brick a workspace or reach a provider request). ${DQ_0606}: DQ3 B (the 100,000-level tree must return). ${LEAD_0608}: the walk is iterative with no cap.`,
    limits: "A getter that throws, and a Proxy, are not generated.",
  },
  histories: {
    arbitrary: cyclicHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: THROW_STATES,
    constructed: forLaw(THROW_STATES, [DEEP, DEEP_WITH_NUL, CYCLES, CYCLE_WITH_NUL, ODD]),
  },
  resolve,
  reached: reachedAmong(THROW_STATES),
  model: () => undefined,
  driver: (plan, observe) => {
    const input = buildInput(plan, new Map());
    observe(
      "sanitize",
      attempt(() => {
        sanitizeUnknownForProviderOutput(input);
        return true;
      })
    );
  },
  check: (_plan, observations) => {
    const outcome = observed(observations, "sanitize") as Outcome<true> | undefined;
    if (outcome === undefined)
      return violation("sanitize", "the driver recorded no result", NO_THROW);
    return "threw" in outcome
      ? violation("sanitize", `the call threw ${outcome.threw}`, NO_THROW)
      : pass;
  },
  calibrations: [
    {
      name: "a recursion without a cap",
      law: NO_THROW,
      history: { constructed: DEEP.name },
      corrupt: (trace) =>
        rewrite(trace, "sanitize", () => ({
          threw: "RangeError: Maximum call stack size exceeded",
        })),
    },
  ],
});

const WELL_FORMED_STATES = [
  "lone surrogate replaced",
  "lone surrogate in a key",
  "lone surrogate in a marker",
];
oracleProperty({
  id: "provider-output-no-lone-surrogate-reaches-the-request",
  owns: ["src/common/utils/providerOutputSanitization.ts#sanitizeUnknownForProviderOutput"],
  law: {
    statement:
      "For every tool output, every key and every string in the output is well-formed UTF-16.",
    authority: `AGENTS.md (invalid persisted state never reaches a provider request) and #3287 (tool output "cannot poison transcript history and break later ... requests"). ${DQ_0606}: DQ1 B (each lone surrogate becomes U+FFFD in place). The provider's 400 on a lone surrogate comes from public reports, not verified live.`,
    limits: "A non-plain object's fields are not read.",
  },
  histories: {
    arbitrary: treeHistory,
    runs: 100,
    fixedSeeds: [1],
    bases: 1,
    states: WELL_FORMED_STATES,
    constructed: forLaw(WELL_FORMED_STATES, [
      WEB_FETCH_CUT,
      KEYS,
      LONE_PAST_THE_LINE,
      PREVIEW,
      LINE,
    ]),
  },
  resolve,
  reached: reachedAmong(WELL_FORMED_STATES),
  model: expect,
  driver: driveOutput,
  check: (_plan, observations) =>
    checkEveryString(
      observations,
      WELL_FORMED,
      (value) => LONE_SURROGATE.test(value),
      "a lone surrogate"
    ),
  calibrations: [
    {
      name: "the web_fetch cut's half emoji kept",
      law: WELL_FORMED,
      history: { constructed: WEB_FETCH_CUT.name },
      corrupt: (trace, plan) =>
        rewriteStrings(trace, plan, (value) => value.replace("\ufffd", "\ud83d")),
    },
  ],
});
