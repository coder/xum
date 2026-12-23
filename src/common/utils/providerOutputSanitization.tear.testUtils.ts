// Shared by the providerOutputSanitization tear tests and their bounded worker: the rule over code
// points, strings built from pieces (so each string's text is known from how it was built), tool
// output plans, and the pinned examples. The authorities are cited in
// providerOutputSanitization.tear.test.ts.
import { gen } from "@anomaly/tear/pbt";

export const SEED = 1;
export const ESC = "\u001b";
export const MARKER_PREFIX = "[redacted binary-like provider-output; ";
export const PREVIEW_CODE_POINTS = 64;

// ---------------------------------------------------------------------------------------------
// The rule, stated over code points (iterating a string by code point yields a lone surrogate as
// one unit and a pair as one character).
// ---------------------------------------------------------------------------------------------

export const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);
/** NUL, the C0 controls other than tab, LF and CR, DEL, and the C1 controls. */
export const CONTROL_CODES = [
  ...range(0x00, 0x08),
  0x0b,
  0x0c,
  ...range(0x0e, 0x1f),
  ...range(0x7f, 0x9f),
];
export const CONTROLS = new Set(CONTROL_CODES.map((code) => String.fromCharCode(code)));
export const isLone = (char: string): boolean =>
  char.length === 1 && char >= "\ud800" && char <= "\udfff";
