// Property tests (tear pbt under bun test) for the @mention scan the backend and the composer share.
// Authority: atMentions.ts extractAtMentions and findAtMentionAtCursor JSDoc ("A mention starts at
// an '@' with no name character ... before it, looking past Markdown emphasis, outside code spans,
// fences and URLs", "It runs to whitespace or to the next mention's '@', then drops trailing
// punctuation", "ignores tokens that already have a \"#\" fragment"); parseRange and
// AtMention.rangeError; decisions by Thomas Kosiewski, 2026-12-06: AM6 (strip trailing Unicode
// punctuation and Markdown emphasis; a mention may follow punctuation glued to another) and AM7
// (skip code spans, fences and URLs). The model knows each mention because it built the message.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { extractAtMentions, findAtMentionAtCursor } from "./atMentions";

const SEED = 1;

// A path segment: a body, then a last character no mention strips, so the typed path is the
// token's path. A later segment may start with `@` (`src/@types`): it follows `/`, a name
// character, so it starts no mention. A lone `~` ends a backup file's name and stays.
const SEGMENT_CHARS = [..."abcdepqrstxyzAZ019._-éü文"];
const SEGMENT_ENDS = [..."abcdepqrstzAZ09éü文-~"];
const segmentGen = gen
  .tuple(
    gen.stringOf(gen.constantFrom(...SEGMENT_CHARS), { maxLength: 5 }),
    gen.constantFrom(...SEGMENT_ENDS),
    gen.bool(),
    gen.bool()
  )
  .map(([body, end, at, dot]) => ({ body, end, at, dot }));
interface Segment {
  body: string;
  end: string;
  at: boolean;
  dot: boolean;
}
const pathGen = gen.array(segmentGen, { minLength: 1, maxLength: 3 });
const pathText = (segments: readonly Segment[]): string =>
  segments
    .map((s, index) => `${s.at && index > 0 ? "@" : ""}${s.dot ? "." : ""}${s.body}${s.end}`)
    .join("/");

/** A valid range fragment: `#L<s>-<e>`, `#L<s>` or `#L<s>-L<e>`, either case of `L`. */
const rangeGen = gen
  .tuple(gen.int(0, 2), gen.int(1, 40), gen.int(0, 30), gen.bool())
  .map(([form, start, span, lower]) => {
    const l = lower ? "l" : "L";
    const end = form === 1 ? start : start + span;
    const text = [`#${l}${start}-${end}`, `#${l}${start}`, `#${l}${start}-${l}${end}`][form];
    return { text, startLine: start, endLine: end };
  });

// Left contexts sit between whitespace and the `@`; right contexts follow the path and are
// stripped: ASCII and Unicode punctuation, a zero-width space and Markdown emphasis.
const LEFTS = [
  "",
  "(",
  "[",
  "{",
  "<",
  '"',
  "'",
  "\u201C",
  "\u00AB",
  "**",
  "*",
  "_",
  "~~",
  ":",
  "#",
];
const RIGHTS = [
  ...["", ")", "]", "}", ">", ",", ".", ";", ":", "!", "?", '"', "'", ").", "),"],
  ...["\u2026", "\u3002", "\uFF0C", "\u00BB", "\u201D", "\u200B"],
  // Punctuation outside the BMP (a surrogate pair), with and without ASCII after it.
  ...["\u{10100}", "\u{16FE2})"],
  ...["**", "*", "_", "~~", ")**"],
];
// Text that holds no mention: prose, emails, code spans, fences, URLs, and bare `@` signs.
const OTHERS = [
  ...["see", "and the", "x=1", "a/b", "50%"],
  ...[
    "foo@bar.com",
    "jos\u00E9@example.com",
    "\u7528\u6237@example.com",
    "first.last-@example.com",
  ],
  ...["a+b@x.io", "x_y@z.dev", "kim_@example.com", "user@host:repo.git", "1@2"],
  ...[
    "`@property`",
    "``x @y z``",
    "\n```ts\n@Component({})\nconst a = 1;\n```\n",
    "\n~~~\n@Input() x\n~~~\n",
  ],
  ...[
    "https://medium.com/@me/post-1",
    "https://x.com/?q=@foo",
    "http://user@host/p",
    "git+ssh://git@github.com/a.git",
  ],
  ...["@", "@,", "@.", "(@)", "@!?"],
];
const BARE = new Set(["@", "@,", "@.", "(@)", "@!?"]);
const SEPARATORS = [" ", "\n", "\t", "  "];

type Part =
  | {
      kind: "mention";
      left: string;
      path: Segment[];
      range: { text: string; startLine: number; endLine: number } | null;
      right: string;
    }
  | { kind: "joined"; join: number; first: Segment[]; second: Segment[] }
  | { kind: "other"; text: string };
