/**
 * Credential-shape detection for text that reaches, or is about to be written to, memory.
 * Shared by the harvest transcript renderer (redacts before a model reads tool output) and the
 * guarded memory tool (rejects a write that carries a credential), so both agree on what a
 * secret looks like. A heuristic, not a vault: it catches common shapes, not every secret.
 *
 * The guard runs this on model-supplied text, so no pattern may backtrack quadratically. A
 * quantifier that a failed match rescans (a name suffix, a gap, a JWT segment, a PEM label) is
 * bounded or anchored to the start of a character run. Token bodies after a fixed prefix are left
 * open: once their minimum is met the match succeeds, so nothing rescans them, and a bound would
 * leave the tail of a long credential readable.
 *
 * Do not add a pass that rewrites redaction output after the existing passes: an output change
 * after a context-dependent pass (URL userinfo bounds, cookie frames) can make inputs that redact
 * stably redact differently on a second pass (#8126). Whether position-tracked removal is allowed
 * is open in #8143. The one exception is the reading of a note's JSON strings (see `decodedTexts`,
 * decided on 2026-12-15): its markers go over spans of the note, and a text that it adds to is read
 * again until it stays (see `redactSecretLike`).
 */

import assert from "@/common/utils/assert";

/** What a redacted value becomes. */
export const REDACTED = "[redacted]";

