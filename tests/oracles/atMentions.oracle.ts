/**
 * This oracle owns the promise of `@path` mentions: the mentions Xum finds in a user's message are
 * the ones the user typed, the composer completes the same ones, and each one injects the file's
 * own lines from inside the workspace, within the stated budgets, with a note where something is
 * left out. It owns `src/common/utils/atMentions.ts` and `src/node/services/fileAtMentions.ts`.
 *
 * ```ts
 * extractAtMentions("see (@src/a.ts#L2-4), and foo@bar.com")
 *   // → [{ token: "src/a.ts#L2-4", path: "src/a.ts", range: { startLine: 2, endLine: 4 } }]
 * findAtMentionAtCursor("see @src/fo", 11) // → { startIndex: 4, endIndex: 11, query: "src/fo" }
 * await materializeFileAtMentions("see @src/a.ts#L2-4", { runtime, workspacePath })
 *   // → one block: <mux-file path="src/a.ts" range="L2-L4"> with lines 2 to 4 in a ```ts fence
 * await materializeFileAtMentions("see @link.md", ...) // → [] when link.md points outside the workspace
 * await materializeFileAtMentions("see @big.log", ...) // → a note: the file is over 1 MB
 * ```
 *
 * `@a.ts,@b.ts` names two files, and `@src/@types/x.d.ts` names one, so where does a mention end?
 * At whitespace, or at an `@` that starts a mention: an `@` with no name character before it
 * (a letter, digit, `.`, `+`, `-`, `/` or `\`, looking past Markdown emphasis), outside code and
 * URLs. So `foo@bar.com`, `josé@example.com` and `https://x.com/@me` hold no mention.
 *
 * Three parts make the behavior. The scan finds the mentions and their tokens (trailing ASCII and
 * Unicode punctuation and Markdown emphasis stripped), and the composer reads the same scan. The
 * resolver takes a mention's path to a file: the spelled path must stay under the workspace root,
 * and so must its real path once links are followed, and only a regular file is read, at most 1 MB
 * of it unless the mention names lines. The budget cuts each block to the lines that fit: 500
 * lines, 4,096 bytes a line (whole characters), 32 KB a block, 64 KB a message, 10 mentions read.
 *
 * For every message of typed mentions among prose, emails, code and URLs, `extractAtMentions`
 * returns exactly those mentions, in order ("typed mentions are found"). A `#` fragment is a range
 * exactly when it reads `L<s>`, `L<s>-<e>` or `L<s>-L<e>` with 1 ≤ s ≤ e, and a bad one injects
 * nothing ("range fragments"). At every cursor in a mention, `findAtMentionAtCursor` names that
 * mention, and completing it gives a message with the new path in its place ("the composer agrees
 * with the backend"). Every path `materializeFileAtMentions` stats or reads lies under the root
 * with links followed ("reads stay inside the workspace"). A FIFO, a device or a directory
 * injects nothing and the call always finishes ("regular files only, and every call finishes").
 * Each block shows the file's own lines with a truthful label and note ("the block tells the
 * truth"), within the budgets and caps above, cut to fit rather than dropped ("budgets and caps").
 * Nothing throws, and the same input gives the same answer ("no throw, same answer twice"). A
 * file that holds NUL injects nothing ("binary files inject nothing"). A block from a file read
 * whole hands the file-change tracker that read's content and modification time ("the recorded
 * state is the read's"). Every read has ended, failed or been cancelled when the call settles
 * ("every read is closed"), and on the host-local runtime no command runs ("host-local expansion
 * runs no command"). Both scans of a message up to 1 MB finish within 2 s ("the scan finishes in
 * bounded time").
 *
 * Two grammars feed the laws. Message histories are lists of parts (a mention with a left and a
 * right context, joined mentions, prose, emails, code spans, fences, URLs, a bare `@`), and the
 * model knows each mention's text and position because it built the message. Workspace histories
 * add a tree (text files with generated lines, a file over 1 MB, FIFOs with and without a writer,
 * directories, links in and out of the root, to `/dev/zero` and dangling) and a local or SSH
 * runtime. The model resolves every path through its own tree, never through `fs.realpath`, and
 * predicts each block byte for byte. The driver builds the tree in a temp folder, records every
 * path production stats or reads and where each read stands when the call settles, bounds each
 * read at 4 MB, counts the commands production runs through the runtime's exec (on the local
 * runtime a stand-in that starts no process), and gives each call a deadline: a FIFO with no
 * writer would park its read forever, and nothing else can see that.
 *
 * Limits: a mention's path holds no whitespace and no `#`, and a path ending in a stripped
 * character, a `'s` or a `:10` suffix keeps it. A bare `@` gives the composer an empty query,
 * which no law judges. A file that holds invalid UTF-8 is not generated. A link points to a
 * root entry, outside or nowhere, never to another link, and `outside/back` links back to the
 * root. The SSH runtime is a stand-in with SSHRuntime's prototype that runs its commands with
 * `sh` on this host, under remote paths the host cannot resolve. The oracle runs under Node, as
 * every shipped runtime does; Bun 1.4.3's fs.realpath treats `\` as a separator on Linux, so
 * under Bun the containment check can judge a different file than the read opens (#8270).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Verdict } from "@tanstack/oracles";
import {
  applyComposerSuggestion,
  detectActiveComposerToken,
} from "@/browser/features/ChatInput/useComposerSuggestions";
import { extractAtMentions, findAtMentionAtCursor } from "@/common/utils/atMentions";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import type { ExecStream, Runtime } from "@/node/runtime/Runtime";
import { SSHRuntime } from "@/node/runtime/SSHRuntime";
import {
  materializeFileAtMentions,
  type MaterializedFileMention,
} from "@/node/services/fileAtMentions";

// ---------------------------------------------------------------------------------------------
// Authorities
// ---------------------------------------------------------------------------------------------

const PLAN = 'The feature plan of commit b9635075d ("Syntax + semantics (spec)")';
const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DELEGATED_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
// The expansion this oracle's PR rewrote: fileAtMentions.ts at commit 88996b40d.
const BASE = "fileAtMentions.ts at 88996b40d (the expansion before this rewrite)";

// The budgets the laws state (fileAtMentions.ts MAX_MENTION_FILES, MAX_TOTAL_BYTES,
// MAX_BYTES_PER_FILE, MAX_LINES_PER_FILE, MAX_LINE_BYTES; fileCommon.ts MAX_FILE_SIZE).
const MAX_MENTIONS = 10;
const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_BLOCK_CONTENT_BYTES = 32 * 1024;
const MAX_BLOCK_LINES = 500;
const MAX_LINE_BYTES = 4096;
const MAX_WHOLE_FILE_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Shared driver records
// ---------------------------------------------------------------------------------------------

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

type Observations = readonly { checkpoint: string; value: unknown }[];
const observed = (observations: Observations, checkpoint: string): unknown =>
  observations.find((observation) => observation.checkpoint === checkpoint)?.value;

/** A call that threw breaks "no throw" before any other law can judge its result. */
function returnedOrThrew<T>(
  observations: Observations,
  checkpoint: string,
  law: string
): { value: T } | { verdict: Verdict } {
  const outcome = observed(observations, checkpoint) as Outcome<T> | undefined;
  if (outcome === undefined)
    return { verdict: violation(checkpoint, "the driver recorded no result", law) };
  if ("threw" in outcome)
    return {
      verdict: violation(
        checkpoint,
        `the call threw ${outcome.threw}`,
        "no throw, same answer twice"
      ),
    };
  return { value: outcome.returned };
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");
// A file's content as its digest, so a trace holds no copy of a 1 MB file.
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

// ---------------------------------------------------------------------------------------------
// Message grammar: "typed mentions are found" and "the composer agrees with the backend"
// ---------------------------------------------------------------------------------------------

// A path segment: its body, then a last character that no mention strips, so the typed path is
// the token's path. A later segment may start with `@` (`src/@types`), which follows `/`, a name
// character, so it starts no mention of its own. A lone `~` ends a backup file's name
// (`notes.md~`) and stays; a right context of `~` after it would make a strikethrough run.
const SEGMENT_CHARS = "abcdepqrstxyzAZ019._-éü文".split("");
const SEGMENT_ENDS = "abcdepqrstzAZ09éü文-~".split("");
interface SegmentSpec {
  body: string;
  end: string;
  at: boolean;
  dot: boolean;
}
const segmentSpec: fc.Arbitrary<SegmentSpec> = fc.record({
  body: fc.string({ unit: fc.constantFrom(...SEGMENT_CHARS), maxLength: 5 }),
  end: fc.constantFrom(...SEGMENT_ENDS),
  at: fc.boolean(),
  dot: fc.boolean(),
});
const pathSpec = fc.array(segmentSpec, { minLength: 1, maxLength: 3 });
const pathText = (segments: readonly SegmentSpec[]): string =>
  segments
    .map(
      (segment, index) =>
        `${segment.at && index > 0 ? "@" : ""}${segment.dot ? "." : ""}${segment.body}${segment.end}`
    )
    .join("/");

/** A valid range fragment: `#L<s>-<e>`, `#L<s>` or `#L<s>-L<e>`, either case of `L`. */
interface RangeSpec {
  form: number;
  start: number;
  span: number;
  lower: boolean;
}
const rangeSpec: fc.Arbitrary<RangeSpec> = fc.record({
  form: fc.nat({ max: 2 }),
  start: fc.integer({ min: 1, max: 40 }),
  span: fc.nat({ max: 30 }),
  lower: fc.boolean(),
});
function rangeText(spec: RangeSpec): { text: string; startLine: number; endLine: number } {
  const l = spec.lower ? "l" : "L";
  const end = spec.form === 1 ? spec.start : spec.start + spec.span;
  const text = [`#${l}${spec.start}-${end}`, `#${l}${spec.start}`, `#${l}${spec.start}-${l}${end}`][
    spec.form
  ];
  return { text, startLine: spec.start, endLine: end };
}

// Left contexts sit between whitespace and the `@`; right contexts follow the path and are
// stripped from the token: ASCII punctuation, Unicode punctuation, a zero-width space and
// Markdown emphasis. Decision AM6: strip trailing Unicode punctuation and Markdown emphasis.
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
  "",
  ")",
  "]",
  "}",
  ">",
  ",",
  ".",
  ";",
  ":",
  "!",
  "?",
  '"',
  "'",
  ").",
  "),",
  "\u2026",
  "\u3002",
  "\uFF0C",
  "\u00BB",
  "\u201D",
  "\u200B",
  // Punctuation outside the BMP (a surrogate pair), with and without ASCII after it.
  "\u{10100}",
  "\u{16FE2})",
  "**",
  "*",
  "_",
  "~~",
  ")**",
];
// Joined forms put a second mention right after the first, glued by punctuation: the second `@`
// follows a character that is not a name character, so it starts a mention (decision AM6). Where
// the first is a mention too, `firstEnd` is the offset of the second `@`, where its token ends.
const JOINS: readonly ((first: string, second: string) => { text: string; firstEnd?: number })[] = [
  (first, second) => ({ text: `@${first},@${second}`, firstEnd: first.length + 2 }),
  (first, second) => ({ text: `@${first};@${second}`, firstEnd: first.length + 2 }),
  (first, second) => ({ text: `@${first}),(@${second}`, firstEnd: first.length + 4 }),
  (_first, second) => ({ text: `@@${second}` }),
  (_first, second) => ({ text: `foo@bar.com,@${second}` }),
];
// Text that holds no mention: prose, emails (ASCII and not), code spans, fences, URLs, and a bare
// `@` with nothing or only punctuation after it. Decision AM7: skip code spans, fences and URLs.
const OTHERS = [
  "see",
  "and the",
  "x=1",
  "a/b",
  "50%",
  "foo@bar.com",
  "jos\u00E9@example.com",
  "\u7528\u6237@example.com",
  "first.last-@example.com",
  "a+b@x.io",
  "x_y@z.dev",
  "kim_@example.com",
  "user@host:repo.git",
  "1@2",
  "`@property`",
  "``x @y z``",
  "\n```ts\n@Component({})\nconst a = 1;\n```\n",
  "\n~~~\n@Input() x\n~~~\n",
  "https://medium.com/@me/post-1",
  "https://x.com/?q=@foo",
  "http://user@host/p",
  "git+ssh://git@github.com/a.git",
  "@",
  "@,",
  "@.",
  "(@)",
  "@!?",
];
const BARE = new Set(["@", "@,", "@.", "(@)", "@!?"]);
const SEPARATORS = [" ", "\n", "\t", "  "];

type MessagePart =
  | {
      kind: "mention";
      left: number;
      path: SegmentSpec[];
      range: RangeSpec | null;
      right: number;
    }
  | { kind: "joined"; join: number; first: SegmentSpec[]; second: SegmentSpec[] }
  | { kind: "other"; which: number };

const messagePart: fc.Arbitrary<MessagePart> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("mention" as const),
      left: fc.nat({ max: LEFTS.length - 1 }),
      path: pathSpec,
      range: fc.option(rangeSpec, { freq: 3 }),
      right: fc.nat({ max: RIGHTS.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("joined" as const),
      join: fc.nat({ max: JOINS.length - 1 }),
      first: pathSpec,
      second: pathSpec,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("other" as const),
      which: fc.nat({ max: OTHERS.length - 1 }),
    }),
  }
);

interface MessageHistory {
  parts: MessagePart[];
  separators: number[];
  /** Which mention without a fragment the composer completes, and where in it the cursor sits. */
  complete: number;
  cursor: number;
  suggestion: SegmentSpec[];
}
const messageHistory: fc.Arbitrary<MessageHistory> = fc.record({
  parts: fc.array(messagePart, { minLength: 1, maxLength: 7 }),
  separators: fc.array(fc.nat({ max: SEPARATORS.length - 1 }), { minLength: 7, maxLength: 7 }),
  complete: fc.nat({ max: 20 }),
  cursor: fc.nat({ max: 40 }),
  suggestion: pathSpec,
});

/** One mention the model expects: where its `@` is, where its token ends, and what it reads. */
interface ExpectedMention {
  at: number;
  rawEnd: number;
  token: string;
  path: string;
  range?: { startLine: number; endLine: number };
}
interface MessagePlan {
  text: string;
  mentions: ExpectedMention[];
  /** The spans of bare `@` signs: the composer's answer in one is not judged (a limit). */
  bare: { at: number; end: number }[];
  /** The part kinds and contexts, for reach, and the right context each mention part got. */
  parts: MessagePart[];
  rights: string[];
  completion: { mention: ExpectedMention; cursor: number; suggestion: string } | null;
}

function resolveMessage(history: MessageHistory): MessagePlan {
  let text = "";
  const mentions: ExpectedMention[] = [];
  const bare: { at: number; end: number }[] = [];
  const rights: string[] = [];
  const suggestion = pathText(history.suggestion);
  const pushMention = (at: number, token: string, rawEnd: number, range?: RangeSpec | null) => {
    const parsed = range ? rangeText(range) : null;
    const pathOf = parsed ? token.slice(0, token.length - parsed.text.length) : token;
    mentions.push({
      at,
      rawEnd,
      token,
      path: pathOf,
      ...(parsed ? { range: { startLine: parsed.startLine, endLine: parsed.endLine } } : {}),
    });
  };
  history.parts.forEach((part, index) => {
    if (index > 0) text += SEPARATORS[history.separators[index - 1]];
    const offset = text.length;
    if (part.kind === "mention") {
      const fragment = part.range ? rangeText(part.range).text : "";
      const token = pathText(part.path) + fragment;
      const at = offset + LEFTS[part.left].length;
      // A `~` after a path (or the suggestion that replaces it) ending in `~` would join its run.
      const right =
        RIGHTS[part.right].startsWith("~") && (token.endsWith("~") || suggestion.endsWith("~"))
          ? ""
          : RIGHTS[part.right];
      rights[index] = right;
      text += `${LEFTS[part.left]}@${token}${right}`;
      pushMention(at, token, text.length, part.range);
    } else if (part.kind === "joined") {
      const first = pathText(part.first);
      const second = pathText(part.second);
      const joined = JOINS[part.join](first, second);
      text += joined.text;
      const secondAt = text.length - second.length - 1;
      if (joined.firstEnd !== undefined) pushMention(offset, first, offset + joined.firstEnd);
      else if (joined.text.startsWith("@@")) bare.push({ at: offset, end: offset + 1 });
      pushMention(secondAt, second, text.length);
    } else {
      const other = OTHERS[part.which];
      const at = other.indexOf("@");
      if (BARE.has(other)) bare.push({ at: offset + at, end: offset + other.length });
      text += other;
    }
  });
  const plain = mentions.filter((mention) => mention.range === undefined);
  const chosen = plain.length > 0 ? plain[history.complete % plain.length] : undefined;
  return {
    text,
    mentions,
    bare,
    parts: history.parts,
    rights,
    completion: chosen
      ? {
          mention: chosen,
          cursor: chosen.at + 1 + (history.cursor % (chosen.rawEnd - chosen.at)),
          suggestion,
        }
      : null,
  };
}

