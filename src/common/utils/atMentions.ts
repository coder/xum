import { collectCodeRanges } from "@/common/utils/markdown/codeRanges";

export interface AtMentionLineRange {
  startLine: number;
  endLine: number;
}

export interface AtMention {
  /** The token after the leading @, minus trailing punctuation (e.g. "src/foo.ts#L1-3"). */
  token: string;
  /** The file path portion: the token before its first "#" (e.g. "src/foo.ts"). */
  path: string;
  /** Parsed line range when the fragment reads #L<start>-<end>, #L<line> or #L<start>-L<end>. */
  range?: AtMentionLineRange;
  /** Set when a #... fragment was present but is no supported line range. */
  rangeError?: string;
}

export interface AtMentionCursorMatch {
  /** Index of the leading '@' character. */
  startIndex: number;
  /** End index (exclusive) of the mention token (does not include trailing punctuation). */
  endIndex: number;
  /** The query text after '@' (does not include any #... fragment). */
  query: string;
}

/** One `@` that starts a mention: where it is, where its raw token ends, and the token. */
interface ScannedMention {
  atIndex: number;
  rawEnd: number;
  token: string;
}

// An `@` starts a mention unless a name character (a letter, digit, `.`, `+`, `-`, `/` or `\`)
// comes before it, looking past Markdown emphasis: `foo@bar.com`, `josé@x.io`, `src/@types` and
// `kim_@x.io` hold none, while `**@a.ts**` and `_@a.ts_` hold one.
const OPENING_AT_RE = /(?<![\p{L}\p{M}\p{N}.+\-/\\][*_~]*)@/gu;
// ASCII punctuation a mention's token drops from its end, Markdown emphasis included. `~` goes
// only as a strikethrough run (`~~`), so a backup file's `notes.md~` keeps its `~`.
const TRAILING_ASCII = new Set([..."(){}<>,.;:!?\"'`]*_"]);
// Non-ASCII punctuation (`…`, `。`, `»`) and format characters (a zero-width space) go too.
const TRAILING_UNICODE_RE = /^(?!\p{ASCII})[\p{P}\p{Cf}]$/u;
const URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
const RANGE_RE = /^L(\d+)(?:-L?(\d+))?$/i;

function isTrailingPunctuation(ch: string): boolean {
  return TRAILING_ASCII.has(ch) || TRAILING_UNICODE_RE.test(ch);
}

/** The token without its trailing punctuation: everything after its last character that stays. */
function stripTrailingPunctuation(token: string): string {
  const chars = Array.from(token);
  // A `~` goes only as part of a run of two or more.
  const strips = (ch: string, index: number): boolean =>
    ch === "~" ? chars[index - 1] === "~" || chars[index + 1] === "~" : isTrailingPunctuation(ch);
  return chars.slice(0, chars.findLastIndex((ch, index) => !strips(ch, index)) + 1).join("");
}

/** The text with its code spans, fences and URLs blanked, so an `@` inside one starts no mention. */
function maskSkipped(text: string): string {
  const ranges = collectCodeRanges(text);
  for (const match of text.matchAll(URL_RE)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  let masked = text;
  for (const range of ranges) {
    masked =
      masked.slice(0, range.start) + " ".repeat(range.end - range.start) + masked.slice(range.end);
  }
  return masked;
}

/**
 * The scan the backend and the composer share: every `@` that starts a mention, and its token.
 * A token runs to whitespace or to the next mention's `@` (`@a.ts,@b.ts` holds two), then drops
 * its trailing punctuation. An empty token (a bare `@`) is kept for the composer.
 */
function scanAtMentions(text: string): ScannedMention[] {
  const starts = Array.from(maskSkipped(text).matchAll(OPENING_AT_RE), (match) => match.index);
  return starts.map((atIndex, position) => {
    const limit = starts[position + 1] ?? text.length;
    let rawEnd = atIndex + 1;
    while (rawEnd < limit && !/\s/.test(text[rawEnd])) rawEnd++;
    return { atIndex, rawEnd, token: stripTrailingPunctuation(text.slice(atIndex + 1, rawEnd)) };
  });
}

function parseRange(fragment: string): { range: AtMentionLineRange } | { rangeError: string } {
  const match = RANGE_RE.exec(fragment);
  // Line numbers compare exactly, however many digits they have; past 2^53 they read as
  // floating point, which only ever lies past the end of a file.
  const start = match ? BigInt(match[1]) : 0n;
  const end = match?.[2] === undefined ? start : BigInt(match[2]);
  if (start < 1n || start > end) {
    return {
      rangeError: `Unsupported range fragment: #${fragment} (expected #L<start>-<end>, #L<line> or #L<start>-L<end>, with 1 <= start <= end)`,
    };
  }
  return { range: { startLine: Number(start), endLine: Number(end) } };
}

/**
 * Extract @mentions from freeform text.
 *
 * - A mention starts at an '@' with no name character (letter, digit, `.`, `+`, `-`, `/`, `\`)
 *   before it, looking past Markdown emphasis, outside code spans, fences and URLs.
 * - It runs to whitespace or to the next mention's '@', then drops trailing punctuation.
 * - Optional line range suffix: #L<start>-<end>, #L<line> or #L<start>-L<end>.
 *
 * NOTE: Callers should apply additional heuristics (e.g. only expand when path looks like a file).
 */
export function extractAtMentions(text: string): AtMention[] {
  const result: AtMention[] = [];
  for (const { token } of scanAtMentions(text)) {
    const hash = token.indexOf("#");
    const path = hash === -1 ? token : token.slice(0, hash);
    if (!path) continue;
    const fragment = hash === -1 ? "" : token.slice(hash + 1);
    result.push(fragment ? { token, path, ...parseRange(fragment) } : { token, path });
  }
  return result;
}

/**
 * Find the @mention token currently under the cursor, by the scan extractAtMentions uses.
 *
 * This is used for interactive autocomplete (file path suggestions). It intentionally ignores
 * tokens that already have a "#" fragment, since the user is likely specifying a line range.
 */
export function findAtMentionAtCursor(text: string, cursor: number): AtMentionCursorMatch | null {
  const mention = scanAtMentions(text).find(
    (scanned) => cursor > scanned.atIndex && cursor <= scanned.rawEnd
  );
  if (!mention || mention.token.includes("#")) return null;
  return {
    startIndex: mention.atIndex,
    endIndex: mention.atIndex + 1 + mention.token.length,
    query: mention.token,
  };
}