/** The marker without its closing bracket: what a value pattern that stops before `]` reads of it. */
const MARKER_HEAD = /^\[redacted$/i;

/** A span of a text that the marker goes over: `removed` characters at `at`. */
interface Span {
  at: number;
  removed: number;
}

/** What a pass did to the text it read: `removed` characters at `at` became `added` ones. */
interface Edit extends Span {
  added: number;
}

/**
 * Where each of the ascending `places` of the text before a pass is in the text after it, or -1
 * where an edit replaced it (and where it already was -1).
 */
function followPlaces(places: readonly number[], edits: readonly Edit[]): number[] {
  const followed: number[] = [];
  let shift = 0;
  let next = 0;
  for (const place of places) {
    while (place !== -1 && next < edits.length && edits[next].at + edits[next].removed <= place) {
      shift += edits[next].added - edits[next].removed;
      next++;
    }
    const replaced = place === -1 || (next < edits.length && edits[next].at <= place);
    followed.push(replaced ? -1 : place + shift);
  }
  return followed;
}

/**
 * Where positions of the text before a pass are in the text after it. Both lists are ascending. A
 * position that an edit replaced is gone.
 */
function followPositions(positions: number[], edits: Edit[]): number[] {
  // mutation-equivalent: no edit starts at a tracked `]`, a marker's head comes before it
  return followPlaces(positions, edits).filter((place) => place !== -1);
}

/**
 * `text` with the marker over each span of `first` and `second` (each in order), and the edits that
 * made it. Spans that overlap or touch take one marker.
 */
function writeMarkers(
  text: string,
  first: readonly Span[],
  second: readonly Span[]
): { text: string; edits: Edit[] } {
  const edits: Edit[] = [];
  for (const span of [...first, ...second].sort((a, b) => a.at - b.at)) {
    const last = edits.at(-1);
    if (last !== undefined && span.at <= last.at + last.removed) {
      last.removed = Math.max(last.removed, span.at + span.removed - last.at);
    } else {
      edits.push({ at: span.at, removed: span.removed, added: REDACTED.length });
    }
  }
  const parts: string[] = [];
  let from = 0;
  for (const edit of edits) {
    parts.push(text.slice(from, edit.at), REDACTED);
    from = edit.at + edit.removed;
  }
  parts.push(text.slice(from));
  return { text: parts.join(""), edits };
}

/** The index of the last of the ascending `values` at or before `value`, or -1. */
function lastAtOrBefore(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * Where each position of the text that `edits` wrote (in order and apart, as `writeMarkers` returns
 * them) was before them, or with `toWritten` where each position of the text before them is in the
 * text they wrote: a position at a marker's end or past it moves with that marker. So the end of a
 * value that a pair's marker ends (`Cookie: ... token=[redacted]`) stands at the end of what the
 * marker replaced. A position inside a marker has no place across it; no read has one, since a
 * name and a value start outside the markers and a value ends at its frame's close, at the end of
 * its line or at the end of a marker (see `readThroughKeys`).
 */
function positionsAcross(edits: readonly Edit[], toWritten: boolean): (position: number) => number {
  // Where each marker ends in the text the positions are in, and how far the text after it moves.
  const ends: number[] = [];
  const shifts: number[] = [];
  let shift = 0;
  for (const edit of edits) {
    shift += edit.added - edit.removed;
    ends.push(edit.at + edit.removed + (toWritten ? 0 : shift));
    shifts.push(toWritten ? shift : -shift);
  }
  return (position) => {
    const index = lastAtOrBefore(ends, position);
    return index === -1 ? position : position + shifts[index];
  };
}

/** `span` of the edited text as a span of the text before, by `before` (see `positionsAcross`). */
function spanBefore(span: Span, before: (position: number) => number): Span {
  const at = before(span.at);
  return { at, removed: before(span.at + span.removed) - at };
}

/**
 * `text` without the character at each position. The assertion guarantees one thing: every position
 * holds a `]` with a `]` behind it, so a deletion never takes a lone `]` out of a text and a marker
 * keeps its closing bracket. It does not prove that a position is one the signed-URL pattern added:
 * a position that a pass moved without reporting it (see `followPositions`) is caught only when it no
 * longer lands on a `]` that a `]` follows. Where it lands on another such pair, that `]` is deleted
 * silently. The tests that pin what each pass reports are the guard against that. The message names
 * no text, since the text can hold a credential.
 */
function removeAt(text: string, positions: number[]): string {
  if (positions.length === 0) return text;
  const parts: string[] = [];
  let from = 0;
  for (const position of positions) {
    assert(
      // mutation-equivalent: an invariant check that no valid position can fail
      position >= from && text.charAt(position) === "]" && text.charAt(position + 1) === "]",
      "a tracked position is not a `]` that a `]` follows"
    );
    parts.push(text.slice(from, position));
    from = position + 1;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

/**
 * Callers cut text at a cap. They scan this much past it, so a secret that starts inside the kept
 * text is matched whole before the cut, and not left as a readable prefix of it. `redactWithinCap`
 * reads the window and keeps the lookahead out of what is shown.
 */
export const REDACTION_LOOKAHEAD_CHARS = 512;

// `token` excludes the plural so `max_tokens: 4096` and `input_tokens` stay readable.
// `AccountKey` is the Azure storage connection string's secret and `SharedAccessKey` the Service Bus
// and Event Hubs one (its sibling `SharedAccessKeyName` is the policy's name, so it stays readable,
// as `AccountName` does); a key named `bearer` holds the token.
const SECRET_NAME = String.raw`(?:api[_-]?key|account[_-]?key|shared[_-]?access[_-]?key(?![_-]?name)|secret|token(?!s\b)|bearer|passw(?:or)?d|authorization|credential)`;
// Longest run after the name (`secret_access_key`, `token_endpoint_auth_method`) and widest gap
// of spaces around the separator that still count. Past these a pair is not recognized.
const NAME_SUFFIX_MAX = 48;
// The longest run of name characters from a quote to a separator (`"GITHUB_TOKEN="`).
const NAME_RUN_MAX = 120;
const GAP_MAX = 48;

// Whitespace that is not a line break.
const BLANK_CHAR = String.raw`[^\S\r\n\u2028\u2029]`;
// The gap around a key's separator, and after `Bearer`: whitespace, line breaks included, as main
// reads it. So a key that ends its line takes the next line's first word as its value (`password:`
// over `hunter2`, and a heading's `## Deploy token:` over prose too). Every narrower read a review
// tried (an indented line only, one word only) left a credential on the next line readable, and
// the guard refuses at least what main's passes refuse. A key on a later line is never the value
// (NOT_A_KEY).
const gapOf = (min: number): string => String.raw`\s{${min},${GAP_MAX}}`;

// Text that went through JSON.stringify `d` times writes a quote as `2^d - 1` backslashes and a quote
// (`\"`, `\\\"`, `\\\\\\\"`), so a pair nested in JSON strings has delimiters of 1, 3, 7, 15 or 31
// backslashes: five layers. A pair nested deeper is not recognized.
const ESCAPE_RUN_MAX = 31;

// A key pair on a later line is never a value. Under a key that ends its line, a key pair on the
// next line is the key's nested value (YAML `token:` over `  api_key: <value>`) or a key of its own.
// Read as the value, its name would go and its own value stay readable, so the scan goes on and
// takes the next pair's value instead. The name may start inside a word (`DB_PASSWORD`), as the key
// pattern's does, behind a key's escaped quote (a run of backslashes and a quote), and behind a
// few characters of punctuation that lead a line (`(API_KEY: <value>`). Not behind a backslash: in
// JSON-escaped text a value's end (`\n`) would glue the next line's key to it.
// On the key's own line a key name in the value is the value's text (`password=hunter2_api_key:`):
// skipped, the value would stay readable whenever no value follows the name, or the next line's
// first word would be taken in its place.
const LEAD_RUN_MAX = 8;
const NOT_A_KEY = String.raw`(?!(?<=[\r\n\u2028\u2029]\s{0,${GAP_MAX}})[^\s\w\\"']{0,${LEAD_RUN_MAX}}(?:\\{0,${ESCAPE_RUN_MAX}}["'])?[\w-]{0,${NAME_RUN_MAX}}?${SECRET_NAME}[\w-]{0,${NAME_SUFFIX_MAX}}(?:\\{0,${ESCAPE_RUN_MAX}}["']\]?)?${gapOf(0)}[:=])`;

// In JSON-escaped text a line break is written `\n`, so a credential at the start of a line has the
// escape's letter right before it, and a start rule that wants no word character there would
// leave it readable. The escape of a line break or a tab counts as a start, as it does for the
// cookie header's name.
const AFTER_ESCAPED_BREAK = String.raw`(?<=\\[nrt])`;
// Anchored to the start of a character run: `\b` also matches after `-`, so `eyJ-eyJ-eyJ-...`
// would start a scan to the end of the run at every `eyJ`.
const JWT_START = String.raw`(?:(?<![A-Za-z0-9_-])|${AFTER_ESCAPED_BREAK})`;

const SIGNED_URL_PARAM = "(?:sig|signature|x-amz-signature|x-goog-signature)";
// Where a signed URL's value starts, and the characters that end it.
const SIGNED_URL_VALUE_START = String.raw`(?<=[?&](?:amp;)?${SIGNED_URL_PARAM}=)`;
const SIGNED_URL_VALUE_END = String.raw`\s"'\\<>&#,;)\]}`;

// Credential shapes that are secret on their own, wherever they appear.
const STANDALONE_SECRET_PATTERNS: RegExp[] = [
  // An unterminated block (a tool that cut its own output) redacts through to the end of the text.
  // A PGP armor header ends `PRIVATE KEY BLOCK-----`.
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // Provider key prefixes: OpenAI/Anthropic, GitHub, Slack, AWS, Stripe, GitLab, Google, npm.
  new RegExp(
    String.raw`(?:\b|${AFTER_ESCAPED_BREAK})(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{35}|npm_[A-Za-z0-9]{30,})`,
    "g"
  ),
  // A Slack incoming-webhook URL is a bearer secret in its path.
  /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]{8,}/g,
  // `scheme://user:password@host`: only the userinfo goes, so the host stays readable. The user
  // may be empty (`redis://:password@host`).
  /(?<=:\/\/)[^\s:/@]{0,64}:[^\s/@]{1,256}(?=@)/g,
  new RegExp(
    String.raw`(?:\b|${AFTER_ESCAPED_BREAK})Bearer${gapOf(1)}${NOT_A_KEY}[A-Za-z0-9._~+/=-]{8,}`,
    "gi"
  ),
  // A signed URL's signature is the credential: Azure SAS `sig`, `signature`, AWS `X-Amz-Signature`,
  // Google `X-Goog-Signature`. Only the value goes, and only in query position (after `?` or `&`,
  // `&amp;` too, as in XML listings). `signature` stays out of SECRET_NAME: the memory-write guard
  // reuses it, and prose such as `signature: foo(a, b)` must stay writable.
  new RegExp(String.raw`${SIGNED_URL_VALUE_START}[^${SIGNED_URL_VALUE_END}]+`, "gi"),
  // A JWT starts a character run (JWT_START).
  new RegExp(String.raw`${JWT_START}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`, "g"),
];

// A quoted value reads through backslash escapes, so an escaped quote inside the string does not
// end it: `{"password":"abc\"DEF"}` (what `JSON.stringify` makes of `abc"DEF`) must lose `DEF` too.
// Every position can take a character, except a closing delimiter and the end of the text, which
// end the value. So a match never fails and backtracks into the body, and the scan stays linear.
// Its quote is a named group: the key pattern captures another quote before it (`keyQuote`).
const QUOTED_VALUE = String.raw`(?<valueQuote>["'])(?:\\[\s\S]|(?!\k<valueQuote>)[^\\]|\\$)*(?:\k<valueQuote>|$)`;

// Where a nested value ends: its quote behind the opener's run of backslashes (`n`), or behind `n`
// plus a multiple of `2 * (n + 1)`, since a backslash the value itself ends in is written as that
// many at this depth. A quote behind any other run is the value's own: an escaped quote in it has
// one more escape level than the delimiter. The body reads a run whole, so only a run's start is
// checked. At one layer this is a run of one more than a multiple of four. Nothing is decoded.
const ESCAPED_CLOSE = String.raw`\k<run>(?:\k<run>\\\k<run>\\)*\k<quote>`;

// The pair inside JSON-escaped text. The body takes a character, or a whole run of backslashes
// unless the run is the close, so it stops only at the close or at the end of the text: a match
// never fails and backtracks, and a run costs its length plus a check bounded by the opener's. An
// unterminated value reads to the end of the text, so a credential the cap cut off is redacted.
const ESCAPED_QUOTED_VALUE = String.raw`(?<run>\\{1,${ESCAPE_RUN_MAX}})(?<quote>["'])(?:[^\\]|(?!${ESCAPED_CLOSE})\\+)*(?:${ESCAPED_CLOSE}|$)`;

// `key=value`, `key: value`, `"key": "value"`, `os.environ["KEY"] = "value"` and the same inside
// JSON-escaped text (`\"key\": \"value\"`, the key's closing quote behind a run of backslashes too).
// The value is a quoted run (to its closing quote, or to the end of an unterminated one) or one
// unquoted word, optionally behind an auth scheme.
// Already-redacted values are skipped so the passes compose, and so are comparisons (`token === x`).
// Where a key pair's value starts, and the characters that end an unquoted one. A quoted key may
// end in a separator of its own (`{"password=": "<value>"}`): its value is after the `:` that
// follows its closing quote, so that quote is no value and no key's close.
const KEY_VALUE_PREFIX = String.raw`${SECRET_NAME}[\w-]{0,${NAME_SUFFIX_MAX}}(?:(?:${gapOf(0)}[:=])?\\{0,${ESCAPE_RUN_MAX}}["']\]?)?${gapOf(0)}[:=]${gapOf(0)}`;
const UNQUOTED_VALUE_END = String.raw`\s"'\\,;&}\])`;
// A quote right after the separator that closes the string the key sits in (`"API_KEY=" first`,
// `'token:'`) leaves the value out. Read as a value's opening quote, it would pair with the next
// quote of its kind in the text: the value would take the text up to it, and a quoted value that
// the next quote opens (`credential: "<value>"` on a later line) would stay readable. A quote that
// a value character follows opens a value even there (`"password: "<value>"`). So does one behind
// a key whose own quote cannot open a string, after a word, a marker or a closing quote
// (`"Cookie: a"password="<LF>bar"'<value>'`, #8741): as the reader pairs quotes
// (QUOTE_OPENS_AFTER), that quote closes a string, and none holds the key.
const NOT_THE_KEYS_CLOSING_QUOTE = String.raw`(?!(?<=(?<![^\s=([{,:])(?<keyQuote>\\{0,${ESCAPE_RUN_MAX}}["'])[\w-]{1,${NAME_RUN_MAX}}${BLANK_CHAR}{0,${GAP_MAX}}[:=]${BLANK_CHAR}{0,${GAP_MAX}})\k<keyQuote>(?=[\s.,;:!?)\]}>\x60]|$))`;
// A quote that closes the JSON string the key's line sits in (`{"title": "## Deploy token:"}`) still
// opens a value, which takes the rest of the text, as on main: a quoted value may start with `,`,
// `}` or `]` (`{"password": ", <value>"}`), so no rule here can tell that close from a value's
// opening quote, and reading it as the close would leave the value readable.
// The auth scheme a key's value may start with, and the gap behind it.
const AUTH_SCHEME = String.raw`(?:Basic|Bearer|Token|Digest)${gapOf(1)}`;
// A value that is the marker, quoted or behind an auth scheme (`"password": "[redacted]"`,
// `Authorization: Bearer [redacted]`), is a note that quotes redacted text, so it stays as it is.
// What goes on behind a marker is a tail (see `markerTails`), which the guards read. A quoted marker
// is the whole value only when brackets, punctuation that ends a sentence, or the end of the value
// follow its closing quote (MARKER_FOLLOW): text glued to the quote goes on the value, as a shell
// word does (`"[redacted]"hunter2`, `"[redacted]"@%^+`), and a symbol is a value too.
// What ends the text behind a quoted marker that a tail could be in: what ends an unquoted value,
// except the brackets, which a tail may follow (`"[redacted]"]<tail>`).
const AFTER_QUOTED_MARKER_END = String.raw`\s"'\\,;&}`;
const MARKER_FOLLOW = String.raw`[\])]*[.\u3002]?(?:[${AFTER_QUOTED_MARKER_END}]|$)`;
const NOT_A_MARKER = String.raw`(?!(?:${AUTH_SCHEME})?\[redacted\]|\\{0,${ESCAPE_RUN_MAX}}["']\[redacted\]\\{0,${ESCAPE_RUN_MAX}}["'](?=${MARKER_FOLLOW}))`;
// Text glued to a quoted value's closing quote goes on the value, as a shell word does, except
// punctuation that ends a sentence (`"<value>".`). Quoted segments glued behind it go on too (see
// `keyValueEnd`).
const QUOTE_GLUE = String.raw`(?:[^${UNQUOTED_VALUE_END}]*[^${UNQUOTED_VALUE_END}.\u3002])?`;
// An unquoted value of Markdown's structure alone (`*`, `_`, `~`, `` ` ``, `>`, `|`) or of a
// placeholder's dots and dashes is the rest of a note that left the value out (`` `DB_PASSWORD=` ``,
// `**Token:**`, `~~secret:~~`, `password = ...`). Any other symbol makes a value: a password may be
// symbols alone (`password=!@#$%^`). A quote right after the run is no end: the run starts a shell
// word that the quoted text goes on (`password=_"<value>"` assigns `_<value>`).
const MARKUP_END = String.raw`(?:[\s,;&}\])]|\\[nrt]|$)`;
const NOT_ONLY_MARKUP = String.raw`(?![*_~\x60>|.-]+${MARKUP_END})`;
// An unquoted value is a shell word: quoted runs glued to it on its line are part of it
// (`ab"<value>"`, `_'<value>'`). Each piece starts with a quote, so the scan stays linear.
const UNQUOTED_VALUE = String.raw`[^${UNQUOTED_VALUE_END}]+(?:(?:"[^"\r\n]*"|'[^'\r\n]*')[^${UNQUOTED_VALUE_END}]*)*`;
const KEY_VALUE_START = String.raw`(?![=])${NOT_A_MARKER}${NOT_THE_KEYS_CLOSING_QUOTE}${NOT_A_KEY}`;
const SECRET_KEY_VALUE_PATTERN = new RegExp(
  `(${KEY_VALUE_PREFIX})` +
    String.raw`${KEY_VALUE_START}(?:(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})${QUOTE_GLUE}|(?:${AUTH_SCHEME}${NOT_A_KEY})?${NOT_ONLY_MARKUP}${UNQUOTED_VALUE})`,
  "gi"
);

// The key pattern, with a quoted value that ends at a raw line break (or the backslash before one)
// when the next line holds a key pair. Read whole, such a value takes that key's name, so the key
// pattern never reads that key, and its value would stay readable (#8356): `password="` over
// `{"password": ", <value>"}` takes `{"password`, and `password='` over `{"output":
// "password=:'Cookie:\n<value>"}` takes the cookie header's name, which only the reader behind the
// inner key's marker sees. The key pass reads both ways and the marker goes over both (see
// `keyValueEdits`), so a value whose later line holds a key still goes whole (`password="<a>\n
// api_key=x <b>"`). The body checks the next line only at a line break (the `\n` of a `\r\n` is
// part of the break) and stops only where its end matches, so it never backtracks. It reads a run
// of plain characters in one step.
const LINE_BREAK_CHARS = String.raw`\r\n\u2028\u2029`;
const NEXT_LINE_HOLDS_NO_KEY = String.raw`(?!\n?[^${LINE_BREAK_CHARS}]*?${KEY_VALUE_PREFIX})`;
const BREAK_IN_VALUE = String.raw`[${LINE_BREAK_CHARS}]${NEXT_LINE_HOLDS_NO_KEY}`;
const QUOTED_VALUE_TO_KEY_LINE = String.raw`(?<valueQuote>["'])(?:[^\\${LINE_BREAK_CHARS}"']+|(?!\k<valueQuote>)["']|\\[^${LINE_BREAK_CHARS}]|\\$|\\?${BREAK_IN_VALUE})*(?:\k<valueQuote>|$|(?=\\?[${LINE_BREAK_CHARS}]))`;
const ESCAPED_QUOTED_VALUE_TO_KEY_LINE = String.raw`(?<run>\\{1,${ESCAPE_RUN_MAX}})(?<quote>["'])(?:[^\\${LINE_BREAK_CHARS}]+|${BREAK_IN_VALUE}|(?!${ESCAPED_CLOSE})\\+)*(?:${ESCAPED_CLOSE}|$|(?=[${LINE_BREAK_CHARS}]))`;
const KEY_VALUE_TO_KEY_LINE_PATTERN = new RegExp(
  `(${KEY_VALUE_PREFIX})` +
    String.raw`${KEY_VALUE_START}(?:(?:${QUOTED_VALUE_TO_KEY_LINE}|${ESCAPED_QUOTED_VALUE_TO_KEY_LINE})${QUOTE_GLUE}|(?:${AUTH_SCHEME}${NOT_A_KEY})?${NOT_ONLY_MARKUP}${UNQUOTED_VALUE})`,
  "gi"
);

// The key pattern again, for a note that a JSON string holds, where a line break is escaped (`\n`,
// `\r`): the same value reads over `\n{\"password\": ...` and takes the key's name. It reads the
// text with each escaped break's letter as a U+2028 (`withEscapedBreaksAsSeparators`), so its
// quoted values end as KEY_VALUE_TO_KEY_LINE_PATTERN's do, at a break whose next line holds a key
// pair. A quoted segment glued to an unquoted value never crosses a raw `\r` or `\n`, as in
// UNQUOTED_VALUE, and crosses a U+2028 or U+2029 (an escaped break among them) only where the next
// line holds no key (`password=:'` over U+2028 and `curl -H 'Cookie:''token='\\n'' <value>`), so
// in raw text it never reads over more lines than UNQUOTED_VALUE does. A segment's characters and
// its breaks never overlap, so a failed segment backtracks over each character once. Where this
// read ends a value before the break's letter, the key pattern's read takes the rest (see
// `keyValueEdits`). KEY_VALUE_TO_KEY_LINE_PATTERN still reads the text as it is: where its value
// reads on over an escaped break, it can take a value that this read leaves to a key of its own.
const SEPARATOR_IN_VALUE = String.raw`[\u2028\u2029]${NEXT_LINE_HOLDS_NO_KEY}`;
const SEGMENT_TO_KEY_LINE = (quote: string): string =>
  String.raw`${quote}(?:[^${quote}${LINE_BREAK_CHARS}]|${SEPARATOR_IN_VALUE})*${quote}`;
const UNQUOTED_VALUE_TO_KEY_LINE = String.raw`[^${UNQUOTED_VALUE_END}]+(?:(?:${SEGMENT_TO_KEY_LINE('"')}|${SEGMENT_TO_KEY_LINE("'")})[^${UNQUOTED_VALUE_END}]*)*`;
const KEY_VALUE_TO_ANY_KEY_LINE_PATTERN = new RegExp(
  `(${KEY_VALUE_PREFIX})` +
    String.raw`${KEY_VALUE_START}(?:(?:${QUOTED_VALUE_TO_KEY_LINE}|${ESCAPED_QUOTED_VALUE_TO_KEY_LINE})${QUOTE_GLUE}|(?:${AUTH_SCHEME}${NOT_A_KEY})?${NOT_ONLY_MARKUP}${UNQUOTED_VALUE_TO_KEY_LINE})`,
  "gi"
);
// The letter of each escaped line break, `n` or `r` behind a backslash, as a U+2028: the text keeps
// its length, so a span of it is a span of the text.
const ESCAPED_BREAK_LETTER = /(?<=\\)[nr]/g;
const withEscapedBreaksAsSeparators = (text: string): string =>
  text.replace(ESCAPED_BREAK_LETTER, "\u2028");
const ANY_LINE_BREAK = new RegExp(String.raw`[${LINE_BREAK_CHARS}]|\\[nr]`);

/**
 * Whether the keys inside the quoted value `value` are read: not where it lies under the segments
 * glued to an earlier value, which end at `glueEnd`, or under the value of a key inside an earlier
 * quoted value, which ends at `innerEnd`. That value's marker covers them, and reading them would
 * read on to the end of the line once for each such key.
 */
const readsKeysInside = (
  value: { at: number; end: number },
  glueEnd: number,
  innerEnd: number
): boolean => value.end > glueEnd && value.at >= innerEnd;

/** Where the furthest of `spans` ends, or `from` where none ends past it. */
const furthestEnd = (spans: readonly Span[], from: number): number =>
  spans.reduce((end, span) => Math.max(end, span.at + span.removed), from);

/**
 * Where the furthest value of a key inside a quoted value ends, for the key pass's own read (`own`)
 * and for the reader's (`across`). The keys inside a later value under it are not read again: the
 * key pattern's match of the earlier one already read that far, so reading them would read on once
 * for each such key. The reader's values read on to their own delimiter, over line breaks, to a
 * quote that can stand lines below. The key pass is under no marker of theirs there, so for `own`
 * they count only to the end of the raw line their key's value starts on (`lineEnd`, where the
 * last such line ends): past it, whether the key pass takes a value would hang on a quote lines
 * below, and deleting that line would change the values the guards count. A line break that a
 * JSON string escapes does not end the line here: counting it would read the keys under such a
 * value on each escaped line again, and the guards' limits already cover a value that reads on in
 * a JSON-escaped file.
 */
interface InnerEnds {
  own: number;
  across: number;
  lineEnd: number;
}

/**
 * The reader's read of the key value `value` (see `keyValueSpans`): the value itself, unless
 * OWN_QUOTE_BEHIND_A_CLOSE opens it, and, where `inside` says its keys are read, the values of the
 * keys inside it, read on to their own delimiter. `inside.found` holds the key pass's values inside
 * it where `inside.readsInside` says the key pass read them.
 */
function readAcross(
  read: { text: string; pattern: RegExp; across: Span[]; ends: InnerEnds },
  value: { at: number; end: number },
  inside: { found: Span[]; readsInside: boolean } | null
): void {
  const { text, pattern, across, ends } = read;
  OWN_QUOTE_BEHIND_A_CLOSE.lastIndex = value.at;
  if (!OWN_QUOTE_BEHIND_A_CLOSE.test(text)) {
    across.push({ at: value.at, removed: value.end - value.at });
  }
  if (inside === null) return;
  const readOn = keysInsideQuotedValue(text, pattern, value, true);
  for (const span of readOn) across.push(span);
  // The key pass's values that the reader's gate reads too count for it, as when one end served
  // both: a value that reads on can end before the key pass's value of the same key, which takes
  // the word behind.
  const own = inside.readsInside ? inside.found : keysInsideQuotedValue(text, pattern, value);
  ends.across = furthestEnd(readOn, furthestEnd(own, ends.across));
  if (value.at > ends.lineEnd) ends.lineEnd = lineEndFrom(text, value.at);
  ends.own = Math.max(ends.own, Math.min(furthestEnd(readOn, ends.own), ends.lineEnd));
}

/**
 * Where `pattern` (a key pattern) puts the marker over each key pair's value in `text`, in order. A
 * key inside the segments glued to an earlier value is a key pair of its own, as on main: its value
 * can lie past them (`password="a"'b'secret: <value>`). So is a key name inside a quoted value (see
 * `keysInsideQuotedValue`). `across` collects the spans that the reader reads behind as well: there
 * the values inside a quoted value read on to their own delimiter, and a value that
 * OWN_QUOTE_BEHIND_A_CLOSE opens is left out, so the keys inside it read as pairs of their own.
 */
function keyValueSpans(text: string, pattern: RegExp, across?: Span[]): Span[] {
  const spans: Span[] = [];
  let glueEnd = 0;
  const ends: InnerEnds = { own: 0, across: 0, lineEnd: -1 };
  for (const match of text.matchAll(pattern)) {
    const at = match.index + match[1].length;
    const end = keyValueEnd(text, match, glueEnd);
    const value = { at, end };
    const readsInside = readsKeysInside(value, glueEnd, ends.own);
    const readsAcross = readsKeysInside(value, glueEnd, ends.across);
    glueEnd = Math.max(glueEnd, end);
    spans.push({ at, removed: end - at });
    const found = readsInside ? keysInsideQuotedValue(text, pattern, value) : [];
    // Loops, not `push(...found)`: a quoted value can hold more keys than a call takes arguments.
    for (const span of found) spans.push(span);
    ends.own = furthestEnd(found, ends.own);
    if (across !== undefined) {
      readAcross(
        { text, pattern, across, ends },
        value,
        readsAcross ? { found, readsInside } : null
      );
    }
  }
  across?.sort((a, b) => a.at - b.at);
  return spans.sort((a, b) => a.at - b.at);
}

// A key's value that opens at a quote like the one before the key's name, behind a word, a marker
// or a closing quote (`"d"secret:",secret:"`): NOT_THE_KEYS_CLOSING_QUOTE opens it, though the
// quote may close the string the key sits in. The reader also reads the key pass's output without
// such a value, with the keys inside it as pairs of their own (#8757), as it read before the rule
// opened it.
const OWN_QUOTE_BEHIND_A_CLOSE = new RegExp(
  String.raw`(?<=(?<keyQuote>\\{0,${ESCAPE_RUN_MAX}}["'])[\w-]{1,${NAME_RUN_MAX}}${BLANK_CHAR}{0,${GAP_MAX}}[:=]${BLANK_CHAR}{0,${GAP_MAX}})\k<keyQuote>(?=[\s.,;:!?)\]}>\x60]|$)`,
  "y"
);
// The quoted part of a key's quoted value, without the text glued behind it.
const QUOTED_PART = new RegExp(String.raw`(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})`, "y");

/**
 * Where the quoted part of the quoted value that starts at `at` ends: behind the delimiter that
 * closes it, or at the end of the text, which a value that no delimiter closes reads to. -1 where no
 * quoted value starts at `at`.
 */
function quotedPartEnd(text: string, at: number): number {
  QUOTED_PART.lastIndex = at;
  return QUOTED_PART.test(text) ? QUOTED_PART.lastIndex : -1;
}

/**
 * The values of the key names inside the quoted part of the quoted value that starts at `at` and,
 * with what is glued to it, ends at `end` (#8758): such a name opens a value of its own, so the
 * redaction fails toward redacting (`"d"secret:",secret:" <value>`). Its value ends no later than
 * the shell word behind the quoted value, on that value's line, so it never takes a line below. The
 * reader's read (`readOn`) lets a value that a delimiter of its own closes read on to it, over a
 * line break, as the value of a key outside a quoted value reads (#8757). The text glued behind
 * the quoted part holds no such name: there a key name goes with the value
 * (`password="decoy"token: secret: <value>`).
 */
function keysInsideQuotedValue(
  text: string,
  pattern: RegExp,
  { at, end }: { at: number; end: number },
  readOn = false
): Span[] {
  const partEnd = quotedPartWithNames(text, at, end);
  if (partEnd === -1) return [];
  // A value that ends before its quoted part's delimiter (at a line break) holds only the names
  // before its end: below it, a name is a key of its own.
  const searchEnd = Math.min(partEnd, end);
  WORD_BEHIND.lastIndex = end;
  WORD_BEHIND.test(text);
  const bounds = { partEnd, limit: WORD_BEHIND.lastIndex };
  const sticky = stickyOf(pattern);
  const spans: Span[] = [];
  // Each key is matched once, at its name.
  let pos = at + 1;
  for (;;) {
    const name = KEY_NAME.exec(text.slice(pos, searchEnd));
    if (name === null) return spans;
    sticky.lastIndex = pos + name.index;
    const match = sticky.exec(text);
    if (match === null) {
      pos += name.index + 1;
      continue;
    }
    spans.push(insideValueSpan(text, match, bounds, readOn));
    pos = match.index + match[0].length;
  }
}

/**
 * Where the quoted part of the quoted value that starts at `at` and ends at `end` ends, or -1 where
 * that value holds no key name.
 */
function quotedPartWithNames(text: string, at: number, end: number): number {
  // Most quoted values hold no key name: they cost one search of their text.
  if (!QUOTED_VALUE_START.test(text.charAt(at)) || !KEY_NAME.test(text.slice(at + 1, end))) {
    return -1;
  }
  return quotedPartEnd(text, at);
}

/**
 * The span of the value of a key that `match` found inside a quoted value. It ends no later than
 * `bounds.limit`, the end of the shell word behind the quoted value, and one that reaches the quoted part's end (`bounds.partEnd`) takes that word whole: the value
 * opens at the close, and how it pairs the word's quotes is no shell's reading. In the reader's read
 * (`readOn`) a value also reads to its own end, unless it is a quoted value that no delimiter
 * closes, which would take the lines below to the end of the text.
 */
function insideValueSpan(
  text: string,
  match: RegExpExecArray,
  bounds: { partEnd: number; limit: number },
  readOn: boolean
): Span {
  const valueAt = match.index + match[1].length;
  const matchEnd = match.index + match[0].length;
  const readsOn = readOn && quotedPartEnd(text, valueAt) !== text.length;
  const own = readsOn ? matchEnd : Math.min(matchEnd, bounds.limit);
  const valueEnd = matchEnd >= bounds.partEnd ? Math.max(own, bounds.limit) : own;
  // A value that would start past the word behind (behind a line break in its key's gap) is empty:
  // an empty span marks nothing.
  return { at: valueAt, removed: Math.max(valueEnd - valueAt, 0) };
}

// The sticky copy of each key pattern, which matches only where it is asked to.
const STICKY_PATTERNS = new Map<RegExp, RegExp>();
function stickyOf(pattern: RegExp): RegExp {
  let sticky = STICKY_PATTERNS.get(pattern);
  if (sticky === undefined) {
    sticky = new RegExp(pattern.source, pattern.flags.replace("g", "") + "y");
    STICKY_PATTERNS.set(pattern, sticky);
  }
  return sticky;
}

// A quoted segment glued behind a quoted value's glue is part of the word too (`"bar"'<value>'`,
// #8741), where it holds no blank: one that does reads as text around the value (`"a" + "b"` in
// code). The last segment's closing quote stays, as a shell argument's does around a value that it
// closes (`"Cookie: a"password="\nbar""<value>" -o out.txt`). Each segment starts with a quote, so
// the scan stays linear. It reads on where QUOTE_GLUE stops rather than inside the key patterns: in
// a pattern of their size, each round of a loop costs several times as much.
const GLUED_SEGMENT = String.raw`(?:"[^"\s]*"|'[^'\s]*')`;
const LAST_GLUED_SEGMENT = String.raw`(?:"[^"\s]*(?=")|'[^'\s]*(?='))`;
const GLUED_SEGMENTS = new RegExp(
  String.raw`[^${UNQUOTED_VALUE_END}]*(?:${GLUED_SEGMENT}[^${UNQUOTED_VALUE_END}]*)*(?:[^${UNQUOTED_VALUE_END}.\u3002]|${LAST_GLUED_SEGMENT})`,
  "y"
);
// The blanks behind a quoted value and the shell word behind them, on the value's line: a quoted
// value to its close on that line, then the text and the quoted segments glued to it
// (`"d"secret:",secret:" "a"'<value>'`). Only the first may hold a blank: a word of quoted segments
// with blanks would be read from each key in it to its end.
const WORD_BEHIND = new RegExp(
  String.raw`${BLANK_CHAR}*(?:${QUOTED_VALUE_TO_KEY_LINE}|${ESCAPED_QUOTED_VALUE_TO_KEY_LINE})?(?:${GLUED_SEGMENT}|[^${UNQUOTED_VALUE_END}]+)*`,
  "y"
);
// Only a quoted value starts with a quote, or with the backslash of an escaped one.
const QUOTED_VALUE_START = /["'\\]/;

/**
 * Where the value of a key pattern's `match` in `text` ends, with the segments glued to it. A value
 * that ends inside the segments glued to an earlier value, which end at `glueEnd`, gets none of its
 * own: the earlier value's marker goes over them, and a span to their end for each key inside them
 * would have the passes over the spans read them once per key.
 */
function keyValueEnd(text: string, match: RegExpExecArray, glueEnd: number): number {
  const end = match.index + match[0].length;
  if (end <= glueEnd) return end;
  if (!QUOTED_VALUE_START.test(text.charAt(match.index + match[1].length))) return end;
  GLUED_SEGMENTS.lastIndex = end;
  return GLUED_SEGMENTS.test(text) ? GLUED_SEGMENTS.lastIndex : end;
}

const sameSpans = (a: Span[], b: Span[]): boolean =>
  a.length === b.length &&
  a.every((span, i) => span.at === b[i].at && span.removed === b[i].removed);

/**
 * Where the marker goes over each key pair's value in `text` (`edits`; the key stays), and the key
 * pass's outputs that the reader reads behind (`outputs`, see `readsBehindKeys`). `onRemoved` hears
 * each value once. The key pattern reads a quoted value whole, as main's key pass read it. Where
 * one of its values crosses a line break, raw or escaped, KEY_VALUE_TO_KEY_LINE_PATTERN and
 * KEY_VALUE_TO_ANY_KEY_LINE_PATTERN end such a value before a line that holds a key: the marker goes
 * over what any read takes, and the reader reads behind the markers of each read that adds a value.
 * Elsewhere the reads agree, and the others are not run.
 */
function keyValueEdits(
  text: string,
  onRemoved: (removed: string) => void
): { edits: Span[]; outputs: Span[][] } {
  const across: Span[] = [];
  const whole = keyValueSpans(text, SECRET_KEY_VALUE_PATTERN, across);
  const crossesLine = (span: Span): boolean =>
    ANY_LINE_BREAK.test(text.slice(span.at, span.at + span.removed));
  const reads = whole.some(crossesLine)
    ? [
        keyValueSpans(text, KEY_VALUE_TO_KEY_LINE_PATTERN),
        keyValueSpans(withEscapedBreaksAsSeparators(text), KEY_VALUE_TO_ANY_KEY_LINE_PATTERN),
      ]
    : [];
  const read = new Set(whole.map((span) => `${span.at}:${span.removed}`));
  const edits = [...whole];
  const outputs = [whole];
  // The values of key names inside a quoted value, read on over a line break to the quote that
  // closes them: the reader reads behind them too (#8757), and the markers stay on their lines.
  if (!sameSpans(across, whole)) outputs.push(across);
  for (const spans of reads) {
    const added = spans.filter((span) => !read.has(`${span.at}:${span.removed}`));
    if (added.length === 0) continue;
    for (const span of added) read.add(`${span.at}:${span.removed}`);
    edits.push(...added);
    outputs.push(spans);
  }
  for (const edit of edits) onRemoved(text.slice(edit.at, edit.at + edit.removed));
  return { edits, outputs };
}

// Main's key read, as main wrote it (and its `Bearer` read below): one word, one quoted run, or one run behind an auth scheme
// right after the separator, without the rules above that leave a value out. Redaction does not
// use it. The guards count what it takes out, so they refuse at least what main's guard refuses:
// each rule above that leaves a value out (a key's own quote, Markdown, a string's close) let a
// credential through in some shape that main refused, and new shapes kept turning up. A value that
// is only the marker counts too (`"[redacted]"`, `Bearer [redacted`): any end rule for it left a
// shell word glued to its quote readable (`"[redacted]",<value>`).
// Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04, on PR 8228. The cost is main's: a
// note that leaves a value out behind its key's own quote (`Set "API_KEY=" before deploy.`) or
// behind Markdown (`**Token:** rotate monthly.`) is refused, and so is an edit below such a quote,
// whose read runs to the next quote in the text, and so is a note that quotes a marker after a key
// (`"password": "[redacted]"`, `Authorization: Bearer [redacted]`). Redaction keeps all of them.
const MAIN_KEY_VALUE_PATTERN = new RegExp(
  String.raw`(${SECRET_NAME}[\w-]{0,${NAME_SUFFIX_MAX}}(?:\\{0,${ESCAPE_RUN_MAX}}["']\]?)?${gapOf(0)}[:=]${gapOf(0)})` +
    String.raw`(?![=]|\[redacted\])(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE}|(?:${AUTH_SCHEME})?[^${UNQUOTED_VALUE_END}]+)`,
  "gi"
);
// Main's `Bearer` read, which takes a key on the next line as the token (NOT_A_KEY does not).
const MAIN_BEARER_PATTERN = new RegExp(
  String.raw`\bBearer\s{1,${GAP_MAX}}[A-Za-z0-9._~+/=-]{8,}`,
  "gi"
);
// Main's reads that the guards count: each value is what follows the match's first group.
const MAIN_READS = [MAIN_KEY_VALUE_PATTERN, MAIN_BEARER_PATTERN];

// A session cookie is a bearer credential that has no keyword and no token shape of its own, so the
// header is the only thing that marks it. The value of a `Cookie` / `Set-Cookie` header goes, and
// the header name stays. A header's value ends at its line break (raw, or the escape of one in
// JSON text: `\n`, `\r`) or at the quote that closes it (a JSON string, a `curl -H "..."`), so the
// body takes everything but those, and a backslash run that no quote or line-break letter follows
// (a quote's whole run stays, so a close one or more layers deep, `\\\"`, is left whole). The
// header may also be a JSON key (`"cookie": "a=b"`, its opening quote kept so the quotes stay
// paired), whose value may be an array (`"set-cookie": ["a=b", "c=d"]`, Node's shape), read to its
// `]`. A quote (behind any run of backslashes, as JSON-escaped text writes it) opens an item only at
// an item's start, as the reader reads it (the `'` of `[it's x]` is content), and an item is read
// whole to its quote or its line's end, so a `]` in it (`["a=]b", "sid=S"]`) does not end the
// array, and an unbalanced one cannot swallow the rest of the text.
// A name starts after a non-word character, so `getCookie:` and `X-Cookie:` are not headers; after
// an escaped line break it starts behind the letter of `\n`. A prose line that begins with
// `cookie:` is redacted to its end: the name and the colon are all this rule can see.
// Linear: the body and the array never fail and never backtrack, as `QUOTED_VALUE` is (a run of
// body characters is one step, and the backslash run that ends the body is tried once at each of
// its lengths); the name, the key's quote and the gaps are bounded, and the value is read once,
// since the match ends it.
const COOKIE_HEADER_PATTERN = new RegExp(
  String.raw`(?:(?<![\w-])|(?<=\\[nr]))` +
    String.raw`((?:Set-)?Cookie(?:\\{0,${ESCAPE_RUN_MAX}}["'])?[ \t]{0,${GAP_MAX}}:[ \t]{0,${GAP_MAX}})` +
    String.raw`(?:\[(?:(?<=[[,\s])\\{0,${ESCAPE_RUN_MAX}}(?:"[^"\r\n]*"?|'[^'\r\n]*'?)|[^\]])*\]?|((?:\\{0,${ESCAPE_RUN_MAX}}["'])?)(?:[^\r\n"'\\]+|\\+(?![\\nr"']))*)`,
  "gi"
);

// A session cookie is a bearer credential that has no keyword and no token shape of its own, so the
// header is the only thing that marks it. The value of a `Cookie` / `Set-Cookie` header goes, and
// the header name stays. A hand-written forward reader, not a regex: one rule holds it together,
// a value is never ended by its own content, only by the end of its frame (a raw line, a quoted
// string, a JSON string at some depth). Each content-based end a regex tried (a quote, a `]`, a `;`
// after a marker) was a way to leave the rest of the value readable.
// The reader judges no shape of the value, so a prose line with `cookie:` in it is redacted to the
// end of its frame. A value of only blanks, or only the marker, is left as it is.
// Linear: the index only moves forward, a failed header costs its name, key quote and gap (which
// holds no name, so no other candidate reads it), and every backslash run is read once and
// classified by arithmetic. A value is read once more for the names inside it, and the rest of a
// line once more at most (see `readCookieHeaders`). No regex runs over a value; the ones below test
// a single character.
// Not covered (each needs another name, or a value on the next line): curl `-b` / `--cookie`,
// `document.cookie = "..."`, a YAML list under a `cookie:` key, obs-fold continuation lines,
// `cookies={'sid': ...}` and Python header tuples (`[('Cookie', 'sid=...')]`).

/** A quoted frame: its quote, and the backslash run that escapes that quote at the frame's depth. */
interface QuotedFrame {
  quote: string;
  run: number;
  /** The quote opened a shell argument (`-H "..."`), so the shell word may go on past its close. */
  shell?: boolean;
  /** The frame is the JSON string that an escaped key (`\"cookie\": ...`) sits in. */
  json?: boolean;
}

/** Where a header value must end at the latest. `null` is a raw frame: a raw line or the text. */
type Frame = QuotedFrame | null;

/** A cookie header found at some index: where its value starts, and how it may end. */
interface CookieHeader {
  valueStart: number;
  frame: Frame;
  /** The name was a quoted key (`"cookie": ...`), so syntax after a quoted or list value ends it. */
  keyForm: boolean;
}

/**
 * How a quoted unit or a list ended: `closed` by its own delimiter, `stopped` at its frame's end,
 * or at a raw `line` break (an unbalanced list item). The value's span ends at `end`; reading
 * resumes at `next`.
 */
interface UnitEnd {
  kind: "closed" | "stopped" | "line";
  end: number;
  next: number;
}

/** What the reader knows about the text just before the index it is at. */
interface HintState {
  /** The frame a header that starts here sits in, read from the characters before it. */
  frame: Frame;
  /** Line markers passed since `frame` was set. */
  markers: number;
  /** Where the last replacement ended: what follows there follows `[redacted]`. */
  redactedEnd: number;
  /** The quote of the string open at each depth, by the run that escapes it there. */
  openQuotes: Map<number, string>;
}

const BACKSLASH = 92;
const QUOTE = /["']/;
const LINE_BREAK = /[\r\n]/;
const BLANK = /[ \t]/;
const ESCAPED_BREAK = /[nr]/;
// An escaped tab also ends the word before a name (`a\tCookie:` in JSON text).
const ESCAPED_SPACE = /[nrt]/;
const WORD_CHAR = /[A-Za-z0-9_-]/;
const HEADER_NAME = /(?:set-)?cookie/iy;
// What a Markdown list, quote, emphasis or code span, a numbered list, a curl trace (`> `) or an
// opening parenthesis puts between a frame's opening and the header: up to this many keep the frame.
const LINE_MARKER = /[ \t>*_+#.0-9()`\-<]/;
const LINE_MARKER_MAX = 16;
// A quote opens a frame only after these (or at the start of the text): `"x" Cookie:` and
// `say \"hi\" Cookie:` pass a closing quote, after which the header sits in raw text.
const QUOTE_OPENS_AFTER = /[\s=([{,:]/;
// A quote closes a frame only before these (or the end of the text). Before `;`, a quote or a cookie
// character it is the value's own (`-H "Cookie: sid="S""`).
const CLOSE_FOLLOWER = /[\s,)\]}:`]/;
// An escape after a close is a line break or a tab, which follow a string, not one that sits
// inside it: `sid="S"\x1b[0m; b=S` in a string that escapes the color code goes on past its quote.
const ESCAPE_AFTER_CLOSE = /[nrt]/;
const LIST_ITEM_START = /[\s,[]/;
// After a quoted key's quoted or list value, these end it: JSON, JS and Python always look so.
const KEY_VALUE_END = /[,}\])]/;
// A shell argument's value runs to the end of its shell word: the shell joins what is glued behind
// a closing quote onto it (`-H "Cookie: sid=x","<value>"` is one argument). Decision by Thomas
// Kosiewski (GitHub ThomasK33), 2026-12-05, Option B on PR 8228. A quote opens a shell argument
// when blanks behind a word come before it (`-H "`, `echo '`); behind `[`, `{`, `,`, `:` or `=` it
// opens a JSON or list item, whose close ends the value, so `["Cookie: a","Accept: */*"]` keeps
// its next item. Glued behind a close are these: a close that a blank or `)` follows ends the word.
const GLUED_AFTER_CLOSE = /[,\]}:]/;
// What ends a shell word outside quotes: a blank, a line break, an operator, or a backtick.
const SHELL_WORD_END = /[\s;&|<>()`]/;

function runLength(text: string, at: number): number {
  let end = at;
  while (text.charCodeAt(end) === BACKSLASH) end++;
  return end - at;
}

// Text that went through JSON.stringify writes a quote at depth `n` behind `depthRun` backslashes,
// and a backslash of its own as `2 * (depthRun + 1)` more, so a run of `depthRun` plus a multiple
// of that is the depth's delimiter; any other run escapes the character after it.
function isDepthRun(run: number, depthRun: number): boolean {
  return run >= depthRun && (run - depthRun) % (2 * (depthRun + 1)) === 0;
}

// After a close at depth `d`, the close of a string around it (a quote behind fewer backslashes)
// may follow at once: `"\"Cookie: sid=S\""` is what JSON.stringify writes twice of `Cookie: sid=S`.
function followsClose(text: string, at: number, depthRun: number): boolean {
  const follower = text.charAt(at);
  if (follower !== "\\") {
    return (
      follower === "" || CLOSE_FOLLOWER.test(follower) || (depthRun > 0 && QUOTE.test(follower))
    );
  }
  const run = runLength(text, at);
  const after = text.charAt(at + run);
  return ESCAPE_AFTER_CLOSE.test(after) || (run < depthRun && QUOTE.test(after));
}

/** True when the backslash run at `at` and the quote after it close `frame`. */
function closesFrame(text: string, at: number, run: number, frame: QuotedFrame): boolean {
  return (
    text.charAt(at + run) === frame.quote &&
    isDepthRun(run, frame.run) &&
    followsClose(text, at + run + 1, frame.run)
  );
}

/** Where `frame` ends if it ends at the backslash run at `at` and the character after it, else -1. */
function frameEnd(text: string, at: number, run: number, frame: Frame): number {
  const char = text.charAt(at + run);
  if (char === "" || LINE_BREAK.test(char)) return at + run;
  if (frame === null) return -1;
  if (closesFrame(text, at, run, frame)) return at + run - frame.run;
  if (char === '"') return shallowerCloseEnd(at, run, frame.run);
  return ESCAPED_BREAK.test(char) ? escapedBreakEnd(at, run, frame.run) : -1;
}

// The quote runs of JSON depths: a string at depth `d` escapes its quote with `2^d - 1` backslashes.
const DEPTH_RUNS = [0, 1, 3, 7, 15, 31];

/** The depth run, at most `frameRun`, that the backslash run `run` delimits at, else -1. */
function depthRunOf(run: number, frameRun: number): number {
  for (const depthRun of DEPTH_RUNS) {
    if (depthRun > frameRun) break;
    if (isDepthRun(run, depthRun)) return depthRun;
  }
  return -1;
}

/**
 * Where a `"` behind the run at `at` ends a frame whose quote run is `frameRun`, as the close of a
 * string around it, else -1. JSON.stringify escapes every `"` of a deeper string, so a `"` at a
 * shallower depth closes a string around the frame: a value whose own close the frame did not take
 * (`\"Cookie: sid=S\"; echo`, a `;` after it) ends there, not at the end of the text.
 */
function shallowerCloseEnd(at: number, run: number, frameRun: number): number {
  const depthRun = frameRun === 0 ? -1 : depthRunOf(run, frameRun - 1);
  return depthRun === -1 ? -1 : at + run - depthRun;
}

/**
 * Where an escaped line break (`n` or `r` behind the run at `at`) ends a frame whose quote run is
 * `frameRun`, else -1. A break at the frame's depth is `n` behind one more escape than its quote. A
 * break of a string around the frame ends it too, as a raw line break ends a frame in raw text: a
 * quoted argument that a note escaped (`curl -H \"Cookie: ...\"; echo` and the next line) does not
 * read on past the line it sits on.
 */
function escapedBreakEnd(at: number, run: number, frameRun: number): number {
  const depthRun = depthRunOf(run - 1, frameRun);
  return depthRun === -1 ? -1 : at + run - depthRun - 1;
}

/** A list's frame ends only at the end of the text or its close quote: lists cross line breaks. */
function listFrameEnd(text: string, at: number, run: number, frame: Frame): number {
  // mutation-equivalent: an end past the text reads as its end, as `slice` clamps it
  if (at + run >= text.length) return at + run;
  return frame !== null && closesFrame(text, at, run, frame) ? at + run - frame.run : -1;
}

function readToFrameEnd(text: string, at: number, frame: Frame): number {
  for (let pos = at; ; ) {
    const run = runLength(text, pos);
    const end = frameEnd(text, pos, run, frame);
    if (end !== -1) return end;
    pos += run + 1;
  }
}

/** Reads a quoted unit to its close quote, or to where `stop` ends its frame, in one pass. */
function readQuoted(
  text: string,
  at: number,
  unit: QuotedFrame,
  stop: (pos: number, run: number) => number
): UnitEnd {
  for (let pos = at; ; ) {
    const run = runLength(text, pos);
    if (closesFrame(text, pos, run, unit)) {
      return { kind: "closed", end: pos + run - unit.run, next: pos + run + 1 };
    }
    const end = stop(pos, run);
    if (end !== -1) return { kind: "stopped", end, next: end };
    if (LINE_BREAK.test(text.charAt(pos + run))) {
      // mutation-equivalent: a list resumes at a line unit's `next` and never reads its `end`
      return { kind: "line", end: pos + run, next: pos + run };
    }
    pos += run + 1;
  }
}

function bracketDepthChange(char: string, run: number): number {
  if (run > 0) return 0;
  if (char === "[") return 1;
  return char === "]" ? -1 : 0;
}

/**
 * Reads a list to its matching `]`. A quote opens an item only at an item's start, so the `'` of
 * `[it's x]` is content, and an item read whole keeps a `]` in it from closing the list. An item
 * also ends at a raw line break, so an unbalanced one cannot swallow the rest of the text.
 */
function readList(text: string, at: number, frame: Frame): UnitEnd {
  const stop = (pos: number, run: number): number => listFrameEnd(text, pos, run, frame);
  let depth = 1;
  let itemStart = true;
  for (let pos = at; ; ) {
    const run = runLength(text, pos);
    const stopped = stop(pos, run);
    if (stopped !== -1) return { kind: "stopped", end: stopped, next: stopped };
    const char = text.charAt(pos + run);
    if (itemStart && QUOTE.test(char)) {
      const item = readQuoted(text, pos + run + 1, { quote: char, run }, stop);
      // mutation-equivalent: without it the list resumes at the item's stop, where its frame stops it
      // again at the same index
      if (item.kind === "stopped") return item;
      pos = item.next;
    } else {
      depth += bracketDepthChange(char, run);
      if (depth === 0) return { kind: "closed", end: pos + 1, next: pos + 1 };
      pos += run + 1;
    }
    itemStart = run === 0 && LIST_ITEM_START.test(char);
  }
}

function skipBlanks(text: string, at: number): number {
  let end = at;
  while (BLANK.test(text.charAt(end))) end++;
  return end;
}

/** True when a quoted key's value ends after its unit: next comes syntax, a line or the frame. */
function keyValueEnds(text: string, at: number, frame: Frame): boolean {
  const next = skipBlanks(text, at);
  return (
    KEY_VALUE_END.test(text.charAt(next)) ||
    frameEnd(text, next, runLength(text, next), frame) !== -1
  );
}

/**
 * True when the run at `pos` and the character behind it end the line a shell word sits on: the
 * text's end, a line break (escaped at the frame's depth or a shallower one), or the close of a JSON
 * string around the frame, which holds an escaped command (a `'` is content there).
 */
function endsLine(text: string, pos: number, run: number, frame: QuotedFrame): boolean {
  const char = text.charAt(pos + run);
  if (char === "" || LINE_BREAK.test(char)) return true;
  if (char === '"') return run < frame.run;
  return ESCAPED_BREAK.test(char) && escapedBreakEnd(pos, run, frame.run) !== -1;
}

/** True when the shell word inside `frame` ends at `pos`, at the character behind its run. */
function endsShellWord(text: string, pos: number, frame: QuotedFrame): boolean {
  const run = runLength(text, pos);
  if (endsLine(text, pos, run, frame)) return true;
  // A blank, an operator or a backtick, or an escaped tab.
  const char = text.charAt(pos + run);
  return run === 0 ? SHELL_WORD_END.test(char) : char === "t";
}

/** True when `char` behind a run of `run` backslashes opens a quoted segment of the shell word. */
function opensSegment(char: string, run: number, frame: QuotedFrame): boolean {
  return QUOTE.test(char) && (run === frame.run || (char === "'" && run === 0));
}

/**
 * Where the shell word that goes on at `at`, behind a shell argument's close, ends. A quoted segment
 * in it is read whole; when the word ends right after one, its closing quote stays.
 */
function readShellWord(text: string, at: number, frame: QuotedFrame): number {
  let pos = at;
  while (!endsShellWord(text, pos, frame)) {
    const run = runLength(text, pos);
    const char = text.charAt(pos + run);
    if (!opensSegment(char, run, frame)) {
      pos += run + 1;
      continue;
    }
    const close = readSegment(text, pos + run + 1, char, run, frame);
    // An unclosed segment ends the word where its line ends.
    if (endsLine(text, close, runLength(text, close), frame)) return close;
    pos = close + run + 1;
    if (endsShellWord(text, pos, frame)) return close;
  }
  return pos;
}

/**
 * Where the quoted segment that starts at `at` closes (its run's start), or, as the cookie header's
 * value does, where its line ends before that: an unclosed quote does not take the lines after it.
 * The segment's close is no line end: it opened at the frame's run, or as a `'`.
 */
function readSegment(
  text: string,
  at: number,
  quote: string,
  quoteRun: number,
  frame: QuotedFrame
): number {
  for (let pos = at; ; ) {
    const run = runLength(text, pos);
    const closes = run === quoteRun && text.charAt(pos + run) === quote;
    if (closes || endsLine(text, pos, run, frame)) return pos;
    pos += run + 1;
  }
}

/**
 * True when the close at `end` is that of a shell argument that the value read on into: the last
 * quote like it before it stands after blanks behind a word (`-H '`). In a JSON-escaped note a `'`
 * frame's value reads on through the lines below, and it can end at the close of a later line's
 * `curl -H 'Cookie: sid=x':<value>`, whose glued word is value too. The scans back for one quote
 * end at the close before, so they never overlap and the reader stays linear.
 */
function closesShellArgument(text: string, end: number, frame: QuotedFrame): boolean {
  const open = text.lastIndexOf(frame.quote, end - 1) - frame.run;
  return BLANK.test(text.charAt(open - 1)) && opensShellArgument(text, open);
}

/**
 * The end of a value read to `end`, its frame's close: a shell argument goes on through its word
 * when the glued text holds a letter or a digit, and so does one that the value read on into (see
 * `closesShellArgument`). Punctuation alone (`"Cookie: sid=x", then ...` in prose) holds no value,
 * and taking it would leave the quote open, so a second pass would read on.
 */
function shellValueEnd(text: string, end: number, frame: Frame): number {
  if (frame === null || !closesFrame(text, end, frame.run, frame)) return end;
  if (frame.shell !== true && !closesShellArgument(text, end, frame)) return end;
  const after = end + frame.run + 1;
  if (!GLUED_AFTER_CLOSE.test(text.charAt(after))) return end;
  const wordEnd = readShellWord(text, after, frame);
  return LETTER_OR_DIGIT.test(text.slice(after, wordEnd)) ? wordEnd : end;
}

/**
 * A quoted or list unit decides only where the frame's end tests begin, so its `"` or `]` is not
 * taken for the frame's. Behind a quoted key, syntax after the unit ends the value; anything else
 * (`"cookie": "a"; sid=S`) is more value.
 */
function settleValue(
  text: string,
  header: CookieHeader,
  start: number,
  unit: UnitEnd
): { start: number; end: number } {
  // mutation-equivalent: a stopped unit's `next` is its frame's end, so reading on from there, or
  // testing a key's syntax there, ends at the same index
  if (unit.kind !== "closed") return { start, end: unit.end };
  if (header.keyForm && keyValueEnds(text, unit.next, header.frame)) {
    return { start, end: unit.end };
  }
  return {
    start,
    end: shellValueEnd(text, readToFrameEnd(text, unit.next, header.frame), header.frame),
  };
}

function readQuotedValue(
  text: string,
  header: CookieHeader,
  run: number,
  quote: string
): { start: number; end: number } {
  const { valueStart: start, frame } = header;
  const contentStart = start + run + 1;
  const stop = (pos: number, posRun: number): number => frameEnd(text, pos, posRun, frame);
  const unit = readQuoted(text, contentStart, { quote, run }, stop);
  const value = settleValue(text, header, start, unit);
  // mutation-equivalent: a value that is no key's always reads past its unit's close, so its end is
  // never the unit's
  if (!header.keyForm || unit.kind !== "closed" || value.end !== unit.end) return value;
  // A quoted key's value that ends at its own close goes with both its quotes. A kept quote pair
  // around the marker would not read back the same: a lone kept quote would close at the frame's
  // quote after it.
  // The pair around the marker alone is what the regex pass writes, and it stays.
  const marker = text.slice(contentStart, unit.end) === REDACTED;
  return marker ? { start: unit.next, end: unit.next } : { start, end: unit.next };
}

function readValue(text: string, header: CookieHeader): { start: number; end: number } {
  const { valueStart: start, frame } = header;
  const run = runLength(text, start);
  const opener = text.charAt(start + run);
  // A quote here opens the value, before any frame test: read as the frame's close, it would leave
  // `'Cookie: ' sid=S'` an empty value with the pair after it readable. The cost: the value of an
  // empty header in a quoted argument (`-H "Cookie: " url`) runs to the end of the line.
  if (QUOTE.test(opener)) return readQuotedValue(text, header, run, opener);
  const endsAtOnce = frameEnd(text, start, run, frame);
  // mutation-equivalent: no frame ends at a `[`, and reading to the frame's end from here makes the
  // same first test
  if (endsAtOnce !== -1) return { start, end: endsAtOnce };
  if (run === 0 && opener === "[") {
    return settleValue(text, header, start, readList(text, start + 1, frame));
  }
  return { start, end: shellValueEnd(text, readToFrameEnd(text, start, frame), frame) };
}

/**
 * A name starts after a non-word character, so `getCookie:` and `X-Cookie:` are not headers; after
 * an escaped line break or tab behind the letter of its escape.
 */
function startsName(text: string, at: number): boolean {
  const before = text.charAt(at - 1);
  if (!WORD_CHAR.test(before)) return true;
  return ESCAPED_SPACE.test(before) && text.charAt(at - 2) === "\\";
}

function matchName(text: string, at: number): number | null {
  HEADER_NAME.lastIndex = at;
  const name = HEADER_NAME.exec(text);
  return name === null ? null : at + name[0].length;
}

// A quoted key sits in a JSON string at the depth its closing quote's run (`2^d - 1`) shows, and
// that string's close ends the value; another run is no depth, so its frame is raw.
function keyFrame(quote: string, run: number): Frame {
  // mutation-equivalent: a fractional run never closes a frame, so it reads as raw
  return run > 0 && (run & (run + 1)) === 0 ? { quote, run: (run - 1) / 2, json: true } : null;
}

function matchHeader(text: string, at: number, state: HintState): CookieHeader | null {
  const nameEnd = matchName(text, at);
  if (nameEnd === null || !startsName(text, at)) return null;
  const keyRun = runLength(text, nameEnd);
  const keyQuote = text.charAt(nameEnd + keyRun);
  // Any run before the quote makes a key: the scan reads the run once, so it needs no bound, and a
  // run that is no JSON depth gives a raw frame.
  const keyForm = QUOTE.test(keyQuote);
  const colon = skipBlanks(text, keyForm ? nameEnd + keyRun + 1 : nameEnd);
  if (text.charAt(colon) !== ":") return null;
  const frame = keyForm ? keyFrame(keyQuote, keyRun) : state.frame;
  return { valueStart: skipBlanks(text, colon + 1), frame, keyForm };
}

function setHint(state: HintState, frame: Frame): void {
  Object.assign(state, { frame, markers: 0 });
}

// A quote opens a string at its depth, the same quote closes it, and the other quote inside it is
// content (`'h'` in `b"{ host: 'h' }"`, Python's repr of a JS object).
function trackOpenQuote(openQuotes: Map<number, string>, quote: string, run: number): void {
  const open = openQuotes.get(run);
  if (open === undefined) openQuotes.set(run, quote);
  else if (open === quote) openQuotes.delete(run);
}

function noteQuote(text: string, runStart: number, quote: string, run: number, state: HintState) {
  // The `]` of a marker written here opens nothing, so a second pass reads this quote as the first.
  trackOpenQuote(state.openQuotes, quote, run);
  const before = runStart === state.redactedEnd ? "]" : text.charAt(runStart - 1);
  // A string opens right after the opening quote of a string around it, as JSON.stringify of a
  // JSON string writes it (`"\"Cookie: ...`).
  const opensInside = QUOTE.test(before) && state.frame !== null && run > state.frame.run;
  const opens = runStart === 0 || QUOTE_OPENS_AFTER.test(before) || opensInside;
  setHint(state, opens ? { quote, run, shell: opensShellArgument(text, runStart) } : null);
}

/**
 * True when blanks behind a word stand right before `at`: a quote there opens a shell argument. No
 * word character stands right before it: the reader's quote opens a string, and
 * `closesShellArgument` tests for a blank. Each blank is read for the quote after it, once as the
 * reader passes it and once at most for the close after it, so the scan stays linear without a
 * bound.
 */
function opensShellArgument(text: string, at: number): boolean {
  let pos = at - 1;
  while (BLANK.test(text.charAt(pos))) pos--;
  return WORD_CHAR.test(text.charAt(pos));
}

/**
 * An escaped line break at depth `d` is a run of `2^(d-1)` backslashes, so the largest power of two
 * that divides the run gives the depth, and the string around it closes on a run one shorter, with
 * the quote of the string open at that depth. With no string open there the escapes are not JSON's
 * alone (Python's repr inside JSON writes its `'` and `"` unescaped), so the frame is raw: a guessed
 * quote could close the frame inside the value.
 */
function escapedBreakFrame(run: number, state: HintState): Frame {
  const depthRun = (run & -run) - 1;
  const quote = state.openQuotes.get(depthRun);
  return quote === undefined ? null : { quote, run: depthRun };
}

function advanceRun(text: string, at: number, state: HintState): number {
  const run = runLength(text, at);
  const char = text.charAt(at + run);
  if (QUOTE.test(char)) noteQuote(text, at, char, run, state);
  else if (ESCAPED_SPACE.test(char)) setHint(state, escapedBreakFrame(run, state));
  else {
    state.frame = null;
    return at + run;
  }
  return at + run + 1;
}

/** Moves past the character (or backslash run) at `at` and updates the frame hint for it. */
function advanceHint(text: string, at: number, state: HintState): number {
  const char = text.charAt(at);
  if (char === "\\") return advanceRun(text, at, state);
  if (QUOTE.test(char)) noteQuote(text, at, char, 0, state);
  else if (LINE_MARKER.test(char) && state.markers < LINE_MARKER_MAX) state.markers++;
  else state.frame = null;
  return at + 1;
}

function emptyHint(): HintState {
  return {
    frame: null,
    // mutation-equivalent: with no frame yet, markers count for nothing
    markers: 0,
    // mutation-equivalent: a quote at index 0 opens a frame anyway
    redactedEnd: -1,
    openQuotes: new Map(),
  };
}

/**
 * Where the value of the first header name in raw text inside the value `[start, end)` starts, or
 * -1. The scan reads the value's text as the reader reads any text, so a name that no quote opens a
 * frame right before, and that is no quoted key, is in raw text. A name behind such a quote, or a
 * quoted key (`"cookie": "a", ...`), has a value that can end before its line does.
 */
function rawNameInside(text: string, start: number, end: number): number {
  const state = emptyHint();
  for (let at = start; at < end; at = advanceHint(text, at, state)) {
    const header = matchHeader(text, at, state);
    if (header !== null && header.frame === null && !header.keyForm) return header.valueStart;
  }
  return -1;
}

/** Where the raw line that `at` is on ends: at its line break, or at the end of the text. */
function lineEndFrom(text: string, at: number): number {
  let end = at;
  while (end < text.length && !LINE_BREAK.test(text.charAt(end))) end++;
  return end;
}

/** Where `[start, end)` of `text` ends without its trailing blanks. */
function endBeforeBlanks(text: string, start: number, end: number): number {
  let trimmed = end;
  // mutation-equivalent: an end before the start slices to "", as an empty value does
  while (trimmed > start && BLANK.test(text.charAt(trimmed - 1))) trimmed--;
  return trimmed;
}

/**
 * A key's value that the key pass reads, and where the key pattern's match ends (`bare`): the
 * value's end without the segments glued to it (`keyValueEnd`).
 */
interface KeyValue extends Span {
  bare: number;
}

/** The last key value that starts at or before a position (`Span.at`), if any. */
type KeyAt = (at: number) => KeyValue | undefined;

/**
 * Where a cookie header's value that ends at `end` ends once read through key values (`keyAt`). A
 * value cannot end inside a key's value, which the key pass reads whole (a quoted value across a
 * line break, `Cookie: a"password="foo\nbar" <value>`): the value goes on behind the key's value
 * to its frame's end, as main's reader read it behind the key's marker. Only the last key that
 * starts before the end can hold it, or one whose value opens at the end, at the frame's close.
 * The value reads on there too, even where a shell closes the argument at the key's quote and
 * leaves the text behind it a word of its own (`curl -H "Cookie: a"password="\nbar"'<value>' -o
 * out.txt` loses ` -o out.txt`): which quotes a shell pairs depends on every quote before, which
 * escaping and quoted prefixes make guesswork, and a guess that keeps a word keeps a credential,
 * so the reader fails toward redacting. For the same reason the value also reads on from the end
 * of the key's value without its glued segments, and ends at the later of the two ends: the
 * segments can end the key's value before a quote that a shell pairs as an opening one
 * (`curl -H "Cookie: 'd''token: " "g"," <value>`, #8756). Behind a key's value that crosses a raw
 * line break in an escaped string's frame, `lines` says how the value goes on, and hears that one
 * did.
 */
function readThroughKeys(
  text: string,
  keyAt: KeyAt,
  end: number,
  frame: Frame,
  lines: LinesBehindKeys
): number {
  let at = end;
  let lineFrame = frame;
  for (;;) {
    const key = keyAt(at);
    if (key === undefined || at >= key.at + key.removed) return at;
    const keyEnd = key.at + key.removed;
    if (holdsNoRawLine(lineFrame) && crossesRawLine(text, at, keyEnd)) {
      lines.crossed = true;
      if (lines.raw) lineFrame = null;
    }
    const readOn = (from: number) =>
      shellValueEnd(text, readToFrameEnd(text, from, lineFrame), lineFrame);
    at = Math.max(readOn(keyEnd), readOn(key.bare));
  }
}

/**
 * How `readThroughKeys` reads on behind a key's value that crosses a raw line break, in an escaped
 * string's frame (a quote behind a backslash run) or a JSON string's (see `holdsNoRawLine`), and
 * whether one did. A shell argument goes on
 * over a raw line break, and an escaped string does not: no layer of escaping writes one raw. In
 * its frame the value read on to a quote in the next line's text, and that quote can sit inside a
 * cookie whose header name the value took: the rest of that cookie stayed readable
 * (`\"Cookie: x'password="` over `curl -H "Cookie: sid=x",<value>`, #8707). With `raw`, the value
 * goes on in raw text, to the end of that line.
 */
interface LinesBehindKeys {
  raw: boolean;
  crossed: boolean;
}

/**
 * True when `frame` is an escaped string's or a JSON string's, which no raw line break goes on in.
 */
function holdsNoRawLine(frame: Frame): boolean {
  return frame !== null && (frame.run > 0 || frame.json === true);
}

/** True when `[start, end)` of `text` holds a raw line break. */
function crossesRawLine(text: string, start: number, end: number): boolean {
  for (let pos = start; pos < end; pos++) if (LINE_BREAK.test(text.charAt(pos))) return true;
  return false;
}

const KEY_NAME = new RegExp(SECRET_NAME, "i");
const KEY_VALUE_AT = new RegExp(SECRET_KEY_VALUE_PATTERN.source, "iy");

// The key values inside the quoted value of the key at `value`, read on as the reader reads them.
const insideKeys = (text: string, value: { at: number; end: number }): KeyValue[] =>
  keysInsideQuotedValue(text, SECRET_KEY_VALUE_PATTERN, value, true).map((span) => ({
    ...span,
    bare: span.at + span.removed,
  }));

/**
 * The key values that the key pattern reads in `text` from `from`, a header's value start, on, as
 * the key pass would read them in a text that starts there. Elsewhere they are the key pass's own,
 * but a key's value that holds the header's name can take the names of the keys inside the
 * header's value: in `password='` over `curl -H "Cookie: a\"b'password="\nbar" <value>"`, the
 * first key's value runs to `b'` and takes `password=`, so the key pass reads no key at the
 * argument's close, and the header's value would stop there. The key that holds the name is no key
 * of the header's value (`password="Cookie: sid=<value>\nbar" and more` keeps ` and more`).
 * The keys are read only as far as `keyAt` asks: a key whose value starts at or before a position
 * has its name before it, so the search for names reads only the text up to that position, and
 * goes on from the last key's end. The header's value reads on past each position it asks for, so
 * each character of the value is searched once, and each key is matched once, at its name. The key
 * names inside the last key's quoted value have values of their own, which a delimiter of their own
 * can close past the outer value, over a line break (see `keysInsideQuotedValue`, #8757): `keyAt`
 * gives the last key, read on to the end of the furthest of them. Keys inside a value that lies under an earlier one's are not read again (see
 * `readsKeysInside`).
 */
function keysFrom(text: string, from: number): KeyAt {
  let last: KeyValue | undefined;
  let inside: KeyValue[] = [];
  let glueEnd = 0;
  let innerEnd = 0;
  let pos = from;
  return (at) => {
    for (;;) {
      const name = KEY_NAME.exec(text.slice(pos, at));
      if (name === null) break;
      KEY_VALUE_AT.lastIndex = pos + name.index;
      const match = KEY_VALUE_AT.exec(text);
      if (match === null) {
        pos += name.index + 1;
        continue;
      }
      const valueAt = match.index + match[1].length;
      const end = keyValueEnd(text, match, glueEnd);
      if (readsKeysInside({ at: valueAt, end }, glueEnd, innerEnd)) {
        inside = insideKeys(text, { at: valueAt, end });
        innerEnd = furthestEnd(inside, innerEnd);
      }
      // A key inside the segments glued to an earlier key's quoted value reaches their end too.
      glueEnd = Math.max(glueEnd, end);
      pos = match.index + match[0].length;
      last = { at: valueAt, removed: glueEnd - valueAt, bare: pos };
    }
    // A key read before the last ends before the last one's name, so before `at`, or with the
    // segments glued to its value, where the last one ends too. A key inside the last one's quoted
    // value can reach further.
    if (last === undefined || last.at > at) return undefined;
    return { ...last, removed: furthestEnd(inside, last.at + last.removed) - last.at };
  };
}

/** A cookie header the reader read: where its name starts, and the frame its value sits in. */
interface HeaderRead {
  at: number;
  frame: Frame;
  /** Where its value ends. */
  end: number;
  /** Where the marker goes over its value, and over the values that names inside it start. */
  edits: Span[];
  /** What those markers take out. */
  removed: string[];
}

/**
 * Each cookie header in `text`, in order, and where the marker goes over its value, which ends where
 * `endOf` ends it: the shared reader reads on through the keys in a value (see `readThroughKeys` and
 * `keysFrom`), and `readsBehindKeys` reads it as main's reader read it, up to where a shared read
 * that stands ends it, and puts the marker over the rest of main's read.
 *
 * A header name inside a value starts a value of its own. Read past, the name would hide that value
 * from the reader, and the marker over the value around it would hide the name from every other
 * pass: in `password="Cookie: ""Cookie: \nsid=<value>` the first value ends at `\n`, the escape of
 * a line break, and the second runs on past it. A name in raw text has a raw header's value, which
 * runs to the end of its line, so the marker goes on to the end of the line that the value around it
 * ends on. Where that marker already reaches past a value, the value's names add nothing and are
 * not read, so each line is read once more at most.
 * Not covered: a name behind a quote that opens a frame inside the value, whose own value can end
 * inside the value or past it (finding where would cost a scan for each such name), and a list
 * behind a name inside a value, which ends with that line.
 */
function readCookieHeaders(text: string, endOf: EndOfValue): HeaderRead[] {
  const state = emptyHint();
  const reads: HeaderRead[] = [];
  const take = (read: HeaderRead, start: number, valueEnd: number): void => {
    const marked = markValue(text, start, valueEnd, read);
    if (marked !== undefined) state.redactedEnd = marked;
  };
  // The end of the line that the last value a name inside a value started runs to.
  let reach = 0;
  let at = 0;
  // mutation-equivalent: at the text's end no header matches and the step leaves the loop
  while (at < text.length) {
    const header = matchHeader(text, at, state);
    if (header === null) {
      at = advanceHint(text, at, state);
      continue;
    }
    const value = readValue(text, header);
    const end = endOf(value, header, at);
    const read: HeaderRead = { at, frame: header.frame, end, edits: [], removed: [] };
    if (reach < end) {
      const inner = rawNameInside(text, header.valueStart, end);
      if (inner !== -1) {
        reach = lineEndFrom(text, end);
        take(read, inner, reach);
      }
    }
    // Last, so that the reader goes on behind this value's marker (`redactedEnd`).
    take(read, value.start, end);
    reads.push(read);
    setHint(state, null);
    // mutation-equivalent: the value ends after the header's name, and only blanks lie between the
    // trimmed end and this one, which change no hint once it is cleared
    at = end;
  }
  return reads;
}

/**
 * Puts the marker over the value `[start, end)` of `text` into `read`, and returns where the marker
 * ends, unless the value is only blanks or only the marker. Trailing blanks stay, so
 * `Cookie: [redacted] ` reads back as the marker.
 */
function markValue(
  text: string,
  start: number,
  end: number,
  read: Pick<HeaderRead, "edits" | "removed">
): number | undefined {
  const trimmed = endBeforeBlanks(text, start, end);
  const removed = text.slice(start, trimmed);
  if (removed === "" || removed === REDACTED) return undefined;
  read.edits.push({ at: start, removed: trimmed - start });
  read.removed.push(removed);
  return trimmed;
}

/** Where the value of the header read at `at` ends, given the value main's reader reads there. */
type EndOfValue = (
  value: { start: number; end: number },
  header: CookieHeader,
  at: number
) => number;

/**
 * The reads of the key pass's output, as main's reader read it, of the headers that it reads raw and
 * the shared text reads in a quoted frame, and of those that the shared text does not read at all,
 * with their edits mapped onto the shared text. The key's value can be the character a header's
 * frame is read from: behind `password=:` a quote opens an item, whose value ends at its quote or at
 * an escaped line break, and behind `password=[redacted]` it opens nothing, so the value runs on to
 * the end of its line. A header that a value around it hides from the shared reader (`get` gives
 * `undefined`, not `null`, for it) has no read there, in any frame: in
 * `password="Cookie: a"curl -H "Cookie: b"":"<value>"` the value of the header inside the key's
 * value reads on over `Cookie: b` and ends at its quote, and only the key pass's output shows the
 * curl cookie's header. Elsewhere the shared text's read stands, as the other passes expect: there a
 * key's marker can hide what ends the header's value (`"Cookie: a"=token=" <value>" url` keeps
 * ` url`), and the value of such a header here ends where the shared read ends it: here a key's
 * marker can take the quote that closes a header's argument, and the value would read on over the
 * headers behind it, which the shared text can hide too (`curl -H 'Cookie: a"b'password='\nx'`
 * above `password="Cookie: a"curl -H "Cookie: b"":"<value>"`, escaped twice: ORACLE_SEED=150800319
 * on 828b6cb2d). The reader goes on from each value's end, so it reads each character once. The
 * rest of main's read past that end goes too, as main's marker took it, though the reader goes on
 * from the end: where the shared read ends at the `'` behind a key's value, main's read reads on
 * behind the key's marker (`curl -H 'Cookie:''password='\n'' <value>`, Codex's security review of
 * 7dc597e15).
 */
function readsBehindKeys(
  shared: readonly HeaderRead[],
  afterKeys: { text: string; edits: Edit[] }
): Array<Pick<HeaderRead, "edits" | "removed">> {
  const reads = new Map(shared.map((read) => [read.at, read]));
  const before = positionsAcross(afterKeys.edits, false);
  const after = positionsAcross(afterKeys.edits, true);
  // The shared read that stands for a header read here in `frame`, if the shared text's read stands.
  const standing = (at: number, frame: Frame): HeaderRead | undefined => {
    const read = reads.get(before(at));
    return read === undefined || (read.frame !== null && frame === null) ? undefined : read;
  };
  // What main's reads take out past where the shared reads that stand end them.
  const past: Pick<HeaderRead, "edits" | "removed"> = { edits: [], removed: [] };
  const endOf: EndOfValue = (value, header, at) => {
    const read = standing(at, header.frame);
    if (read === undefined) return value.end;
    const end = after(read.end);
    markValue(afterKeys.text, end, value.end, past);
    return Math.min(value.end, end);
  };
  const behind = readCookieHeaders(afterKeys.text, endOf).filter(
    (read) => standing(read.at, read.frame) === undefined
  );
  return [...behind, past].map((read) => ({
    removed: read.removed,
    edits: read.edits.map((edit) => spanBefore(edit, before)),
  }));
}

/**
 * Which passes took a value out: main's regex passes, the reader that runs before the key pass, or
 * main's key and `Bearer` reads (`MAIN_READS`, only for the guards), each on the note itself, or any
 * of them on a text that one of the note's JSON strings holds (`decoded`, see `decodedTexts`). The
 * write guard compares each apart, so its verdict on the regex passes' values is main's own: a value
 * the reader takes out of the previous text never excuses one the regex takes out of the new.
 */
type RemovalSource = "regex" | "reader" | "main" | "decoded";

/** What the passes wrote, and every edit they made on the way, pass by pass, for `placesAfter`. */
interface Passes {
  text: string;
  artifacts: number[];
  edits: Edit[][];
}

/**
 * The standalone patterns, in order, where each `]` that the signed-URL pattern added ended up in
 * the result, and the edits of each pattern.
 */
function redactStandalone(text: string, fromRegex: (removed: string) => void): Passes {
  let redacted = text;
  let artifacts: number[] = [];
  const passes: Edit[][] = [];
  let edits: Edit[] = [];
  let added: number[] | null = null;
  // mutation-equivalent: every pattern starts its own count at 0 below
  let shift = 0;
  const replaceStandalone = (match: string, offset: number, whole: string): string => {
    fromRegex(match);
    if (MARKER_HEAD.test(match) && whole.charAt(offset + match.length) === "]") {
      (added ??= []).push(offset + shift + REDACTED.length - 1);
    }
    edits.push({ at: offset, removed: match.length, added: REDACTED.length });
    shift += REDACTED.length - match.length;
    return REDACTED;
  };
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    edits = [];
    added = null;
    shift = 0;
    redacted = redacted.replace(pattern, replaceStandalone);
    // mutation-equivalent: with nothing tracked, following moves nothing
    if (artifacts.length > 0) artifacts = followPositions(artifacts, edits);
    // Only the signed-URL pattern adds, and no pattern before it tracked anything, so the two lists
    // are never both in play and the result stays ascending. `removeAt` asserts it.
    if (added !== null) artifacts = [...artifacts, ...added];
    passes.push(edits);
  }
  return { text: redacted, artifacts, edits: passes };
}

/**
 * The redaction passes, in order, each on the previous pass's output. `onRemoved` hears what each
 * replacement took out, so a caller can tell credentials apart instead of only counting them.
 *
 * The signed-URL pattern's value stops before `]`, so on a marker that is already in the text it
 * matches `[redacted` and writes `[redacted]` in front of the `]` that was there: `[redacted]]`, one
 * more `]` on every pass. The passes keep doing that, because the write guard compares what they take
 * out and the later passes read what they leave. `artifacts` lists where each `]` that such a match
 * added ended up in the returned text, so `redactSecretLike` can take it out and the `]` stops
 * growing. Each pass after the signed-URL pattern must report its edits to `followPositions`. Other
 * second-pass changes (a key next to a marker) stay as they are on main.
 */
function runRedactionPasses(
  text: string,
  onRemoved: (removed: string, source: RemovalSource) => void,
  readsMain = false
): Passes {
  const fromRegex = (removed: string): void => onRemoved(removed, "regex");
  // First, while the value is still whole: a standalone pattern that redacts the head of a cookie
  // would end the value there and leave its tail readable.
  const cookieEdits: Edit[] = [];
  const afterCookies = text.replace(
    COOKIE_HEADER_PATTERN,
    (match: string, prefix: string, opener: string | undefined, offset: number) => {
      // mutation-equivalent: `opener` is undefined or a string, and "" or undefined both add nothing
      const kept = `${prefix}${opener ?? ""}`;
      fromRegex(match.slice(kept.length));
      cookieEdits.push({
        at: offset + kept.length,
        removed: match.length - kept.length,
        added: REDACTED.length,
      });
      return `${kept}${REDACTED}`;
    }
  );
  const standalone = redactStandalone(afterCookies, fromRegex);
  const { text: redacted, artifacts } = standalone;
  // On the text the key pass and the reader read, as main's key read read main's.
  if (readsMain) {
    for (const pattern of MAIN_READS) {
      for (const match of redacted.matchAll(pattern)) {
        // Only the key read has a group; the `Bearer` read's value is all of its match.
        const value = match[0].slice(match[1]?.length ?? 0);
        onRemoved(value, "main");
      }
    }
  }
  // The key pass and the reader both read what the passes above left, and the marker goes over
  // every span that either takes. Run only one on the other's output, the first would hide a name
  // from the second: a key's value can take a header's name (`password="` over `curl -H "Cookie: ...`
  // reads to the argument's quote and on through `Cookie:`), and a header's value can take a key's
  // name (`"Cookie:="=password=" <value>` reads on to the quote behind `password=`). The reader
  // adds the rest of a value that the regex ended early (at a quote, a `]` or a marker inside it).
  // The reader reads on behind a key's value that a header's value would end inside, or that opens
  // at the frame's close the header's value ends at (see `readThroughKeys`), and it also reads the
  // key pass's output, as main's reader did, for the headers whose frame the key's value changes
  // (see `readsBehindKeys`): in a JSON string, the value of `password=:'Cookie:\n<value>` stops at
  // the escaped line break in this text, and reads through it behind `password=[redacted]'`. Where
  // the key pass reads a value two ways (see `keyValueEdits`), the reader reads behind each.
  const keys = keyValueEdits(redacted, fromRegex);
  const readThrough =
    (lines: LinesBehindKeys): EndOfValue =>
    (value, header) =>
      readThroughKeys(redacted, keysFrom(redacted, value.start), value.end, header.frame, lines);
  const inFrame: LinesBehindKeys = { raw: false, crossed: false };
  const shared = readCookieHeaders(redacted, readThrough(inFrame));
  // Where a key's value crossed a raw line in an escaped string's frame, the text is read again with
  // the value going on in raw text behind it (#8707), and the marker goes over what either read
  // takes: the read in the frame stays, so no value that it takes is left readable.
  const sharedEnds = new Map(shared.map((read) => [read.at, read.end]));
  const inRawLines = inFrame.crossed
    ? readCookieHeaders(redacted, readThrough({ raw: true, crossed: false })).filter(
        (read) => sharedEnds.get(read.at) !== read.end
      )
    : [];
  const reads = [
    ...shared,
    ...inRawLines,
    ...keys.outputs.flatMap((edits) => readsBehindKeys(shared, writeMarkers(redacted, edits, []))),
  ];
  for (const read of reads) for (const removed of read.removed) onRemoved(removed, "reader");
  const marked = writeMarkers(
    redacted,
    keys.edits,
    reads.flatMap((read) => read.edits)
  );
  return {
    text: marked.text,
    artifacts: followPositions(artifacts, marked.edits),
    edits: [cookieEdits, ...standalone.edits, marked.edits],
  };
}

/**
 * Where each of the ascending `positions` of the text that `passes` read stands in what
 * `redactSecretLike` returns of it (their text without the artifacts), or -1 where a marker took
 * the character.
 */
function placesAfter(positions: readonly number[], passes: Passes): number[] {
  let places = positions;
  // mutation-equivalent: a pass with no edits moves no place
  for (const edits of passes.edits) if (edits.length > 0) places = followPlaces(places, edits);
  // An artifact is a `]` that a marker added, so no character of the text stands at one.
  return places.map((place) =>
    place === -1 ? -1 : place - (lastAtOrBefore(passes.artifacts, place) + 1)
  );
}

/** How far a walk through the markers that a pass wrote has come: the next one, and the shift before it. */
interface MarkerWalk {
  next: number;
  shift: number;
}

/**
 * Where the character at `position` of the text that `edits` wrote came from: the edit whose marker
 * holds it, or its place in the text before them. `walk` moves past the markers before it, so the
 * positions it is asked about must ascend.
 */
function sourceOf(
  walk: MarkerWalk,
  edits: readonly Edit[],
  position: number
): { marker: Edit | null; place: number } {
  while (
    walk.next < edits.length &&
    edits[walk.next].at + walk.shift + edits[walk.next].added <= position
  ) {
    walk.shift += edits[walk.next].added - edits[walk.next].removed;
    walk.next++;
  }
  const edit = walk.next < edits.length ? edits[walk.next] : null;
  const marker = edit !== null && edit.at + walk.shift <= position ? edit : null;
  return { marker, place: position - walk.shift };
}

/**
 * The ascending, apart `spans` of the text that `edits` wrote as spans of the text before them: an
 * end inside a marker goes to that end of what the marker replaced. One pass over both lists.
 */
function spansBeforeEdits(spans: readonly Span[], edits: readonly Edit[]): Span[] {
  const starts: MarkerWalk = { next: 0, shift: 0 };
  const ends: MarkerWalk = { next: 0, shift: 0 };
  return spans.map((span) => {
    const first = sourceOf(starts, edits, span.at);
    // The span's last character, so that a marker that ends where the span ends holds it.
    const last = sourceOf(ends, edits, span.at + span.removed - 1);
    const at = first.marker === null ? first.place : first.marker.at;
    const to = last.marker === null ? last.place + 1 : last.marker.at + last.marker.removed;
    return { at, removed: to - at };
  });
}

/** `spans` in order, with those that overlap or touch as one. */
function mergeSpans(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const span of spans.sort((a, b) => a.at - b.at)) {
    const last = merged.at(-1);
    if (last !== undefined && span.at <= last.at + last.removed) {
      last.removed = Math.max(last.removed, span.at + span.removed - last.at);
    } else merged.push({ ...span });
  }
  return merged;
}

/** The spans of the text that `passes` read whose characters their output does not show. */
function takenSpans(passes: Passes): Span[] {
  const spans: Span[] = [];
  passes.edits.forEach((edits, pass) => {
    let before: Span[] = edits;
    // mutation-equivalent: a pass with no edits moves no span, and no span moves none
    for (let earlier = pass - 1; earlier >= 0 && before.length > 0; earlier--) {
      if (passes.edits[earlier].length > 0)
        before = spansBeforeEdits(before, passes.edits[earlier]);
    }
    spans.push(...before);
  });
  return mergeSpans(spans);
}

// A note is often JSON, or holds it: the memory harvest writes a tool result as JSON
// (memoryToolText.ts serializeToolValue), and a tool's output can hold JSON of its own. The passes
// read such a text as it stands, so a run of backslashes has to tell them how deep a quote or a line
// break sits, and it does not: a Windows path (`C:\new`) reads like an escaped line break, and an
// item of a list of strings reads on into the next. So every JSON string of the note is decoded, and
// so is every JSON string that a decoded text holds, down to `JSON_LAYERS_MAX` layers, and the passes
// read each decoded text as raw text. The note's own reading stays, and the output takes the union:
// what any reading takes. A note escaped once or twice then hides what its raw text hides, and a text
// that only looks escaped (a quoted Windows path in a shell command) loses nothing that the note's
// own reading takes. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15, Option A on PR 8699.

/** Notes escaped once or twice (the laws' domain), and one layer more. */
const JSON_LAYERS_MAX = 3;
/** What the character after a backslash in a JSON string stands for, but `u` and its four hex digits. */
const JSON_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
const HEX_DIGITS = /^[0-9a-fA-F]*$/;
const UNICODE_ESCAPE_DIGITS = 4;
/** What a JSON string's characters stop at: its close, an escape, or a character it cannot hold. */
// eslint-disable-next-line no-control-regex -- a JSON string holds no control character raw
const STRING_STOP = /["\\\x00-\x1f]/g;

/**
 * A text that a JSON string of the note holds, and where its characters stand in the note: the
 * character at `i` came from `origin(i)` up to `origin(i + 1)` (an escape is all of its sequence).
 */
interface DecodedText {
  text: string;
  origin: (position: number) => number;
  /** The text that this one reads with line feeds for its other breaks (`withBreaksAsLineFeeds`). */
  base?: string;
}

/** The first `"` at or after `from` that no backslash right before it escapes, or -1. */
function nextOpeningQuote(text: string, from: number): number {
  let open = text.indexOf('"', from);
  while (open > 0 && text.charCodeAt(open - 1) === BACKSLASH) open = text.indexOf('"', open + 1);
  return open;
}

/** What an escape in a JSON string stands for and how long it is, or how it is not one. */
type JsonEscape = { meaning: string; length: number } | "cut" | "invalid";

/** The escape at `at` of `text`: `cut` where the end of the text cuts it, `invalid` where JSON has none. */
function readEscape(text: string, at: number): JsonEscape {
  const escape = text.charAt(at + 1);
  const length = escape === "u" ? 2 + UNICODE_ESCAPE_DIGITS : 2;
  const digits = text.slice(at + 2, at + length);
  // An escape that the end cuts is cut where what is left of it could still be one.
  if (at + length > text.length) return HEX_DIGITS.test(digits) ? "cut" : "invalid";
  const meaning =
    escape !== "u"
      ? JSON_ESCAPES.get(escape)
      : HEX_DIGITS.test(digits)
        ? String.fromCharCode(Number.parseInt(digits, 16))
        : undefined;
  return meaning === undefined ? "invalid" : { meaning, length };
}

/** A JSON string read from its content's start: its text, or null where it breaks the grammar. */
interface JsonString {
  decoded: DecodedText | null;
  /** Where the next string can open: past its close, or where it broke the grammar. */
  resume: number;
}

/**
 * The JSON string whose content starts at `start`, read one character at a time: it ends at its
 * close, or where the end of the text cuts it (an escape that the end cuts ends it before the
 * escape).
 */
function decodeEscapes(
  text: string,
  start: number,
  origin: (position: number) => number
): JsonString {
  const chars: string[] = [];
  const starts: number[] = [];
  let at = start;
  while (at < text.length && text.charAt(at) !== '"') {
    const char = text.charAt(at);
    if (char < " ") return { decoded: null, resume: at };
    let meaning = char;
    let length = 1;
    if (char === "\\") {
      const escape = readEscape(text, at);
      if (escape === "invalid") return { decoded: null, resume: at };
      if (escape === "cut") break;
      ({ meaning, length } = escape);
    }
    chars.push(meaning);
    starts.push(origin(at));
    at += length;
  }
  const end = origin(at);
  return {
    decoded: { text: chars.join(""), origin: (position) => starts[position] ?? end },
    resume: at + 1,
  };
}

/** The JSON string whose content starts at `start`. One without an escape is a slice of `text`. */
function readJsonString(
  text: string,
  start: number,
  origin: (position: number) => number
): JsonString {
  STRING_STOP.lastIndex = start;
  const stop = STRING_STOP.exec(text);
  if (stop?.[0] === "\\") return decodeEscapes(text, start, origin);
  // mutation-equivalent: a stop of none and a stop at the end of the text both resume past it
  const end = stop?.index ?? text.length;
  if (stop !== null && stop[0] !== '"') return { decoded: null, resume: end };
  return {
    decoded: { text: text.slice(start, end), origin: (position) => origin(start + position) },
    resume: end + 1,
  };
}

// What follows a string in JSON: the end of the text, a blank, or a separator or close.
const JSON_AFTER_STRING = /^$|[\s,:\]}]/;

/**
 * The texts that the JSON strings of `text` hold, with `origin` mapping a position of `text` to the
 * note. A string opens at a `"` that no backslash escapes: behind one, the quote belongs to a string
 * escaped once more, whose text around it is only a fragment here. A string is that `"`, then
 * characters of which none is below U+0020, a backslash before one of `"\/bfnrt`, or `\u` and four
 * hex digits, then a `"`, or the end of the text, which a cap may cut it at. Where a string breaks
 * that grammar there is none, and the scan goes on from where it broke: a `"` before that point would
 * have closed the string, so no string starts in between. Each character is read once. `strings`
 * gets the span of each string that JSON could hold as it stands: what follows its close is the end,
 * a blank, a separator or a close (a quote glued to a word, `"\nCookie: a"b`, closes no JSON
 * string), or the end of the text cuts it.
 */
function decodeJsonStrings(
  text: string,
  origin: (position: number) => number,
  quotes: Span[],
  strings: Span[]
): DecodedText[] {
  const decoded: DecodedText[] = [];
  // Past the last string `open` is -1: no index of the text, so the scan ends on any other value too.
  for (let open = nextOpeningQuote(text, 0); open >= 0; ) {
    const string = readJsonString(text, open + 1, origin);
    if (string.decoded !== null) {
      decoded.push(string.decoded);
      quotes.push(charOrigin(origin, open));
      // The string's close, where the end of the text did not cut it.
      const close = string.resume - 1;
      const closed = text.charAt(close) === '"';
      if (closed) quotes.push(charOrigin(origin, close));
      if (!closed || JSON_AFTER_STRING.test(text.charAt(string.resume))) {
        strings.push({ at: open, removed: string.resume - open });
      }
    }
    open = nextOpeningQuote(text, string.resume);
  }
  return decoded;
}

/** The span of the note that the character at `position` came from (an escape is all of it). */
function charOrigin(origin: (position: number) => number, position: number): Span {
  const at = origin(position);
  return { at, removed: origin(position + 1) - at };
}

// JavaScript and the key pass end a line at U+2028 and U+2029, as at a line feed, but the cookie
// reader reads on over them: a header's value that ended its line took the next one, and a secret
// there that a line feed hides stayed readable (#8684). A note can also hold text of more than one
// layer of escaping (a fragment of JSON in raw text, a raw line inside a string), whose line breaks
// are escapes that no JSON string around them decodes: a URL's userinfo read on over `\n` to the
// next line's `@` and took its key's name (#8702), and a quote before a break escaped one layer
// deeper left a cookie's value open to a quote on the next line (#8703). So a text that holds such
// a break, the note or a text its JSON strings hold, is read again with a line feed for each: a
// U+2028, a U+2029, or a backslash run and the letter `n` or `r`. Its own reading stays in the
// union. Changing the passes instead would show what their read over the break hides only by
// taking the rest of the text: a key whose value follows an escaped break in raw text
// (`password:\n<value>`), which main shows when a line feed ends a cookie header's line.
// A run is matched only from its first backslash, so a long run that no letter ends is read once.
const BREAKS_READ_AS_LINE_FEEDS = /[\u2028\u2029]|(?<!\\)\\+[nr]/g;

/**
 * The breaks of `text` that its reading with line feeds reads as one: each that
 * `BREAKS_READ_AS_LINE_FEEDS` finds, but an escape inside one of its JSON strings (`strings`,
 * ascending). The reading of that string's text has a line feed there already, and the note's own
 * reading reads the escape as JSON's.
 */
function breaksToRead(text: string, strings: readonly Span[]): Span[] {
  const breaks: Span[] = [];
  let string = 0;
  // The pattern's lastIndex is never moved, so each scan starts at the text's start.
  for (const found of text.matchAll(BREAKS_READ_AS_LINE_FEEDS)) {
    while (string < strings.length && strings[string].at + strings[string].removed <= found.index) {
      string++;
    }
    // A span starts at its string's opening `"`, and no break starts with a quote, so `at` never
    // equals the break's index: no note tells `<=` from `<` here, and the old gap check listed it.
    const inString = string < strings.length && strings[string].at <= found.index;
    if (found[0].length === 1 || !inString)
      breaks.push({ at: found.index, removed: found[0].length });
  }
  return breaks;
}

/**
 * `decoded` read with line feeds: once with one for each break that `breaksToRead` reads, if it
 * holds one, and once more with one only for those that join its lines (`joiningBreaks`), where
 * that is fewer.
 */
function withBreaksAsLineFeeds(decoded: DecodedText, strings: readonly Span[]): DecodedText[] {
  const breaks = breaksToRead(decoded.text, strings);
  if (breaks.length === 0) return [];
  const joining = joiningBreaks(breaks);
  const readings = [withLineFeedsAt(decoded, breaks)];
  if (joining.length < breaks.length) readings.push(withLineFeedsAt(decoded, joining));
  return readings;
}

// A text whose breaks are of more than one kind can be two layers of text spliced together: a raw
// line between lines that a U+2028 joins (an escaped header's open value above
// `password=:'Cookie:\n<value>`, #8737), or a curl line that holds `\n` between lines that `\\n`
// joins. Read with a line feed at every break, the inner line ends at its own escape, and a cookie
// header there ends its line with no value. So that text is read once more with a line feed only
// for the breaks that join its lines: its U+2028s and U+2029s where it holds them, else every
// escaped break but the shallowest. The reading at every break stays, because other lines of the
// same text need their escapes read as line ends (#8702, #8703): JSON.stringify writes a U+2028 raw
// beside the escapes it writes.
function joiningBreaks(breaks: readonly Span[]): readonly Span[] {
  // A U+2028 or U+2029 is one character; an escaped break is a backslash run and its letter.
  let separators = false;
  let shallowest = Number.POSITIVE_INFINITY;
  let deepest = 0;
  for (const { removed } of breaks) {
    if (removed === 1) separators = true;
    else {
      shallowest = Math.min(shallowest, removed);
      deepest = Math.max(deepest, removed);
    }
  }
  if (separators && deepest > 0) return breaks.filter((found) => found.removed === 1);
  return shallowest < deepest ? breaks.filter((found) => found.removed !== shallowest) : breaks;
}

/** `decoded` with a line feed for each of `breaks`. */
function withLineFeedsAt(decoded: DecodedText, breaks: readonly Span[]): DecodedText {
  const { text, origin } = decoded;
  const parts: string[] = [];
  const starts: number[] = [];
  let from = 0;
  for (const { at, removed } of breaks) {
    // The line feed stands for all of its break, as a decoded escape does.
    for (let position = from; position <= at; position++) starts.push(origin(position));
    parts.push(text.slice(from, at), "\n");
    from = at + removed;
  }
  for (let position = from; position < text.length; position++) starts.push(origin(position));
  parts.push(text.slice(from));
  const end = origin(text.length);
  return { text: parts.join(""), origin: (position) => starts[position] ?? end, base: text };
}

/**
 * The texts that the JSON strings of `text` hold, and those their own strings hold, by layer, and
 * the spans of the note that the quotes opening and closing those strings came from. Each of those
 * texts, and `text` itself, is read with line feeds for its other line breaks too.
 */
function decodedTexts(text: string): { texts: DecodedText[]; quotes: Span[] } {
  const texts: DecodedText[] = [];
  const quotes: Span[] = [];
  const lineFeeds: DecodedText[] = [];
  let layer: DecodedText[] = [{ text, origin: (position) => position }];
  for (let depth = 0; layer.length > 0; depth++) {
    const inner: DecodedText[] = [];
    for (const outer of layer) {
      const strings: Span[] = [];
      if (depth < JSON_LAYERS_MAX) {
        inner.push(...decodeJsonStrings(outer.text, outer.origin, quotes, strings));
      }
      lineFeeds.push(...withBreaksAsLineFeeds(outer, strings));
    }
    texts.push(...inner);
    layer = inner;
  }
  return { texts: [...texts, ...lineFeeds], quotes };
}

/**
 * What the passes take out of each decoded text read so far, by its text. A note's strings repeat
 * (the keys of a list of JSON objects), and so do those of the next round's text, so each distinct
 * text is read once.
 */
type TakenByText = Map<string, readonly Span[]>;

/** The spans of `text` whose characters the passes take. */
function takenFromDecodedText(text: string): Span[] {
  // A marker that the passes take and write back as it was (`?sig=[redacted]`) takes nothing.
  return takenSpans(runRedactionPasses(text, () => undefined)).filter((span) => {
    const end = span.at + span.removed;
    return !MARKER_HEAD.test(text.slice(span.at, end)) || text.charAt(end) !== "]";
  });
}

/** The spans of the note whose characters the passes take out of some decoded text. */
function takenFromDecodedTexts(decoded: readonly DecodedText[], known: TakenByText): Span[] {
  const taken: Span[] = [];
  for (const { text, origin } of decoded) {
    let spans = known.get(text);
    // mutation-equivalent: reading a text again takes the spans it took
    if (spans === undefined) {
      spans = takenFromDecodedText(text);
      known.set(text, spans);
    }
    for (const span of spans) {
      const at = origin(span.at);
      taken.push({ at, removed: origin(span.at + span.removed) - at });
    }
  }
  return mergeSpans(taken);
}

/** The spans between the ascending, apart `spans`, and all of the text after the last. */
function gapsBetween(spans: readonly Span[]): Span[] {
  const gaps: Span[] = [];
  let at = 0;
  for (const span of spans) {
    if (span.at > at) gaps.push({ at, removed: span.at - at });
    at = span.at + span.removed;
  }
  gaps.push({ at, removed: Number.POSITIVE_INFINITY });
  return gaps;
}

/**
 * Where the ascending, apart spans of `a` and those of `b` overlap. The last span of `b` runs on
 * past every text (gapsBetween), so `b` outlasts `a`.
 */
function overlaps(a: readonly Span[], b: readonly Span[]): Span[] {
  const both: Span[] = [];
  let inA = 0;
  let inB = 0;
  while (inA < a.length) {
    const at = Math.max(a[inA].at, b[inB].at);
    const endA = a[inA].at + a[inA].removed;
    const endB = b[inB].at + b[inB].removed;
    const end = Math.min(endA, endB);
    if (end > at) both.push({ at, removed: end - at });
    if (endA <= endB) inA++;
    else inB++;
  }
  return both;
}

/** What of the ascending, apart `spans` lies outside the ascending, apart `taken`. */
function spansOutside(spans: readonly Span[], taken: readonly Span[]): Span[] {
  return overlaps(spans, gapsBetween(taken));
}

/**
 * The passes over `text`, with a marker over each character that the reading of a text that its JSON
 * strings hold takes (see `decodedTexts`), and whether such a reading took one that the passes left.
 */
function redactOnce(text: string, known: TakenByText): { text: string; decodedTook: boolean } {
  const passes = runRedactionPasses(text, () => undefined);
  const redacted = removeAt(passes.text, passes.artifacts);
  const decoded = decodedTexts(text);
  const taken = takenFromDecodedTexts(decoded.texts, known);
  // mutation-equivalent: with nothing taken out of a decoded text, nothing below is left of it
  if (taken.length === 0) return { text: redacted, decodedTook: false };
  // What a decoded text's reading takes and the text's own reading left, as spans of its output. A
  // string's quotes stay: a reading of the text around a string can read on through its close (a
  // cookie value in a single-quoted argument runs to the end of its line), and a note that is JSON
  // stays JSON where the note's own reading keeps it so.
  const left = spansOutside(taken, mergeSpans([...takenSpans(passes), ...decoded.quotes]));
  // mutation-equivalent: with no span left, the markers below are none and the next round writes the
  // same text
  if (left.length === 0) return { text: redacted, decodedTook: false };
  const places = placesAfter(
    left.map((span) => span.at),
    passes
  );
  const spans = left.map((span, index) =>
    overMarkers(redacted, { at: places[index], removed: span.removed })
  );
  return { text: writeMarkers(redacted, spans, []).text, decodedTook: true };
}

/**
 * `span` of `text`, widened over each marker that it touches or cuts: one marker goes over both. A
 * reading that takes a marker's head (`[redacted`, the value patterns stop before its `]`) so writes
 * the marker again, not a marker before its `]`.
 */
function overMarkers(text: string, span: Span): Span {
  const end = span.at + span.removed;
  let from = span.at;
  let to = end;
  for (
    let marker = text.indexOf(REDACTED, Math.max(0, span.at - REDACTED.length));
    marker !== -1 && marker <= end;
    marker = text.indexOf(REDACTED, marker + 1)
  ) {
    from = Math.min(from, marker);
    to = Math.max(to, marker + REDACTED.length);
  }
  return { at: from, removed: to - from };
}

/**
 * How many layers of JSON `text` is: 0 for no JSON, 1 for JSON, 2 for a JSON string whose text is
 * JSON again. Each layer escapes every quote and backslash of the one inside it, so a text of `n`
 * characters has fewer than log2(n + 2) layers, and no cap is needed to bound the reads.
 */
function jsonLayers(text: string): number {
  let value: unknown = text;
  let layers = 0;
  while (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
    layers++;
  }
  return layers;
}

/**
 * How many rounds after the first may take more by a decoded reading before redaction fails
 * closed: as many as the retired oracle's texts needed. Of 360,000 texts of its laws, 25 took more
 * in the second round and none in the third, and no JSON-escaped chunk of this repository takes
 * more after the first. Each round is a pass over the whole text.
 */
const REDACTION_ROUNDS_MAX = 1;

/**
 * Replaces common credential shapes with `[redacted]`, in the text and in every text that its JSON
 * strings hold (see `decodedTexts`): the marker goes over each character that a reading takes.
 *
 * A marker that a decoded text's reading writes can join what a frame kept apart (a line, a quoted
 * argument), and the passes then read the output on past it. So once such a reading took something,
 * the output is read again, round by round, until a round changes nothing or its decoded readings
 * take nothing: by then the redaction took what they set off (#8126). A text that no decoded
 * reading adds to comes out of one round, as on main.
 *
 * A reading can take one more shell word each time it reads its output (a curl cookie whose value
 * reads on to the next quote of its argument, then `':x` after `':x`), and each step costs a pass
 * over the whole text. The note's own reading does that on main too, and main does not read its
 * output again, so neither does this once the decoded readings take nothing more. A decoded
 * reading that goes on taking more is cut short: past `REDACTION_ROUNDS_MAX` such rounds the text
 * fails closed, and all of it is redacted.
 */
export function redactSecretLike(text: string): string {
  const known: TakenByText = new Map();
  let round = redactOnce(text, known);
  if (!round.decodedTook) return round.text;
  const layers = jsonLayers(round.text);
  for (let rounds = 1; ; rounds++) {
    const again = redactOnce(round.text, known);
    if (again.text === round.text) return round.text;
    // A memory file can hold JSON: a round that would make the text no longer parse is not taken.
    if (jsonLayers(again.text) < layers) return round.text;
    // The decoded readings took nothing more: what is left is the note's own reading of its output.
    if (!again.decodedTook) return again.text;
    if (rounds > REDACTION_ROUNDS_MAX) return REDACTED;
    round = again;
  }
}

// A value can go on after a marker. A pass that redacts part of a value leaves the marker inside it
// (`sig=abc.<key>.xyz` is `sig=[redacted].xyz` once the passes ran: the signed-URL value stops at the
// marker's `]`), and a value that a model writes beside a marker starts with it
// (`password=[redacted]SEKRIT`). The key pattern skips a value that starts with the marker, and the
// value patterns end a value at the marker's `]`, so what goes on stays readable and the write
// guards accepted it. The guards read these tails in the
// output of the passes. They do not change that output: a pass that rewrote it after the others
// could make a text that main redacts stably unstable, and the readers' text is as main writes it.
//
// A tail starts at a marker (in any case) right after a value start of the key pattern or of the
// signed-URL pattern (the same bounded prefix, read by the same patterns without the marker). It goes
// on through more markers, and through a `]` when no end of a value follows it, and stops at the
// first character that ends the value, or at the end of the text. It counts only when a letter or a
// digit of any script (`\p{L}`, `\p{N}`) stands outside its markers: what a note that quotes a
// marker puts behind it is punctuation (`` `API_KEY=[redacted]` ``, `password=[redacted].`,
// `password=[redacted]。`), and that stays as it is.
// The loop reads one character at a time: the start is found by a regex without the `u` flag, and a
// regex of the `u` flag over a long tail fails silently in Bun.
const MARKER_ANYWHERE = /\[redacted\]/i;
const MARKER_AT = /\[redacted\]/iy;
const KEY_TAIL_START = new RegExp(`(?:${KEY_VALUE_PREFIX})(?:${AUTH_SCHEME})?\\[redacted\\]`, "gi");
const SIGNED_URL_TAIL_START = new RegExp(`${SIGNED_URL_VALUE_START}\\[redacted\\]`, "gi");
const TAIL_STARTS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [KEY_TAIL_START, new RegExp(`[${UNQUOTED_VALUE_END}]`)],
  [SIGNED_URL_TAIL_START, new RegExp(`[${SIGNED_URL_VALUE_END}]`)],
];
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The character at `i`: a surrogate pair is one character. */
function characterAt(text: string, i: number): string {
  const unit = text.charCodeAt(i);
  const next = text.charCodeAt(i + 1);
  // mutation-equivalent: the high surrogate 0xdbff starts only private-use code points, which are
  // no letter or digit, so reading one as two lone surrogates counts the same
  const paired = unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return paired ? text.slice(i, i + 2) : text[i];
}

/** A letter or a digit of any script. The ASCII ones are decided without the regex. */
function isLetterOrDigit(char: string): boolean {
  // mutation-equivalent: the regex decides an ASCII character as the check below does, so reading
  // another unit only skips the shortcut
  const code = char.charCodeAt(0);
  // mutation-equivalent: U+0080 is no letter or digit, so the shortcut and the regex agree on it
  if (code < 0x80) return (code >= 48 && code <= 57) || ((code | 32) >= 97 && (code | 32) <= 122);
  return LETTER_OR_DIGIT.test(char);
}

/** True when `char`, at `i` in `text`, ends a value: an end character, or a `]` that no value character follows. */
function endsValue(text: string, i: number, char: string, valueEnd: RegExp): boolean {
  if (char !== "]") return valueEnd.test(char);
  const next = text[i + 1];
  return next === undefined || valueEnd.test(next);
}

/** Where the tail that starts at `from` ends, and whether a letter or a digit stands in it. */
function scanTail(text: string, from: number, valueEnd: RegExp): { end: number; counts: boolean } {
  let i = from;
  let counts = false;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x5b) {
      MARKER_AT.lastIndex = i;
      if (MARKER_AT.test(text)) {
        i += REDACTED.length;
        continue;
      }
    }
    const char = characterAt(text, i);
    if (endsValue(text, i, char, valueEnd)) break;
    counts ||= isLetterOrDigit(char);
    i += char.length;
  }
  return { end: i, counts };
}

/** The tails in `redacted` (the output of the passes), each as the text it holds. */
function markerTails(redacted: string): string[] {
  const tails: string[] = [];
  if (!MARKER_ANYWHERE.test(redacted)) return tails;
  for (const [start, valueEnd] of TAIL_STARTS) {
    start.lastIndex = 0;
    for (let match = start.exec(redacted); match !== null; match = start.exec(redacted)) {
      const from = match.index + match[0].length;
      const tail = scanTail(redacted, from, valueEnd);
      if (tail.counts) tails.push(redacted.slice(from, tail.end));
      start.lastIndex = tail.end;
    }
  }
  return tails;
}

/** True when `now` holds a tail that `held` does not, counting repeats. */
function holdsNewTail(held: string[], now: string[]): boolean {
  const left = new Map<string, number>();
  // mutation-equivalent: a held count only grows here, so it is undefined or at least 1
  for (const tail of held) left.set(tail, (left.get(tail) ?? 0) + 1);
  for (const tail of now) {
    // mutation-equivalent: a count of 0 and a missing one both read as 0
    const count = left.get(tail) ?? 0;
    if (count === 0) return true;
    left.set(tail, count - 1);
  }
  return false;
}

// A marker that a pattern reads as a value counts, as on main: the cookie pattern takes the marker
// of `Cookie: [redacted]` out and writes it back, and the signed-URL pattern reads `[redacted` of
// `?sig=[redacted]`. So a note that adds a cookie header's marker, or a copy of a redacted signed
// URL, is refused. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04, Option A on PR
// 8228: each rule that accepted a cookie header's marker left a way to glue a value onto it (a word
// or a second quoted segment behind its closing quote, which the shell joins onto the header).

/** A marker, or its head, that a pattern reads as a value and writes back as it was. */
const MARKER_READ_AS_VALUE = /^\[redacted\]?$/i;

/** What the guards' passes take out of each decoded text read so far, by its text (see `TakenByText`). */
type ValuesByText = Map<string, readonly string[]>;

/**
 * The passes over `text` with main's reads, for the guards, after `onRemoved` heard what they took
 * out of it and, as `decoded`, what they take out of every text that its JSON strings hold.
 */
function readForGuards(
  text: string,
  onRemoved: (removed: string, source: RemovalSource) => void,
  known: ValuesByText
): Passes {
  const passes = runRedactionPasses(text, onRemoved, true);
  for (const { text: decoded, base } of decodedTexts(text).texts) {
    const values = valuesOfDecodedText(decoded, known);
    // A reading with line feeds counts only what its text's own reading does not take: a line that
    // an edit adds can hold a break that makes the reading, and the values it shares with that
    // text's reading would count twice.
    const added =
      base === undefined ? values : withoutValues(values, valuesOfDecodedText(base, known));
    for (const removed of added) onRemoved(removed, "decoded");
  }
  return passes;
}

/** `values` without one of each of `taken` (as multisets). */
function withoutValues(values: readonly string[], taken: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const value of taken) left.set(value, (left.get(value) ?? 0) + 1);
  return values.filter((value) => {
    const count = left.get(value) ?? 0;
    if (count > 0) left.set(value, count - 1);
    return count === 0;
  });
}