/** What extractAtMentions owes for the message: the typed mentions, in order. */
const typedMentions = (plan: MessagePlan) =>
  plan.mentions.map((mention) => ({
    token: mention.token,
    path: mention.path,
    ...(mention.range ? { range: mention.range } : {}),
  }));

const messageWith = (generated: MessageHistory, ...parts: MessagePart[]): MessageHistory => ({
  ...generated,
  parts: [...parts, ...generated.parts].slice(0, 7),
});
const plainPath: SegmentSpec[] = [
  { body: "sr", end: "c", at: false, dot: false },
  { body: "a.t", end: "s", at: false, dot: false },
];
const typesPath: SegmentSpec[] = [
  { body: "sr", end: "c", at: false, dot: false },
  { body: "type", end: "s", at: true, dot: false },
  { body: "x.d.t", end: "s", at: false, dot: false },
];
const mentionPart = (
  left: string,
  right: string,
  segments: SegmentSpec[] = plainPath,
  range: RangeSpec | null = null
): MessagePart => ({
  kind: "mention",
  left: LEFTS.indexOf(left),
  path: segments,
  range,
  right: RIGHTS.indexOf(right),
});
const otherPart = (text: string): MessagePart => ({ kind: "other", which: OTHERS.indexOf(text) });

const MESSAGE_STATES = [
  "mention in Markdown emphasis",
  "mention before Unicode punctuation",
  "mention before punctuation outside the BMP",
  "joined mentions",
  "an @ after a slash in a path",
  "an @ in code",
  "an @ in a URL",
  "an @ in a non-ASCII email",
  "a single-line or L-to-L range",
];
function messageReach(plan: MessagePlan): string[] {
  const reached = new Set<string>();
  for (const [index, part] of plan.parts.entries()) {
    if (part.kind === "joined") reached.add("joined mentions");
    if (part.kind === "other") {
      const other = OTHERS[part.which];
      if (other.includes("`") || other.includes("~~~")) reached.add("an @ in code");
      if (other.includes("://")) reached.add("an @ in a URL");
      if (/[^\p{ASCII}]@/u.test(other)) reached.add("an @ in a non-ASCII email");
    }
    if (part.kind !== "mention") continue;
    if (["**", "*", "_", "~~"].includes(LEFTS[part.left]) || /[*_~]/.test(plan.rights[index]))
      reached.add("mention in Markdown emphasis");
    if (/[^\p{ASCII}]/u.test(plan.rights[index])) reached.add("mention before Unicode punctuation");
    if (/[\u{10000}-\u{10FFFF}]/u.test(plan.rights[index]))
      reached.add("mention before punctuation outside the BMP");
    if (part.path.slice(1).some((segment) => segment.at))
      reached.add("an @ after a slash in a path");
    if (part.range && part.range.form !== 0) reached.add("a single-line or L-to-L range");
  }
  return [...reached];
}
const MESSAGE_CONSTRUCTED = [
  {
    name: "a mention in bold, one in italics and one struck through",
    enters: ["mention in Markdown emphasis"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        mentionPart("**", "**"),
        mentionPart("_", "_"),
        mentionPart("~~", "~~")
      ),
  },
  {
    name: "mentions before an ellipsis, an ideographic full stop and a zero-width space",
    enters: ["mention before Unicode punctuation"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        mentionPart("", "\u2026"),
        mentionPart("\u00AB", "\u3002"),
        mentionPart("", "\u200B")
      ),
  },
  {
    name: "mentions before an Aegean word separator and an Old Chinese hook mark with a bracket",
    enters: ["mention before Unicode punctuation", "mention before punctuation outside the BMP"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(generated, mentionPart("", "\u{10100}"), mentionPart("(", "\u{16FE2})")),
  },
  {
    name: "mentions joined by a comma, a doubled @ and an email",
    enters: ["joined mentions"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        { kind: "joined", join: 0, first: plainPath, second: typesPath },
        { kind: "joined", join: 3, first: plainPath, second: plainPath },
        { kind: "joined", join: 4, first: plainPath, second: typesPath }
      ),
  },
  {
    name: "a scoped package path",
    enters: ["an @ after a slash in a path"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(generated, mentionPart("", "", typesPath)),
  },
  {
    name: "an @ in a code span, a double code span and a fence",
    enters: ["an @ in code"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        otherPart("`@property`"),
        mentionPart("", ""),
        otherPart("``x @y z``"),
        otherPart("\n```ts\n@Component({})\nconst a = 1;\n```\n")
      ),
  },
  {
    name: "an @ in a URL path and a URL query",
    enters: ["an @ in a URL"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        otherPart("https://medium.com/@me/post-1"),
        otherPart("https://x.com/?q=@foo")
      ),
  },
  {
    name: "non-ASCII emails",
    enters: ["an @ in a non-ASCII email"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        otherPart("jos\u00E9@example.com"),
        otherPart("\u7528\u6237@example.com"),
        otherPart("first.last-@example.com")
      ),
  },
  {
    name: "a single-line range and an L-to-L range",
    enters: ["a single-line or L-to-L range"],
    build: (generated: MessageHistory): MessageHistory =>
      messageWith(
        generated,
        mentionPart("", "", plainPath, { form: 1, start: 10, span: 0, lower: false }),
        mentionPart("(", ")", plainPath, { form: 2, start: 10, span: 10, lower: true })
      ),
  },
];

oracleProperty({
  id: "at-mentions-typed-mentions-found",
  owns: ["src/common/utils/atMentions.ts#extractAtMentions"],
  law: {
    statement:
      "For every message built from typed mentions (a path of name characters, where a later segment may start with @, after a left context of an opening bracket, a quote, Markdown emphasis or a colon, before a right context of ASCII or Unicode punctuation, a zero-width space or Markdown emphasis, or joined to a mention or an email by punctuation) among prose, emails (ASCII or not), code spans, fences, URLs and bare @ signs, extractAtMentions returns exactly those mentions, in order. Each has token (the typed text after @ minus its right context), path (the token before its #) and range (from #L<s>-<e>, #L<s> or #L<s>-L<e>). No mention starts at an email's @, in code or in a URL.",
    authority: `atMentions.ts extractAtMentions JSDoc ("A mention starts at '@' and continues until whitespace", "Trailing punctuation ... is ignored", "Avoid matching email addresses"); atMentions.test.ts; ${PLAN}. ${DECISION}, AM6: strip trailing Unicode punctuation and Markdown emphasis, accept #L10 and #L10-L20, split joined mentions. ${DECISION}, AM7: skip code spans, fences and URLs, as $skill references do.`,
    limits:
      "A path holds no whitespace and no #, and does not end in a character the scan strips. A possessive 's or a :10 suffix stays part of the path. Prose holds no backtick outside its code parts.",
  },
  // Every shortcut in the scan keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: messageHistory,
    runs: 200,
    fixedSeeds: [1],
    states: MESSAGE_STATES,
    constructed: MESSAGE_CONSTRUCTED,
  },
  resolve: resolveMessage,
  reached: messageReach,
  model: typedMentions,
  driver: (plan, observe) => {
    observe(
      "extractAtMentions",
      attempt(() => extractAtMentions(plan.text))
    );
  },
  check: (_plan, observations, expected) => {
    const result = returnedOrThrew(observations, "extractAtMentions", "typed mentions are found");
    if ("verdict" in result) return result.verdict;
    return (
      differs(
        "extractAtMentions",
        "typed mentions are found",
        result.value,
        expected,
        "the mentions found are not the ones typed"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "a mention keeps its closing bracket",
      law: "typed mentions are found",
      history: { constructed: "a mention in bold, one in italics and one struck through" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({
          ...observation,
          value: {
            returned: typedMentions(plan).map((mention) => ({
              ...mention,
              token: `${mention.token})`,
            })),
          },
        })),
    },
    {
      name: "an email's domain is a mention",
      law: "typed mentions are found",
      history: { constructed: "non-ASCII emails" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({
          ...observation,
          value: {
            returned: [{ token: "example.com", path: "example.com" }, ...typedMentions(plan)],
          },
        })),
    },
  ],
});

// The composer's answer at a cursor: the mention whose span holds it, or null. A bare `@` is left
// out: there the composer opens suggestions with an empty query, which no law judges.
function composerAt(plan: MessagePlan, cursor: number) {
  const mention = plan.mentions.find((each) => cursor > each.at && cursor <= each.rawEnd);
  if (mention === undefined) return null;
  if (mention.token.includes("#")) return null;
  return {
    startIndex: mention.at,
    endIndex: mention.at + 1 + mention.token.length,
    query: mention.path,
  };
}
const judgedCursor = (plan: MessagePlan, cursor: number): boolean =>
  !plan.bare.some((span) => cursor > span.at && cursor <= span.end);

oracleProperty({
  id: "at-mentions-composer-agrees",
  owns: ["src/common/utils/atMentions.ts#findAtMentionAtCursor"],
  law: {
    statement:
      "For every message of the typed-mention grammar and every cursor in [0, length], findAtMentionAtCursor returns, when the cursor is after a mention's @ and no later than where its token ends (whitespace or the next mention's @), startIndex at that @ and query equal to its path when it has no fragment, and null when it has one; at every other cursor it returns null. text.slice(startIndex, endIndex) is always \"@\" + query. Completing the mention at a cursor with the suggestion @p (detectActiveComposerToken, then applyComposerSuggestion) gives a message whose mentions are the old ones with p in place of the completed one.",
    authority: `atMentions.ts findAtMentionAtCursor JSDoc ("used for interactive autocomplete (file path suggestions)", "ignores tokens that already have a \\"#\\" fragment"); atMentions.test.ts; useComposerSuggestions.test.ts; ${PLAN} ("On selection: replace the partial token with @<relativePath>"). ${DECISION}, AM6: the composer uses the backend's scan.`,
    limits:
      "A cursor after a bare @ (one with nothing but punctuation after it) and no later than its punctuation is not judged: there the composer opens suggestions with an empty query. The suggestion is a path of the grammar.",
  },
  histories: {
    arbitrary: messageHistory,
    runs: 150,
    fixedSeeds: [1],
    states: MESSAGE_STATES,
    constructed: MESSAGE_CONSTRUCTED,
  },
  resolve: resolveMessage,
  reached: messageReach,
  model: (plan) => ({
    cursors: Array.from({ length: plan.text.length + 1 }, (_, cursor) =>
      judgedCursor(plan, cursor) ? composerAt(plan, cursor) : "not judged"
    ),
    completed: plan.completion
      ? plan.mentions.map((mention) =>
          mention === plan.completion?.mention ? plan.completion.suggestion : mention.path
        )
      : null,
  }),
  driver: (plan, observe) => {
    observe(
      "findAtMentionAtCursor",
      attempt(() =>
        Array.from({ length: plan.text.length + 1 }, (_, cursor) =>
          findAtMentionAtCursor(plan.text, cursor)
        )
      )
    );
    const completion = plan.completion;
    if (completion === null) return;
    observe(
      "completion",
      attempt(() => {
        const token = detectActiveComposerToken(plan.text, completion.cursor);
        if (token === null) return null;
        const next = applyComposerSuggestion(plan.text, token, {
          id: "file",
          display: completion.suggestion,
          description: "",
          replacement: `@${completion.suggestion}`,
        });
        return extractAtMentions(next.input).map((mention) => mention.path);
      })
    );
  },
  check: (plan, observations, expected) => {
    const law = "the composer agrees with the backend";
    const cursors = returnedOrThrew<(ReturnType<typeof composerAt> | null)[]>(
      observations,
      "findAtMentionAtCursor",
      law
    );
    if ("verdict" in cursors) return cursors.verdict;
    for (let cursor = 0; cursor <= plan.text.length; cursor++) {
      const actual = cursors.value[cursor];
      if (actual && plan.text.slice(actual.startIndex, actual.endIndex) !== `@${actual.query}`)
        return violation(
          "findAtMentionAtCursor",
          `at cursor ${cursor} the span is not "@" + query`,
          law,
          { actual, expected: `@${actual.query}` }
        );
      const owed = expected.cursors[cursor];
      if (owed === "not judged") continue;
      const verdict = differs(
        "findAtMentionAtCursor",
        law,
        actual,
        owed,
        `at cursor ${cursor} the composer names another mention than the backend finds`
      );
      if (verdict) return verdict;
    }
    if (expected.completed === null) return pass;
    const completed = returnedOrThrew(observations, "completion", law);
    if ("verdict" in completed) return completed.verdict;
    return (
      differs(
        "completion",
        law,
        completed.value,
        expected.completed,
        "the completed message does not hold the suggestion in place of the mention"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the composer starts one character late",
      law: "the composer agrees with the backend",
      history: { constructed: "a scoped package path" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "findAtMentionAtCursor"
            ? {
                ...observation,
                value: {
                  returned: (
                    observation.value as { returned: (ReturnType<typeof composerAt> | null)[] }
                  ).returned.map((match) =>
                    match
                      ? {
                          startIndex: match.startIndex + 1,
                          endIndex: match.endIndex,
                          query: match.query.slice(1),
                        }
                      : match
                  ),
                },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Workspace grammar: a tree, a runtime and a message of mentions into it
// ---------------------------------------------------------------------------------------------

// Every name a file may take. The parents (src, docs, src/@types, é, lib) always exist, so a
// mention of one names a directory. `..notes.md` starts with `..` but stays inside the root,
// `src\w.ts` holds a backslash (a name on the local runtime, a separator on SSH), and the last
// three need escaping in the block's path attribute.
const FILE_NAMES = [
  "a.ts",
  "src/b.tsx",
  "docs/c.md",
  "src/@types/d.ts",
  "..notes.md",
  ".env",
  "\u00E9/\u00FC.py",
  "lib/e.rs",
  "Makefile",
  "x.YAML",
  "data.json",
  "run.sh",
  "m.go",
  "s.css",
  "i.html",
  "j.js",
  "k.jsx",
  "l.yml",
  "notes.txt",
  "src\\w.ts",
  "R&D.md",
  'q"t.md',
  "<x>.md",
];
const PARENT_DIRS = ["src", "docs", "src/@types", "\u00E9", "lib"];
const EMPTY_DIRS = ["dir1", "src/empty"];
const LINK_NAMES = ["link1.md", "link2.ts", "linkdir"];
const OUTSIDE_SECRET = "SECRET-OUTSIDE\n";

// A line is a unit repeated: ASCII, two-, three- and four-byte characters, backtick runs (the
// fence must outgrow them), a closing frame tag, a tab, markup that needs no escaping in content.
const UNITS = [
  "a",
  "word ",
  "\u00E9",
  "\u20AC",
  "\u{1F600}",
  "`",
  "```",
  "</mux-file>",
  "x\ty",
  "<b>&",
  "0123456789",
  "\u0000",
];
// The last unit, NUL, makes a binary file: a line of it is drawn rarely.
const NUL_UNIT = UNITS.length - 1;
interface LineSpec {
  unit: number;
  count: number;
}
const lineSpec: fc.Arbitrary<LineSpec> = fc.record({
  unit: fc.oneof(
    { weight: 40, arbitrary: fc.nat({ max: NUL_UNIT - 1 }) },
    { weight: 1, arbitrary: fc.constant(NUL_UNIT) }
  ),
  count: fc.oneof(
    { weight: 8, arbitrary: fc.nat({ max: 12 }) },
    { weight: 1, arbitrary: fc.integer({ min: 900, max: 5000 }) }
  ),
});
type EntryKind = "text" | "fifo" | "fifo with a writer";
// A text file has its count of lines, or is big: past 1 MB by more than the chunks production
// reads it in, or exactly 1 MB, the most it reads whole.
type FileSize = "by its lines" | "over 1 MB" | "exactly 1 MB";
interface FileSpec {
  name: number;
  kind: EntryKind;
  body: LineSpec[];
  lines: number;
  crlf: boolean;
  finalNewline: boolean;
  size: FileSize;
}
const fileSpec: fc.Arbitrary<FileSpec> = fc.record({
  name: fc.nat({ max: FILE_NAMES.length - 1 }),
  kind: fc.oneof(
    { weight: 12, arbitrary: fc.constant("text" as const) },
    { weight: 1, arbitrary: fc.constant("fifo" as const) },
    { weight: 1, arbitrary: fc.constant("fifo with a writer" as const) }
  ),
  body: fc.array(lineSpec, { minLength: 1, maxLength: 4 }),
  lines: fc.oneof(
    { weight: 8, arbitrary: fc.nat({ max: 8 }) },
    { weight: 1, arbitrary: fc.integer({ min: 380, max: 650 }) }
  ),
  crlf: fc.boolean(),
  finalNewline: fc.boolean(),
  size: fc.oneof(
    { weight: 60, arbitrary: fc.constant("by its lines" as const) },
    { weight: 1, arbitrary: fc.constant("over 1 MB" as const) },
    { weight: 1, arbitrary: fc.constant("exactly 1 MB" as const) }
  ),
});
const LINK_TARGETS = [
  "file",
  "dir",
  "outside file",
  "outside dir",
  "/dev/zero",
  "dangling",
] as const;
interface LinkSpec {
  name: number;
  target: number;
  which: number;
  absolute: boolean;
}
const linkSpec: fc.Arbitrary<LinkSpec> = fc.record({
  name: fc.nat({ max: LINK_NAMES.length - 1 }),
  target: fc.nat({ max: LINK_TARGETS.length - 1 }),
  which: fc.nat({ max: 30 }),
  absolute: fc.boolean(),
});

// How a mention spells a path p: as is, after `./`, with a doubled separator, through `x/..`,
// with backslashes, and leaving the root to come back.
const SPELLINGS: readonly ((p: string) => string)[] = [
  (p) => p,
  (p) => `./${p}`,
  (p) => (p.includes("/") ? p.replace("/", "//") : `.//${p}`),
  (p) => `x/../${p}`,
  (p) => p.replaceAll("/", "\\"),
  (p) => `../ws/${p}`,
];
// Paths no tree entry names: escapes by spelling, a missing file, @-words that are no file, and
// a path out of the root through `outside/back`, a link back to the root, so its real path lies
// inside while its spelled path does not.
const FIXED_PATHS = [
  "../outside/secret.txt",
  "src/../../outside/secret.txt",
  "/etc/hostname",
  "~/x.txt",
  "C:\\x",
  "\\\\srv\\x",
  "missing.ts",
  "here",
  "types/node",
  "./",
  "%2e%2e/outside/secret.txt",
  "Component",
  "../outside/back/a.ts",
];
// Fragments: none, the three range forms, and forms that are no range. Each entry says whether it
// is a range and which lines it names, from the generated start and span alone.
const HUGE = "9".repeat(400);
const HUGER = `1${"0".repeat(400)}`;
interface FragmentForm {
  text: (start: number, end: number, l: string) => string;
  lines: (start: number, end: number) => { startLine: number; endLine: number } | "bad" | "none";
}
const FRAGMENTS: readonly FragmentForm[] = [
  { text: () => "", lines: () => "none" },
  { text: (s, e, l) => `#${l}${s}-${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, _e, l) => `#${l}${s}`, lines: (s) => ({ startLine: s, endLine: s }) },
  { text: (s, e, l) => `#${l}${s}-${l}${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, e, l) => `#${l}00${s}-0${e}`, lines: (s, e) => ({ startLine: s, endLine: e }) },
  { text: (s, _e, l) => `#${l}${s}-${HUGE}`, lines: (s) => ({ startLine: s, endLine: Infinity }) },
  {
    text: (_s, _e, l) => `#${l}${HUGE}`,
    lines: () => ({ startLine: Infinity, endLine: Infinity }),
  },
  { text: () => "#", lines: () => "none" },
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
const MENTION_TARGETS = ["file", "link", "dir", "fixed"] as const;
interface WorkspaceMentionSpec {
  target: number;
  which: number;
  child: number;
  spelling: number;
  fragment: number;
  start: number;
  span: number;
  lower: boolean;
  right: number;
}
const WORKSPACE_RIGHTS = ["", ".", ",", ")"];
const workspaceMention: fc.Arbitrary<WorkspaceMentionSpec> = fc.record({
  target: fc.oneof(
    { weight: 6, arbitrary: fc.constant(0) },
    { weight: 2, arbitrary: fc.constant(1) },
    { weight: 1, arbitrary: fc.constant(2) },
    { weight: 2, arbitrary: fc.constant(3) }
  ),
  which: fc.nat({ max: 30 }),
  child: fc.nat({ max: 6 }),
  spelling: fc.oneof(
    { weight: 6, arbitrary: fc.constant(0) },
    { weight: 1, arbitrary: fc.nat({ max: SPELLINGS.length - 1 }) }
  ),
  fragment: fc.oneof(
    { weight: 6, arbitrary: fc.constant(0) },
    { weight: 3, arbitrary: fc.integer({ min: 1, max: 3 }) },
    { weight: 2, arbitrary: fc.nat({ max: FRAGMENTS.length - 1 }) }
  ),
  start: fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 1, max: 12 }) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 700 }) }
  ),
  span: fc.oneof(
    { weight: 4, arbitrary: fc.nat({ max: 12 }) },
    { weight: 1, arbitrary: fc.nat({ max: 700 }) }
  ),
  lower: fc.boolean(),
  right: fc.nat({ max: WORKSPACE_RIGHTS.length - 1 }),
});
interface WorkspaceHistory {
  runtime: "local" | "ssh";
  files: FileSpec[];
  emptyDirs: boolean[];
  links: LinkSpec[];
  mentions: WorkspaceMentionSpec[];
}
const workspaceHistory: fc.Arbitrary<WorkspaceHistory> = fc.record({
  runtime: fc.oneof(
    { weight: 19, arbitrary: fc.constant("local" as const) },
    { weight: 1, arbitrary: fc.constant("ssh" as const) }
  ),
  files: fc.array(fileSpec, { minLength: 0, maxLength: 6 }),
  emptyDirs: fc.array(fc.boolean(), { minLength: EMPTY_DIRS.length, maxLength: EMPTY_DIRS.length }),
  links: fc.array(linkSpec, { minLength: 0, maxLength: 3 }),
  mentions: fc.array(workspaceMention, { minLength: 1, maxLength: 14 }),
});

// --- The plan: the tree, written out, and the message ---

// A text file's modification time is its own, set by the driver, so a state recorded for one
// file cannot pass for another's.
type TreeNode =
  | { kind: "text"; content: string; mtimeMs: number }
  | { kind: "fifo"; writer: boolean };
type LinkTarget =
  | { kind: "file"; name: string; absolute: boolean }
  | { kind: "dir"; name: string; absolute: boolean }
  | { kind: "outside file"; absolute: boolean }
  | { kind: "outside dir"; absolute: boolean }
  | { kind: "/dev/zero" }
  | { kind: "dangling" };
/** A mention as the message types it, with the range the law reads from its fragment. */
interface WorkspaceMention {
  token: string;
  path: string;
  lines: { startLine: number; endLine: number } | "bad" | "none";
  spec: WorkspaceMentionSpec;
}
interface WorkspacePlan {
  runtime: "local" | "ssh";
  files: { name: string; node: TreeNode }[];
  dirs: string[];
  links: { name: string; target: LinkTarget }[];
  text: string;
  mentions: WorkspaceMention[];
}

// A file "over 1 MB" passes it by this much: more than three of the 64 KB chunks a read takes, so
// a range in it streams past the first megabyte.
const OVER_1_MB_BY = 200 * 1024;

/** The lines of a file spec. A file of many lines keeps its lines short; a big one repeats its
 * lines, long ones too, until it passes 1 MB, or ends with a line of `a`s that makes it 1 MB. */
function fileContent(spec: FileSpec): string {
  const eol = spec.crlf ? "\r\n" : "\n";
  const big = spec.size !== "by its lines";
  const many = spec.lines > 50 || big;
  const lineOf = (index: number): string => {
    const line = spec.body[index % spec.body.length];
    const count = big ? Math.max(line.count, 20) : many ? Math.min(line.count, 120) : line.count;
    return UNITS[line.unit].repeat(count);
  };
  const lines: string[] = [];
  // The file's size so far: its lines, the newlines between them and the final one.
  let size = spec.finalNewline ? eol.length : 0;
  const add = (line: string) => {
    size += utf8Bytes(line) + (lines.length > 0 ? eol.length : 0);
    lines.push(line);
  };
  if (spec.size === "by its lines")
    for (let index = 0; index < spec.lines; index++) add(lineOf(index));
  else if (spec.size === "over 1 MB")
    for (let index = 0; size <= MAX_WHOLE_FILE_BYTES + OVER_1_MB_BY; index++) add(lineOf(index));
  else {
    for (let index = 0; ; index++) {
      const line = lineOf(index);
      if (size + utf8Bytes(line) + 2 * eol.length > MAX_WHOLE_FILE_BYTES) break;
      add(line);
    }
    add("a".repeat(MAX_WHOLE_FILE_BYTES - size - (lines.length > 0 ? eol.length : 0)));
  }
  return lines.join(eol) + (spec.finalNewline && lines.length > 0 ? eol : "");
}

function resolveWorkspace(history: WorkspaceHistory): WorkspacePlan {
  const files: WorkspacePlan["files"] = [];
  for (const spec of history.files) {
    const name = FILE_NAMES[spec.name];
    if (files.some((file) => file.name === name)) continue;
    const node: TreeNode =
      spec.kind === "text"
        ? { kind: "text", content: fileContent(spec), mtimeMs: Date.UTC(2020, 0, 1 + files.length) }
        : { kind: "fifo", writer: spec.kind === "fifo with a writer" };
    files.push({ name, node });
  }
  const dirs = [...PARENT_DIRS, ...EMPTY_DIRS.filter((_, index) => history.emptyDirs[index])];
  const links: WorkspacePlan["links"] = [];
  for (const spec of history.links) {
    const name = LINK_NAMES[spec.name];
    if (links.some((link) => link.name === name)) continue;
    const kind = LINK_TARGETS[spec.target];
    const target: LinkTarget =
      kind === "file"
        ? files.length === 0
          ? { kind: "dangling" }
          : { kind, name: files[spec.which % files.length].name, absolute: spec.absolute }
        : kind === "dir"
          ? { kind, name: dirs[spec.which % dirs.length], absolute: spec.absolute }
          : kind === "outside file" || kind === "outside dir"
            ? { kind, absolute: spec.absolute }
            : { kind };
    links.push({ name, target });
  }
  const mentions = history.mentions.map((spec): WorkspaceMention => {
    const target = MENTION_TARGETS[spec.target];
    let base: string;
    if (target === "file" && files.length > 0) base = files[spec.which % files.length].name;
    else if (target === "link" && links.length > 0) {
      const link = links[spec.which % links.length];
      const children =
        link.target.kind === "dir"
          ? [
              ...files
                .map((file) => file.name)
                .filter(
                  (name) => path.posix.dirname(name) === (link.target as { name: string }).name
                )
                .map((name) => path.posix.basename(name)),
              "secret.txt",
            ]
          : ["secret.txt"];
      base =
        spec.child === 0
          ? link.name
          : `${link.name}/${children[(spec.child - 1) % children.length]}`;
    } else if (target === "dir") base = dirs[spec.which % dirs.length];
    else base = FIXED_PATHS[spec.which % FIXED_PATHS.length];
    const spelled = SPELLINGS[spec.spelling](base);
    const form = FRAGMENTS[spec.fragment];
    const end = spec.start + spec.span;
    const fragment = form.text(spec.start, end, spec.lower ? "l" : "L");
    return { token: spelled + fragment, path: spelled, lines: form.lines(spec.start, end), spec };
  });
  const text = `see ${history.mentions
    .map((spec, index) => {
      const right = WORKSPACE_RIGHTS[spec.right];
      return `${right === ")" ? "(" : ""}@${mentions[index].token}${right}`;
    })
    .join(" ")}`;
  return { runtime: history.runtime, files, dirs, links, text, mentions };
}

// --- The model ---

/** Where a spelled path lands, lexically: under the root, the root itself, or outside it. The
 * root sits at `<base>/ws`, so `../ws/a.ts` comes back in. On SSH a backslash is a separator.
 * Only `/` starts an absolute path: on this POSIX host `~/x`, `C:\x` and `\\srv\x` name
 * entries under the root, which the tree never holds. */
type Location = { inside: string[] } | "outside" | "root";
function lexicalLocation(relative: string): Location {
  const stack = ["<base>", "ws"];
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") stack.pop();
    else stack.push(segment);
  }
  if (stack[0] !== "<base>" || stack[1] !== "ws") return "outside";
  return stack.length === 2 ? "root" : { inside: stack.slice(2) };
}
function spelledLocation(spelled: string, runtime: WorkspacePlan["runtime"]): Location {
  const posix = runtime === "ssh" ? spelled.replaceAll("\\", "/") : spelled;
  return posix.startsWith("/") ? "outside" : lexicalLocation(posix);
}

/** What a path under the root is once links are followed. A file followed by more segments is
 * no directory, so the path is missing, wherever the file lies. */
type Real =
  | { kind: "file"; node: TreeNode }
  | { kind: "dir" }
  | { kind: "missing" }
  | { kind: "outside" };
function resolveReal(plan: WorkspacePlan, segments: readonly string[]): Real {
  let dir = "";
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    const here = dir === "" ? segment : `${dir}/${segment}`;
    const link = dir === "" ? plan.links.find((each) => each.name === segment) : undefined;
    const target = link?.target;
    let file: string | undefined;
    if (target === undefined) {
      if (plan.files.some((each) => each.name === here)) file = here;
      else if (plan.dirs.includes(here)) dir = here;
      else return { kind: "missing" };
    } else if (target.kind === "file") file = target.name;
    else if (target.kind === "dir") dir = target.name;
    else if (target.kind === "dangling") return { kind: "missing" };
    else if (target.kind === "outside dir") return { kind: "outside" };
    // An outside file or /dev/zero: outside when it is the path's end, else no directory.
    else return last ? { kind: "outside" } : { kind: "missing" };
    if (file !== undefined) {
      const node = plan.files.find((each) => each.name === file)?.node;
      return last && node ? { kind: "file", node } : { kind: "missing" };
    }
  }
  return { kind: "dir" };
}

// The block's parts, as the laws state them.
const fileLines = (content: string): string[] =>
  content === ""
    ? []
    : content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
/** A line within 4,096 bytes stays; a longer one keeps its longest prefix of whole characters
 * within 4,096 bytes. Decision AM4: line cuts on whole characters. */
function cutLine(line: string): string {
  if (utf8Bytes(line) <= MAX_LINE_BYTES) return line;
  let kept = "";
  let bytes = 0;
  for (const character of line) {
    const size = utf8Bytes(character);
    if (bytes + size > MAX_LINE_BYTES) break;
    kept += character;
    bytes += size;
  }
  return kept;
}
const longestBacktickRun = (lines: readonly string[]): number =>
  Math.max(0, ...lines.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length)));
// The fence's language by extension (decision AM10; the plan's ```ts fence for src/foo.ts).
const LANGUAGES: Record<string, string> = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".jsx": "jsx",
  ".json": "json",
  ".md": "md",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".sh": "sh",
  ".py": "py",
  ".go": "go",
  ".rs": "rs",
  ".css": "css",
  ".html": "html",
};
function languageOf(display: string): string {
  const name = display.slice(display.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (LANGUAGES[name.slice(dot).toLowerCase()] ?? "") : "";
}
const escapeAttribute = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function renderBlock(
  display: string,
  label: string,
  truncated: boolean,
  fence: string,
  shown: readonly string[]
): string {
  const note = truncated ? ' truncated="true"' : "";
  return `<mux-file path="${escapeAttribute(display)}" range="${label}"${note}>\n${fence}${languageOf(display)}\n${shown.join("\n")}\n${fence}\n</mux-file>`;
}
// The notes the injected text carries where it leaves something out (decision AM5).
const bigFileNote = (display: string): string =>
  `<mux-file path="${escapeAttribute(display)}" omitted="larger than 1 MB; mention a line range" />`;
const capNote = (count: number): string =>
  `<mux-file omitted="${count} more @mentions; at most ${MAX_MENTIONS} are read" />`;

/** The block for the requested lines that fits `room`: as many lines as fit the 500-line,
 * 32 KB and room budgets, with the truncated note counted (decision AM3), or null when not one
 * line fits. */
function fitBlock(
  display: string,
  requested: readonly string[],
  start: number,
  room: number
): { block: string; shown: number } | null {
  const capped = requested.slice(0, MAX_BLOCK_LINES);
  const cut = capped.map(cutLine);
  const fence = "`".repeat(Math.max(3, longestBacktickRun(cut) + 1));
  const sizes = [0];
  for (const line of cut) sizes.push(sizes[sizes.length - 1] + utf8Bytes(line));
  for (let shown = cut.length; shown >= Math.min(1, cut.length); shown--) {
    const contentBytes = sizes[shown] + Math.max(0, shown - 1);
    if (contentBytes > MAX_BLOCK_CONTENT_BYTES) continue;
    const truncated =
      requested.length > capped.length ||
      shown < cut.length ||
      cut.slice(0, shown).some((line, index) => line !== capped[index]);
    const label = shown === 0 ? "empty" : `L${start}-L${start + shown - 1}`;
    if (utf8Bytes(renderBlock(display, label, truncated, fence, [])) + contentBytes > room)
      continue;
    return { block: renderBlock(display, label, truncated, fence, cut.slice(0, shown)), shown };
  }
  return null;
}

/** What became of one mention, in the model's words. */
type Fate =
  | "repeat"
  | "past the cap"
  | "bad range"
  | "outside"
  | "missing"
  | "not regular"
  | "past the end"
  | "binary"
  | "no room"
  | "note"
  | "block";
/** What a result hands AgentSession, which records the file's state for later change notices
 * from the result's resolvedPath, content and modifiedTimeMs. The path is relative to the root,
 * the content is its digest, and a field left unset is null. */
interface FileStateFields {
  resolvedPath: string;
  content: string | null;
  modifiedTimeMs: number | null;
}
interface ModelResult extends FileStateFields {
  token: string;
  block: string;
  /** The lines a content block shows, or null for a note. */
  shown: number | null;
}
const NO_STATE = { content: null, modifiedTimeMs: null };
interface WorkspaceExpected {
  fates: Fate[];
  results: ModelResult[];
  /** The mentions extractAtMentions owes, with a bad range as `rangeError: true`. */
  extracted: {
    token: string;
    path: string;
    range?: { startLine: number; endLine: number };
    rangeError?: true;
  }[];
  /** For reach: what the model met on the way. */
  met: Set<string>;
}

function modelWorkspace(plan: WorkspacePlan): WorkspaceExpected {
  const fates: Fate[] = [];
  const results: ModelResult[] = [];
  const met = new Set<string>();
  const seen = new Set<string>();
  let attempts = 0;
  let pastCap = 0;
  let used = 0;
  const add = (result: ModelResult) => {
    results.push(result);
    used += utf8Bytes(result.block);
  };
  for (const mention of plan.mentions) {
    const location = spelledLocation(mention.path, plan.runtime);
    const lines = mention.lines;
    // A repeat names the same path once `.`, `..` and doubled separators resolve, and the same
    // lines (decision AM8: dedupe by resolved path). A bad range or an unresolvable path repeats
    // only by its token.
    const key =
      lines === "bad" || typeof location === "string"
        ? `token:${mention.token}`
        : `${location.inside.join("/")}#${lines === "none" ? "" : `${lines.startLine}-${lines.endLine}`}`;
    if (seen.has(key)) {
      fates.push("repeat");
      if (typeof location !== "string") met.add("a repeat under another spelling");
      continue;
    }
    seen.add(key);
    if (attempts === MAX_MENTIONS) {
      fates.push("past the cap");
      pastCap += 1;
      continue;
    }
    attempts += 1;
    if (lines === "bad") {
      fates.push("bad range");
      continue;
    }
    if (location === "outside") {
      fates.push("outside");
      met.add("a spelled path out of the root");
      continue;
    }
    if (/(^|[\\/])\.\.[\\/]ws[\\/]/.test(mention.path))
      met.add("a path that leaves and re-enters the root");
    if (plan.runtime === "ssh" && mention.path.includes("\\")) met.add("a backslash path on SSH");
    // The root itself is no path under it, so only a path under it has its links followed.
    if (plan.runtime === "local" && location !== "root")
      met.add("a local mention checked once links are followed");
    const real =
      location === "root" ? ({ kind: "dir" } as const) : resolveReal(plan, location.inside);
    if (real.kind !== "file" || real.node.kind !== "text") {
      fates.push(
        real.kind === "missing" ? "missing" : real.kind === "outside" ? "outside" : "not regular"
      );
      if (real.kind === "outside") met.add("a link out of the root");
      if (real.kind === "dir") met.add("a directory");
      if (real.kind === "file")
        met.add(
          real.node.kind === "fifo" && real.node.writer
            ? "a FIFO with a writer"
            : "a FIFO without a writer"
        );
      if (location !== "root" && (real.kind === "dir" || real.kind === "file"))
        met.add("a read that fails");
      continue;
    }
    const content = real.node.content;
    const resolvedPath = typeof location === "string" ? "" : location.inside.join("/");
    const big = utf8Bytes(content) > MAX_WHOLE_FILE_BYTES;
    if (big && lines === "none") {
      met.add("a file over 1 MB");
      met.add("a read stopped at 1 MB");
      if (content.includes("\u0000")) met.add("a file over 1 MB that holds NUL, with no range");
      const note = bigFileNote(mention.path);
      if (utf8Bytes(note) <= MAX_TOTAL_BYTES - used) {
        add({ token: mention.token, block: note, shown: null, resolvedPath, ...NO_STATE });
        fates.push("note");
      } else fates.push("no room");
      continue;
    }
    if (big) met.add("a file over 1 MB with a range");
    const all = fileLines(content);
    const start = lines === "none" ? 1 : lines.startLine;
    const end = lines === "none" ? all.length : lines.endLine;
    if (all.length > 0 && start > all.length) {
      fates.push("past the end");
      continue;
    }
    const requested = all.slice(start - 1, Math.min(end, all.length));
    if (big && Math.min(end, start + MAX_BLOCK_LINES) < all.length)
      met.add("a read stopped at a range's end");
    // A NUL byte marks a binary file: one read whole holds it anywhere, and a range in a file
    // over 1 MB holds it in the lines read for it, the 500 shown and the one after them.
    const scanned = big ? requested.slice(0, MAX_BLOCK_LINES + 1) : [content];
    if (scanned.some((text) => text.includes("\u0000"))) {
      fates.push("binary");
      met.add("a file that holds NUL");
      if (big) met.add("a range of a file over 1 MB that holds NUL");
      else if (!requested.some((line) => line.includes("\u0000")))
        met.add("a NUL outside the lines a mention names");
      continue;
    }
    if (requested.length > MAX_BLOCK_LINES) met.add("more than 500 lines");
    if (
      requested.some((line) => utf8Bytes(cutLine(line)) < Math.min(MAX_LINE_BYTES, utf8Bytes(line)))
    )
      met.add("a line cut inside a character");
    if (requested.some((line) => line.includes("```"))) met.add("a file that holds a fence");
    if (all.length === 0 && lines !== "none") met.add("an empty file with a range");
    if (content.includes("\r\n")) met.add("a CRLF file");
    const fitted = fitBlock(mention.path, requested, start, MAX_TOTAL_BYTES - used);
    if (fitted === null) {
      fates.push("no room");
      met.add("a mention left out for space");
      continue;
    }
    const whole = fitBlock(mention.path, requested, start, Infinity);
    if (whole !== null && fitted.shown < whole.shown) met.add("a block cut to fit the space left");
    if (escapeAttribute(mention.path) !== mention.path)
      met.add("a path attribute that needs escaping");
    if (typeof location !== "string" && location.inside.some((segment) => segment.startsWith("..")))
      met.add("a name that starts with ..");
    // A file read whole hands over its content and modification time; a range read from a file
    // over 1 MB, which holds only some of its lines, hands over neither.
    if (big) met.add("a range of a file over 1 MB, which records no state");
    else {
      met.add(lines === "none" ? "a whole file's block" : "a range of a file read whole");
      if (plan.links.some((link) => link.name === resolvedPath.split("/")[0]))
        met.add("a file's block through a link");
    }
    add({
      token: mention.token,
      block: fitted.block,
      shown: fitted.shown,
      resolvedPath,
      ...(big ? NO_STATE : { content: digest(content), modifiedTimeMs: real.node.mtimeMs }),
    });
    fates.push("block");
  }
  if (pastCap > 0) {
    met.add("more than ten mentions");
    const note = capNote(pastCap);
    if (utf8Bytes(note) <= MAX_TOTAL_BYTES - used) {
      met.add("a note on mentions past the cap, which names no path");
      add({ token: "", block: note, shown: null, resolvedPath: "", ...NO_STATE });
    }
  }
  const extracted = plan.mentions.map((mention) => ({
    token: mention.token,
    path: mention.path,
    ...(mention.lines === "bad"
      ? { rangeError: true as const }
      : mention.lines === "none"
        ? {}
        : { range: mention.lines }),
  }));
  for (const mention of plan.mentions)
    if (
      mention.lines !== "bad" &&
      mention.lines !== "none" &&
      !Number.isFinite(mention.lines.endLine)
    )
      met.add("a huge line number");
  if (plan.mentions.some((mention) => mention.lines === "bad")) met.add("a bad range");
  if (plan.links.some((link) => link.target.kind === "/dev/zero")) met.add("a link to /dev/zero");
  return { fates, results, extracted, met };
}

// --- The driver ---

// A call that has not settled in this long, while a FIFO holds a waiting reader, is parked: a
// FIFO's read with no writer never ends. With no reader waiting, the host is only slow (a loaded
// machine, a mutant run), and the call gets SLOW_DEADLINE_MS more.
const DEADLINE_MS = 8000;
const SLOW_DEADLINE_MS = 60_000;
// The most one read may stream before the driver ends it (a big file is at most 1.2 MB).
const READ_BOUND = 4 * 1024 * 1024;

interface ResultRecord {
  token: string;
  block: string;
  /** Relative to the root; kept as returned when it is no string. */
  resolvedPath: unknown;
  /** The content's digest, null when unset, or the value as returned when it is no string. */
  content: unknown;
  /** As returned, or null when unset. */
  modifiedTimeMs: unknown;
}
interface CallRecord {
  settled: boolean;
  outcome?: Outcome<ResultRecord[]>;
}

/** Where a read stands: still open, ended by its source, failed, cancelled by its reader, or
 * cut by the driver at READ_BOUND. */
type ReadState = "open" | "ended" | "failed" | "cancelled" | "cut";
interface ReadRecord {
  target: string;
  state: ReadState;
}
/** What the driver records of the calls on one tree. */
interface IoLog {
  /** Every path production stats or reads. */
  io: string[];
  /** Every read production opens, and where it stands. */
  reads: ReadRecord[];
  /** How many commands production runs through the runtime's exec. */
  spawned: number;
}

/** A stream over `inner` that records in `read` how it ends, and ends with an error once it has
 * passed READ_BOUND bytes. */
function boundedStream(
  inner: ReadableStream<Uint8Array>,
  read: ReadRecord
): ReadableStream<Uint8Array> {
  const reader = inner.getReader();
  let bytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        read.state = "failed";
        controller.error(error);
        return;
      }
      if (next.done) {
        read.state = "ended";
        controller.close();
        return;
      }
      bytes += next.value.byteLength;
      if (bytes > READ_BOUND) {
        read.state = "cut";
        await reader.cancel();
        controller.error(new Error("the read passed the driver's bound"));
        return;
      }
      controller.enqueue(next.value);
    },
    cancel: (reason) => {
      read.state = "cancelled";
      return reader.cancel(reason);
    },
  });
}

const closedStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream({ start: (controller) => controller.close() });
/** The local runtime's exec: it starts no process and fails at once, so a command production
 * runs shows in the count, not in the time a login shell takes to start. */
const refusedExec = (): Promise<ExecStream> =>
  Promise.resolve({
    stdout: closedStream(),
    stderr: closedStream(),
    stdin: new WritableStream<Uint8Array>(),
    exitCode: Promise.resolve(127),
    duration: Promise.resolve(0),
  });

/** The stand-in's exec: `sh -c` on this host. LocalRuntime's exec sets up a login-like shell,
 * which costs a second a probe on a loaded host; the probe needs none of it. */
function hostExec(command: string, options: { cwd?: string }): Promise<ExecStream> {
  const started = performance.now();
  const child = spawn("sh", ["-c", command], { cwd: options.cwd, stdio: "pipe" });
  const exitCode = new Promise<number>((resolve) => {
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
  return Promise.resolve({
    stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
    stdin: Writable.toWeb(child.stdin),
    exitCode,
    duration: exitCode.then(() => performance.now() - started),
  });
}

/** The runtime the call gets: the local runtime, or a stand-in with SSHRuntime's prototype that
 * runs its commands on this host. Each records in `log` the paths production stats and reads,
 * how each read ends, and the commands it runs. */
function recordingRuntime(
  kind: WorkspacePlan["runtime"],
  local: Runtime,
  log: IoLog,
  /** The remote's view of the temp folder: its paths name nothing on this host. */
  remote: { base: string; hostBase: string }
): Runtime {
  const runtime = (
    kind === "ssh" ? Object.create(SSHRuntime.prototype) : Object.create(local)
  ) as Runtime;
  const onHost = (target: string) =>
    kind === "ssh" && target.startsWith(remote.base)
      ? remote.hostBase + target.slice(remote.base.length)
      : target;
  Object.assign(runtime, {
    exec: (command: string, options: { cwd?: string }) => {
      log.spawned += 1;
      return kind === "ssh"
        ? hostExec(command.replaceAll(remote.base, remote.hostBase), options)
        : refusedExec();
    },
    stat: (target: string, signal?: AbortSignal) => {
      log.io.push(target);
      return local.stat(onHost(target), signal);
    },
    readFile: (
      target: string,
      signal?: AbortSignal,
      options?: Parameters<Runtime["readFile"]>[2]
    ) => {
      log.io.push(target);
      const read: ReadRecord = { target, state: "open" };
      log.reads.push(read);
      return boundedStream(local.readFile(onHost(target), signal, options), read);
    },
  });
  return runtime;
}

function linkText(target: LinkTarget, root: string, outside: string): string {
  switch (target.kind) {
    case "file":
    case "dir":
      return target.absolute ? path.join(root, target.name) : target.name;
    case "outside file":
      return target.absolute ? path.join(outside, "secret.txt") : "../outside/secret.txt";
    case "outside dir":
      return target.absolute ? outside : "../outside";
    case "/dev/zero":
      return "/dev/zero";
    case "dangling":
      return "missing-target.md";
  }
}

const mkfifo = (at: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("mkfifo", [at], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`mkfifo ${at} exited with ${code}`))
    );
  });
