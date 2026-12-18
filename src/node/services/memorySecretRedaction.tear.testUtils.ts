// The documented credential shapes of memorySecretRedaction.ts, the table of the retired
// tests/oracles/memorySecretRedaction.oracle.ts (lines 211-232 and 233-711 at d85ee36), which keeps
// the findings of "secrets go" and "ordinary text stays", and the note generators of the rules.
import { gen } from "@anomaly/tear/pbt";

export interface Shape {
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
export const SHAPES: readonly Shape[] = [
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
  // behind it (#8791).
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
const shapeNamed = (name: string): number => SHAPES.findIndex((shape) => shape.name === name);
export const COOKIE_BEHIND_KEYS = [
  "cookie header behind a key's value of punctuation in a JSON string",
  "cookie header behind a key's value of punctuation with a pair at the end of its line",
];
export const COOKIE_BEHIND_KEY: ReadonlySet<number> = new Set(COOKIE_BEHIND_KEYS.map(shapeNamed));

// The note generators of memorySecretRedaction.tear.test.ts, shared with the bounded test.
// Secret bodies without lowercase vowels, so no run of one spells a word of a line or the marker.
export const SECRET_CHARS = "BCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789";
export const SYMBOLS = "!#$%+?^@(";
export const PROSE = [
  "Notes from the deploy run.",
  "The deploy token lives in 1Password under CI deploy.",
  "Rotate every password each quarter.",
  "Token budgets reset each turn; max_tokens: 4096.",
  "See `make deploy` and `make test`.",
  "| deploy token | 1Password |",
  "- [ ] rotate the signing key",
  "1. Run make deploy.",
  "## Deploy",
  "> The signature check runs in CI.",
  '{"region": "us-east-1", "retries": 3}',
  '{"a":1,',
  "\u001b[32mPASS\u001b[0m smoke tests",
  "https://h.test/p?sv=1&se=2",
  "",
  'Run `say "hi"` first.',
  "It's in the team vault, isn't it?",
  "Use (parens), [brackets] and {braces}.",
  "Clear the cookie jar before each run.",
  "A literal \\n and \\t in text.",
];
// Ordinary lines that main's guard refuses (decision 2026-12-04, Option B): they stay, the guards refuse.
export const REFUSED_ORDINARY = [
  'Set "API_KEY=" before deploy.',
  "Leave 'token:' empty for local runs.",
  'Export "GITHUB_TOKEN=" in CI.',
  "Use `DB_PASSWORD=` from the team vault.",
  "**Token:** rotate monthly.",
  "~~secret:~~ moved to the vault",
  "Fill in <API_KEY=> later.",
];
// A key whose value is left out, at the end of a note (decision 2026-12-03).
export const KEY_AT_END = [
  "## Deploy token:",
  "API_KEY=",
  "Set the password =",
  "The scheme is Bearer",
];
// A credential shape glued to a word stays readable (law "ordinary text stays").
export const WORD_GLUES = ["x", "_", "9"];
export const GLUED = [
  ...["openai key", "github token", "slack token", "aws key", "stripe key", "bearer"].flatMap((n) =>
    WORD_GLUES.map((g) => [g, n] as const)
  ),
  ...["jwt", "cookie header", "set-cookie header"].flatMap((n) =>
    [...WORD_GLUES, "-"].map((g) => [g, n] as const)
  ),
].map(
  ([g, n]) =>
    (s: string) =>
      g +
      SHAPES.find((x) => x.name === n)!.render(
        n === "jwt" ? `${s.slice(0, 8)}.${s.slice(8, 16)}.${s.slice(16)}` : s
      )
);
export const GLUED_CHARS = "AEIOUaeiou";
export const LEADS = ["", "- ", "> ", "(", "`", "* "];
// "secrets go" also indents a line (a YAML value under a key that ends the line above).
export const ALL_LEADS = [...LEADS, "\t", "  "];
export const enc = (t: string, layers: number) => {
  for (let i = 0; i < layers; i++) t = JSON.stringify(t);
  return t;
};
export const runsOf = (s: string) =>
  Array.from({ length: Math.max(0, s.length - 5) }, (_, i) => s.slice(i, i + 6));
export const leaked = (out: string, secrets: string[]) =>
  secrets.flatMap(runsOf).find((r) => out.includes(r));

export function secretFor(shape: Shape, body: string, index: number): string {
  const tag = [0, 1, 2, 3]
    .map((d) => "BCDFGHJKLMNPQRSTVWXZ"[Math.floor(index / 20 ** d) % 20])
    .join("");
  if (shape.name === "aws key") return (body.toUpperCase().slice(0, 12) + tag).padEnd(16, "7");
  if (shape.name === "jwt")
    return `${body.slice(0, 8)}${tag}.${body.slice(8, 16)}.${body.slice(16)}`;
  if (shape.name === "password pair of symbols")
    return (
      [...body].map((c) => SYMBOLS[SECRET_CHARS.indexOf(c) % SYMBOLS.length]).join("") +
      [...tag].map((c) => SYMBOLS["BCDFGHJKLMNPQRSTVWXZ".indexOf(c) % SYMBOLS.length]).join("")
    );
  return body + tag;
}
export const body = gen.stringOf(gen.constantFrom(...SECRET_CHARS), {
  minLength: 24,
  maxLength: 32,
});
export type Line =
  | { kind: "prose"; i: number }
  | { kind: "cred"; s: number; body: string; lead: number };
export const ANY_ORDINARY = [...PROSE, ...REFUSED_ORDINARY, ...KEY_AT_END];
export const line = gen.oneOf(
  gen.int({ min: 0, max: PROSE.length - 1 }).map((i): Line => ({ kind: "prose", i })),
  gen
    .record({
      s: gen.int({ min: 0, max: SHAPES.length - 1 }),
      body,
      lead: gen.int({ min: 0, max: LEADS.length - 1 }),
    })
    .map((r): Line => ({ kind: "cred", ...r }))
);
export interface Planned {
  text: string;
  secret?: string;
  shape?: Shape;
  lead?: string;
}
/** A line as a note of `layers` JSON layers writes it; `index` tags its secret. */
export function planLine(l: Line, index: number, layers: number): Planned {
  if (l.kind === "prose") return { text: l.i < 0 ? ANY_ORDINARY[-1 - l.i] : PROSE[l.i] };
  const shape = SHAPES[l.s];
  const secret = secretFor(shape, l.body, index);
  const render = layers > 0 && shape.escaped ? shape.escaped : shape.render;
  const lead = l.lead < 0 ? ALL_LEADS[-1 - l.lead] : LEADS[l.lead];
  return { text: lead + render(secret), secret, shape, lead };
}
export function plan(lines: Line[], layers: number): Planned[] {
  return lines.map((l, index) => planLine(l, index, layers));
}

// The one shape whose value, in a note escaped twice, reads on past its line into the lines below
// it, up to the quote before a curl cookie's header name (the oracle's readsOnBelow), and the curl
// cookie whose single-quoted argument opens right before that name.
export const READS_ON_BELOW =
  "single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote";
export const NAME_AT_ARGUMENT_QUOTE =
  "single-quoted curl cookie holding a key whose quoted value opens at the close of a segment glued behind its argument's close";
/**
 * The secrets that "secrets go" does not promise (its limit, the oracle's unpromisedSecrets): a curl
 * cookie whose single-quoted argument opens right before the header's name, on a line below
 * READS_ON_BELOW in a note escaped twice. The value above closes at that quote and takes the
 * header's name, so the curl cookie's value stays, as on main (#8356's class). Everywhere else such
 * a curl cookie's value must go.
 */
export function unpromisedSecrets(lines: readonly Planned[], layers: number): string[] {
  const unpromised: string[] = [];
  let open = false;
  for (const line of lines) {
    if (!line.shape || line.secret === undefined) continue;
    if (open && line.shape.nameAtArgumentQuote === true) unpromised.push(line.secret);
    open ||= layers === 2 && line.shape.name === READS_ON_BELOW;
  }
  return unpromised;
}
export const note = gen.record({
  lines: gen.array(line, { minLength: 1, maxLength: 6 }),
  layers: gen.int({ min: 0, max: 2 }),
});
export const anyLine = gen.oneOf(
  gen
    .int({ min: 0, max: ANY_ORDINARY.length - 1 })
    .map((i): Line => ({ kind: "prose", i: -1 - i })),
  gen
    .record({
      s: gen.int({ min: 0, max: SHAPES.length - 1 }),
      body,
      lead: gen.int({ min: 0, max: ALL_LEADS.length - 1 }),
    })
    .map((r): Line => ({ kind: "cred", ...r, lead: -1 - r.lead }))
);
export const anyNote = gen.record({
  lines: gen.array(anyLine, { minLength: 1, maxLength: 8 }),
  layers: gen.int({ min: 0, max: 2 }),
});

// The limits of "guards agree on edits" over JSON-escaped files, computed from a file's raw text
// (its lines before JSON.stringify writes them).

// A key name of the key patterns, its separator behind it.
const KEY_NAME =
  /[\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential|authorization)[\w-]*[ \t]*[:=]/i;
// A key and its quoted value on one line: the name, the quote, the value's text, the closing quote.
const KEY_QUOTED_VALUE = new RegExp(`${KEY_NAME.source}[ \\t]*(["'])((?:(?!\\1).)*)\\1`, "gi");

/**
 * The lines of a JSON-escaped file whose keys inside a quoted value the key pass skips (the new
 * limit of "guards agree on edits"): below a line where a key's quoted value holds a key name, the
 * inner key's value opens at the outer value's closing quote, and no such quote follows on that
 * line, so it reads on over the escaped line breaks to the next line that holds that quote. Each
 * line it covers on the way, up to that line, that holds a key's quoted value with a key name in
 * it is one such line.
 */
export function skippedInnerKeyLines(rawFile: string): string[] {
  const lines = rawFile.split("\n");
  const skipped: string[] = [];
  const holdsInnerKey = (line: string) =>
    [...line.matchAll(KEY_QUOTED_VALUE)].some((m) => KEY_NAME.test(m[2]));
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(KEY_QUOTED_VALUE)) {
      if (!KEY_NAME.test(m[2])) continue;
      const quote = m[1];
      if (lines[i].slice(m.index + m[0].length).includes(quote)) continue;
      const close = lines.findIndex((line, j) => j > i && line.includes(quote));
      if (close === -1) continue;
      for (let k = i + 1; k < close; k++) if (holdsInnerKey(lines[k])) skipped.push(lines[k]);
      const head = lines[close].slice(0, lines[close].indexOf(quote));
      if (holdsInnerKey(head)) skipped.push(lines[close]);
    }
  }
  return skipped;
}

/**
 * Whether the new limit excuses a refused edit of two JSON-escaped files: the edit ends such a
 * read-on over a line that updated still holds, so the key pass takes a value there that it
 * skipped in previous. Raw files never.
 */
export function readOnOverEscapedBreaks(
  previous: string,
  updated: string,
  layers: number
): boolean {
  if (layers === 0) return false;
  const stillSkipped = skippedInnerKeyLines(updated);
  const lines = updated.split("\n");
  return skippedInnerKeyLines(previous).some(
    (line) => lines.includes(line) && !stillSkipped.includes(line)
  );
}