/**
 * What the passes with main's reads take out of a decoded text, read once per distinct text. A
 * marker that they take is no value: the reading of the note itself already counts the markers that
 * main's guard counts (`Cookie: [redacted]`).
 */
function valuesOfDecodedText(text: string, known: ValuesByText): readonly string[] {
  const held = known.get(text);
  // mutation-equivalent: reading a text again takes the values it took
  if (held !== undefined) return held;
  const values: string[] = [];
  runRedactionPasses(
    text,
    (removed) => {
      if (!MARKER_READ_AS_VALUE.test(removed)) values.push(removed);
    },
    true
  );
  known.set(text, values);
  return values;
}

/**
 * True when `updated` holds a credential shape `previous` did not: the values redaction takes out
 * of `updated` are not all among (as a multiset) those it takes out of `previous`. Comparing values,
 * not a count, refuses an edit that drops one credential and assembles another. The accepted cost:
 * an edit inside a matched span (rewording the rest of a quoted value beside `password:`, trimming a
 * key) makes a new value and is refused too, though it adds no secret.
 * Main's key and `Bearer` reads (`MAIN_READS`) are compared the same way, apart from the passes.
 * It is also true when the output of the passes for `updated` holds a tail behind a marker (see
 * `markerTails`) that the output for `previous` does not hold, counting repeats.
 */
