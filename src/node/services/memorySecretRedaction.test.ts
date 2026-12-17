import { describe, expect, it } from "bun:test";
import { join } from "node:path";

import {
  addsSecretLike,
  containsSecretLike,
  REDACTION_LOOKAHEAD_CHARS,
  redactSecretLike,
  redactWithinCap,
} from "./memorySecretRedaction";

const MODULE_PATH = join(import.meta.dir, "memorySecretRedaction");
const CHILD_TIMEOUT_MS = 20_000;
const CHILD_TEST_TIMEOUT_MS = 2 * CHILD_TIMEOUT_MS;

type GuardCall = ["containsSecretLike", string] | ["addsSecretLike", string, string];

/**
 * The answers of the guards, asked in a child process that is killed after `CHILD_TIMEOUT_MS`. A
 * guard that never returns would hang this run: bun cannot stop a synchronous loop at a test's time
 * limit. The child dies instead, and the assertions here fail.
 */
function answersFromChild(calls: GuardCall[]): unknown {
  const script = `import * as guards from ${JSON.stringify(MODULE_PATH)};
const calls = ${JSON.stringify(calls)};
console.log(JSON.stringify(calls.map(([name, ...args]) => guards[name](...args))));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  expect({ timedOut: child.exitedDueToTimeout ?? false, exitCode: child.exitCode }).toEqual({
    timedOut: false,
    exitCode: 0,
  });
  return JSON.parse(child.stdout.toString());
}

// The timing rows in this file compare CPU time, not wall-clock time. Wall-clock time also counts
// the time other processes keep the CPU from this one, so a loaded host, or a second test run on
// the same CPU, stretched a 66 ms scan past its 100 ms budget, and the mutation gate dropped the
// whole file at its baseline. CPU time is the process's own, and it stayed within 7% when two runs
// shared one CPU. A budget alone is not enough: the slowest linear scan takes about 90 ms, so a
// budget low enough to catch a regression on the faster ones would fail it. Each row therefore
// also runs its text at a half, a quarter and an eighth of its size, and checks how the cost per
// character grows from each size to the next.
//
// A smaller text must keep the shape of the row. A slice of the text drops what the row ends with
// (a quote after a backslash run, a trailing space that ends a run before the window's end, a dot
// and the payload after it), so the cost of a regression that needs that ending shows at the full
// size only and the growth check is blind to it. Every row therefore builds its text at each size
// (`TextAt`, `repeated`), and no row is cut by a slice.
//
// One ratio against the first eighth does not work. Bun 1.4 runs a regex about 70 times cheaper
// per character on a text shorter than some length (near 65,000 characters for the cookie rows,
// near 35,000 for the escaped runs), so the eighth of a long text looks cheap and the whole text
// 3 to 28 times costlier per character, with no quadratic scan involved: CI failed two rows on it
// at 3.6 and 3.2. That jump sits at one size, so it hits one of the three doublings. A quadratic
// scan hits all three, so the median of the three growths tells the two apart. The floor below
// means a quadratic cost under about 13 ms at the full size passes unseen, and so does a cost that
// grows at one doubling only, up to the ceiling.
const SCAN_SIZE_DIVISORS = [8, 4, 2, 1];
// Past this, a scan fails whatever its growth: the slowest linear scan takes about a third of it,
// and the regressions this guards cost seconds.
const SCAN_CPU_CEILING_MS = 300;
// How much the cost per character grows when the text doubles: 1 for a linear scan (1.40 at most
// over 780 measurements on Bun 1.4.3, 1.36 over 720 on Bun 1.3.14), 2 for a quadratic one.
const SCAN_GROWTH_PER_DOUBLING_LIMIT = 1.6;
// A cut that costs less than this is mostly timer and allocation noise. Bun 1.4 measured growths
// up to 1.9 on linear scans with no floor, and up to 1.65 with a floor of 0.25.
const SCAN_CPU_FLOOR_MS = 1;
// Bun's default per-test timeout is 5 s of wall-clock time, and a row times CPU, so it must not be
// the limit: a loaded host stretched the slowest rows to 4.8 s with four copies of this file on
// one CPU. The ceiling and the growth limit are what fail a row.
const SCAN_TEST_TIMEOUT_MS = 30_000;

function cpuMilliseconds(run: () => void): number {
  const before = process.cpuUsage();
  run();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

/**
 * The least CPU time of up to `runs` runs. One run can be slow for no fault of the scan: a 50 ms
 * scan once measured 350 ms (the process's CPU time counts all its threads). So the runs stop
 * early only when the first two are both past the ceiling, which a quadratic scan does every
 * time, and a failing test does not repeat for long.
 */
function bestCpuMilliseconds(run: () => void, runs: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < runs; attempt++) {
    const cpuMs = cpuMilliseconds(run);
    best = Math.min(best, cpuMs);
    if (attempt >= 1 && best >= SCAN_CPU_CEILING_MS) break;
  }
  return best;
}

/** A row's text at a fraction of its full size (1 is the full text), in the row's own shape. */
type TextAt = ((fraction: number) => string) & {
  /** The fraction whose cost the ceiling judges: the full text, unless the row says otherwise. */
  ceilingAt?: number;
};

/**
 * `textAt` with the ceiling judging half of its full text. A row whose note is read more than once
 * costs near the ceiling at a size where a quadratic cost barely shows in the growth, so its growth
 * is measured on texts up to twice that size, where it does.
 */
const ceilingAtHalf = (textAt: TextAt): TextAt =>
  Object.assign((fraction: number) => textAt(fraction), { ceilingAt: 1 / 2 });

/** `head`, `count` repeats of `unit` and then `tail`, at a fraction of the repeats. */
const repeated =
  (unit: string, count: number, ends: { head?: string; tail?: string } = {}): TextAt =>
  (fraction) =>
    `${ends.head ?? ""}${unit.repeat(Math.round(count * fraction))}${ends.tail ?? ""}`;

/** `count` JSON strings, each a key with a value of its own, each behind a comma. */
function keyStrings(count: number): string {
  return Array.from(
    { length: Math.round(count) },
    (_, index) => `"token: ${index.toString(36)}", `
  ).join("");
}

/**
 * The CPU time of the text the ceiling judges, and the median growth of the cost per character per
 * doubling.
 */
function measureScan(
  scan: (text: string) => unknown,
  textAt: TextAt
): { judgedMs: number; growth: number } {
  const parts = SCAN_SIZE_DIVISORS.map((divisor) => textAt(1 / divisor));
  const timesMs = parts.map((part, i) => {
    scan(part);
    return bestCpuMilliseconds(() => scan(part), SCAN_SIZE_DIVISORS[i] >= 4 ? 5 : 3);
  });
  // Each size is about twice the one before, and the cost per character grew by this much.
  const growths = timesMs
    .slice(1)
    .map(
      (next, i) =>
        next / parts[i + 1].length / (Math.max(timesMs[i], SCAN_CPU_FLOOR_MS) / parts[i].length)
    )
    .sort((a, b) => a - b);
  const judged = SCAN_SIZE_DIVISORS.indexOf(1 / (textAt.ceilingAt ?? 1));
  // Four sizes give three growths, so the middle one is the median.
  return { judgedMs: timesMs[judged], growth: growths[Math.floor(growths.length / 2)] };
}

/**
 * Fails when `scan` costs more than linear time as the text grows, or 300 ms or more on the text
 * the ceiling judges. The growth comes first: it does not depend on the host's load.
 */
function expectLinearScan(scan: (text: string) => unknown, textAt: TextAt): void {
  const { judgedMs, growth } = measureScan(scan, textAt);
  expect(growth).toBeLessThan(SCAN_GROWTH_PER_DOUBLING_LIMIT);
  expect(judgedMs).toBeLessThan(SCAN_CPU_CEILING_MS);
}

/** The six-character runs of `secret` that `text` shows. */
const runsShown = (text: string, secret: string): string[] =>
  Array.from({ length: secret.length - 5 }, (_, at) => secret.slice(at, at + 6)).filter((run) =>
    text.includes(run)
  );

describe("redactSecretLike", () => {
  const FAKE = {
    github: `gho_${"Q7w3".repeat(9)}`,
    pat: `github_pat_${"A1b2".repeat(8)}`,
    slack: "xoxb-1234567890-abcdefghij",
    aws: "AKIAABCDEFGHIJKLMNOP",
    openai: `sk-${"k3J9".repeat(6)}`,
    bearer: "tok_live_abcdefghijklmnop",
    jwt: `eyJ${"h".repeat(12)}.eyJ${"p".repeat(12)}.${"s".repeat(12)}`,
    stripeLive: `sk_live_${"4eC3".repeat(6)}`,
    stripeTest: `sk_test_${"9aZ1".repeat(6)}`,
    stripeRestricted: `rk_live_${"7qW2".repeat(6)}`,
    gitlab: `glpat-${"x9Y8".repeat(5)}`,
    google: `AIza${"Sy7_".repeat(8)}abc`,
    npm: `npm_${"Ab3d".repeat(9)}`,
    slackHook: `T${"0".repeat(8)}/B${"1".repeat(8)}/${"Xz9k".repeat(6)}`,
    urlPassword: "s3cr3t-pw",
    signature: "Zk3%2Bq9Lw%2FPd7%3D",
    sharedAccessKey: "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MCtB/xYz+Q==",
  };
  const SERVICE_BUS =
    "Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey";

  it.each([
    ["a GitHub OAuth token", `token in env: ${FAKE.github}`, FAKE.github],
    ["a fine-grained GitHub token", `using ${FAKE.pat}`, FAKE.pat],
    ["a Slack token", `slack ${FAKE.slack}`, FAKE.slack],
    ["an AWS access key id", `id ${FAKE.aws}`, FAKE.aws],
    ["an OpenAI-style key", `key ${FAKE.openai}`, FAKE.openai],
    ["a bearer header", `Authorization: Bearer ${FAKE.bearer}`, FAKE.bearer],
    ["a JWT", `jwt ${FAKE.jwt}`, FAKE.jwt],
    ["an env assignment", "DB_PASSWORD=hunter2 npm start", "hunter2"],
    ["a quoted JSON pair with spaces", '{"client_secret": "two words here"}', "two words"],
    [
      "a JSON pair inside an escaped string",
      String.raw`{"out":"{\"api_key\": \"abc123xyz\"}"}`,
      "abc123xyz",
    ],
    ["a YAML pair", "password: s3cret-value\nname: demo", "s3cret-value"],
    // The outer key must not take the nested key's name as its value.
    ["a YAML pair nested under a key", "token:\n  api_key: s3cret-value", "s3cret-value"],
    ["a nested pair with blanks around its separator", "secret:\n  DB_PASSWORD = s3cret", "s3cret"],
    ["a pair indented under Bearer", "Bearer\n  client_secret:s3cret-value", "s3cret-value"],
    // A key that ends its line takes the next line's first word as its value, as main reads it,
    // whatever follows the word on that line.
    ["a value alone on the line under its key", "password:\nhunter2-correct-horse", "hunter2"],
    ["a value and a comment under its key", "password:\nhunter2pw # rotate monthly", "hunter2"],
    ["a value and a command under its key", "password:\nhunter2pw; echo done", "hunter2"],
    ["a token alone on the line under Bearer", "Bearer\ns3cret-value-123", "s3cret-value"],
    // The next line's first word is a key behind punctuation, so it is no value of the key above.
    [
      "a key pair behind punctuation under a key",
      "password=\n(API_KEY: s3cret-value",
      "s3cret-value",
    ],
    // On the key's own line a key name glued to the value is the value's text, not a nested key.
    ["a key name glued to a value", "password=hunter2_api_key:", "hunter2"],
    ["a key name glued to a value over a line", "password=hunter2_api_key:\nnotes", "hunter2"],
    ["a key name glued to a Bearer token", "Bearer abcdefgh-api_key:\nnotes", "abcdefgh"],
    // A quoted key may end in a separator; its value follows its own `:`.
    ["a JSON key that ends in a separator", '{"password=":"hunter2"}', "hunter2"],
    // A shell word goes on through a quoted run glued to it, behind markup too.
    ["a shell value glued behind markup", 'password=_"hunter2"', "hunter2"],
    ["a shell value glued behind a word", "password=ab'hunter2'cd", "hunter2"],
    ["a quoted key that ends in a separator", "{'token:' = 'hunter2'}", "hunter2"],
    // Symbols alone are a value; only Markdown's structure and a placeholder are not.
    ["a password of symbols alone", "password=!@#$%^*", "!@#$%^*"],
    ["a basic auth header", "authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
    [
      "a PEM private key",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA",
    ],
    [
      "a PGP private key block",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQdGBF4hBkcBEADdzx3k\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----",
      "lQdGBF4hBkcBEADdzx3k",
    ],
    [
      "an unterminated PGP private key block",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBF4hBkcBEADdzx3k",
      "lQdGBF4hBkcBEADdzx3k",
    ],
    [
      "an Azure storage connection string",
      "DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=Eby8vdM02xNOcqFlqUwJ+PEx/3x==;EndpointSuffix=core.windows.net",
      "Eby8vdM02xNOcqFlqUwJ+PEx/3x==",
    ],
    ["an account key in a JSON pair", '{"accountKey": "Eby8vdM02xNOc"}', "Eby8vdM02xNOc"],
    [
      "a Service Bus connection string with the key in the middle",
      `${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey};EntityPath=orders`,
      FAKE.sharedAccessKey,
    ],
    [
      "a Service Bus connection string that ends in the key",
      `${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey}`,
      FAKE.sharedAccessKey,
    ],
    [
      "a Service Bus connection string in an environment line",
      `AZURE_SERVICEBUS_CONNECTION_STRING=${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey}\nPORT=8080`,
      FAKE.sharedAccessKey,
    ],
    [
      "a Service Bus connection string in a quoted environment value",
      `export EVENTHUB_CONNECTION_STRING="${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey};EntityPath=hub"`,
      FAKE.sharedAccessKey,
    ],
    [
      "a Service Bus connection string in a JSON value",
      JSON.stringify({
        connectionString: `${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey}`,
      }),
      FAKE.sharedAccessKey,
    ],
    [
      "a Service Bus connection string in JSON that a tool printed as JSON",
      JSON.stringify({
        out: JSON.stringify({ cs: `${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey}` }),
      }),
      FAKE.sharedAccessKey,
    ],
    [
      "a shared access key in a JSON pair",
      JSON.stringify({ SharedAccessKey: FAKE.sharedAccessKey, SharedAccessKeyName: "root" }),
      FAKE.sharedAccessKey,
    ],
    [
      "a shared access key in snake case",
      `shared_access_key: ${FAKE.sharedAccessKey}`,
      FAKE.sharedAccessKey,
    ],
    ["a bearer assignment", "curl -d bearer=abc123def456 https://example.com", "abc123def456"],
    ["a bearer JSON pair", '{"bearer": "abc123def456"}', "abc123def456"],
    [
      "an unterminated PEM private key",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg",
      "MIIEvQIBADANBg",
    ],
    [
      "an unterminated quoted value",
      '{"password": "unterminated-secret-va',
      "unterminated-secret-va",
    ],
    [
      "URL userinfo",
      `clone https://deploy:${FAKE.urlPassword}@git.example.com/org/repo.git`,
      FAKE.urlPassword,
    ],
    [
      "URL userinfo with an empty user",
      `redis://:${FAKE.urlPassword}@cache:6379/0`,
      FAKE.urlPassword,
    ],
    ["a live Stripe key", `STRIPE=${FAKE.stripeLive}`, FAKE.stripeLive],
    ["a test Stripe key", `using ${FAKE.stripeTest}`, FAKE.stripeTest],
    ["a restricted Stripe key", `using ${FAKE.stripeRestricted}`, FAKE.stripeRestricted],
    ["a GitLab token", `glab auth ${FAKE.gitlab}`, FAKE.gitlab],
    ["a Google API key", `maps ${FAKE.google}`, FAKE.google],
    ["an npm token", `//registry.npmjs.org/:_authToken ${FAKE.npm}`, FAKE.npm],
    [
      "a Slack webhook URL",
      `curl https://hooks.slack.com/services/${FAKE.slackHook}`,
      FAKE.slackHook,
    ],
    [
      "a bracketed environment assignment",
      'os.environ["API_KEY"] = "abc123xyz-value"',
      "abc123xyz-value",
    ],
    ["a bracketed single-quoted assignment", "env['DB_PASSWORD']= 'hunter2x'", "hunter2x"],
    [
      "a bracketed assignment in JSON-escaped text",
      String.raw`{"c":"cfg[\"token\"] = \"zz9plural\""}`,
      "zz9plural",
    ],
    [
      "an Azure SAS signature",
      `https://acct.blob.core.windows.net/c/b?sv=2022-11-02&se=2030-01-01&sig=${FAKE.signature}&sp=r`,
      FAKE.signature,
    ],
    [
      "a signature parameter",
      `https://files.example.com/d?expires=99&signature=${FAKE.signature}`,
      FAKE.signature,
    ],
    [
      "an AWS presigned URL signature",
      `https://b.s3.amazonaws.com/k?X-Amz-Expires=60&X-Amz-Signature=${FAKE.signature}`,
      FAKE.signature,
    ],
    [
      "a Google signed URL signature",
      `https://storage.googleapis.com/b/o?X-Goog-Expires=60&X-Goog-Signature=${FAKE.signature}`,
      FAKE.signature,
    ],
    [
      "a signature parameter in any letter case",
      `https://h.example.com/p?SIG=${FAKE.signature}`,
      FAKE.signature,
    ],
    [
      "a signature parameter after an XML-escaped ampersand",
      `<Url>https://h.example.com/p?se=1&amp;sig=${FAKE.signature}&amp;sp=r</Url>`,
      FAKE.signature,
    ],
    [
      "a signed URL inside a JSON-escaped string",
      JSON.stringify({ url: `https://h.example.com/p?a=1&sig=${FAKE.signature}` }),
      FAKE.signature,
    ],
  ])("redacts %s", (_label, text, secret) => {
    const redacted = redactSecretLike(text);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain("[redacted]");
  });

  // A key's quoted value that its line leaves open reads on into the next line. Read whole, it took
  // the name of a key on that line and left the key's value readable (#8356). The value goes either
  // way, and so does the rest of a multi-line value behind a line that holds a key.
  describe("a key's quoted value left open above a line that holds a key", () => {
    const SECRET = "SECRETVALUE1234567890ABCD";
    it.each([
      ["a JSON value that starts with a delimiter", `password="\n{"password": ", ${SECRET}"}`],
      ["a JSON key that ends in a separator", `api_key: "\n{"password=": "${SECRET}"}`],
      [
        "a cookie header behind a key's value of punctuation in a JSON string",
        `password='\n{"output": "password=:'Cookie:\\n${SECRET}"}`,
      ],
      [
        "a curl cookie whose argument opens right before the header's name",
        `token='\ncurl -H 'Cookie:''password='\\n'' ${SECRET}`,
      ],
      ["a CRLF line ending", `password="\r\n{"password": ", ${SECRET}"}`],
      ["a backslash before the line break", `password="abc\\\n{"password": ", ${SECRET}"}`],
      ["a JSON-escaped quote", `password=\\"\n{\\"password\\": \\", ${SECRET}\\"}`],
    ])("redacts the inner value under %s", (_label, text) => {
      const redacted = redactSecretLike(text);
      expect(runsShown(redacted, SECRET)).toEqual([]);
      expect(redacted).toStartWith(text.slice(0, text.search(/[:=]/) + 1));
    });

    // Codex's security review of 0a993ec56d3: ending the value at the key's line left its tail.
    it("redacts a multi-line value whole when a later line holds a key", () => {
      const text = `password="FIRSTSECRET1\nprefix api_key=public INNERSECRET1\nLASTSECRET12" tail`;
      const redacted = redactSecretLike(text);
      for (const secret of ["FIRSTSECRET1", "INNERSECRET1", "LASTSECRET12"])
        expect(runsShown(redacted, secret)).toEqual([]);
      expect(redacted).toBe("password=[redacted] tail");
    });

    // A note that a JSON string holds writes its line breaks as `\n` escapes, and the same value
    // reads over them; U+2028 and U+2029 end a line as a raw break does. A quoted segment glued to
    // an unquoted value (`password=:'`) reads over U+2028 too.
    const asToolResult = (note: string): string => JSON.stringify({ output: note });
    const RAW_NOTES = [
      `password="\n{"password": ", ${SECRET}"}`,
      `api_key: "\n{"password=": "${SECRET}"}`,
      `token='\ncurl -H 'Cookie:''password='\\n'' ${SECRET}`,
      `password=:'\ncurl -H 'Cookie:''auth_token='\\n'' ${SECRET}`,
    ];
    it.each([
      ...RAW_NOTES.flatMap(
        (note): Array<[string, string]> => [
          [`${note.split("\n")[0]} in a JSON string`, asToolResult(note)],
          [
            `${note.split("\n")[0]} in a JSON string escaped twice`,
            asToolResult(asToolResult(note)),
          ],
        ]
      ),
      [
        "an escaped quote in a JSON string",
        `{"output":"api_key:\\"\\n{\\"secret\\": \\"${SECRET}\\"}"}`,
      ],
      [
        "a glued quote over U+2028 and a curl cookie",
        `password=:'\u2028curl -H 'Cookie:''auth_token='\\n'' ${SECRET}`,
      ],
      [
        "a glued quote over U+2028 and a JSON value",
        `auth_token=:"\u2028{"secret": ", ${SECRET}"}`,
      ],
      [
        "a glued quote over U+2029 and a cookie header behind a key",
        `password=:'\u2029{"output": "apiKey=:'Cookie:\\n${SECRET}"}`,
      ],
    ])("redacts the inner value under %s", (_label, text) => {
      expect(runsShown(redactSecretLike(text), SECRET)).toEqual([]);
    });

    // A read that ends a value at every break must not drop what the read that ends it at raw breaks
    // takes: here only the latter reads `api_key`'s value on to the end of the string.
    it("keeps redacting a value that only a read up to raw breaks takes", () => {
      const text = asToolResult(`auth_token: "\nx\u2028api_key: "\nauth_token=:'${SECRET}`);
      expect(runsShown(redactSecretLike(text), SECRET)).toEqual([]);
    });

    // In raw text a quote glued behind a URL's token closes on its own line, so the value reads
    // over no raw line break, and the ordinary line between the two calls stays.
    it("keeps the ordinary line between two URLs' tokens in raw text", () => {
      const text = `open("https://example.com/?token=abc");\nlog("opened");\nopen("https://example.com/?token=");\n`;
      expect(redactSecretLike(text)).toBe(
        `open("https://example.com/?token=[redacted]");\nlog("opened");\nopen("https://example.com/?token=[redacted]`
      );
    });
  });

  // A placeholder of dots is no value to redact, but main's key read takes it, so the guard
  // refuses it as main's does.
  it("keeps a placeholder after a key, which the guard refuses", () => {
    const text = "Set the password = ... before the deploy.";
    expect(redactSecretLike(text)).toBe(text);
    expect(containsSecretLike(text)).toBe(true);
  });

  // The guards count what main's key read takes out, so they refuse at least what main's guard
  // refuses, whatever the rules that leave a value out keep readable.
  describe("refuses at least what main's guard refuses", () => {
    it.each([
      ["a quoted value behind Markdown and a blank", '**Token:** "hunter2"'],
      ["a key's own closing quote", 'Set "API_KEY=" before deploy.'],
      ["Markdown behind a key", "**Token:** rotate monthly."],
      ["a key's own quote, escaped once", JSON.stringify('Set "API_KEY=" before deploy.')],
      // Main's `Bearer` read takes a key on the next line as its token.
      ["a key on the line under a bare Bearer", "Bearer\nAuthorization:"],
    ])("refuses %s", (_label, text) => {
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    it.each([
      ["symbols glued to a quoted marker", 'password="[redacted]"@%^+'],
      ["symbols glued behind a scheme's marker", "Authorization: Bearer [redacted]@%^+"],
      // A comma continues a shell word: Bash assigns `[redacted],hunter2`.
      ["a word after a comma behind a quoted marker", 'password="[redacted]",hunter2'],
    ])("refuses %s, a value behind the marker", (_label, text) => {
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    it("tells symbol values glued to a quoted marker apart", () => {
      expect(addsSecretLike('password="[redacted]"@%^+', 'password="[redacted]"@%^!')).toBe(true);
    });

    it.each([
      ["a marker after a key", "password=[redacted]"],
      ["a marker after a key, escaped once", JSON.stringify("API_KEY: [redacted]")],
    ])("accepts %s, which holds no value", (_label, text) => {
      expect(containsSecretLike(text)).toBe(false);
      expect(addsSecretLike("", text)).toBe(false);
    });

    it("refuses an edit below a key's own quote, whose read runs to the next quote, as main does", () => {
      const note = 'Set "API_KEY=" before deploy.\n';

      expect(addsSecretLike(note, note)).toBe(false);
      expect(addsSecretLike(note, `${note}Notes from the run.\n`)).toBe(true);
    });
  });

  // The value's escaped quote is not its end: what follows it was leaking to the harvest model.
  // Each input is the form `JSON.stringify` makes, once for a tool value and once more for a tool
  // that printed JSON.
  it.each([
    [
      "a JSON-stringified quote",
      JSON.stringify({ password: 'abc"DEF-SUFFIX' }),
      String.raw`{"password":[redacted]}`,
    ],
    [
      "an escaped backslash before the closing quote",
      JSON.stringify({ password: "abc\\", user: "alice" }),
      String.raw`{"password":[redacted],"user":"alice"}`,
    ],
    [
      "an escaped quote and the keys after it",
      JSON.stringify({ password: 'a"b"c', user: "alice" }),
      String.raw`{"password":[redacted],"user":"alice"}`,
    ],
    [
      "a quote inside JSON printed by a tool",
      JSON.stringify({ out: JSON.stringify({ password: 'abc"DEF-SUFFIX', user: "alice" }) }),
      String.raw`{"out":"{\"password\":[redacted],\"user\":\"alice\"}"}`,
    ],
    [
      "an escaped backslash inside JSON printed by a tool",
      JSON.stringify({ out: JSON.stringify({ password: "abc\\", user: "alice" }) }),
      String.raw`{"out":"{\"password\":[redacted],\"user\":\"alice\"}"}`,
    ],
    [
      "a backslash and a quote inside JSON printed by a tool",
      JSON.stringify({ out: JSON.stringify({ password: 'a\\"b', user: "alice" }) }),
      String.raw`{"out":"{\"password\":[redacted],\"user\":\"alice\"}"}`,
    ],
    [
      "an escaped apostrophe",
      String.raw`password = 'it\'s-secret' next`,
      "password = [redacted] next",
    ],
    ["a Windows path", String.raw`password: "C:\Users\me" next`, "password: [redacted] next"],
    [
      "an unterminated value that ends in an escaped quote",
      String.raw`{"password":"abc\"DEF`,
      '{"password":[redacted]',
    ],
    [
      "an unterminated value that ends in a backslash",
      `{"password": "abc${"\\"}`,
      '{"password": [redacted]',
    ],
  ])("redacts the whole value with %s", (_label, text, expected) => {
    expect(redactSecretLike(text)).toBe(expected);
  });

  // Text that went through JSON.stringify once more is the same text with every quote and backslash
  // escaped, so redacting it must give the escaped form of what redacting the original gives. The
  // passwords are the shapes that move the value's close: none, an escaped quote, a trailing
  // backslash, and a backslash before a quote.
  describe("a credential inside JSON that was stringified again", () => {
    const escapeOnce = (text: string): string => JSON.stringify(text).slice(1, -1);
    const escapeTimes = (text: string, times: number): string =>
      times === 0 ? text : escapeTimes(escapeOnce(text), times - 1);
    const passwords = ["plain-pw-4f9e", 'embedded"quote-7c1d', "trailing\\", 'back\\"slash-2b8a'];
    const cases = [1, 2, 3, 4, 5].flatMap((layers) =>
      passwords.map((password) => [layers, password] as const)
    );

    it.each(cases)("redacts the whole value at %i layers of escaping: %j", (layers, password) => {
      const text = JSON.stringify({ password, user: "alice" });

      expect(redactSecretLike(escapeTimes(text, layers))).toBe(
        escapeTimes('{"password":[redacted],"user":"alice"}', layers)
      );
    });

    it("redacts an unterminated value through to the end of the text", () => {
      const text = escapeTimes(JSON.stringify({ password: 'abc"cut-tail' }), 3).slice(0, -8);

      const redacted = redactSecretLike(text);

      expect(redacted).toEndWith("[redacted]");
      expect(redacted).not.toContain("cut");
    });

    it("keeps a pair after the value readable at its own depth", () => {
      const text = escapeTimes(JSON.stringify({ a: { token: "t0k3n-val", b: "kept" } }), 3);

      expect(redactSecretLike(text)).toBe(escapeTimes('{"a":{"token":[redacted],"b":"kept"}}', 3));
    });

    // A whole note escaped as a tool result quotes it: its line breaks are written `\n`.
    it.each([1, 2])("redacts a key that starts a later line, at %i layers", (layers) => {
      const text = escapeTimes(
        `Notes from the run.\n${FAKE.openai}\nBearer ${FAKE.bearer}`,
        layers
      );

      const redacted = redactSecretLike(text);

      expect(redacted).not.toContain(FAKE.openai);
      expect(redacted).not.toContain(FAKE.bearer);
    });

    // A quote after the separator may open a value that starts with what ends a JSON string, so
    // it is read as the value's opening quote even where it closes the string the key sits in.
    it.each([
      ["a comma", '{"password": ",hunter2"}'],
      ["a brace and blanks", 'password: " } hunter2"'],
      ["a bracket, escaped once", JSON.stringify('{"api_key": "]hunter2"}')],
    ])("redacts a quoted value that starts with %s", (_label, text) => {
      expect(redactSecretLike(text)).not.toContain("hunter2");
      expect(containsSecretLike(text)).toBe(true);
    });

    it("reads the string's close after a key at the end of a JSON string as a value, as main does", () => {
      const text = JSON.stringify({ title: "## Deploy token:", n: 1 });

      // The value is the quoted run `","` and the name glued to its closing quote.
      expect(redactSecretLike(text)).toBe('{"title":"## Deploy token:[redacted]":1}');
    });

    it("keeps the close of a cookie header's string two layers deep", () => {
      const text = JSON.stringify(JSON.stringify("Cookie: sid=abc123; theme=dark"));

      expect(redactSecretLike(text)).toBe(JSON.stringify(JSON.stringify("Cookie: [redacted]")));
    });

    // A quote that `;` follows is the value's own, so the value reads on to its line's end: the
    // escaped line break and the close of the string around it, not the end of the text.
    it.each([1, 2])("ends a quoted cookie argument at its line, at %i layers", (layers) => {
      const text = escapeTimes('curl -H "Cookie: sid=abc123"; echo done\nRotate keys.', layers);

      const redacted = redactSecretLike(text);

      expect(redacted).not.toContain("abc123");
      expect(redacted).toEndWith(escapeTimes("\nRotate keys.", layers));
      expect(redactSecretLike(JSON.stringify(text))).toEndWith(
        JSON.stringify(escapeTimes("\nRotate keys.", layers)).slice(1)
      );
    });

    it.each([0, 1, 2])(
      "ends a list with a `]` in an item at its own `]`, at %i layers",
      (layers) => {
        const text = escapeTimes(JSON.stringify({ "set-cookie": ["a=]b", "sid=abc123"] }), layers);

        expect(redactSecretLike(text)).toBe(escapeTimes('{"set-cookie":[redacted]}', layers));
      }
    );
  });

  // A note in JSON strings redacts as its raw text does: the redaction decodes up to three layers of
  // JSON string escaping, redacts each decoded text with the rules it uses on raw text, and takes the
  // union of what every reading redacts. Escaping that a run of backslashes only seems to have (a
  // Windows path) stays literal, and an item of a list of strings is a text of its own.
  describe("a note in JSON strings", () => {
    const SECRET = "SYNTHETICxSECRETx0123456789";
    it.each([
      // A backslash and an `n` or `r` in a Windows path, inside a cookie header (main hides these).
      [
        "a Windows path in a cookie header",
        JSON.stringify(String.raw`Cookie: a=b; p=C:\new; session=${SECRET}`),
      ],
      [
        "a Windows path in a curl cookie",
        JSON.stringify(String.raw`curl -H 'Cookie: a=b; p=C:\repo; sid=${SECRET}' https://x.test`),
      ],
      // A list or an object of `name: value` strings: each item is a value of its own.
      ["a raw list of key strings", `["password: x", "token: ${SECRET}"]`],
      ["a list of key strings", JSON.stringify(`["password: x", "token: ${SECRET}"]`)],
      [
        "an object of key strings",
        JSON.stringify(`{"cmd": "password: x", "out": "api_key: ${SECRET}"}`),
      ],
      [
        "a list of key strings behind prose",
        JSON.stringify(`["a secret key renamed", "password: x", "token: ${SECRET}"]`),
      ],
      // A value glued behind a key's value of punctuation, which main hides only in raw text.
      ["a glued value escaped once", JSON.stringify(`password=_"${SECRET}"`)],
      ["a glued value escaped twice", JSON.stringify(JSON.stringify(`password=_"${SECRET}"`))],
      [
        "a glued value on a line of a tool result",
        JSON.stringify({ output: `\tpassword=_"${SECRET}"\n` }),
      ],
      // A value with a character that a serializer writes as a `\u` escape (Python's json.dumps).
      ["a value with a \\u escape", `{"note": "token: caf\\u00e9${SECRET}"}`],
      ["a key name written with a \\u escape", `{"note": "\\u0074oken: ${SECRET}"}`],
    ])("hides the secret in %s", (_label, note) => {
      expect(runsShown(redactSecretLike(note), SECRET)).toEqual([]);
    });

    // #8702: escaped, the line break is no whitespace, and a URL's userinfo read on into the next
    // line's password; decoded, the break ends the userinfo and the key's value goes.
    it("hides a password of symbols below a URL's userinfo in a JSON string", () => {
      const password = "%+?^@(!#$%+?^@(!#$%+?^@(!!!!!!";
      const note = JSON.stringify(`postgres://u:\npassword=${password}`);

      expect(runsShown(redactSecretLike(note), password)).toEqual([]);
    });

    // The notes of the verifier's FAIL on PR 8699 at 15717b32 (main hides them all).
    it.each([
      [
        "\"\\\"Cookie: session=abc\u2028curl -H 'Cookie: a=b; \\\\ncurl -H 'Cookie:''auth_token='\\\\\\\\\\\\\\\\n'' zqncsog9mMmZUhuNWAPPhFCevHbmowvJuQM\\\\\\\"}\\\"\"",
        "zqncsog9mMmZUhuNWAPPhFCevHbmowvJuQM",
      ],
      [
        "\"\\\"Cookie: a=b; \u2028curl -H 'Cookie: a=b; \\\\\\\\ncurl -H 'Cookie:''auth_token='\\\\\\\\\\\\\\\\n'' zqmcpNYwr8eHVuN8HCrtzww8Xv\\\"\"",
        "zqmcpNYwr8eHVuN8HCrtzww8Xv",
      ],
      [
        "\"\\\"Cookie: session=abc\u2028const a = \\\\\\\"x\\\\\\\";\u2029curl -H 'Cookie: a=b; \\\\r\\\\ncurl -H 'Cookie:''auth_token='\\\\\\\\\\\\\\\\n'' zqb58SxaPArTqaY3f2hj4xWYFmxZD4ShjWwf\\\"\"",
        "zqb58SxaPArTqaY3f2hj4xWYFmxZD4ShjWwf",
      ],
      [
        "\"\\\"- item one\\\\\\\\r\\\\\\\\nCookie: session=abc\u2028curl -H 'Cookie: a=b; \\\\ncurl -H 'Cookie:''auth_token='\\\\\\\\\\\\\\\\n'' zqynRAbv5hnnPSSpreWXYbTjFvcAr9rF\\\"\"",
        "zqynRAbv5hnnPSSpreWXYbTjFvcAr9rF",
      ],
      [
        "curl -H 'Cookie: a=b; \u2028curl -H 'Cookie: a=b; \\\\ncurl -H 'Cookie:''auth_token='\\\\n'' zq6WH2QRDRQBw3UHxwkjUcnJNVm2",
        "zq6WH2QRDRQBw3UHxwkjUcnJNVm2",
      ],
      [
        "\"Cookie: session=abc\u2029curl -H 'Cookie: a=b; \\\\r\\\\ncurl -H 'Cookie:''auth_token='\\\\\\\\n'' zqoAgpAgA9Gt7HNhaft9BpLdT8yWEu54Sn\\nall done\"",
        "zqoAgpAgA9Gt7HNhaft9BpLdT8yWEu54Sn",
      ],
      [
        "Cookie: a=b; \u2029curl -H 'Cookie: a=b; \\\\ncurl -H 'Cookie:''auth_token='\\\\n'' zqXfAVQ8jEhLPnqQrfv8dhgfpAU5 and more",
        "zqXfAVQ8jEhLPnqQrfv8dhgfpAU5",
      ],
      [
        '"curl -H \'Cookie: a=b; \u2029api_key:\\"\\\\r\\\\nCookie: a=b; \\\\\\\\ncurl -H \\"Cookie: sid=a\\"b\\",zqfYf2yJ9zfpCVMFxMhRzDwbDkUzsApZKtnLo4x"',
        "zqfYf2yJ9zfpCVMFxMhRzDwbDkUzsApZKtnLo4x",
      ],
    ])("hides the secret in the verifier's note %#", (note, secret) => {
      expect(runsShown(redactSecretLike(note), secret)).toEqual([]);
    });

    // Backslashes outside a JSON string, and an escape that JSON does not have, are literal text.
    it.each([
      String.raw`cd C:\new\folder && ls`,
      String.raw`echo "C:\q" and C:\new`,
      String.raw`a "path\to\file" here`,
    ])("leaves %s as it is", (text) => {
      expect(redactSecretLike(text)).toBe(text);
      expect(containsSecretLike(text)).toBe(false);
    });

    // #8126: a second redaction finds nothing left to take.
    it.each([
      `["password: x", "token: ${SECRET}"]`,
      JSON.stringify(`password=_"${SECRET}"`),
      JSON.stringify({ output: `["password: x", "token: ${SECRET}"]` }),
      `{"note": "token: caf\\u00e9${SECRET}"}`,
    ])("redacts %s once and for all", (note) => {
      const redacted = redactSecretLike(note);

      expect(redactSecretLike(redacted)).toBe(redacted);
      expect(containsSecretLike(redacted)).toBe(false);
    });

    // The marker over what a JSON string's reading takes can join what a frame kept apart (the
    // segments of a curl argument, here behind a quote that opens a JSON string to the end of the
    // note), and the note's own reading of the output then reads on past it. The guards refuse the
    // output, as main's do: `Cookie: [redacted]` reads as a cookie's value.
    it("redacts a note once and for all where its marker joins two frames", () => {
      const note = String.raw`curl -H "Cookie: sid=a"b", -H "Cookie: x"Authorization: Bearer\r\ncurl -H 'Cookie: auth_token=${SECRET}' https://x.test`;
      const redacted = redactSecretLike(note);

      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // Below a key that ends its line, the reading of the note's string takes the next line's first
    // word, a JSON key, and the key's value ends at the marker that the note's own reading wrote
    // over the cookie's value, before its `]`. The marker goes over all of that marker, so no `]`
    // is left behind it to grow with each redaction.
    it("writes a marker whose head a reading takes once", () => {
      const note = JSON.stringify(`API_KEY=\n"cookie": "sid=${SECRET}"`);
      const redacted = redactSecretLike(note);

      expect(redacted).not.toContain("]]");
      expect(redactSecretLike(redacted)).toBe(redacted);
      expect(runsShown(redacted, SECRET)).toEqual([]);
    });

    // Main's reading takes a string's closing quote where a cookie value in a single-quoted argument
    // reads to the end of its line. Where main's reading keeps a note JSON, the readings of its
    // strings keep their quotes, and a second round that would take one is not taken: a memory
    // file that holds JSON still parses. Main shows the secret in both.
    it.each([
      [
        JSON.stringify(
          String.raw`curl -H 'Cookie: a=b; \r\ncurl -H 'Cookie:''auth_token='\\n'' ${SECRET} and more`
        ),
        1,
      ],
      [
        JSON.stringify(
          JSON.stringify(
            `curl -H 'Cookie: a=b; \r\ncurl -H "Cookie: sid=a"b",\\r\\ncurl -H 'Cookie:''auth_token='\\\\n'' ${SECRET}`
          )
        ),
        2,
      ],
    ])("keeps %s JSON of %i layers", (note, layers) => {
      const redacted = redactSecretLike(note);
      let text = redacted;
      for (let layer = 1; layer < layers; layer++) text = JSON.parse(text) as string;

      expect(() => JSON.parse(text) as unknown).not.toThrow();
      expect(runsShown(redacted, SECRET)).toEqual([]);
    });
  });

  // A session cookie is a bearer credential with no keyword and no token shape of its own. The
  // value of a `Cookie` / `Set-Cookie` header goes to the end of its frame (a raw line, a quoted
  // string, a JSON string at some depth), never to a quote or bracket of its own; the name stays.
  describe("a cookie header", () => {
    const SESSION = "s%3AopaqueSessionValue.Zm9vYmFy";
    const jsonOf = (value: unknown): string => JSON.stringify(value);

    it.each([
      [
        "a Cookie request header",
        `GET / HTTP/1.1\nHost: example.com\nCookie: connect.sid=${SESSION}; theme=dark\nAccept: */*`,
        "GET / HTTP/1.1\nHost: example.com\nCookie: [redacted]\nAccept: */*",
      ],
      [
        "a Set-Cookie header with attributes",
        `Set-Cookie: sessionid=${SESSION}; Path=/; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT\nVary: Cookie`,
        "Set-Cookie: [redacted]\nVary: Cookie",
      ],
      ["a header name in any letter case", `sEt-CoOkIe: sid=${SESSION}`, "sEt-CoOkIe: [redacted]"],
      [
        "a header that ends in a carriage return",
        `Cookie: sid=${SESSION}\r\nHost: example.com`,
        "Cookie: [redacted]\r\nHost: example.com",
      ],
      [
        "a header block in a JSON string, where a line break is escaped",
        jsonOf({ output: `GET /\r\nHost: h\r\nCookie: sid=${SESSION}; a=b\r\nAccept: */*` }),
        String.raw`{"output":"GET /\r\nHost: h\r\nCookie: [redacted]\r\nAccept: */*"}`,
      ],
      [
        "a header in JSON that a tool printed as JSON",
        jsonOf({ out: jsonOf({ headers: `Set-Cookie: sid=${SESSION}; Path=/` }) }),
        String.raw`{"out":"{\"headers\":\"Set-Cookie: [redacted]\"}"}`,
      ],
      [
        "a header in a quoted command line",
        `curl -H "Cookie: sid=${SESSION}; b=2" https://example.com`,
        'curl -H "Cookie: [redacted]" https://example.com',
      ],
      [
        "a header in a single-quoted command line",
        `curl -H 'Cookie: sid=${SESSION}' https://example.com`,
        "curl -H 'Cookie: [redacted]' https://example.com",
      ],
      [
        "a header in Markdown inline code",
        `Send \`Cookie: sid=${SESSION}\` with the request.`,
        "Send `Cookie: [redacted]",
      ],
      [
        "a header as a JSON key",
        jsonOf({ headers: { cookie: `sid=${SESSION}; a=b`, host: "example.com" } }),
        '{"headers":{"cookie":"[redacted]","host":"example.com"}}',
      ],
      [
        "a header as a key of JSON that a tool printed as JSON",
        jsonOf({ out: jsonOf({ Cookie: `sid=${SESSION}`, host: "example.com" }) }),
        String.raw`{"out":"{\"Cookie\":\"[redacted]\",\"host\":\"example.com\"}"}`,
      ],
      [
        "every value of a set-cookie array",
        jsonOf({ "set-cookie": [`a=${SESSION}; Path=/`, `b=${SESSION}2`], host: "example.com" }),
        '{"set-cookie":[redacted],"host":"example.com"}',
      ],
      [
        "an array of values printed over several lines",
        `"set-cookie": [\n  "a=${SESSION}; Path=/",\n  "b=${SESSION}2"\n],\n"host": "example.com"`,
        '"set-cookie": [redacted],\n"host": "example.com"',
      ],
      [
        "a value with backslashes in it, up to the escape of a line break",
        jsonOf({ output: `Cookie: sid=a\\b\\\r\nHost: h` }),
        String.raw`{"output":"Cookie: [redacted]\r\nHost: h"}`,
      ],
      [
        "the lines of a curl trace, behind their > and < markers",
        `> GET / HTTP/1.1\n> Cookie: sid=${SESSION}\n< HTTP/1.1 200 OK\n< Set-Cookie: sid=${SESSION}; Path=/\n< Vary: Cookie`,
        "> GET / HTTP/1.1\n> Cookie: [redacted]\n< HTTP/1.1 200 OK\n< Set-Cookie: [redacted]\n< Vary: Cookie",
      ],
      [
        "an indented header and a header in a list",
        `  headers:\n    Cookie: sid=${SESSION}\n  - Set-Cookie: sid=${SESSION}`,
        "  headers:\n    Cookie: [redacted]\n  - Set-Cookie: [redacted]",
      ],
      [
        "a header after an escaped line break and an indent",
        String.raw`"GET /\r\n  Cookie: sid=${SESSION}\r\nAccept: */*"`,
        String.raw`"GET /\r\n  Cookie: [redacted]\r\nAccept: */*"`,
      ],
      [
        // No string's quote is in view, so where the value ends is unknown: the raw line goes.
        "a header after an escaped line break outside any string",
        String.raw`GET /\r\n  Cookie: sid=${SESSION}\r\nAccept: */*`,
        String.raw`GET /\r\n  Cookie: [redacted]`,
      ],
      [
        // An unquoted key is no quoted key, so its value runs to the end of the raw line.
        "a key of an object that a tool printed unquoted",
        `{ host: 'example.com', cookie: 'sid=${SESSION}', accept: '*/*' }`,
        "{ host: 'example.com', cookie: [redacted]",
      ],
      [
        "an unquoted -H argument",
        `curl -H Cookie:sid=${SESSION} https://example.com`,
        "curl -H Cookie:[redacted]",
      ],
      [
        "a value behind a long gap",
        `Cookie:${" ".repeat(60)}sid=${SESSION}\nHost: example.com`,
        `Cookie:${" ".repeat(48)}[redacted]\nHost: example.com`,
      ],
    ])("redacts %s and keeps what is around it", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain(SESSION);
      // Redacting what is already redacted changes nothing, as the guard and the renderer both run it.
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    it("leaves a word that only contains the name, and prose about cookies, readable", () => {
      const text = [
        "The cookie banner was dismissed and the cookies were cleared.",
        "cookie=none, cookies: 3, document.cookie, cookieJar.get('a')",
        "getCookie: function () {}; X-Cookie-Policy: strict; Cookie-Policy: lax",
        "Set-Cookie handling is described in RFC 6265.",
      ].join("\n");

      expect(redactSecretLike(text)).toBe(text);
    });

    // The rule judges no shape of the value, so prose after `cookie:` goes too: it fails closed.
    it("redacts the rest of a sentence that has `cookie:` in the middle of it", () => {
      const text = [
        "Note on the cookie: it expires after an hour.",
        "Session cookie: HttpOnly and Secure flags are set by the login route.",
      ].join("\n");

      expect(redactSecretLike(text)).toBe(
        "Note on the cookie: [redacted]\nSession cookie: [redacted]"
      );
    });

    // No layer of escaping writes a raw line break, so behind a key's value that crosses one the
    // value of a header in an escaped string, or under an escaped key, goes on in raw text (#8707).
    it.each([
      [
        "an escaped header",
        String.raw`\"Cookie: x'password="` +
          `\ncurl -H "Cookie: sid=p",${SESSION} https://example.com`,
      ],
      [
        "an escaped cookie key",
        String.raw`\"cookie\": x\"password="` +
          `\n{"cookie": "theme=dark" sid=${SESSION}, "host": "h"}`,
      ],
    ])("hides a cookie behind a key's value over a raw line break, under %s", (_label, note) => {
      expect(redactSecretLike(note)).not.toContain(SESSION.slice(0, 12));
    });

    // A cookie pair is a credential wherever the header sits: the frames a tool or a model wraps it
    // in (Markdown, a numbered list, one line of several headers, Go's map print) do not matter.
    it.each([
      ["Markdown emphasis in a list", `- **Cookie: sid=${SESSION}**`, "- **Cookie: [redacted]"],
      ["a numbered list", `1. Cookie: sid=${SESSION}`, "1. Cookie: [redacted]"],
      [
        "several headers on one line",
        `Host: x; Cookie: a=${SESSION}`,
        "Host: x; Cookie: [redacted]",
      ],
      // The frame is read only from right before the name, so the rest of this line goes too.
      [
        "several headers in a quoted argument",
        `curl -H "Host: x; Cookie: a=${SESSION}" url`,
        'curl -H "Host: x; Cookie: [redacted]',
      ],
      // The list only tells where the line's end may begin: the value runs to the end of the line.
      [
        "Go's map print",
        `map[Accept:[*/*] Cookie:[a=${SESSION}]]`,
        "map[Accept:[*/*] Cookie:[redacted]",
      ],
      [
        "Go's map print with a quoted value in the list",
        `map[Set-Cookie:[theme="dark"; Path=/ sid=${SESSION}]]`,
        "map[Set-Cookie:[redacted]",
      ],
      ["Go's map print closed after the marker", "map[Cookie:[redacted]]", "map[Cookie:[redacted]"],
      ["a sentence", `The cookie: a=${SESSION}`, "The cookie: [redacted]"],
      ["terminal color codes", `Cookie: \x1b[31msid=${SESSION}\x1b[0m`, "Cookie: [redacted]"],
      [
        "terminal color codes in JSON text",
        jsonOf({ out: `Cookie: \x1b[31msid=${SESSION}` }),
        '{"out":"Cookie: [redacted]"}',
      ],
      ["a list after a bare name", `Set-Cookie: ["sid=${SESSION}"]`, "Set-Cookie: [redacted]"],
      [
        "a list after a bare name in JSON text",
        jsonOf({ stdout: `Set-Cookie: ["sid=${SESSION}", "a=b"]\nVary: Cookie` }),
        String.raw`{"stdout":"Set-Cookie: [redacted]\nVary: Cookie"}`,
      ],
    ])("redacts a cookie pair in %s", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // Each of these ends a value at something inside it (a quote, a `]`, a marker, a color code
    // around the name) under a content-based rule, and leaves the rest of the value readable.
    it.each([
      [
        "a `]` inside a list item",
        jsonOf({ "set-cookie": ["a=foo]bar", `sid=${SESSION}`] }),
        // The list reads its quoted items whole, so it ends at its own `]`.
        '{"set-cookie":[redacted]}',
      ],
      ["a quoted pair", `Cookie: sid="${SESSION}"\nHost: h`, "Cookie: [redacted]\nHost: h"],
      [
        "a quoted pair in JSON text",
        jsonOf({ o: `Cookie: sid="${SESSION}"` }),
        '{"o":"Cookie: [redacted]"}',
      ],
      [
        "a single-quoted pair in JSON text",
        jsonOf({ o: `Cookie: sid='${SESSION}'` }),
        '{"o":"Cookie: [redacted]"}',
      ],
      ["a pair after the marker", `Cookie: [redacted]; sid=${SESSION}`, "Cookie: [redacted]"],
      ["a pair after a list", `Cookie: [x]; sid=${SESSION}`, "Cookie: [redacted]"],
      ["a pair after an empty list", `Cookie: [] sid=${SESSION}`, "Cookie: [redacted]"],
      [
        "a pair after a quoted key's value",
        `"cookie": "a"; sid=${SESSION}`,
        '"cookie": [redacted]',
      ],
      [
        "a pair after escaped quotes in a quoted argument",
        `curl -H "Cookie: a=\\"x\\"; sid=${SESSION}" url`,
        'curl -H "Cookie: [redacted]" url',
      ],
      // `C` and `S` end a color code too: the name still starts there.
      ["a name that ends a color code", `\x1b[Cookie: sid=${SESSION}`, "\x1b[Cookie: [redacted]"],
      [
        "a Set-Cookie that ends a color code",
        `\x1b[Set-Cookie: sid=${SESSION}`,
        "\x1b[Set-Cookie: [redacted]",
      ],
      // A quote behind a word closes a string: the header after it sits in raw text.
      [
        "a quoted token before the header",
        `msg="req" Cookie: sid="${SESSION}"`,
        'msg="req" Cookie: [redacted]',
      ],
      [
        "escaped quotes before the header in JSON text",
        jsonOf({ o: `say "hi" Cookie: sid="${SESSION}"` }),
        String.raw`{"o":"say \"hi\" Cookie: [redacted]`,
      ],
      // A quote before `S` or before a cookie character is the value's own, not the string's close.
      [
        "Python's bytes repr",
        `b'GET /\\r\\nSet-Cookie: sid="${SESSION}"\\r\\n'`,
        `b'GET /\\r\\nSet-Cookie: [redacted]\\r\\n'`,
      ],
      [
        "a quoted pair in a quoted argument",
        `curl -H "Cookie: sid="${SESSION}"" url`,
        'curl -H "Cookie: [redacted]" url',
      ],
      ["a single-quoted escaped key", `\\'cookie\\': sid="${SESSION}"`, "\\'cookie\\': [redacted]"],
      [
        "a name after an escaped tab",
        jsonOf({ o: `a\tCookie: sid=${SESSION}` }),
        String.raw`{"o":"a\tCookie: [redacted]"}`,
      ],
      [
        "an apostrophe in a list that is not an item's quote",
        `Set-Cookie: [it's x] ${SESSION}\nmore\nlines`,
        "Set-Cookie: [redacted]\nmore\nlines",
      ],
      // A quote at a value's start opens it, even where it could close the frame around it.
      [
        "a quoted value after a single-quoted argument's colon",
        `echo 'Cookie: ' sid=${SESSION}'`,
        "echo 'Cookie: [redacted]",
      ],
      ["a single-quoted value at the start", `'Cookie: ' sid=${SESSION}`, "'Cookie: [redacted]"],
      ["a quoted value in an assignment", `x="Cookie: " sid=${SESSION}"`, 'x="Cookie: [redacted]'],
      ["a quoted value before a comma", `"Cookie: ",${SESSION}"`, '"Cookie: [redacted]'],
      // The fail-closed cost: an empty header in a quoted argument loses the rest of its line.
      [
        "an empty header in a quoted argument",
        `curl -H "Cookie: " https://example.com/${SESSION}`,
        'curl -H "Cookie: [redacted]',
      ],
    ])("redacts the whole value with %s", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain(SESSION);
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // Where the frame ends decides what stays readable after the value.
    it.each([
      [
        "a string closed before an escaped line break",
        jsonOf(JSON.stringify({ h: `Cookie: ${SESSION}` }, null, 2)),
        String.raw`"{\n  \"h\": \"Cookie: [redacted]\"\n}"`,
      ],
      [
        "a string that opens the text",
        `"Cookie: sid=${SESSION}" keep`,
        '"Cookie: [redacted]" keep',
      ],
      ["a string after a space", ` "Cookie: sid=${SESSION}" keep`, ' "Cookie: [redacted]" keep'],
      // Up to 16 line markers between a string's quote and the name keep the string as the frame.
      [
        "a string with 16 blanks before the name",
        `"${" ".repeat(16)}Cookie: sid=${SESSION}" keep`,
        `"${" ".repeat(16)}Cookie: [redacted]" keep`,
      ],
      [
        "a string with 17 blanks before the name",
        `"${" ".repeat(17)}Cookie: sid=${SESSION}" keep`,
        `"${" ".repeat(17)}Cookie: [redacted]`,
      ],
      [
        "a string with a comma before the name",
        `"\x1b[0m,Cookie: sid=${SESSION}" keep`,
        '"\x1b[0m,Cookie: [redacted]',
      ],
      [
        "a string with a bare escape before the name",
        `"\x1b Cookie: a" sid=${SESSION}`,
        '"\x1b Cookie: [redacted]',
      ],
      // The other quote inside a string is content: `'a'` leaves the JSON string open.
      [
        "a JSON string with single quotes before an escaped line break",
        jsonOf({ o: `'a'\nCookie: sid=${SESSION}`, p: "keep" }),
        String.raw`{"o":"'a'\nCookie: [redacted]","p":"keep"}`,
      ],
      [
        "an escaped backslash before an escaped line break",
        jsonOf({ o: `a\\\nCookie: sid=${SESSION}`, p: "keep" }),
        String.raw`{"o":"a\\\nCookie: [redacted]","p":"keep"}`,
      ],
      [
        "a quoted key's bare value in a JSON string",
        jsonOf({ p: `{"cookie": sid=${SESSION}, "a": 1}`, q: "keep" }),
        String.raw`{"p":"{\"cookie\": [redacted]","q":"keep"}`,
      ],
      [
        "a quoted key's bare value two strings deep",
        jsonOf({ o: jsonOf({ p: `{"cookie": sid=${SESSION}, "a": 1}`, q: "keep" }) }),
        String.raw`{"o":"{\"p\":\"{\\\"cookie\\\": [redacted]\",\"q\":\"keep\"}"}`,
      ],
      ["a pair after a quoted key's list", `"cookie": [a] sid=${SESSION}`, '"cookie": [redacted]'],
      [
        "an escaped bracket in a list",
        `Set-Cookie: [a\\[b] sid=${SESSION}\nHost: h`,
        "Set-Cookie: [redacted]\nHost: h",
      ],
      // A raw line break ends an unclosed item, not the list.
      [
        "an item cut by a line break",
        `Set-Cookie: ["${SESSION}\\\nb]\nHost: h`,
        "Set-Cookie: [redacted]\nHost: h",
      ],
      [
        "an item after an item cut by a line break",
        `Set-Cookie: ["${SESSION}\\\n"x[y"]\nHost: h`,
        "Set-Cookie: [redacted]\nHost: h",
      ],
      [
        "backslashes before a raw line break",
        `Cookie: sid=${SESSION}\\\\\nHost: h`,
        "Cookie: [redacted]\nHost: h",
      ],
    ])("ends the value at its frame in %s", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain(SESSION);
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // The regex pass runs first and its marker can hide the structure after it, so these rows put
    // more blanks before the colon than the regex reads: only the reader sees the header.
    const GAP = " ".repeat(49);
    it.each([
      [
        "a nested list",
        `{"set-cookie"${GAP}:[["a"],"${SESSION}"]}`,
        `{"set-cookie"${GAP}:[redacted]}`,
      ],
      [
        "an escaped line break two strings deep",
        jsonOf({ out: jsonOf({ h: `Cookie${GAP}: sid=${SESSION}\nHost: h` }) }),
        String.raw`{"out":"{\"h\":\"Cookie${GAP}: [redacted]\\nHost: h\"}"}`,
      ],
      [
        "an unclosed list in a string at depth one",
        String.raw`{"o":"{\"h\":\"Set-Cookie${GAP}: [a, ${SESSION}\"}"}`,
        String.raw`{"o":"{\"h\":\"Set-Cookie${GAP}: [redacted]\"}"}`,
      ],
      [
        "a quoted key's list of escaped items with a `]` in one",
        jsonOf({ o: `{"set-cookie"${GAP}:["a]b","sid=${SESSION}"]}` }),
        String.raw`{"o":"{\"set-cookie\"${GAP}:[redacted]}"}`,
      ],
      // An item's quote before a blank opens it: read as its close, ` a]` would end the list.
      [
        "a list item that opens with a blank",
        `{"cookie"${GAP}:[" a]b","${SESSION}"],"host":"h"}`,
        `{"cookie"${GAP}:[redacted],"host":"h"}`,
      ],
      [
        "an escaped list item that opens with a blank",
        jsonOf({ o: `{"cookie"${GAP}:[" a]b","${SESSION}"],"host":"h"}` }),
        String.raw`{"o":"{\"cookie\"${GAP}:[redacted],\"host\":\"h\"}"}`,
      ],
      [
        "backslashes before a raw line break",
        `Cookie${GAP}: sid=${SESSION}\\\\\nHost: h`,
        `Cookie${GAP}: [redacted]\nHost: h`,
      ],
      [
        "an escaped bracket in a list",
        `Set-Cookie${GAP}: [a\\[b] sid=${SESSION}\nHost: h`,
        `Set-Cookie${GAP}: [redacted]\nHost: h`,
      ],
      [
        "an item cut by a line break",
        `Set-Cookie${GAP}: ["${SESSION}\\\nb]\nHost: h`,
        `Set-Cookie${GAP}: [redacted]\nHost: h`,
      ],
      [
        "an item after an item cut by a line break",
        `Set-Cookie${GAP}: ["${SESSION}\\\n"x[y"]\nHost: h`,
        `Set-Cookie${GAP}: [redacted]\nHost: h`,
      ],
      [
        "an apostrophe in a list that is not an item's quote",
        `Set-Cookie${GAP}: [it's x] ${SESSION}\nmore\nlines`,
        `Set-Cookie${GAP}: [redacted]\nmore\nlines`,
      ],
      [
        "a key quoted behind 31 backslashes",
        `${"\\".repeat(31)}"cookie${"\\".repeat(31)}"${GAP}: sid=${SESSION}`,
        `${"\\".repeat(31)}"cookie${"\\".repeat(31)}"${GAP}: [redacted]`,
      ],
      // A new marker takes the value's quotes with it: kept, they would not read back the same.
      ["a quoted key's quoted value", `"cookie"${GAP}:"${SESSION}"`, `"cookie"${GAP}:[redacted]`],
      // An even run before a quote escapes backslashes, not the quote: the value closes there and
      // the next field stays.
      [
        "a quoted value that ends in escaped backslashes",
        jsonOf(`"cookie"${GAP}:'${SESSION}\\\\',"safe":"SAFE"}`),
        String.raw`"\"cookie\"${GAP}:[redacted],\"safe\":\"SAFE\"}"`,
      ],
    ])("reads %s where only the reader sees the header", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain(SESSION);
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // Each row tells one of the reader's rules apart from a near miss: where a frame closes, what
    // ends a quoted key's value, and what the reader remembers between headers.
    it.each([
      // A leading quote opens the value before the frame test: as the frame's close it would end it.
      ["a quote that opens a value", `'Cookie${GAP}: ' sid=SEKRIT'`, `'Cookie${GAP}: [redacted]`],
      // A new marker drops the value's quotes; kept, `"[redacted] "` would read back as less.
      ["a quoted key's value that a blank closes", `cookie":""r "`, `cookie":[redacted]`],
      ["a quoted key's list before a `)`", `"cookie":[])tail`, `"cookie":[redacted])tail`],
      ["a close quote before a backtick", "'Cookie: a'`tail", "'Cookie: [redacted]'`tail"],
      ["a close quote before an escaped tab", "'Cookie: a'\\ttail", "'Cookie: [redacted]'\\ttail"],
      ["a close quote at the end of the text", "'Cookie:a=b'", "'Cookie:[redacted]'"],
      [
        "a quote that opens a tuple item",
        `{"msg": "('Set-Cookie: a', 'keep=1')"}`,
        `{"msg": "('Set-Cookie: [redacted]', 'keep=1')"}`,
      ],
      // After a marker, the quote that follows it closes nothing new: `]` opens no string.
      [
        "a quote after a marker",
        '"Cookie:\'"{"`cOOkie:x"',
        '"Cookie:[redacted]"`cOOkie:[redacted]',
      ],
      // Five backslashes are no JSON depth, so the key's frame is raw and `\\"` does not close it.
      [
        "a key behind a run that is no depth",
        `"cookie${"\\".repeat(5)}"${GAP}: sid=SEKRIT\\\\" tail`,
        `"cookie${"\\".repeat(5)}"${GAP}: [redacted]`,
      ],
      [
        "a key quoted behind 63 backslashes",
        `${"\\".repeat(63)}"cookie${"\\".repeat(63)}"${GAP}: sid=SEKRIT`,
        `${"\\".repeat(63)}"cookie${"\\".repeat(63)}"${GAP}: [redacted]`,
      ],
      [
        "an escaped bracket at a value's start",
        `Cookie${GAP}: \\[a] sid=SEKRIT\nHost: h`,
        `Cookie${GAP}: [redacted]\nHost: h`,
      ],
      // A header's end clears the frame read before it: `)` keeps a hint, not the key's quote.
      [
        "a header after a quoted key's value and a `)`",
        `x 'cookie'${GAP}: 'a') Cookie: SEKRIT' keep`,
        `x 'cookie'${GAP}: [redacted]) Cookie: [redacted]`,
      ],
      // The key's own quotes close the string they open, so no string is open at the escaped tab.
      [
        "a quoted key before an escaped tab",
        `"cookie"\\tCookie:\\nsid=SEKRIT`,
        `"cookie"\\tCookie:[redacted]`,
      ],
      ["a tab after the colon", "Cookie:\ta'b", "Cookie:\t[redacted]"],
      // Blanks before the `,` after a quoted key's value still end it there.
      [
        "a quoted key's value before a blank and a comma",
        `{"cookie": "a" , "host": "h"}`,
        `{"cookie": "[redacted]" , "host": "h"}`,
      ],
      // A quote right after `[` opens an item: read as content, its `]` would end the list early.
      [
        "an item quote right after a nested list's bracket",
        `{"set-cookie"${GAP}: [["a]b"], "SEKRIT"], "host": "h"}`,
        `{"set-cookie"${GAP}: [redacted], "host": "h"}`,
      ],
      // An escaped comma starts no item, so the quote after it is content and its `]` ends the list.
      [
        "a quote after an escaped comma in a list",
        `{"set-cookie"${GAP}:[a\\,"x]y","SEKRIT"]}`,
        `{"set-cookie"${GAP}:[redacted]`,
      ],
      // A curl trace or a Markdown list between a string's quote and the name keeps the string.
      ["a trace marker inside a string", `"> Cookie: a" keep`, `"> Cookie: [redacted]" keep`],
      [
        "list and emphasis markers inside a string",
        `"1. **Cookie: a" keep`,
        `"1. **Cookie: [redacted]" keep`,
      ],
      // Markers count from the string's quote: blanks before the quote do not use them up.
      [
        "an indented string with blanks before the name",
        `${" ".repeat(16)}"  Cookie: a" keep`,
        `${" ".repeat(16)}"  Cookie: [redacted]" keep`,
      ],
      [
        "a trace's `<` inside a string",
        `"< Set-Cookie: a" keep`,
        `"< Set-Cookie: [redacted]" keep`,
      ],
      ["a list dash inside a string", `"- Cookie: a" keep`, `"- Cookie: [redacted]" keep`],
      ["a code span inside a string", '"`Cookie: a`" keep', '"`Cookie: [redacted]" keep'],
      // Any other escape before the name ends the string's hint: the value runs to the raw end.
      [
        "an escaped letter before the name",
        String.raw`"\Cookie: a" keep`,
        String.raw`"\Cookie: [redacted]`,
      ],
      // An escaped backslash before the close quote leaves the quote unescaped: it closes the string.
      [
        "a value that ends in an escaped backslash",
        jsonOf({ o: `Cookie${GAP}: a\\`, p: "keep" }),
        `{"o":"Cookie${GAP}: [redacted]","p":"keep"}`,
      ],
      // An escape after a close quote that is no line break or tab is inside the value.
      [
        "a quote before another escape",
        String.raw`echo 'Cookie${GAP}: a'\x sid=SEKRIT`,
        `echo 'Cookie${GAP}: [redacted]`,
      ],
      // An escaped tab is content: it ends no string.
      [
        "an escaped tab inside a value",
        jsonOf({ o: `Cookie${GAP}: a\tsid=SEKRIT`, p: 1 }),
        `{"o":"Cookie${GAP}: [redacted]","p":1}`,
      ],
      // A quote right after a comma opens an item, so the `]` inside it does not end the list.
      [
        "an item right after a comma",
        `{"set-cookie"${GAP}:["a","b]c","SEKRIT"],"host":"h"}`,
        `{"set-cookie"${GAP}:[redacted],"host":"h"}`,
      ],
      // Only spaces and tabs are skipped before the syntax that ends a quoted key's value.
      [
        "a form feed after a quoted key's value",
        `{"cookie": "a"\f; sid=SEKRIT}`,
        `{"cookie": [redacted]`,
      ],
      // Blanks after the value stay, so the marker reads back alone.
      ["blanks after a value", `Cookie: a"  \nHost: h`, `Cookie: [redacted]  \nHost: h`],
    ])("reads %s", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain("SEKRIT");
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // The reader runs on what the regex pass left, so a header the regex ended early can no longer
    // carry the next one away (the reader's frame ran from an escaped key to the next key's quote),
    // and a second pass changes nothing.
    it.each([
      [
        "a JSON string with a cookie key before a headers object",
        String.raw`s = "{\"cookie\": 1}"; h = {"cookie": "sid=SEKRIT"}`,
        String.raw`s = "{\"cookie\": [redacted]": "[redacted]"}`,
      ],
      [
        "a null cookie key before a headers object",
        String.raw`body = "{\"cookie\": null}"; headers = {"Cookie": "sid=SEKRIT"}`,
        String.raw`body = "{\"cookie\": [redacted]": "[redacted]"}`,
      ],
      [
        "two declarations",
        String.raw`const a = "{\"cookie\": 1}"; const b = {"set-cookie": "sid=SEKRIT"};`,
        String.raw`const a = "{\"cookie\": [redacted]": "[redacted]"};`,
      ],
      [
        "a quoted name after a list",
        "'Cookie: [a] Cookie': sid=SEKRIT",
        "'Cookie: [redacted]': [redacted]",
      ],
      [
        "an escaped key before a quoted name",
        String.raw`{\"Cookie\": a "Set-Cookie": sid=SEKRIT`,
        String.raw`{\"Cookie\": [redacted]": [redacted]`,
      ],
      [
        "an escaped key with two quoted values",
        String.raw`{\"cookie\": "a" "x": 1}`,
        String.raw`{\"cookie\": [redacted]": 1}`,
      ],
      [
        "an escaped key before a quoted cookie key",
        String.raw`\"cookie\": "a" "Cookie": sid=SEKRIT`,
        String.raw`\"cookie\": [redacted]": [redacted]`,
      ],
      // The regex leaves `"[redacted]` open; the reader takes the open quote with it.
      ["an unclosed quoted key value", `{"cookie": "sid=SEKRIT`, '{"cookie": [redacted]'],
    ])("redacts %s and reads the result back unchanged", (_label, text, expected) => {
      const redacted = redactSecretLike(text);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain("SEKRIT");
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // As the regex pass does, an empty value is redacted, and the write guard refuses a note that
    // quotes an empty header, as main's does.
    it.each([
      ["an empty header", "Cookie:\nHost: example.com", "Cookie:[redacted]\nHost: example.com"],
      [
        "an empty header with a gap",
        "Cookie:   \nHost: example.com",
        "Cookie:   [redacted]\nHost: example.com",
      ],
      ["an empty quoted value", '{"cookie": "", "a": 1}', '{"cookie": "[redacted]", "a": 1}'],
    ])("redacts %s as the regex pass does", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
      expect(redactSecretLike(expected)).toBe(expected);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // Five more layers of JSON escape a key's quote with 31 backslashes, the most a key may have.
    it("redacts a quoted key five strings deep", () => {
      let text = jsonOf({ cookie: `sid=${SESSION}`, host: "h" });
      for (let layer = 0; layer < 5; layer++) text = jsonOf({ o: text });
      expect(text).toContain(`${"\\".repeat(31)}"cookie${"\\".repeat(31)}"`);
      const redacted = redactSecretLike(text);

      expect(redacted).toContain("[redacted]");
      expect(redacted).not.toContain(SESSION);
      expect(redactSecretLike(redacted)).toBe(redacted);
    });

    // A marker inside quotes covers only what it replaced: a cookie pair after it in the same quoted
    // value is a credential an earlier pass missed (partially sanitized output).
    it.each([
      ["a JSON key", `{"cookie":"[redacted]; sid=${SESSION}"}`, '{"cookie":"[redacted]"}'],
      [
        "a quoted command header",
        `curl -H 'Cookie: "[redacted]; b=2"' https://example.com`,
        "curl -H 'Cookie: [redacted]' https://example.com",
      ],
    ])("redacts a cookie pair after the marker in %s", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
      expect(redactSecretLike(expected)).toBe(expected);
    });

    // What this rule writes, read back (the model's own notes quote what it read), stays as it is.
    // The guards refuse a note that adds it, as main's do: the regex pass reads the marker as the
    // header's value, and every rule that let it through left a way to glue a value onto it.
    it.each([
      ["a header", "Cookie: [redacted]\nHost: example.com"],
      ["a quoted value", '{"cookie": "[redacted]", "a": 1}'],
      ["a list", '{"set-cookie": [redacted], "a": 1}'],
      ["Go's map print", "map[Accept:[*/*] Cookie:[redacted]"],
      ["a header with blanks after the marker", "Cookie: [redacted] \nHost: example.com"],
      // At the end of the text or a line, a quoted key's marker value ends where it closes.
      ["a quoted key's value at the end of the text", '"cookie": "[redacted]"'],
      ["a quoted key's value at the end of a line", '"cookie": "[redacted]"\nHost: h'],
    ])("leaves %s that is already redacted as it is, and the guards refuse it", (_label, text) => {
      expect(redactSecretLike(text)).toBe(text);
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
      expect(addsSecretLike(text, text)).toBe(false);
    });

    it.each([
      ["another key at the start of the text", "X: 1"],
      ["a header name after a dash", "X-Cookie: docs"],
      // Only the reader sees this header, and its marker value is no value to report.
      ["a marker that only the reader reads", `Cookie${" ".repeat(49)}: [redacted]`],
      ["a name inside a word at the start of the text", "xCookie: 1"],
      ["a color code's letters without its escape", "Cookie x1b[0m: 1"],
    ])("leaves %s as it is", (_label, text) => {
      expect(redactSecretLike(text)).toBe(text);
      expect(containsSecretLike(text)).toBe(false);
      expect(addsSecretLike("", text)).toBe(false);
    });
  });

  // The policy name is not a secret, and a note about the policy must stay writable: the
  // memory-write guard reuses this detector, as it does for `AccountName`.
  it("redacts a connection string's key and keeps its endpoint and policy name readable", () => {
    const text = `${SERVICE_BUS};SharedAccessKey=${FAKE.sharedAccessKey};EntityPath=orders`;

    expect(redactSecretLike(text)).toBe(
      `${SERVICE_BUS};SharedAccessKey=[redacted];EntityPath=orders`
    );
  });

  it("leaves a note about a shared access policy readable", () => {
    const text = [
      `The bus is reached with ${SERVICE_BUS}; the key is in the vault.`,
      "Rotate the shared access key every quarter: SharedAccessKeyName stays the same.",
      "Each SharedAccessKey is scoped to one namespace.",
      "shared_access_key_name=RootManageSharedAccessKey, shared-access-key-name: RootManageSharedAccessKey",
    ].join("\n");
    expect(redactSecretLike(text)).toBe(text);
  });

  it("leaves ordinary text and token counts readable", () => {
    const text =
      "max_tokens: 4096, input_tokens=120, ran 3 tests in the task-runner, name: demo, bearer scheme, account name";
    expect(redactSecretLike(text)).toBe(text);
  });

  it("leaves URLs without a password, SSH remotes, npm variable names and index lookups readable", () => {
    const text = [
      "https://user@example.com/path and http://localhost:8080/api@v2",
      "git@github.com:org/repo.git",
      "npm_config_cache and npm_package_version",
      "seen[token] = true; tokens[id] = 1",
      "pk_live_publishable and sk_live_ is a prefix",
    ].join("\n");
    expect(redactSecretLike(text)).toBe(text);
  });

  it("redacts only a signature's value and keeps the rest of the URL readable", () => {
    expect(
      redactSecretLike(
        "https://h.example.com/p?sv=1&sig=abc%2Bdef%3D&sp=r#frag (see ?signature=x1)"
      )
    ).toBe("https://h.example.com/p?sv=1&sig=[redacted]&sp=r#frag (see ?signature=[redacted])");
  });

  // The harvest renderer and the guard run redaction over text that may hold the marker already. The
  // value pattern stops before `]`: on the marker an earlier pass wrote, it read `[redacted` and wrote
  // `[redacted]]`, one more `]` on every pass. The output no longer grows that `]`, and every shape
  // below is stable on a second pass. Such a match is still reported to the write guard, as on main,
  // so the guard refuses all of these: what stays readable behind the marker (`SEKRIT`) is a credential
  // the redaction did not reach. Other second-pass changes (a key next to a marker) are main's.
  it.each([
    // Every value goes once, and the output is stable.
    ["a request line", "GET /x?a=1&sig=SEKRIT2 HTTP/1.1", "GET /x?a=1&sig=[redacted] HTTP/1.1"],
    [
      "a JSON string",
      '{"u": "https://h/p?X-Amz-Signature=SEKRIT4"}',
      '{"u": "https://h/p?X-Amz-Signature=[redacted]"}',
    ],
    ["a bare parameter", "?sig=SEKRIT", "?sig=[redacted]"],
    ["an XML-escaped ampersand", "?a=1&amp;signature=SEKRIT", "?a=1&amp;signature=[redacted]"],
    ["a Google signature", "?X-Goog-Signature=SEKRIT", "?X-Goog-Signature=[redacted]"],
    ["a value that an earlier pass redacted", "?sig=sk-ABCDEFGHIJKLMNOP", "?sig=[redacted]"],
    ["a signature in square brackets", "[https://h/p?sig=SEKRIT]", "[https://h/p?sig=[redacted]]"],
    [
      "a signature in parentheses",
      "(see https://h/p?sig=SEKRIT)",
      "(see https://h/p?sig=[redacted])",
    ],
    // The marker is the head of the value: the passes read it as on main, and the output does not
    // take the `]` that main wrote after it.
    ["a value that is the marker already", "?sig=[redacted]", "?sig=[redacted]"],
    ["a marker and a bracket", "?sig=[redacted]]", "?sig=[redacted]]"],
    ["a value behind the marker", "?sig=[redacted]SEKRIT", "?sig=[redacted]SEKRIT"],
    ["a value behind an upper-case marker", "?sig=[REDACTED]x", "?sig=[redacted]x"],
    [
      "a semicolon and a value behind the marker",
      "https://x/?sig=[redacted];SEKRIT",
      "https://x/?sig=[redacted];SEKRIT",
    ],
    [
      "a PHP-escaped slash behind the head of a value",
      String.raw`https:\/\/h\/p?signature=k\/SEKRITREST`,
      String.raw`https:\/\/h\/p?signature=[redacted]\/SEKRITREST`,
    ],
    [
      "an HTML entity behind the head of a value",
      "https://h/p?sig=k&#43;SEKRITREST",
      "https://h/p?sig=[redacted]&#43;SEKRITREST",
    ],
    [
      "a key's marker with a tail, as the harvest renderer shows it",
      "https://acct.blob.core.windows.net/c/b?sv=1&sig=sk-ABCDEFGHIJKL%2BSEKRITTAIL%3D",
      "https://acct.blob.core.windows.net/c/b?sv=1&sig=[redacted]%2BSEKRITTAIL%3D",
    ],
  ])(
    "redacts a signed URL's signature once, and the guard refuses it: %s",
    (_label, text, expected) => {
      const redacted = redactSecretLike(text);
      expect(redacted).toBe(expected);
      expect(redactSecretLike(redacted)).toBe(redacted);
      // The text as given, and as the harvest renderer shows it back to a model that writes it down.
      for (const written of [text, redacted]) {
        expect(containsSecretLike(written)).toBe(true);
        expect(addsSecretLike("", written)).toBe(true);
      }
    }
  );

  // The collapse follows the `]` that main's passes add through the passes after the signed-URL
  // pattern, and takes out only that one: a `]` the text had after a marker stays.
  it("leaves a `]` after a marker that no signed-URL match wrote", () => {
    const text = "user text [[redacted]] and [redacted]] keep";
    expect(redactSecretLike(text)).toBe(text);
    expect(redactSecretLike("x ?sig=[redacted]] y [redacted]]")).toBe(
      "x ?sig=[redacted]] y [redacted]]"
    );
  });

  // A header that only the cookie reader detects reads on past a `]`, so the reader still sees the
  // extra `]` that the signed-URL pattern wrote, as on main: the redaction hides `SEKRIT` too, and
  // the guard judges an edit of the tail as main's does.
  it.each([
    String.raw`a\tcookie": [?sig=sk-ABCDEFGHIJKLMNOP x], SEKRIT`,
    String.raw`a\tcookie": [?sig=[redacted] x], SEKRIT`,
  ])("hides a tail that the reader reads on past a marker: %s", (text) => {
    const redacted = redactSecretLike(text);
    expect(redacted).not.toContain("SEKRIT");
    expect(redactSecretLike(redacted)).toBe(redacted);
  });

  it.each([
    ['password="?sig=[redacted]"\n?sig=SEKRIT', 'password="?sig=SEKRIT"'],
    [
      String.raw`a\tcookie": [?sig=[redacted] x], AAA`,
      String.raw`a\tcookie": [?sig=[redacted] x], SEKRIT`,
    ],
  ])("judges an edit as main's guard does: %j then %j", (previous, updated) => {
    expect(addsSecretLike(previous, updated)).toBe(true);
  });

  // The `]` that a signed-URL match adds is followed through every pass after it. Each shape puts the
  // edit of another pass in front of it, behind it, or right up to it. A position that a pass moved
  // without reporting it deletes some other character, which these exact outputs show. `removeAt`
  // asserts only when that character is no `]` with a `]` behind it. The last shape ends in `]]`,
  // so a stale position that lands there is deleted without an assertion: only the output tells.
  it.each([
    [
      "a key's value in front",
      "password=hunter2 &sig=sk-ABCDEFGHIJKLMNOP",
      "password=[redacted] &sig=[redacted]",
    ],
    [
      "a key's value behind",
      "?sig=sk-ABCDEFGHIJKLMNOP password=hunter2",
      "?sig=[redacted] password=[redacted]",
    ],
    ["a key's value that ends at it", "password=?sig=sk-ABCDEFGHIJKLMNOP", "password=[redacted]]"],
    [
      "a key's value that takes the first of two",
      "token=?sig=sk-ABCDEFGHIJKLMNOP ?sig=sk-QRSTUVWXYZABCDEF",
      "token=[redacted]] ?sig=[redacted]",
    ],
    [
      "a JWT in front",
      "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0 &sig=sk-ABCDEFGHIJKLMNOP",
      "[redacted] &sig=[redacted]",
    ],
    [
      "a signature in front, from the same pattern",
      "?sig=abcdefg &sig=sk-ABCDEFGHIJKLMNOP",
      "?sig=[redacted] &sig=[redacted]",
    ],
    [
      "a signature behind, from the same pattern",
      "?sig=sk-ABCDEFGHIJKLMNOP &sig=abcdefg",
      "?sig=[redacted] &sig=[redacted]",
    ],
    [
      "two markers",
      "?sig=sk-ABCDEFGHIJKLMNOP ?sig=sk-QRSTUVWXYZABCDEF",
      "?sig=[redacted] ?sig=[redacted]",
    ],
    [
      "a header in front that only the reader reads",
      String.raw`a\tCookie: v1` + "\n?sig=sk-ABCDEFGHIJKLMNOP",
      String.raw`a\tCookie: [redacted]` + "\n?sig=[redacted]",
    ],
    [
      "a header behind that only the reader reads",
      "?sig=sk-ABCDEFGHIJKLMNOP\n" + String.raw`a\tCookie: v1`,
      "?sig=[redacted]\n" + String.raw`a\tCookie: [redacted]`,
    ],
    [
      "a reader's header in front, and a `]]` at the end of the text",
      String.raw`a\tCookie: XXXXXXXXXXXXX` + "\n?sig=[redacted]x]]",
      String.raw`a\tCookie: [redacted]` + "\n?sig=[redacted]x]]",
    ],
    // The reader's edit is the value without the blanks it leaves: `removed` ends where the value is
    // cut, and `at` is where it starts. A bound that is off by one moves or loses the tracked `]`.
    [
      "a reader value that ends in blanks",
      String.raw`a\tCookie: v1 ` + "\n?sig=[redacted]",
      String.raw`a\tCookie: [redacted] ` + "\n?sig=[redacted]",
    ],
    // The bracket closes the list's inner `[`, so the list ends at the text's own `]` and takes the
    // bracket with it: the reader's edit covers the tracked position, which goes.
    [
      "a reader list that holds it",
      String.raw`a\tcookie": [token=?sig=[redacted]`,
      String.raw`a\tcookie": [redacted]`,
    ],
  ])("follows the added bracket past another pass: %s", (_label, text, expected) => {
    const redacted = redactSecretLike(text);
    expect(redacted).toBe(expected);
    expect(redactSecretLike(redacted)).toBe(redacted);
  });

  // Only the marker's own head is read back as the marker. A value that merely starts or ends like it
  // is a value: its `]` stays as on main, and no tracked bracket is taken out.
  it.each([
    ["a value that goes on after the head", "?sig=[redactedX]", "?sig=[redacted]]"],
    ["a value that has the head at its end", "?sig=abc[redacted]", "?sig=[redacted]]"],
    ["a value that has the head in the middle", "?sig=abc[redactedX]", "?sig=[redacted]]"],
  ])(
    "leaves the bracket of a value that is not the marker's head: %s",
    (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
      expect(redactSecretLike(expected)).toBe(expected);
    }
  );

  // A half marker is not the marker: a value that merely starts like it is still a value.
  it("redacts a signature value that starts like the marker but is not it", () => {
    expect(redactSecretLike("?sig=[redacted")).toBe("?sig=[redacted]");
    expect(redactSecretLike("?sig=[redactedSEKRIT")).toBe("?sig=[redacted]");
  });

  // `signature` is not a secret name: the memory-write guard reuses this detector, and a note
  // about a function signature or a signed commit must stay writable.
  it("leaves a signature or sig that is not a URL query parameter readable", () => {
    const text = [
      "signature: foo(a, b)",
      "def verify(signature=None, sig=b'')",
      "sig: 12 bytes, signature = checked",
      "git commit --signature=abc123",
      "see the signature=value form in the docs",
      "https://h.example.com/p?design=1&signed=yes&sigma=3",
    ].join("\n");
    expect(redactSecretLike(text)).toBe(text);
  });

  // The write guards also refuse a value that goes on after a marker. The key pattern skips a value
  // that starts with the marker, and the value patterns end a value at the marker's `]`, so what goes
  // on stayed readable, and the guards accepted it. The guards read these tails in the output of the
  // passes. The output is main's, byte for byte: a pass that rewrote it after the others could make a
  // text that main redacts stably unstable. SEKRIT stands for a credential.
  describe("a value that goes on after a marker", () => {
    // A note that quotes redacted text writes the marker as the value, quoted or behind a scheme.
    // Redaction keeps it; main's key read takes it as a value, so the guards refuse it as main's do.
    it.each([
      ["a quoted marker", 'credential: "[redacted]"'],
      ["a quoted marker in JSON", '{"password": "[redacted]", "user": "alice"}'],
      ["a quoted marker in compact JSON", '{"password":"[redacted]","user":"alice"}'],
      ["a quoted marker and a full stop", 'credential: "[redacted]"\u3002'],
      ["a marker behind an auth scheme", "Authorization: Bearer [redacted]"],
    ])("leaves %s as it is, and the guards refuse it", (_label, text) => {
      expect(redactSecretLike(text)).toBe(text);
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
      expect(addsSecretLike(text, text)).toBe(false);
    });

    it.each([
      ["right behind", 'password="[redacted]"SEKRIT'],
      ["behind a bracket", 'password="[redacted]"]SEKRIT'],
    ])("refuses a tail %s the closing quote of a quoted marker", (_label, text) => {
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // The guards refuse a cookie header's marker whatever follows it, as main's do.
    it.each([
      ["a blank", 'curl -H "Cookie: [redacted]" https://example.com'],
      ["a comma and a blank", 'Send "Cookie: [redacted]", then rotate it.'],
      ["Markdown code", 'Run `curl -H "Cookie: [redacted]"` in CI.'],
    ])(
      "leaves a cookie header's quoted marker that %s follows, and the guards refuse it",
      (_label, text) => {
        expect(redactSecretLike(text)).toBe(text);
        expect(containsSecretLike(text)).toBe(true);
        expect(addsSecretLike("", text)).toBe(true);
        expect(addsSecretLike(text, text)).toBe(false);
      }
    );

    // A shell argument's value runs to the end of its shell word: the shell joins a word or a quoted
    // segment glued behind the closing quote onto the header (`"Cookie: [redacted]",sid=` is one
    // argument), so it goes too.
    it.each([
      [
        "a word behind a comma",
        'curl -H "Cookie: [redacted]",sid=SEKRIT https://example.com',
        'curl -H "Cookie: [redacted] https://example.com',
      ],
      [
        "a word in single quotes",
        "curl -H 'Cookie: [redacted]',sid=SEKRIT",
        "curl -H 'Cookie: [redacted]",
      ],
      [
        "a quoted segment",
        'curl -H "Cookie: [redacted]","sid=SEKRIT" https://example.com',
        'curl -H "Cookie: [redacted]" https://example.com',
      ],
      [
        "a word, escaped once",
        JSON.stringify('curl -H "Cookie: [redacted]",sid=SEKRIT'),
        JSON.stringify('curl -H "Cookie: [redacted]'),
      ],
      [
        "an unclosed quoted segment, to the end of its line",
        'curl -H "Cookie: [redacted]","sid=SEKRIT\nNext line.',
        'curl -H "Cookie: [redacted]\nNext line.',
      ],
      // A `'` in a JSON string is content, so it opens a segment and does not close the string.
      [
        "a single-quoted segment, escaped once",
        JSON.stringify(`curl -H "Cookie: [redacted]",'x SEKRIT' https://example.com`),
        JSON.stringify(`curl -H "Cookie: [redacted]' https://example.com`),
      ],
    ])("redacts %s glued behind a cookie header's closing quote", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // A key's value can take a header's name: a quoted value glued to it (`password="` reads to the
    // quote of `-H "` and on through `Cookie:`), or one unquoted word. The header's value still goes,
    // through what the shell joins behind its close or to the end of its line.
    it.each([
      [
        "a quoted value from the line above",
        'password="\ncurl -H "Cookie: sid=prefix","x"SEKRIT https://example.com',
        "password=[redacted] [redacted] https://example.com",
      ],
      [
        "a quoted value on the header's line",
        'token=" curl -H "Cookie: sid=a",SEKRIT https://example.com',
        "token=[redacted] [redacted] https://example.com",
      ],
      [
        "an unquoted word",
        'password=Cookie: sid=a"SEKRIT\nNext line.',
        "password=[redacted] [redacted]\nNext line.",
      ],
    ])("redacts a cookie header's value when %s takes its name", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
    });

    // And a header's value can take a key's name: it reads on past a quote that a value character
    // follows (`"=`) and stops at the quote behind `password=`, which opens the key's value.
    it.each([
      ["a header in a quoted string", '"Cookie:="=password=" SEKRIT', '"Cookie:[redacted]'],
      [
        "a curl header argument",
        'curl -H "Cookie: a"=token=" SEKRIT x',
        'curl -H "Cookie: [redacted]',
      ],
    ])("redacts a key's value when %s takes its name", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
    });

    // And a header's value can take another header's name: a quoted value reads on past a quote that
    // a value character follows (`"C`) and ends at `\n`, the escape of a line break at its depth. The
    // name stands in raw text behind that quote, so it starts a value of its own, which runs to the
    // end of the line, and a key's value over both changes nothing.
    it.each([
      [
        "a quoted value",
        String.raw`x "Cookie: a"Cookie: \nSEKRIT` + "\nNext line.",
        'x "Cookie: [redacted]\nNext line.',
      ],
      [
        "a value behind a key's open quote",
        String.raw`password="Cookie: ""Cookie: \nSEKRIT`,
        "password=[redacted]",
      ],
      [
        "a curl header argument",
        String.raw`curl -H "Cookie: a"=x"Cookie: \nsid=SEKRIT x`,
        'curl -H "Cookie: [redacted]',
      ],
    ])("redacts the value of a header whose name %s takes", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // A name behind a quote that opens a frame inside the value is the value's own text, and so is a
    // quoted key: what follows the value's close stays.
    it.each([
      [
        "behind a frame's quote",
        String.raw`{"cmd": "curl -H \"Cookie: a\"; curl -H \"Cookie: sid=SEKRIT\" x", "ok": 1}`,
        String.raw`{"cmd": "curl -H \"Cookie: [redacted]\" x", "ok": 1}`,
      ],
      ["as a quoted key", `x 'Cookie: a "cookie": "SEKRIT" c' y`, "x 'Cookie: [redacted]' y"],
    ])("keeps what follows a value that holds a header name %s", (_label, text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
    });

    // The reader also reads the key pass's output, as main's reader did: behind the key's marker, the
    // quote before the header opens its value, which reads through the escaped line break to the end
    // of the tool result's JSON string. In the text before the key pass the value ends at the escape.
    it("redacts a header's value that only the key pass's output shows", () => {
      const text = String.raw`{"success":true,"output":"password=:'Cookie:\nSEKRIT"}`;

      expect(redactSecretLike(text)).toBe(
        `{"success":true,"output":"password=[redacted]'Cookie:[redacted]`
      );
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // In a note escaped twice, the first header's `'` frame reads on through the escaped line break
    // and ends at the close of the curl argument on the next line.
    it("redacts the word glued behind a shell argument that a header's value reads on into", () => {
      const note = `password=:'Cookie: a\ncurl -H 'Cookie: sid=prefix':SEKRIT https://example.com`;
      const text = JSON.stringify(JSON.stringify(note));

      expect(redactSecretLike(text)).toBe(
        JSON.stringify(JSON.stringify("password=[redacted] https://example.com"))
      );
    });

    // The key pass reads a quoted value across a line break whole, so the break ends no header's
    // value: behind the key's close the header's value goes on, as main's reader read it behind the
    // key's marker. Escaped, the break is an escaped one inside the tool result's JSON string.
    it.each([0, 1, 2])(
      "redacts a header's value behind a key's quoted value across a line break, escaped %i times",
      (layers) => {
        let text = `Cookie: a"password="foo\nbar" SEKRIT\nnext line`;
        let redacted = "Cookie: [redacted]\nnext line";
        for (let i = 0; i < layers; i++) {
          text = JSON.stringify(text);
          redacted = JSON.stringify(redacted);
        }

        expect(redactSecretLike(text)).toBe(redacted);
      }
    );

    // The key's value can open at the quote that closes a curl argument, an escaped line break
    // behind it: the shell glues what follows onto the argument, up to the next close. Outside the
    // argument's double quotes, a single-quoted segment holds its `"` as text: behind `a"b'c"d'`,
    // the quote after the segment opens the argument again, and the key's value opens at its close.
    it.each(
      [`a'`, `a"b'c"d'"`].flatMap((lead) => [0, 1, 2].map((layers) => [lead, layers] as const))
    )(
      "redacts a curl cookie's value behind a key's value that opens at its close after %s, escaped %i times",
      (lead, layers) => {
        let text = `curl -H "Cookie: ${lead}password="\\nbar" SEKRIT" https://example.com\nnext line`;
        let redacted = `curl -H "Cookie: [redacted]" https://example.com\nnext line`;
        for (let i = 0; i < layers; i++) {
          text = JSON.stringify(text);
          redacted = JSON.stringify(redacted);
        }

        expect(redactSecretLike(text)).toBe(redacted);
      }
    );

    // Text glued behind a key's quoted value that opens behind the argument's close: the header's
    // value reads on behind the key's value to the argument's next close, which a glued
    // double-quoted segment holds, or else to the end of the line, though a shell keeps
    // ` -o out.txt` as words of their own.
    it.each(
      [
        [`"SEKRITSEKRIT"`, `curl -H "Cookie: [redacted]" -o out.txt\nnext line`],
        [`'SEKRITSEKRIT'`, `curl -H "Cookie: [redacted]\nnext line`],
        [`"x"SEKRITSEKRIT`, `curl -H "Cookie: [redacted]\nnext line`],
        [`""SEKRITSEKRIT`, `curl -H "Cookie: [redacted]\nnext line`],
        [`\\"SEKRITSEKRIT`, `curl -H "Cookie: [redacted]\nnext line`],
      ].flatMap(([glue, expected]) => [0, 1, 2].map((layers) => [glue, expected, layers] as const))
    )(
      "redacts the word glued as %s behind a key's value outside its argument as %j, escaped %i times",
      (glue, expected, layers) => {
        let text = `curl -H "Cookie: a"password="\\nbar"${glue} -o out.txt\nnext line`;
        for (let i = 0; i < layers; i++) text = JSON.stringify(text);
        let redacted = redactSecretLike(text);
        for (let i = 0; i < layers; i++) redacted = JSON.parse(redacted) as string;

        expect(redacted).toBe(expected);
      }
    );

    // #8756: a key behind a closing quote inside the argument opens its value at the argument's
    // close, and the segments glued to that value end it before a `"` that a shell pairs as an
    // opening one. Read on from the key's value without them, the header's value goes to the end
    // of the line, and it ends no earlier.
    it.each([
      [`curl -H "Cookie: 'd''token: " "g"," SEKRITSEKRIT9`, `curl -H "Cookie: [redacted]`],
      [`curl -H "Cookie: a'token: " "g"," SEKRITSEKRIT9 -o out.txt`, `curl -H "Cookie: [redacted]`],
      [
        `curl -H "Cookie:  'd''token: " \\n"g"," SEKRITSEKRIT9\nnext`,
        `curl -H "Cookie:  [redacted]\nnext`,
      ],
    ])(
      "redacts the word behind a key's glued value that a shell leaves open: %s",
      (text, redacted) => {
        expect(redactSecretLike(text)).toBe(redacted);
      }
    );

    // #8741: the same with a raw line break, where a shell's double-quoted string goes on to the
    // next line: the word glued behind its close is still the header's argument.
    it.each(
      ["\n", "\r\n", "\u2028", "\u2029"].flatMap((lineBreak) =>
        [`'SEKRITSEKRIT'`, `"SEKRITSEKRIT"`, `SEKRITSEKRIT`].map(
          (glue) => [`curl -H "Cookie: a"password="${lineBreak}bar"${glue} -o out.txt`] as const
        )
      )
    )("hides the word glued behind a quoted segment over a raw line break in %j", (note) => {
      expect(redactSecretLike(note)).not.toContain("SEKRIT");
    });

    // #8741: a quoted segment glued behind a key's quoted value is part of the value's word, as a
    // shell reads it, whatever the value holds and whatever comes before the key.
    it("hides a quoted segment glued behind a key's quoted value", () => {
      const secret = "bcdfGHJK0123lmnpQRST4567wxyz";
      const values = [
        ...["bar", "", " bar", "x bar", "bar ", " ", "\tbar"],
        ...["\nbar", "foo\nbar", "\n", "\u2028bar", "\r\nbar"],
      ];
      const words = [`"`, `'`].flatMap((quote) =>
        values.flatMap((value) =>
          [`"`, `'`, ""].map((glue) => `${quote}${value}${quote}${glue}${secret}${glue}`)
        )
      );
      const notes = ["", `curl -H "Cookie: a"`, "x "].flatMap((lead) =>
        ["password=", "token: ", "api_key=", "secret="].flatMap((key) =>
          words.flatMap((word) => ["", " -o out.txt"].map((tail) => `${lead}${key}${word}${tail}`))
        )
      );

      expect(notes.filter((note) => runsShown(redactSecretLike(note), secret).length > 0)).toEqual(
        []
      );
    });

    // A key glued behind another key's quoted value and the segments glued to it is a key pair of
    // its own: its value lies past them (#8751's review). With no glued segment, main's glue takes
    // a key name glued straight to the quote where a blank comes before its value
    // (`password="decoy"secret: <value>`), and that value shows on main too.
    it("hides the value of a key glued behind another key's quoted value", () => {
      const secret = "SENSITIVEZQ7XK9WM2";
      const behindBlank = [": ", " = ", ":\t"].map((separator) => `secret${separator}${secret}`);
      const pairs = [...behindBlank, `password: ${secret}`, `token: ${secret}`];
      const glued = [`secret=${secret}`, `api_key=${secret}`, `"secret": "${secret}"`];
      const words = [`"decoy"`, `'decoy'`].flatMap((value) => [
        ...["'glue'", '"glue"', `'g'"h"`].flatMap((glue) =>
          [...pairs, ...glued].map((pair) => `${value}${glue}${pair}`)
        ),
        ...glued.map((pair) => `${value}${pair}`),
      ]);
      const notes = ["", "{", "- ", "curl -H "].flatMap((lead) =>
        ["password=", "token: ", "api_key=", "secret="].flatMap((key) =>
          words.flatMap((word) => ["", " more", "}"].map((tail) => `${lead}${key}${word}${tail}`))
        )
      );

      expect(notes.filter((note) => runsShown(redactSecretLike(note), secret).length > 0)).toEqual(
        []
      );
    });

    // #8758: a key name inside a key's quoted value opens a value of its own, so the redaction fails
    // toward redacting (the maintainer's decision on #8758, Option B). Inside a curl cookie, that
    // value can cross a line break, and the header's value reads on behind it to the end of the
    // line (#8757). The text before the first key's value stays, and so does the line below, except
    // in a note escaped twice behind a single-quoted argument that no `'` closes on its line: read
    // at the quote's depth, its value reads on to the end of the text, as main's reader does.
    it.each(
      [
        [`"d"secret:",secret:" SEKRITSEKRIT9`, `"d"secret:`],
        [`"d"secret:",secret:" "SEKRITSEKRIT9"`, `"d"secret:`],
        [`"d"secret:",secret:" "a"'SEKRITSEKRIT9'`, `"d"secret:`],
        [`'d'password=', token: ' SEKRITSEKRIT9 -o out.txt`, `'d'password=`],
        [`curl -H 'Cookie: 'g'token: ',password='\n;' SEKRITSEKRIT9`, `curl -H 'Cookie: `],
        [`curl -H "Cookie: a"secret:",secret:"\n;"" SEKRITSEKRIT9`, `curl -H "Cookie: `],
      ].flatMap(([note, kept]) => [0, 1, 2].map((layers) => [note, kept, layers] as const))
    )(
      "hides the value of a key name inside a key's quoted value in %s (keeps %s), escaped %i times",
      (note, kept, layers) => {
        let text = `${note}\nnext line`;
        for (let i = 0; i < layers; i++) text = JSON.stringify(text);
        const output = redactSecretLike(text);
        const unclosedArgument = note.startsWith("curl -H '") && layers === 2;

        expect(output).not.toContain("SEKRIT");
        if (unclosedArgument) return;
        let redacted = output;
        for (let i = 0; i < layers; i++) redacted = JSON.parse(redacted) as string;
        expect(redacted.startsWith(kept)).toBe(true);
        expect(redacted.endsWith("\nnext line")).toBe(true);
      }
    );

    // A key name glued behind a key's quoted value goes with that value, and a pair behind the name
    // is a pair of its own: reading keys inside a quoted value reads none in the text glued to it.
    it("hides a key pair behind a key name glued to a key's quoted value", () => {
      expect(redactSecretLike(`password="decoy"token: secret: SEKRITSEKRIT9`)).toBe(
        "password=[redacted] secret: [redacted]"
      );
    });

    // A key's escaped quoted value that a line break ends holds only the key names before its end:
    // a name on a line below is a key of its own, and a value read for it from the quoted value
    // would end before it starts.
    it.each([0, 1, 2])(
      "hides a key pair below a key's quoted value that a line break ends, escaped %i times",
      (layers) => {
        let text = 'passwd=\\"passwd\npasswd="Cookie:\n passwd=SEKRITSEKRIT9\nnext line';
        for (let i = 0; i < layers; i++) text = JSON.stringify(text);

        expect(redactSecretLike(text)).not.toContain("SEKRIT");
      }
    );

    // A header name inside a key's quoted value reads on over the name of a curl cookie behind it,
    // so only the key pass's output shows that header: its value goes with the word glued to it.
    it.each(
      [
        `password="Cookie: a"curl -H "Cookie: b"":"SEKRITSEKRIT" -o out.txt`,
        `password="Cookie: a"; curl -H "Cookie: b"":"SEKRITSEKRIT" -o out.txt`,
      ].flatMap((note) => [0, 1, 2].map((layers) => [note, layers] as const))
    )(
      "redacts a curl cookie behind a key's value that holds a header name in %s, escaped %i times",
      (note, layers) => {
        let text = `${note}\nnext line`;
        for (let i = 0; i < layers; i++) text = JSON.stringify(text);
        let redacted = redactSecretLike(text);
        for (let i = 0; i < layers; i++) redacted = JSON.parse(redacted) as string;

        expect(redacted).not.toContain("SEKRIT");
        expect(redacted).toMatch(/^password=\[redacted\].* -o out\.txt\nnext line$/);
      }
    );

    // In a single-quoted argument that no `'` closes behind the key's value, the value reads on to
    // the end of its line, and in a note escaped twice to the end of the text, as main's reader
    // does: JSON.stringify never escapes `'`, so the argument's quote does not tell how deep the
    // string around it is, and read at the quote's depth a line break escaped twice is an escaped
    // backslash and an `n`. Below it, the same curl cookie as above: in the key pass's output the
    // line above reads on over it once escaped, and its value goes anyway.
    it.each([
      [
        `curl -H 'Cookie: a"b'password='\\nSEKRIT' -o out.txt\nnext line`,
        `curl -H 'Cookie: [redacted]\nnext line`,
        `"\\"curl -H 'Cookie: [redacted]`,
      ],
      [
        `curl -H 'Cookie: a"b'password='\\nSEKRIT' -o out.txt\npassword="Cookie: a"curl -H "Cookie: b"":"SEKRITSEKRIT" -o out.txt\nnext line`,
        `curl -H 'Cookie: [redacted]\npassword=[redacted]" -o out.txt\nnext line`,
        `"\\"curl -H 'Cookie: [redacted]`,
      ],
      // The argument closes behind the header's name, and a key's value opens at the close of a
      // segment glued behind it (Codex's security review of 7dc597e15): the shared read ends at
      // the `'` behind the key's value, and main's read of the key pass's output reads on.
      [
        `curl -H 'Cookie:''password='\\n'' CorrectHorseBatteryStaple\nnext line`,
        `curl -H 'Cookie:[redacted]\nnext line`,
        `"\\"curl -H 'Cookie:[redacted]`,
      ],
    ])(
      "redacts %j in a single-quoted argument as %j, and escaped twice as %j",
      (raw, redacted, escapedTwice) => {
        expect(redactSecretLike(raw)).toBe(redacted);
        expect(redactSecretLike(JSON.stringify(raw))).toBe(JSON.stringify(redacted));
        expect(redactSecretLike(JSON.stringify(JSON.stringify(raw)))).toBe(escapedTwice);
      }
    );

    // Codex's text as a tool result reads it: the value takes the rest of the string.
    it("redacts a single-quoted curl cookie behind a glued segment's key in a tool result", () => {
      const redacted = redactSecretLike(
        JSON.stringify({
          success: true,
          output: "curl -H 'Cookie:''password='\\n'' CorrectHorseBatteryStaple",
        })
      );

      expect(redacted).not.toContain("CorrectHorse");
      expect(redacted.startsWith(`{"success":true,"output":"curl -H 'Cookie:[redacted]`)).toBe(
        true
      );
    });

    // A key's quoted value that opens at a quote of the argument's kind: the header's value reads on
    // behind it to the argument's next close, or to the end of the line, whichever quotes a shell
    // would pair before it: in and behind single-quoted segments, behind a double-quoted segment in
    // a single-quoted argument, behind an escaped quote, behind the shell's `'\''`, and behind a
    // quoted cookie header earlier on the line. Which quotes a shell pairs depends on every quote
    // before, and a guess that keeps a word keeps a credential (Codex's security reviews of
    // 3632e6e8a, e4b733bf0 and d707e1665).
    it.each(
      [
        [
          `curl -H "Cookie: a"b'c"password="\\nbar" SEKRIT'\nnext line`,
          `curl -H "Cookie: [redacted]\nnext line`,
        ],
        [
          `curl -H "Cookie: a'b"c'd'password="\\nSEKRIT" -o out.txt\nnext line`,
          `curl -H "Cookie: [redacted]\nnext line`,
        ],
        [
          `curl -H 'Cookie: a'b"c'd"'password='\\nbar' SEKRIT' https://example.com\nnext line`,
          `curl -H 'Cookie: [redacted]' https://example.com\nnext line`,
        ],
        [
          `curl -H "Cookie: a"\\"password="\\nSEKRIT" -o out.txt\nnext line`,
          `curl -H "Cookie: [redacted]\nnext line`,
        ],
        [
          `curl -H 'Cookie: a'\\''password='\\nbar' SEKRIT' https://example.com\nnext line`,
          `curl -H 'Cookie: [redacted]' https://example.com\nnext line`,
        ],
        [
          `curl -H 'Cookie: a\\''password='\\nbar' SEKRIT' https://example.com\nnext line`,
          `curl -H 'Cookie: [redacted]' https://example.com\nnext line`,
        ],
        [
          `"Cookie:i";'curl -H "Cookie: a"b'c"d'"password="\\nbar" SEKRIT" https://example.com\nnext line`,
          `"Cookie:[redacted]" https://example.com\nnext line`,
        ],
      ].flatMap(([text, redacted]) => [0, 1, 2].map((layers) => [text, redacted, layers] as const))
    )("redacts %j as %j, escaped %i times", (raw, expected, layers) => {
      let text = raw;
      let redacted = expected;
      for (let i = 0; i < layers; i++) {
        text = JSON.stringify(text);
        redacted = JSON.stringify(redacted);
      }

      expect(redactSecretLike(text)).toBe(redacted);
    });

    // A header inside a key's quoted value ends with that value, which the key pass takes whole:
    // the text behind the key's close stays.
    it.each([0, 1, 2])(
      "keeps the text behind a key's value across a line break that holds a header, escaped %i times",
      (layers) => {
        let text = `password="Cookie: sid=SEKRIT\nbar" and more\nnext line`;
        let redacted = "password=[redacted] and more\nnext line";
        for (let i = 0; i < layers; i++) {
          text = JSON.stringify(text);
          redacted = JSON.stringify(redacted);
        }

        expect(redactSecretLike(text)).toBe(redacted);
      }
    );

    // Behind `[`, `,`, `:` or `=` the quote opens a JSON or list item, whose close ends the value.
    it.each([
      [
        '{"headers": ["Cookie: sid=SEKRIT","Accept: */*"]}',
        '{"headers": ["Cookie: [redacted]","Accept: */*"]}',
      ],
      ['{"h": "Cookie: sid=SEKRIT","n": 1}', '{"h": "Cookie: [redacted]","n": 1}'],
      ['h = "Cookie: sid=SEKRIT",next', 'h = "Cookie: [redacted]",next'],
    ])("keeps the item after a header string in %j", (text, expected) => {
      expect(redactSecretLike(text)).toBe(expected);
    });

    it("refuses a tail behind the marker of an auth scheme", () => {
      const text = "Authorization: Bearer [redacted]SEKRIT";

      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // [what is behind the marker, the text, what redaction writes for it (as main does)]
    it.each([
      [
        "a value that starts with the marker",
        "password=[redacted]SEKRIT",
        "password=[redacted]SEKRIT",
      ],
      ["an upper-case marker", "password=[REDACTED]SEKRIT", "password=[REDACTED]SEKRIT"],
      [
        "a gap behind the separator",
        "token: [redacted]SEKRIT next",
        "token: [redacted]SEKRIT next",
      ],
      [
        "a JSON pair",
        '{"password":[redacted]SEKRIT,"user":"alice"}',
        '{"password":[redacted]SEKRIT,"user":"alice"}',
      ],
      [
        "a JSON pair inside an escaped string",
        String.raw`{\"password\":[redacted]SEKRIT,\"user\":\"alice\"}`,
        String.raw`{\"password\":[redacted]SEKRIT,\"user\":\"alice\"}`,
      ],
      [
        "a value that an earlier pass cut in the middle",
        "password=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT",
        "password=[redacted]].SEKRIT",
      ],
      // Punctuation is part of the value, as it is when no marker is there (`password=abc!`).
      [
        "punctuation behind the marker",
        "password=sk-ABCDEFGHIJKLMNOPQ!SEKRIT!",
        "password=[redacted]!SEKRIT!",
      ],
      [
        "markers inside the value",
        "token=[redacted]SEKRIT[redacted]MORE",
        "token=[redacted]SEKRIT[redacted]MORE",
      ],
      [
        "the bracket that a pass left behind the marker",
        "password=[redacted]]SEKRIT",
        "password=[redacted]]SEKRIT",
      ],
      // The bracket that closes a list around the value is not part of it.
      ["a closing bracket after the value", "[token=[redacted]SEKRIT]", "[token=[redacted]SEKRIT]"],
      ["a bracket inside the value", "token=d]d]Z", "token=[redacted]]d]Z"],
      [
        "a bracket inside the tail",
        "password=[redacted]SE[KRIT next",
        "password=[redacted]SE[KRIT next",
      ],
      [
        "a bracket right after the marker",
        "password=[redacted][SEKRIT",
        "password=[redacted][SEKRIT",
      ],
      [
        "a delimiter that ends the value",
        "password=[redacted]SEKRIT, user=alice; token=[redacted]SEKRIT&x=1",
        "password=[redacted]SEKRIT, user=alice; token=[redacted]SEKRIT&x=1",
      ],
      // A key pair's value does not end at `<`, `>` or `#`, as a signed-URL value does.
      [
        "angle brackets and a hash",
        "token=[redacted]SEKRIT<b>x#y next",
        "token=[redacted]SEKRIT<b>x#y next",
      ],
      [
        "a tail that starts at a hash",
        "token=[redacted]#SEKRIT next",
        "token=[redacted]#SEKRIT next",
      ],
      ["a tail of digits", "password=[redacted]4711", "password=[redacted]4711"],
      [
        "a pair behind the marker",
        'password=[redacted]token="SEKRIT"',
        "password=[redacted]token=[redacted]",
      ],
      [
        "a cookie header behind the marker",
        "password=[redacted]Cookie: sid=SEKRIT",
        "password=[redacted]Cookie: [redacted]",
      ],
      [
        "a signature behind a key that an earlier pass redacted",
        "see https://h/x?sig=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT end",
        "see https://h/x?sig=[redacted]].SEKRIT end",
      ],
      [
        "a signature that starts with the marker",
        "?sig=[redacted]SEKRIT&x=1",
        "?sig=[redacted]SEKRIT&x=1",
      ],
      [
        "a signature after an XML-escaped ampersand",
        "?a=1&amp;signature=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT&amp;sp=r",
        "?a=1&amp;signature=[redacted]].SEKRIT&amp;sp=r",
      ],
      [
        "a signature in a JSON string",
        '{"u": "https://h/p?X-Amz-Signature=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT"}',
        '{"u": "https://h/p?X-Amz-Signature=[redacted]].SEKRIT"}',
      ],
      [
        "a signature in parentheses",
        "(see https://h/p?sig=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT)",
        "(see https://h/p?sig=[redacted]].SEKRIT)",
      ],
      [
        "two keys inside one signature",
        "?sig=a.sk-AAAAAAAAAAAAAAAA.SEKRIT.sk-BBBBBBBBBBBBBBBB.MORE",
        "?sig=[redacted]].SEKRIT.[redacted].MORE",
      ],
      // A signed-URL value ends at `<`, `>` and `#`, which a key pair's value does not end at.
      [
        "a signature that ends at an angle bracket and a hash",
        "<https://h/p?sig=[redacted]SEKRIT><a>#frag",
        "<https://h/p?sig=[redacted]SEKRIT><a>#frag",
      ],
      [
        "a signature that ends at a hash",
        "?sig=[redacted]SEKRIT#frag",
        "?sig=[redacted]SEKRIT#frag",
      ],
      // A URL whose user holds a marker and a tail: the userinfo pattern takes none of it (it bounds
      // its user at 64 characters), and the tail is the guards' to read.
      [
        "a long user in a URL",
        `see https://token=[redacted]${"x".repeat(48)},:pw@db.example/x`,
        `see https://token=[redacted]${"x".repeat(48)},:pw@db.example/x`,
      ],
    ])("refuses %s, and writes the text as main does", (_label, text, written) => {
      expect(redactSecretLike(text)).toBe(written);
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
      // The guard reads the output too: a model that copies the text it was shown writes it again.
      expect(containsSecretLike(written)).toBe(true);
    });

    // The inputs that made a text unstable when a pass rewrote the tail (a Cookie header behind it
    // took another frame). Redaction writes a stable text. The escaped header keeps the close of
    // its string, which main's regex pass ate.
    it.each([
      [
        "a Cookie header in quotes behind a tail",
        "token=[redacted]abc='Cookie: sid=1'",
        "token=[redacted]abc='Cookie: [redacted]'",
      ],
      [
        "a JSON-escaped Cookie header behind a bracket",
        String.raw`ApiKey:D]Q:\\\"Cookie:SEKRIT\\\"`,
        String.raw`ApiKey:[redacted]]Q:\\\"Cookie:[redacted]\\\"`,
      ],
    ])("writes a stable text for %s", (_label, text, written) => {
      expect(redactSecretLike(text)).toBe(written);
      expect(redactSecretLike(written)).toBe(written);
      expect(containsSecretLike(text)).toBe(true);
    });

    // The tail is any script's letters or digits: the readable word after a marker is a value there too.
    it.each([
      ["CJK letters", "password=[redacted]秘密"],
      ["Cyrillic letters", "token=[redacted]пароль"],
      ["one accented letter", "password=[redacted]é"],
      ["a feminine ordinal indicator", "password=[redacted]ª"],
      ["Arabic-Indic digits", "password=[redacted]٤٧١١"],
      ["full-width digits", "password=[redacted]４７１１"],
      ["a superscript digit", "password=[redacted]²"],
      ["an astral letter", "password=[redacted]𝒜"],
      ["an astral digit", "password=[redacted]𝟜"],
      // The ends of the surrogate ranges: a pair starts at 0xd800 and ends at 0xdfff.
      ["the first astral letter, a pair that starts at 0xd800", "password=[redacted]\u{10000}"],
      ["a pair that starts at 0xd835 and ends at 0xdc00", "password=[redacted]\u{1D400}"],
      ["the last mathematical digit, a pair that ends at 0xdfff", "password=[redacted]\u{1D7FF}"],
      // A lone surrogate is one character that is no letter or digit and no end of a value. It does not
      // join the character before it or after it in a pair, so the `]` before a letter still goes on.
      ["a bracket, a lone low surrogate and a letter", "password=[redacted]]\udc00秘"],
      ["a lone high surrogate, a bracket and a letter", "password=[redacted]\ud800]x"],
      // A lone low surrogate does not join a character that is no high surrogate either: the letter
      // before it stays a letter. (Bun 1.3.14 answers false to `/[\p{L}\p{N}]/u` for a letter in
      // U+F900 to U+FBFF and a lone low surrogate after it, so a reader that paired them would miss it.)
      ["a letter from U+F900 and a lone low surrogate", "password=[redacted]\uf900\udc00"],
      ["punctuation before the letters", "token=[redacted]。秘密"],
      ["letters after a full-width bracket", "token=[redacted]」秘密"],
      ["a signature of CJK letters", "?sig=[redacted]秘密&x=1"],
      ["a signature of Cyrillic letters", "?sig=[redacted]пароль#frag"],
      ["a JSON pair of CJK letters", '{"password":[redacted]秘密,"user":"alice"}'],
    ])("refuses a tail of %s", (_label, text) => {
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
    });

    // One character decides: the first and the last of each ASCII class count, and the character next
    // to each of them does not.
    it.each(["0", "9", "a", "z", "A", "Z"])("refuses a tail of %s alone", (char) => {
      expect(containsSecretLike(`password=[redacted]${char}`)).toBe(true);
    });

    it.each(["/", ":", "@", "[", "`", "{", "_", "-", "~"])("passes a tail of %s alone", (char) => {
      expect(containsSecretLike(`password=[redacted]${char}`)).toBe(false);
    });

    // A `]` ends the tail when a value end or the end of the text follows it, and goes on when a value
    // character does (`[redacted]]SEKRIT`): the `]` that ends it is no part of the tail.
    it("ends a tail at a bracket that no value character follows", () => {
      expect(addsSecretLike("password=[redacted]abc]", "password=[redacted]abc")).toBe(false);
      expect(addsSecretLike("password=[redacted]abc] x", "password=[redacted]abc x")).toBe(false);
      expect(addsSecretLike("password=[redacted]abc]d", "password=[redacted]abc")).toBe(true);
    });

    // An already-redacted value is no credential, and a note that quotes what the harvest showed
    // must stay writable. A marker behind no key or parameter is prose.
    it.each([
      ["a key pair", "password=[redacted]"],
      ["a gap and a word after it", "password: [redacted] next"],
      ["a delimiter after it", "token: [redacted], user: bob"],
      ["a JSON pair", '{"password":[redacted],"user":"alice"}'],
      ["a bracket after it", "[token=[redacted]]"],
      ["brackets after it", "password=[redacted]]]"],
      ["a marker that follows no key", "the value is [redacted]xyz"],
      ["a marker behind a name that is no secret", "user=[redacted]xyz"],
      // A note that quotes what the harvest showed puts punctuation behind the marker. No letter or
      // digit goes on after it, so there is no value to take.
      ["a code span around the pair", "Deploy reads `GITHUB_TOKEN=[redacted]` from the vault."],
      ["a full stop after it", "The CI password=[redacted]. Ask ops for access."],
      ["a full-width full stop after it", "The CI password=[redacted]。 Ask ops for access."],
      ["a full-width comma after it", "password=[redacted]，"],
      ["an ellipsis after it", "password=[redacted]…"],
      ["a closing quotation mark after it", "password=[redacted]»"],
      ["an emoji after it", "password=[redacted]🔒"],
      ["a combining mark after it", "password=[redacted]\u0301"],
      ["punctuation only after it", "token=[redacted]..."],
      ["markers only after it", "password=[redacted][redacted]"],
      ["markers of any case only after it", "password=[REDACTED][Redacted][reDACTED]"],
      ["an ideographic space and letters after it", "password=[redacted]\u3000秘密"],
      ["a no-break space and letters after it", "password=[redacted]\u00a0秘密"],
    ])("leaves %s that holds a marker with nothing readable after it", (_label, text) => {
      expect(redactSecretLike(text)).toBe(text);
      expect(containsSecretLike(text)).toBe(false);
      expect(addsSecretLike("", text)).toBe(false);
    });

    // The scan reads one character at a time, and the Unicode check runs per character: a regex of
    // the `u` flag over a tail this long fails silently in Bun.
    it.each([
      ["letters", `password=[redacted]${"a".repeat(100 * 1024)}`, true],
      ["CJK letters", `password=[redacted]${"秘".repeat(50 * 1024)}`, true],
      ["astral letters", `password=[redacted]${"𝒜".repeat(50 * 1024)}`, true],
      [
        "a long run of punctuation and a letter at the end",
        `token=[redacted]${"。".repeat(100 * 1024)}秘`,
        true,
      ],
      ["markers and a letter at the end", `token=${"[redacted]".repeat(10 * 1024)}x`, true],
      ["a signature of letters", `?sig=[redacted]${"a".repeat(100 * 1024)}&x=1`, true],
      ["a long run of punctuation", `password=[redacted]${"。".repeat(100 * 1024)}`, false],
      ["a long run of dots", `password=[redacted]${".".repeat(100 * 1024)}`, false],
      ["a long run of markers", `password=${"[redacted]".repeat(10 * 1024)}`, false],
    ])("reads a tail of %s padded to 100 KiB", (_label, text, refused) => {
      expect(text.length).toBeGreaterThan(50 * 1024);
      expect(containsSecretLike(text)).toBe(refused);
      expect(addsSecretLike("", text)).toBe(refused);
    });

    it("refuses an edit that adds or changes a tail, and passes one that leaves it as it was", () => {
      const held = "notes\npassword=[redacted]SEKRIT\n";
      expect(addsSecretLike(held, `${held}more notes\n`)).toBe(false);
      expect(addsSecretLike(held, held.replace("SEKRIT", "OTHER"))).toBe(true);
      expect(addsSecretLike(held, `${held}token=[redacted]SEKRIT\n`)).toBe(true);
      expect(addsSecretLike("notes\n", held)).toBe(true);
    });

    // A marker that held no tail gets one.
    it.each([
      ["a key pair", "password=[redacted]", "password=[redacted]SEKRIT"],
      ["a key pair behind a full stop", "password=[redacted].", "password=[redacted].SEKRIT"],
      ["a key pair of a code span", "`API_KEY=[redacted]`", "`API_KEY=[redacted]秘密`"],
      ["a signature", "?sig=[redacted]&x=1", "?sig=[redacted]SEKRIT&x=1"],
      ["a signature behind a hash", "?sig=[redacted]#frag", "?sig=[redacted]пароль#frag"],
    ])("refuses an edit that adds a tail to %s", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(true);
      expect(addsSecretLike(updated, updated)).toBe(false);
    });

    // The passes write `[redacted]]` for a signature that holds a marker, and redactSecretLike takes the
    // extra `]` out again. The guards read the text without it: punctuation behind it is no tail.
    it("accepts an edit that puts punctuation behind a signature's marker", () => {
      expect(addsSecretLike("?sig=[redacted]&x=1", "?sig=[redacted]。&x=1")).toBe(false);
      expect(addsSecretLike("?sig=[redacted]&x=1", "?sig=[redacted]...&x=1")).toBe(false);
    });

    // The same tail, counted with its repeats: a second copy is a value the previous text lacks.
    it("counts the tails of the previous text with their repeats", () => {
      const once = "a password=[redacted]SEKRIT b";
      const twice = `${once}\n${once}`;
      expect(addsSecretLike(once, twice)).toBe(true);
      expect(addsSecretLike(twice, once)).toBe(false);
      expect(addsSecretLike(twice, twice)).toBe(false);
    });

    // The guard keeps each pass's values apart (see `RemovalSource`), and the tails apart from them: a
    // tail that the previous text held does not excuse the same text when the cookie reader takes it
    // out of the new one, and a value that the cookie reader took out of the previous text does not
    // excuse the same text as a tail in the new one.
    it("keeps the tails apart from the values of the other passes", () => {
      expect(addsSecretLike("password=[redacted]SEKRIT", "Cookie: [redacted]SEKRIT")).toBe(true);
      expect(addsSecretLike("Cookie: [redacted]SEKRIT", "password=[redacted]SEKRIT")).toBe(true);
    });

    // The start of a tail is read by two patterns, one for key pairs and one for signed-URL parameters.
    // Each row puts a tail behind a marker that the previous text held bare.
    it.each([
      ["sig", "sig"],
      ["signature", "signature"],
      ["an upper-case parameter", "SIGNATURE"],
      ["X-Amz-Signature", "X-Amz-Signature"],
      ["an upper-case X-Amz-Signature", "X-AMZ-SIGNATURE"],
      ["X-Goog-Signature", "X-Goog-Signature"],
      ["a lower-case x-goog-signature", "x-goog-signature"],
    ])("refuses an edit that adds a tail behind a %s parameter", (_label, param) => {
      const held = `https://h/p?a=1&${param}=[redacted]&x=1`;
      expect(addsSecretLike(held, `https://h/p?a=1&${param}=[redacted]SEKRIT&x=1`)).toBe(true);
      expect(addsSecretLike(held, `https://h/p?a=1&${param}=[redacted]\u79d8\u5bc6&x=1`)).toBe(
        true
      );
      expect(addsSecretLike(held, held)).toBe(false);
    });

    it.each([
      [
        "after a question mark",
        "https://h/p?sig=[redacted]&x=1",
        "https://h/p?sig=[redacted]SEKRIT&x=1",
      ],
      [
        "after an ampersand",
        "https://h/p?a=1&sig=[redacted]&x=1",
        "https://h/p?a=1&sig=[redacted]SEKRIT&x=1",
      ],
      [
        "after an XML-escaped ampersand",
        "https://h/p?a=1&amp;sig=[redacted]&amp;x=1",
        "https://h/p?a=1&amp;sig=[redacted]SEKRIT&amp;x=1",
      ],
      ["behind an upper-case marker", "?sig=[REDACTED]&x=1", "?sig=[REDACTED]SEKRIT&x=1"],
      ["behind a mixed-case marker", "?sig=[Redacted]&x=1", "?sig=[Redacted]SEKRIT&x=1"],
    ])("refuses an edit that adds a tail to a signature %s", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(true);
      expect(addsSecretLike(updated, updated)).toBe(false);
    });

    // A signed-URL value starts in query position only, and a name that is no secret has no value start.
    it.each([
      ["a parameter outside query position", "sig=[redacted]", "sig=[redacted]SEKRIT"],
      ["a comparison", "token === [redacted]", "token === [redacted]SEKRIT"],
      ["a doubled equals sign", "password==[redacted]", "password==[redacted]SEKRIT"],
    ])("accepts an edit that adds a word behind a marker after %s", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(false);
      expect(containsSecretLike(updated)).toBe(false);
    });

    // The signed-URL start needs its marker. With the marker optional the start would match an empty
    // string where a value ends, and the search, which resumes at the end of each tail, would stay
    // there for good. A synchronous loop is out of reach of the test's time limit (bun waits for it),
    // so these rows ask a child process that a time bound kills: the row fails instead of hanging the
    // run. The text needs a marker somewhere else, since the scan starts only when a marker is in it.
    it.each([
      ["a signature name at the end of the text", "password=[redacted]x ?sig=", true],
      ["a signature name before a delimiter", "note [redacted] https://h/p?sig=&a=1", false],
      ["a signature name before a quote", 'note [redacted] "https://h/p?sig=" ok', false],
    ])(
      "ends in a child process on a signature with no value behind it: %s",
      (_label, text, answer) => {
        expect(answersFromChild([["containsSecretLike", text]])).toEqual([answer]);
        expect(answersFromChild([["addsSecretLike", "", text]])).toEqual([answer]);
      },
      CHILD_TEST_TIMEOUT_MS
    );

    // Without a marker behind it a signature's value is main's to judge: the passes leave `]SEKRIT` as
    // it is (a value stops at `]`), and a marker that stands elsewhere does not make it a tail.
    it("reads no tail where a signature's value holds no marker", () => {
      const text = "?sig=]SEKRIT password=[redacted]";
      expect(containsSecretLike(text)).toBe(false);
      expect(addsSecretLike("password=[redacted]", text)).toBe(false);
      expect(addsSecretLike("", text)).toBe(false);
    });

    // The key's name, its quotes and the gaps around the separator are the key pattern's own.
    it.each([
      ["a name with a suffix", "AWS_SECRET_ACCESS_KEY=[redacted]SEKRIT"],
      ["a name with a long suffix", "client_secret_basic_auth_method_x: [redacted]SEKRIT"],
      ["a gap before the separator", "api_key = [redacted]SEKRIT"],
      ["a gap before and after the separator", "password   :   [redacted]SEKRIT"],
      ["a quoted key", '"password": [redacted]SEKRIT'],
      ["a key in single quotes", "'password': [redacted]SEKRIT"],
      ["a key and a bracket after its quote", 'os.environ["API_KEY"] = [redacted]SEKRIT'],
      ["an escaped quote around the key", String.raw`{\"password\": [redacted]SEKRIT}`],
    ])("refuses a tail behind %s", (_label, text) => {
      expect(containsSecretLike(text)).toBe(true);
      expect(addsSecretLike("", text)).toBe(true);
      expect(addsSecretLike(text.replace("SEKRIT", ""), text)).toBe(true);
    });

    // A key pair's value does not end at `<`, `>` or `#`, and a signed-URL value does.
    it.each(["<", ">", "#"])("refuses a key pair's tail that starts with %s", (char) => {
      expect(containsSecretLike(`token=[redacted]${char}SEKRIT`)).toBe(true);
      expect(addsSecretLike("token=[redacted]", `token=[redacted]${char}SEKRIT`)).toBe(true);
    });

    it.each(["<", ">", "#"])("ends a signature's tail at %s", (char) => {
      expect(addsSecretLike(`?sig=[redacted]${char}x`, `?sig=[redacted]${char}SEKRIT`)).toBe(false);
    });

    // Each end of a value ends a tail at once: what follows it is prose, not the value.
    it.each([" ", "\t", "\n", '"', "'", "\\", ",", ";", "&", "}", ")", "\u00a0", "\ufeff"])(
      "ends a key pair's tail at %j",
      (char) => {
        const text = `password=[redacted]${char}SEKRIT`;
        expect(containsSecretLike(text)).toBe(false);
        expect(addsSecretLike("", text)).toBe(false);
      }
    );

    it.each([
      " ",
      "\t",
      "\n",
      '"',
      "'",
      "\\",
      ",",
      ";",
      "&",
      "#",
      "<",
      ">",
      "}",
      ")",
      "\u00a0",
      "\ufeff",
    ])("ends a signature's tail at %j", (char) => {
      expect(addsSecretLike(`?sig=[redacted]${char}x`, `?sig=[redacted]${char}SEKRIT`)).toBe(false);
    });

    // A `]` ends a tail when another `]` follows it: the first of two is the end, as for a list.
    it("ends a tail at a bracket that a bracket follows", () => {
      expect(containsSecretLike("password=[redacted]]]SEKRIT")).toBe(false);
      expect(addsSecretLike("?sig=[redacted]]]x", "?sig=[redacted]]]SEKRIT")).toBe(false);
    });

    // The passes' output of the previous and of the new text is what the tails are read in, not the
    // text itself: a key's value that an earlier pass cut leaves a marker, and the tail behind it is
    // the text after the cut.
    it.each([
      ["a key pair cut at a bracket", "password=abc]OLD", "password=abc]SEKRIT"],
      [
        "a signature whose value holds a key",
        "?sig=abc.sk-ABCDEFGHIJKLMNOPQ.OLD end",
        "?sig=abc.sk-ABCDEFGHIJKLMNOPQ.SEKRIT end",
      ],
    ])("refuses an edit that changes the tail behind %s", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(true);
      expect(addsSecretLike(updated, updated)).toBe(false);
      expect(addsSecretLike(previous, previous)).toBe(false);
    });

    // The extra `]` that the passes write behind a signature's marker is taken out before the tails are
    // read, on both sides: `]OLD` and `SEKRIT` are the tails, not `]]OLD` and `]SEKRIT`.
    it.each([
      ["a tail behind a bare marker", "?sig=[redacted]&x=1", "?sig=[redacted]]SEKRIT&x=1"],
      [
        "a changed tail that starts with a bracket",
        "?sig=[redacted]]OLD&x=1",
        "?sig=[redacted]]SEKRIT&x=1",
      ],
      ["a bare marker that gains a tail", "?sig=[redacted]", "?sig=[redacted]SEKRIT"],
    ])("reads a signature's tail without the added bracket: %s", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(true);
      expect(addsSecretLike(updated, updated)).toBe(false);
    });

    // Tails compare as strings (see the risk named in the body), so a tail that a held signature has
    // excuses the same string behind a key, once the added bracket is out of the signature's tail. The
    // other way round main's own verdict refuses: the signature's value is a value that the previous
    // text did not hold.
    it("compares a held signature's tail with a key's tail as the same string", () => {
      expect(addsSecretLike("?sig=[redacted]SEKRIT", "password=[redacted]SEKRIT")).toBe(false);
      expect(addsSecretLike("password=[redacted]SEKRIT", "?sig=[redacted]SEKRIT")).toBe(true);
    });

    // Markers inside a tail are skipped whole (ten characters), and the tail goes on behind them.
    it("reads a tail through a run of markers and a bracket", () => {
      expect(containsSecretLike("password=[redacted][redacted]]SEKRIT")).toBe(true);
      expect(
        addsSecretLike("password=[redacted][redacted]", "password=[redacted][redacted]]SEKRIT")
      ).toBe(true);
      expect(containsSecretLike("password=[redacted][redacted][redacted]]SEKRIT")).toBe(true);
      expect(containsSecretLike("password=[REDACTED][Redacted]]SEKRIT")).toBe(true);
      expect(containsSecretLike("password=[redacted][redacted]]")).toBe(false);
    });

    // A tail swallows the keys that stand inside it, and the search for the next tail resumes after
    // it: one tail, not one per key (a quadratic rescan took seconds at this size).
    it("holds keys nested in one tail as one tail", () => {
      const nested = "token=[redacted]password=[redacted]x";
      // Two tails would make the held text excuse a lone `x`.
      expect(addsSecretLike(nested, "password=[redacted]x")).toBe(true);
      expect(addsSecretLike("password=[redacted]x", nested)).toBe(true);
      expect(addsSecretLike(nested, nested)).toBe(false);
    });

    it(
      "reads keys nested in one tail of 100 KiB in linear time",
      () => {
        const nested = repeated("password=[redacted]", 5_400, { tail: "x" });
        const text = nested(1);
        expect(text.length).toBeGreaterThan(100_000);
        expect([containsSecretLike(text), addsSecretLike("", text)]).toEqual([true, true]);
        containsSecretLike("warm up password=[redacted]x"); // keep a cold regex compile out of the timing
        // A rescan of the tail from each key takes seconds here.
        expectLinearScan((window) => {
          containsSecretLike(window);
          addsSecretLike("", window);
        }, nested);
      },
      SCAN_TEST_TIMEOUT_MS
    );
  });

  it("keeps the userinfo's host readable", () => {
    expect(redactSecretLike("https://deploy:pw@git.example.com/org/repo")).toBe(
      "https://[redacted]@git.example.com/org/repo"
    );
  });

  // The guard scans text a model supplied, so a hostile 100 KB write must not stall the process.
  // Each shape repeats a keyword with nothing after it, which made the open-ended name suffix and
  // JWT segment rescan to the end of the text from every occurrence (seconds per input).
  it.each([
    ["token", repeated("token", 20_000)],
    ["secret-", repeated("secret-", 14_000)],
    ["authorization", repeated("authorization", 7_700)],
    ["credential_", repeated("credential_", 9_000)],
    ["api_key", repeated("api_key", 14_000)],
    ["a JWT header after a dash", repeated("eyJ-", 25_000)],
    ["a bare bracket assignment", repeated('password"]', 10_000)],
    ["URL schemes with a short userinfo", repeated("://a:", 25_000)],
    ["a keyword followed by whitespace", repeated(" ", 100_000, { head: "token", tail: "x" })],
    ["account_key", repeated("account_key", 9_000)],
    ["SharedAccessKey", repeated("SharedAccessKey", 6_600)],
    ["shared_access_key_", repeated("shared_access_key_", 5_600)],
    ["SharedAccessKeyName", repeated("SharedAccessKeyName", 5_200)],
    ["bearer", repeated("bearer", 16_000)],
    ["a PGP key header", repeated("-----BEGIN PGP PRIVATE KEY BLOCK-----", 3_000)],
    ["a quoted value of backslashes", repeated("\\", 100_000, { head: 'token:"' })],
    ["a quoted value of escaped quotes", repeated('\\"', 50_000, { head: 'token:"' })],
    ["a long backslash run and one letter", repeated("\\", 100_000, { tail: "x" })],
    [
      "an escaped quoted value of backslash runs",
      repeated(String.raw`\\\"`, 25_000, { head: String.raw`token:\"` }),
    ],
    ["a quoted value that ends in a backslash run", repeated("\\", 100_000, { head: 'token:"a' })],
    ["many opening quotes", repeated('token:"a', 12_000)],
    // Each key that ends its line looks for a one-word line under it, over that line only.
    [
      "keys that end their lines over long lines",
      repeated(`${"token".repeat(9)}:\n${"x".repeat(200)} y\n`, 1_500),
    ],
    [
      "a key followed by a long backslash run",
      repeated("\\", 100_000, { head: "token", tail: '"' }),
    ],
    [
      "a value opened by a long backslash run",
      repeated("\\", 100_000, { head: "token:", tail: '"a' }),
    ],
    [
      "a deep value of one long backslash run",
      repeated("\\", 100_000, { head: `token:${"\\".repeat(31)}"a`, tail: '"' }),
    ],
    [
      "a deep value of runs as long as its opener",
      repeated(`${"\\".repeat(31)}x`, 3_000, { head: `token:${"\\".repeat(31)}"` }),
    ],
    [
      "a deep value of runs just short of a doubled close",
      repeated(`${"\\".repeat(62)}x`, 1_500, { head: `token:${"\\".repeat(31)}"` }),
    ],
    ["many deep openers", repeated(`token:${"\\".repeat(31)}"a`, 2_500)],
    ["many deep keys", repeated(`token${"\\".repeat(31)}"`, 2_800)],
    ["a signature parameter with a long value", repeated("a", 100_000, { head: "?sig=" })],
    ["signature parameters with no value", repeated("?sig=&signature=", 20_000)],
    ["a signature name with no equals sign", repeated("&X-Amz-Signature", 20_000)],
    ["stacked signature prefixes", repeated("?&amp;sig=", 20_000)],
    ["a cookie name with no colon", repeated("Cookie", 20_000)],
    [
      "a cookie name and gap with no colon",
      repeated(" ", 100_000, { head: "Set-Cookie", tail: "x" }),
    ],
    ["cookie names with a colon and no value", repeated("Cookie:", 20_000)],
    ["cookie headers on one line", repeated("Set-Cookie: a=b; ", 10_000)],
    ["a cookie value of backslashes", repeated("\\", 100_000, { head: "Cookie: ", tail: "x" })],
    ["a cookie value of escaped quotes", repeated('\\"', 50_000, { head: 'Cookie: "' })],
    [
      "a cookie key followed by a long backslash run",
      repeated("\\", 100_000, { head: "cookie", tail: '"x' }),
    ],
    ["many cookie keys with a long backslash run", repeated(`cookie${"\\".repeat(31)}"`, 2_800)],
    ["cookie array openers with no close", repeated("Cookie:[", 25_000)],
    ["cookie names after escaped line breaks", repeated(String.raw`\nCookie`, 15_000)],
    ["a cookie colon and a long gap with no value", repeated(" ", 100_000, { head: "Cookie:" })],
    ["cookie colons and a gap with no value, line after line", repeated("Cookie: \n", 15_000)],
    [
      "cookie names behind an indent that is no line start",
      repeated(`${" ".repeat(16)}Cookie`, 5_900),
    ],
    ["cookie names behind an indent and a marker", repeated(`\n${" ".repeat(16)}> Cookie`, 5_000)],
    ["cookie values that open with a redacted marker", repeated('Cookie: "[redacted]\n', 7_000)],
    [
      "cookie values that open with a long gap and a marker",
      repeated(`Cookie:${" ".repeat(40)}[redacted]\n`, 2_500),
    ],
    ["cookie names behind quotes and commas", repeated(",Cookie", 14_000)],
    ["unclosed quoted cookie list items", repeated('Cookie:["', 14_000)],
    ["quoted cookie keys each followed by a value", repeated('"cookie":"a"', 10_000)],
    [
      "cookie names behind escaped breaks of long runs",
      repeated(`\\n${"\\".repeat(31)}nCookie`, 2_500),
    ],
    ["nested cookie list openers", repeated("Cookie: [", 10_000, { tail: "]" })],
    // Each value takes the next header's name; reading each name's value would cost a scan apiece.
    ["quoted cookie values that each take the next name", repeated(' "Cookie: a', 10_000)],
    [
      "raw names in quoted cookie values, line after line",
      repeated('"Cookie: a"Cookie: b\n', 6_000),
    ],
    [
      "raw names in quoted cookie values on one line",
      repeated('x "Cookie: a"b Cookie: c" ', 4_000),
    ],
    // Main's read of each value goes on behind the key's marker, past where the shared read ends.
    // Each segment holds an escaped line break outside any JSON string, so the note is read twice,
    // with line feeds too: the ceiling judges 2,000 segments, which cost what the slowest other rows
    // do, and the growth runs to 4,000, where a cost of breaks times length shows.
    [
      "single-quoted curl cookies whose keys open at a glued segment's close",
      ceilingAtHalf(repeated(String.raw`curl -H 'Cookie:''password='\n'' x `, 4_000)),
    ],
    [
      "curl cookies in a JSON string that each take the next name",
      repeated(String.raw`curl -H \"Cookie: a\"; `, 4_000, { head: '{"c": "', tail: '"}' }),
    ],
    ["a key and a run of markers", repeated("[redacted]", 5_000, { head: "token=", tail: "x" })],
    ["a key and markers each with a tail", repeated("[redacted]x", 5_000, { head: "token=" })],
    ["keys that each hold a marker and a tail", repeated("token=[redacted]x ", 4_000)],
    [
      "a key and a marker followed by brackets",
      repeated("]x", 50_000, { head: "token=[redacted]" }),
    ],
    [
      "a signature and a run of markers",
      repeated("[redacted]]", 5_000, { head: "?sig=", tail: "x" }),
    ],
    ["keys and half markers", repeated("token=[redacted", 10_000)],
    // A value goes on through a glued quoted run (UNQUOTED_VALUE).
    ["keys whose values each glue a quote", repeated('password=a"', 10_000, { tail: "'" })],
    ["keys whose values glue both quotes", repeated("password=_\"' ", 8_000)],
    ["a value glued to a long unclosed quote", repeated("a", 100_000, { head: 'password=_"' })],
    [
      "a marker and a tail of 100 KiB of full-width punctuation",
      repeated("。", 100 * 1024, { head: "token=[redacted]", tail: "秘" }),
    ],
    [
      "a marker and a tail of 50 Ki astral letters",
      repeated("𝒜", 50 * 1024, { head: "password=[redacted]" }),
    ],
    // Every JSON string is a text of its own, read once per layer of escaping, and each holds a
    // value of its own: a string that repeats is read once.
    [
      "short JSON strings that each hold a key",
      (fraction: number) => `[${keyStrings(5_000 * fraction)}`,
    ],
    [
      "short key strings escaped three times",
      (fraction: number) =>
        JSON.stringify(JSON.stringify(JSON.stringify(`[${keyStrings(2_000 * fraction)}]`))),
    ],
    [
      "short key strings, each escaped three times",
      (fraction: number) =>
        `[${Array.from({ length: Math.round(2_500 * fraction) }, (_, index) =>
          JSON.stringify(JSON.stringify(JSON.stringify(`token: ${index.toString(36)}`)))
        ).join(", ")}]`,
    ],
    ["a JSON string of backslashes", repeated("\\\\", 50_000, { head: '"', tail: '"' })],
    ["a JSON string of escaped quotes", repeated('\\"', 50_000, { head: '"' })],
    ["a JSON string of escaped backslashes and quotes", repeated('\\\\\\"', 30_000, { head: '"' })],
    // The note's own reading takes one more `':x` each time it reads its output, and a decoded
    // reading (the glued value) makes the output read again: a round per step would be quadratic.
    [
      "a single-quoted curl cookie that reads on one shell word per pass, escaped twice",
      (fraction: number) =>
        JSON.stringify(
          JSON.stringify(
            `password=_"${"B".repeat(24)}"\ncurl -H 'Cookie: sid=prefix':${"C".repeat(24)} {` +
              " ':x".repeat(Math.round(10_000 * fraction))
          )
        ),
    ],
    // The same in double quotes, which only the decoded reading sees as quotes: it takes one more
    // `"'":x` per pass, so the rounds go on until they fail closed.
    [
      "a double-quoted curl cookie that the decoded reading reads on one word per pass",
      (fraction: number) =>
        JSON.stringify(
          `password=_"${"B".repeat(24)}"\ncurl -H "Cookie: sid=prefix":${"C".repeat(24)} {` +
            ` "'":x`.repeat(Math.round(4_000 * fraction))
        ),
    ],
    // A text that holds a U+2028 is read again with line feeds, and so is each decoded text that
    // holds one: the same chain over one costs two readings of each.
    [
      "a double-quoted curl cookie read on one word per pass, over a U+2028",
      (fraction: number) =>
        JSON.stringify(
          `password=_"${"B".repeat(24)}"\u2028curl -H "Cookie: sid=prefix":${"C".repeat(24)} {` +
            ` "'":x`.repeat(Math.round(2_000 * fraction))
        ),
    ],
    // Main reads one value to the end of the text here, and the reading with line feeds reads a
    // header on each line: the shape where the two readings differ most in cost.
    [
      "cookie headers that each end at a U+2028, escaped twice",
      (fraction: number) =>
        JSON.stringify(JSON.stringify("Cookie: a\u2028".repeat(Math.round(2_500 * fraction)))),
    ],
    // The costliest shape at the cap: a key's value that crosses a raw line under an escaped
    // header (a second read of the cookie headers, #8707), a U+2028 and escaped breaks (a reading
    // with line feeds of each text), and glued curl segments, escaped twice.
    [
      "glued curl segments below an escaped header's open key and a U+2028, escaped twice",
      (fraction: number) =>
        JSON.stringify(
          JSON.stringify(
            `\\"Cookie: x'password="\ncurl -H "Cookie: sid=p",${"C".repeat(24)} x\u2028` +
              String.raw`curl -H 'Cookie:''password='\n'' x `.repeat(Math.round(200 * fraction))
          )
        ),
    ],
    // #8741: quoted segments glued behind a key's quoted value, read past the key patterns.
    [
      "glued quoted segments behind a key's quoted value, the last one open",
      repeated(`'b'`, 30_000, { head: `password="a"`, tail: `'` }),
    ],
    [
      "a long run behind a glued quoted segment",
      repeated("c", 100_000, { head: `password="a"'b'`, tail: `"` }),
    ],
    // A key inside the segments glued to a key's quoted value gets none of its own, so they are
    // read once.
    [
      "keys inside the segments glued to a key's quoted value, before a run of dots",
      (fraction: number) =>
        `password="a"${`'y'token="z"`.repeat(Math.round(3_000 * fraction))}` +
        ".".repeat(Math.round(30_000 * fraction)),
    ],
    // Keys whose values glue to the next key: a marker to the end of the glued segments for each
    // key made the passes over the markers read the segments once per key.
    [
      "key pairs whose quoted values each have a glued segment",
      repeated(`password="a"'b'`, 10_000),
    ],
    ["keys behind words, each value glued to the next word", repeated(`a"password="b"c`, 10_000)],
    [
      "keys behind words whose quoted values cross a line",
      repeated(`a"password="\nb"'x'\n`, 2_500),
    ],
    // #8737: a text whose breaks are of two kinds is read once more, with line feeds at the kind
    // that joins its lines only.
    [
      "escaped headers with open values over U+2028s, above cookie headers behind keys",
      repeated(`\\'Set-Cookie: token='\u2028password=:'Cookie:\\nx token=:\u2028`, 1_800),
    ],
    [
      "cookie headers behind keys, between lines that a deeper escaped break joins",
      repeated(String.raw`"Cookie: x\\npassword=:'Cookie:\nx token=:\\n`, 2_500),
    ],
    [
      "glued curl segments with one-layer escapes, between U+2028s",
      repeated(String.raw`curl -H 'Cookie:''password='\n'' x ` + "\u2028", 2_800),
    ],
    [
      "cookie headers of keys whose quoted values hold key names",
      repeated(`Cookie: secret:"secret:"`, 3_500),
    ],
    [
      "keys whose quoted values hold a key pair, behind blanks",
      repeated(`password="secret:a" `, 4_000),
    ],
  ])(
    "scans %s in linear time",
    (_label, textAt) => {
      redactSecretLike("warm up token: abc"); // keep a cold regex compile out of the timing
      // Each scan gets its own checks: `containsSecretLike` is a second pass of the same redaction.
      for (const scan of [redactSecretLike, containsSecretLike]) expectLinearScan(scan, textAt);
    },
    SCAN_TEST_TIMEOUT_MS
  );
});

describe("redactWithinCap", () => {
  const CAP = 100;
  const KEY = `ghp_${"a1B2".repeat(5)}`;
  const SPLICED = "bcdfGHJK0123lmnpQRST4567wxyz";

  /** A scan that cuts a window `tail` characters before its end. */
  const cutBefore = (tail: number) => (window: string) =>
    redactWithinCap(window, window.length - tail, { cut: true });

  it("cuts text without a secret where redaction alone would, and reads the lookahead for none", () => {
    const text = "lorem ".repeat(300);
    expect(redactWithinCap(text, CAP, { cut: true })).toBe(text.slice(0, CAP));
  });

  it("returns the whole redaction of a text that fits under the cap", () => {
    expect(redactWithinCap(`a ${KEY} b`, CAP, { cut: true })).toBe("a [redacted] b");
  });

  it("takes a secret that starts the text and crosses the cap whole", () => {
    expect(redactWithinCap(`${KEY} tail`, 10, { cut: true })).toBe("[redacted]");
  });

  it("takes a secret that crosses the cap whole, and shows no part of it", () => {
    const text = `${"x".repeat(CAP - 11)} ${KEY} tail`;
    expect(redactWithinCap(text, CAP, { cut: true })).toBe(`${"x".repeat(CAP - 11)} [redacted]`);
  });

  // The calibration of DECISION_6, a limit of the cap law in tests/oracles (#8737): lines that a
  // break escaped twice or three times joins, around a credential whose own line holds a one-layer
  // escape. The law no longer draws these texts, so these rows show that the limit still covers a
  // secret that shows, on main too. Here a `"` opens the first line, and the end of the text cuts
  // that string: the text it holds reads the deeper breaks as one-layer escapes and the
  // credential's own escape as a raw line break, so no reading keeps the credential's line whole.
  // Once a fix hides them, drop the limit and draw them again.
  it.each([
    [
      "a cookie header in a key's quoted value, below a cut string, between breaks escaped twice",
      "\n" + String.raw`"Cookie: x\\npassword=:'Cookie:\n${SPLICED} token=:\\n `,
    ],
    [
      "a cookie header in a key's quoted value, below a cut string, between breaks escaped three times",
      "\n" + String.raw`"Set-Cookie: x\\\\npassword=:'Cookie:\n${SPLICED} token=:\\\\n `,
    ],
  ])("still shows a secret over spliced layers of escaping: %s", (_label, text) => {
    expect(redactSecretLike(text)).toContain(SPLICED);
    // The cap law's own violation: a window that ends ten characters into the secret shows them.
    const cap = text.indexOf(SPLICED) + 10;
    expect(redactWithinCap(text, cap, { cut: true })).toContain(SPLICED.slice(0, 10));
  });

  // Two of DECISION_6's calibration notes that main shows: the text is read once more with line
  // feeds only at the deeper breaks that join its lines, which keeps the credential's line whole
  // (#8737).
  it.each([
    [
      "a cookie header in a key's quoted value, between breaks escaped twice",
      "\n" + String.raw`'Set-Cookie: \\n  password=:'Cookie:\n${SPLICED} token=:\\n `,
    ],
    [
      "a cookie header in a key's quoted value, between breaks escaped three times",
      "\n" + String.raw`'Set-Cookie: \\\\n  password=:'Cookie:\n${SPLICED} token=:\\\\n `,
    ],
  ])("hides a secret over spliced layers of escaping at the deeper breaks: %s", (_label, text) => {
    expect(runsShown(redactSecretLike(text), SPLICED)).toEqual([]);
    for (let cap = 1; cap <= text.length; cap++) {
      expect(runsShown(redactWithinCap(text, cap, { cut: true }), SPLICED)).toEqual([]);
    }
  });

  // #8737: an escaped header's open value reads over a U+2028 or U+2029 to the escape in the next
  // line and takes the name of the cookie header there. Read with line feeds at the separators
  // only, that line stays whole, and its cookie header's value goes on over the escape to the
  // secret.
  it.each([
    ["a U+2028", "\u2028"],
    ["a U+2029", "\u2029"],
  ])("hides a secret below an escaped header's open value across %s", (_label, separator) => {
    const text =
      String.raw`\'Set-Cookie: token='` +
      separator +
      String.raw`password=:'Cookie:\n${SPLICED} token=: eyJhbGciOi` +
      "\\";
    expect(runsShown(redactSecretLike(text), SPLICED)).toEqual([]);
    for (let cap = 1; cap <= text.length; cap++) {
      expect(runsShown(redactWithinCap(text, cap, { cut: true }), SPLICED)).toEqual([]);
    }
  });

  // Two more of DECISION_6's calibration notes, which main shows too: the key's own quote sits
  // behind a closing quote, where it cannot open a string, so the quote behind the key opens the
  // value, which takes the secret (#8741). The limit still covers the two notes above.
  it.each([
    [
      "a curl cookie behind paired quotes, between breaks escaped three times",
      String.raw`\"Set-Cookie: .\\\\n- curl -H 'Cookie: a'b"c'd"'password='\nbar' ${SPLICED}' https://example.com\\\\neyJ`,
    ],
    [
      "a curl cookie whose argument opens before its name, between breaks escaped twice",
      String.raw`password=sk-; 'Cookie: [redacted][eyJAuthorization: Bearer =\\n- curl -H 'Cookie:''password='\n'' ${SPLICED}\\nx`,
    ],
  ])(
    "hides a secret over spliced layers of escaping behind a key whose quote opens no string: %s",
    (_label, text) => {
      expect(runsShown(redactSecretLike(text), SPLICED)).toEqual([]);
      for (let cap = 1; cap <= text.length; cap++) {
        expect(runsShown(redactWithinCap(text, cap, { cut: true }), SPLICED)).toEqual([]);
      }
    }
  );

  // A secret that starts at the first character past the cap is not in the kept text, so no marker
  // for it is either: the first `cap` characters redacted alone are a prefix of the redacted whole,
  // and a marker follows that prefix there.
  it("shows no marker for a secret that starts right after the cap", () => {
    const text = `${"x".repeat(CAP - 1)} ${KEY} tail`;
    expect(text.indexOf(KEY)).toBe(CAP);
    expect(redactWithinCap(text, CAP, { cut: true })).toBe(text.slice(0, CAP));
  });

  // Cut at the cap, a `Cookie:` header has no value, and redaction gives it a marker. In the whole
  // text a blank and a line break follow it, and the marker stands after them. The two differ at the
  // cap, and no marker stands there in the whole: what is shown ends there, with none of the blank
  // or the marker that lie past the cap.
  it("ends where the first characters and the whole text differ, when no marker stands there", () => {
    const header = `${"x".repeat(CAP - 8)} Cookie:`;
    expect(header).toHaveLength(CAP);
    const text = `${header} \nnext line of text past the cap`;
    expect(redactSecretLike(header)).toBe(`${header}[redacted]`);
    expect(redactSecretLike(text)).toStartWith(`${header} [redacted]\nnext`);
    expect(redactWithinCap(text, CAP, { cut: true })).toBe(header);
  });

  // The oracle's counterexample (memory-redaction-cap-shows-only-its-own-text, ORACLE_SEED=-1643441799
  // on PR 8672's CI): the cap falls inside a cookie value below a key's quote that its line leaves
  // open. The whole text redacted showed the value, so the window showed its first characters.
  it("shows no part of a cookie value below an open quote that crosses the cap", () => {
    const text = `password='\n{"output": "password=:'Cookie:\\n${"B".repeat(28)}"}\n`;
    for (const cut of [false, true]) {
      const shown = redactWithinCap(text, 49, { cut });
      expect(shown).not.toContain("BBBBBB");
      expect(shown).toStartWith("password=[redacted]");
    }
  });

  // A value that redaction shortens must not let what lies past the cap into the output.
  it("shows no text from past the cap when redaction shortens the text before it", () => {
    expect(
      redactWithinCap(`password=${"z".repeat(300)} visible beyond the cap`, 50, { cut: true })
    ).toBe("password=[redacted]");
  });

  // The window is the cap and its lookahead. Its end can cut a key: what is left is too short to
  // match, so it shows as it is. Redaction shortens the window, so a cut of the output at the cap
  // reached it.
  it("shows nothing of the lookahead's end when redaction shortens the text by more than it", () => {
    const window = `password=${"z".repeat(CAP + 512 - 21)} sk-QBNDZ8P3`;
    expect(window).toHaveLength(CAP + 512);
    expect(redactWithinCap(window, CAP, { cut: true })).toBe("password=[redacted]");
  });

  it("keeps a pair whose value goes past the cap redacted whole", () => {
    const text = `password=${"z".repeat(600)}`;
    expect(redactWithinCap(text, CAP, { cut: true })).toBe("password=[redacted]");
  });

  // The JWT pattern needs both dots. A JWT whose first parts run past the window is not matched, and
  // what lies inside the cap would stay readable. Made-up parts: `Q` is the header, `W` the payload.
  describe("a JWT that the window ends inside", () => {
    const HEADER = `eyJ${"Q".repeat(40)}`;
    const jwt = (header: string, payload: string): string =>
      `${header}.${payload}.${"X".repeat(86)}`;
    const windowOf = (text: string): string => text.slice(0, CAP + REDACTION_LOOKAHEAD_CHARS);
    const before = `${"z".repeat(CAP - 20)} `;

    it.each([
      ["a payload that runs past it", "eyJ" + "W".repeat(1_200), HEADER, " "],
      ["a payload with no claim marker", "W".repeat(1_200), HEADER, " "],
      [
        "a header that runs past it, with no dot read yet",
        "eyJ" + "W".repeat(40),
        "eyJ" + "Q".repeat(1_200),
        " ",
      ],
      ["a header glued behind a dot", "eyJ" + "W".repeat(1_200), HEADER, "."],
    ])("stops at the start of %s", (_label, payload, header, glue) => {
      const text = `${before.trimEnd()}${glue}${jwt(header, payload)} tail`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(
        `${before.trimEnd()}${glue}`
      );
    });

    // The JWT pattern's characters include `-`, `_` and digits in every part: a cut that misses
    // one of them leaves the JWT's start readable. Made up.
    it("stops at the start of a JWT with `-`, `_` and digits in its header and payload", () => {
      const body = (length: number): string =>
        "Fq7_Hx-L2Mo9".repeat(Math.ceil(length / 12)).slice(0, length);
      const text = `${before}${jwt(`eyJ${body(40)}`, `eyJ${body(1_200)}`)} tail`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(before);
    });

    // Redaction before the JWT changes the text's length, so the JWT starts at another index in the
    // redacted window than in the window itself. The cut is at its index in what is shown.
    it("stops at the start of a JWT that a shortened secret comes before", () => {
      const lead = `password=${"y".repeat(40)} `;
      const filler = "z".repeat(CAP - 20 - lead.length);
      const text = `${lead}${filler} ${jwt(HEADER, `eyJ${"W".repeat(1_200)}`)} tail`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(
        `password=[redacted] ${filler} `
      );
    });

    it("takes a JWT whose signature runs past the window whole, as a marker", () => {
      const text = `${before}${HEADER}.eyJ${"W".repeat(100)}.${"X".repeat(1_200)} tail`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(`${before}[redacted]`);
    });

    it("takes a JWT that fits the window whole, and keeps what follows it up to the cap", () => {
      const text = `${before}${jwt(HEADER, `eyJ${"W".repeat(100)}`)} tail`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(`${before}[redacted]`);
    });

    // Only a run that touches the window's end can be a JWT that goes on: a short one in the middle
    // of the text is a JWT-like word that the pattern leaves alone.
    it("keeps a JWT-like run that ends before the end of the window", () => {
      const text = `see eyJabc.def in ${"z".repeat(CAP + 600)}`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(text.slice(0, CAP));
    });

    // A run with two dots is one the JWT pattern would take, if its parts were long enough. When it
    // does not take it, a run that goes on past the window does not become a JWT either.
    it("keeps a run with two dots that ends the window and that the JWT pattern leaves alone", () => {
      const text = `${before}eyJab.cd.${"e".repeat(1_200)}`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe(text.slice(0, CAP));
    });

    // A complete text has nothing past it: a run that ends it is not the start of a longer JWT, and
    // the JWT pattern has already left it alone. Only a window cut from a longer text is cut there.
    it("keeps a JWT-like run that ends a complete text, and cuts it in a cut window", () => {
      const text = `${"x".repeat(80)} eyJ${"A".repeat(30)}`;

      expect(redactWithinCap(text, CAP, { cut: false })).toBe(text.slice(0, CAP));
      expect(redactWithinCap(text, CAP, { cut: true })).toBe(`${"x".repeat(80)} `);
    });

    it("leaves the output as it is for a JWT-like run that starts past the cap", () => {
      const text = `${"z".repeat(CAP + 5)} ${jwt(HEADER, `eyJ${"W".repeat(1_200)}`)}`;

      expect(redactWithinCap(windowOf(text), CAP, { cut: true })).toBe("z".repeat(CAP));
    });

    // Every prefix of a JWT that is longer than the cap shows nothing of it: it is a marker once the
    // second part has its 8 characters and a second dot, and cut before it until then.
    it("shows nothing of any prefix of a JWT", () => {
      const whole = jwt(`eyJ${"Q".repeat(10)}`, `eyJ${"W".repeat(20)}`);
      for (let length = 6; length <= whole.length; length++) {
        const shown = redactWithinCap(whole.slice(0, length), 5, { cut: true });
        expect([length, shown === "" || shown === "[redacted]"]).toEqual([length, true]);
      }
    });
  });

  // A run of JWT starts that never reaches the window's end: the search tries only a start that no
  // JWT character comes before, so it reads the run once. Tried at every start it is quadratic:
  // with no anchor, with a `\b` anchor (a dash before each start passes it), or with an anchor
  // class that lacks the character before each start. That takes several seconds at these sizes,
  // against a few milliseconds. A row fails at 300 ms of CPU or when the cost per character grows
  // with the window (see `measureScan`), so a loaded test host does not fail it.
  it.each([
    ["JWT starts", repeated("eyJ", 30_000, { tail: " " })],
    ["JWT starts with a dash after each", repeated("eyJ-", 32_000, { tail: " " })],
    ["JWT starts with an underscore after each", repeated("eyJ_", 32_000, { tail: " " })],
  ])(
    "cuts a window of %s that miss its end in linear time",
    (_label, textAt) => {
      // Keep a cold regex compile out of the timing.
      redactWithinCap("warm up eyJabc.def", 10, { cut: true });
      expectLinearScan(cutBefore(REDACTION_LOOKAHEAD_CHARS), textAt);
    },
    SCAN_TEST_TIMEOUT_MS
  );

  // The cut reads the redacted window once more. Its cost must not grow faster than the window: a
  // quadratic scan of these shapes takes seconds at this size.
  //
  // The third item is the cap at the full size: about 1,000 characters before the window's end
  // (29,000 of about 30,000), and the cap stays that far from the end at every size of the window.
  // The row of one long header and one long payload is four times as long as the others (60,000
  // characters in each part, the cap at 119,000 of 120,006). A payload pattern that backtracks then
  // costs seconds, and the 300 ms ceiling catches it on every run. At 15,000 characters in each
  // part it cost 190 to 290 ms, and the growth check caught it in 18 of 20 runs only.
  it.each([
    ["dots between JWT starts", repeated("eyJ.", 7_500), 29_000],
    ["JWT starts with a dot after each", repeated("eyJabc.", 4_300), 29_000],
    [
      "one long header and one long payload",
      (fraction: number) => {
        const part = Math.round(60_000 * fraction);
        return `eyJ${"a".repeat(part)}.${"b".repeat(part)} x`;
      },
      119_000,
    ],
    ["many long parts", repeated(`eyJ${"a".repeat(1_000)}.`, 30), 29_000],
  ])(
    "cuts the window of %s in linear time",
    (_label, textAt, cap) => {
      redactWithinCap("warm up eyJabc.def", 10, { cut: true }); // keep a cold regex compile out of the timing
      expectLinearScan(cutBefore(textAt(1).length - cap), textAt);
    },
    SCAN_TEST_TIMEOUT_MS
  );
});

describe("containsSecretLike", () => {
  it("flags a credential shape and passes ordinary prose about tokens", () => {
    expect(containsSecretLike("DB_PASSWORD=hunter2 npm start")).toBe(true);
    expect(containsSecretLike(`key sk-${"k3J9".repeat(6)}`)).toBe(true);
    expect(containsSecretLike("The token budget resets each turn; max_tokens: 4096.")).toBe(false);
    expect(containsSecretLike("Auth uses a password manager and a bearer scheme.")).toBe(false);
  });

  // The passes still write `[redacted]]` after the head of a marker, and only the output drops that
  // `]`, so the verdict is main's. So is a marker that the cookie rule reads and puts back.
  // A credential that only the decoded text shows: the key's name is a `\u` escape.
  it("flags a credential in a JSON string that only its decoded text shows", () => {
    expect(containsSecretLike('{"note": "\\u0074oken: SEKRIT"}')).toBe(true);
  });

  it("flags a marker that the signed-URL or the cookie pattern reads", () => {
    expect(containsSecretLike("?sig=[redacted]")).toBe(true);
    expect(containsSecretLike("?sig=[redacted]]")).toBe(true);
    expect(containsSecretLike("Cookie: [redacted]")).toBe(true);
  });
});

describe("addsSecretLike", () => {
  const KEY = "sk-ABCDEFGHIJKLMNO";

  // The guard refuses at least what main's refuses: the regex passes report each value they take out
  // as main's do, and a value the cookie reader takes out of the previous text excuses none of
  // theirs. Expected values are main's, except where the reader adds a refusal.
  it.each([
    ["", "Cookie:", true],
    ["", "cookie:", true],
    ["'`", "cookie:", true],
    ["", "Cookie: \nnext", true],
    ["", "Cookie: [redacted]", true],
    ["notes\n", '{"cookie": ""}', true],
    ["Cookie: a\n", "Cookie: [redacted]\n", true],
    ["Cookie:\n", "Cookie:", false],
    ["Cookie: [redacted]\n", "Cookie: [redacted]", false],
    ['{"cookie": "[redacted]"}', '{"cookie": "[redacted]"}', false],
    // Main misses the pair after its marker; the reader takes it out, so the guard refuses it.
    ["Cookie: [redacted]\n", "Cookie: [redacted]; sid=S\n", true],
  ])("judges %j then %j as main's guard does: %p", (previous, updated, expected) => {
    expect(addsSecretLike(previous, updated)).toBe(expected);
    expect(addsSecretLike(updated, updated)).toBe(false);
  });

  // A value that only a decoded JSON string shows counts as the regex passes' values do.
  it("refuses a credential in a JSON string that only its decoded text shows", () => {
    const held = '{"note": "\\u0074oken: SEKRIT"}';

    expect(addsSecretLike('{"note": "hello"}', held)).toBe(true);
    expect(addsSecretLike(held, held)).toBe(false);
    expect(addsSecretLike(held, '{"note": "\\u0074oken: SEKRIT", "more": "notes"}')).toBe(false);
    expect(addsSecretLike(held, '{"note": "\\u0074oken: SEKRIT", "more": "token: OTHER"}')).toBe(
      true
    );
  });

  // The same value taken out by the other source excuses nothing. Only the reader sees a name behind
  // an escaped tab, and only the key/value regex sees `password:`; both take out `SEKRIT`.
  describe("keeps the regex passes' values apart from the reader's", () => {
    const byReader = String.raw`a\tCookie: SEKRIT`;
    const byRegex = "password: SEKRIT";

    it("refuses a value the regex takes out that the previous text held only by the reader", () => {
      // Main's guard refuses this too: its regex never read the previous text's header.
      expect(addsSecretLike(byReader, byRegex)).toBe(true);
    });

    it("refuses a value the reader takes out that the previous text held only by the regex", () => {
      expect(addsSecretLike(byRegex, byReader)).toBe(true);
    });

    it("refuses a second regex copy that only a reader copy could cover", () => {
      expect(addsSecretLike(`${byRegex}\n${byReader}`, `${byRegex}\n${byRegex}`)).toBe(true);
    });

    // Each regex pass reports as the regex: the cookie regex, a standalone pattern, the key/value
    // pattern. Main's guard refuses each of these too.
    it.each([
      ["the cookie regex", `Cookie${" ".repeat(49)}: SEKRIT`, "Cookie: SEKRIT"],
      ["a standalone pattern", byReader, "?sig=SEKRIT"],
      ["the key/value pattern", byReader, "token: SEKRIT"],
    ])(
      "refuses a value %s takes out that the previous text held only by the reader",
      (_label, previous, updated) => {
        expect(addsSecretLike(previous, updated)).toBe(true);
      }
    );

    it("refuses a second copy of a value only the reader takes out", () => {
      expect(addsSecretLike(byReader, `${byReader}\n${byReader}`)).toBe(true);
    });
  });

  // The guard counts each value as often as it occurs, and compares only what each pass takes out,
  // not the name before it, as main's does.
  describe("counts values as main's guard does", () => {
    it("passes a text that holds the same value twice against itself", () => {
      const twice = "password: SEKRIT\npassword: SEKRIT";
      expect(addsSecretLike(twice, twice)).toBe(false);
    });

    it.each([
      ["a cookie header renamed", "Cookie: SEKRIT", "Set-Cookie: SEKRIT"],
      ["a secret key renamed", "password: SEKRIT", "token: SEKRIT"],
    ])("passes %s that keeps its value", (_label, previous, updated) => {
      expect(addsSecretLike(previous, updated)).toBe(false);
    });
  });

  it("flags an edit that swaps one credential for another, which keeps their count", () => {
    expect(addsSecretLike(`password: old-secret\nsk-\nABCDEFGHIJKLMNO\n`, `${KEY}\n`)).toBe(true);
  });

  it("flags a credential swapped for another of the same shape", () => {
    expect(addsSecretLike("key sk-ABCDEFGHIJKLMNO\n", "key sk-PQRSTUVWXYZABCD\n")).toBe(true);
  });

  // A text that holds a tracked `]` reads its key/value pairs through another path: the guard must
  // still tell one value from another there.
  it("flags a key's value swapped for another beside a signed URL", () => {
    const signed = "&sig=sk-ABCDEFGHIJKLMNOP";
    expect(addsSecretLike(`password=hunter2 ${signed}`, `password=hunter3 ${signed}`)).toBe(true);
    expect(addsSecretLike(`password=hunter2 ${signed}`, `password=hunter2 ${signed}\n`)).toBe(
      false
    );
  });

  it("flags a second copy of a credential the file held once", () => {
    expect(addsSecretLike(`${KEY}\n`, `${KEY}\n${KEY}\n`)).toBe(true);
  });

  it("flags a changed cookie value, which the cookie pass reads before the others", () => {
    expect(addsSecretLike("Cookie: session=one\n", "Cookie: session=two\n")).toBe(true);
  });

  it("passes edits that keep, move or remove the credentials a file held", () => {
    const held = `notes\n${KEY}\nCookie: session=one\npassword: hunter2-correct-horse\n`;
    expect(addsSecretLike(held, held.replace("notes", "more notes"))).toBe(false);
    expect(
      addsSecretLike(held, `password: hunter2-correct-horse\nCookie: session=one\n${KEY}\n`)
    ).toBe(false);
    expect(addsSecretLike(held, "notes\n")).toBe(false);
    expect(addsSecretLike("", "notes about token budgets\n")).toBe(false);
  });

  it("flags an edit inside a matched value, the accepted false refusal", () => {
    expect(addsSecretLike('password: "old words"\n', 'password: "new words"\n')).toBe(true);
  });
});