export const isReplacement = (char: string): boolean => char === "\ufffd" || isLone(char);
export const escapeOf = (char: string): string => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`;
export const SHORT_ESCAPES = new Map([
  ["\t", "\\t"],
  ["\n", "\\n"],
  ["\r", "\\r"],
]);

export function previewOf(chars: readonly string[]): string {
  let preview = "";
  let used = 0;
  for (const char of chars) {
    const piece =
      SHORT_ESCAPES.get(char) ??
      (CONTROLS.has(char) || isReplacement(char) ? escapeOf(char) : char);
    // A character is one code point; an escape counts every character it writes.
    const size = piece === char ? 1 : piece.length;
    if (used + size > PREVIEW_CODE_POINTS) break;
    preview += piece;
    used += size;
  }
  return preview;
}

/** What the provider must get for a string whose text (CSI sequences removed) is `text`. */
export function expectedOf(text: string): string {
  const chars = [...text];
  const control = chars.filter((char) => CONTROLS.has(char)).length;
  const nul = chars.filter((char) => char === "\u0000").length;
  const replacement = chars.filter(isReplacement).length;
  if (10 * (control + replacement) > chars.length) {
    return `${MARKER_PREFIX}length=${chars.length}, nul=${nul}, control=${control}, replacement=${replacement}; preview="${previewOf(chars)}"]`;
  }
  return chars
    .map((char) => (CONTROLS.has(char) ? escapeOf(char) : isLone(char) ? "\ufffd" : char))
    .join("");
}

// ---------------------------------------------------------------------------------------------
// Strings as pieces: each piece knows what it adds to the raw string and to its text.
// ---------------------------------------------------------------------------------------------

export interface Piece {
  raw: string;
  text: string;
}
export const same = (raw: string): Piece => ({ raw, text: raw });
export const csi = (body: string): Piece => ({ raw: `${ESC}[${body}`, text: "" });

/** Joins pieces; an ESC written as a control right before a `[` would open a CSI the plan lacks. */
export function join(pieces: readonly Piece[], open: string | null = null): Piece {
  let raw = "";
  let text = "";
  for (const piece of pieces) {
    if (raw.endsWith(ESC) && piece.raw.startsWith("[")) continue;
    raw += piece.raw;
    text += piece.text;
  }
  // An unterminated CSI at the end stays: it has no final byte.
  if (open !== null) {
    raw += open;
    text += open;
  }
  return { raw, text };
}

// Printable characters at the edges of the control ranges (space after the C0 controls, `~` before
// DEL, NBSP after the C1 controls), a `[` and a `\`, and pairs at both ends of the surrogate ranges
// (U+10000 is D800 DC00, U+10FFFF is DBFF DFFF).
export const PRINTABLE = [
  ...'ab xyz09~[]\\";m',
  "\u00a0",
  "é",
  "文",
  "\ufeff",
  "\u{1f600}",
  "\u{10000}",
  "\u{10ffff}",
];
export const LONE_UNITS = [0xd800, 0xdbff, 0xdc00, 0xdfff, 0xd83d, 0xde00];
export const FAMILIES = [
  `${ESC}(B`,
  `${ESC}7`,
  `${ESC}]0;build\u0007`,
  `${ESC}]8;;https://h.test/${ESC}\\`,
  `${ESC}Pq${ESC}\\`,
];
export const charIn = (from: number, to: number) =>
  gen.int(from, to).map((code) => String.fromCharCode(code));
export const paramsGen = gen.stringOf(charIn(0x30, 0x3f), { maxLength: 3 });
export const interGen = gen.stringOf(charIn(0x20, 0x2f), { maxLength: 2 });
// What breaks a CSI: a character that is neither a parameter, an intermediate nor a final byte.
export const BREAKERS = [
  "\u007f",
  "\u0000",
  "\t",
  "\n",
  "\u009f",
  "\u00a0",
  "\u001a",
  "\u001c",
  "é",
];

export const pieceGen = gen.frequency<Piece>([
  [5, gen.stringOf(gen.constantFrom(...PRINTABLE), { minLength: 1, maxLength: 12 }).map(same)],
  [
    1,
    gen
      .tuple(gen.constantFrom("a", "é", "\u{1f600}"), gen.int(1, 400))
      .map(([char, times]) => same(char.repeat(times))),
  ],
  [3, gen.constantFrom(...CONTROL_CODES).map((code) => same(String.fromCharCode(code)))],
  [1, gen.constantFrom("\t", "\n", "\r", "\r\n").map(same)],
  [1, gen.constant(same("\ufffd"))],
  [1, gen.constantFrom(...LONE_UNITS).map((unit) => same(String.fromCharCode(unit)))],
  [
    2,
    gen
      .tuple(paramsGen, interGen, charIn(0x40, 0x7e))
      .map(([params, inter, final]) => csi(`${params}${inter}${final}`)),
  ],
  [
    1,
    gen
      .tuple(paramsGen, interGen, gen.constantFrom(...BREAKERS))
      .map(([params, inter, breaker]) => same(`${ESC}[${params}${inter}${breaker}`)),
  ],
  // A parameter byte after an intermediate one ends no sequence either.
  [
    1,
    gen
      .tuple(
        paramsGen,
        gen.stringOf(charIn(0x20, 0x2f), { minLength: 1, maxLength: 2 }),
        charIn(0x30, 0x3f)
      )
      .map(([params, inter, late]) => same(`${ESC}[${params}${inter}${late}`)),
  ],
  // Other escape families stay, with their ESC escaped (the oracle's limit).
  [1, gen.constantFrom(...FAMILIES).map(same)],
]);
export const openGen = gen.option(
  gen.tuple(paramsGen, interGen).map(([params, inter]) => `${ESC}[${params}${inter}`)
);
export const stringGen = gen
  .tuple(gen.array(pieceGen, { maxLength: 10 }), openGen)
  .map(([pieces, open]) => join(pieces, open));

export const isPlainContainer = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Array.isArray(value) ||
    Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

export class Holder {
  constructor(readonly text: string) {}
}
// ---------------------------------------------------------------------------------------------
// Trees: records (keys from a pool that collides on purpose), arrays, shared containers, media
// records, non-plain objects and odd leaves. The build gives each node the output the rules
// require, and the input container itself wherever nothing in it changes.
// ---------------------------------------------------------------------------------------------

export type Plan =
  | { t: "str"; s: Piece }
  | { t: "leaf"; v: number }
  | { t: "nonplain"; v: number; s: Piece }
  | { t: "dup" }
  | { t: "arr"; items: Plan[] }
  | { t: "rec"; entries: Array<[Piece, Plan]>; bare: boolean }
  | { t: "cycle"; up: number };

export function oddLeaf(index: number): unknown {
  return [
    0,
    1.5,
    Number.NaN,
    -0,
    true,
    false,
    null,
    undefined,
    7n,
    Symbol("leaf"),
    function leaf() {
      return 1;
    },
  ][index];
}
export const LEAF_COUNT = 11;
export function nonPlain(index: number, piece: Piece): object {
  return [
    new Date(0),
    new Uint8Array([0, 1, 2]),
    new Holder(piece.raw),
    new Map([["k", piece.raw]]),
  ][index];
}

export const KEY_POOL: readonly Piece[] = [
  same("a"),
  same("a\u0000"),
  same("a\\u{0}"),
  join([same("a"), csi("0m")]),
  same("b"),
  join([same("1"), csi("m")]),
  same("1"),
  same("0"),
  same("__proto__"),
  same("constructor"),
  same("toString"),
  same("k\ud83d"),
  same("\u0000\u0000\u0000"),
  same("é\u{1f600}"),
];
export const keyGen = gen.frequency<Piece>([
  [4, gen.constantFrom(...KEY_POOL)],
  [1, stringGen],
]);
export const MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
export const B64 = "iVBORw0KGgoAAAANSUhEUgAA+/==";
export const mediaGen = gen
  .tuple(gen.constantFrom(...MEDIA_TYPES), gen.int(1, 1_000), gen.option(stringGen))
  .map(([mediaType, times, filename]): Plan => {
    const entries: Array<[Piece, Plan]> = [
      [same("type"), { t: "str", s: same("media") }],
      [same("mediaType"), { t: "str", s: same(mediaType) }],
      [same("data"), { t: "str", s: same(B64.repeat(times)) }],
    ];
    if (filename !== null) entries.push([same("filename"), { t: "str", s: filename }]);
    return { t: "rec", entries, bare: false };
  });

export const leafPlanGen = gen.frequency<Plan>([
  [6, stringGen.map((s): Plan => ({ t: "str", s }))],
  [3, gen.int(0, LEAF_COUNT - 1).map((v): Plan => ({ t: "leaf", v }))],
  [1, gen.tuple(gen.int(0, 3), stringGen).map(([v, s]): Plan => ({ t: "nonplain", v, s }))],
  [1, gen.constant<Plan>({ t: "dup" })],
  [1, mediaGen],
]);
export const treeGen = (cyclic: boolean) =>
  gen.recursive<Plan>(
    cyclic
      ? gen.frequency<Plan>([
          [5, leafPlanGen],
          [2, gen.int(1, 3).map((up): Plan => ({ t: "cycle", up }))],
        ])
      : leafPlanGen,
    (self) =>
      gen.oneOf(
        gen.array(self, { maxLength: 5 }).map((items): Plan => ({ t: "arr", items })),
        gen
          .tuple(gen.array(gen.tuple(keyGen, self), { maxLength: 5 }), gen.bool(0.2))
          .map(([entries, bare]): Plan => ({ t: "rec", entries, bare }))
      ),
    { maxDepth: 4 }
  );

export interface Built {
  input: unknown;
  expected: unknown;
  changed: boolean;
}
export interface BuildContext {
  /** Containers already built, newest last: a `dup` repeats the newest one. */
  done: Built[];
  /** Containers being built, innermost last: a `cycle` points `up` levels back. */
  open: Array<Record<string, unknown> | unknown[]>;
  /** Every plain container of the input, which the output keeps where nothing changes. */
  inputs: Set<object>;
  cyclic: boolean;
}

export function newContext(): BuildContext {
  return { done: [], open: [], inputs: new Set(), cyclic: false };
}

export function build(plan: Plan, cx: BuildContext): Built {
  switch (plan.t) {
    case "str": {
      const expected = expectedOf(plan.s.text);
      return { input: plan.s.raw, expected, changed: expected !== plan.s.raw };
    }
    case "leaf": {
      const value = oddLeaf(plan.v);
      return { input: value, expected: value, changed: false };
    }
    case "nonplain": {
      // Non-plain objects pass as they are, whatever they hold (a Holder may hold a NUL).
      const value = nonPlain(plan.v, plan.s);
      return { input: value, expected: value, changed: false };
    }
    case "dup":
      return cx.done.at(-1) ?? { input: null, expected: null, changed: false };
    case "cycle": {
      const target = cx.open.at(-Math.min(plan.up, cx.open.length));
      if (target === undefined) return { input: 0, expected: 0, changed: false };
      cx.cyclic = true;
      return { input: target, expected: target, changed: false };
    }
    case "arr": {
      const input: unknown[] = [];
      cx.inputs.add(input);
      cx.open.push(input);
      const items = plan.items.map((item) => build(item, cx));
      cx.open.pop();
      input.push(...items.map((item) => item.input));
      const changed = items.some((item) => item.changed);
      const built = {
        input,
        expected: changed ? items.map((item) => item.expected) : input,
        changed,
      };
      cx.done.push(built);
      return built;
    }
    case "rec": {
      const input: Record<string, unknown> = plan.bare
        ? (Object.create(null) as Record<string, unknown>)
        : {};
      cx.inputs.add(input);
      cx.open.push(input);
      const byKey = new Map<string, { key: Piece; child: Built }>();
      for (const [key, value] of plan.entries) {
        const child = build(value, cx);
        // defineProperty, so a `__proto__` key is an own key, as JSON.parse makes it.
        Object.defineProperty(input, key.raw, {
          value: child.input,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        byKey.set(key.raw, { key, child });
      }
      cx.open.pop();
      const keys = Object.keys(input).map((raw) => {
        const entry = byKey.get(raw);
        if (entry === undefined) throw new Error(`no entry for ${raw}`);
        return { sanitized: expectedOf(entry.key.text), ...entry };
      });
      const changed = keys.some((each) => each.child.changed || each.sanitized !== each.key.raw);
      // Two keys that sanitize alike keep the first one's place and the last one's value (Q3 A),
      // and a key that becomes integer-like moves first, as in any JavaScript object.
      const expected = changed
        ? Object.fromEntries(keys.map((each) => [each.sanitized, each.child.expected]))
        : input;
      const built = { input, expected, changed };
      cx.done.push(built);
      return built;
    }
  }
}

export const str = (raw: string): Plan => ({ t: "str", s: same(raw) });
export const rec = (entries: Array<[Piece, Plan]>, bare = false): Plan => ({
  t: "rec",
  entries,
  bare,
});
export const arr = (...items: Plan[]): Plan => ({ t: "arr", items });
export const NUL_STRING = str("x\u0000");

/** Strings at the edges the rules name. */
export const STRING_EXAMPLES: readonly Piece[] = [
  // Tab, LF and CR are no unsafe characters, even when they are the whole string.
  same("\t\n\r\r\n".repeat(10)),
  // One NUL, or one U+FFFD, in 100,000 characters: escaped or kept in place, never cut.
  same(`${"abcd".repeat(25_000)}\u0000`),
  same(`${"abcd".repeat(25_000)}\ufffd`),
  // web_fetch cuts at 64 KB inside an emoji: the half emoji becomes U+FFFD.
  same(`${"a".repeat(65_535)}\ud83d\n\n[Content truncated]`),
  // The ratio counts code points: 1 in 9 (marker) and 1 in 10 (readable) with surrogate pairs.
  same(`\u0007${"\u{1f600}".repeat(8)}`),
  same(`\u0007${"\u{10000}".repeat(9)}`),
  same(`\u0007${"\u{10ffff}".repeat(8)}`),
  // Preview edges: an escape that would pass 64 code points is left out whole; 64 printable
  // characters fill it; an astral character is one code point; tab is written \t.
  same(`${"x".repeat(63)}${"\u0000".repeat(8)}`),
  same(`${"x".repeat(64)}${"\u0000".repeat(8)}`),
  same(`${"\u{1f600}".repeat(70)}${"\u0000".repeat(8)}`),
  same(`\t${"x".repeat(61)}${"\u0000".repeat(8)}`),
  same(`${"\ud800".repeat(4)}ab`),
  same(`${"\ufffd".repeat(4)}ab`),
  // Lone surrogates past the line, and under it: the U+FFFD they become counts on the next pass.
  same(`${"\ud800".repeat(20)}${"a".repeat(80)}`),
  same(`${"\udc00".repeat(5)}${"a".repeat(95)}`),
  // Lone halves in every order: a low after a low, a high before a high, a high before U+E000.
  same("\udc00\udc00\ud800\ud800\ue000\ud800"),
  // A CSI between two halves leaves a pair in the text.
  join([same("\ud83d"), csi("0m"), same("\ude00 ok")]),
  // CSI sequences at each byte range's ends, then broken and unterminated ones.
  join([
    same("a".repeat(20)),
    csi("0m"),
    csi("?25l"),
    csi("2 q"),
    csi("1/q"),
    csi("@"),
    csi("3~"),
    same("b".repeat(20)),
  ]),
  join([
    same("a".repeat(20)),
    same(`${ESC}[1\u007f`),
    same(`${ESC}[1\u009f`),
    same("b".repeat(40)),
  ]),
  join([same("a".repeat(20)), same(`${ESC}[ 0`), same(`${ESC}[1/?`), same("b".repeat(20))]),
  join([same("a".repeat(20))], `${ESC}[1;`),
  // A control ESC before a CSI, so the text holds ESC then `[` the regex never saw together.
  join([same("a".repeat(30)), same(ESC), csi("31m"), same("[m tail")]),
  // Every other escape family keeps its bytes, ESC escaped.
  join(FAMILIES.map((family) => same(`${"a".repeat(30)}${family}${"b".repeat(30)}`))),
  // The empty string, and a key that is binary-like.
  same(""),
  same("\u0000\u0000\u0000"),
];

/** Tool outputs at the edges the rules name. */
export const TREE_EXAMPLES: readonly Plan[] = [
  // A clean output comes back as the same object.
  rec([
    [same("ok"), { t: "leaf", v: 4 }],
    [same("out"), str("line\twith tab\r\n")],
    [same("nested"), arr(str("still useful"))],
  ]),
  // Keys that collide once sanitized, one of them becoming integer-like.
  rec([
    [same("a\u0000"), { t: "leaf", v: 0 }],
    [same("a\\u{0}"), { t: "leaf", v: 1 }],
    [join([same("a"), csi("0m")]), { t: "leaf", v: 4 }],
    [same("a"), { t: "leaf", v: 5 }],
    [same("b"), { t: "leaf", v: 6 }],
    [join([same("1"), csi("m")]), { t: "leaf", v: 7 }],
  ]),
  // __proto__, constructor and toString keys, and a null-prototype record.
  arr(
    rec([
      [same("__proto__"), NUL_STRING],
      [same("constructor"), str(`y\u0007${"y".repeat(20)}`)],
      [same("toString"), str("z")],
    ]),
    rec([[same("k"), NUL_STRING]], true)
  ),
  // Shared containers: changed, clean, and changed holding a container (open while walked).
  arr(
    rec([[same("k"), NUL_STRING]]),
    { t: "dup" },
    rec([[same("k"), str("plain text")]]),
    { t: "dup" },
    rec([
      [same("k"), NUL_STRING],
      [same("inner"), arr(str("plain text"))],
    ]),
    { t: "dup" }
  ),
  // Non-plain objects and odd leaves next to a change.
  rec([
    [same("date"), { t: "nonplain", v: 0, s: same("") }],
    [same("bytes"), { t: "nonplain", v: 1, s: same("") }],
    [same("holder"), { t: "nonplain", v: 2, s: same("secret\u0000") }],
    [same("map"), { t: "nonplain", v: 3, s: same("secret\u0000") }],
    [same("nan"), { t: "leaf", v: 2 }],
    [same("u"), { t: "leaf", v: 7 }],
    [same("f"), { t: "leaf", v: 10 }],
    [same("k"), NUL_STRING],
  ]),
  arr(...range(0, LEAF_COUNT - 1).map((v): Plan => ({ t: "leaf", v })), NUL_STRING),
  // A clean container of leaves after a changed one, and a change only in a later key.
  arr(
    rec([[same("n"), { t: "leaf", v: 2 }]]),
    NUL_STRING,
    rec([
      [same("a"), str("x")],
      [same("b\u0000"), str("y")],
    ])
  ),
  // A media record with clean data over 12,000 characters, and one with a NUL in its filename.
  rec([
    [
      same("part"),
      rec([
        [same("type"), str("media")],
        [same("mediaType"), str("image/png")],
        [same("data"), str(B64.repeat(1_000))],
        [same("filename"), str("icon.png")],
      ]),
    ],
    [
      same("pdf"),
      rec([
        [same("type"), str("media")],
        [same("mediaType"), str("application/pdf")],
        [same("data"), str("JVBERi0=")],
      ]),
    ],
  ]),
  arr(
    rec([
      [same("type"), str("media")],
      [same("mediaType"), str("image/jpeg")],
      [same("data"), str("AQID")],
      [same("filename"), str("a\u0000")],
    ])
  ),
  // Clean data and a NUL at 9 containers: no depth cap.
  [0, 1, 2, 3, 4, 5, 6, 7, 8].reduce<Plan>((inner) => rec([[same("k"), inner]]), str("plain text")),
  [0, 1, 2, 3, 4, 5, 6, 7, 8].reduce<Plan>((inner) => arr(inner), NUL_STRING),
  // A top-level leaf and a top-level non-plain object pass as they are.
  { t: "leaf", v: 9 },
  { t: "nonplain", v: 2, s: same("\u0000") },
];

/** Cycles, clean and next to a change. */
export const CYCLE_EXAMPLES: readonly Plan[] = [
  arr(
    rec([
      [same("self"), { t: "cycle", up: 1 }],
      [same("k"), str("plain text")],
    ]),
    rec([[same("up"), { t: "cycle", up: 2 }]])
  ),
  rec([
    [same("self"), { t: "cycle", up: 1 }],
    [same("k"), NUL_STRING],
  ]),
];
