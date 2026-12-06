import assert from "@/common/utils/assert";
import { collectCodeRanges, type TextRange } from "@/common/utils/markdown/codeRanges";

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

// Characters a mention's path or an email's local part is made of. An `@` right after one is
// inside a word (`foo@bar.com`, `josé@x.io`, `src/@types`), so it starts no mention.
const NAME_CHAR_RE = /[\p{L}\p{M}\p{N}.+\-/\\]/u;
// Markdown emphasis around a mention (`**@a.ts**`, `_@a.ts_`) does not hide it.
const EMPHASIS_CHARS = new Set(["*", "_", "~"]);
// ASCII punctuation a mention's token drops from its end, Markdown emphasis included. `~` goes
// only as a strikethrough run (`~~`), so a backup file's `notes.md~` keeps its `~`.
const TRAILING_ASCII = new Set([..."(){}<>,.;:!?\"'`]*_"]);
// Non-ASCII punctuation (`…`, `。`, `»`) and format characters (a zero-width space) go too.
const TRAILING_UNICODE_RE = /^[\p{P}\p{Cf}]$/u;
const URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
const RANGE_RE = /^L(\d+)(?:-L?(\d+))?$/i;

function isTrailingPunctuation(ch: string): boolean {
  return TRAILING_ASCII.has(ch) || ((ch.codePointAt(0) ?? 0) > 0x7f && TRAILING_UNICODE_RE.test(ch));
}

function stripTrailingPunctuation(token: string): string {
  const chars = Array.from(token);
  while (chars.length > 0) {
    const last = chars[chars.length - 1];
    if (last === "~") {
      let run = 1;
      while (chars[chars.length - 1 - run] === "~") run++;
      if (run < 2) break;
      chars.length -= run;
      continue;
    }
    if (!isTrailingPunctuation(last)) break;
    chars.pop();
  }
  return chars.join("");
}

/** True when the `@` at `index` starts a mention: no name character before it, past emphasis. */
function opensMention(text: string, index: number): boolean {
  let before = index;
  while (before > 0 && EMPHASIS_CHARS.has(text[before - 1])) before--;
  if (before === 0) return true;
  const previous = Array.from(text.slice(Math.max(0, before - 2), before)).pop() ?? "";
  return !NAME_CHAR_RE.test(previous);
}

/** Code spans, fences and URLs: an `@` inside one starts no mention. */
function skippedRanges(text: string): TextRange[] {
  const ranges = collectCodeRanges(text);
  for (const match of text.matchAll(URL_RE)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

/**
 * The scan the backend and the composer share: every `@` that starts a mention, and its token.
 * A token runs to whitespace or to the next mention's `@` (`@a.ts,@b.ts` holds two), then drops
 * its trailing punctuation. An empty token (a bare `@`) is kept for the composer.
 */
function scanAtMentions(text: string): ScannedMention[] {
  if (!text.includes("@")) return [];
  const skipped = skippedRanges(text);
  const starts: number[] = [];
  for (let index = text.indexOf("@"); index !== -1; index = text.indexOf("@", index + 1)) {
    const inSkipped = skipped.some((range) => index >= range.start && index < range.end);
    if (!inSkipped && opensMention(text, index)) starts.push(index);
  }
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
  assert(Number.isInteger(cursor), "cursor must be an integer");
  assert(cursor >= 0 && cursor <= text.length, "cursor out of bounds");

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