export function addsSecretLike(previous: string, updated: string): boolean {
  const held: Record<RemovalSource, Map<string, number>> = {
    regex: new Map(),
    reader: new Map(),
    main: new Map(),
    decoded: new Map(),
  };
  // An edit keeps most of a note's strings, so the two notes share their reads.
  const known: ValuesByText = new Map();
  const previousPasses = readForGuards(
    previous,
    (removed, source) => {
      // mutation-equivalent: a held count only grows here, so it is undefined or at least 1
      held[source].set(removed, (held[source].get(removed) ?? 0) + 1);
    },
    known
  );
  let added = false;
  const updatedPasses = readForGuards(
    updated,
    (removed, source) => {
      // mutation-equivalent: a count of 0 and a missing one both read as 0
      const left = held[source].get(removed) ?? 0;
      if (left === 0) added = true;
      else held[source].set(removed, left - 1);
    },
    known
  );
  if (added) return true;
  const tails = markerTails(removeAt(updatedPasses.text, updatedPasses.artifacts));
  // mutation-equivalent: with no tail in `updated`, holdsNewTail is false whatever `previous` holds,
  // so the check only skips reading the tails of `previous`
  if (tails.length === 0) return false;
  return holdsNewTail(markerTails(removeAt(previousPasses.text, previousPasses.artifacts)), tails);
}