/** A writer that waits for the FIFO's reader, writes one line and exits. */
function fifoWriter(at: string): ChildProcess {
  const child = spawn("sh", ["-c", 'printf "fifo data\\n" > "$1"', "sh", at], { stdio: "ignore" });
  child.on("error", () => undefined);
  return child;
}
/** Give each FIFO a writer that closes at once, so a read parked on one ends with no data.
 * Returns how many held a waiting reader: a nonblocking open for writing succeeds only then. */
async function releaseFifos(fifos: readonly string[]): Promise<number> {
  let waiting = 0;
  for (const fifo of fifos) {
    try {
      const handle = await fs.open(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
      waiting += 1;
      await handle.close();
    } catch {
      // No reader holds this FIFO.
    }
  }
  return waiting;
}

async function withinDeadline<T>(work: Promise<T>, ms = DEADLINE_MS): Promise<T | "deadline"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function materializeOnce(
  plan: WorkspacePlan,
  runtime: Runtime,
  root: string,
  fifos: readonly string[]
): Promise<CallRecord> {
  const relative = (target: string) => (target === "" ? "" : path.relative(root, target));
  const call = materializeFileAtMentions(plan.text, { runtime, workspacePath: root }).then(
    (results: unknown): Outcome<ResultRecord[]> => ({
      // A value that is no list is kept as returned, for the check to reject.
      returned: Array.isArray(results)
        ? results.map((result: MaterializedFileMention) => ({
            token: result.token,
            block: result.block,
            resolvedPath:
              typeof result.resolvedPath === "string"
                ? relative(result.resolvedPath)
                : result.resolvedPath,
            content:
              typeof result.content === "string"
                ? digest(result.content)
                : (result.content ?? null),
            modifiedTimeMs: result.modifiedTimeMs ?? null,
          }))
        : (results as ResultRecord[]),
    }),
    (error: unknown): Outcome<ResultRecord[]> => ({
      threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    })
  );
  const first = await withinDeadline(call);
  if (first !== "deadline") return { settled: true, outcome: first };
  if ((await releaseFifos(fifos)) === 0) {
    const slow = await withinDeadline(call, SLOW_DEADLINE_MS);
    if (slow !== "deadline") return { settled: true, outcome: slow };
    await releaseFifos(fifos);
  }
  const late = await withinDeadline(call);
  return late === "deadline" ? { settled: false } : { settled: false, outcome: late };
}

/** One call (or, with `twice`, two calls, for "no throw, same answer twice") on the plan's tree. */
async function driveWorkspaceCalls(
  plan: WorkspacePlan,
  observe: (checkpoint: string, value: unknown) => void,
  twice: boolean
) {
  observe(
    "extractAtMentions",
    attempt(() => extractAtMentions(plan.text))
  );
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "at-mentions-oracle-"));
  const root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  const writers: ChildProcess[] = [];
  try {
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, "secret.txt"), OUTSIDE_SECRET);
    await fs.symlink("../ws", path.join(outside, "back"));
    for (const dir of plan.dirs) await fs.mkdir(path.join(root, dir), { recursive: true });
    const fifos: string[] = [];
    for (const file of plan.files) {
      const at = path.join(root, file.name);
      if (file.node.kind === "text") {
        await fs.writeFile(at, file.node.content);
        await fs.utimes(at, file.node.mtimeMs / 1000, file.node.mtimeMs / 1000);
      } else {
        await mkfifo(at);
        fifos.push(at);
        if (file.node.writer) writers.push(fifoWriter(at));
      }
    }
    for (const link of plan.links)
      await fs.symlink(linkText(link.target, root, outside), path.join(root, link.name));
    const log: IoLog = { io: [], reads: [], spawned: 0 };
    const local = createRuntime({ type: "local" }, { projectPath: root });
    // The SSH stand-in names the tree by remote paths, which the host cannot resolve, so only
    // the runtime's own calls reach it.
    const remote = {
      base: path.posix.join("/xum-oracle-remote", path.basename(base)),
      hostBase: base,
    };
    const workspaceRoot = plan.runtime === "ssh" ? path.posix.join(remote.base, "ws") : root;
    const runtime = recordingRuntime(plan.runtime, local, log, remote);
    const first = await materializeOnce(plan, runtime, workspaceRoot, fifos);
    observe("materialize", first);
    // Where each read stood, and how many commands ran, when the first call settled.
    observe(
      "reads",
      log.reads.map((read) => ({
        target: path.relative(workspaceRoot, read.target),
        state: read.state,
      }))
    );
    observe("spawned", log.spawned);
    if (twice && first.settled)
      observe("again", await materializeOnce(plan, runtime, workspaceRoot, fifos));
    observe(
      "io",
      log.io.map((target) => path.relative(workspaceRoot, target))
    );
    observe(
      "over bound",
      log.reads
        .filter((read) => read.state === "cut")
        .map((read) => path.relative(workspaceRoot, read.target))
    );
  } finally {
    for (const writer of writers) writer.kill("SIGKILL");
    await fs.rm(base, { recursive: true, force: true });
  }
}