const partGen = gen.frequency<Part>([
  [
    4,
    gen
      .tuple(
        gen.constantFrom(...LEFTS),
        pathGen,
        gen.option(rangeGen, { nil: null }),
        gen.constantFrom(...RIGHTS)
      )
      .map(([left, path, range, right]): Part => ({ kind: "mention", left, path, range, right })),
  ],
  [
    1,
    gen
      .tuple(gen.int(0, 4), pathGen, pathGen)
      .map(([join, first, second]): Part => ({ kind: "joined", join, first, second })),
  ],
  [3, gen.constantFrom(...OTHERS).map((text): Part => ({ kind: "other", text }))],
]);

interface Expected {
  at: number;
  rawEnd: number;
  token: string;
  path: string;
  range?: { startLine: number; endLine: number };
}
/** The message and the mentions it holds, from how it was built. */
function build(parts: readonly Part[], separators: readonly number[]) {
  let text = "";
  const mentions: Expected[] = [];
  const bare: Array<{ at: number; end: number }> = [];
  const push = (
    at: number,
    token: string,
    rawEnd: number,
    range?: { text: string; startLine: number; endLine: number } | null
  ) =>
    mentions.push({
      at,
      rawEnd,
      token,
      path: range ? token.slice(0, token.length - range.text.length) : token,
      ...(range ? { range: { startLine: range.startLine, endLine: range.endLine } } : {}),
    });
  parts.forEach((part, index) => {
    if (index > 0) text += SEPARATORS[separators[index - 1] % SEPARATORS.length];
    const offset = text.length;
    if (part.kind === "mention") {
      const token = pathText(part.path) + (part.range?.text ?? "");
      // A `~` after a path ending in `~` would join its strikethrough run.
      const right = part.right.startsWith("~") && token.endsWith("~") ? "" : part.right;
      text += `${part.left}@${token}${right}`;
      push(offset + part.left.length, token, text.length, part.range);
    } else if (part.kind === "joined") {
      // A second mention glued by punctuation: its `@` follows no name character (AM6).
      const first = pathText(part.first);
      const second = pathText(part.second);
      const joined = [
        `@${first},@${second}`,
        `@${first};@${second}`,
        `@${first}),(@${second}`,
        `@@${second}`,
        `foo@bar.com,@${second}`,
      ][part.join];
      const firstEnd = [first.length + 2, first.length + 2, first.length + 4][part.join];
      text += joined;
      if (firstEnd !== undefined) push(offset, first, offset + firstEnd);
      else if (part.join === 3) bare.push({ at: offset, end: offset + 1 });
      push(text.length - second.length - 1, second, text.length);
    } else {
      if (BARE.has(part.text))
        bare.push({ at: offset + part.text.indexOf("@"), end: offset + part.text.length });
      text += part.text;
    }
  });
  return { text, mentions, bare };
}

const p = (body: string, end = "s"): Segment[] => [{ body, end, at: false, dot: false }];
const typesPath: Segment[] = [
  { body: "sr", end: "c", at: false, dot: false },
  { body: "type", end: "s", at: true, dot: false },
  { body: "x.d.t", end: "s", at: false, dot: false },
];
const mention = (
  left: string,
  right: string,
  path = p("a.t"),
  range: { text: string; startLine: number; endLine: number } | null = null
): Part => ({
  kind: "mention",
  left,
  path,
  range,
  right,
});

propTest(
  "the scan finds exactly the typed mentions, and the composer names the one at the cursor",
  { seed: SEED, maxRuns: 200 },
  property(
    gen.array(partGen, { minLength: 1, maxLength: 7 }),
    gen.array(gen.int(0, 3), { minLength: 7, maxLength: 7 }),
    (parts, separators, cx) => {
      const { text, mentions, bare } = build(parts, separators);
      cx.collect(mentions.length === 0 ? "no mention" : "mentions");
      expect(extractAtMentions(text), "typed-mentions-found").toEqual(
        mentions.map(({ token, path, range }) => (range ? { token, path, range } : { token, path }))
      );
      for (let cursor = 0; cursor <= text.length; cursor++) {
        // After a bare `@` the composer opens suggestions with an empty query, which no law judges.
        if (bare.some((span) => cursor > span.at && cursor <= span.end)) continue;
        const at = mentions.find((each) => cursor > each.at && cursor <= each.rawEnd);
        expect(findAtMentionAtCursor(text, cursor), `composer-at-${cursor}`).toEqual(
          at === undefined || at.token.includes("#")
            ? null
            : { startIndex: at.at, endIndex: at.at + 1 + at.token.length, query: at.path }
        );
      }
    }
  )
    // Markdown emphasis around mentions, Unicode punctuation after them, a scoped package path.
    .example([
      [mention("**", "**"), mention("_", "_"), mention("~~", "~~"), mention("(", ")**")],
      [0, 1, 2, 0, 0, 0, 0],
    ])
    .example([
      [
        mention("", "\u2026"),
        mention("\u00AB", "\u3002"),
        mention("", "\u200B"),
        mention("", "\u{10100}"),
        mention("(", "\u{16FE2})"),
      ],
      [0, 0, 0, 0, 0, 0, 0],
    ])
    .example([
      [
        { kind: "joined", join: 0, first: p("a.t"), second: typesPath },
        { kind: "joined", join: 3, first: p("a.t"), second: p("b.t") },
        { kind: "joined", join: 4, first: p("a.t"), second: typesPath },
      ],
      [0, 0, 0, 0, 0, 0, 0],
    ])
    .example([
      [
        mention("", "", typesPath),
        { kind: "other", text: "`@property`" },
        { kind: "other", text: "``x @y z``" },
        { kind: "other", text: "\n```ts\n@Component({})\nconst a = 1;\n```\n" },
      ],
      [0, 0, 0, 0, 0, 0, 0],
    ])
    .example([
      [
        { kind: "other", text: "https://medium.com/@me/post-1" },
        mention("", ""),
        { kind: "other", text: "https://x.com/?q=@foo" },
        { kind: "other", text: "jos\u00E9@example.com" },
        { kind: "other", text: "\u7528\u6237@example.com" },
      ],
      [0, 0, 0, 0, 0, 0, 0],
    ])
    .example([
      [
        mention("", "", p("a.t"), { text: "#L10", startLine: 10, endLine: 10 }),
        mention("(", ")", p("a.t"), { text: "#l10-l20", startLine: 10, endLine: 20 }),
      ],
      [0, 0, 0, 0, 0, 0, 0],
    ])
);

