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
// A URL: a scheme (a letter among letters, digits, `+`, `.` and `-`), `://`, then all to
// whitespace. The match may start only where a run of scheme characters starts, so each run is
// tried once: a scheme allowed to start anywhere retries every character of a long run of
// letters, which takes seconds on a pasted 100 KB message. Starting a URL at its run's leading
// digit, `+`, `.` or `-` instead of its first letter blanks no `@`.
const URL_RE = /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
const RANGE_RE = /^L(\d+)(?:-L?(\d+))?$/i;
const SURROGATE_PAIR_RE = /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/;

function isTrailingPunctuation(ch: string): boolean {
  return TRAILING_ASCII.has(ch) || TRAILING_UNICODE_RE.test(ch);
}

/**
 * The token without its trailing punctuation: everything after its last character that stays.
 * It walks back from the end and copies nothing until it stops, so a message of a million bare
 * `@`s costs a million short loops, not a million arrays.
 */
function stripTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0) {
    // The character that ends at `end`: a surrogate pair is one character.
    const start = end > 1 && SURROGATE_PAIR_RE.test(token.slice(end - 2, end)) ? end - 2 : end - 1;
    const ch = token.slice(start, end);
    // A `~` goes only as part of a run of two or more.
    const strips =
      ch === "~" ? token[start - 1] === "~" || token[end] === "~" : isTrailingPunctuation(ch);
    if (!strips) break;
    end = start;
  }
  return token.slice(0, end);
}

/** The text with its code spans, fences and URLs blanked, so an `@` inside one starts no mention. */
function maskSkipped(text: string): string {
  const ranges = collectCodeRanges(text);
  for (const match of text.matchAll(URL_RE)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  // One pass over the text's UTF-16 units, so many code spans or URLs cost no copy each.
  const units = text.split("");
  for (const range of ranges) units.fill(" ", range.start, range.end);
  return units.join("");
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