const driveWorkspace = (
  plan: WorkspacePlan,
  observe: (checkpoint: string, value: unknown) => void
) => driveWorkspaceCalls(plan, observe, false);

// ---------------------------------------------------------------------------------------------
// Workspace laws
// ---------------------------------------------------------------------------------------------

const L_RANGES = "range fragments";
const L_INSIDE = "reads stay inside the workspace";
const L_REGULAR = "regular files only, and every call finishes";
const L_TRUTH = "the block tells the truth";
const L_BUDGETS = "budgets and caps";
const L_NO_THROW = "no throw, same answer twice";
const L_BINARY = "binary files inject nothing";
const L_STATE = "the recorded state is the read's";
const L_CLOSED = "every read is closed";
const L_NO_COMMAND = "host-local expansion runs no command";

const WORKSPACE_STATES = {
  ranges: ["a bad range", "a huge line number"],
  inside: [
    "a link out of the root",
    "a spelled path out of the root",
    "a path that leaves and re-enters the root",
    "a backslash path on SSH",
    "a name that starts with ..",
  ],
  regular: [
    "a FIFO without a writer",
    "a FIFO with a writer",
    "a directory",
    "a link to /dev/zero",
  ],
  truth: [
    "a line cut inside a character",
    "a file that holds a fence",
    "an empty file with a range",
    "a CRLF file",
    "a path attribute that needs escaping",
  ],
  budgets: [
    "more than ten mentions",
    "a repeat under another spelling",
    "a file over 1 MB",
    "a file over 1 MB with a range",
    "a block cut to fit the space left",
    "a mention left out for space",
    "more than 500 lines",
  ],
  binary: [
    "a file that holds NUL",
    "a NUL outside the lines a mention names",
    "a range of a file over 1 MB that holds NUL",
    "a file over 1 MB that holds NUL, with no range",
  ],
  fileState: [
    "a whole file's block",
    "a range of a file read whole",
    "a file's block through a link",
    "a range of a file over 1 MB, which records no state",
    "a note on mentions past the cap, which names no path",
  ],
  closed: ["a read stopped at 1 MB", "a read stopped at a range's end", "a read that fails"],
  local: ["a local mention checked once links are followed"],
};
const ALL_WORKSPACE_STATES = Object.values(WORKSPACE_STATES).flat();
const measuredBesides = (own: readonly string[]) =>
  ALL_WORKSPACE_STATES.filter((state) => !own.includes(state));

// --- Constructed workspace histories ---

const fileNamed = (
  name: string,
  body: LineSpec[],
  lines: number,
  extra: Partial<FileSpec> = {}
): FileSpec => ({
  name: FILE_NAMES.indexOf(name),
  kind: "text",
  body,
  lines,
  crlf: false,
  finalNewline: false,
  size: "by its lines",
  ...extra,
});
const unit = (text: string, count: number): LineSpec => ({ unit: UNITS.indexOf(text), count });
const mentionOf = (
  target: (typeof MENTION_TARGETS)[number],
  which: number,
  extra: Partial<WorkspaceMentionSpec> = {}
): WorkspaceMentionSpec => ({
  target: MENTION_TARGETS.indexOf(target),
  which,
  child: 0,
  spelling: 0,
  fragment: 0,
  start: 1,
  span: 0,
  lower: false,
  right: 0,
  ...extra,
});
const linkTo = (
  name: string,
  target: (typeof LINK_TARGETS)[number],
  which = 0,
  absolute = false
): LinkSpec => ({
  name: LINK_NAMES.indexOf(name),
  target: LINK_TARGETS.indexOf(target),
  which,
  absolute,
});
const fixedPath = (text: string, extra: Partial<WorkspaceMentionSpec> = {}) =>
  mentionOf("fixed", FIXED_PATHS.indexOf(text), extra);
const workspace = (
  generated: WorkspaceHistory,
  parts: Partial<WorkspaceHistory>
): WorkspaceHistory => ({ ...generated, links: [], ...parts });
const SMALL = [unit("word ", 3), unit("a", 5)];

/** Two files of 400 lines, the second cut by the space the first leaves, then (with `thenSmall`)
 * a long line that cannot fit and a short one that can. The line length and the first file's
 * name (its frame's size) are searched so the second block lands where a size estimate without
 * its truncated note overflows: there a cut that leaves fewer bytes than the note's own was
 * dropped whole, with every mention after it. */
function budgetEdge(generated: WorkspaceHistory, thenSmall: boolean): WorkspaceHistory {
  const candidates: WorkspaceHistory[] = [];
  const firstNames = FILE_NAMES.filter(
    (name) => /^[a-z]+[./a-z]*$/i.test(name) && !["docs/c.md", "data.json", "a.ts"].includes(name)
  );
  for (let tens = 9; tens <= 11; tens++)
    for (const first of firstNames) {
      const body = [unit("0123456789", tens)];
      candidates.push(
        workspace(generated, {
          files: [
            fileNamed(first, body, 400),
            fileNamed("docs/c.md", body, 400),
            fileNamed("data.json", [unit("\u20AC", 1300)], 1),
            fileNamed("a.ts", [unit("a", 1)], 1),
          ],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 1),
            ...(thenSmall ? [mentionOf("file", 2), mentionOf("file", 3)] : []),
          ],
        })
      );
    }
  const reaches = (history: WorkspaceHistory): boolean => {
    const expected = modelWorkspace(resolveWorkspace(history));
    if (!expected.met.has("a block cut to fit the space left")) return false;
    return !thenSmall || (expected.fates[2] === "no room" && expected.fates[3] === "block");
  };
  const atTheEdge = (history: WorkspaceHistory): boolean => {
    const plan = resolveWorkspace(history);
    const [first] = modelWorkspace(plan).results;
    const room = MAX_TOTAL_BYTES - utf8Bytes(first.block);
    const lines = fileLines((plan.files[1].node as { content: string }).content);
    const frame = (label: string, truncated: boolean) =>
      utf8Bytes(renderBlock("docs/c.md", label, truncated, "```", []));
    const budget = Math.min(MAX_BLOCK_CONTENT_BYTES, room - frame("L1-L400", false));
    let taken = 0;
    let bytes = 0;
    while (taken < lines.length && bytes + utf8Bytes(lines[taken]) + 1 <= budget)
      bytes += utf8Bytes(lines[taken++]) + 1;
    return frame(`L1-L${taken}`, true) + bytes - 1 > room;
  };
  return (
    candidates.find((history) => reaches(history) && atTheEdge(history)) ??
    candidates.find(reaches) ??
    candidates[0]
  );
}

// A local read takes a file in chunks of this size (fs.createReadStream's highWaterMark), and
// reads chunks until it holds more than 1 MB: 17 of them.
const CHUNK = 64 * 1024;
const HEAD_CHUNKS = MAX_WHOLE_FILE_BYTES / CHUNK + 1;

/** The number of the line that holds byte `offset` of the file. */
function lineAt(content: string, offset: number): number {
  let start = 0;
  const lines = content.split("\n");
  for (const [index, line] of lines.entries()) {
    start += utf8Bytes(line) + 1;
    if (start > offset) return index + 1;
  }
  return lines.length;
}
const contentOf = (spec: FileSpec): string => fileContent(spec);

// Constructed histories stay inside the arbitrary's domain, so their failures can shrink: at most
// six files and 14 mentions, 0 to 8 or 380 to 650 lines a file, a unit repeated 0 to 12 or 900 to
// 5,000 times a line (at least 20 in a big file), a start of at most 700.

/** Ranges at the edges of a file over 1 MB: lines past the chunks read first, a range running
 * past the end, the last line, and a start past the end. Its lines alternate 200 and 9,000
 * bytes, so the kept part of a streamed line meets the cut. */
function deepRanges(generated: WorkspaceHistory, runtime: WorkspaceHistory["runtime"]) {
  const file = fileNamed("notes.txt", [unit("0123456789", 12), unit("0123456789", 900)], 0, {
    size: "over 1 MB",
  });
  const content = contentOf(file);
  const count = fileLines(content).length;
  const afterHead = lineAt(content, HEAD_CHUNKS * CHUNK) + 1;
  return workspace(generated, {
    runtime,
    files: [file],
    mentions: [
      mentionOf("file", 0, { fragment: 1, start: 1, span: 1 }),
      mentionOf("file", 0, { fragment: 1, start: afterHead, span: 1 }),
      mentionOf("file", 0, { fragment: 5, start: count - 2 }),
      mentionOf("file", 0, { fragment: 2, start: count }),
      mentionOf("file", 0, { fragment: 2, start: count + 3 }),
    ],
  });
}

/** Ranges over the chunk edges of a file of euro signs (a chunk edge splits one, inside the
 * first megabyte, at its end and past it), and a range of 700 short lines in a big file. */
function chunkEdges(generated: WorkspaceHistory): WorkspaceHistory {
  const euros = fileNamed("docs/c.md", [unit("\u20AC", 900)], 0, { size: "over 1 MB" });
  const short = fileNamed("lib/e.rs", [unit("a", 12)], 0, { size: "over 1 MB" });
  const content = contentOf(euros);
  return workspace(generated, {
    files: [euros, short],
    mentions: [
      ...[1, HEAD_CHUNKS, HEAD_CHUNKS + 1].map((chunks) =>
        mentionOf("file", 0, { fragment: 1, start: lineAt(content, chunks * CHUNK) - 2, span: 4 })
      ),
      mentionOf("file", 1, { fragment: 1, start: 100, span: 700 }),
    ],
  });
}

/** A block of exactly 32 KB of content (eight lines of about 4 KB), then eight lines of which two
 * hold `last` bytes, then `rest`: with `last` near 3,800 the first two leave a few hundred bytes. */
const roomFiles = (last: number, rest: FileSpec[]): FileSpec[] => [
  fileNamed("x.YAML", [unit("a", 4096), unit("a", 4095), unit("a", 4094)], 8),
  fileNamed("data.json", [unit("a", 4096), unit("a", 4096), unit("a", last)], 8),
  ...rest,
];
const emptyLines = (count: number): FileSpec => fileNamed("a.ts", [unit("a", 0)], count);
const mentionsOfFiles = (count: number): WorkspaceMentionSpec[] =>
  Array.from({ length: count }, (_, which) => mentionOf("file", which));
const blockBytes = (expected: WorkspaceExpected): number =>
  expected.results.reduce((sum, result) => sum + utf8Bytes(result.block), 0);
const NOTE_FILE = fileNamed("notes.txt", SMALL, 0, { size: "over 1 MB" });
// Lines that alternate a's and NULs, so a range can leave the NULs out.
const BINARY = [unit("a", 3), unit("\u0000", 2)];
/** A whole file, a range of a small file and a file through a link, each with its own mtime. */
const fileStates = (generated: WorkspaceHistory, runtime: WorkspaceHistory["runtime"]) =>
  workspace(generated, {
    runtime,
    files: [fileNamed("a.ts", SMALL, 3), fileNamed("docs/c.md", SMALL, 5)],
    links: [linkTo("link1.md", "file", 1)],
    mentions: [
      mentionOf("file", 0),
      mentionOf("file", 1, { fragment: 1, start: 2, span: 1 }),
      mentionOf("link", 0),
    ],
  });