const HUGE = "9".repeat(400);
const HUGER = `1${"0".repeat(400)}`;
// Fragments, and the lines each names ("bad": no range, a rangeError instead). L<s>-<e>, L<s> and
// L<s>-L<e> with 1 <= s <= e, any number of digits; past 2^53 a number reads as floating point.
const FRAGMENTS: ReadonlyArray<{
  text: (s: number, e: number, l: string) => string;
  lines: (s: number, e: number) => { startLine: number; endLine: number } | "bad";
}> = [
  { text: (s, e, l) => `#${l}${s}-${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, _e, l) => `#${l}${s}`, lines: (s) => ({ startLine: s, endLine: s }) },
  { text: (s, e, l) => `#${l}${s}-${l}${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, e, l) => `#${l}00${s}-0${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, _e, l) => `#${l}${s}-${HUGE}`, lines: (s) => ({ startLine: s, endLine: Infinity }) },
  {
    text: (_s, _e, l) => `#${l}${HUGE}`,
    lines: () => ({ startLine: Infinity, endLine: Infinity }),
  },
  { text: (s, e, l) => `#${l}${e + 1}-${s}`, lines: () => "bad" },
  { text: (s, _e, l) => `#${l}0-${s}`, lines: () => "bad" },
  { text: (_s, _e, l) => `#${l}0`, lines: () => "bad" },
  { text: (_s, _e, l) => `#${l}${HUGER}-${HUGE}`, lines: () => "bad" },
  { text: () => "#anchor", lines: () => "bad" },
  { text: (_s, _e, l) => `#${l}`, lines: () => "bad" },
  { text: (s, _e, l) => `#${l}-${s}`, lines: () => "bad" },
  { text: (s, _e, l) => `#${l}${s}-`, lines: () => "bad" },
  { text: (s, e, l) => `#${l}${s}-${e}#x`, lines: () => "bad" },
  { text: (s, e, l) => `#${l}${s}:${e}`, lines: () => "bad" },
  { text: (s, e) => `#${s}-${e}`, lines: () => "bad" },
  { text: (s, e, l) => `#${l}+${s}-${e}`, lines: () => "bad" },
  { text: (s, e, l) => `#${l}${s}--${e}`, lines: () => "bad" },
];

propTest(
  "a fragment is a range exactly when it reads L<s>, L<s>-<e> or L<s>-L<e> with 1 <= s <= e",
  { seed: SEED },
  property(
    gen.int(0, FRAGMENTS.length - 1),
    gen.int(1, 700),
    gen.int(0, 700),
    gen.bool(),
    (form, start, span, lower) => {
      const fragment = FRAGMENTS[form];
      const token = `src/a.ts${fragment.text(start, start + span, lower ? "l" : "L")}`;
      const lines = fragment.lines(start, start + span);
      const [found] = extractAtMentions(`see @${token} now`);
      expect(found.token, "fragment-token").toBe(token);
      expect(found.path, "fragment-path").toBe("src/a.ts");
      if (lines === "bad") {
        expect(found.range, "bad-fragment-no-range").toBeUndefined();
        expect(
          typeof found.rangeError === "string" && found.rangeError !== "",
          "bad-fragment-range-error"
        ).toBe(true);
      } else {
        expect(found.range, "range-lines").toEqual(lines);
        expect(found.rangeError, "range-no-error").toBeUndefined();
      }
    }
  )
);