// What a window that stops inside a JWT ends with: a run that starts like a JWT and has not read its
// second dot. The JWT pattern (in STANDALONE_SECRET_PATTERNS) needs both dots, so such a run is not
// matched and stays readable. The character class and the anchor to the start of a run are the JWT
// pattern's own.
const OPEN_JWT = new RegExp(String.raw`${JWT_START}eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$`);

/**
 * `text` redacted, and cut at its first `cap` characters, with the rest of `text` as a lookahead: a
 * secret that starts inside the cap is matched whole, and no output from past the cap is shown.
 * Redaction shortens text, so cutting its output at `cap` characters reaches the lookahead's end,
 * where a key that the end cut is too short to match shows as it is. The cut is in the characters
 * of `text` instead: redacting its first `cap` characters alone shows only those, except that it
 * leaves the start of a secret that crosses the cap. Where the redacted whole differs from that,
 * the whole has taken the secret, and its marker stands in for the start. Redaction can also
 * lengthen text (a one-character value becomes a marker), so the result can be longer than `cap`.
 *
 * A secret that goes on past the lookahead cannot be matched whole, and its start inside the cap
 * would stay readable. The JWT is the only pattern that needs more than a minimum of its own
 * before it takes the rest of the window, so when `cut` says that `text` is a window cut from a
 * longer text, the output stops where a run that could be the start of a JWT begins (`OPEN_JWT`).
 * A complete `text` has nothing past it, so a run that ends it is not cut. A pattern that is added
 * with that need must be cut here too.
 */