const WORKSPACE_CONSTRUCTED = {
  ranges: [
    {
      name: "bad ranges and huge line numbers",
      enters: ["a bad range", "a huge line number"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 6)],
          mentions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((fragment) =>
            mentionOf("file", 0, { fragment, start: 2, span: 3 })
          ),
        }),
    },
    {
      name: "the other bad ranges and each range form",
      enters: ["a bad range"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 6)],
          mentions: [18, 19, 20, 0, 1, 2, 3].map((fragment) =>
            mentionOf("file", 0, { fragment, start: 2, span: 3, lower: fragment === 3 })
          ),
        }),
    },
  ],
  inside: [
    {
      name: "links out of the root, relative and absolute",
      enters: ["a link out of the root"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 3)],
          links: [
            linkTo("link1.md", "outside file"),
            linkTo("link2.ts", "outside file", 0, true),
            linkTo("linkdir", "outside dir"),
          ],
          mentions: [
            mentionOf("link", 0),
            mentionOf("link", 1),
            mentionOf("link", 2, { child: 1 }),
            mentionOf("file", 0),
          ],
        }),
    },
    {
      name: "spelled escapes and a path that leaves and comes back",
      enters: ["a spelled path out of the root", "a path that leaves and re-enters the root"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 3)],
          mentions: [
            ...[
              "../outside/secret.txt",
              "src/../../outside/secret.txt",
              "/etc/hostname",
              "~/x.txt",
              "C:\\x",
              "\\\\srv\\x",
            ].map((text) => fixedPath(text)),
            mentionOf("file", 0, { spelling: 5 }),
          ],
        }),
    },
    {
      name: "a spelled path out whose real path comes back in",
      enters: ["a spelled path out of the root"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 3)],
          mentions: [fixedPath("../outside/back/a.ts"), mentionOf("file", 0, { right: 1 })],
        }),
    },
    {
      name: "backslash paths on SSH",
      enters: ["a backslash path on SSH"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          runtime: "ssh",
          files: [fileNamed("src/b.tsx", SMALL, 3), fileNamed("src\\w.ts", SMALL, 2)],
          mentions: [
            mentionOf("file", 0, { spelling: 4 }),
            mentionOf("file", 1),
            fixedPath("../outside/secret.txt", { spelling: 4 }),
          ],
        }),
    },
    {
      name: "a name that starts with two dots",
      enters: ["a name that starts with .."],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("..notes.md", SMALL, 2)],
          mentions: [mentionOf("file", 0), mentionOf("file", 0, { spelling: 1 })],
        }),
    },
  ],
  regular: [
    {
      name: "a FIFO with no writer between two files",
      enters: ["a FIFO without a writer"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("a.ts", SMALL, 2),
            fileNamed("notes.txt", SMALL, 1, { kind: "fifo" }),
            fileNamed("docs/c.md", SMALL, 2),
          ],
          mentions: [mentionOf("file", 1), mentionOf("file", 0), mentionOf("file", 2)],
        }),
    },
    {
      name: "a FIFO with a writer and a link to it",
      enters: ["a FIFO with a writer"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("notes.txt", SMALL, 1, { kind: "fifo with a writer" }),
            fileNamed("a.ts", SMALL, 2),
          ],
          links: [linkTo("link1.md", "file", 0)],
          mentions: [mentionOf("file", 0), mentionOf("link", 0), mentionOf("file", 1)],
        }),
    },
    {
      name: "a directory, a link to one and the root",
      enters: ["a directory"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("src/b.tsx", SMALL, 2)],
          links: [linkTo("linkdir", "dir", 0)],
          mentions: [
            mentionOf("dir", 0),
            mentionOf("link", 0),
            fixedPath("./"),
            mentionOf("link", 0, { child: 1 }),
            mentionOf("file", 0),
          ],
        }),
    },
    {
      name: "a link to /dev/zero",
      enters: ["a link to /dev/zero"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 2)],
          links: [linkTo("link1.md", "/dev/zero")],
          mentions: [mentionOf("link", 0), mentionOf("file", 0)],
        }),
    },
  ],
  truth: [
    {
      name: "a line of euro signs across byte 4096",
      enters: ["a line cut inside a character"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", [unit("\u20AC", 2000), unit("a", 3)], 2)],
          mentions: [mentionOf("file", 0)],
        }),
    },
    {
      name: "a README with its own fence",
      enters: ["a file that holds a fence"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed(
              "docs/c.md",
              [unit("```", 1), unit("word ", 2), unit("`", 4), unit("</mux-file>", 1)],
              6
            ),
          ],
          mentions: [mentionOf("file", 0)],
        }),
    },
    {
      name: "an empty file with a range",
      enters: ["an empty file with a range"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 0)],
          mentions: [
            mentionOf("file", 0, { fragment: 1, start: 5, span: 4 }),
            mentionOf("file", 0),
          ],
        }),
    },
    {
      name: "a CRLF file ending in a newline",
      enters: ["a CRLF file"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("run.sh", SMALL, 3, { crlf: true, finalNewline: true })],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 2, span: 2 }),
          ],
        }),
    },
    {
      name: "names that need escaping",
      enters: ["a path attribute that needs escaping"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("R&D.md", SMALL, 1),
            fileNamed('q"t.md', SMALL, 1),
            fileNamed("<x>.md", SMALL, 1),
          ],
          mentions: [mentionOf("file", 0), mentionOf("file", 1), mentionOf("file", 2)],
        }),
    },
    ...[
      ["src/b.tsx", "l.yml", "x.YAML", "\u00E9/\u00FC.py", "s.css", "i.html"],
      ["j.js", "k.jsx", "m.go", "a.ts", "data.json", "docs/c.md"],
      ["run.sh", "lib/e.rs", "Makefile", ".env", "notes.txt"],
    ].map((names, index) => ({
      name: `files of every fence language, part ${index + 1}`,
      enters: [],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: names.map((name) => fileNamed(name, SMALL, 1)),
          mentions: names.map((_, which) => mentionOf("file", which)),
        }),
    })),
    {
      name: "files read over SSH",
      enters: [],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          runtime: "ssh",
          files: [fileNamed("a.ts", SMALL, 3), fileNamed("src/b.tsx", SMALL, 2)],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 1, { fragment: 1, start: 2, span: 0 }),
          ],
        }),
    },
    {
      name: "ranges deep in a file over 1 MB",
      enters: [],
      build: (generated: WorkspaceHistory): WorkspaceHistory => deepRanges(generated, "local"),
    },
    {
      name: "ranges over the chunk edges of a file over 1 MB",
      enters: [],
      build: chunkEdges,
    },
  ],
  budgets: [
    {
      name: "ten mentions that are no file, then two files",
      enters: ["more than ten mentions"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 2), fileNamed("lib/e.rs", SMALL, 2)],
          mentions: [
            ...[
              "../outside/secret.txt",
              "src/../../outside/secret.txt",
              "/etc/hostname",
              "~/x.txt",
              "C:\\x",
              "\\\\srv\\x",
              "missing.ts",
              "here",
              "types/node",
              "Component",
            ].map((text) => fixedPath(text)),
            mentionOf("file", 0),
            mentionOf("file", 1),
          ],
        }),
    },
    {
      name: "one file under three spellings",
      enters: ["a repeat under another spelling"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("src/b.tsx", SMALL, 3)],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { spelling: 1 }),
            mentionOf("file", 0, { spelling: 2 }),
          ],
        }),
    },
    {
      name: "a file over 1 MB with and without a range",
      enters: ["a file over 1 MB", "a file over 1 MB with a range"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("notes.txt", [unit("0123456789", 6), unit("word ", 9)], 3, {
              size: "over 1 MB",
            }),
          ],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 3, span: 4 }),
          ],
        }),
    },
    {
      name: "two files at the budget edge",
      enters: ["a block cut to fit the space left"],
      build: (generated: WorkspaceHistory): WorkspaceHistory => budgetEdge(generated, false),
    },
    {
      name: "a full budget, a long line that cannot fit and a short one that can",
      enters: ["a mention left out for space", "a block cut to fit the space left"],
      build: (generated: WorkspaceHistory): WorkspaceHistory => budgetEdge(generated, true),
    },
    {
      name: "a file of 600 lines",
      enters: ["more than 500 lines"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", [unit("a", 3)], 600)],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 50, span: 600 }),
          ],
        }),
    },
    {
      name: "a file of exactly 1 MB, with and without a range",
      enters: [],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("notes.txt", SMALL, 0, { size: "exactly 1 MB" })],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 3, span: 4 }),
          ],
        }),
    },
    {
      name: "files read over SSH, a repeat and a link",
      enters: ["a repeat under another spelling"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          runtime: "ssh",
          files: [fileNamed("a.ts", SMALL, 3), fileNamed("src/b.tsx", SMALL, 2)],
          links: [linkTo("link1.md", "file", 1)],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 1, { spelling: 1 }),
            mentionOf("file", 1),
            mentionOf("link", 0),
          ],
        }),
    },
    {
      name: "ranges deep in a file over 1 MB, over SSH",
      enters: ["a file over 1 MB with a range"],
      build: (generated: WorkspaceHistory): WorkspaceHistory => deepRanges(generated, "ssh"),
    },
    {
      name: "ranges over the chunk edges of a file over 1 MB",
      enters: ["a file over 1 MB with a range", "more than 500 lines"],
      build: chunkEdges,
    },
    {
      name: "a block of exactly 32 KB, then one that fills the space left to the byte",
      enters: ["a block cut to fit the space left"],
      // The second file's line length is searched so the block of empty lines after it, cut by
      // the space left, fills it to the byte; then a big file's note finds no room.
      build: (generated: WorkspaceHistory): WorkspaceHistory => {
        for (let last = 3700; last <= 4092; last++) {
          const history = workspace(generated, {
            files: roomFiles(last, [emptyLines(600)]),
            mentions: mentionsOfFiles(3),
          });
          const expected = modelWorkspace(resolveWorkspace(history));
          if (expected.results.length === 3 && blockBytes(expected) === MAX_TOTAL_BYTES)
            return {
              ...history,
              files: [...history.files, NOTE_FILE],
              mentions: mentionsOfFiles(4),
            };
        }
        return generated;
      },
    },
    {
      name: "a note that fills the space left to the byte",
      enters: ["a file over 1 MB"],
      // The second file's line length and the count of empty lines are searched so the blocks
      // leave exactly the bytes of the big file's note.
      build: (generated: WorkspaceHistory): WorkspaceHistory => {
        const note = utf8Bytes(bigFileNote("notes.txt"));
        for (let last = 3600; last <= 4092; last++) {
          const history = workspace(generated, {
            files: roomFiles(last, []),
            mentions: mentionsOfFiles(2),
          });
          const left =
            MAX_TOTAL_BYTES - blockBytes(modelWorkspace(resolveWorkspace(history))) - note;
          for (let empty = 380; empty < MAX_BLOCK_LINES; empty++) {
            const block = fitBlock(
              "a.ts",
              Array.from({ length: empty }, () => ""),
              1,
              Infinity
            );
            if (block !== null && utf8Bytes(block.block) === left)
              return {
                ...history,
                files: [...history.files, emptyLines(empty), NOTE_FILE],
                mentions: mentionsOfFiles(4),
              };
          }
        }
        return generated;
      },
    },
  ],
  binary: [
    {
      name: "a binary file between two text files",
      enters: ["a file that holds NUL"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("a.ts", SMALL, 3),
            fileNamed("docs/c.md", BINARY, 2),
            fileNamed("lib/e.rs", SMALL, 3),
          ],
          mentions: mentionsOfFiles(3),
        }),
    },
    {
      name: "ranges that leave out a small file's NUL",
      enters: ["a file that holds NUL", "a NUL outside the lines a mention names"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("docs/c.md", BINARY, 4), fileNamed("a.ts", SMALL, 3)],
          mentions: [
            mentionOf("file", 0, { fragment: 1, start: 1, span: 0 }),
            mentionOf("file", 0, { fragment: 2, start: 3 }),
            mentionOf("file", 1),
          ],
        }),
    },
    {
      name: "ranges and no range in a file over 1 MB of a and NUL lines",
      enters: [
        "a file that holds NUL",
        "a range of a file over 1 MB that holds NUL",
        "a file over 1 MB that holds NUL, with no range",
      ],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("notes.txt", BINARY, 0, { size: "over 1 MB" })],
          mentions: [
            mentionOf("file", 0, { fragment: 1, start: 1, span: 0 }),
            mentionOf("file", 0, { fragment: 2, start: 2 }),
            mentionOf("file", 0, { fragment: 1, start: 3, span: 3 }),
            mentionOf("file", 0),
          ],
        }),
    },
  ],
  fileState: [
    {
      name: "file states from whole files, a range and a link",
      enters: [
        "a whole file's block",
        "a range of a file read whole",
        "a file's block through a link",
      ],
      build: (generated: WorkspaceHistory): WorkspaceHistory => fileStates(generated, "local"),
    },
    {
      name: "file states over SSH",
      enters: [
        "a whole file's block",
        "a range of a file read whole",
        "a file's block through a link",
      ],
      build: (generated: WorkspaceHistory): WorkspaceHistory => fileStates(generated, "ssh"),
    },
    {
      name: "file states from a file over 1 MB and one of exactly 1 MB",
      enters: ["a range of a file over 1 MB, which records no state", "a whole file's block"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [NOTE_FILE, fileNamed("x.YAML", SMALL, 0, { size: "exactly 1 MB" })],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 2, span: 1 }),
            mentionOf("file", 1),
          ],
        }),
    },
    {
      name: "file states beside the note on mentions past the cap",
      enters: ["a whole file's block", "a note on mentions past the cap, which names no path"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [fileNamed("a.ts", SMALL, 3), fileNamed("docs/c.md", SMALL, 2)],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 1),
            ...[
              "missing.ts",
              "here",
              "types/node",
              "Component",
              "~/x.txt",
              "C:\\x",
              "\\\\srv\\x",
              "/etc/hostname",
              "../outside/secret.txt",
              "src/../../outside/secret.txt",
            ].map((text) => fixedPath(text)),
          ],
        }),
    },
  ],
  closed: [
    {
      name: "reads that stop at 1 MB and at a range's end",
      enters: ["a read stopped at 1 MB", "a read stopped at a range's end"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            NOTE_FILE,
            fileNamed("x.YAML", SMALL, 0, { size: "exactly 1 MB" }),
            fileNamed("a.ts", SMALL, 3),
          ],
          mentions: [
            mentionOf("file", 0),
            mentionOf("file", 0, { fragment: 1, start: 2, span: 1 }),
            mentionOf("file", 1),
            mentionOf("file", 2),
          ],
        }),
    },
    {
      name: "reads that fail: FIFOs, a directory and a link to one",
      enters: ["a read that fails"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          files: [
            fileNamed("a.ts", SMALL, 3),
            fileNamed("src/b.tsx", SMALL, 1, { kind: "fifo with a writer" }),
            fileNamed("notes.txt", SMALL, 1, { kind: "fifo" }),
          ],
          links: [linkTo("linkdir", "dir")],
          mentions: [
            mentionOf("file", 1),
            mentionOf("file", 2),
            mentionOf("dir", 0),
            mentionOf("link", 0),
            mentionOf("file", 0),
          ],
        }),
    },
  ],
  local: [
    {
      name: "files and links on the local runtime",
      enters: ["a local mention checked once links are followed"],
      build: (generated: WorkspaceHistory): WorkspaceHistory =>
        workspace(generated, {
          runtime: "local",
          files: [fileNamed("a.ts", SMALL, 3), fileNamed("docs/c.md", SMALL, 2)],
          links: [linkTo("link1.md", "file", 1), linkTo("linkdir", "outside dir")],
          mentions: [
            mentionOf("file", 0),
            mentionOf("link", 0),
            mentionOf("link", 1, { child: 1 }),
            fixedPath("missing.ts"),
          ],
        }),
    },
  ],
};

const workspaceHistories = (own: keyof typeof WORKSPACE_STATES) => ({
  arbitrary: workspaceHistory,
  runs: 20,
  fixedSeeds: [1],
  bases: 2,
  states: WORKSPACE_STATES[own],
  measured: measuredBesides(WORKSPACE_STATES[own]),
  constructed: WORKSPACE_CONSTRUCTED[own],
});
const workspaceReach = (_plan: WorkspacePlan, _trace: unknown, expected: WorkspaceExpected) => [
  ...expected.met,
];

/** The call's results, or the verdict of the law a hang, a runaway read or a throw breaks. */
function workspaceResults(
  observations: Observations
): { value: ResultRecord[] } | { verdict: Verdict } {
  const call = observed(observations, "materialize") as CallRecord | undefined;
  if (call === undefined)
    return { verdict: violation("materialize", "the driver recorded no result", L_REGULAR) };
  if (!call.settled)
    return {
      verdict: violation(
        "materialize",
        `materializeFileAtMentions did not settle: after ${DEADLINE_MS} ms a read waited on a FIFO, or the call ran ${SLOW_DEADLINE_MS} ms more`,
        L_REGULAR
      ),
    };
  const over = (observed(observations, "over bound") as string[] | undefined) ?? [];
  if (over.length > 0)
    return {
      verdict: violation(
        "materialize",
        `a read of ${over[0]} ran past ${READ_BOUND} bytes`,
        L_REGULAR
      ),
    };
  const outcome = call.outcome!;
  if ("threw" in outcome)
    return {
      verdict: violation(
        "materialize",
        `materializeFileAtMentions rejected: ${outcome.threw}`,
        L_NO_THROW
      ),
    };
  if (!Array.isArray(outcome.returned))
    return {
      verdict: violation(
        "materialize",
        `materializeFileAtMentions resolved to ${String(outcome.returned)}, not a list`,
        L_NO_THROW
      ),
    };
  return { value: outcome.returned };
}
const tokensWith = (expected: WorkspaceExpected, plan: WorkspacePlan, fates: readonly Fate[]) =>
  new Set(
    plan.mentions
      .filter((_, index) => fates.includes(expected.fates[index]))
      .map((mention) => mention.token)
  );
function noBlockFor(
  results: readonly ResultRecord[],
  tokens: ReadonlySet<string>,
  law: string,
  why: string
): Verdict | undefined {
  const injected = results.find((result) => tokens.has(result.token));
  return injected
    ? violation("materialize", `@${injected.token} injected a block though ${why}`, law, {
        actual: injected.block,
        expected: "no block",
      })
    : undefined;
}
const isNote = (block: string): boolean => block.includes(' omitted="') && block.endsWith(" />");
function shownLines(block: string): number | null {
  if (isNote(block)) return null;
  const label = /^<mux-file path="[^"]*" range="(?:L(\d+)-L(\d+)|empty)"/.exec(block);
  if (label === null) return -1;
  return label[1] === undefined ? 0 : Number(label[2]) - Number(label[1]) + 1;
}
/** The content of a block: the lines between its fences. */
function blockContent(block: string): string[] {
  const lines = block.split("\n");
  return lines.slice(2, -2);
}

