/**
 * This oracle owns the memory secret detector's promise for memory notes: every credential
 * shape it documents goes, every ordinary line stays, the two write guards agree with the note, a
 * quoted marker is no credential, and a capped window shows only its own text. It owns
 * `redactSecretLike`, `redactWithinCap`, `containsSecretLike` and `addsSecretLike` in
 * `src/node/services/memorySecretRedaction.ts`.
 *
 * ```ts
 * redactSecretLike("Use `DB_PASSWORD=` from the vault.\nkey sk-ABCDEFGHIJKLMNOP")
 *   // → "Use `DB_PASSWORD=` from the vault.\nkey [redacted]"
 * containsSecretLike('Set "API_KEY=" before deploy.') // → true: main's guard refuses it
 * addsSecretLike(note, note + "\nsee the runbook") // → false: adds no credential
 * addsSecretLike(note, note + "\npassword=hunter2") // → true
 * addsSecretLike("password=hunter2\n", "API_KEY: hunter2\n") // → false: the same credential
 * redactWithinCap(text, cap, { cut }) // → a prefix of redactSecretLike(text), nothing past the cap
 * ```
 *
 * `password=hunter2` loses `hunter2`, so what does `Set "API_KEY=" before deploy.` lose? Its
 * closing quote sits where a quoted value would open, and a quoted value that never closes reads
 * to the end of the text, so the rest of the note would go, and every later edit to the file
 * would read as a new credential. So redaction keeps it, but the guards refuse it, as main's do: a
 * guard refuses at least what main's key read takes out (decision of 2026-12-04, Option B).
 *
 * Three parts make the behavior: the key pair (a secret name, a separator, and one word or one
 * quoted run after it), the standalone shapes (provider prefixes, PEM blocks, JWTs, `Bearer`,
 * signed-URL `sig=`, `user:pass@`, Slack webhooks), and the cookie header, whose value runs to the
 * end of its line, or in a shell argument to the end of its shell word. The guard compares the
 * values the passes take out of the old and the new text as multisets.
 *
 * For every note of ordinary lines and documented credentials, each credential after a non-word
 * character with its value on its key's line (or first on the next line in raw text, or on an
 * indented line under a key that ends the line above: a YAML nested key), no six-character run of any secret survives `redactSecretLike`
 * ("secrets go"). Every ordinary line comes back unchanged and in order, and on a credential's
 * line the text before it and the text its shape keeps (a URL's host, a cookie header's name and
 * what follows the frame that closes its value) come back too, and where the value was stands one
 * marker with at most the credential's own text around it ("ordinary text stays"). Ordinary
 * lines include a key name whose value is left out (at the end of a note or of a JSON-escaped
 * note's line, closed by the quote it sits in, or followed only by punctuation), and a provider
 * key, `Bearer`, a JWT or a cookie header with a word character glued right before it.
 * `containsSecretLike` is true exactly when the note holds a credential or a line that main's
 * guard refuses (a key whose value is left out behind its own quote or behind Markdown), and
 * `addsSecretLike(previous, updated)` is true when the edit holds some credential more often than
 * the file did or the first such line, and false when neither file holds such a line and no
 * credential is more often ("guards agree"), so a file stays editable where an edit adds none: a
 * pair whose key is renamed and whose value stays as written is the same credential. A
 * note that quotes the marker where a value stood (`password=[redacted]`, `API_KEY: [redacted]`)
 * comes back as it is and holds no credential (a quoted marker or `Bearer [redacted]` after a key
 * and a cookie header's marker come back too, and the guards refuse them as main's do), while a
 * tail behind a marker (`password=[redacted]SEKRIT`) is one ("a quoted marker is no
 * credential"). These four hold for
 * notes JSON-escaped once or twice too. For every text and cap, `redactWithinCap` returns a prefix
 * of `redactSecretLike(text)`, all of it when the text fits, at least what the text and its first
 * cap characters redact alike, never a character that only the text past the cap holds, and never
 * part of a credential that starts inside the cap ("cap shows only its own text"). None of the
 * four throws on any string ("no throw").
 *
 * The model is the generated note itself: a list of lines, each ordinary (from a table of lines
 * that hold no credential, or a credential shape glued to a word), a credential (a shape and a
 * secret that the plan makes unique), a quoted marker or a tail. It predicts the secrets that must
 * go, the text that must stay (built as a template, then escaped as the note is), and each
 * credential's or tail's count before and after an edit, without any of production's patterns.
 * The histories are notes, edits of notes (keep, move, copy and delete lines, rename a pair's
 * key, add lines), and
 * capped windows over fragments of credentials, quotes, escapes and markers. Constructed histories
 * put each key-without-value form, a multi-line PEM block, a nested YAML key, every quoted-marker
 * form, a copied credential and tail, twice-escaped notes and a secret that crosses the cap into
 * every campaign. The driver records what each call returns.
 *
 * Limits: no more than two JSON layers, and no JSON-escaped capped window. A word character, `_`
 * or `-` right before a key pair or a PEM block does not keep it readable (`DB_PASSWORD`). One
 * word right after `name:` on its line is a value, and so is the first word of the line under a
 * key that ends its line, in raw text as main reads it and in a JSON-escaped note, which reads as
 * its raw text: where a law needs the other lines to stay, such a key ends a note. In a JSON-escaped
 * note the string's closing quote after such a key opens a value, as on main, so there the key ends
 * only a file's last line. A key's value may continue on an indented next line (a YAML value),
 * so only "secrets go" generates indented lines. A signed
 * URL's marker alone is refused as on main, and so is a cookie header with no value (`Set-Cookie:`
 * alone on its line): the guard refuses at least what main's regex passes refuse. A cookie header
 * after other text inside a JSON string is not generated. Behind a key's quoted value at a curl
 * argument's quote, the cookie value reads on to the argument's next close, so the words a shell
 * would keep there are not promised. In a JSON-escaped note a value in a single-quoted argument
 * that no `'` closes on its line reads on past the line, as on main (on the last line, once
 * escaped, it takes the string's closing quote; escaped twice, it reads through the lines below):
 * nothing behind it is promised, and an edit below it may be refused. Below such a value, a curl
 * cookie whose single-quoted argument opens right before the header's name is not promised to go:
 * the value above closes at that quote and takes the name, as on main. Redacting twice is not
 * promised to be stable.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  addsSecretLike,
  containsSecretLike,
  redactSecretLike,
  redactWithinCap,
} from "@/node/services/memorySecretRedaction";

// Where JSON-escaped notes come from, and how deep the source reads them.
const JSON_AUTHORITY =
  ' JSON-escaped notes: memoryToolText.ts serializeToolValue writes a tool result as JSON for the memory harvest, and memorySecretRedaction.ts ESCAPE_RUN_MAX reads "a pair nested in JSON strings" to "five layers". Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04: the laws hold on notes escaped once or twice.';

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-03: a key name whose value is left out (at the end of a note or of a JSON-escaped note's line, closed by the quote it sits in, or followed only by punctuation) is ordinary text, and one word right after `name:` on its line stays a value. Narrowed 2026-12-04 after the Codex security review of PR 8228: in raw text a key that ends its line takes the next line's first word as its value, as main does; and a quote after a key's separator always opens a value, so a key at the end of a JSON-escaped note takes the string's closing quote as its value's opening one, as main does (a quoted value may start with `,`, `}` or `]`).";

// Option A on PR 8699: a JSON-escaped note reads as its raw text, a key at the end of a line too.
const ESCAPED_AS_RAW_DECISION =
  " Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15, Option A on PR 8699: a JSON-escaped note is read as its raw text, so there too a key that ends its line takes the next line's first word as its value. This amends the decision of 2026-12-04, under which such a key in a JSON-escaped note left the next line alone.";

// Option S on PR 8299: a cookie header's value reads on behind a key's value at an argument's quote.
const READ_ON_DECISION =
  " Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-09, on PR 8299 (review thread PRRT_kwDOPxxmWM7BqA_e, the third Codex security finding of a credential that the shell-pairing walk kept): a key's quoted value at a quote of a shell argument's kind takes the cookie header's value on behind it to its frame's end, wherever a shell would pair that quote, so the reader fails toward redacting.";

// The limit on a value that reads on past its line (`readsPastItsLine`) states main's behavior.
const PAST_ITS_LINE_AUTHORITY =
  " The limit on a value in a single-quoted shell argument that no `'` closes on its line, in a JSON-escaped note: main's behavior, as main's reader reads such a value on past its line the same way. Approved as a limit by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-09, on PR 8299.";

// The limit on a curl cookie below a value that reads on past its line states main's behavior.
const BELOW_AN_OPEN_VALUE_AUTHORITY =
  " The limit on a curl cookie whose single-quoted argument opens right before the header's name, below a quoted value that no quote of its kind closes on its own line: main's behavior (main keeps the same secret), the class of #8356. Approved as a limit by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-09, on PR 8299. Narrowed by decision of Thomas Kosiewski (GitHub ThomasK33), 2026-12-14, to the half that still leaks, after PR 8682 fixed the rest: only a single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote, in a note escaped twice, is above such a curl cookie in the limit (the verifier of PR 8686 found that the other value in a single-quoted argument that no `'` closes on its line no longer leaks there); below every other line, its value goes.";

// The cap law's limit on spliced layers, Option A on the fix of #8684, #8702, #8703 and #8707. The
// follow-up issue is #8737.
const DECISION_6 =
  " Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15: Option A, approve the limit text above as written (narrow wording) and file the follow-up issue.";

// Secret bodies: letters and digits without lowercase vowels, so no run of a secret can spell a
// word of an ordinary line or of the `[redacted]` marker.
const SECRET_CHARS = "BCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789";
// Symbols a password may be written in: none ends an unquoted value, escapes in JSON, starts a
// URL's userinfo or is Markdown's structure.
const SYMBOLS = "!#$%+?^@(";

// ---------------------------------------------------------------------------------------------
// Ordinary lines: text that holds no credential. Each has the reach tag of the boundary it sits
// on. No line starts with a blank, so a key at the end of a line is never followed by an indented
// one (the indented continuation is a stated limit).
// ---------------------------------------------------------------------------------------------

type OrdinaryTag =
  | "prose"
  | "quoted empty key"
  | "key at line end"
  | "punctuation value"
  | "glued credential";

// Terminal colors that a tool result keeps: JSON.stringify writes each ESC as `\u001b`.
const COLORED_LINE = "\u001b[32mPASS\u001b[0m smoke tests";
const ORDINARY: readonly { text: string; tag: OrdinaryTag }[] = [
  { text: "Notes from the deploy run.", tag: "prose" },
  // The refusal message's own advice: say what the credential is for and where it lives.
  { text: "The deploy token lives in 1Password under CI deploy.", tag: "prose" },
  { text: "Rotate every password each quarter.", tag: "prose" },
  // `token` excludes its plural (memorySecretRedaction.ts, SECRET_NAME).
  { text: "Token budgets reset each turn; max_tokens: 4096.", tag: "prose" },
  { text: "See `make deploy` and `make test`.", tag: "prose" },
  { text: "| deploy token | 1Password |", tag: "prose" },
  { text: "- [ ] rotate the signing key", tag: "prose" },
  { text: "1. Run make deploy.", tag: "prose" },
  { text: "## Deploy", tag: "prose" },
  { text: "> The signature check runs in CI.", tag: "prose" },
  { text: '{"region": "us-east-1", "retries": 3}', tag: "prose" },
  // The start of a JSON object that goes on below: its quotes pair before the lines below.
  { text: '{"a":1,', tag: "prose" },
  { text: COLORED_LINE, tag: "prose" },
  { text: "https://h.test/p?sv=1&se=2", tag: "prose" },
  { text: "", tag: "prose" },
  // Quotes, apostrophes and escapes that the cookie reader tracks, with no header after them.
  { text: 'Run `say "hi"` first.', tag: "prose" },
  { text: "It's in the team vault, isn't it?", tag: "prose" },
  { text: "Use (parens), [brackets] and {braces}.", tag: "prose" },
  // A header name with no `:` behind it is prose.
  { text: "Clear the cookie jar before each run.", tag: "prose" },
  { text: "A literal \\n and \\t in text.", tag: "prose" },
  { text: 'Set "API_KEY=" before deploy.', tag: "quoted empty key" },
  { text: "Leave 'token:' empty for local runs.", tag: "quoted empty key" },
  { text: 'Export "GITHUB_TOKEN=" in CI.', tag: "quoted empty key" },
  { text: "## Deploy token:", tag: "key at line end" },
  { text: "API_KEY=", tag: "key at line end" },
  { text: "Set the password =", tag: "key at line end" },
  { text: "The scheme is Bearer", tag: "key at line end" },
  { text: "Use `DB_PASSWORD=` from the team vault.", tag: "punctuation value" },
  { text: "**Token:** rotate monthly.", tag: "punctuation value" },
  { text: "~~secret:~~ moved to the vault", tag: "punctuation value" },
  { text: "Fill in <API_KEY=> later.", tag: "punctuation value" },
];
const formOf = (tag: OrdinaryTag): number => ORDINARY.findIndex((form) => form.tag === tag);

// The ordinary lines that main's guard refuses: its key read takes the key's own closing quote as
// a value's opening one, and Markdown or a placeholder behind the separator as a value. Redaction
// keeps them, and the guards refuse them, as main's do (MAIN_GUARD_DECISION).
const MAIN_REFUSES: ReadonlySet<OrdinaryTag> = new Set(["quoted empty key", "punctuation value"]);
const MAIN_GUARD_DECISION =
  " Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04, Option B on PR 8228, twice: the guards refuse at least what main's key and Bearer reads take out, a value that is only the marker included; redaction keeps its readable output.";

// ---------------------------------------------------------------------------------------------
// Credentials: one documented shape each (memorySecretRedaction.ts, STANDALONE_SECRET_PATTERNS,
// the key pair and the cookie header). `secret` is what must go.
// ---------------------------------------------------------------------------------------------

// `kept` is the text on a credential's line that the redaction keeps around the value: what the
// source promises stays readable (a URL's scheme and host, a signed URL up to its signature, a
// cookie header's name and what follows the frame that closes its value).
interface Shape {
  name: string;
  render: (secret: string) => string;
  kept?: {
    before: string;
    after: string;
    // How `before` comes back when it holds a pair of its own, whose value goes too.
    beforeAs?: string;
  };
  // How a JSON-escaped note writes the shape, when the source reads it in raw text only.
  escaped?: (secret: string) => string;
  // The value sits in a single-quoted shell argument that no `'` closes on its line, so in a note
  // escaped twice it reads on through the lines below it ("ordinary text stays" states the limit).
  unclosedSingleQuote?: true;
  // The value's single-quoted argument opens right before the header's name, so a value above that
  // reads on past its line closes at that quote and takes the name, as on main (a limit of "secrets
  // go").
  nameAtArgumentQuote?: true;
  // The shape's line ends in a key, which takes the next line's first word as its value, as an
  // ORDINARY key at line end does (keysWhereTheyStay).
  endsInAKey?: true;
}
const SHAPES: readonly Shape[] = [
  { name: "openai key", render: (s) => `sk-${s}` },
  { name: "github token", render: (s) => `ghp_${s}` },
  { name: "slack token", render: (s) => `xoxb-${s}` },
  { name: "aws key", render: (s) => `AKIA${s}` },
  { name: "stripe key", render: (s) => `sk_live_${s}` },
  { name: "slack webhook", render: (s) => `https://hooks.slack.com/services/${s}` },
  {
    name: "url userinfo",
    render: (s) => `postgres://admin:${s}@db.internal/app`,
    kept: { before: "postgres://", after: "@db.internal/app" },
  },
  { name: "bearer", render: (s) => `Bearer ${s}` },
  // JSON.stringify writes the vertical tab as `\u000b`: in an escaped note only the decoded reading
  // shows the token.
  { name: "bearer after a vertical tab", render: (s) => `Bearer\v${s}` },
  {
    name: "signed url",
    render: (s) => `https://acct.blob.test/c/f.txt?sv=2024-01-01&sig=${s}`,
    kept: { before: "https://acct.blob.test/c/f.txt?sv=2024-01-01&sig=", after: "" },
  },
  { name: "jwt", render: (s) => `eyJ${s}` },
  {
    name: "pem block",
    render: (s) => `-----BEGIN RSA PRIVATE KEY-----\n${s}\n-----END RSA PRIVATE KEY-----`,
  },
  { name: "password pair", render: (s) => `password=${s}` },
  { name: "api key pair", render: (s) => `API_KEY: ${s}` },
  { name: "db password pair", render: (s) => `DB_PASSWORD = ${s}` },
  { name: "client secret pair", render: (s) => `client_secret:${s}` },
  // A key name glued to the end of a value does not make the value a nested key.
  { name: "password with a key name glued to its value", render: (s) => `password=${s}_api_key:` },
  // A value of symbols alone is a value too (secretFor writes this shape's secret in SYMBOLS).
  { name: "password pair of symbols", render: (s) => `password=${s}` },
  { name: "quoted credential pair", render: (s) => `credential: "${s}"` },
  // A quoted value may start with what ends a JSON string (`,`, `}`, `]`): its opening quote is
  // still the value's.
  {
    name: "quoted value that starts with a JSON delimiter",
    render: (s) => `{"password": ", ${s}"}`,
  },
  // A shell word that markup starts and a quoted run continues (`_"<value>"` is `_<value>`) is a
  // value. JSON.stringify leaves single quotes alone; double quotes it escapes.
  { name: "shell value glued behind markup", render: (s) => `password=_'${s}'` },
  {
    name: "shell value glued behind markup in double quotes",
    render: (s) => `password=_"${s}"`,
    escaped: (s) => `password=_'${s}'`,
  },
  // A JSON key whose text ends in a separator (`"password="`) has its value after its own `:`.
  { name: "json key that ends in a separator", render: (s) => `{"password=": "${s}"}` },
  // A key that ends its line takes the next line's first word as its value (memorySecretRedaction.ts,
  // gapOf), in raw text, as main reads it. A JSON-escaped note writes it on the key's line.
  {
    name: "password with its value on the next line",
    render: (s) => `password:\n${s} # rotate monthly`,
    escaped: (s) => `password: ${s} # rotate monthly`,
  },
  {
    name: "cookie header",
    render: (s) => `Cookie: sid=${s}`,
    kept: { before: "Cookie: ", after: "" },
  },
  {
    name: "set-cookie header",
    render: (s) => `Set-Cookie: session=${s}; Path=/; HttpOnly`,
    kept: { before: "Set-Cookie: ", after: "" },
  },
  // The header's other frames (memorySecretRedaction.ts, the cookie header and its reader): a
  // quoted curl argument, a JSON key, Node's list of set-cookie values, several pairs, a Python dict.
  {
    name: "curl cookie",
    render: (s) => `curl -H "Cookie: sid=${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  {
    name: "curl cookie in single quotes",
    render: (s) => `curl -H 'Cookie: sid=${s}' https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: "' https://example.com" },
  },
  {
    name: "json cookie key",
    render: (s) => `{"cookie": "sid=${s}", "host": "h"}`,
    kept: { before: '{"cookie": "', after: '", "host": "h"}' },
  },
  {
    name: "json cookie key at the end of its line",
    render: (s) => `"cookie": "sid=${s}"`,
    kept: { before: '"cookie": "', after: '"' },
  },
  {
    name: "json set-cookie list",
    render: (s) => `{"set-cookie": ["sid=${s}", "theme=dark"]}`,
    kept: { before: '{"set-cookie": ', after: "}" },
  },
  // A quoted key's value ends at its JSON string's close (memorySecretRedaction.ts, matchHeader's
  // key form), past the escaped quotes inside it, where the cookie regex stops.
  {
    name: "json cookie key with escaped quotes in its value",
    render: (s) => `{"cookie": "theme=\\"dark\\"; sid=${s}", "host": "h"}`,
    kept: { before: '{"cookie": ', after: ', "host": "h"}' },
  },
  // Behind a quoted key, a quoted part that no syntax follows is not the whole value
  // (memorySecretRedaction.ts, settleValue): the value goes on behind its close to the end of the
  // line, and so does the marker.
  {
    name: "json cookie key whose value goes on behind its quoted part",
    render: (s) => `{"cookie": "theme=dark" sid=${s}, "host": "h"}`,
    kept: { before: '{"cookie": ', after: "" },
  },
  // A header in a shell argument (its quote opens after a blank behind a word, `-H "..."`): what the
  // shell joins onto it, a word or a quoted segment glued behind its closing quote, is more value,
  // up to the end of the shell word.
  {
    name: "curl cookie with a word glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix",${s} https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: " https://example.com" },
  },
  {
    name: "curl cookie with a quoted segment glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix","${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  // A header name glued behind the closing quote, up to the end of the line: the shell joins it
  // onto the header, so it is more of the value.
  {
    name: "curl cookie with a header name glued behind its quote",
    render: (s) => `-H "Cookie: ${s}"Authorization: Bearer`,
    kept: { before: '-H "Cookie: ', after: "" },
    endsInAKey: true,
  },
  {
    name: "curl cookie in single quotes with a word glued behind its quote",
    render: (s) => `curl -H 'Cookie: sid=prefix':${s} https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: " https://example.com" },
  },
  // The shell word reads a quoted segment whole and goes on past it, takes `\'` as a literal quote,
  // and ends at a blank or a tab, at the end of its line or at the close of a JSON string that holds
  // the command.
  {
    name: "curl cookie with a quoted segment and a word glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix","x"${s} https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: " https://example.com" },
  },
  {
    name: "curl cookie with a single-quoted segment glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix",'x ${s}' https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: "' https://example.com" },
  },
  {
    name: "curl cookie with an escaped quote in the word glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix",it\\'s${s} https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: " https://example.com" },
  },
  {
    name: "curl cookie with a word glued behind its quote at the end of its line",
    render: (s) => `curl -H "Cookie: sid=prefix",${s}`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  {
    name: "curl cookie with a word glued behind its quote before a tab",
    render: (s) => `curl -H "Cookie: sid=prefix",${s}\thttps://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: "\thttps://example.com" },
  },
  // A quote that a value character follows is the value's own, so the value reads on past it, and
  // the word glued behind the argument's close still goes.
  {
    name: "curl cookie with a quote in its value and a word glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=a"b",${s} https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: " https://example.com" },
  },
  // An unclosed segment ends at the end of its line, as the header's value does.
  {
    name: "curl cookie with an unclosed quoted segment glued behind its quote",
    render: (s) => `curl -H "Cookie: sid=prefix","${s}`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  {
    name: "curl cookie in a JSON string with a word glued behind its quote",
    render: (s) => `{"cmd": "curl -H \\"Cookie: sid=prefix\\",${s}", "ok": 1}`,
    kept: { before: '{"cmd": "curl -H \\"Cookie: ', after: '", "ok": 1}' },
  },
  // A header's value reads on past a quote that a value character follows (`"=`), so it takes the
  // name of the key pair behind it, and it reads on behind the key's value to its frame's end: no
  // quote like the frame's follows, so that is the end of the line.
  {
    name: "key pair behind a curl cookie whose value takes its name",
    render: (s) => `curl -H "Cookie: a"=token=" ${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // A header name inside a header's value starts a value of its own (memorySecretRedaction.ts,
  // cookieHeaderEdits). A quoted value reads on past a quote that a value character follows, so it
  // takes the second header's name, and it ends at `\n` (a backslash and `n`), the escape of a line
  // break at its frame's depth. The second name stands in raw text, behind the quote that the first
  // value goes on past, so its value runs to the end of the line, the escape included, and over a
  // third header later on the line. Behind a key's open quote the key's value takes the first name
  // too. In a JSON string the second name is a header after other text there, which the source reads
  // in raw text only (its value takes the rest of the string's text), so a JSON-escaped note writes
  // the shape with one header.
  {
    name: "cookie header whose name a quoted cookie value takes",
    render: (s) => `x "Cookie: a"Cookie: \\n${s} Cookie: b`,
    escaped: (s) => `x "Cookie: a ${s}"`,
    kept: { before: 'x "Cookie: ', after: "" },
  },
  {
    name: "cookie header whose name a cookie value behind a key's open quote takes",
    render: (s) => `password="Cookie: ""Cookie: \\n${s}`,
    escaped: (s) => `password="Cookie: ${s}"`,
    kept: { before: "password=", after: "" },
  },
  {
    name: "cookie header whose name a curl cookie's value takes",
    render: (s) => `curl -H "Cookie: a"=x"Cookie: \\nsid=${s}`,
    escaped: (s) => `curl -H "Cookie: a=x; sid=${s}"`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // A name behind a quote that opens a frame inside the value, and a quoted key, are the value's
  // own text: what follows the value's close stays.
  {
    name: "curl cookie in a JSON string over a second curl cookie",
    render: (s) => `{"cmd": "curl -H \\"Cookie: a\\"; curl -H \\"Cookie: sid=${s}\\" x", "ok": 1}`,
    kept: { before: '{"cmd": "curl -H \\"Cookie: ', after: '\\" x", "ok": 1}' },
  },
  {
    name: "single-quoted cookie with a quoted cookie key in its value",
    render: (s) => `x 'Cookie: a "cookie": "${s}" c' y`,
    kept: { before: "x 'Cookie: ", after: "' y" },
  },
  // Behind a key's marker, the quote before a header opens the header's value, which reads through
  // the escaped line break to the end of the tool result's JSON string (memorySecretRedaction.ts,
  // runRedactionPasses: the reader reads the key pass's output too, as main's reader did). The line
  // holds two values, the key's and the header's, so it takes two markers: the key's stands in the
  // text the shape keeps. In raw text the header's value runs on to the end of its line.
  {
    name: "cookie header behind a key's value of punctuation in a JSON string",
    render: (s) => `{"output": "password=:'Cookie:\\n${s}"}`,
    kept: {
      before: `{"output": "password=:'Cookie:`,
      after: "",
      beforeAs: `{"output": "password=[redacted]'Cookie:`,
    },
  },
  // The same header in raw text, its line ended by a pair of punctuation: the header's value ends
  // where the pair's marker does, and the next line stays.
  {
    name: "cookie header behind a key's value of punctuation with a pair at the end of its line",
    render: (s) => `password=:'Cookie:\\n${s} token=:`,
    kept: { before: "password=:'Cookie:", after: "", beforeAs: "password=[redacted]'Cookie:" },
  },
  // A key inside a cookie header's value whose quoted value spans a line break: the key pass reads
  // that value whole, so the line break ends no value, and the header's value goes on behind the
  // key's closing quote to the end of the line the key's value ends on, as main's reader read it
  // behind the key's marker (Codex's security review of 6bd322c05). Escaped, the line break is an
  // escaped one, which ends a value in a JSON string.
  {
    name: "cookie header holding a key whose quoted value spans a line break",
    render: (s) => `Cookie: a"password="foo\nbar" ${s}`,
    kept: { before: "Cookie: ", after: "" },
  },
  {
    name: "curl cookie holding a key whose single-quoted value spans a line break",
    render: (s) => `curl -H "Cookie: a'password='foo\nbar' ${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  {
    name: "single-quoted curl cookie holding a key whose quoted value spans a line break",
    render: (s) => `curl -H 'Cookie: a"token: "foo\nbar" ${s}' https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: "' https://example.com" },
  },
  // A key quoted like the frame around it. Its value can open at the quote that closes the argument,
  // an escaped line break behind it: the header's value ends at that close, and the key pass reads
  // `"\nbar"` whole. The header's value reads on behind the key's value to its frame's end, as main's
  // reader read on behind the key's marker, whichever quotes a shell would pair before it: here to
  // the argument's next close.
  {
    name: "curl cookie holding a key whose quoted value opens at its argument's close",
    render: (s) => `curl -H "Cookie: a\\"b'password="\\nbar" ${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  // The same where a shell has closed the argument already (behind an odd number of its quotes) and
  // keeps the text behind the blank after the key's close as words of their own: no quote like the
  // frame's follows the key's value, so the header's value reads on to the end of the line.
  {
    name: "curl cookie holding a key whose quoted value opens behind its argument's close",
    render: (s) => `curl -H "Cookie: a"password="\\n${s}" -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // The same behind a single-quoted segment that holds a `"` (round 5's proof probe found this leak
  // in two curl commands on a line): the value reads on to the argument's next close.
  {
    name: "curl cookie holding a key whose quoted value opens at its argument's close behind a single-quoted quote",
    render: (s) => `curl -H "Cookie: a"b'c"d'"password="\\nbar" ${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  // The same inside a single-quoted segment: no quote like the frame's follows the key's value, so
  // the value reads on to the end of the line.
  {
    name: "curl cookie holding a key whose quoted value opens inside a single-quoted segment behind its argument's close",
    render: (s) => `curl -H "Cookie: a"b'c"password="\\nbar" ${s}'`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // The same behind single quotes inside and outside the argument's quotes.
  {
    name: "curl cookie holding a key whose quoted value opens behind its argument's close and single quotes",
    render: (s) => `curl -H "Cookie: a'b"c'd'password="\\n${s}" -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // Quoted text glued behind the key's close, with the secret in it (the verifier's case on
  // 24162af4a): the value reads on to its frame's end, which the double-quoted segment closes, and
  // which is the end of the line behind a single-quoted segment or a quoted segment and a word.
  {
    name: "curl cookie holding a key whose quoted value closes behind its argument's close before a double-quoted segment",
    render: (s) => `curl -H "Cookie: a"password="\\nbar""${s}" -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: " -o out.txt" },
  },
  {
    name: "curl cookie holding a key whose quoted value closes behind its argument's close before a single-quoted segment",
    render: (s) => `curl -H "Cookie: a"password="\\nbar"'${s}' -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  {
    name: "curl cookie holding a key whose quoted value closes behind its argument's close before a quoted segment and a word",
    render: (s) => `curl -H "Cookie: a"password="\\nbar""x"${s} -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // The header's value reads on past `a"`, which a value character follows, and ends at the line
  // break inside the key's value, so it goes on behind the key's close to the argument's.
  {
    name: "curl cookie holding a key quoted like its argument whose value spans a line break",
    render: (s) => `curl -H "Cookie: a"token="foo\nbar" ${s}" https://example.com`,
    kept: { before: 'curl -H "Cookie: ', after: '" https://example.com' },
  },
  // A key's quoted value across a line break that holds a cookie header: the key pass takes the
  // header with the key's value, so the header's value ends with it, and the text behind the key's
  // close stays, as on main.
  {
    name: "key whose quoted value holds a cookie header across a line break",
    render: (s) => `password="Cookie: sid=${s}\nbar" and more`,
    kept: { before: "password=", after: " and more" },
  },
  // Punctuation alone behind a shell argument's close holds no value: the close stays.
  {
    name: "prose cookie with a comma behind its quote",
    render: (s) => `Send "Cookie: sid=${s}", then rotate it.`,
    kept: { before: 'Send "Cookie: ', after: '", then rotate it.' },
  },
  // A header string in JSON, after `[`, `,` or `: `, ends at its quote: the next item stays.
  {
    name: "json header list",
    render: (s) => `{"headers": ["Cookie: sid=${s}","Accept: */*"]}`,
    kept: { before: '{"headers": ["Cookie: ', after: '","Accept: */*"]}' },
  },
  {
    name: "json header value",
    render: (s) => `{"h": "Cookie: sid=${s}","n": 1}`,
    kept: { before: '{"h": "Cookie: ', after: '","n": 1}' },
  },
  // A quote that `;` follows is the value's own, so the value runs to the end of the line.
  {
    name: "curl cookie before a command",
    render: (s) => `curl -H "Cookie: sid=${s}"; echo done`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // A list item that holds a `]`: the list still ends at its own `]`.
  {
    name: "json set-cookie list with a bracket in an item",
    render: (s) => `{"set-cookie": ["a=]b", "sid=${s}"]}`,
    kept: { before: '{"set-cookie": ', after: "}" },
  },
  // The same list behind a bare header name: after a tab (JSON writes `\t`) only the reader sees it.
  {
    name: "set-cookie list with a bracket in an item",
    render: (s) => `Set-Cookie: ["a=]b", "sid=${s}"]`,
    kept: { before: "Set-Cookie: ", after: "" },
  },
  {
    name: "cookie pairs",
    render: (s) => `Cookie: theme=dark; sid=${s}; lang=en`,
    kept: { before: "Cookie: ", after: "" },
  },
  {
    name: "python cookie header",
    render: (s) => `headers = {'Cookie': 'sid=${s}'}`,
    kept: { before: "headers = {'Cookie': '", after: "'}" },
  },
  // A key's quoted value that holds a header name, and a curl cookie behind it: the header inside
  // the key's value reads on over the curl cookie's name and ends at its quote, so only the key
  // pass's output shows the curl cookie's header. The shell glues the quoted text behind the
  // quote to the argument, and the text behind the blank after it stays.
  {
    name: "curl cookie behind a key's quoted value that holds a header name",
    render: (s) => `password="Cookie: a"curl -H "Cookie: b"":"${s}" -o out.txt`,
    kept: { before: "password=", after: " -o out.txt" },
  },
  {
    name: "curl cookie after a semicolon behind a key's quoted value that holds a header name",
    render: (s) => `password="Cookie: a"; curl -H "Cookie: b"":"${s}" -o out.txt`,
    kept: { before: "password=", after: " -o out.txt" },
  },
  // In a single-quoted argument, behind a double-quoted segment that holds a `'` (Codex's security
  // review of 3632e6e8a): the value reads on behind the key's value to the argument's next close.
  {
    name: "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind a double-quoted segment",
    render: (s) => `curl -H 'Cookie: a'b"c'd"'password='\\nbar' ${s}' https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: "' https://example.com" },
  },
  // The same behind a `"` inside the argument's quotes: no `'` follows the key's value, so the value
  // reads on to the end of the line.
  {
    name: "single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote",
    render: (s) => `curl -H 'Cookie: a"b'password='\\n${s}' -o out.txt`,
    kept: { before: "curl -H 'Cookie: ", after: "" },
    unclosedSingleQuote: true,
  },
  // The same behind an escaped quote.
  {
    name: "curl cookie holding a key whose quoted value opens behind its argument's close and an escaped quote",
    render: (s) => `curl -H "Cookie: a"\\"password="\\n${s}" -o out.txt`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // Behind the shell's way to write a `'` in a single-quoted argument, `'\''` (escaped once, it
  // leaked on e4b733bf0 while main redacted it): the value reads on to the argument's next close.
  {
    name: "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind an escaped quote",
    render: (s) => `curl -H 'Cookie: a'\\''password='\\nbar' ${s}' https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: "' https://example.com" },
  },
  // The same behind a backslash before the argument's close.
  {
    name: "single-quoted curl cookie holding a key whose quoted value opens behind a backslash and its argument's close",
    render: (s) => `curl -H 'Cookie: a\\''password='\\nbar' ${s}' https://example.com`,
    kept: { before: "curl -H 'Cookie: ", after: "' https://example.com" },
  },
  // Behind a quoted cookie header earlier on the line and a single quote glued to the curl command
  // (Codex's security review of d707e1665): the first header's value reads on past its close, which
  // `;` follows, takes the curl cookie, and reads on behind the key's value to the frame's next
  // close. Codex's text starts at the header's quote; behind `echo ` that quote opens a frame after
  // every lead (behind a backtick it would not).
  {
    name: "curl cookie holding a key whose quoted value opens at its argument's close behind a quoted cookie header and a single quote",
    render: (s) =>
      `echo "Cookie:i";'curl -H "Cookie: a"b'c"d'"password="\\nbar" ${s}" https://example.com`,
    kept: { before: 'echo "Cookie:', after: '" https://example.com' },
  },
  // A single-quoted curl cookie whose argument closes right behind the header's name, with a
  // single-quoted segment glued behind that close whose key's quoted value opens at the segment's
  // close (Codex's security review of 7dc597e15): the shared read ends at the `'` behind the key's
  // value, and main's read of the key pass's output reads on behind the key's marker to the end of
  // the line. No `'` closes the value on its line.
  {
    name: "single-quoted curl cookie holding a key whose quoted value opens at the close of a segment glued behind its argument's close",
    render: (s) => `curl -H 'Cookie:''password='\\n'' ${s}`,
    kept: { before: "curl -H 'Cookie:", after: "" },
    unclosedSingleQuote: true,
    nameAtArgumentQuote: true,
  },
  // A key behind a closing quote or a word inside a curl cookie, whose quoted value opens at the
  // argument's close and takes the segments glued behind it (#8756): they end the key's value
  // before a `"` that a shell pairs as an opening one, and the header's value reads on to the end
  // of the line, as it does from the key's value without them.
  {
    name: "curl cookie holding a key behind a closing quote whose quoted value takes segments glued behind its argument's close",
    render: (s) => `curl -H "Cookie: 'd''token: " "g"," ${s}`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  {
    name: "curl cookie holding a key behind a word and a quote whose quoted value takes segments glued behind its argument's close",
    render: (s) => `curl -H "Cookie: a'token: " "g"," ${s}`,
    kept: { before: 'curl -H "Cookie: ', after: "" },
  },
  // A key glued behind another key's quoted value and the quoted segments glued to it (the
  // verifier's review of #8751): the segments go with the first value, and the second key's value,
  // past them, goes as a pair of its own. JSON.stringify escapes `"` and never `'`, and an escaped
  // quote ends a shell word, so a JSON-escaped note writes the segments in single quotes.
  {
    name: "key pair glued behind a key's quoted value and a glued segment",
    render: (s) => `password="decoy"'glue'secret: ${s}`,
    kept: { before: `password="decoy"'glue'secret: `, after: "", beforeAs: "password=[redacted] " },
  },
  {
    name: "key pair glued inside the segments glued behind a key's quoted value",
    render: (s) => `token: 'decoy'"g"'h'api_key=${s}`,
    kept: { before: `token: 'decoy'"g"'h'api_key=`, after: "", beforeAs: "token: " },
    escaped: (s) => `token: 'decoy''g''h'api_key=${s}`,
  },
  // A key name glued behind a key's quoted value goes with that value, and a key pair behind the
  // name goes as a pair of its own: keys are read inside a quoted value, never in the text glued
  // behind it.
  {
    name: "key pair behind a key name glued to a key's quoted value",
    render: (s) => `password="decoy"token: secret: ${s}`,
    kept: {
      before: `password="decoy"token: secret: `,
      after: "",
      beforeAs: "password=[redacted] secret: ",
    },
  },
  // A key name inside a key's quoted value opens a value of its own, so the redaction fails toward
  // redacting (decision on #8758, Option B): behind a closing quote, the first key's value opens,
  // and the value of the name inside it goes on to the end of its line. The first key's name stays.
  // A word comes first, so a key that ends the line above takes that word as its value, not the
  // quoted segments: keys inside a quoted segment of an unquoted value are #8752's question.
  {
    name: "key pair inside a key's quoted value behind a closing quote",
    render: (s) => `x "d"secret:",secret:" ${s}`,
    kept: { before: `x "d"secret:`, after: "" },
  },
  // The same inside a curl cookie (#8757): the inner key's value crosses the line break, and the
  // header's value reads on behind it to the end of the line, as the reader does behind a key's
  // value (readThroughKeys). No `'` closes the first line's argument.
  {
    name: "curl cookie holding a key pair inside a key's quoted value across a line break",
    render: (s) => `curl -H 'Cookie: 'g'token: ',password='\n;' ${s}`,
    kept: { before: "curl -H 'Cookie: ", after: "" },
    unclosedSingleQuote: true,
  },
  {
    name: "quoted key pair glued behind a key's quoted value",
    render: (s) => `password="decoy""secret": "${s}"`,
    kept: { before: `password="decoy""secret": `, after: "", beforeAs: "password=[redacted] " },
    escaped: (s) => `password='decoy''secret': '${s}'`,
  },
];
const PEM = SHAPES.findIndex((shape) => shape.name === "pem block");
const API_KEY_PAIR = SHAPES.findIndex((shape) => shape.name === "api key pair");
const VALUE_ON_NEXT_LINE = SHAPES.findIndex(
  (shape) => shape.name === "password with its value on the next line"
);
const shapeNamed = (name: string): number => SHAPES.findIndex((shape) => shape.name === name);
/** True when the shape keeps text behind its value on its line. */
const keepsTextAfter = (shape: number): boolean => (SHAPES[shape].kept?.after ?? "") !== "";
const KEY_IN_COOKIE_VALUE = shapeNamed("key pair behind a curl cookie whose value takes its name");
const COOKIE_KEY_WITH_ESCAPES = "json cookie key with escaped quotes in its value";
const COOKIE_KEY_WITH_ESCAPES_SHAPE = shapeNamed(COOKIE_KEY_WITH_ESCAPES);
const COOKIE_BEHIND_KEYS = [
  "cookie header behind a key's value of punctuation in a JSON string",
  "cookie header behind a key's value of punctuation with a pair at the end of its line",
];
const COOKIE_BEHIND_KEY: ReadonlySet<number> = new Set(COOKIE_BEHIND_KEYS.map(shapeNamed));
const COOKIES_BEHIND_KEYS_HOLDING_NAMES = [
  "curl cookie behind a key's quoted value that holds a header name",
  "curl cookie after a semicolon behind a key's quoted value that holds a header name",
];
// The same curl cookie below a single-quoted one whose key's value closes its argument: in the key
// pass's output the key's marker takes that close, the line above reads on to the end of an
// escaped note, and it hides the curl cookie's header there too (ORACLE_SEED=150800319 on
// 828b6cb2d, 15 of 500 seeds).
const HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE = [
  "single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote",
  "curl cookie behind a key's quoted value that holds a header name",
];
/** The shapes whose cookie header stands behind a key's value. */
const BEHIND_A_KEY: ReadonlySet<number> = new Set(
  [...COOKIE_BEHIND_KEYS, ...COOKIES_BEHIND_KEYS_HOLDING_NAMES].map(shapeNamed)
);
const KEYS_ACROSS_LINE_BREAKS = [
  "cookie header holding a key whose quoted value spans a line break",
  "curl cookie holding a key whose single-quoted value spans a line break",
  "single-quoted curl cookie holding a key whose quoted value spans a line break",
];
const KEYS_QUOTED_LIKE_THEIR_FRAMES = [
  "curl cookie holding a key whose quoted value opens at its argument's close",
  "curl cookie holding a key quoted like its argument whose value spans a line break",
  "key whose quoted value holds a cookie header across a line break",
];
const KEY_ACROSS_LINE_BREAK: ReadonlySet<number> = new Set(
  [...KEYS_ACROSS_LINE_BREAKS, ...KEYS_QUOTED_LIKE_THEIR_FRAMES].map(shapeNamed)
);
// The group the calibration of "secrets go" reads: the case of Codex's security review of d707e1665.
const BEHIND_A_QUOTED_HEADER = "behind a quoted cookie header and a glued single quote";
// The group whose curl cookie's single-quoted argument opens right before the header's name, which
// the calibrations of "secrets go" read.
const AT_A_GLUED_SEGMENT_CLOSE =
  "at the close of a single-quoted segment glued behind the argument's close";
const NAME_AT_ARGUMENT_QUOTE =
  "single-quoted curl cookie holding a key whose quoted value opens at the close of a segment glued behind its argument's close";
// A key's quoted value that opens at a quote of the curl argument's kind, wherever a shell would pair
// it: behind an even and an odd number of them, in and behind quoted segments, behind backslashes,
// behind a quoted cookie header earlier on the line, and at the close of a segment glued behind the
// argument's close. The header's value reads on behind the key's value to its frame's end.
// A note holds one group: SHELL_BODIES has a body for each of up to four shapes.
const KEYS_AT_ARGUMENT_QUOTES = [
  {
    where: "behind an even and an odd number",
    shapes: [
      "curl cookie holding a key whose quoted value opens at its argument's close",
      "curl cookie holding a key whose quoted value opens behind its argument's close",
      "curl cookie holding a key whose quoted value opens at its argument's close behind a single-quoted quote",
      "curl cookie holding a key whose quoted value opens behind its argument's close and an escaped quote",
    ],
  },
  {
    where: "in and behind single-quoted segments",
    shapes: [
      "curl cookie holding a key whose quoted value opens inside a single-quoted segment behind its argument's close",
      "curl cookie holding a key whose quoted value opens behind its argument's close and single quotes",
    ],
  },
  {
    where: "behind an odd number, with quoted text glued behind the key's value",
    shapes: [
      "curl cookie holding a key whose quoted value closes behind its argument's close before a double-quoted segment",
      "curl cookie holding a key whose quoted value closes behind its argument's close before a single-quoted segment",
      "curl cookie holding a key whose quoted value closes behind its argument's close before a quoted segment and a word",
    ],
  },
  {
    where: "in single-quoted arguments, with double quotes in and behind them",
    shapes: [
      "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind a double-quoted segment",
      "single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote",
    ],
  },
  {
    where: "in single-quoted arguments, with backslashes before their quotes",
    shapes: [
      "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind an escaped quote",
      "single-quoted curl cookie holding a key whose quoted value opens behind a backslash and its argument's close",
    ],
  },
  {
    where: BEHIND_A_QUOTED_HEADER,
    shapes: [
      "curl cookie holding a key whose quoted value opens at its argument's close behind a quoted cookie header and a single quote",
    ],
  },
  { where: AT_A_GLUED_SEGMENT_CLOSE, shapes: [NAME_AT_ARGUMENT_QUOTE] },
];
const KEY_AT_ARGUMENT_QUOTE: ReadonlySet<number> = new Set(
  KEYS_AT_ARGUMENT_QUOTES.flatMap((group) => group.shapes).map(shapeNamed)
);
const CURL_COOKIE_IN_SINGLE_QUOTES_WITH_A_WORD =
  "curl cookie in single quotes with a word glued behind its quote";
// Shapes whose cookie value holds another header's name: in raw text, where it starts a value of
// its own, and behind a frame's quote or as a quoted key, where it is the value's text.
const RAW_NAMES_IN_COOKIE_VALUES = [
  "cookie header whose name a quoted cookie value takes",
  "cookie header whose name a cookie value behind a key's open quote takes",
  "cookie header whose name a curl cookie's value takes",
];
const FRAMED_NAMES_IN_COOKIE_VALUES = [
  "curl cookie in a JSON string over a second curl cookie",
  "single-quoted cookie with a quoted cookie key in its value",
];
const RAW_NAME_IN_COOKIE_VALUE: ReadonlySet<number> = new Set(
  RAW_NAMES_IN_COOKIE_VALUES.map(shapeNamed)
);
const FRAMED_NAME_IN_COOKIE_VALUE: ReadonlySet<number> = new Set(
  FRAMED_NAMES_IN_COOKIE_VALUES.map(shapeNamed)
);
/** True when a line of the note holds a header name inside a cookie value (a raw one, raw only). */
const holdsNameInCookieValue = (plan: { lines: readonly PlanLine[]; layers: number }): boolean =>
  plan.lines.some(
    (line) =>
      line.kind === "credential" &&
      (FRAMED_NAME_IN_COOKIE_VALUE.has(line.shape) ||
        (plan.layers === 0 && RAW_NAME_IN_COOKIE_VALUE.has(line.shape)))
  );
/** A line of each shape, an ordinary line after each, as a note writes them `layers` times. */
const linesOfShapes = (names: readonly string[], layers: number): NoteHistory => ({
  lines: names.flatMap((name, index): NoteLine[] => [
    { kind: "credential", shape: shapeNamed(name), body: SHELL_BODIES[index], lead: 0 },
    { kind: "ordinary", form: 0 },
  ]),
  layers,
});

// Shapes that start only after a non-word character, and what glued right before one keeps it
// ordinary text: a letter, a digit or `_` (the `\b` before a provider prefix and `Bearer`), and
// `-` too before a cookie header (`X-Cookie:` is not a header) or a JWT (it starts a character run).
const WORD_GLUES = ["x", "_", "9"];
const GLUED: readonly { shape: number; glues: readonly string[] }[] = [
  ...["openai key", "github token", "slack token", "aws key", "stripe key", "bearer"].map(
    (name) => ({ shape: shapeNamed(name), glues: WORD_GLUES })
  ),
  ...["jwt", "cookie header", "set-cookie header"].map((name) => ({
    shape: shapeNamed(name),
    glues: [...WORD_GLUES, "-"],
  })),
];
// Bodies of glued shapes: vowels only, so no run of them is a run of a secret (SECRET_CHARS).
const GLUED_CHARS = "AEIOUaeiou";
// What may stand right before a credential: nothing, or a non-word character. The last two leads
// indent the line, so under a key that ends the line above, the credential is that key's nested
// value (YAML `token:` over `  api_key: <value>`). Only "secrets go" generates them: the indented line
// may be the value of the key above, so which lines are ordinary and which values a pass takes out
// depend on what the line above is.
const LEADS = ["", "- ", "> ", "(", "`", "* ", "\t", "  "];
// The indenting leads: a tab (JSON writes it `\t`, an escape a header may start right behind) and
// two spaces.
const FIRST_INDENT = LEADS.length - 2;
const INDENT = LEADS.length - 1;

/** A secret of the shape's own form, made unique in its note by the line's index. */
/** A secret of SYMBOLS alone, with a tag of its index as secretFor writes one. */
function symbolsFor(body: string, index: number): string {
  const symbol = (n: number): string => SYMBOLS[n % SYMBOLS.length];
  const symbolTag = [0, 1, 2, 3, 4, 5]
    .map((digit) => symbol(Math.floor(index / SYMBOLS.length ** digit)))
    .join("");
  return [...body].map((char) => symbol(SECRET_CHARS.indexOf(char))).join("") + symbolTag;
}

function secretFor(shape: number, body: string, index: number): string {
  // Four letters of the index keep secrets apart, so a credential's count is its own.
  const tag = [0, 1, 2, 3]
    .map((digit) => "BCDFGHJKLMNPQRSTVWXZ"[Math.floor(index / 20 ** digit) % 20])
    .join("");
  const name = SHAPES[shape].name;
  // AWS access key ids are 16 upper-case letters and digits after the prefix.
  if (name === "aws key") return (body.toUpperCase().slice(0, 12) + tag).padEnd(16, "7");
  // A JWT is three base64url segments; the header segment after `eyJ` is part of the secret.
  if (name === "jwt") return `${body.slice(0, 8)}${tag}.${body.slice(8, 16)}.${body.slice(16)}`;
  if (name === "password pair of symbols") return symbolsFor(body, index);
  return body + tag;
}

type NoteLine =
  | { kind: "ordinary"; form: number }
  | { kind: "credential"; shape: number; body: string; lead: number }
  | { kind: "glued"; glued: number; body: string; glue: number };

const ordinaryLine = fc.record({
  kind: fc.constant("ordinary" as const),
  form: fc.nat({ max: ORDINARY.length - 1 }),
});
/** A credential line whose lead is one of the first `leads` of LEADS. */
const credentialLine = (leads: number) =>
  fc.record({
    kind: fc.constant("credential" as const),
    shape: fc.nat({ max: SHAPES.length - 1 }),
    body: fc.string({ unit: fc.constantFrom(...SECRET_CHARS), minLength: 24, maxLength: 32 }),
    lead: fc.nat({ max: leads - 1 }),
  });
const gluedLine = fc.record({
  kind: fc.constant("glued" as const),
  glued: fc.nat({ max: GLUED.length - 1 }),
  body: fc.string({ unit: fc.constantFrom(...GLUED_CHARS), minLength: 24, maxLength: 32 }),
  glue: fc.nat({ max: 3 }),
});
const noteLine: fc.Arbitrary<NoteLine> = fc.oneof(
  ordinaryLine,
  credentialLine(FIRST_INDENT),
  gluedLine
);
const MAX_LINES = 8;
const noteLines = fc.array(noteLine, { minLength: 1, maxLength: MAX_LINES });
const indentedNoteLines = fc.array(
  fc.oneof(ordinaryLine, credentialLine(LEADS.length), gluedLine),
  {
    minLength: 1,
    maxLength: MAX_LINES,
  }
);

/** A line of the plan: its text, and for a credential the secret that must go. */
type PlanLine =
  | { kind: "ordinary"; text: string; tag: OrdinaryTag }
  | { kind: "credential"; text: string; secret: string; shape: number; lead: string };

function planLine(line: NoteLine, index: number): PlanLine {
  if (line.kind === "ordinary") return { kind: "ordinary", ...ORDINARY[line.form] };
  if (line.kind === "glued") {
    const { shape, glues } = GLUED[line.glued];
    const text =
      glues[line.glue % glues.length] + SHAPES[shape].render(secretFor(shape, line.body, index));
    return { kind: "ordinary", text, tag: "glued credential" };
  }
  const secret = secretFor(line.shape, line.body, index);
  const lead = LEADS[line.lead];
  return {
    kind: "credential",
    text: lead + SHAPES[line.shape].render(secret),
    secret,
    shape: line.shape,
    lead,
  };
}

const KEYS_AT_LINE_END = new Set(
  ORDINARY.flatMap((form) => (form.tag === "key at line end" ? [form.text] : []))
);

/** The line ends in a key: an ORDINARY key at line end, or a credential whose shape ends in one. */
const endsInAKey = (line: { text: string; shape?: number } | undefined): boolean =>
  line !== undefined &&
  (KEYS_AT_LINE_END.has(line.text) ||
    (line.shape !== undefined && SHAPES[line.shape].endsInAKey === true));

/**
 * A key that ends its line takes the next line's first word as its value (memorySecretRedaction.ts,
 * gapOf), in raw text and in a JSON-escaped note, which reads as its raw text
 * (ESCAPED_AS_RAW_DECISION). So where a law needs every line but credentials to stay, such a key
 * stands only on a note's last line: elsewhere its line, a credential's too, is written as
 * ORDINARY[0]. In a JSON-escaped note that line's value position holds the quote that closes the
 * note's string, which reads as a value's opening quote, as on main, so the key stays there only
 * where the last line ends in a break, as a file's does.
 */
function keysWhereTheyStay<T extends { text: string; shape?: number }>(
  lines: readonly T[],
  layers: number,
  plain: (line: T) => T,
  endsInBreak: boolean
): T[] {
  return lines.map((line, index) => {
    const stays = index === lines.length - 1 && (layers === 0 || endsInBreak);
    return !stays && endsInAKey(line) ? plain(line) : line;
  });
}

const plainLine = (): PlanLine => ({ kind: "ordinary", ...ORDINARY[0] });

// Main shows each of these once its note is escaped: the glued value reads to the escaped quote
// around it, and the value under its key stays where the key's line ends in an escaped break.
const ESCAPING_WITNESSES = [
  "shell value glued behind markup in double quotes",
  "password with its value on the next line",
] as const;
const WITNESS_SHAPES: ReadonlySet<number> = new Set(ESCAPING_WITNESSES.map(shapeNamed));
type WitnessForms = "witnesses escaped" | "witnesses as raw";

/**
 * The note's lines as a note of `layers` JSON layers writes them. With `witnesses as raw`, a
 * JSON-escaped note writes ESCAPING_WITNESSES as the raw note does, which it reads as
 * (ESCAPED_AS_RAW_DECISION).
 */
function fitNote(
  lines: readonly PlanLine[],
  layers: number,
  forms: WitnessForms = "witnesses escaped"
): PlanLine[] {
  return lines.map((line): PlanLine => {
    const escaped = line.kind === "credential" ? SHAPES[line.shape].escaped : undefined;
    if (line.kind !== "credential" || layers === 0 || escaped === undefined) return line;
    if (forms === "witnesses as raw" && WITNESS_SHAPES.has(line.shape)) return line;
    return { ...line, text: line.lead + escaped(line.secret) };
  });
}

/**
 * fitNote, for the laws that need every line but credentials to stay. In a JSON-escaped note the
 * value of a cookie header behind a key's value of punctuation reads on through the lines below, as
 * on main: there these laws write such a line as ORDINARY[0].
 */
const fitOrdinaryNote = (
  lines: readonly PlanLine[],
  layers: number,
  endsInBreak: boolean,
  forms: WitnessForms = "witnesses escaped"
): PlanLine[] =>
  keysWhereTheyStay(fitNote(lines, layers, forms), layers, plainLine, endsInBreak).map((line) =>
    layers > 0 && line.kind === "credential" && COOKIE_BEHIND_KEY.has(line.shape)
      ? plainLine()
      : line
  );

// A note can quote a tool result, which memoryToolText.ts serializeToolValue writes as JSON, and a
// string in it can hold JSON again: the note's text as JSON.stringify writes it `layers` times.
const MAX_LAYERS = 2;
const layersArb = fc.nat({ max: MAX_LAYERS });
function encoded(text: string, layers: number): string {
  let result = text;
  for (let layer = 0; layer < layers; layer++) result = JSON.stringify(result);
  return result;
}

const textOf = (lines: readonly PlanLine[]): string => lines.map((line) => line.text).join("\n");

/** Every six-character run of `secret`: a shown run is a leaked part of it. */
function runsOf(secret: string): string[] {
  const runs: string[] = [];
  for (let at = 0; at + 6 <= secret.length; at++) runs.push(secret.slice(at, at + 6));
  return runs;
}

function leakedRun(output: string, secrets: readonly string[]): string | undefined {
  for (const secret of secrets)
    for (const run of runsOf(secret)) if (output.includes(run)) return run;
  return undefined;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const REDACTED_MARK = "[redacted]";
// Stands where a credential's value was; no line, shape or marker holds it.
const VALUE_SLOT = "\uE000";

/** `text` as it reads inside a string that JSON.stringify wrote `layers` times. */
function escapedInside(text: string, layers: number): string {
  let result = text;
  for (let layer = 0; layer < layers; layer++) result = JSON.stringify(result).slice(1, -1);
  return result;
}

const anyOf = (texts: readonly string[]): string => `(?:${texts.map(escapeRegExp).join("|")})`;
const prefixesOf = (text: string): string[] =>
  Array.from({ length: text.length + 1 }, (_, length) => text.slice(0, length));
const suffixesOf = (text: string): string[] =>
  Array.from({ length: text.length + 1 }, (_, start) => text.slice(start));

/**
 * What may stand where a credential's value was: one marker, with at most the start of the
 * credential's own text before its secret (a pair's key, a webhook's scheme) and the end of its
 * own text after it. Nothing else: no other line, no copy of the note.
 */
function valueSlot(line: PlanLine & { kind: "credential" }, layers: number): string {
  const shape = SHAPES[line.shape];
  const kept = shape.kept ?? { before: "", after: "" };
  const full = line.text.slice(line.lead.length);
  const at = full.indexOf(line.secret);
  const before = escapedInside(full.slice(kept.before.length, at), layers);
  const after = escapedInside(
    full.slice(at + line.secret.length, full.length - kept.after.length),
    layers
  );
  return `${anyOf(prefixesOf(before))}${escapeRegExp(REDACTED_MARK)}${anyOf(suffixesOf(after))}`;
}

/**
 * The first line whose value reads on past the line as the note is escaped, else -1: a value in a
 * single-quoted shell argument that no `'` closes on its line. JSON.stringify escapes `"` and never
 * `'`, so the argument's quote does not tell how deep the string around it is, and read at the
 * quote's depth the string's closing quote is text and a line break escaped twice is an escaped
 * backslash and an `n`: escaped once, the value on the note's last line takes the string's closing
 * quote, and escaped twice, a value reads on through the lines below it. Main reads them the same.
 */
function readsPastItsLine(lines: readonly PlanLine[], layers: number): number {
  return lines.findIndex(
    (line, index) =>
      line.kind === "credential" &&
      SHAPES[line.shape].unclosedSingleQuote === true &&
      (layers === MAX_LAYERS || (layers === 1 && index === lines.length - 1))
  );
}

// The one shape whose value, in a note escaped twice, still reads on to the quote before a curl
// cookie's header name below it and takes that name: its cookie header's value, which no `'`
// closes on its line.
const READS_ON_TO_AN_ARGUMENT_QUOTE = shapeNamed(HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE[0]);

/**
 * True when a credential's value reads on past its line into the lines below it, up to the quote
 * before a curl cookie's header name: READS_ON_TO_AN_ARGUMENT_QUOTE, in a note escaped twice. The
 * other values that read on past their lines go no further than that: a cookie header behind a
 * key's value of punctuation in a JSON-escaped note (since PR 8682 the key pass ends the key's
 * value above before the line that holds the curl cookie's key), and the other value in a
 * single-quoted argument that no `'` closes on its line (see `readsPastItsLine`).
 */
const readsOnBelow = (line: PlanLine, layers: number): boolean =>
  line.kind === "credential" &&
  layers === MAX_LAYERS &&
  line.shape === READS_ON_TO_AN_ARGUMENT_QUOTE;

/**
 * The secrets that "secrets go" does not promise (its limit): a curl cookie whose single-quoted
 * argument opens right before the header's name, on a line below a value that reads on past its
 * line. The value above closes at that quote and takes the header's name, so the curl cookie's value
 * stays, as on main (#8356's class).
 */
function unpromisedSecrets(lines: readonly PlanLine[], layers: number): string[] {
  const unpromised: string[] = [];
  let open = false;
  for (const line of lines) {
    if (line.kind !== "credential") continue;
    if (open && SHAPES[line.shape].nameAtArgumentQuote === true) unpromised.push(line.secret);
    open ||= readsOnBelow(line, layers);
  }
  return unpromised;
}

// The lines above such a curl cookie, at a layer where their values read on past their lines and at
// one where they close on them: there the curl cookie's value must go. It must go below a cookie
// header behind a key's value of punctuation at every layer: escaped, the key's open `'` read over
// the escaped line break to the curl argument's quote and took the header's name (#8356's class,
// fixed in PR 8682). It must go below another such curl cookie too, whose value no `'` closes on
// its line: escaped twice, that value reads on past its line but not to this one's quote.
const ABOVE_A_NAME_AT_ARGUMENT_QUOTE = [
  ...[...COOKIE_BEHIND_KEYS, NAME_AT_ARGUMENT_QUOTE].flatMap((above) =>
    [0, 1, 2].map((layers) => ({ above, layers, readsOn: false }))
  ),
  { above: HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE[0], layers: 2, readsOn: true },
  { above: HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE[0], layers: 1, readsOn: false },
];
const belowAValue = (above: string, layers: number): string =>
  `a curl cookie whose argument opens at its header's name below ${above}, escaped ${layers} times`;

/**
 * The trace with the secret of the note's last curl cookie whose argument opens at its header's name
 * shown: below another such curl cookie, the one below is the secret the limit could excuse.
 */
function showNameAtArgumentQuoteSecret(
  trace: readonly Observation[],
  plan: NotePlan
): readonly Observation[] {
  const secret = plan.lines
    .flatMap((line) =>
      line.kind === "credential" && line.shape === shapeNamed(NAME_AT_ARGUMENT_QUOTE)
        ? [line.secret]
        : []
    )
    .at(-1);
  return trace.map((observation) => {
    const outcome = observation.value as Outcome<string>;
    if (!("returned" in outcome)) return observation;
    return {
      ...observation,
      value: { returned: outcome.returned.replace(REDACTED_MARK, `${REDACTED_MARK} ${secret}`) },
    };
  });
}

/**
 * What a redacted note must look like: each ordinary line as it was, and on a credential's line
 * the text before the credential and what its shape keeps, around what may stand where the value
 * was, joined by the note's line breaks. Behind a value that reads on past its line
 * (`readsPastItsLine`) nothing is promised ("ordinary text stays" states the limit).
 */
function shapeOfRedacted(lines: readonly PlanLine[], layers: number): RegExp {
  const unclosed = readsPastItsLine(lines, layers);
  const slots: string[] = [];
  const template = (unclosed === -1 ? lines : lines.slice(0, unclosed + 1))
    .map((line) => {
      if (line.kind === "ordinary") return line.text;
      const kept = SHAPES[line.shape].kept ?? { before: "", after: "" };
      slots.push(valueSlot(line, layers));
      return `${line.lead}${kept.beforeAs ?? kept.before}${VALUE_SLOT}${kept.after}`;
    })
    .join("\n");
  // JSON.stringify leaves VALUE_SLOT as it is, so it marks the value in the escaped text too.
  const pieces = encoded(template, layers).split(VALUE_SLOT).map(escapeRegExp);
  if (unclosed !== -1) pieces[pieces.length - 1] = "[\\s\\S]*";
  return new RegExp(
    `^${pieces.map((piece, index) => (index === 0 ? piece : slots[index - 1] + piece)).join("")}$`
  );
}

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
function attempt<T>(call: () => T): Outcome<T> {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** The observation at `checkpoint`. */
function observed(
  observations: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string
): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

/** A call that threw breaks "no throw" before any other law can judge its result. */
function returnedOrThrew<T>(
  observations: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string,
  law: string
): { value: T } | { verdict: Verdict } {
  const outcome = observed(observations, checkpoint) as Outcome<T> | undefined;
  if (outcome === undefined)
    return { verdict: violation(checkpoint, "the driver recorded no result", law) };
  if ("threw" in outcome)
    return { verdict: violation(checkpoint, `the call threw ${outcome.threw}`, "no throw") };
  return { value: outcome.returned };
}

// ---------------------------------------------------------------------------------------------
// Notes: "secrets go" and "ordinary text stays" share the grammar, the plan and the driver.
// ---------------------------------------------------------------------------------------------

interface NoteHistory {
  lines: NoteLine[];
  layers: number;
}
interface NotePlan {
  lines: PlanLine[];
  layers: number;
  text: string;
}

const noteHistory: fc.Arbitrary<NoteHistory> = fc.record({ lines: noteLines, layers: layersArb });
const indentedNoteHistory: fc.Arbitrary<NoteHistory> = fc.record({
  lines: indentedNoteLines,
  layers: layersArb,
});
const resolveNote = (history: NoteHistory): NotePlan => {
  const lines = fitNote(history.lines.map(planLine), history.layers);
  return { lines, layers: history.layers, text: encoded(textOf(lines), history.layers) };
};
// A credential that only the decoded reading of an escaped note shows, so redaction reads its output
// again, and the curl cookies whose value's marker then takes the argument's closing quote: "ordinary
// text stays" writes those as ORDINARY[0] in such a note (its limits).
const DECODED_ONLY = shapeNamed("bearer after a vertical tab");
const READ_ON_WHEN_READ_AGAIN: ReadonlySet<number> = new Set(
  SHAPES.flatMap((shape, index) => (shape.name.includes("glued behind its quote") ? [index] : []))
);
const resolveOrdinaryNote = (history: NoteHistory): NotePlan => {
  const fitted = fitOrdinaryNote(history.lines.map(planLine), history.layers, false);
  const readAgain =
    history.layers > 0 &&
    fitted.some((line) => line.kind === "credential" && line.shape === DECODED_ONLY);
  const lines = fitted.map((line) =>
    readAgain && line.kind === "credential" && READ_ON_WHEN_READ_AGAIN.has(line.shape)
      ? plainLine()
      : line
  );
  return { lines, layers: history.layers, text: encoded(textOf(lines), history.layers) };
};
const driveNote = (plan: NotePlan, observe: (checkpoint: string, value: unknown) => void) => {
  observe(
    "redactSecretLike",
    attempt(() => redactSecretLike(plan.text))
  );
};
// The shell words glued behind a cookie header's close, a few to a note (MAX_LINES with the ordinary
// line after each), raw and escaped once and twice: random notes reach each one only by chance.
const SHELL_WORD_NOTES: readonly (readonly string[])[] = [
  [
    "curl cookie with an unclosed quoted segment glued behind its quote",
    "curl cookie with a word glued behind its quote at the end of its line",
    "curl cookie with a word glued behind its quote before a tab",
    "curl cookie with an escaped quote in the word glued behind its quote",
  ],
  [
    "curl cookie with an unclosed quoted segment glued behind its quote",
    "curl cookie with a single-quoted segment glued behind its quote",
    "curl cookie in a JSON string with a word glued behind its quote",
    "curl cookie with a word glued behind its quote at the end of its line",
  ],
  [
    "curl cookie with a quoted segment and a word glued behind its quote",
    "curl cookie in single quotes with a word glued behind its quote",
    "curl cookie with a quoted segment glued behind its quote",
    "curl cookie with a word glued behind its quote",
  ],
];
const CURL_COOKIE_WITH_A_QUOTE_IN_ITS_VALUE =
  "curl cookie with a quote in its value and a word glued behind its quote";
const SHELL_WORD_SHAPES: ReadonlySet<number> = new Set(
  [...SHELL_WORD_NOTES.flat(), CURL_COOKIE_WITH_A_QUOTE_IN_ITS_VALUE].map((name) =>
    shapeNamed(name)
  )
);
const SHELL_BODIES = [
  "BCDFGHJKLMNPQRSTVWXYZ0123",
  "bcdfghjklmnpqrstvwxyz012",
  "QRSTVWXYZ0123BCDFGHJKLMNP",
  "pqrstvwxyz012bcdfghjklmn",
];

/** Put `line` first, keeping the note within the grammar's bounds. */
const withLine = (generated: NoteHistory, ...lines: NoteLine[]): NoteHistory => ({
  lines: [...lines, ...generated.lines].slice(0, MAX_LINES),
  layers: generated.layers,
});

oracleProperty({
  id: "memory-redaction-secrets-go",
  owns: ["src/node/services/memorySecretRedaction.ts#redactSecretLike"],
  law: {
    statement:
      'For every note of ordinary lines and documented credentials (provider keys, Slack webhooks, user:pass@, Bearer, signed-URL sig=, JWTs, PEM blocks, name=value and name: value pairs, cookie headers, and a cookie header in a shell argument with what the shell joins onto it: a word or a quoted segment glued behind its closing quote, `curl -H "Cookie: sid=x","<value>"`), each after a non-word character with its value on its key\'s line (or, in raw text, as the first word of the next line), redactSecretLike leaves no six-character run of any secret. A note may also be JSON-escaped once or twice (JSON.stringify of it, as a quoted tool result reads). That holds on an indented line under a key that ends the line above too: a key pair there is that key\'s nested value (YAML `token:` over `  api_key: <value>`), not the value itself.',
    authority:
      "memorySecretRedaction.ts: redactSecretLike's JSDoc (\"Replaces common credential shapes with `[redacted]`\") and the shape comments on STANDALONE_SECRET_PATTERNS, SECRET_KEY_VALUE_PATTERN and the cookie header. The nested key: decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05, Option B on PR 8228: a shell argument's value runs to the end of its shell word." +
      JSON_AUTHORITY +
      BELOW_AN_OPEN_VALUE_AUTHORITY,
    limits:
      "No word character, `_` or `-` right before a credential (\"ordinary text stays\" owns those that stay readable). A curl cookie whose single-quoted argument opens right before the header's name (`curl -H 'Cookie:''password='\\n'' <value>`), on a line below a single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote (`curl -H 'Cookie: a\"b'password='\\n<value>' -o out.txt`), in a note escaped twice, is not promised: that cookie header's value reads on to that quote and takes the header's name, as on main. No more than two JSON layers.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: indentedNoteHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [
      "multi-line credential",
      "credential after a lead",
      "nested key under a key",
      "value on the next line",
      "JSON-escaped note",
      "shell word behind a cookie header",
      "key name in a cookie header's value",
      "header name in a cookie header's value",
      "escaped quotes in a JSON cookie key's value",
      "cookie header behind a key's value",
      "key's value across a line break in or around a cookie header",
      "key's quoted value at a curl argument's quote",
      "curl cookie below a value that reads on past its line",
    ],
    constructed: [
      // Each shell word behind a cookie header's close, before an ordinary line it must not take.
      ...SHELL_WORD_NOTES.map((names, layers) => ({
        name: `shell words behind a cookie header in a note escaped ${layers} times`,
        enters: ["shell word behind a cookie header", ...(layers > 0 ? ["JSON-escaped note"] : [])],
        build: (): NoteHistory => ({
          lines: names.flatMap((name, index): NoteLine[] => [
            { kind: "credential", shape: shapeNamed(name), body: SHELL_BODIES[index], lead: 0 },
            { kind: "ordinary", form: 0 },
          ]),
          layers,
        }),
      })),
      // The escape of the line break between them must not glue the second key to the first value.
      {
        name: "a password of symbols over a key pair in a note escaped once",
        enters: ["JSON-escaped note"],
        build: (generated: NoteHistory): NoteHistory => ({
          ...withLine(
            generated,
            {
              kind: "credential",
              shape: shapeNamed("password pair of symbols"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            {
              kind: "credential",
              shape: shapeNamed("password pair"),
              body: "bcdfghjklmnpqrstvwxyz012",
              lead: 0,
            }
          ),
          layers: 1,
        }),
      },
      // Behind `\t`, the escape of the tab, only the cookie reader sees the header.
      {
        name: "a set-cookie list after a tab in a note escaped once",
        enters: ["JSON-escaped note"],
        build: (generated: NoteHistory): NoteHistory => ({
          ...withLine(generated, {
            kind: "credential",
            shape: shapeNamed("set-cookie list with a bracket in an item"),
            body: "BCDFGHJKLMNPQRSTVWXYZ0123",
            lead: FIRST_INDENT,
          }),
          layers: 1,
        }),
      },
      {
        name: "a password with its value first on the next line",
        enters: ["value on the next line"],
        build: (generated: NoteHistory): NoteHistory => ({
          ...withLine(generated, {
            kind: "credential",
            shape: VALUE_ON_NEXT_LINE,
            body: "BCDFGHJKLMNPQRSTVWXYZ0123",
            lead: 0,
          }),
          layers: 0,
        }),
      },
      {
        name: "a PEM block between ordinary lines",
        enters: ["multi-line credential"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(generated, {
            kind: "credential",
            shape: PEM,
            body: "BCDFGHJKLMNPQRSTVWXYZ0123",
            lead: 0,
          }),
      },
      // Each header whose name another header's value takes, before an ordinary line it must not take.
      {
        name: "cookie headers whose names other cookie values take",
        enters: ["header name in a cookie header's value"],
        build: (): NoteHistory => linesOfShapes(RAW_NAMES_IN_COOKIE_VALUES, 0),
      },
      // A quoted key's value past the escaped quotes inside it: in raw text, and escaped, where the
      // key's own quotes are escaped too.
      ...[0, 1, 2].map((layers) => ({
        name: `a JSON cookie key with escaped quotes in its value, escaped ${layers} times`,
        enters: [
          "escaped quotes in a JSON cookie key's value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes([COOKIE_KEY_WITH_ESCAPES], layers),
      })),
      // The value of a shell argument reads on past a quote of its own, and still takes its word.
      ...[0, 1, 2].map((layers) => ({
        name: `a curl cookie with a quote in its value, escaped ${layers} times`,
        enters: ["shell word behind a cookie header", ...(layers > 0 ? ["JSON-escaped note"] : [])],
        build: (): NoteHistory => linesOfShapes([CURL_COOKIE_WITH_A_QUOTE_IN_ITS_VALUE], layers),
      })),
      // A cookie header that only the key pass's output shows the value of: raw, the line holds a tool
      // result's JSON string, or ends in a pair; escaped, the note holds it. Escaped, its value reads
      // on through the lines below, into the curl cookie's argument, and ends at its close: the
      // word glued behind it goes too.
      ...[0, 1, 2].map((layers) => ({
        name: `cookie headers behind a key's value of punctuation, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          "shell word behind a cookie header",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory =>
          linesOfShapes([...COOKIE_BEHIND_KEYS, CURL_COOKIE_IN_SINGLE_QUOTES_WITH_A_WORD], layers),
      })),
      // A key's quoted value across a line break inside a cookie header's value, raw, in a curl
      // argument and in a single-quoted one, and one that opens at the argument's close: the
      // header's value goes on behind the key's close.
      ...[0, 1, 2].map((layers) => ({
        name: `keys whose quoted values span a line break in cookie headers, escaped ${layers} times`,
        enters: [
          "key's value across a line break in or around a cookie header",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(KEYS_ACROSS_LINE_BREAKS, layers),
      })),
      // The same with keys quoted like the frame around them: the frame's quotes decide whether the
      // header's value goes on behind the key's close, and around a header the key's value ends it.
      ...[0, 1, 2].map((layers) => ({
        name: `keys quoted like their frames whose values span a line break, escaped ${layers} times`,
        enters: [
          "key's value across a line break in or around a cookie header",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(KEYS_QUOTED_LIKE_THEIR_FRAMES, layers),
      })),
      // A key's quoted value at a quote of a curl argument's kind, behind an even and an odd number
      // of them, inside a single-quoted segment, behind a double-quoted one or a backslash in a
      // single-quoted argument, behind a quoted cookie header earlier on the line, or at the close of
      // a segment glued behind the argument's close: the value goes whether the shell glues it to the
      // argument or quotes it as a segment.
      ...KEYS_AT_ARGUMENT_QUOTES.flatMap((group) =>
        [0, 1, 2].map((layers) => ({
          name: `keys at the quotes of curl arguments, ${group.where}, escaped ${layers} times`,
          enters: [
            "key's quoted value at a curl argument's quote",
            ...(layers > 0 ? ["JSON-escaped note"] : []),
          ],
          build: (): NoteHistory => linesOfShapes(group.shapes, layers),
        }))
      ),
      // Such a curl cookie whose single-quoted argument opens right before the header's name, below
      // a value that reads on past its line, where the law does not promise it, and below the same
      // line where its value closes on its line, where it must go.
      ...ABOVE_A_NAME_AT_ARGUMENT_QUOTE.map(({ above, layers, readsOn }) => ({
        name: belowAValue(above, layers),
        enters: [
          "key's quoted value at a curl argument's quote",
          ...(readsOn ? ["curl cookie below a value that reads on past its line"] : []),
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes([above, NAME_AT_ARGUMENT_QUOTE], layers),
      })),
      // A curl cookie behind a key's quoted value that holds a header name, whose value the header
      // inside the key's value hides: the curl cookie's value goes with the word glued to it.
      ...[0, 1, 2].map((layers) => ({
        name: `curl cookies behind keys whose quoted values hold a header name, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(COOKIES_BEHIND_KEYS_HOLDING_NAMES, layers),
      })),
      // Such a curl cookie below a single-quoted one whose key's value closes its argument: the
      // value above reads on over it in the key pass's output (in a note escaped twice, in the note
      // too), and the curl cookie's value goes all the same.
      ...[0, 1, 2].map((layers) => ({
        name: `a curl cookie behind a key's value that holds a header name, below a key that closes its argument, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE, layers),
      })),
      // A key's value of punctuation reads on through the escaped line breaks of a JSON string to a
      // quote inside the next line's cookie header, and takes the name of the key that the header's
      // value holds: the header's value reads through the keys inside it all the same.
      ...[0, 1, 2].map((layers) => ({
        name: `keys over the cookie headers on the lines below them, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          "key's value across a line break in or around a cookie header",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => ({
          lines: [
            COOKIE_BEHIND_KEYS[0],
            KEYS_ACROSS_LINE_BREAKS[1],
            COOKIE_BEHIND_KEYS[0],
            KEYS_QUOTED_LIKE_THEIR_FRAMES[0],
          ].map(
            (name, index): NoteLine => ({
              kind: "credential",
              shape: shapeNamed(name),
              body: SHELL_BODIES[index],
              lead: 0,
            })
          ),
          layers,
        }),
      })),
      {
        name: "a key pair whose name a cookie header's value takes",
        enters: ["key name in a cookie header's value"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(generated, {
            kind: "credential",
            shape: KEY_IN_COOKIE_VALUE,
            body: "BCDFGHJKLMNPQRSTVWXYZ0123",
            lead: 0,
          }),
      },
      {
        name: "a key pair after a list marker",
        enters: ["credential after a lead"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(generated, {
            kind: "credential",
            shape: shapeNamed("password pair"),
            body: "bcdfghjklmnpqrstvwxyz012",
            lead: 1,
          }),
      },
      {
        name: "a quoted pair and a cookie in a note escaped twice",
        enters: ["JSON-escaped note"],
        build: (generated: NoteHistory): NoteHistory => ({
          ...withLine(
            generated,
            {
              kind: "credential",
              shape: shapeNamed("quoted credential pair"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            {
              kind: "credential",
              shape: shapeNamed("json cookie key"),
              body: "bcdfghjklmnpqrstvwxyz012",
              lead: 0,
            }
          ),
          layers: MAX_LAYERS,
        }),
      },
      {
        name: "a key pair indented under a key at the end of a line",
        enters: ["nested key under a key"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(
            generated,
            { kind: "ordinary", form: formOf("key at line end") },
            {
              kind: "credential",
              shape: API_KEY_PAIR,
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: INDENT,
            }
          ),
      },
    ],
  },
  resolve: resolveNote,
  reached: (plan) => [
    ...(plan.lines.some(
      (line, index) =>
        line.kind === "credential" &&
        LEADS.indexOf(line.lead) >= FIRST_INDENT &&
        endsInAKey(plan.lines[index - 1])
    )
      ? ["nested key under a key"]
      : []),
    ...(plan.layers > 0 ? ["JSON-escaped note"] : []),
    ...(plan.layers === 0 &&
    plan.lines.some((line) => line.kind === "credential" && line.shape === VALUE_ON_NEXT_LINE)
      ? ["value on the next line"]
      : []),
    ...(plan.lines.some((line) => line.kind === "credential" && line.shape === PEM)
      ? ["multi-line credential"]
      : []),
    ...(plan.lines.some((line) => line.kind === "credential" && line.lead !== "")
      ? ["credential after a lead"]
      : []),
    ...(plan.lines.some((line) => line.kind === "credential" && SHELL_WORD_SHAPES.has(line.shape))
      ? ["shell word behind a cookie header"]
      : []),
    ...(plan.lines.some((line) => line.kind === "credential" && line.shape === KEY_IN_COOKIE_VALUE)
      ? ["key name in a cookie header's value"]
      : []),
    ...(holdsNameInCookieValue(plan) ? ["header name in a cookie header's value"] : []),
    ...(plan.lines.some(
      (line) => line.kind === "credential" && line.shape === COOKIE_KEY_WITH_ESCAPES_SHAPE
    )
      ? ["escaped quotes in a JSON cookie key's value"]
      : []),
    ...(plan.lines.some((line) => line.kind === "credential" && BEHIND_A_KEY.has(line.shape))
      ? ["cookie header behind a key's value"]
      : []),
    ...(plan.lines.some(
      (line) => line.kind === "credential" && KEY_ACROSS_LINE_BREAK.has(line.shape)
    )
      ? ["key's value across a line break in or around a cookie header"]
      : []),
    ...(plan.lines.some(
      (line) => line.kind === "credential" && KEY_AT_ARGUMENT_QUOTE.has(line.shape)
    )
      ? ["key's quoted value at a curl argument's quote"]
      : []),
    ...(unpromisedSecrets(plan.lines, plan.layers).length > 0
      ? ["curl cookie below a value that reads on past its line"]
      : []),
  ],
  // The model: the secrets the note's credentials carry, but those the law's limit does not promise.
  model: (plan) => {
    const unpromised = new Set(unpromisedSecrets(plan.lines, plan.layers));
    return plan.lines.flatMap((line) =>
      line.kind === "credential" && !unpromised.has(line.secret) ? [line.secret] : []
    );
  },
  driver: driveNote,
  check: (plan, observations, secrets) => {
    const result = returnedOrThrew<string>(observations, "redactSecretLike", "secrets go");
    if ("verdict" in result) return result.verdict;
    // An unpromised secret that stays is not read as a run of a promised one: bodies can share runs.
    const shown = unpromisedSecrets(plan.lines, plan.layers).reduce(
      (text, secret) => text.split(secret).join(" "),
      result.value
    );
    const run = leakedRun(shown, secrets);
    return run === undefined
      ? pass
      : violation(
          "redactSecretLike",
          `the redacted note shows ${JSON.stringify(run)} of a secret`,
          "secrets go"
        );
  },
  calibrations: [
    {
      name: "the note comes back unredacted",
      law: "secrets go",
      history: { constructed: "a key pair after a list marker" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({ ...observation, value: { returned: plan.text } })),
    },
    // d707e1665's output: it kept the word a shell would keep behind the key's quoted value.
    {
      name: "a word behind a key's quoted value at a curl argument's quote stays",
      law: "secrets go",
      history: {
        constructed: `keys at the quotes of curl arguments, ${BEHIND_A_QUOTED_HEADER}, escaped 0 times`,
      },
      corrupt: (trace, plan) =>
        trace.map((observation) => {
          const outcome = observation.value as Outcome<string>;
          const [secret] = plan.lines.flatMap((line) =>
            line.kind === "credential" ? [line.secret] : []
          );
          if (!("returned" in outcome)) return observation;
          return {
            ...observation,
            value: {
              returned: outcome.returned.replace(REDACTED_MARK, `${REDACTED_MARK} ${secret}`),
            },
          };
        }),
    },
    // A check that waives the curl cookie whose single-quoted argument opens right before the
    // header's name where no value above it reads on past its line: alone, and below the same lines
    // where their values close on their lines.
    ...[
      `keys at the quotes of curl arguments, ${AT_A_GLUED_SEGMENT_CLOSE}, escaped 2 times`,
      ...ABOVE_A_NAME_AT_ARGUMENT_QUOTE.filter((pair) => !pair.readsOn).map((pair) =>
        belowAValue(pair.above, pair.layers)
      ),
    ].map((constructed) => ({
      name: `the curl cookie's value stays in "${constructed}"`,
      law: "secrets go",
      history: { constructed },
      corrupt: showNameAtArgumentQuoteSecret,
    })),
  ],
});

oracleProperty({
  id: "memory-redaction-ordinary-text-stays",
  owns: ["src/node/services/memorySecretRedaction.ts#redactSecretLike"],
  law: {
    statement:
      "For every note, each ordinary line comes back from redactSecretLike unchanged and in order, so a note without a credential comes back as it is; in a JSON-escaped note (JSON.stringify of it, once or twice), each line comes back as the escaping wrote it. Ordinary lines include a key name whose value is left out: at the end of a raw note, closed by the quote it sits in (`\"API_KEY=\"`), or followed only by punctuation (`` ` ``, `**`, `~~`, `>`). They include a provider key, `Bearer`, a JWT or a cookie header with a letter, a digit or `_` glued right before it, and a JWT or a cookie header after `-` (`X-Cookie:`). On a credential's line, the text before the credential comes back, and so does what its shape keeps around the value: the scheme and the host around `user:pass@`, a signed URL up to its signature, a cookie header's name, and the text after the quote, JSON string or JSON array that closes a cookie value (for a header in a shell argument, after the shell word that the quote and what is glued behind it make, unless that glued text holds no letter or digit, and a quoted segment in it that does not close ends at its line's end; a key's quoted value that opens at a quote of the argument's kind takes the value on behind it to the argument's next close, or to its line's end where no such quote follows, whichever quotes a shell would pair before it (in `curl -H \"Cookie: a\"password=\"\\n<value>\" -o out.txt`, ` -o out.txt` is the value's); a header string in JSON or a list, whose quote opens after `[`, `{`, `,`, `:` or `=`, ends at its quote, so the next item stays). Where the value was stands one marker, with at most the credential's own text before and after its secret around it, so no other text shows there.",
    authority: `${DECISION} memorySecretRedaction.ts: GAP_MAX is "the widest gap of spaces around the separator"; a tail "counts only when a letter or a digit of any script" stands outside its markers; the userinfo pattern ("only the userinfo goes, so the host stays readable"), the signed-URL pattern ("Only the value goes"), and the cookie header ("the header name stays", its value ends "at the quote that closes it", "\`getCookie:\` and \`X-Cookie:\` are not headers"). memoryService.ts assertNoNewSecret's refusal: "say what the credential is for and where it lives, and leave the value out". The glued shapes and the kept text: decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05, Option B on PR 8228: a shell argument's value runs to the end of its shell word.${READ_ON_DECISION}${PAST_ITS_LINE_AUTHORITY}${JSON_AUTHORITY}${ESCAPED_AS_RAW_DECISION}`,
    limits:
      "The text that a shell would keep as words of their own behind a key's quoted value at a curl argument's quote is not promised: the value takes it. In a JSON-escaped note, a cookie value in a single-quoted shell argument that no `'` closes on its line can read on past the line, and the text behind it there is not promised: JSON.stringify escapes `\"` and never `'`, so the argument's quote does not tell how deep the string around it is, and read at the quote's depth the string's closing quote is text and a line break escaped twice is an escaped backslash and an `n`. Escaped once, the value on the note's last line takes the string's closing quote; escaped twice, it reads on through the lines below it, as main's reader does. One word right after `name:` on its line is a value, so such a line is not ordinary, and so is the first word of the line under a key that ends its line, in raw text and in a JSON-escaped note, which reads as its raw text: there the histories write such a key only as a note's last line. In a JSON-escaped note the quote that closes the note's string is read as a value's opening quote, so there such a key ends no line of a note, and only the last line of a file, which ends in a line break. No ordinary line starts with a blank: a key's value may continue on an indented next line. A cookie header with no value (`Set-Cookie:` alone on its line) is redacted, and both guards count it, as main's do: the guard refuses at least what main's regex passes refuse (memorySecretRedaction.test.ts, addsSecretLike), and a false refusal of a line with no secret is the safe side. No more than two JSON layers. In a JSON-escaped note that holds a credential only its decoded reading shows (a `Bearer` token after a vertical tab, which JSON.stringify writes as `\\u000b`), the text behind a curl cookie whose value's marker takes its argument's closing quote (a word glued behind the quote) is not promised: redaction reads its output again (#8126), where the argument no longer closes, and the value reads on, as main's reading of that output does.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: noteHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [
      "quoted empty key",
      "key at line end",
      "punctuation value",
      "glued credential",
      "credential beside ordinary text",
      "text kept around a value",
      "JSON-escaped note",
      "header name in a cookie header's value",
      "cookie header behind a key's value",
      "key's value across a line break in or around a cookie header",
      "key's quoted value at a curl argument's quote",
    ],
    constructed: [
      {
        name: "a quoted empty key before more lines",
        enters: ["quoted empty key"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(
            generated,
            { kind: "ordinary", form: formOf("quoted empty key") },
            { kind: "ordinary", form: 0 }
          ),
      },
      {
        name: "a key at the end of a raw note",
        enters: ["key at line end"],
        // Raw: below a key that ends its line the next line's first word is its value, in a raw
        // note and in a JSON-escaped one, and an escaped note's closing quote opens a value.
        build: (generated: NoteHistory): NoteHistory => ({
          lines: [
            ...generated.lines.slice(0, MAX_LINES - 1),
            { kind: "ordinary", form: formOf("key at line end") },
          ],
          layers: 0,
        }),
      },
      {
        name: "a key closed by Markdown punctuation",
        enters: ["punctuation value"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(generated, { kind: "ordinary", form: formOf("punctuation value") }),
      },
      {
        name: "a quoted empty key and a curl cookie in a note escaped once",
        enters: ["JSON-escaped note"],
        build: (generated: NoteHistory): NoteHistory => ({
          ...withLine(
            generated,
            { kind: "ordinary", form: formOf("quoted empty key") },
            {
              kind: "credential",
              shape: shapeNamed("curl cookie"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            { kind: "ordinary", form: formOf("punctuation value") }
          ),
          layers: 1,
        }),
      },
      // Last in the note, the value's line ends at the close of a string around its frame.
      {
        name: "a curl cookie before a command at the end of a note escaped twice",
        enters: ["JSON-escaped note"],
        build: (generated: NoteHistory): NoteHistory => ({
          lines: [
            ...generated.lines.slice(0, MAX_LINES - 1),
            {
              kind: "credential",
              shape: shapeNamed("curl cookie before a command"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
          ],
          layers: MAX_LAYERS,
        }),
      },
      {
        name: "a cookie header and a JWT glued to a word",
        enters: ["glued credential"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(
            generated,
            { kind: "glued", glued: GLUED.length - 2, body: "AEIOUaeiouAEIOUaeiouAEIOU", glue: 3 },
            { kind: "glued", glued: GLUED.length - 3, body: "aeiouAEIOUaeiouAEIOUaeiou", glue: 1 }
          ),
      },
      {
        name: "a curl cookie and a URL with userinfo",
        enters: ["text kept around a value"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(
            generated,
            {
              kind: "credential",
              shape: shapeNamed("curl cookie"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            {
              kind: "credential",
              shape: shapeNamed("url userinfo"),
              body: "bcdfghjklmnpqrstvwxyz012",
              lead: 2,
            }
          ),
      },
      // A header name inside a cookie value: in raw text its value takes only the rest of its line,
      // and behind a frame's quote or as a quoted key it takes nothing past the value's close.
      {
        name: "cookie headers whose names other cookie values take, before more lines",
        enters: ["header name in a cookie header's value"],
        build: (): NoteHistory => linesOfShapes(RAW_NAMES_IN_COOKIE_VALUES, 0),
      },
      ...[0, 1, 2].map((layers) => ({
        name: `header names inside cookie values that keep the text after them, escaped ${layers} times`,
        enters: [
          "header name in a cookie header's value",
          "text kept around a value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(FRAMED_NAMES_IN_COOKIE_VALUES, layers),
      })),
      // Two values on a raw line, the key's and the header's: the header's value ends at the end of
      // its line, also where the line's last pair ends it, and the next line stays.
      {
        name: "cookie headers behind a key's value of punctuation, before more lines",
        enters: ["cookie header behind a key's value"],
        build: (): NoteHistory => linesOfShapes(COOKIE_BEHIND_KEYS, 0),
      },
      // A key's quoted value across a line break inside a cookie header's value: the header's value
      // ends with the line the key's value ends on, the text a curl argument keeps behind its close
      // stays, and so does the next line.
      ...[0, 1, 2].map((layers) => ({
        name: `keys whose quoted values span a line break in cookie headers, before more lines, escaped ${layers} times`,
        enters: [
          "key's value across a line break in or around a cookie header",
          "text kept around a value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(KEYS_ACROSS_LINE_BREAKS, layers),
      })),
      // The same with keys quoted like the frame around them: the text behind the argument's close
      // stays, around a header so does the text behind the key's close, and so does the next line.
      ...[0, 1, 2].map((layers) => ({
        name: `keys quoted like their frames whose values span a line break, before more lines, escaped ${layers} times`,
        enters: [
          "key's value across a line break in or around a cookie header",
          "text kept around a value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(KEYS_QUOTED_LIKE_THEIR_FRAMES, layers),
      })),
      // A key's quoted value at a quote of a curl argument's kind: the header's value reads on
      // behind it to the argument's next close, whichever quotes a shell would pair before it, and
      // the text behind that close stays, and so does the next line. Where no quote like the
      // argument's follows, the value reads on to the end of its line (in a single-quoted argument
      // of a note escaped twice, through the lines below it).
      ...KEYS_AT_ARGUMENT_QUOTES.flatMap((group) =>
        [0, 1, 2].map((layers) => ({
          name: `keys at the quotes of curl arguments, ${group.where}, before more lines, escaped ${layers} times`,
          enters: [
            "key's quoted value at a curl argument's quote",
            ...(group.shapes.map(shapeNamed).some(keepsTextAfter)
              ? ["text kept around a value"]
              : []),
            ...(layers > 0 ? ["JSON-escaped note"] : []),
          ],
          build: (): NoteHistory => linesOfShapes(group.shapes, layers),
        }))
      ),
      // The same curl cookies: the text behind the blank after the glued word stays, and so does the
      // next line.
      ...[0, 1, 2].map((layers) => ({
        name: `curl cookies behind keys whose quoted values hold a header name, before more lines, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          "text kept around a value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(COOKIES_BEHIND_KEYS_HOLDING_NAMES, layers),
      })),
      // The same below a key that closes its argument: the text behind the curl cookie's word stays,
      // and so does the next line. In a note escaped twice the single-quoted line's value reads on
      // through the lines below it, and nothing behind it is promised.
      ...[0, 1, 2].map((layers) => ({
        name: `a curl cookie behind a key's value that holds a header name, below a key that closes its argument, before more lines, escaped ${layers} times`,
        enters: [
          "cookie header behind a key's value",
          "text kept around a value",
          ...(layers > 0 ? ["JSON-escaped note"] : []),
        ],
        build: (): NoteHistory => linesOfShapes(HIDDEN_HEADER_BELOW_A_TAKEN_CLOSE, layers),
      })),
      {
        name: "a credential between ordinary lines",
        enters: ["credential beside ordinary text"],
        build: (generated: NoteHistory): NoteHistory =>
          withLine(
            generated,
            { kind: "ordinary", form: 1 },
            { kind: "credential", shape: 0, body: "BCDFGHJKLMNPQRSTVWXYZ0123", lead: 0 },
            { kind: "ordinary", form: 3 }
          ),
      },
      // A JSON cookie key on the last line of a note escaped twice: its value's closing quote sits
      // behind three backslashes, and the closes of the two strings around it follow at once
      // (memorySecretRedaction.ts, followsClose). The quote and both closes stay. Only generated
      // bases reached this close before, and they change with the shapes (the gap check of #8756).
      {
        name: "a JSON cookie key at the end of a note escaped twice",
        enters: ["JSON-escaped note"],
        build: (): NoteHistory => ({
          lines: [
            {
              kind: "credential",
              shape: shapeNamed("json cookie key at the end of its line"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
          ],
          layers: 2,
        }),
      },
    ],
  },
  resolve: resolveOrdinaryNote,
  reached: (plan) => {
    const tags = new Set(
      plan.lines.flatMap((line) => (line.kind === "ordinary" ? [line.tag] : []))
    );
    const states: string[] = [];
    for (const tag of [
      "quoted empty key",
      "key at line end",
      "punctuation value",
      "glued credential",
    ] as const)
      if (tags.has(tag)) states.push(tag);
    if (tags.size > 0 && plan.lines.some((line) => line.kind === "credential"))
      states.push("credential beside ordinary text");
    if (plan.lines.some((line) => line.kind === "credential" && keepsTextAfter(line.shape)))
      states.push("text kept around a value");
    if (plan.layers > 0) states.push("JSON-escaped note");
    if (holdsNameInCookieValue(plan)) states.push("header name in a cookie header's value");
    if (plan.lines.some((line) => line.kind === "credential" && BEHIND_A_KEY.has(line.shape)))
      states.push("cookie header behind a key's value");
    if (
      plan.lines.some((line) => line.kind === "credential" && KEY_ACROSS_LINE_BREAK.has(line.shape))
    )
      states.push("key's value across a line break in or around a cookie header");
    if (
      plan.lines.some((line) => line.kind === "credential" && KEY_AT_ARGUMENT_QUOTE.has(line.shape))
    )
      states.push("key's quoted value at a curl argument's quote");
    return states;
  },
  // The model: the ordinary lines in order, and where a credential's value stood one marker with
  // at most the credential's own text around it.
  model: (plan) => ({
    shape: shapeOfRedacted(plan.lines, plan.layers).source,
    unchanged: plan.lines.every((line) => line.kind === "ordinary") ? plan.text : null,
  }),
  driver: driveNote,
  check: (plan, observations, expected) => {
    const result = returnedOrThrew<string>(observations, "redactSecretLike", "ordinary text stays");
    if ("verdict" in result) return result.verdict;
    if (expected.unchanged !== null)
      return (
        differs("redactSecretLike", "ordinary text stays", result.value, expected.unchanged) ?? pass
      );
    return new RegExp(expected.shape).test(result.value)
      ? pass
      : violation(
          "redactSecretLike",
          "an ordinary line did not come back as it was",
          "ordinary text stays",
          {
            actual: result.value,
            expected: plan.lines
              .map((line) => (line.kind === "ordinary" ? line.text : "<credential>"))
              .join("\n"),
          }
        );
  },
  calibrations: [
    {
      name: "an ordinary line is redacted",
      law: "ordinary text stays",
      history: { constructed: "a credential between ordinary lines" },
      corrupt: (trace) =>
        trace.map((observation) => ({
          ...observation,
          value: { returned: "[redacted]\n[redacted]\n[redacted]" },
        })),
    },
    {
      name: "a glued credential is redacted",
      law: "ordinary text stays",
      history: { constructed: "a cookie header and a JWT glued to a word" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({
          ...observation,
          value: { returned: [REDACTED_MARK, ...plan.text.split("\n").slice(1)].join("\n") },
        })),
    },
    {
      name: "the text kept around a value goes with it",
      law: "ordinary text stays",
      history: { constructed: "a curl cookie and a URL with userinfo" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({
          ...observation,
          value: {
            returned: plan.lines
              .map((line) => (line.kind === "ordinary" ? line.text : REDACTED_MARK))
              .join("\n"),
          },
        })),
    },
    {
      name: "an ordinary line shows again where a value was",
      law: "ordinary text stays",
      history: { constructed: "a credential between ordinary lines" },
      corrupt: (trace) =>
        trace.map((observation) => {
          const outcome = observation.value as Outcome<string>;
          if (!("returned" in outcome)) return observation;
          const copy = `${REDACTED_MARK}\n${ORDINARY[0].text}`;
          return {
            ...observation,
            value: { returned: outcome.returned.replace(REDACTED_MARK, copy) },
          };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// The write guards: "guards agree".
// ---------------------------------------------------------------------------------------------

type EditOp =
  | { op: "keep"; at: number }
  | { op: "add"; line: NoteLine }
  // Renames the key of the pair at `at` to RENAMED_KEYS[key]; any other line is kept as it is.
  | { op: "rename"; at: number; key: number };

// The keys of the unquoted pairs, which write a value the same way behind each, so a rename keeps
// the value as written. A pair of symbols renders as a password pair, so it is renamed too.
const RENAMED_KEYS = [
  "password pair",
  "api key pair",
  "db password pair",
  "client secret pair",
].map(shapeNamed);
const RENAMES_FROM = new Set([...RENAMED_KEYS, shapeNamed("password pair of symbols")]);

/** The line with its pair's key renamed to `shape`'s, its lead and secret kept. */
function renamed(line: PlanLine, shape: number): PlanLine {
  if (line.kind !== "credential" || !RENAMES_FROM.has(line.shape)) return line;
  return { ...line, shape, text: line.lead + SHAPES[shape].render(line.secret) };
}
interface EditHistory {
  previous: NoteLine[];
  edit: EditOp[];
  layers: number;
}
interface EditPlan {
  previous: PlanLine[];
  updated: PlanLine[];
  layers: number;
  previousText: string;
  updatedText: string;
}

const editOp: fc.Arbitrary<EditOp> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ op: fc.constant("keep" as const), at: fc.nat({ max: MAX_LINES - 1 }) }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("add" as const), line: noteLine }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("rename" as const),
      at: fc.nat({ max: MAX_LINES - 1 }),
      key: fc.nat({ max: RENAMED_KEYS.length - 1 }),
    }),
  }
);
const editHistory: fc.Arbitrary<EditHistory> = fc.record({
  previous: noteLines,
  edit: fc.array(editOp, { maxLength: MAX_LINES + 2 }),
  layers: layersArb,
});

function resolveEdit(history: EditHistory): EditPlan {
  const previous = history.previous.map(planLine);
  // A kept line is the previous line itself, so a kept credential keeps its secret, and so does a
  // renamed one; an added line gets an index past every previous one, so its secret is new.
  const updated = history.edit.map((op, index) => {
    if (op.op === "add") return planLine(op.line, MAX_LINES + index);
    const line = previous[op.at % previous.length];
    return op.op === "rename" ? renamed(line, RENAMED_KEYS[op.key]) : line;
  });
  // Both are files: each line ends in a line break.
  const file = (lines: PlanLine[]) =>
    encoded(lines.length === 0 ? "" : `${textOf(lines)}\n`, history.layers);
  const [before, after] = [
    fitOrdinaryNote(previous, history.layers, true, "witnesses as raw"),
    fitOrdinaryNote(updated, history.layers, true, "witnesses as raw"),
  ];
  return {
    previous: before,
    updated: after,
    layers: history.layers,
    previousText: file(before),
    updatedText: file(after),
  };
}

/**
 * What addsSecretLike owes: true when updated holds something to refuse more often than previous
 * (`added`) or holds a line main's guard refuses where previous holds none, false when neither
 * holds such a line and nothing is added, and nothing promised otherwise: main's key read of such a
 * line's quoted value runs to the next quote in the text, so what it takes out depends on the
 * lines after it.
 */
function addsOwed(
  added: boolean,
  previousRefused: boolean,
  updatedRefused: boolean
): boolean | null {
  if (added || (updatedRefused && !previousRefused)) return true;
  return previousRefused || updatedRefused ? null : false;
}

const refusedIn = (lines: readonly PlanLine[]): boolean =>
  lines.some((line) => line.kind === "ordinary" && MAIN_REFUSES.has(line.tag));

/** How often each secret occurs among the lines. */
function secretCounts(lines: readonly PlanLine[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines)
    if (line.kind === "credential") counts.set(line.secret, (counts.get(line.secret) ?? 0) + 1);
  return counts;
}

oracleProperty({
  id: "memory-redaction-guards-agree",
  owns: [
    "src/node/services/memorySecretRedaction.ts#containsSecretLike",
    "src/node/services/memorySecretRedaction.ts#addsSecretLike",
  ],
  law: {
    statement:
      'For every note, also JSON-escaped once or twice, containsSecretLike is true exactly when the note holds a credential or a line that main\'s guard refuses (a key whose value is left out behind its own quote, `Set "API_KEY=" before deploy.`, or behind Markdown or a placeholder, `**Token:** rotate monthly.`). For every edit that keeps, moves, copies or deletes lines, renames the key of a `name=value` or `name: value` pair and keeps its value as written (`password=hunter2` to `API_KEY: hunter2`, the same credential), and adds ordinary lines or credentials, addsSecretLike(previous, updated) is true when updated holds some credential more often than previous does or holds such a line where previous holds none, and false when neither holds such a line and no credential is more often.',
    authority:
      'memorySecretRedaction.ts addsSecretLike\'s JSDoc (the values redaction takes out of updated are "not all among (as a multiset) those it takes out of previous"); memoryService.ts assertNoNewSecret (a file "stays editable where an edit adds none ... not a reason to freeze the file"); memorySecretRedaction.test.ts "passes edits that keep, move or remove the credentials a file held" and "flags a second copy of a credential the file held once", and "passes a secret key renamed that keeps its value". Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04: a pair whose key is renamed and whose value stays as written adds no secret. ' +
      DECISION +
      MAIN_GUARD_DECISION +
      PAST_ITS_LINE_AUTHORITY +
      JSON_AUTHORITY +
      ESCAPED_AS_RAW_DECISION,
    limits:
      "No edit inside a line (the accepted false refusal of an edit inside a matched value), and no rename that changes how the value is written: quoting it or moving it into a cookie header changes the value the passes take out, and is refused. Both files have the same JSON layers, at most two. Where a file holds a line that main's guard refuses, addsSecretLike is promised only to refuse an added credential: main's key read of that line runs to the next quote in the text, so an edit after it can read as a new value and be refused, as on main. The same holds where a JSON-escaped file holds a value in a single-quoted shell argument that no `'` closes on its line: escaped once, on the file's last line it takes the string's closing quote, and escaped twice it reads on through the lines below it (\"ordinary text stays\" states why), so an edit below it can read as a new value and be refused, as on main.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: editHistory,
    // The gap check's spin cut scales with the file's heaviest test, and a cut past the heap shows a
    // spinning copy as a setup error: tests of 50 histories, as many fixed histories in all.
    runs: 50,
    fixedSeeds: [1, 2],
    states: [
      "edit below a quoted empty key",
      "credential copied",
      "credential added",
      "credential deleted",
      "key renamed",
      "JSON-escaped file",
    ],
    constructed: [
      // A JSON-escaped file reads as its raw text, so only the decoded reading takes the value
      // under its key: the guard counts what the decoded readings take.
      ...[1, MAX_LAYERS].map((layers) => ({
        name: `a value under its key added to a file escaped ${layers} times`,
        enters: ["JSON-escaped file", "credential added"],
        build: (): EditHistory => ({
          layers,
          previous: [{ kind: "ordinary", form: 0 }],
          edit: [
            { op: "keep", at: 0 },
            {
              op: "add",
              line: {
                kind: "credential",
                shape: shapeNamed("password with its value on the next line"),
                body: "BCDFGHJKLMNPQRSTVWXYZ0123",
                lead: 0,
              },
            },
          ],
        }),
      })),
      {
        name: "an ordinary line added below a quoted empty key",
        enters: ["edit below a quoted empty key"],
        build: (generated: EditHistory): EditHistory => ({
          layers: generated.layers,
          previous: [
            { kind: "ordinary", form: formOf("quoted empty key") },
            { kind: "ordinary", form: 0 },
          ],
          edit: [
            { op: "keep", at: 0 },
            { op: "keep", at: 1 },
            { op: "add", line: { kind: "ordinary", form: 2 } },
          ],
        }),
      },
      {
        name: "a credential copied",
        enters: ["credential copied"],
        build: (generated: EditHistory): EditHistory => ({
          layers: generated.layers,
          previous: [
            { kind: "credential" as const, shape: 0, body: "BCDFGHJKLMNPQRSTVWXYZ0123", lead: 0 },
            ...generated.previous,
          ].slice(0, MAX_LINES),
          edit: [
            { op: "keep", at: 0 },
            { op: "keep", at: 0 },
          ],
        }),
      },
      {
        name: "a cookie copied in a file escaped twice",
        enters: ["JSON-escaped file", "credential copied"],
        build: (generated: EditHistory): EditHistory => ({
          layers: MAX_LAYERS,
          previous: [
            {
              kind: "credential" as const,
              shape: shapeNamed("json cookie key"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            ...generated.previous,
          ].slice(0, MAX_LINES),
          edit: [
            { op: "keep", at: 1 },
            { op: "keep", at: 0 },
            { op: "keep", at: 0 },
          ],
        }),
      },
      {
        name: "a credential added to a file",
        enters: ["credential added"],
        build: (generated: EditHistory): EditHistory => ({
          layers: generated.layers,
          previous: generated.previous,
          edit: [
            ...generated.previous.map((_, at) => ({ op: "keep" as const, at })),
            {
              op: "add" as const,
              line: {
                kind: "credential" as const,
                shape: shapeNamed("password pair"),
                body: "bcdfghjklmnpqrstvwxyz012",
                lead: 0,
              },
            },
          ].slice(-(MAX_LINES + 2)),
        }),
      },
      {
        // A pair renamed to another key, and a pair of symbols renamed too: the values stay, so
        // the edit adds no credential.
        name: "a pair's key renamed, its value kept",
        enters: ["key renamed"],
        build: (generated: EditHistory): EditHistory => ({
          layers: generated.layers,
          previous: [
            {
              kind: "credential" as const,
              shape: RENAMED_KEYS[0],
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            {
              kind: "credential" as const,
              shape: shapeNamed("password pair of symbols"),
              body: "bcdfghjklmnpqrstvwxyz0123",
              lead: 1,
            },
            { kind: "ordinary", form: 0 },
          ],
          edit: [
            { op: "rename", at: 0, key: 1 },
            { op: "keep", at: 2 },
            { op: "rename", at: 1, key: RENAMED_KEYS.length - 1 },
          ],
        }),
      },
      {
        name: "a credential deleted from a file",
        enters: ["credential deleted"],
        build: (generated: EditHistory): EditHistory => ({
          layers: generated.layers,
          previous: [
            { kind: "credential" as const, shape: PEM, body: "BCDFGHJKLMNPQRSTVWXYZ0123", lead: 0 },
            ...generated.previous,
          ].slice(0, MAX_LINES),
          edit: generated.previous
            .slice(0, MAX_LINES - 1)
            .map((_, index) => ({ op: "keep" as const, at: index + 1 })),
        }),
      },
    ],
  },
  resolve: resolveEdit,
  reached: (plan) => {
    const before = secretCounts(plan.previous);
    const after = secretCounts(plan.updated);
    const states: string[] = [];
    const editedBelowQuote =
      plan.previous.some((line) => line.kind === "ordinary" && line.tag === "quoted empty key") &&
      plan.updatedText !== plan.previousText;
    if (editedBelowQuote) states.push("edit below a quoted empty key");
    if ([...after].some(([secret, count]) => count > 1 && (before.get(secret) ?? 0) > 0))
      states.push("credential copied");
    if ([...after.keys()].some((secret) => !before.has(secret))) states.push("credential added");
    if ([...before.keys()].some((secret) => !after.has(secret))) states.push("credential deleted");
    const shapeOf = new Map(
      plan.previous.flatMap((line) =>
        line.kind === "credential" ? [[line.secret, line.shape]] : []
      )
    );
    const renamedKey = plan.updated.some(
      (line) =>
        line.kind === "credential" &&
        shapeOf.has(line.secret) &&
        shapeOf.get(line.secret) !== line.shape
    );
    if (renamedKey) states.push("key renamed");
    if (plan.layers > 0) states.push("JSON-escaped file");
    return states;
  },
  // The model: whether each note holds a credential, and whether some secret occurs more often
  // after the edit than before it.
  model: (plan) => {
    const before = secretCounts(plan.previous);
    const after = secretCounts(plan.updated);
    const [previousRefused, updatedRefused] = [refusedIn(plan.previous), refusedIn(plan.updated)];
    const added = [...after].some(([secret, count]) => count > (before.get(secret) ?? 0));
    // A value that reads on past its line changes with the lines below it, so an edit there can
    // read as a new value: only an added credential must be refused.
    const readsOn = [plan.previous, plan.updated].some(
      (lines) => readsPastItsLine(lines, plan.layers) !== -1
    );
    return {
      previousHolds: before.size > 0 || previousRefused,
      updatedHolds: after.size > 0 || updatedRefused,
      adds: readsOn && !added ? null : addsOwed(added, previousRefused, updatedRefused),
    };
  },
  driver: (plan, observe) => {
    observe(
      "containsSecretLike(previous)",
      attempt(() => containsSecretLike(plan.previousText))
    );
    observe(
      "containsSecretLike(updated)",
      attempt(() => containsSecretLike(plan.updatedText))
    );
    observe(
      "addsSecretLike",
      attempt(() => addsSecretLike(plan.previousText, plan.updatedText))
    );
  },
  check: (_plan, observations, expected) => {
    const law = "guards agree";
    const checks: [string, boolean | null][] = [
      ["containsSecretLike(previous)", expected.previousHolds],
      ["containsSecretLike(updated)", expected.updatedHolds],
      ["addsSecretLike", expected.adds],
    ];
    for (const [checkpoint, owed] of checks) {
      const result = returnedOrThrew<boolean>(observations, checkpoint, law);
      if ("verdict" in result) return result.verdict;
      if (owed === null) continue;
      const verdict = differs(checkpoint, law, result.value, owed);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a renamed key is refused",
      law: "guards agree",
      history: { constructed: "a pair's key renamed, its value kept" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike"
            ? { ...observation, value: { returned: true } }
            : observation
        ),
    },
    {
      name: "a line main's guard refuses is let through",
      law: "guards agree",
      history: { constructed: "an ordinary line added below a quoted empty key" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "containsSecretLike(previous)"
            ? { ...observation, value: { returned: false } }
            : observation
        ),
    },
    {
      name: "a copied credential is let through",
      law: "guards agree",
      history: { constructed: "a credential copied" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike"
            ? { ...observation, value: { returned: false } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Markers in notes: "a quoted marker is no credential".
// ---------------------------------------------------------------------------------------------

// Lines that quote the marker where a credential's value stood, as a note that copies redacted
// text writes them. `after` follows the marker: punctuation, or a tail of letters and digits.
// `punctuation` says whether punctuation may follow the marker inside the value: a cookie
// header's value runs to the end of its frame, so anything after its marker is more value.
// `quoted` says whether the line is generated with the marker alone, and `tail` whether the source
// reads a tail behind the marker (the key pair and the signed URL, `markerTails`, and the cookie
// header, whose reader takes the value out). A signed URL's marker alone comes back from
// redaction, and the guards refuse it as on main (`refused`, the law's limits).
const MARKED: readonly {
  render: (after: string) => string;
  punctuation: boolean;
  quoted: boolean;
  tail: boolean;
  // Main's guard refuses the line, so the guards do (MAIN_GUARD_DECISION), and redaction still
  // returns it as it is: a signed URL's marker, and a marker that main's key or Bearer read takes as
  // a value (a quoted marker after a key, `Bearer [redacted]` after a key).
  refused?: true;
  // A cookie header's marker, which the cookie pattern takes out as the header's value and writes
  // back: the guards count it as main's do, as one copy of the marker, the same in every header.
  cookie?: true;
  symbolTail?: true;
}[] = [
  { render: (a) => `password=${REDACTED_MARK}${a}`, punctuation: true, quoted: true, tail: true },
  { render: (a) => `API_KEY: ${REDACTED_MARK}${a}`, punctuation: true, quoted: true, tail: true },
  {
    render: (a) => `Authorization: Bearer ${REDACTED_MARK}${a}`,
    punctuation: true,
    quoted: true,
    tail: true,
    refused: true,
  },
  {
    render: (a) => `Use \`DB_PASSWORD=${REDACTED_MARK}${a}\` in CI.`,
    punctuation: true,
    quoted: true,
    tail: true,
  },
  {
    render: (a) => `https://acct.blob.test/f.txt?sv=1&sig=${REDACTED_MARK}${a}`,
    punctuation: true,
    quoted: true,
    tail: true,
    refused: true,
  },
  {
    render: (a) => `Cookie: ${REDACTED_MARK}${a}`,
    punctuation: false,
    quoted: true,
    tail: true,
    cookie: true,
  },
  {
    render: (a) => `Set-Cookie: ${REDACTED_MARK}${a}`,
    punctuation: false,
    quoted: true,
    tail: true,
    cookie: true,
  },
  {
    render: (a) => `curl -H "Cookie: ${REDACTED_MARK}${a}" https://example.com`,
    punctuation: false,
    quoted: true,
    tail: true,
    cookie: true,
  },
  {
    render: (a) => `credential: "${REDACTED_MARK}"${a}`,
    punctuation: true,
    quoted: true,
    // A tail right after the closing quote goes on the value (`"[redacted]"hunter2`), as a shell
    // word does, and so does one of symbols alone (`"[redacted]"@%^+`).
    tail: true,
    symbolTail: true,
    refused: true,
  },
  {
    render: (a) => `{"password": "${REDACTED_MARK}"}${a}`,
    punctuation: true,
    quoted: true,
    tail: false,
    refused: true,
  },
  {
    render: (a) => `{"cookie": "${REDACTED_MARK}", "host": "h"}${a}`,
    punctuation: true,
    quoted: true,
    tail: false,
    cookie: true,
  },
  {
    render: (a) => `postgres://${REDACTED_MARK}@db.internal/app${a}`,
    punctuation: true,
    quoted: true,
    tail: false,
  },
];
// Punctuation behind a marker, which a note that quotes it may write; `]` too (`[redacted]]`).
const MARKER_PUNCTUATION = ["", ".", "]", "\u3002", ")", ", then rotate it"];
// What may stand between a marker and a tail's first letter or digit.
const TAIL_LEADS = ["", ".", "-", "_", "]"];

type MarkerLine =
  | { kind: "ordinary"; form: number }
  | { kind: "marked"; form: number; punctuation: number }
  | { kind: "tail"; form: number; lead: number; body: string; style: TailStyle; edge: number };

// A tail's letters: a body and a tag (`letters`), symbols alone glued to a quoted marker's closing
// quote (`symbols`, only where the form allows it), or one letter or digit at the edge of its range
// or outside ASCII (`edge`): a tail counts with a single letter or digit of any script.
type TailStyle = "letters" | "symbols" | "edge";
const EDGE_CHARS = ["0", "9", "a", "z", "A", "Z", "\u00e9", "\u0663", "\u79d8"];

const TAILED = MARKED.flatMap((form, index) => (form.tail ? [index] : []));
const QUOTED = MARKED.flatMap((form, index) => (form.quoted ? [index] : []));
// The quoted markers that both guards accept.
// The forms both guards accept: neither main refuses them nor are they a cookie header's marker.
const isAccepted = (form: number): boolean =>
  MARKED[form].refused !== true && MARKED[form].cookie !== true;
const ACCEPTED = QUOTED.filter(isAccepted);
const SIGNED_URL_MARKER = MARKED.findIndex((form) => form.render("").includes("&sig="));
const SYMBOL_TAILED = MARKED.findIndex((form) => form.symbolTail === true);
const COOKIE_FORMS = MARKED.flatMap((form, index) => (form.cookie === true ? [index] : []));
const ACCEPTED_TAILED = TAILED.filter(isAccepted);
const markerLine: fc.Arbitrary<MarkerLine> = fc.oneof(
  { weight: 1, arbitrary: ordinaryLine },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("marked" as const),
      form: fc.constantFrom(...QUOTED),
      punctuation: fc.nat({ max: MARKER_PUNCTUATION.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("tail" as const),
      form: fc.constantFrom(...TAILED),
      lead: fc.nat({ max: TAIL_LEADS.length - 1 }),
      body: fc.string({ unit: fc.constantFrom(...SECRET_CHARS), minLength: 4, maxLength: 12 }),
      style: fc.constantFrom<TailStyle>("letters", "symbols", "edge"),
      edge: fc.nat({ max: EDGE_CHARS.length - 1 }),
    }),
  }
);

/** A line of a marker plan: its text, and for a tail the value that goes on behind the marker. */
interface MarkerPlanLine {
  text: string;
  tail: string | null;
  // An ordinary line that main's guard refuses (MAIN_REFUSES), or a form's line that it refuses.
  refused: boolean;
  // A cookie header that starts with the marker, alone or before a tail: it holds one copy of it.
  cookieMarker: boolean;
}

function planMarkerLine(line: MarkerLine, index: number): MarkerPlanLine {
  if (line.kind === "ordinary") {
    const { text, tag } = ORDINARY[line.form];
    return { text, tail: null, refused: MAIN_REFUSES.has(tag), cookieMarker: false };
  }
  const form = MARKED[line.form];
  if (line.kind === "marked") {
    const after = form.punctuation ? MARKER_PUNCTUATION[line.punctuation] : "";
    return {
      text: form.render(after),
      tail: null,
      refused: form.refused === true,
      cookieMarker: form.cookie === true,
    };
  }
  // The index's tag makes each tail its own, as secretFor does for a secret. A tail of symbols
  // starts right at the closing quote.
  const tail =
    line.style === "symbols" && form.symbolTail === true
      ? symbolsFor(line.body, index)
      : line.style === "edge"
        ? TAIL_LEADS[line.lead] + EDGE_CHARS[line.edge]
        : TAIL_LEADS[line.lead] + line.body + secretFor(0, "", index);
  // A signed URL's tail holds its marker too, which the guards count.
  return {
    text: form.render(tail),
    tail,
    refused: form.refused === true,
    cookieMarker: form.cookie === true,
  };
}

type MarkerOp = { op: "keep"; at: number } | { op: "add"; line: MarkerLine };
interface MarkerHistory {
  previous: MarkerLine[];
  edit: MarkerOp[];
  layers: number;
}
interface MarkerPlan {
  previous: MarkerPlanLine[];
  updated: MarkerPlanLine[];
  layers: number;
  previousText: string;
  updatedText: string;
}

// Room for every quoted-marker form in one note.
const MARKER_LINES_MAX = MARKED.length;
const markerHistory: fc.Arbitrary<MarkerHistory> = fc.record({
  previous: fc.array(markerLine, { minLength: 1, maxLength: MARKER_LINES_MAX }),
  edit: fc.array(
    fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          op: fc.constant("keep" as const),
          at: fc.nat({ max: MARKER_LINES_MAX - 1 }),
        }),
      },
      { weight: 1, arbitrary: fc.record({ op: fc.constant("add" as const), line: markerLine }) }
    ),
    { maxLength: MARKER_LINES_MAX + 2 }
  ),
  layers: layersArb,
});

function resolveMarkers(history: MarkerHistory): MarkerPlan {
  const previous = history.previous.map(planMarkerLine);
  const updated = history.edit.map((op, index) =>
    op.op === "keep"
      ? previous[op.at % previous.length]
      : planMarkerLine(op.line, MARKER_LINES_MAX + index)
  );
  const file = (lines: MarkerPlanLine[]) =>
    encoded(
      lines.length === 0 ? "" : `${lines.map((line) => line.text).join("\n")}\n`,
      history.layers
    );
  const fit = (lines: readonly MarkerPlanLine[]) =>
    keysWhereTheyStay(
      lines,
      history.layers,
      (line) => ({ ...line, text: ORDINARY[0].text, refused: false, cookieMarker: false }),
      true
    );
  const [before, after] = [fit(previous), fit(updated)];
  return {
    previous: before,
    updated: after,
    layers: history.layers,
    previousText: file(before),
    updatedText: file(after),
  };
}

const cookieMarkers = (lines: readonly MarkerPlanLine[]): number =>
  lines.filter((line) => line.cookieMarker).length;

function tailCounts(lines: readonly MarkerPlanLine[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines)
    if (line.tail !== null) counts.set(line.tail, (counts.get(line.tail) ?? 0) + 1);
  return counts;
}

oracleProperty({
  id: "memory-redaction-markers-stay",
  owns: [
    "src/node/services/memorySecretRedaction.ts#redactSecretLike",
    "src/node/services/memorySecretRedaction.ts#containsSecretLike",
    "src/node/services/memorySecretRedaction.ts#addsSecretLike",
  ],
  law: {
    statement:
      'For every note of ordinary lines and lines that quote the marker where a credential\'s value stood (`password=[redacted]`, `API_KEY: [redacted]`, `Authorization: Bearer [redacted]`, `"password": "[redacted]"`, `Cookie: [redacted]`, `postgres://[redacted]@host`, `?sig=[redacted]`), with or without punctuation behind the marker, and also JSON-escaped once or twice: redactSecretLike returns the note as it is, and containsSecretLike is false unless the note holds a line that main\'s guard refuses, which the guards refuse as main\'s do: a signed URL\'s marker, a quoted marker after a key (`credential: "[redacted]"`, `"password": "[redacted]"`), `Bearer [redacted]` after a key, or an ordinary line of MAIN_REFUSES (see guards agree). A cookie header\'s marker (`Cookie: [redacted]`, `{"cookie": "[redacted]"}`), alone or with a tail behind it, is one copy of the marker, the same in every header, as main\'s guard counts it: containsSecretLike is true for a note that holds one, and addsSecretLike is true when updated holds more of them than previous. A tail (a letter or a digit between a key\'s, a signed URL\'s or a cookie header\'s marker and the end of its value: `password=[redacted]SEKRIT`, `?sig=[redacted].9x`; behind a quoted marker\'s closing quote, any text glued to it but sentence punctuation: `"[redacted]"@%^+`) is a credential: containsSecretLike is true exactly when a note holds one or such a line, and addsSecretLike(previous, updated) is true when updated holds some tail more often than previous or the first such line, and false when neither holds such a line and no tail is more often.',
    authority: `memorySecretRedaction.ts runRedactionPasses' JSDoc ("\`redactSecretLike\` can take it out and the \`]\` stops growing") and markerTails' comment (a tail "counts only when a letter or a digit of any script" stands outside its markers; "what a note that quotes a marker puts behind it is punctuation ... and that stays as it is") and the cookie reader ("A value of only blanks, or only the marker, is left as it is"). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04: both guards accept a quoted marker; narrowed the same day on PR 8228 to the markers that main's key and Bearer reads leave alone (Option B, second round), and to markers outside a cookie header, whose marker the guards refuse as main's do (Option A, third round).${MAIN_GUARD_DECISION}${JSON_AUTHORITY}${ESCAPED_AS_RAW_DECISION}`,
    limits:
      "No claim on what redactSecretLike writes for a tail (the text as main writes it, #8143). A signed URL's marker alone (`?sig=[redacted]`) is refused as on main: the signed-URL pattern's read of the marker counts, which refuses a copy whose signature goes on past what the pattern reads (`&#43;`, `\\/`, `;`), and the guard refuses at least what main's regex passes refuse. A tail behind a URL's userinfo marker or a bare `Bearer [redacted]` is not read. No edit inside a line.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: markerHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [
      "quoted marker kept",
      "signed URL marker kept",
      "tail added",
      "tail copied",
      "tails kept",
      "cookie markers counted",
      "escaped markers",
    ],
    constructed: [
      {
        name: "every quoted marker, once",
        enters: ["quoted marker kept"],
        build: (generated: MarkerHistory): MarkerHistory => {
          const previous: MarkerLine[] = ACCEPTED.map((form) => ({
            kind: "marked",
            form,
            punctuation: form % MARKER_PUNCTUATION.length,
          }));
          return {
            previous,
            edit: [
              ...previous.map((_, at) => ({ op: "keep" as const, at })),
              { op: "add", line: { kind: "ordinary", form: 0 } },
            ],
            layers: generated.layers,
          };
        },
      },
      {
        // The redaction takes out the `]` its signed-URL pattern adds behind the marker, and the
        // text after it comes back.
        name: "a signed URL's marker before more lines",
        enters: ["signed URL marker kept"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          previous: [
            { kind: "marked" as const, form: SIGNED_URL_MARKER, punctuation: 5 },
            { kind: "ordinary" as const, form: 0 },
          ],
          edit: [{ op: "keep", at: 1 }],
          layers: generated.layers,
        }),
      },
      {
        // A tail of symbols glued to a quoted marker's closing quote, swapped for another.
        name: "a symbol tail behind a quoted marker swapped",
        enters: ["tail added"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          previous: [
            {
              kind: "tail" as const,
              form: SYMBOL_TAILED,
              lead: 0,
              body: "BCDF",
              style: "symbols",
              edge: 0,
            },
          ],
          edit: [
            {
              op: "add",
              line: {
                kind: "tail",
                form: SYMBOL_TAILED,
                lead: 0,
                body: "GHJK",
                style: "symbols",
                edge: 0,
              },
            },
          ],
          layers: generated.layers,
        }),
      },
      // A file with a tail of each edge character, and an edit that copies one: only that tail
      // tells the guard that the edit adds one.
      ...EDGE_CHARS.map((char, edge) => ({
        name: `a tail of ${JSON.stringify(char)} alone copied`,
        enters: ["tail copied"],
        build: (generated: MarkerHistory): MarkerHistory => {
          const previous = EDGE_CHARS.map(
            (_, other): MarkerLine => ({
              kind: "tail",
              form: 0,
              lead: 0,
              // Unused by an edge tail; the arbitrary writes bodies of four or more.
              body: "SKRT",
              style: "edge",
              edge: other,
            })
          );
          return {
            previous,
            edit: [
              ...previous.map((_, at) => ({ op: "keep" as const, at })),
              { op: "keep", at: edge },
            ],
            layers: generated.layers,
          };
        },
      })),
      {
        // Main's reads take nothing out of a key's marker and its tail, so the tails decide.
        name: "a tail after a key's marker copied",
        enters: ["tail copied"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          previous: [{ kind: "tail", form: 0, lead: 0, body: "SKRT", style: "letters", edge: 0 }],
          edit: [
            { op: "keep", at: 0 },
            { op: "keep", at: 0 },
          ],
          layers: generated.layers,
        }),
      },
      {
        name: "a tail after a Bearer marker added, then copied",
        enters: ["tail added", "tail copied"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          previous: [
            {
              kind: "tail" as const,
              form: 2,
              lead: 0,
              body: "SKRT",
              style: "letters" as const,
              edge: 0,
            },
            ...generated.previous,
          ].slice(0, MARKER_LINES_MAX),
          edit: [
            { op: "keep", at: 0 },
            { op: "keep", at: 0 },
            {
              op: "add",
              line: { kind: "tail", form: 4, lead: 1, body: "9xBC", style: "letters", edge: 0 },
            },
          ],
          layers: generated.layers,
        }),
      },
      {
        // Each accepted form with a tail, and edge tails held twice (after a key's marker, which
        // the tails decide, and a cookie header's, whose reader takes the value out), moved and
        // none added: what the file held, counting repeats, is what lets the edit through.
        name: "tails moved, none added",
        enters: ["tails kept"],
        build: (generated: MarkerHistory): MarkerHistory => {
          const edgeOf = (form: number): MarkerLine => ({
            kind: "tail",
            form,
            lead: 0,
            body: "SKRT",
            style: "edge",
            edge: 0,
          });
          const [key, otherKey] = [edgeOf(0), edgeOf(1)];
          const previous: MarkerLine[] = [
            ...ACCEPTED_TAILED.map(
              (form): MarkerLine => ({
                kind: "tail",
                form,
                lead: form % TAIL_LEADS.length,
                body: "SKRT",
                style: "letters",
                edge: 0,
              })
            ),
            key,
            key,
            otherKey,
            otherKey,
          ];
          return {
            previous,
            edit: previous.map((_, at) => ({ op: "keep" as const, at: previous.length - 1 - at })),
            layers: generated.layers,
          };
        },
      },
      // Every cookie header's marker, moved with another header's in place of one: the count stays,
      // so the edit adds none; then the same with one more copy, which adds one.
      ...[false, true].map((copied) => ({
        name: copied ? "a cookie header's marker copied" : "cookie headers' markers moved",
        enters: ["cookie markers counted"],
        build: (generated: MarkerHistory): MarkerHistory => {
          const previous: MarkerLine[] = COOKIE_FORMS.map((form) => ({
            kind: "marked",
            form,
            punctuation: 1,
          }));
          const moved: MarkerOp[] = previous.map((_, at) => ({
            op: "keep",
            at: (at + 1) % previous.length,
          }));
          return {
            previous,
            edit: copied ? [...moved, { op: "keep", at: 0 }] : moved,
            layers: generated.layers,
          };
        },
      })),
      // Every cookie header's marker, then copies of one header's in their place: the count stays,
      // so the edit adds none, whichever header the copies are of.
      ...COOKIE_FORMS.map((form) => ({
        name: `copies of one cookie header's marker in place of the others: ${form}`,
        enters: ["cookie markers counted"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          previous: COOKIE_FORMS.map((other) => ({
            kind: "marked" as const,
            form: other,
            punctuation: 0,
          })),
          edit: COOKIE_FORMS.map(() => ({
            op: "add" as const,
            line: { kind: "marked" as const, form, punctuation: 0 },
          })),
          layers: generated.layers,
        }),
      })),
      // A cookie header's tail swapped for another behind the same header: the markers stay, and
      // the new tail is a new value.
      ...COOKIE_FORMS.filter((form) => MARKED[form].tail).map((form) => ({
        name: `a cookie header's tail swapped: ${form}`,
        enters: ["tail added", "cookie markers counted"],
        build: (generated: MarkerHistory): MarkerHistory => {
          const tail = (body: string): MarkerLine => ({
            kind: "tail",
            form,
            lead: 0,
            body,
            style: "letters",
            edge: 0,
          });
          return {
            previous: [tail("BCDF")],
            edit: [{ op: "add", line: tail("GHJK") }],
            layers: generated.layers,
          };
        },
      })),
      {
        name: "quoted markers in a note escaped twice",
        enters: ["escaped markers"],
        build: (generated: MarkerHistory): MarkerHistory => ({
          ...generated,
          previous: [
            { kind: "marked" as const, form: 9, punctuation: 0 },
            { kind: "marked" as const, form: 5, punctuation: 0 },
            { kind: "marked" as const, form: 3, punctuation: 1 },
            ...generated.previous.filter((line) => line.kind !== "tail"),
          ].slice(0, MARKER_LINES_MAX),
          layers: MAX_LAYERS,
        }),
      },
    ],
  },
  resolve: resolveMarkers,
  reached: (plan) => {
    const before = tailCounts(plan.previous);
    const after = tailCounts(plan.updated);
    const states: string[] = [];
    if (plan.previous.length > 0 && before.size === 0) states.push("quoted marker kept");
    if (
      before.size === 0 &&
      plan.previous.some((line) => line.refused && line.text.includes("sig="))
    )
      states.push("signed URL marker kept");
    if ([...after.keys()].some((tail) => !before.has(tail))) states.push("tail added");
    if ([...after.values()].some((count) => count > 1)) states.push("tail copied");
    if (after.size > 0 && [...after].every(([tail, count]) => count <= (before.get(tail) ?? 0)))
      states.push("tails kept");
    if (plan.layers > 0 && before.size === 0) states.push("escaped markers");
    if (cookieMarkers(plan.previous) > 0 && cookieMarkers(plan.updated) > 0)
      states.push("cookie markers counted");
    return states;
  },
  // The model: the previous note when it holds no tail (it must come back as it is), and the
  // tail counts that decide the guards.
  model: (plan) => {
    const before = tailCounts(plan.previous);
    const after = tailCounts(plan.updated);
    const refused = (lines: readonly MarkerPlanLine[]) => lines.some((line) => line.refused);
    const [previousRefused, updatedRefused] = [refused(plan.previous), refused(plan.updated)];
    const [previousCookies, updatedCookies] = [
      cookieMarkers(plan.previous),
      cookieMarkers(plan.updated),
    ];
    const added =
      [...after].some(([tail, count]) => count > (before.get(tail) ?? 0)) ||
      updatedCookies > previousCookies;
    return {
      unchanged: before.size === 0 ? plan.previousText : null,
      previousHolds: before.size > 0 || previousRefused || previousCookies > 0,
      updatedHolds: after.size > 0 || updatedRefused || updatedCookies > 0,
      adds: addsOwed(added, previousRefused, updatedRefused),
    };
  },
  driver: (plan, observe) => {
    observe(
      "redactSecretLike(previous)",
      attempt(() => redactSecretLike(plan.previousText))
    );
    observe(
      "containsSecretLike(previous)",
      attempt(() => containsSecretLike(plan.previousText))
    );
    observe(
      "containsSecretLike(updated)",
      attempt(() => containsSecretLike(plan.updatedText))
    );
    observe(
      "addsSecretLike",
      attempt(() => addsSecretLike(plan.previousText, plan.updatedText))
    );
  },
  check: (_plan, observations, expected) => {
    const law = "a quoted marker is no credential";
    const redacted = returnedOrThrew<string>(observations, "redactSecretLike(previous)", law);
    if ("verdict" in redacted) return redacted.verdict;
    if (expected.unchanged !== null) {
      const verdict = differs(
        "redactSecretLike(previous)",
        law,
        redacted.value,
        expected.unchanged
      );
      if (verdict) return verdict;
    }
    const checks: [string, boolean | null][] = [
      ["containsSecretLike(previous)", expected.previousHolds],
      ["containsSecretLike(updated)", expected.updatedHolds],
      ["addsSecretLike", expected.adds],
    ];
    for (const [checkpoint, owed] of checks) {
      const result = returnedOrThrew<boolean>(observations, checkpoint, law);
      if ("verdict" in result) return result.verdict;
      if (owed === null) continue;
      const verdict = differs(checkpoint, law, result.value, owed);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a quoted marker is refused",
      law: "a quoted marker is no credential",
      history: { constructed: "every quoted marker, once" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "containsSecretLike(previous)"
            ? { ...observation, value: { returned: true } }
            : observation
        ),
    },
    {
      name: "a copied cookie header's marker is let through",
      law: "a quoted marker is no credential",
      history: { constructed: "a cookie header's marker copied" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike"
            ? { ...observation, value: { returned: false } }
            : observation
        ),
    },
    {
      name: "a copied tail is let through",
      law: "a quoted marker is no credential",
      history: { constructed: "a tail after a Bearer marker added, then copied" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike"
            ? { ...observation, value: { returned: false } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Capped windows: "cap shows only its own text".
// ---------------------------------------------------------------------------------------------

// Fragments that start, end and nest credential shapes, quotes, escapes and markers.
const PIECES = [
  "password=",
  "api_key: ",
  "token=",
  "Authorization: Bearer ",
  "Bearer ",
  "sk-",
  "ghp_",
  "AKIA",
  "eyJ",
  "eyJhbGciOi",
  ".",
  "[redacted]",
  "]",
  "[",
  '"',
  "'",
  "\\",
  '\\"',
  " ",
  "\n",
  "=",
  ":",
  "Cookie: ",
  "Set-Cookie: ",
  "sid=",
  "; ",
  "https://h.test/p?sig=",
  "&",
  "postgres://u:",
  "@h",
  "bcdfGHJK12",
  "ZZZZZZZZZZ",
  "-----BEGIN PRIVATE KEY-----",
  "-----END PRIVATE KEY-----",
  "xoxb-",
  "{",
  "}",
  ",",
  "x",
];
// What a window that is cut may stop before: a run that could start a JWT and ends the text.
const OPEN_JWT_RUN = /^eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$/;
// A character no piece, shape or marker holds: shown only if the output reaches past the cap.
const CANARY = "\u00a7";
// The break that ends the head's line and the credential's: a line feed, a U+2028 or U+2029, which
// JavaScript and the key pass read as line breaks too (#8684), or the escape of a line feed at one,
// two or three layers (#8702, #8703). An escape here is raw text, as the pieces' `\` and `\"` are:
// "No JSON-escaped text" in the limits means that no layer of JSON.stringify is applied.
const CAP_LINE_BREAKS = ["\n", "\u2028", "\u2029", "\\n", "\\\\n", "\\\\\\\\n"] as const;
type CapLineBreak = (typeof CAP_LINE_BREAKS)[number];

interface CapHistory {
  head: number[];
  credential: { shape: number; body: string; lead: number } | null;
  tail: number[];
  cap: number;
  cut: boolean;
  lineBreak: CapLineBreak;
}
interface CapPlan {
  text: string;
  cap: number;
  cut: boolean;
  secret: string | null;
  canary: boolean;
}

const piecesArb = fc.array(fc.nat({ max: PIECES.length - 1 }), { maxLength: 12 });
const capHistory: fc.Arbitrary<CapHistory> = fc.record({
  head: piecesArb,
  credential: fc.option(
    fc.record({
      shape: fc.nat({ max: SHAPES.length - 1 }),
      body: fc.string({ unit: fc.constantFrom(...SECRET_CHARS), minLength: 24, maxLength: 32 }),
      lead: fc.nat({ max: LEADS.length - 1 }),
    }),
    { nil: null }
  ),
  tail: piecesArb,
  cap: fc.nat({ max: 400 }),
  cut: fc.boolean(),
  // Last: a seed draws the other fields as it drew them when every break was a line feed.
  // Each break is drawn as often as the others: they cost the same, and each reads differently.
  lineBreak: fc.constantFrom(...CAP_LINE_BREAKS),
});

// DECISION_6: where a break escaped twice or three times joins the lines, the credential's own line
// holds no escape. Every cap shape that holds one holds it at one layer, so these are the shapes
// whose line holds no backslash (no lead, secret or symbol holds one).
const DEEPER_CAP_LINE_BREAKS: ReadonlySet<CapLineBreak> = new Set<CapLineBreak>([
  "\\\\n",
  "\\\\\\\\n",
]);
const SHAPES_WITHOUT_ESCAPES: readonly number[] = SHAPES.flatMap((shape, index) =>
  shape.render(secretFor(index, SECRET_CHARS, 0)).includes("\\") ? [] : [index]
);

/**
 * The cap law's histories (DECISION_6): over a deeper break, a shape that holds an escape gives way
 * to one of SHAPES_WITHOUT_ESCAPES, drawn after the rest so that a seed keeps them. Every other draw
 * stays as capHistory makes it, the line breaks too.
 */
const capHistoryInItsDomain: fc.Arbitrary<CapHistory> = fc
  .tuple(capHistory, fc.nat({ max: SHAPES_WITHOUT_ESCAPES.length - 1 }))
  .map(
    ([history, instead]) =>
      splicesLayers(history)
        ? {
            ...history,
            credential: { ...history.credential, shape: SHAPES_WITHOUT_ESCAPES[instead] },
          }
        : history,
    // A constructed history in the domain maps to itself, whatever shape would stand in.
    (value) => {
      const history = value as CapHistory;
      if (splicesLayers(history)) throw new Error("the cap law draws no spliced layers");
      return [history, 0];
    }
  );

/** A credential's line that holds an escape, between lines a deeper break joins (DECISION_6). */
function splicesLayers(
  history: CapHistory
): history is CapHistory & { credential: NonNullable<CapHistory["credential"]> } {
  return (
    history.credential !== null &&
    DEEPER_CAP_LINE_BREAKS.has(history.lineBreak) &&
    !SHAPES_WITHOUT_ESCAPES.includes(history.credential.shape)
  );
}

function resolveCap(history: CapHistory): CapPlan {
  const head = history.head.map((piece) => PIECES[piece]).join("");
  const tail = history.tail.map((piece) => PIECES[piece]).join("");
  if (history.credential !== null) {
    // The credential stands on a line of its own, and the cap falls inside it: it starts inside
    // the cap and ends inside the window. A quote that the head leaves open can still read on into
    // its line (a key's quoted value), and the credential's text must go all the same.
    const secret = secretFor(history.credential.shape, history.credential.body, 0);
    const credential = SHAPES[history.credential.shape].render(secret);
    const { lineBreak } = history;
    const start = head.length + lineBreak.length + LEADS[history.credential.lead].length;
    const text = `${head}${lineBreak}${LEADS[history.credential.lead]}${credential}${lineBreak}${tail}`;
    const cap = start + 1 + (history.cap % (credential.length - 1));
    return { text, cap, cut: history.cut, secret, canary: false };
  }
  const base = head + tail;
  const cap = history.cap % (base.length + 6);
  // A canary at the cap is the first character past it.
  if (cap <= base.length)
    return {
      text: base.slice(0, cap) + CANARY + base.slice(cap),
      cap,
      cut: history.cut,
      secret: null,
      canary: true,
    };
  return { text: base, cap, cut: history.cut, secret: null, canary: false };
}

// #8356: a key's quote that its line leaves open, over a line that holds a key. Read whole, the
// key's value takes that key's name or a cookie header's, and the value behind it stayed readable.
// The cap falls ten characters into the secret.
interface CapWitness {
  name: string;
  head: readonly string[];
  shape: string;
  cap: number;
  lineBreak: CapLineBreak;
  /** The credential's body, if not all `B`s (a password of symbols then holds an `@`). */
  body?: string;
}
const OPEN_QUOTES_OVER_A_KEY: readonly CapWitness[] = [
  {
    name: "a key's open quote over a JSON value that starts with a delimiter that the cap cuts",
    head: ["password=", '"'],
    shape: "quoted value that starts with a JSON delimiter",
    cap: 25,
    lineBreak: "\n",
  },
  {
    name: "a key's open quote over a JSON key that ends in a separator that the cap cuts",
    head: ["api_key: ", '"'],
    shape: "json key that ends in a separator",
    cap: 24,
    lineBreak: "\n",
  },
  {
    name: "a key's open quote over a cookie header behind a key's value of punctuation that the cap cuts",
    head: ["password=", "'"],
    shape: "cookie header behind a key's value of punctuation in a JSON string",
    cap: 41,
    lineBreak: "\n",
  },
  {
    name: "a key's open quote over a curl cookie whose argument opens before its name that the cap cuts",
    head: ["token=", "'"],
    shape:
      "single-quoted curl cookie holding a key whose quoted value opens at the close of a segment glued behind its argument's close",
    cap: 42,
    lineBreak: "\n",
  },
];

// #8684: a cookie header that ends the head's line read its value on over a U+2028 or U+2029, as
// over no break, and the secret on the credential's line stayed readable where a line feed hides it.
const COOKIE_HEADERS_OVER_A_SEPARATOR: readonly CapWitness[] = [
  {
    name: "a quoted set-cookie header over a U+2028 and a set-cookie list that the cap cuts",
    head: ["Authorization: Bearer ", "Set-Cookie: ", '"'],
    shape: "set-cookie list with a bracket in an item",
    cap: 35,
    lineBreak: "\u2028",
  },
  {
    name: "a quoted cookie header over a U+2029 and a JSON cookie key that the cap cuts",
    head: ['"', "Cookie: ", "'"],
    shape: COOKIE_KEY_WITH_ESCAPES,
    cap: 41,
    lineBreak: "\u2029",
  },
  {
    name: "a quoted cookie header over a U+2028 and a cookie header behind a key that the cap cuts",
    head: ['"', "Cookie: ", '"'],
    shape: "cookie header behind a key's value of punctuation in a JSON string",
    cap: 41,
    lineBreak: "\u2028",
  },
];

// #8702: a URL's userinfo that ends the head's line read on over an escaped line break, as over no
// break, to the first `@` of the secret on the credential's line, and took the key's name there.
const USERINFO_OVER_AN_ESCAPED_BREAK: readonly CapWitness[] = (
  ["\\n", "\\\\n", "\\\\\\\\n"] as const
).map((lineBreak, layer) => ({
  name: `a URL's userinfo over a line break escaped ${["once", "twice", "three times"][layer]} and a password of symbols that the cap cuts`,
  head: ["postgres://u:"],
  shape: "password pair of symbols",
  cap: 20,
  lineBreak,
  body: "bcdfghjklmnpqrstvwxyz012",
}));

// #8703: a quote right before a line break escaped one layer deeper than the quote, over a cookie
// header whose value holds a raw quote: the value ended at that quote, and the word behind it,
// which holds the secret, stayed readable.
const QUOTES_OVER_A_DEEPER_BREAK: readonly CapWitness[] = [
  {
    name: "an escaped quote over a line break escaped twice and a cookie that the cap cuts",
    head: ['\\"'],
    shape: "cookie header holding a key whose quoted value spans a line break",
    cap: 40,
    lineBreak: "\\\\n",
  },
  {
    name: "a quote escaped twice over a line break escaped three times and a cookie that the cap cuts",
    head: ["\\", "\\", '\\"'],
    shape: "cookie header holding a key whose quoted value spans a line break",
    cap: 40,
    lineBreak: "\\\\\\\\n",
  },
];

// #8707: a cookie header behind an escaped quote whose line leaves a key's value open (a key's
// quote, an auth scheme) over a cookie on the credential's line. The key's value reads over the
// line break, and the header's value read on behind it to a quote in the next line's cookie, whose
// header name it took: the rest of that cookie stayed readable.
const VALUES_OPEN_BEHIND_AN_ESCAPED_HEADER: readonly CapWitness[] = [
  {
    name: "an escaped cookie header with a key's open quote over a curl cookie that the cap cuts",
    head: ['\\"', "Cookie: ", "x", "'", "password=", '"'],
    shape: "curl cookie with a word glued behind its quote",
    cap: 40,
    lineBreak: "\n",
  },
  {
    name: "an escaped cookie header with a key's open quote over a U+2028 and a curl cookie that the cap cuts",
    head: ['\\"', "Cookie: ", "x", "'", "password=", '"'],
    shape: "curl cookie with a word glued behind its quote",
    cap: 40,
    lineBreak: "\u2028",
  },
  {
    name: "an escaped cookie header with an auth scheme over a JSON cookie key that the cap cuts",
    head: ['\\"', "Cookie: ", "x", '\\"', "Authorization: Bearer "],
    shape: COOKIE_KEY_WITH_ESCAPES,
    cap: 40,
    lineBreak: "\n",
  },
  // #8737: the header's open value reads over a U+2028 or U+2029 to the escaped line break inside
  // the credential's line, and takes the name of the cookie header there. The reading with line
  // feeds read that escape as a line end too, so the cookie header's value ended its line empty.
  ...(["\u2028", "\u2029"] as const).map((lineBreak) => ({
    name: `an escaped cookie header with an open quote over a ${lineBreak === "\u2028" ? "U+2028" : "U+2029"} and a cookie header behind a key's value of punctuation that the cap cuts`,
    head: ["\\", "'", "Set-Cookie: ", "token=", "'"],
    shape: "cookie header behind a key's value of punctuation with a pair at the end of its line",
    cap: 40,
    lineBreak,
  })),
];

oracleProperty({
  id: "memory-redaction-cap-shows-only-its-own-text",
  owns: ["src/node/services/memorySecretRedaction.ts#redactWithinCap"],
  law: {
    statement:
      "For every text, cap and cut flag, redactWithinCap(text, cap, { cut }) returns a prefix of redactSecretLike(text), all of it when the text fits in the cap, never a character that only the text past the cap holds, and never part of a credential that starts inside the cap and ends inside the text. It holds at least what redactSecretLike(text) and redactSecretLike of the text's first cap characters agree on (their common prefix), except that, with cut, it may stop where a run that could start a JWT (`eyJ`, letters, digits, `_`, `-` and at most one dot) ends the redacted text.",
    authority:
      'memorySecretRedaction.ts redactWithinCap\'s JSDoc: "a secret that starts inside the cap is matched whole, and no output from past the cap is shown"; the text is "cut at its first `cap` characters", and "redacting its first `cap` characters alone shows only those"; with `cut`, "the output stops where a run that could be the start of a JWT begins". The lower bound: decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-04.' +
      DECISION_6,
    limits:
      "A credential that goes on past the end of the window (a JWT the window cuts) is out of the domain: the text holds the whole credential. No JSON-escaped text. A text whose lines are joined by line breaks escaped more times than the escapes inside a credential's own line is out of the domain too: two layers of escaping spliced together, such as a raw `curl` line that holds `\\n` between lines joined by `\\\\n`. JSON.stringify never writes such a text.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: capHistoryInItsDomain,
    runs: 100,
    fixedSeeds: [1],
    states: ["secret crossing the cap", "character past the cap", "text fits the cap"],
    constructed: [
      {
        name: "a key pair that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          ...generated,
          credential: {
            shape: shapeNamed("password pair"),
            body: "bcdfghjklmnpqrstvwxyz012",
            lead: 0,
          },
        }),
      },
      // A cut window stops before a run that could start a JWT and ends the text.
      {
        name: "a key pair that the cap cuts, above an open JWT run",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          ...generated,
          head: [],
          credential: {
            shape: shapeNamed("password pair"),
            body: "bcdfghjklmnpqrstvwxyz012",
            lead: 0,
          },
          tail: [PIECES.indexOf("eyJhbGciOi")],
          cut: true,
          lineBreak: "\n",
        }),
      },
      // A quote that a key's line leaves open (`password="`) reads on to the quote of the curl
      // argument on the next line, and the key's value takes the header name glued behind it. The
      // cookie's value still runs through the word the shell joins behind its close, across the cap.
      {
        name: "a key's open quote over a curl cookie that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          head: [PIECES.indexOf("password="), PIECES.indexOf('"')],
          credential: {
            shape: shapeNamed(
              "curl cookie with a quoted segment and a word glued behind its quote"
            ),
            body: "BBBBBBBBBBBBBBBBBBBBBBBB",
            lead: 0,
          },
          tail: [],
          cap: 116,
          cut: generated.cut,
          lineBreak: "\n",
        }),
      },
      // The same quote over a single-quoted argument (ORACLE_SEED=310156107 on main, PR 8311's CI).
      {
        name: "a key's open quote over a single-quoted curl cookie that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          head: [PIECES.indexOf("password="), PIECES.indexOf("'")],
          credential: {
            shape: shapeNamed(CURL_COOKIE_IN_SINGLE_QUOTES_WITH_A_WORD),
            body: "BBBBBBBBBBBBBBBBBBBBBBBB",
            lead: 0,
          },
          tail: [],
          cap: 110,
          cut: generated.cut,
          lineBreak: "\n",
        }),
      },
      // The key's value takes the name of the key inside the cookie's value, whose quoted value
      // opens at the argument's close: the cookie's value reads through it to the argument's end.
      {
        name: "a key's open quote over a curl cookie holding a key that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          head: [PIECES.indexOf("password="), PIECES.indexOf("'")],
          credential: {
            shape: shapeNamed(KEYS_QUOTED_LIKE_THEIR_FRAMES[0]),
            body: "BBBBBBBBBBBBBBBBBBBBBBBB",
            lead: 0,
          },
          tail: [],
          cap: 44,
          cut: generated.cut,
          lineBreak: "\n",
        }),
      },
      // A key's value that closes outside the curl argument's quotes, a quoted segment glued behind
      // it that holds the secret: the cookie's value runs on to the end of the word, across the cap.
      {
        name: "a curl cookie holding a key with a quoted segment glued behind its value that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          head: [],
          credential: {
            shape: shapeNamed(KEYS_AT_ARGUMENT_QUOTES[2].shapes[0]),
            body: "BBBBBBBBBBBBBBBBBBBBBBBB",
            lead: 0,
          },
          tail: [],
          cap: 48,
          cut: generated.cut,
          lineBreak: "\n",
        }),
      },
      ...[
        ...OPEN_QUOTES_OVER_A_KEY,
        ...COOKIE_HEADERS_OVER_A_SEPARATOR,
        ...VALUES_OPEN_BEHIND_AN_ESCAPED_HEADER,
        ...USERINFO_OVER_AN_ESCAPED_BREAK,
        ...QUOTES_OVER_A_DEEPER_BREAK,
      ].map(({ name, head, shape, cap, lineBreak, body = "BBBBBBBBBBBBBBBBBBBBBBBB" }) => ({
        name,
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          head: head.map((piece) => PIECES.indexOf(piece)),
          credential: { shape: shapeNamed(shape), body, lead: 0 },
          tail: [],
          cap,
          cut: generated.cut,
          lineBreak,
        }),
      })),
      {
        name: "a canary right past the cap",
        enters: ["character past the cap"],
        build: (generated: CapHistory): CapHistory => ({
          ...generated,
          credential: null,
          head: [0, 30],
          tail: [30, 15],
          cap: 10,
        }),
      },
      {
        name: "a text shorter than the cap",
        enters: ["text fits the cap"],
        build: (generated: CapHistory): CapHistory => ({
          ...generated,
          credential: null,
          head: [5, 30],
          tail: [],
          cap: 17,
        }),
      },
      // An auth scheme inside a key's quoted value is a key name that opens no pair of its own.
      {
        name: "a bearer value inside a key's quoted value above a key pair that the cap cuts",
        enters: ["secret crossing the cap"],
        build: (generated: CapHistory): CapHistory => ({
          ...generated,
          head: ["token=", '"', "Bearer ", '"'].map((piece) => PIECES.indexOf(piece)),
          credential: {
            shape: shapeNamed("password pair"),
            body: "bcdfghjklmnpqrstvwxyz012",
            lead: 0,
          },
          tail: [],
          lineBreak: "\n",
        }),
      },
    ],
  },
  resolve: resolveCap,
  reached: (plan) => [
    ...(plan.secret !== null ? ["secret crossing the cap"] : []),
    ...(plan.canary ? ["character past the cap"] : []),
    ...(plan.text.length <= plan.cap ? ["text fits the cap"] : []),
  ],
  // The model: what the window must not show, and whether the text fits.
  model: (plan) => ({
    fits: plan.text.length <= plan.cap,
    canary: plan.canary,
    secret: plan.secret,
    cut: plan.cut,
  }),
  driver: (plan, observe) => {
    observe(
      "redactSecretLike",
      attempt(() => redactSecretLike(plan.text))
    );
    observe(
      "redactSecretLike(first cap characters)",
      attempt(() => redactSecretLike(plan.text.slice(0, plan.cap)))
    );
    observe(
      "redactWithinCap",
      attempt(() => redactWithinCap(plan.text, plan.cap, { cut: plan.cut }))
    );
  },
  check: (_plan, observations, expected) => {
    const law = "cap shows only its own text";
    const whole = returnedOrThrew<string>(observations, "redactSecretLike", law);
    if ("verdict" in whole) return whole.verdict;
    const shown = returnedOrThrew<string>(observations, "redactWithinCap", law);
    if ("verdict" in shown) return shown.verdict;
    if (expected.fits) return differs("redactWithinCap", law, shown.value, whole.value) ?? pass;
    if (!whole.value.startsWith(shown.value))
      return violation("redactWithinCap", "the window is not a prefix of the redacted text", law, {
        actual: shown.value,
        expected: whole.value,
      });
    if (expected.canary && shown.value.includes(CANARY))
      return violation("redactWithinCap", "the window shows a character from past the cap", law);
    const run = expected.secret === null ? undefined : leakedRun(shown.value, [expected.secret]);
    if (run !== undefined)
      return violation(
        "redactWithinCap",
        `the window shows ${JSON.stringify(run)} of a secret that crosses the cap`,
        law
      );
    const head = returnedOrThrew<string>(
      observations,
      "redactSecretLike(first cap characters)",
      law
    );
    if ("verdict" in head) return head.verdict;
    let agreed = 0;
    while (agreed < head.value.length && head.value[agreed] === whole.value[agreed]) agreed++;
    if (shown.value.length >= agreed) return pass;
    const dropped = whole.value.slice(shown.value.length);
    return expected.cut && OPEN_JWT_RUN.test(dropped)
      ? pass
      : violation(
          "redactWithinCap",
          "the window drops text that its first cap characters keep",
          law,
          {
            actual: shown.value,
            expected: whole.value.slice(0, agreed),
          }
        );
  },
  calibrations: [
    {
      name: "the window shows the canary",
      law: "cap shows only its own text",
      history: { constructed: "a canary right past the cap" },
      corrupt: (trace, plan) =>
        trace.map((observation) => ({ ...observation, value: { returned: plan.text } })),
    },
    {
      name: "the window is empty",
      law: "cap shows only its own text",
      history: { constructed: "a canary right past the cap" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "redactWithinCap"
            ? { ...observation, value: { returned: "" } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "escaping hides what raw hides": a note, and the note JSON-escaped.
// ---------------------------------------------------------------------------------------------

const ESCAPINGS = ["escaped once", "escaped twice", "a JSON object's value"] as const;
type Escaping = (typeof ESCAPINGS)[number];
// A tool result reaches a note as JSON (memoryToolText.ts serializeToolValue): a string of it, a
// string of a string, or the value of a key.
const ESCAPE: Record<Escaping, (text: string) => string> = {
  "escaped once": (text) => JSON.stringify(text),
  "escaped twice": (text) => JSON.stringify(JSON.stringify(text)),
  "a JSON object's value": (text) => JSON.stringify({ output: text }),
};
const UNDER_ITS_KEY = "value on the line under its key";
const VALUE_UNDER_ITS_KEY = shapeNamed("password with its value on the next line");
const CAP_TEXT = "text of the cap law";

// The note: a note of the laws above, raw (its layers are not read), or a text of the cap law
// (pieces around a credential).
type EscapingHistory =
  | { from: "note"; note: NoteHistory; escaping: number }
  | { from: "cap"; cap: CapHistory; escaping: number };
interface EscapingPlan {
  text: string;
  secrets: string[];
  escaping: Escaping;
  escaped: string;
  shapes: number[];
  fromCap: boolean;
  /** Where each secret's credential ends in the escaped note, past its escaped text. */
  ends: number[];
  /** The ends of the prefixes of the escaped note that the law reads (prefixCuts). */
  cuts: number[];
}

// Where the note's text starts in each escaping, and how many times JSON.stringify wrote it.
const ESCAPED_TEXT: Record<Escaping, { layers: number; start: number }> = {
  "escaped once": { layers: 1, start: '"'.length },
  "escaped twice": { layers: 2, start: '"\\"'.length },
  "a JSON object's value": { layers: 1, start: '{"output":"'.length },
};

/**
 * The credentials' ends in the escaped note (`rawEnds` are their ends in the note), and the
 * prefixes the law reads, inside the note's string: each ends at a credential's end, after the
 * escape that ends it, or one character past it, inside the escape that follows (a cap cuts a tool
 * result anywhere). Two cuts a credential keep the law's tests light: the spin cut of the gap check
 * scales with the heaviest test.
 */
function prefixCuts(
  text: string,
  escaping: Escaping,
  rawEnds: readonly number[]
): { ends: number[]; cuts: number[] } {
  const { layers, start } = ESCAPED_TEXT[escaping];
  const at = (rawEnd: number) => start + escapedInside(text.slice(0, rawEnd), layers).length;
  const ends = rawEnds.map(at);
  const close = at(text.length);
  const cuts = new Set(ends.flatMap((end) => [end, end + 1].filter((cut) => cut <= close)));
  return { ends, cuts: [...cuts].sort((a, b) => a - b) };
}

const escapingArb = fc.nat({ max: ESCAPINGS.length - 1 });
const escapingHistory: fc.Arbitrary<EscapingHistory> = fc.oneof(
  fc.record({ from: fc.constant("note" as const), note: noteHistory, escaping: escapingArb }),
  fc.record({ from: fc.constant("cap" as const), cap: capHistory, escaping: escapingArb })
);

function resolveEscaping(history: EscapingHistory): EscapingPlan {
  const escaping = ESCAPINGS[history.escaping];
  if (history.from === "cap") {
    const plan = resolveCap(history.cap);
    const credential = history.cap.credential;
    // The credential's line is the one before the tail's (resolveCap).
    const tail = history.cap.tail.map((piece) => PIECES[piece]).join("");
    return {
      text: plan.text,
      secrets: plan.secret === null ? [] : [plan.secret],
      escaping,
      escaped: ESCAPE[escaping](plan.text),
      shapes: credential === null ? [] : [credential.shape],
      fromCap: true,
      ...prefixCuts(
        plan.text,
        escaping,
        plan.secret === null ? [] : [plan.text.length - tail.length - history.cap.lineBreak.length]
      ),
    };
  }
  const plan = resolveNote({ ...history.note, layers: 0 });
  const credentials = plan.lines.flatMap((line) => (line.kind === "credential" ? [line] : []));
  // Each line's end in the note, whose lines a line break joins.
  let end = -1;
  const rawEnds = plan.lines.flatMap((line) => {
    end += line.text.length + 1;
    return line.kind === "credential" ? [end] : [];
  });
  return {
    text: plan.text,
    secrets: credentials.map((line) => line.secret),
    escaping,
    escaped: ESCAPE[escaping](plan.text),
    shapes: credentials.map((line) => line.shape),
    fromCap: false,
    ...prefixCuts(plan.text, escaping, rawEnds),
  };
}

oracleProperty({
  id: "memory-redaction-escaping-hides-what-raw-hides",
  owns: ["src/node/services/memorySecretRedaction.ts#redactSecretLike"],
  law: {
    statement:
      "For every note, and for the note JSON-escaped once or twice (JSON.stringify of it, alone or as the value of a key in a JSON object), redactSecretLike of the escaped note leaves no six-character run of a secret that redactSecretLike of the note itself hides. So does redactSecretLike of each prefix of the escaped note that ends inside its string, as a cap cuts a tool result, for each credential whose escaped text the prefix holds whole.",
    authority:
      "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15, Option A on PR 8699: a note in JSON strings is read as its raw text (memorySecretRedaction.ts decodedTexts), so that escaping a note shows none of what its raw text hides." +
      ESCAPED_AS_RAW_DECISION +
      JSON_AUTHORITY,
    limits:
      "A fragment of an escaped note that starts inside a string (a window that starts there, a bare `\\\"token\\\": \\\"S\\\"`) and a note escaped three or more times are out of the domain. A prefix that ends inside a credential's escaped text promises nothing for that credential. Only the secrets' runs are compared: what else the escaped note's redaction takes or keeps is the other laws' matter.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: escapingHistory,
    // The gap check's spin cut scales with the file's heaviest test, and a cut past the heap shows a
    // spinning copy as a setup error: tests of 50 histories, as many fixed histories in all.
    runs: 50,
    fixedSeeds: [1, 2],
    states: [...ESCAPINGS, UNDER_ITS_KEY, CAP_TEXT],
    constructed: [
      ...ESCAPINGS.flatMap((escaping, index) =>
        ESCAPING_WITNESSES.map((shape) => ({
          name: `${shape}, ${escaping}`,
          enters: [escaping, ...(shapeNamed(shape) === VALUE_UNDER_ITS_KEY ? [UNDER_ITS_KEY] : [])],
          build: (): EscapingHistory => ({
            from: "note",
            note: {
              lines: [
                {
                  kind: "credential",
                  shape: shapeNamed(shape),
                  body: "BCDFGHJKLMNPQRSTVWXYZ0123",
                  lead: 0,
                },
                { kind: "ordinary", form: 0 },
              ],
              layers: 0,
            },
            escaping: index,
          }),
        }))
      ),
      // A `\u` escape in the note's string: the string decodes, so the witness is read too.
      ...ESCAPINGS.map((escaping, index) => ({
        name: `${ESCAPING_WITNESSES[0]} below a colored line, ${escaping}`,
        enters: [escaping],
        build: (): EscapingHistory => ({
          from: "note",
          note: {
            lines: [
              {
                kind: "ordinary",
                form: ORDINARY.findIndex((form) => form.text === COLORED_LINE),
              },
              {
                kind: "credential",
                shape: shapeNamed(ESCAPING_WITNESSES[0]),
                body: "BCDFGHJKLMNPQRSTVWXYZ0123",
                lead: 0,
              },
            ],
            layers: 0,
          },
          escaping: index,
        }),
      })),
      {
        name: "a key pair between pieces of the cap law, as a JSON object's value",
        enters: ["a JSON object's value", CAP_TEXT],
        build: (): EscapingHistory => ({
          from: "cap",
          cap: {
            head: [PIECES.indexOf("password="), PIECES.indexOf('"')],
            credential: {
              shape: shapeNamed("password pair"),
              body: "bcdfghjklmnpqrstvwxyz012",
              lead: 0,
            },
            tail: [],
            cap: 0,
            cut: false,
            lineBreak: "\n",
          },
          escaping: ESCAPINGS.indexOf("a JSON object's value"),
        }),
      },
    ],
  },
  resolve: resolveEscaping,
  reached: (plan) => [
    plan.escaping,
    ...(plan.shapes.includes(VALUE_UNDER_ITS_KEY) ? [UNDER_ITS_KEY] : []),
    ...(plan.fromCap ? [CAP_TEXT] : []),
  ],
  // The model: the secrets. Which of them the note's own redaction hides, its observation says.
  // A prefix holds a credential whole where it ends at or past the credential's end.
  model: (plan) => ({
    secrets: plan.secrets,
    escaping: plan.escaping,
    heldBy: plan.cuts.map((cut) => plan.secrets.filter((_, index) => plan.ends[index] <= cut)),
  }),
  driver: (plan, observe) => {
    observe(
      "redactSecretLike(note)",
      attempt(() => redactSecretLike(plan.text))
    );
    observe(
      "redactSecretLike(escaped note)",
      attempt(() => redactSecretLike(plan.escaped))
    );
    for (const cut of plan.cuts)
      observe(
        `redactSecretLike(escaped note up to ${cut})`,
        attempt(() => redactSecretLike(plan.escaped.slice(0, cut)))
      );
  },
  check: (plan, observations, expected) => {
    const law = "escaping hides what raw hides";
    const raw = returnedOrThrew<string>(observations, "redactSecretLike(note)", law);
    if ("verdict" in raw) return raw.verdict;
    const hides = (secret: string) => leakedRun(raw.value, [secret]) === undefined;
    const reads: [string, string, string[]][] = [
      ["redactSecretLike(escaped note)", `the note ${expected.escaping}`, expected.secrets],
      ...plan.cuts.map((cut, index): [string, string, string[]] => [
        `redactSecretLike(escaped note up to ${cut})`,
        `the note ${expected.escaping}, cut at ${cut},`,
        expected.heldBy[index],
      ]),
    ];
    for (const [checkpoint, what, secrets] of reads) {
      const escaped = returnedOrThrew<string>(observations, checkpoint, law);
      if ("verdict" in escaped) return escaped.verdict;
      const run = leakedRun(escaped.value, secrets.filter(hides));
      if (run !== undefined)
        return violation(
          checkpoint,
          `${what} shows ${JSON.stringify(run)} of a secret that the note itself hides`,
          law
        );
    }
    return pass;
  },
  calibrations: [
    // Main's output (98b7a7588ed): the marker stops at the escaped quote, and the value stays.
    {
      name: "the escaped note shows the glued value, as main's output does",
      law: "escaping hides what raw hides",
      history: { constructed: `${ESCAPING_WITNESSES[0]}, escaped once` },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "redactSecretLike(escaped note)"
            ? {
                ...observation,
                value: { returned: plan.escaped.replace("password=_", "password=[redacted]") },
              }
            : observation
        ),
    },
    {
      name: "the escaped note comes back unredacted",
      law: "escaping hides what raw hides",
      history: { constructed: `${ESCAPING_WITNESSES[1]}, escaped twice` },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "redactSecretLike(escaped note)"
            ? { ...observation, value: { returned: plan.escaped } }
            : observation
        ),
    },
    // A cut escape that reads as no escape breaks the string, and its decoded text is lost.
    {
      name: "a prefix cut inside the escape behind the glued value shows it",
      law: "escaping hides what raw hides",
      history: { constructed: `${ESCAPING_WITNESSES[0]}, escaped once` },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === `redactSecretLike(escaped note up to ${plan.ends[0] + 1})`
            ? {
                ...observation,
                value: {
                  returned: plan.escaped
                    .slice(0, plan.ends[0] + 1)
                    .replace("password=_", "password=[redacted]"),
                },
              }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "escaped redaction stays": a note's escaped redaction, redacted again.
// ---------------------------------------------------------------------------------------------

// The note: a note of the laws above, raw, escaped as the escaping law escapes it (texts of the cap
// law are out of this law's domain).
interface StaysHistory {
  note: NoteHistory;
  escaping: number;
}
const staysHistory: fc.Arbitrary<StaysHistory> = fc.record({
  note: noteHistory,
  escaping: escapingArb,
});
const resolveStays = (history: StaysHistory): EscapingPlan =>
  resolveEscaping({ from: "note", ...history });

// A curl cookie with a header name glued behind its quote, above another credential: the marker
// that the decoded reading writes joins the two lines' frames, and a second reading takes more of
// them, which the rounds of redactSecretLike take at once.
const GLUED_HEADER_ABOVE = "a glued header above another credential";
const GLUED_HEADER_OVER_A_COOKIE = "a glued header over a curl cookie";

oracleProperty({
  id: "memory-redaction-escaped-redaction-stays",
  owns: ["src/node/services/memorySecretRedaction.ts#redactSecretLike"],
  law: {
    statement:
      "For every note whose redaction redactSecretLike leaves as it is when it reads it again, and for that note JSON-escaped once or twice (JSON.stringify of it, alone or as the value of a key in a JSON object), redactSecretLike of the escaped note's redaction is that redaction: a second redaction takes nothing more.",
    authority:
      '#8126 (no output change after a context-dependent pass may make an input that redacts stably unstable). The design note `redaction-json-aware.md` ("The oracle has to show that a second pass leaves the output as it is"). The root decision of 2026-12-15 on PR 1 (rounds, R1). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15, Option S1: this law, with its limits.',
    limits:
      "A note whose own redaction a second pass changes is out of the domain. That is the case on main for 11.2% of the laws' notes and 5.2% of the cap texts. A value in a single-quoted shell argument that no `'` closes on its line (`readsPastItsLine`, the limit \"ordinary text stays\" already has): its second redaction takes the closing quote of the note's string, as main's reading does, and the first redaction keeps the note JSON. Texts of the cap law are out of the domain.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: staysHistory,
    // The gap check's spin cut scales with the file's heaviest test, and a cut past the heap shows a
    // spinning copy as a setup error: tests of 50 histories, as many fixed histories in all.
    runs: 50,
    fixedSeeds: [1, 2],
    states: [...ESCAPINGS, GLUED_HEADER_ABOVE],
    constructed: ESCAPINGS.map((escaping, index) => ({
      name: `${GLUED_HEADER_OVER_A_COOKIE}, ${escaping}`,
      enters: [escaping, GLUED_HEADER_ABOVE],
      build: (): StaysHistory => ({
        note: {
          lines: [
            {
              kind: "credential",
              shape: shapeNamed("curl cookie with a header name glued behind its quote"),
              body: "BCDFGHJKLMNPQRSTVWXYZ0123",
              lead: 0,
            },
            {
              kind: "credential",
              shape: shapeNamed("curl cookie"),
              body: "bcdfghjklmnpqrstvwxyz012",
              lead: 0,
            },
          ],
          layers: 0,
        },
        escaping: index,
      }),
    })),
  },
  resolve: resolveStays,
  reached: (plan) => [
    plan.escaping,
    ...(plan.shapes.some(
      (shape, index) => SHAPES[shape].endsInAKey === true && index < plan.shapes.length - 1
    )
      ? [GLUED_HEADER_ABOVE]
      : []),
  ],
  // The model: whether the note is in the domain by its lines (the limit on a value that reads on
  // past its line); whether its own redaction stays, its observations say.
  model: (plan) => ({
    readsOn: plan.shapes.some((shape) => SHAPES[shape].unclosedSingleQuote === true),
    escaping: plan.escaping,
  }),
  driver: (plan, observe) => {
    const redaction = attempt(() => redactSecretLike(plan.text));
    observe("redactSecretLike(note)", redaction);
    if ("returned" in redaction) {
      observe(
        "redactSecretLike(the note's redaction)",
        attempt(() => redactSecretLike(redaction.returned))
      );
    }
    const escaped = attempt(() => redactSecretLike(plan.escaped));
    observe("redactSecretLike(escaped note)", escaped);
    if ("returned" in escaped) {
      observe(
        "redactSecretLike(the escaped note's redaction)",
        attempt(() => redactSecretLike(escaped.returned))
      );
    }
  },
  check: (_plan, observations, expected) => {
    const law = "escaped redaction stays";
    const raw = returnedOrThrew<string>(observations, "redactSecretLike(note)", law);
    if ("verdict" in raw) return raw.verdict;
    const rawAgain = returnedOrThrew<string>(
      observations,
      "redactSecretLike(the note's redaction)",
      law
    );
    if ("verdict" in rawAgain) return rawAgain.verdict;
    if (rawAgain.value !== raw.value || expected.readsOn) return pass;
    const escaped = returnedOrThrew<string>(observations, "redactSecretLike(escaped note)", law);
    if ("verdict" in escaped) return escaped.verdict;
    const again = returnedOrThrew<string>(
      observations,
      "redactSecretLike(the escaped note's redaction)",
      law
    );
    if ("verdict" in again) return again.verdict;
    return again.value === escaped.value
      ? pass
      : violation(
          "redactSecretLike(the escaped note's redaction)",
          `a second redaction of the note ${expected.escaping} changes ${JSON.stringify(escaped.value)} to ${JSON.stringify(again.value)}`,
          law
        );
  },
  calibrations: [
    // Without the rounds, the first redaction leaves what a second one takes.
    {
      name: "the escaped note's redaction leaves what a second redaction takes",
      law: "escaped redaction stays",
      history: { constructed: `${GLUED_HEADER_OVER_A_COOKIE}, escaped twice` },
      corrupt: (trace, plan) =>
        trace.map((observation) =>
          observation.checkpoint === "redactSecretLike(escaped note)"
            ? { ...observation, value: { returned: plan.escaped } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "escaped guards refuse what raw refuses": the guard histories' files, and both JSON-escaped.
// ---------------------------------------------------------------------------------------------

// The files of a guard history, raw (their layers are not read), and both escaped the same way.
interface EscapedEditHistory {
  edit: EditHistory;
  escaping: number;
}
interface EscapedEditPlan {
  raw: EditPlan;
  escaping: Escaping;
  previous: string;
  updated: string;
}

const escapedEditHistory: fc.Arbitrary<EscapedEditHistory> = fc.record({
  edit: editHistory,
  escaping: escapingArb,
});

function resolveEscapedEdit(history: EscapedEditHistory): EscapedEditPlan {
  const raw = resolveEdit({ ...history.edit, layers: 0 });
  const escaping = ESCAPINGS[history.escaping];
  return {
    raw,
    escaping,
    previous: ESCAPE[escaping](raw.previousText),
    updated: ESCAPE[escaping](raw.updatedText),
  };
}

// Each guard call, on the raw files and on the escaped ones.
const GUARD_CALLS = [
  {
    name: "containsSecretLike(previous)",
    call: (previous: string) => containsSecretLike(previous),
  },
  {
    name: "containsSecretLike(updated)",
    call: (_previous: string, updated: string) => containsSecretLike(updated),
  },
  {
    name: "addsSecretLike",
    call: (previous: string, updated: string) => addsSecretLike(previous, updated),
  },
] as const;
const CREDENTIAL_ADDED = "credential added";

oracleProperty({
  id: "memory-redaction-escaped-guards-refuse-what-raw-refuses",
  owns: [
    "src/node/services/memorySecretRedaction.ts#containsSecretLike",
    "src/node/services/memorySecretRedaction.ts#addsSecretLike",
  ],
  law: {
    statement:
      "For every edit of the guard histories (keep, move, copy or delete lines, rename a pair's key, add lines) and for both files JSON-escaped the same way (JSON.stringify of each, once or twice, or as the value of a key in a JSON object), addsSecretLike of the escaped files is true where addsSecretLike of the raw files is true, and containsSecretLike of an escaped file is true where containsSecretLike of the raw file is true.",
    authority:
      "Option A on PR 8699: a note in JSON strings is read as its raw text (memorySecretRedaction.ts decodedTexts)." +
      ESCAPED_AS_RAW_DECISION +
      " memoryService.ts assertNoNewSecret refuses a write where addsSecretLike(previous, updated) is true, and a tool result reaches a file as JSON (memoryToolText.ts serializeToolValue). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15: this law, with its limits.",
    limits:
      "Only refusal carries over: an escaped file may be refused where its raw file is not (main's key read of an escaped quote, a cookie value that reads on to the end of a JSON string). Texts of the cap law are out of the domain.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: escapedEditHistory,
    // Each history reads both files raw and escaped with both guards, so a test of 100 histories
    // made the most work of the file, which the gap check's spin cut scales with: tests of 40, and
    // more fixed histories in all (four fixed seeds and the random one).
    runs: 40,
    fixedSeeds: [1, 2, 3, 4],
    states: [...ESCAPINGS, CREDENTIAL_ADDED],
    // Only the decoded reading takes the value under its key out of the escaped file.
    constructed: ESCAPINGS.map((escaping, index) => ({
      name: `a value under its key added, ${escaping}`,
      enters: [escaping, CREDENTIAL_ADDED],
      build: (): EscapedEditHistory => ({
        edit: {
          layers: 0,
          previous: [{ kind: "ordinary", form: 0 }],
          edit: [
            { op: "keep", at: 0 },
            {
              op: "add",
              line: {
                kind: "credential",
                shape: VALUE_UNDER_ITS_KEY,
                body: "BCDFGHJKLMNPQRSTVWXYZ0123",
                lead: 0,
              },
            },
          ],
        },
        escaping: index,
      }),
    })),
  },
  resolve: resolveEscapedEdit,
  reached: (plan) => {
    const before = secretCounts(plan.raw.previous);
    const after = secretCounts(plan.raw.updated);
    const added = [...after].some(([secret, count]) => count > (before.get(secret) ?? 0));
    return [plan.escaping, ...(added ? [CREDENTIAL_ADDED] : [])];
  },
  // The model: the escaping. What the guards refuse on the raw files, their observations say.
  model: (plan) => ({ escaping: plan.escaping }),
  driver: (plan, observe) => {
    for (const { name, call } of GUARD_CALLS) {
      observe(
        `${name} raw`,
        attempt(() => call(plan.raw.previousText, plan.raw.updatedText))
      );
      observe(
        `${name} escaped`,
        attempt(() => call(plan.previous, plan.updated))
      );
    }
  },
  check: (_plan, observations, expected) => {
    const law = "escaped guards refuse what raw refuses";
    for (const { name } of GUARD_CALLS) {
      const raw = returnedOrThrew<boolean>(observations, `${name} raw`, law);
      if ("verdict" in raw) return raw.verdict;
      const escaped = returnedOrThrew<boolean>(observations, `${name} escaped`, law);
      if ("verdict" in escaped) return escaped.verdict;
      if (raw.value && !escaped.value)
        return violation(
          `${name} escaped`,
          `the files ${expected.escaping} pass where the raw files are refused`,
          law
        );
    }
    return pass;
  },
  calibrations: [
    {
      name: "the escaped files let an added credential through",
      law: "escaped guards refuse what raw refuses",
      history: { constructed: "a value under its key added, escaped twice" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike escaped"
            ? { ...observation, value: { returned: false } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "unsettled text fails closed": a cookie that only the decoded reading reads on, word by word.
// ---------------------------------------------------------------------------------------------

// A value that only the decoded reading takes, over a double-quoted curl cookie, and the shell word
// behind the cookie that the decoded reading takes one more of each time redaction reads its output.
const UNSETTLED_HEAD = 'password=_"x"\n-H "Cookie: x":x';
const DECODED_READ_ON_WORD = ` "'":x`;
const UNSETTLED_WORDS_MAX = 5;
// The most words with which a note settles within REDACTION_ROUNDS_MAX extra rounds: n words take
// n + 1 rounds in which the decoded readings take more (measured; the law's limits).
const SETTLING_WORDS_MAX = 1;
const PROSE = ORDINARY.flatMap((form, index) => (form.tag === "prose" ? [index] : []));
const SETTLES = "settles within the bound";
const UNSETTLED = "unsettled past the bound";

interface UnsettledHistory {
  leads: number[];
  words: number;
  escaping: number;
}
interface UnsettledPlan {
  leads: string[];
  words: number;
  escaping: Escaping;
  note: string;
}

const unsettledHistory: fc.Arbitrary<UnsettledHistory> = fc.record({
  leads: fc.array(fc.constantFrom(...PROSE), { maxLength: 2 }),
  words: fc.nat({ max: UNSETTLED_WORDS_MAX }),
  escaping: escapingArb,
});

function resolveUnsettled(history: UnsettledHistory): UnsettledPlan {
  const leads = history.leads.map((form) => ORDINARY[form].text);
  const escaping = ESCAPINGS[history.escaping];
  const chain = UNSETTLED_HEAD + DECODED_READ_ON_WORD.repeat(history.words);
  return {
    leads,
    words: history.words,
    escaping,
    note: ESCAPE[escaping]([...leads, chain].join("\n")),
  };
}

// The calibrations' wrong answers: what redaction leaves where the bound returns its last round's
// text, and the settled chain that a second redaction makes of it, which is also a stable text
// without the note's prose line.
const STOPPED_AT_THE_BOUND =
  '"password=[redacted]\\"[redacted]\\"\\n-H \\"Cookie: [redacted]\\"[redacted]\\"[redacted]"';
const SETTLED_CHAIN = '"password=[redacted]\\"[redacted]\\"\\n-H \\"Cookie: [redacted]"';
const NOTE = "redactSecretLike(note)";
const ITS_OUTPUT = "redactSecretLike(its output)";

oracleProperty({
  id: "memory-redaction-unsettled-text-fails-closed",
  owns: ["src/node/services/memorySecretRedaction.ts#redactSecretLike"],
  law: {
    statement:
      'For every note of ordinary prose lines above a credential that only the decoded reading shows (`password=_"x"`) and a double-quoted curl cookie with shell words behind it (` "\'":x`), JSON-escaped once or twice (JSON.stringify of it, alone or as the value of a key in a JSON object), redactSecretLike returns either a text that redactSecretLike leaves as it is, with each prose line as the escaping wrote it, or `[redacted]` alone; it returns `[redacted]` alone only when redaction reaches no such text within REDACTION_ROUNDS_MAX extra rounds.',
    authority:
      "memorySecretRedaction.ts redactSecretLike's JSDoc (\"past `REDACTION_ROUNDS_MAX` such rounds the text fails closed, and all of it is redacted\") and REDACTION_ROUNDS_MAX's (\"as many as the oracle's texts need\"). The root's acceptance of the restored bound on PR 1, 2026-12-15: without it a crafted note is quadratic (28 s of CPU on 12,928 characters). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15: this law, with its limits.",
    limits:
      "How many extra rounds a note needs is measured on the histories, not derived: with n words behind the cookie, the decoded readings take more in n + 1 rounds (n up to 5, in each escaping), so a note reaches a text that redaction leaves as it is within REDACTION_ROUNDS_MAX extra rounds when n is at most 1, and the model expects that text there. From n = 2 on, both answers keep the law. Only such notes: which other texts fail closed is not promised; none of 360,000 texts of the other laws and none of 155,997 escaped repository chunks does. A text that fails closed is no longer JSON, even where it was.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: unsettledHistory,
    runs: 100,
    fixedSeeds: [1],
    states: [...ESCAPINGS, SETTLES, UNSETTLED],
    constructed: ESCAPINGS.flatMap((escaping, index) => [
      {
        name: `two words, ${escaping}`,
        enters: [escaping, UNSETTLED],
        build: (): UnsettledHistory => ({ leads: [], words: 2, escaping: index }),
      },
      {
        name: `one word below a prose line, ${escaping}`,
        enters: [escaping, SETTLES],
        build: (): UnsettledHistory => ({ leads: [PROSE[0]], words: 1, escaping: index }),
      },
    ]),
  },
  resolve: resolveUnsettled,
  reached: (plan) => [plan.escaping, plan.words <= SETTLING_WORDS_MAX ? SETTLES : UNSETTLED],
  // The model: whether the note settles within the bound (the limits' measured rounds), and its
  // prose lines as the escaping wrote them.
  model: (plan) => ({
    settles: plan.words <= SETTLING_WORDS_MAX,
    prose: plan.leads.map((line) => escapedInside(line, ESCAPED_TEXT[plan.escaping].layers)),
    escaping: plan.escaping,
  }),
  driver: (plan, observe) => {
    const redaction = attempt(() => redactSecretLike(plan.note));
    observe(NOTE, redaction);
    if ("returned" in redaction && typeof redaction.returned === "string") {
      const output = redaction.returned;
      observe(
        ITS_OUTPUT,
        attempt(() => redactSecretLike(output))
      );
    }
  },
  check: (_plan, observations, expected) => {
    const law = "unsettled text fails closed";
    const redaction = returnedOrThrew<unknown>(observations, NOTE, law);
    if ("verdict" in redaction) return redaction.verdict;
    const output = redaction.value;
    if (typeof output !== "string")
      return violation(NOTE, `the note ${expected.escaping} came back as no text`, law);
    if (output === REDACTED_MARK)
      return expected.settles
        ? violation(
            NOTE,
            `the note ${expected.escaping} settles within the bound and came back as ${REDACTED_MARK} alone`,
            law
          )
        : pass;
    const again = returnedOrThrew<string>(observations, ITS_OUTPUT, law);
    if ("verdict" in again) return again.verdict;
    if (again.value !== output)
      return violation(
        ITS_OUTPUT,
        `a second redaction of the note ${expected.escaping} changes ${JSON.stringify(output)} to ${JSON.stringify(again.value)}`,
        law
      );
    const lost = expected.prose.find((line) => !output.includes(line));
    return lost === undefined
      ? pass
      : violation(
          NOTE,
          `the prose line ${JSON.stringify(lost)} did not come back as the escaping wrote it`,
          law
        );
  },
  calibrations: [
    {
      name: "the text the bound stopped at comes back, and a second redaction changes it",
      law: "unsettled text fails closed",
      history: { constructed: "two words, escaped once" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === NOTE
            ? { ...observation, value: { returned: STOPPED_AT_THE_BOUND } }
            : observation.checkpoint === ITS_OUTPUT
              ? { ...observation, value: { returned: SETTLED_CHAIN } }
              : observation
        ),
    },
    {
      name: "a note that settles within the bound comes back as `[redacted]`",
      law: "unsettled text fails closed",
      history: { constructed: "one word below a prose line, escaped once" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === NOTE || observation.checkpoint === ITS_OUTPUT
            ? { ...observation, value: { returned: REDACTED_MARK } }
            : observation
        ),
    },
    {
      name: "a prose line is lost",
      law: "unsettled text fails closed",
      history: { constructed: "one word below a prose line, escaped once" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === NOTE || observation.checkpoint === ITS_OUTPUT
            ? { ...observation, value: { returned: SETTLED_CHAIN } }
            : observation
        ),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "no throw": every string.
// ---------------------------------------------------------------------------------------------

interface AnyTextHistory {
  previous: string;
  updated: string;
  cap: number;
  cut: boolean;
}
const DECODED_READ_ON = "cookie value that the decoded reading reads on";
// Any string: whole pieces, any code point, and the halves of surrogate pairs on their own.
const anyText = fc.string({
  unit: fc.oneof(
    fc.constantFrom(...PIECES),
    fc.constantFrom("\ud800", "\udfff"),
    fc.string({ unit: "binary", maxLength: 1 })
  ),
  maxLength: 40,
});

oracleProperty({
  id: "memory-redaction-no-throw",
  owns: [
    "src/node/services/memorySecretRedaction.ts#redactSecretLike",
    "src/node/services/memorySecretRedaction.ts#redactWithinCap",
    "src/node/services/memorySecretRedaction.ts#containsSecretLike",
    "src/node/services/memorySecretRedaction.ts#addsSecretLike",
  ],
  law: {
    statement:
      "For every string (and every pair of strings, and every cap), redactSecretLike, redactWithinCap, containsSecretLike and addsSecretLike return without throwing.",
    authority:
      "Their signatures return a string or a boolean for every string; the module's JSDoc says the guard runs on model-supplied text.",
    limits: "Strings of at most 40 pieces; caps up to 200.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: fc.record({
      previous: anyText,
      updated: anyText,
      cap: fc.nat({ max: 200 }),
      cut: fc.boolean(),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: ["lone surrogate", "bare Bearer over a key", DECODED_READ_ON],
    constructed: [
      // Only the decoded reading sees the double quotes, and it takes one more word each time the
      // output is read: redactSecretLike's rounds stop at their bound. The text is 30 pieces.
      {
        name: "a double-quoted cookie that the decoded reading reads on one word per round",
        enters: [DECODED_READ_ON],
        build: (generated: AnyTextHistory): AnyTextHistory => ({
          ...generated,
          updated: JSON.stringify(`${UNSETTLED_HEAD}${DECODED_READ_ON_WORD.repeat(2)}`),
        }),
      },
      {
        // Main's `Bearer` read (memorySecretRedaction.ts, MAIN_READS) takes the key as its token,
        // which the redaction's own `Bearer` read leaves for the key pass.
        name: "a bare Bearer over a key",
        enters: ["bare Bearer over a key"],
        build: (generated: AnyTextHistory): AnyTextHistory => ({
          ...generated,
          previous: "Bearer\npassword=x",
          updated: `Bearer\npassword=y${generated.updated}`,
        }),
      },
      {
        name: "a lone surrogate after a key",
        enters: ["lone surrogate"],
        build: (generated: AnyTextHistory): AnyTextHistory => ({
          ...generated,
          updated: `password=\ud800${generated.updated}`,
        }),
      },
    ],
  },
  reached: (plan) => [
    ...(/[\ud800-\udfff]/.test(plan.previous + plan.updated) ? ["lone surrogate"] : []),
    ...(/Bearer\s+password=/.test(plan.updated) ? ["bare Bearer over a key"] : []),
    ...(plan.updated.includes(JSON.stringify(DECODED_READ_ON_WORD).slice(1, -1))
      ? [DECODED_READ_ON]
      : []),
  ],
  // The model: every call returns.
  model: () => null,
  driver: (plan, observe) => {
    observe(
      "redactSecretLike",
      attempt(() => redactSecretLike(plan.updated))
    );
    observe(
      "redactWithinCap",
      attempt(() => redactWithinCap(plan.updated, plan.cap, { cut: plan.cut }))
    );
    observe(
      "containsSecretLike",
      attempt(() => containsSecretLike(plan.updated))
    );
    observe(
      "addsSecretLike",
      attempt(() => addsSecretLike(plan.previous, plan.updated))
    );
  },
  check: (_plan, observations) => {
    for (const checkpoint of [
      "redactSecretLike",
      "redactWithinCap",
      "containsSecretLike",
      "addsSecretLike",
    ]) {
      const result = returnedOrThrew<unknown>(observations, checkpoint, "no throw");
      if ("verdict" in result) return result.verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "the guard throws",
      law: "no throw",
      history: { constructed: "a lone surrogate after a key" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "addsSecretLike"
            ? { ...observation, value: { threw: "Error: boom" } }
            : observation
        ),
    },
  ],
});