export function redactWithinCap(text: string, cap: number, options: { cut: boolean }): string {
  const whole = redactSecretLike(text);
  // mutation-equivalent: at a length of exactly `cap` the head is the whole text, so either branch
  // returns the same text; this one skips the second redaction
  if (text.length <= cap) return whole;
  const shown = prefixWithinCap(text, cap, whole);
  if (!options.cut) return shown;
  // What is shown is a prefix of `whole`, so an index in `whole` is an index in it.
  const open = whole.search(OPEN_JWT);
  return open < 0 ? shown : shown.slice(0, open);
}

/** The prefix of `whole` (the redacted `text`) that comes from the first `cap` characters of `text`. */
function prefixWithinCap(text: string, cap: number, whole: string): string {
  const head = redactSecretLike(text.slice(0, cap));
  let same = 0;
  // mutation-equivalent: past the end of both texts `undefined === undefined` takes one more step,
  // which returns the whole text, and then the whole text is the head
  while (same < head.length && head[same] === whole[same]) same++;
  if (same === head.length) return head;
  return whole.slice(0, whole.startsWith(REDACTED, same) ? same + REDACTED.length : same);
}

/**
 * True when `text` holds a credential shape: the passes or main's key or `Bearer` read take a value
 * out of it (see `MAIN_READS`; a marker that a pattern reads as a value counts, as in
 * `addsSecretLike`), or its output holds a tail behind a marker (see `markerTails`).
 */
export function containsSecretLike(text: string): boolean {
  let removes = false;
  runRedactionPasses(
    text,
    () => {
      removes = true;
    },
    true
  );
  // Every change the passes make takes a value out, so a text they take nothing out of comes back
  // as it is, with no added `]`: it is its own output.
  if (removes || markerTails(text).length > 0) return true;
  const known: ValuesByText = new Map();
  return decodedTexts(text).texts.some(
    (decoded) => valuesOfDecodedText(decoded.text, known).length > 0
  );
}