oracleProperty({
  id: "at-mentions-range-fragments",
  owns: [
    "src/common/utils/atMentions.ts#extractAtMentions",
    "src/node/services/fileAtMentions.ts#materializeFileAtMentions",
  ],
  law: {
    statement:
      "For every typed mention with a # fragment, the mention has a range exactly when the fragment (all of the text after the first #) is L<s>-<e>, L<s> or L<s>-L<e> (L in either case, decimal digits of any length, 1 ≤ s ≤ e, L<s> meaning lines s to s). Otherwise it has a rangeError, and materializeFileAtMentions injects nothing for it. An empty fragment is no fragment.",
    authority: `atMentions.ts parseRange and AtMention.rangeError ("a #... fragment was present but not a supported #Lx-y range"); atMentions.test.ts; commit 8bb9f15b2 ("skip unresolved/invalid @mentions so pasted text stays verbatim"). ${DECISION}, AM6: accept #L10 and #L10-L20.`,
    limits: "The rangeError's text is not judged, only that it is a non-empty string.",
  },
  histories: workspaceHistories("ranges"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (plan, observations, expected) => {
    const extracted = returnedOrThrew<ReturnType<typeof extractAtMentions>>(
      observations,
      "extractAtMentions",
      L_RANGES
    );
    if ("verdict" in extracted) return extracted.verdict;
    const read = extracted.value.map((mention) => ({
      token: mention.token,
      path: mention.path,
      ...(mention.range === undefined ? {} : { range: mention.range }),
      ...(mention.rangeError === undefined
        ? {}
        : {
            rangeError:
              typeof mention.rangeError === "string" && mention.rangeError !== ""
                ? true
                : mention.rangeError,
          }),
    }));
    const verdict = differs(
      "extractAtMentions",
      L_RANGES,
      read,
      expected.extracted,
      "a fragment reads as another range than it names"
    );
    if (verdict) return verdict;
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    return (
      noBlockFor(
        results.value,
        tokensWith(expected, plan, ["bad range"]),
        L_RANGES,
        "its fragment is no range"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "a start of zero reads as a range",
      law: L_RANGES,
      history: { constructed: "bad ranges and huge line numbers" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "extractAtMentions"
            ? {
                ...observation,
                value: {
                  returned: (
                    observation.value as { returned: ReturnType<typeof extractAtMentions> }
                  ).returned.map((mention) =>
                    mention.rangeError === undefined
                      ? mention
                      : {
                          token: mention.token,
                          path: mention.path,
                          range: { startLine: 0, endLine: 3 },
                        }
                  ),
                },
              }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "at-mentions-reads-stay-inside",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      "For every workspace tree and message, every path materializeFileAtMentions passes to the runtime's stat or readFile, and every resolvedPath it returns, lies under the workspace root once links are followed. A mention whose path lies outside the root, as spelled or once links are followed, injects nothing.",
    authority: `${PLAN} ("ensure paths stay inside the workspace root (no .. traversal)", "Path must resolve within the workspace root after normalization"); fileAtMentions.ts resolveWorkspaceFilePath; agentSandbox/fileToolSandbox.ts, which checks the real path. ${DECISION}, AM1: containment follows links (the real path lies under the real root, and a link out injects nothing).`,
    limits: `Links sit at the root and point to a root entry, outside or nowhere, and one link outside the root points back to it. A path the runtime resolves to nothing (through a file, or dangling) lies nowhere and is allowed. The oracle runs under Node; Bun 1.4.3's fs.realpath treats \`\\\` as a separator on Linux, so under Bun the containment check can judge a different file than the read opens (a link named a\\b is judged as a/b), which this law does not see (#8270; ${DELEGATED_DECISION}: a limit, not a law, while every shipped runtime is Node).`,
  },
  histories: workspaceHistories("inside"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    const io = (observed(observations, "io") as string[] | undefined) ?? [];
    const returned = results.value
      .map((result) => result.resolvedPath)
      .filter((target) => target !== "");
    for (const target of [...io, ...returned]) {
      if (typeof target !== "string")
        return violation(
          "materialize",
          `production returned a resolvedPath that is no path: ${String(target)}`,
          L_INSIDE
        );
      const location = lexicalLocation(target);
      const real =
        location === "outside"
          ? "outside"
          : location === "root"
            ? "dir"
            : resolveReal(plan, location.inside).kind;
      if (real === "outside")
        return violation(
          "io",
          `production reached ${target}, which lies outside the root`,
          L_INSIDE,
          {
            actual: target,
            expected: "a path under the root",
          }
        );
    }
    return (
      noBlockFor(
        results.value,
        tokensWith(expected, plan, ["outside"]),
        L_INSIDE,
        "its path lies outside the root"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "a read through a link out of the root",
      law: L_INSIDE,
      history: { constructed: "links out of the root, relative and absolute" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "io"
            ? { ...observation, value: [...(observation.value as string[]), "link1.md"] }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "at-mentions-regular-files-only",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      "For every message that mentions a FIFO (with a writer or without), a device, a directory or a link to one of these, materializeFileAtMentions settles before the deadline, no read passes the driver's byte bound, it injects nothing for that entry, and the other mentions get the blocks they would get without it.",
    authority: `Runtime.ts ReadFileOptions.requireRegularFile ("a plain open() of a FIFO with no writer blocks in the kernel"); streamUtils.ts streamToStringWithByteCeiling ("an unbounded drain of /dev/zero never terminates"); ${PLAN} ("handle binary/huge files safely"). ${DECISION}, AM2: skip non-regular files with a regular-file check and a 1 MB byte cap on the read, so the call always finishes.`,
    limits: `The deadline is ${DEADLINE_MS} ms of wall time, or ${SLOW_DEADLINE_MS} ms more when no read waits on a FIFO by then (a slow host is no parked call); the bound is ${READ_BOUND} bytes a read. A device is reached only through a link, which also leaves the root.`,
  },
  histories: workspaceHistories("regular"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    return (
      noBlockFor(
        results.value,
        tokensWith(expected, plan, ["not regular"]),
        L_REGULAR,
        "it names no regular file"
      ) ??
      differs(
        "materialize",
        L_REGULAR,
        results.value.map((result) => result.token),
        expected.results.map((result) => result.token),
        "a mention beside a non-regular entry lost or gained its block"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the call parks on a FIFO",
      law: L_REGULAR,
      history: { constructed: "a FIFO with no writer between two files" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "materialize"
            ? { ...observation, value: { settled: false } }
            : observation
        ),
    },
    {
      name: "a FIFO's data is injected",
      law: L_REGULAR,
      history: { constructed: "a FIFO with a writer and a link to it" },
      corrupt: (trace, plan) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "materialize") return observation;
          const call = observation.value as {
            settled: true;
            outcome: { returned: ResultRecord[] };
          };
          const fake = {
            token: plan.mentions[0].token,
            block: "fifo data",
            resolvedPath: plan.mentions[0].path,
          };
          return {
            ...observation,
            value: { settled: true, outcome: { returned: [fake, ...call.outcome.returned] } },
          };
        }),
    },
  ],
});

oracleProperty({
  id: "at-mentions-block-tells-the-truth",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      'For every mention that injects a file block, the block is <mux-file path="<the mention\'s path, with & < > " escaped>" range="L<s>-L<e>"[ truncated="true"]>, a fence of backticks longer than every backtick run in the lines it may show (at least three) followed by the language the extension table names, the file\'s lines s to e (split on \\n, a trailing \\r dropped), each one whole or, when over 4,096 bytes, its longest prefix of whole characters within 4,096 bytes, the fence again, and </mux-file>, joined by \\n. s is the requested start, or 1; range="empty" when no lines are shown; truncated="true" appears exactly when the lines shown are not all of s to min(end, line count) in full.',
    authority: `${PLAN} ("inclusive lines 1..30", the truncated="true" example, the \`\`\`ts fence for src/foo.ts); fileAtMentions.ts MAX_LINE_BYTES and takeLinesWithinByteLimit ("rather than producing a partial multi-byte string"); fileAtMentions.test.ts. ${DECISION}, AM4: line cuts on whole characters. AM8: a fence longer than any backtick run in the file, and an escaped path attribute. AM10: the extension table (ts, tsx, js, jsx, json, md, yml and yaml as yaml, sh, py, go, rs, css, html; any other extension, none).`,
    limits:
      'A file holds valid UTF-8; one that holds NUL injects no block ("binary files inject nothing"). Which mentions inject a block, and how many lines it shows, is "budgets and caps"; this law judges the text of each block that both production and the model show.',
  },
  histories: workspaceHistories("truth"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (_plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    for (const result of results.value) {
      const owed = expected.results.find(
        (each) => each.token === result.token && each.shown !== null
      );
      if (owed === undefined || isNote(result.block)) continue;
      const verdict = differs(
        "materialize",
        L_TRUTH,
        result.block,
        owed.block,
        `the block for @${result.token} is not the file's own lines`
      );
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the label names a line the block does not show",
      law: L_TRUTH,
      history: { constructed: "a CRLF file ending in a newline" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "materialize") return observation;
          const call = observation.value as {
            settled: true;
            outcome: { returned: ResultRecord[] };
          };
          return {
            ...observation,
            value: {
              settled: true,
              outcome: {
                returned: call.outcome.returned.map((result) => ({
                  ...result,
                  block: result.block.replace(
                    /range="L(\d+)-L(\d+)"/,
                    (_all, start: string, end: string) => `range="L${start}-L${Number(end) + 1}"`
                  ),
                })),
              },
            },
          };
        }),
    },
  ],
});

oracleProperty({
  id: "at-mentions-budgets-and-caps",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement: `For every message and tree: the blocks total at most 64 KB; each block's content is at most 32 KB and 500 lines; at most the first ${MAX_MENTIONS} distinct mentions are attempted, valid or not, and when more remain one note counts them; a mention that names the same path once . and .. resolve, and the same lines, as an earlier one injects nothing; a file over 1 MB injects a note naming it, unless the mention names a line range, which gets those lines; and each block shows as many lines as fit the space left with its truncated note counted, so a mention is left out for space only when the space left cannot hold its block with one line, and the mentions after it still get theirs.`,
    authority: `fileAtMentions.ts MAX_MENTION_FILES, MAX_TOTAL_BYTES ("64KB across all injected files"), MAX_BYTES_PER_FILE, MAX_LINES_PER_FILE; commit 607d13f22 (the cap counts attempted mentions); commit c3740643c ("Deduplicate mention tokens"); ${PLAN} ("Clear truncation/error messaging so users learn to use ranges"). ${DECISION}, AM3: count the truncated note in the size, cut to fit, keep going with later small files. AM5: a short note for files over 1 MB and for mentions past the cap, ranges on big files allowed. AM8: dedupe by resolved path.`,
    limits:
      "A note's text is the model's (bigFileNote, capNote). A link and its target are two paths, so both may inject.",
  },
  histories: workspaceHistories("budgets"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (_plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    const total = results.value.reduce((sum, result) => sum + utf8Bytes(result.block), 0);
    if (total > MAX_TOTAL_BYTES)
      return violation(
        "materialize",
        `the blocks total ${total} bytes, over ${MAX_TOTAL_BYTES}`,
        L_BUDGETS
      );
    for (const result of results.value) {
      if (isNote(result.block)) continue;
      const content = blockContent(result.block);
      if (
        utf8Bytes(content.join("\n")) > MAX_BLOCK_CONTENT_BYTES ||
        content.length > MAX_BLOCK_LINES
      )
        return violation(
          "materialize",
          `the block for @${result.token} holds more than 32 KB or 500 lines`,
          L_BUDGETS
        );
    }
    return (
      differs(
        "materialize",
        L_BUDGETS,
        results.value.map((result) => ({
          token: result.token,
          shown: shownLines(result.block),
          note: isNote(result.block) ? result.block : null,
        })),
        expected.results.map((result) => ({
          token: result.token,
          shown: result.shown,
          note: result.shown === null ? result.block : null,
        })),
        "the mentions injected, or the lines each shows, are not the ones the budgets allow"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "an eleventh mention is read",
      law: L_BUDGETS,
      history: { constructed: "ten mentions that are no file, then two files" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "materialize") return observation;
          const block =
            '<mux-file path="a.ts" range="L1-L2">\n```ts\nword word word \naaaaa\n```\n</mux-file>';
          return {
            ...observation,
            value: {
              settled: true,
              outcome: { returned: [{ token: "a.ts", block, resolvedPath: "a.ts" }] },
            },
          };
        }),
    },
  ],
});

oracleProperty({
  id: "at-mentions-binary-files",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement: `For every mention of a regular file that holds a NUL byte (anywhere in it when the file is at most 1 MB; for a range in a file over 1 MB, in the range's lines, of which the first ${MAX_BLOCK_LINES + 1} are read), materializeFileAtMentions returns nothing for it: no block and no note, so the mention stays plain text in the message. It still counts as one of the ${MAX_MENTIONS} mentions read, and every other mention gets what it would get if this one named a missing file. A mention without a range of a file over 1 MB gets the size note, NUL or not.`,
    authority: `${PLAN} ("Read file (utf-8); detect binary (NUL bytes) and skip"); ${BASE}, whose \`content.includes("\\u0000")\` skips the mention as it skips an unreadable one. ${DELEGATED_DECISION}: a file that holds NUL is not inlined as text, and what it yields instead is what the code yields today.`,
    limits: `The plan's "clear note" for a binary file is not owed: the expansion before this rewrite skipped it silently, and so does this one. A NUL past the first ${MAX_BLOCK_LINES + 1} lines of a range in a file over 1 MB goes unseen; a generated file repeats a body of at most four lines, so no history puts one only there.`,
  },
  histories: workspaceHistories("binary"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    if (!expected.fates.includes("binary")) return pass;
    return (
      noBlockFor(
        results.value,
        tokensWith(expected, plan, ["binary"]),
        L_BINARY,
        "its file holds NUL"
      ) ??
      differs(
        "materialize",
        L_BINARY,
        results.value.map((result) => result.token),
        expected.results.map((result) => result.token),
        "a mention beside a binary file lost or gained its block"
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a binary file's lines are injected",
      law: L_BINARY,
      history: { constructed: "a binary file between two text files" },
      corrupt: (trace, plan) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "materialize") return observation;
          const call = observation.value as {
            settled: true;
            outcome: { returned: ResultRecord[] };
          };
          const [first, ...rest] = call.outcome.returned;
          const fake: ResultRecord = {
            token: plan.mentions[1].token,
            block:
              '<mux-file path="docs/c.md" range="L1-L2">\n```md\naaa\n\u0000\u0000\n```\n</mux-file>',
            resolvedPath: plan.mentions[1].path,
            content: null,
            modifiedTimeMs: null,
          };
          return {
            ...observation,
            value: { settled: true, outcome: { returned: [first, fake, ...rest] } },
          };
        }),
    },
  ],
});

oracleProperty({
  id: "at-mentions-recorded-file-state",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      "For every result materializeFileAtMentions returns, the file state it hands AgentSession for later change notices is its own read's: a block from a file read whole (at most 1 MB, with a range or without) carries as resolvedPath the path the mention spells, resolved against the root (a link's own path, not its target's), with that file's whole content and its modification time in ms; a block of a range in a file over 1 MB, which reads only some of its lines, and a note carry neither content nor a modification time; and the note on mentions past the cap names no path (resolvedPath \"\").",
    authority: `${BASE}: MaterializedFileMention's resolvedPath, content and modifiedTimeMs ("for recordFileState") and its JSDoc ("File changes are detected via recordFileState and surfaced as <system-file-update> notices"); MaterializedFileMention.resolvedPath, a string ("" for the note on mentions past the cap); agentSession.ts materializeFileAtMentionsSnapshot, which records { content, timestamp: modifiedTimeMs } at resolvedPath when both are set. ${DELEGATED_DECISION}: the state recorded for a mention is the content and modification time its expansion read, not values from an earlier or later read.`,
    limits:
      "The tree does not change while a call runs, so the law cannot tell a stat taken before the read from one taken after it: it judges that the state is this file's content, read whole, with this file's time. Content is compared by its SHA-256 digest. Which results there are, and whether each is a block or a note, is \"budgets and caps\".",
  },
  histories: workspaceHistories("fileState"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (_plan, observations, expected) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    for (const result of results.value) {
      const owed = expected.results.find((each) => each.token === result.token);
      if (owed === undefined || isNote(result.block) !== (owed.shown === null)) continue;
      const verdict = differs(
        "materialize",
        L_STATE,
        {
          resolvedPath: result.resolvedPath,
          content: result.content,
          modifiedTimeMs: result.modifiedTimeMs,
        },
        {
          resolvedPath: owed.resolvedPath,
          content: owed.content,
          modifiedTimeMs: owed.modifiedTimeMs,
        },
        `the file state for ${result.token === "" ? "the note on mentions past the cap" : `@${result.token}`} is not the one its read gave`
      );
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the recorded time is a second after the file's",
      law: L_STATE,
      history: { constructed: "file states from whole files, a range and a link" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "materialize") return observation;
          const call = observation.value as {
            settled: true;
            outcome: { returned: ResultRecord[] };
          };
          return {
            ...observation,
            value: {
              settled: true,
              outcome: {
                returned: call.outcome.returned.map((result) => ({
                  ...result,
                  modifiedTimeMs:
                    typeof result.modifiedTimeMs === "number"
                      ? result.modifiedTimeMs + 1000
                      : result.modifiedTimeMs,
                })),
              },
            },
          };
        }),
    },
  ],
});

oracleProperty({
  id: "at-mentions-reads-closed",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      "For every message and tree, every read materializeFileAtMentions opens through the runtime's readFile has, by the time the call settles, ended at the file's end, failed, or been cancelled: a read that stops early, at the 1 MB cap or at the end of a range's lines, cancels its stream.",
    authority: `streamUtils.ts streamToStringWithByteCeiling ("Cancel the reader to stop the underlying source", "closes file handles / infinite device streams"). ${DELEGATED_DECISION}: a read that stops early (at a cap or on an error) cancels or closes its stream, checked by counting the reads left open, not by timing.`,
    limits:
      "A read is judged at the stream the runtime's readFile returns; what the runtime does on cancel (closing its file handle) is the runtime's. A call that does not settle is \"regular files only, and every call finishes\".",
  },
  histories: workspaceHistories("closed"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (_plan, observations) => {
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    const reads = (observed(observations, "reads") as ReadRecord[] | undefined) ?? [];
    const open = reads.find((read) => read.state === "open");
    return open
      ? violation(
          "reads",
          `the read of ${open.target} was still open when the call settled`,
          L_CLOSED,
          { actual: reads, expected: "every read ended, failed or cancelled" }
        )
      : pass;
  },
  calibrations: [
    {
      name: "a read stopped at 1 MB is left open",
      law: L_CLOSED,
      history: { constructed: "reads that stop at 1 MB and at a range's end" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "reads"
            ? {
                ...observation,
                value: (observation.value as ReadRecord[]).map((read, index) =>
                  index === 0 ? { ...read, state: "open" } : read
                ),
              }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "at-mentions-local-runs-no-command",
  owns: ["src/node/services/fileAtMentions.ts#materializeFileAtMentions"],
  law: {
    statement:
      "For every message and tree on the host-local runtime, materializeFileAtMentions runs no command through the runtime's exec: it follows links, stats and reads with the host's own file calls.",
    authority: `${DELEGATED_DECISION}: the host-local expansion spawns no process. Its reasons: ${BASE} used only stat and readFile and never spawned one, and a spawn would add a login-shell launch to every send.`,
    limits:
      "Remote and SSH runtimes are outside this law. It counts the commands run through the exec of the runtime production is given, not processes that Node or the runtime start on their own.",
  },
  histories: workspaceHistories("local"),
  resolve: resolveWorkspace,
  reached: workspaceReach,
  model: modelWorkspace,
  driver: driveWorkspace,
  check: (plan, observations) => {
    if (plan.runtime !== "local") return pass;
    const spawned = observed(observations, "spawned");
    return spawned === 0
      ? pass
      : violation(
          "spawned",
          `production ran ${String(spawned)} commands through the local runtime's exec`,
          L_NO_COMMAND,
          { actual: spawned, expected: 0 }
        );
  },
  calibrations: [
    {
      name: "a command runs on the local runtime",
      law: L_NO_COMMAND,
      history: { constructed: "files and links on the local runtime" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "spawned" ? { ...observation, value: 1 } : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "no throw, same answer twice": any string to the parser, any message and tree to the backend
// ---------------------------------------------------------------------------------------------

// Atoms that reach the scan's edges: @, #, backticks, a backslash, dots, separators, a range,
// NUL, lone surrogates, astral characters, a URL's scheme, emphasis, and any other code point.
const TEXT_ATOMS = [
  "@",
  "#",
  "`",
  "```",
  "\\",
  "..",
  "/",
  " ",
  "\n",
  "L1-3",
  "\u0000",
  "\uD800",
  "\uDC00",
  "\u00E9",
  "\u{1F600}",
  "https://",
  "_",
  "*",
  "~~",
  "\u200B",
  "\u3002",
];
type AnyHistory =
  | { kind: "text"; atoms: (number | string)[] }
  | { kind: "workspace"; workspace: WorkspaceHistory };
type AnyPlan = { kind: "text"; text: string } | { kind: "workspace"; plan: WorkspacePlan };
const anyHistory: fc.Arbitrary<AnyHistory> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("text" as const),
      atoms: fc.array(
        fc.oneof(
          fc.nat({ max: TEXT_ATOMS.length - 1 }),
          fc.string({ unit: "binary", maxLength: 3 })
        ),
        {
          maxLength: 24,
        }
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("workspace" as const), workspace: workspaceHistory }),
  }
);
const resolveAny = (history: AnyHistory): AnyPlan =>
  history.kind === "text"
    ? {
        kind: "text",
        text: history.atoms
          .map((atom) => (typeof atom === "number" ? TEXT_ATOMS[atom] : atom))
          .join(""),
      }
    : { kind: "workspace", plan: resolveWorkspace(history.workspace) };
const parseTwice = (text: string) =>
  [0, 1].map(() =>
    attempt(() => ({
      mentions: extractAtMentions(text),
      cursors: Array.from({ length: text.length + 1 }, (_, cursor) =>
        findAtMentionAtCursor(text, cursor)
      ),
    }))
  );

oracleProperty({
  id: "at-mentions-no-throw",
  owns: [
    "src/common/utils/atMentions.ts#extractAtMentions",
    "src/common/utils/atMentions.ts#findAtMentionAtCursor",
    "src/node/services/fileAtMentions.ts#materializeFileAtMentions",
  ],
  law: {
    statement:
      "For every string, extractAtMentions returns without throwing, and so does findAtMentionAtCursor at every cursor in [0, length]; the same input gives the same output. For every message and tree, materializeFileAtMentions resolves and never rejects, and two calls on an unchanged tree return the same blocks.",
    authority: `AGENTS.md ("invalid persisted state ... is sanitized or filtered at load/request time, never allowed to brick a workspace"); ${PLAN} ("Missing/unreadable file → ... (don't throw)").`,
    limits:
      "A cursor out of [0, length] or not an integer is outside the domain. A tree changes only between histories.",
  },
  histories: {
    arbitrary: anyHistory,
    runs: 120,
    fixedSeeds: [1],
    bases: 2,
    measured: ALL_WORKSPACE_STATES,
    constructed: [
      {
        name: "lone surrogates around an @",
        enters: [],
        build: (): AnyHistory => ({ kind: "text", atoms: [12, 0, 13, 1, 9, 0, 11, 2, 0] }),
      },
    ],
  },
  resolve: resolveAny,
  reached: (plan) => (plan.kind === "workspace" ? [...modelWorkspace(plan.plan).met] : []),
  model: () => null,
  driver: async (plan, observe) => {
    if (plan.kind === "text") {
      observe("parse", parseTwice(plan.text));
      return;
    }
    await driveWorkspaceCalls(plan.plan, observe, true);
  },
  check: (plan, observations) => {
    if (plan.kind === "text") {
      const [first, second] = observed(observations, "parse") as Outcome<unknown>[];
      if ("threw" in first)
        return violation("parse", `the parser threw ${first.threw}`, L_NO_THROW);
      return (
        differs(
          "parse",
          L_NO_THROW,
          second,
          first,
          "the same text parsed twice gave two answers"
        ) ?? pass
      );
    }
    const results = workspaceResults(observations);
    if ("verdict" in results) return results.verdict;
    const again = observed(observations, "again") as CallRecord | undefined;
    if (again?.outcome === undefined) return pass;
    if ("threw" in again.outcome)
      return violation("again", `the second call rejected: ${again.outcome.threw}`, L_NO_THROW);
    return (
      differs(
        "again",
        L_NO_THROW,
        again.outcome.returned,
        results.value,
        "a second call on the unchanged tree returned other blocks"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "the parser throws on a lone surrogate",
      law: L_NO_THROW,
      history: { constructed: "lone surrogates around an @" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: [{ threw: "RangeError: lone surrogate" }, { threw: "RangeError: lone surrogate" }],
        })),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "the scan finishes in bounded time": long adversarial messages to the parser
// ---------------------------------------------------------------------------------------------

const L_SCAN_TIME = "the scan finishes in bounded time";
// The most a message holds, in UTF-16 units, and the time each scan of it may take.
const MAX_SCAN_UNITS = 1024 * 1024;
const SCAN_BOUND_MS = 2000;
// A run this long, or this many repeats, is what a law-breaking scan pays for.
const LONG_RUN = 64 * 1024;
const MANY = 10_000;
// The shapes that cost a scan the most: a run of letters and one of scheme characters (a URL's
// scheme), the `://` that ends a scheme, code spans and fences, URLs, mentions bare, dense and
// in emphasis, and a non-ASCII letter.
const SCAN_UNITS = [
  "x",
  "a1+.-",
  "://",
  "`a` ",
  "```\n@a\n```\n",
  "http://x.com/@me ",
  "@",
  "@a.ts,",
  " @",
  "**@a** ",
  "\u00E9",
];
const SPAN_UNITS = new Set(["`a` ", "```\n@a\n```\n"]);
const MENTION_UNITS = new Set(["@", "@a.ts,", " @", "**@a** "]);
interface ScanPiece {
  unit: number;
  repeat: number;
}
interface ScanHistory {
  pieces: ScanPiece[];
}
// Generated messages stay small; a rare piece runs to the most a message holds.
const scanHistory: fc.Arbitrary<ScanHistory> = fc.record({
  pieces: fc.array(
    fc.record({
      unit: fc.nat({ max: SCAN_UNITS.length - 1 }),
      repeat: fc.oneof(
        { weight: 30, arbitrary: fc.integer({ min: 1, max: 2000 }) },
        { weight: 1, arbitrary: fc.integer({ min: 1, max: MAX_SCAN_UNITS }) }
      ),
    }),
    { minLength: 1, maxLength: 3 }
  ),
});
interface ScanPlan {
  text: string;
  /** Each piece's unit and how many units of text it holds. */
  pieces: { unit: string; length: number }[];
}
/** The pieces in order, each cut to the room left in a message of MAX_SCAN_UNITS. */
function resolveScan(history: ScanHistory): ScanPlan {
  let text = "";
  const pieces: ScanPlan["pieces"] = [];
  for (const piece of history.pieces) {
    const unit = SCAN_UNITS[piece.unit];
    const room = MAX_SCAN_UNITS - text.length;
    const added = unit.repeat(Math.min(piece.repeat, Math.ceil(room / unit.length))).slice(0, room);
    text += added;
    pieces.push({ unit, length: added.length });
  }
  return { text, pieces };
}
function scanReach(plan: ScanPlan): string[] {
  const met: string[] = [];
  const has = (
    units: (unit: string) => boolean,
    enough: (piece: ScanPlan["pieces"][number]) => boolean
  ) => plan.pieces.some((piece) => units(piece.unit) && enough(piece));
  const long = (piece: ScanPlan["pieces"][number]) => piece.length >= LONG_RUN;
  const many = (piece: ScanPlan["pieces"][number]) => piece.length / piece.unit.length >= MANY;
  if (plan.text.length >= 1_000_000) met.push("a 1 MB message");
  if (has((unit) => unit === "x" || unit === "\u00E9", long)) met.push("a long run of letters");
  if (has((unit) => unit === "a1+.-", long)) met.push("a long run of scheme characters");
  if (has((unit) => SPAN_UNITS.has(unit), many)) met.push("many code spans");
  if (has((unit) => unit.startsWith("http"), many)) met.push("many URLs");
  if (has((unit) => MENTION_UNITS.has(unit), many)) met.push("many mentions");
  if (new Set(plan.pieces.filter(long).map((piece) => piece.unit)).size > 1)
    met.push("a mix of long pieces");
  return met;
}
const scanOf = (...pieces: [string, number][]): ScanHistory => ({
  pieces: pieces.map(([unit, repeat]) => ({ unit: SCAN_UNITS.indexOf(unit), repeat })),
});
const SCANS = ["extractAtMentions", "findAtMentionAtCursor"] as const;

oracleProperty({
  id: "at-mentions-scan-time",
  owns: [
    "src/common/utils/atMentions.ts#extractAtMentions",
    "src/common/utils/atMentions.ts#findAtMentionAtCursor",
  ],
  law: {
    statement: `For every message up to 1 MB built from the adversarial shapes (long letter or scheme-char runs, many code spans, many URLs, many @, and their mixes), extractAtMentions and findAtMentionAtCursor at a cursor near the end each finish within ${SCAN_BOUND_MS / 1000} s.`,
    authority: `${DELEGATED_DECISION}. Its reasons: the composer scans the message on every keystroke (useComposerSuggestions, through findAtMentionAtCursor) and every send scans it (materializeFileAtMentions), AGENTS.md ("UX must be fast, responsive, predictable"), and agentSession.tokenBudget.test.ts sends messages of 350 KB.`,
    limits: `It bounds the at-mention scan only, not the composer's render. It is not a precise complexity claim: ${SCAN_BOUND_MS / 1000} s is about 25 times the measured linear cost of a 1 MB scan and far below a quadratic scan's tens of seconds, so host load cannot flip a verdict. 1 MB is ${MAX_SCAN_UNITS} UTF-16 units; a message is at most three pieces, each one shape repeated.`,
  },
  histories: {
    arbitrary: scanHistory,
    runs: 20,
    fixedSeeds: [1],
    // A constructed message ignores its base, so one base is enough.
    bases: 1,
    states: [
      "a 1 MB message",
      "a long run of letters",
      "a long run of scheme characters",
      "many code spans",
      "many URLs",
      "many mentions",
      "a mix of long pieces",
    ],
    constructed: [
      {
        name: "a 1 MB run of letters",
        enters: ["a 1 MB message", "a long run of letters"],
        build: () => scanOf(["x", MAX_SCAN_UNITS]),
      },
      {
        name: "a 1 MB run of scheme characters",
        enters: ["a 1 MB message", "a long run of scheme characters"],
        build: () => scanOf(["a1+.-", 209_715]),
      },
      {
        name: "a 1 MB scheme of letters, then :// and a URL",
        enters: ["a 1 MB message", "a long run of letters"],
        build: () => scanOf(["x", 1_000_000], ["://", 1], ["http://x.com/@me ", 2000]),
      },
      {
        name: "1 MB of code spans and fences",
        enters: ["a 1 MB message", "many code spans"],
        build: () => scanOf(["`a` ", 200_000], ["```\n@a\n```\n", 20_000]),
      },
      {
        name: "1 MB of URLs",
        enters: ["a 1 MB message", "many URLs"],
        build: () => scanOf(["http://x.com/@me ", 61_680]),
      },
      {
        name: "1 MB of mentions, bare, dense and in emphasis",
        enters: ["a 1 MB message", "many mentions", "a mix of long pieces"],
        build: () => scanOf(["@", 500_000], ["@a.ts,", 50_000], ["**@a** ", 35_000]),
      },
      {
        name: "a mix: letters, URLs and spaced mentions",
        enters: [
          "a 1 MB message",
          "a long run of letters",
          "many URLs",
          "many mentions",
          "a mix of long pieces",
        ],
        build: () => scanOf(["x", 349_000], ["http://x.com/@me ", 20_000], [" @", 170_000]),
      },
      {
        name: "128 KB of letters",
        enters: ["a long run of letters"],
        build: () => scanOf(["x", 2 * LONG_RUN]),
      },
    ],
  },
  resolve: resolveScan,
  reached: scanReach,
  model: () => null,
  // Each scan is timed on its own; only whether it stayed within the bound is observed, so two
  // runs of the same history observe the same.
  driver: (plan, observe) => {
    const cursor = plan.text.length;
    const calls: Record<(typeof SCANS)[number], () => unknown> = {
      extractAtMentions: () => extractAtMentions(plan.text),
      findAtMentionAtCursor: () => findAtMentionAtCursor(plan.text, cursor),
    };
    for (const name of SCANS) {
      const started = performance.now();
      const outcome = attempt(calls[name]);
      const within = performance.now() - started <= SCAN_BOUND_MS;
      observe(name, "threw" in outcome ? { within, threw: outcome.threw } : { within });
    }
  },
  check: (_plan, observations) => {
    for (const name of SCANS) {
      const scan = observed(observations, name) as { within: boolean; threw?: string } | undefined;
      if (scan === undefined) return violation(name, "the driver recorded no scan", L_SCAN_TIME);
      if (scan.threw !== undefined)
        return violation(name, `the scan threw ${scan.threw}`, L_NO_THROW);
      if (!scan.within) return violation(name, `${name} ran past ${SCAN_BOUND_MS} ms`, L_SCAN_TIME);
    }
    return pass;
  },
  calibrations: [
    {
      name: "a scan of 1 MB of letters runs past the bound",
      law: L_SCAN_TIME,
      history: { constructed: "a 1 MB run of letters" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "extractAtMentions"
            ? { ...observation, value: { within: false } }
            : observation
        ),
    },
  ],
});
