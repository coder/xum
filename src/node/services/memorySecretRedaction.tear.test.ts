// Rule properties for memorySecretRedaction.ts (the documented shape table, an exact template for
// "ordinary text stays", the glued table), each from the laws of the retired
// tests/oracles/memorySecretRedaction.oracle.ts and their authority (the source's documented shapes
// in STANDALONE_SECRET_PATTERNS, the key pair and the cookie header; Thomas Kosiewski's decisions of
// 2026-12-03, 12-04 Option B, 12-15 Option A). The tables restate those documented shapes and lines.
import { expect } from "bun:test";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  addsSecretLike,
  containsSecretLike,
  redactSecretLike,
  redactWithinCap,
} from "./memorySecretRedaction";
import {
  COOKIE_BEHIND_KEY,
  SHAPES,
  type Shape,
  SECRET_CHARS,
  SYMBOLS,
  PROSE,
  REFUSED_ORDINARY,
  KEY_AT_END,
  GLUED,
  GLUED_CHARS,
  enc,
  leaked,
  secretFor,
  body,
  type Line,
  type Planned,
  plan,
  planLine,
  note,
  anyLine,
  anyNote,
  unpromisedSecrets,
  readOnOverEscapedBreaks,
} from "./memorySecretRedaction.tear.testUtils";

const SEED = { seed: 1 };
const M = "[redacted]";
const shapeIndex = (shape: Shape) => SHAPES.indexOf(shape);
// The oracle's limit on "ordinary text stays": behind an unclosed single-quoted value nothing is
// promised to stay. (The limit of "secrets go" is unpromisedSecrets.)
const stays = (p: Planned, layers: number) =>
  !p.shape ||
  !(
    layers > 0 &&
    (p.shape.unclosedSingleQuote === true || COOKIE_BEHIND_KEY.has(shapeIndex(p.shape)))
  );

propTest(
  "secrets go: no six-character run of any secret survives",
  SEED,
  property(anyNote, ({ lines, layers }, cx) => {
    const planned = plan(lines, layers);
    const unpromised = unpromisedSecrets(planned, layers);
    const secrets = planned.flatMap((p) =>
      p.secret !== undefined && !unpromised.includes(p.secret) ? [p.secret] : []
    );
    cx.collect(`layers ${layers}`);
    const text = enc(planned.map((p) => p.text).join("\n"), layers);
    const out = redactSecretLike(text);
    // An unpromised secret that stays is not read as a run of a promised one: bodies can share runs.
    const shown = unpromised.reduce((t, secret) => t.split(secret).join(" "), out);
    expect(leaked(shown, secrets), `leak in ${JSON.stringify(text)}`).toBeUndefined();
    if (secrets.length > 0) expect(containsSecretLike(text), "the guard refuses it").toBe(true);
  })
);

const escapeRegExp = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapedInside = (t: string, layers: number) => {
  for (let i = 0; i < layers; i++) t = JSON.stringify(t).slice(1, -1);
  return t;
};
const anyOf = (ts: string[]) => `(?:${ts.map(escapeRegExp).join("|")})`;
const prefixesOf = (t: string) => Array.from({ length: t.length + 1 }, (_, n) => t.slice(0, n));
const suffixesOf = (t: string) => Array.from({ length: t.length + 1 }, (_, n) => t.slice(n));
const SLOT = "\uE000";
/** Where a value was: one marker, with at most the credential's own text before and after its secret. */
function slotOf(p: Planned, layers: number): string {
  const kept = p.shape!.kept ?? { before: "", after: "" };
  const full = p.text.slice(p.lead!.length);
  const at = full.indexOf(p.secret!);
  const before = escapedInside(full.slice(kept.before.length, at), layers);
  const after = escapedInside(
    full.slice(at + p.secret!.length, full.length - kept.after.length),
    layers
  );
  return `${anyOf(prefixesOf(before))}${escapeRegExp(M)}${anyOf(suffixesOf(after))}`;
}
const ENDS_IN_KEY = (p: Planned) => KEY_AT_END.includes(p.text) || p.shape?.endsInAKey === true;
propTest(
  "ordinary text stays: every ordinary line as it was, and one marker where each value was",
  SEED,
  property(
    note,
    gen.int({ min: 0, max: REFUSED_ORDINARY.length - 1 }),
    gen.bool(),
    ({ lines, layers }, r, refused) => {
      let planned = plan(lines, layers).filter((p) => stays(p, layers));
      // The oracle's limit: behind a credential that only an escaped note's decoded reading shows
      // (redaction reads its output again), a curl cookie's marker takes its argument's closing
      // quote, and the oracle wrote such a cookie as prose.
      if (layers > 0 && planned.some((p) => p.shape?.name === "bearer after a vertical tab"))
        planned = planned.map((p) =>
          p.shape?.name.includes("glued behind its quote") === true ? { text: PROSE[0] } : p
        );
      // A key that ends its line takes the next line's first word: it stands only on a raw note's last line.
      planned = planned.map((p, i) =>
        ENDS_IN_KEY(p) && !(i === planned.length - 1 && layers === 0) ? { text: PROSE[0] } : p
      );
      if (refused) planned.splice(planned.length > 1 ? 1 : 0, 0, { text: REFUSED_ORDINARY[r] });
      if (planned.length === 0) return;
      const slots: string[] = [];
      const template = planned
        .map((p) => {
          if (!p.shape) return p.text;
          const kept = p.shape.kept ?? { before: "", after: "" };
          slots.push(slotOf(p, layers));
          return `${p.lead ?? ""}${kept.beforeAs ?? kept.before}${SLOT}${kept.after}`;
        })
        .join("\n");
      const pieces = enc(template, layers).split(SLOT).map(escapeRegExp);
      const shape = new RegExp(
        `^${pieces.map((piece, i) => (i === 0 ? piece : slots[i - 1] + piece)).join("")}$`
      );
      const text = enc(planned.map((p) => p.text).join("\n"), layers);
      const out = redactSecretLike(text);
      expect(shape.test(out), `shape of ${JSON.stringify(text)} -> ${JSON.stringify(out)}`).toBe(
        true
      );
      if (planned.every((p) => !p.shape) && !refused)
        expect(containsSecretLike(text), "prose holds no credential").toBe(false);
    }
  )
    // A JSON cookie key on the last line of a note escaped twice: its value's closing quote sits
    // behind three backslashes, and the closes of the two strings around it follow at once
    // (memorySecretRedaction.ts, followsClose). The quote and both closes stay. Only generated
    // notes reached this close before, and they change with the shapes (the gap check of #8756).
    .example([
      {
        lines: [
          {
            kind: "cred",
            s: SHAPES.findIndex((x) => x.name === "json cookie key at the end of its line"),
            body: "BCDFGHJKLMNPQRSTVWXYZ0123",
            lead: 0,
          },
        ],
        layers: 2,
      },
      0,
      false,
    ])
);

propTest(
  "refused ordinary lines and keys at the end stay, and the guard refuses only the first",
  SEED,
  property(
    gen.array(gen.int({ min: 0, max: PROSE.length - 1 }), { maxLength: 3 }),
    gen.int({ min: 0, max: REFUSED_ORDINARY.length - 1 }),
    gen.int({ min: 0, max: KEY_AT_END.length - 1 }),
    (ps, r, k) => {
      const prose = ps.map((i) => PROSE[i]);
      const refused = [...prose, REFUSED_ORDINARY[r]].join("\n");
      expect(redactSecretLike(refused), "refused line stays").toBe(refused);
      expect(containsSecretLike(refused), "main's guard refuses it").toBe(true);
      const atEnd = [...prose, KEY_AT_END[k]].join("\n");
      expect(redactSecretLike(atEnd), "key at the end stays").toBe(atEnd);
      expect(containsSecretLike(atEnd), "a key at the end is no credential").toBe(false);
    }
  )
);

propTest(
  "a credential glued to a word is ordinary",
  SEED,
  property(
    gen.int({ min: 0, max: GLUED.length - 1 }),
    gen.stringOf(gen.constantFrom(...GLUED_CHARS), { minLength: 24, maxLength: 32 }),
    (g, s) => {
      const t = GLUED[g](s);
      expect(redactSecretLike(t), "stays").toBe(t);
      expect(containsSecretLike(t), "no credential").toBe(false);
    }
  )
);

// "guards agree on edits" (the oracle's memory-redaction-guards-agree). Statement: for every note,
// also JSON-escaped once or twice, containsSecretLike is true exactly when the note holds a
// credential or a line that main's guard refuses. For every edit that keeps, moves, copies or deletes
// lines, renames the key of a `name=value` or `name: value` pair and keeps its value as written, and
// adds ordinary lines or credentials, addsSecretLike(previous, updated) is true when updated holds
// some credential more often than previous does or holds such a line where previous holds none,
// and false when neither holds such a line and no credential is more often.
// Limits: No edit inside a line (the accepted false refusal of an edit inside a matched value), and
// no rename that changes how the value is written: quoting it or moving it into a cookie header
// changes the value the passes take out, and is refused. Both files have the same JSON layers, at
// most two. Where a file holds a line that main's guard refuses, addsSecretLike is promised only to
// refuse an added credential: main's key read of that line runs to the next quote in the text, so an
// edit after it can read as a new value and be refused, as on main. The same holds where a
// JSON-escaped file holds a value in a single-quoted shell argument that no `'` closes on its line:
// escaped once, on the file's last line it takes the string's closing quote, and escaped twice it
// reads on through the lines below it ("ordinary text stays" states why), so an edit below it can
// read as a new value and be refused, as on main. It holds too where, in a JSON-escaped file, the
// value of a key inside another key's quoted value reads on over the escaped line breaks to a later
// quote, so the key pass skips the keys inside the quoted values of the lines it covers: an edit
// that ends that read-on can make the key pass take a value it skipped, and be refused; in a raw
// file such a value counts for the key pass only to the end of its line, so raw files are not
// affected, and the refusal fails closed (it shows no secret).
const RENAMES: Array<[(s: string) => string, (s: string) => string]> = [
  [(s) => `password=${s}`, (s) => `API_KEY: ${s}`],
  [(s) => `DB_PASSWORD = ${s}`, (s) => `client_secret:${s}`],
  [(s) => `API_KEY: ${s}`, (s) => `password=${s}`],
];
propTest(
  "guards agree on edits",
  SEED,
  property(
    note,
    gen.int({ min: 0, max: PROSE.length - 1 }),
    body,
    gen.int({ min: 0, max: RENAMES.length - 1 }),
    ({ lines }, p, extra, rn) => {
      const planned = plan(lines, 0).filter((x) => !x.shape?.endsInAKey);
      // Both are files, as the oracle wrote them: each line ends in a line break.
      const file = (texts: string[]) => texts.map((t) => `${t}\n`).join("");
      const texts = planned.map((x) => x.text);
      const n = file(texts);
      expect(addsSecretLike(n, file([...texts, PROSE[p]])), "adding prose adds none").toBe(false);
      expect(addsSecretLike(n, n), "keeping adds none").toBe(false);
      const fresh = `password=${extra}ZZZZ`;
      expect(addsSecretLike(n, file([...texts, fresh])), "adding a credential adds one").toBe(true);
      const creds = planned.filter((x) => x.secret);
      if (creds.length > 0) {
        expect(addsSecretLike(n, file([...texts, creds[0].text])), "a copy is more often").toBe(
          true
        );
        const without = file(planned.filter((x) => x !== creds[0]).map((x) => x.text));
        expect(addsSecretLike(n, without), "deleting a line adds none").toBe(false);
      }
      const [from, to] = RENAMES[rn];
      expect(
        addsSecretLike(from(extra) + "\n", to(extra) + "\n"),
        "a renamed key with its value is the same credential"
      ).toBe(false);
    }
  )
);

// The quoted-marker forms (law "a quoted marker is no credential"): [render, refused by main's guard].
// [render, refused by main guard, a tail goes on it, punctuation may follow]
const MARKED: Array<[(a: string) => string, boolean, boolean, boolean?]> = [
  [(a) => `password=${M}${a}`, false, true],
  [(a) => `API_KEY: ${M}${a}`, false, true],
  [(a) => `Authorization: Bearer ${M}${a}`, true, true],
  [(a) => `Use \`DB_PASSWORD=${M}${a}\` in CI.`, false, true],
  [(a) => `https://acct.blob.test/f.txt?sv=1&sig=${M}${a}`, true, true],
  [(a) => `Cookie: ${M}${a}`, true, true, false],
  [(a) => `Set-Cookie: ${M}${a}`, true, true, false],
  [(a) => `curl -H "Cookie: ${M}${a}" https://example.com`, true, true, false],
  [(a) => `credential: "${M}"${a}`, true, true],
  [(a) => `{"password": "${M}"}${a}`, true, false],
  [(a) => `{"cookie": "${M}", "host": "h"}${a}`, true, false],
  [(a) => `postgres://${M}@db.internal/app${a}`, false, false],
];
const PUNCT = ["", ".", "]", "\u3002", ")", ", then rotate it"];
propTest(
  "a quoted marker is no credential, a tail behind it is",
  SEED,
  property(
    gen.int({ min: 0, max: MARKED.length - 1 }),
    gen.constantFrom(...PUNCT),
    gen.stringOf(gen.constantFrom(...SECRET_CHARS), { minLength: 4, maxLength: 10 }),
    gen.int({ min: 0, max: PROSE.length - 1 }),
    (m, punct, tail, p) => {
      const [render, refused, tails, punctuation] = MARKED[m];
      if (punctuation === false) punct = "";
      const t = `${PROSE[p]}\n${render(punct)}`;
      expect(redactSecretLike(t), "comes back as it is").toBe(t);
      expect(containsSecretLike(t), refused ? "main's guard refuses it" : "no credential").toBe(
        refused
      );
      if (!refused)
        expect(addsSecretLike(PROSE[p], t), "adding a quoted marker adds none").toBe(false);
      if (tails && punct === "") {
        const tailed = `${PROSE[p]}\n${render(tail)}`;
        expect(containsSecretLike(tailed), "a tail is a credential").toBe(true);
        expect(addsSecretLike(t, tailed), "adding a tail adds one").toBe(true);
      }
    }
  )
);

propTest(
  "a capped window shows only its own text and no part of a credential that starts inside it",
  SEED,
  property(
    gen.array(gen.int({ min: 0, max: PROSE.length - 1 }), { maxLength: 3 }),
    gen.int({ min: 0, max: SHAPES.length - 1 }),
    body,
    gen.int({ min: 0, max: 40 }),
    gen.bool(),
    (ps, s, b, into, cut) => {
      const shape = SHAPES[s];
      const head = ps.map((i) => PROSE[i]).join("\n");
      const secret = secretFor(shape, b, 0);
      const cred = shape.render(secret);
      const text = `${head}${head ? "\n" : ""}${cred}\nZebra crossing ahead.`;
      const credStart = text.indexOf(cred);
      const secretStart = text.indexOf(secret);
      const cap = Math.min(secretStart + into, text.length - 1);
      if (cap <= credStart) return;
      const shown = redactWithinCap(text, cap, { cut });
      expect(redactSecretLike(text).startsWith(shown), "prefix of the whole").toBe(true);
      expect(leaked(shown, [secret]), "no part of the secret").toBeUndefined();
      const z = text.indexOf("Zebra");
      if (z >= cap) expect(shown.includes("Zebra"), "nothing past the cap").toBe(false);
      if (z + 5 <= cap) expect(shown.includes("Zebra"), "all of the cap's own text").toBe(true);
    }
  )
);

// The cap's lower bound (decision 2026-12-04): the window holds at least what redactSecretLike of
// the text and of its first cap characters agree on, except that with cut it may stop where a run
// that could start a JWT ends the redacted text. A canary that only the text past the cap holds is
// never shown. Texts are raw (no JSON layer), joined by the line breaks the oracle's domain allows.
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
  M,
  "]",
  "[",
  '"',
  "'",
  "\\",
  '\\"',
  " ",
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
const CAP_BREAKS = ["\n", "\u2028", "\u2029", "\\n", "\\\\n"];
const CANARY = "\u00a7";
const OPEN_JWT_RUN = /^eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$/;
propTest(
  "a capped window keeps what its head and the whole agree on, and never shows the canary past the cap",
  SEED,
  property(
    gen.array(gen.constantFrom(...PIECES), { maxLength: 12 }),
    gen.array(gen.constantFrom(...PIECES), { maxLength: 6 }),
    gen.constantFrom(...CAP_BREAKS),
    gen.int({ min: 0, max: 40 }),
    gen.bool(),
    (headParts, tailParts, br, extra, cut) => {
      const head = headParts.join("");
      const text = `${head}${br}${tailParts.join("")}${CANARY}`;
      const cap = Math.min(text.length - 1, head.length + extra);
      const whole = redactSecretLike(text);
      const shown = redactWithinCap(text, cap, { cut });
      expect(whole.startsWith(shown), "prefix").toBe(true);
      expect(shown.includes(CANARY), "no canary").toBe(false);
      const first = redactSecretLike(text.slice(0, cap));
      let agreed = 0;
      while (agreed < first.length && first[agreed] === whole[agreed]) agreed++;
      if (shown.length < agreed)
        expect(cut && OPEN_JWT_RUN.test(whole.slice(shown.length)), "keeps the agreed prefix").toBe(
          true
        );
    }
  )
);

// Tails behind a marker (law "a quoted marker is no credential"): a letter or digit of any script
// behind the marker is a credential, punctuation is not; a tail added again is one more.
const TAIL_LEADS = ["", ".", "-", "_", "]"];
const EDGE_CHARS = ["0", "9", "a", "z", "A", "Z", "\u00e9", "\u0663", "\u79d8"];
const TAILED = MARKED.filter(([, , tails]) => tails);
propTest(
  "a tail of any script's letter or digit behind a marker is a credential, and each copy counts",
  SEED,
  property(
    gen.int({ min: 0, max: TAILED.length - 1 }),
    gen.constantFrom(...TAIL_LEADS),
    gen.constantFrom(...EDGE_CHARS),
    gen.constantFrom(...SYMBOLS.split("")),
    gen.int({ min: 0, max: PROSE.length - 1 }),
    (m, lead, edge, sym, p) => {
      const [render, , , punctuation] = TAILED[m];
      if (punctuation === false && lead !== "") return;
      const note = `${PROSE[p]}\n${render(lead + edge)}`;
      expect(containsSecretLike(note), `tail ${JSON.stringify(lead + edge)} is a credential`).toBe(
        true
      );
      expect(addsSecretLike(PROSE[p], note), "adding it adds one").toBe(true);
      expect(addsSecretLike(note, `${note}\n${render(lead + edge)}`), "a copy is one more").toBe(
        true
      );
      expect(
        addsSecretLike(note, `${render(lead + edge)}\n${PROSE[p]}`),
        "moving it adds none"
      ).toBe(false);
      const symbolsOnly = `${PROSE[p]}\n${render(lead + sym)}`;
      if (m === 0 && lead !== "]")
        expect(
          containsSecretLike(symbolsOnly),
          "symbols behind password=[redacted] are no credential"
        ).toBe(false);
    }
  )
);

// Unsettled text fails closed (decision 2026-12-15): prose above a credential only the decoded
// reading shows and a curl cookie with n shell words behind it, escaped once, twice or as a JSON
// value, redacts to a text redaction leaves as it is (prose as escaped) or to the marker alone;
// with n <= 1 it settles (REDACTION_ROUNDS_MAX).
const UNSETTLED_HEAD = 'password=_"x"\n-H "Cookie: x":x';
const WORD = ` "'":x`;
const ESCAPINGS: Array<[string, (t: string) => string, (l: string) => string]> = [
  ["once", (t) => JSON.stringify(t), (l) => JSON.stringify(l).slice(1, -1)],
  [
    "twice",
    (t) => JSON.stringify(JSON.stringify(t)),
    (l) => JSON.stringify(JSON.stringify(l).slice(1, -1)).slice(1, -1),
  ],
  ["json value", (t) => JSON.stringify({ output: t }), (l) => JSON.stringify(l).slice(1, -1)],
];
propTest(
  "unsettled text fails closed, and settles within the bound",
  SEED,
  property(
    gen.array(gen.int({ min: 0, max: PROSE.length - 1 }), { maxLength: 2 }),
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: ESCAPINGS.length - 1 }),
    (leads, n, e) => {
      const [, escape, inside] = ESCAPINGS[e];
      const prose = leads.map((i) => PROSE[i]).filter((l) => l !== "");
      const note = escape([...prose, UNSETTLED_HEAD + WORD.repeat(n)].join("\n"));
      const out = redactSecretLike(note);
      if (out === M) {
        expect(n > 1, "fails closed only past the bound").toBe(true);
        return;
      }
      expect(redactSecretLike(out), "settled: redaction leaves it as it is").toBe(out);
      for (const l of prose) expect(out.includes(inside(l)), `prose stays: ${l}`).toBe(true);
    }
  )
);

// "escaped redaction stays" (the oracle's memory-redaction-escaped-redaction-stays; #8126, the
// decision of 2026-12-15, Option S1): for every raw note whose redaction a second redaction leaves
// as it is, the note JSON-escaped once, twice or as a JSON object's value redacts to a text that a
// second redaction leaves as it is. Its limits: a note whose own redaction a second pass changes is
// out of the domain, and so is a value in a single-quoted shell argument that no `'` closes on its
// line (its second redaction takes the closing quote of the note's string, as main's reading does).
// The oracle's state "a glued header above another credential": a curl cookie with a header name
// glued behind its quote, whose marker the decoded reading writes joins its frame to the lines
// below, so a second reading takes more of them, which the rounds of redactSecretLike take at once.
// Drawn notes reach it only by chance: a redaction without rounds fails this law on 4 of 2559 drawn
// notes in its domain, and on 154 of 822 that start with it, so half the notes start with it.
const GLUED_HEADER = SHAPES.findIndex(
  (x) => x.name === "curl cookie with a header name glued behind its quote"
);
propTest(
  "escaped redaction stays: a second redaction of an escaped note's redaction takes nothing more",
  SEED,
  property(
    anyNote,
    gen.int({ min: 0, max: ESCAPINGS.length - 1 }),
    gen.frequency<string | null>([
      [1, gen.constant(null)],
      [1, body],
    ]),
    ({ lines }, e, glued, cx) => {
      const above: Line[] =
        glued === null ? [] : [{ kind: "cred", s: GLUED_HEADER, body: glued, lead: 0 }];
      const planned = plan([...above, ...lines], 0);
      const text = planned.map((p) => p.text).join("\n");
      const raw = redactSecretLike(text);
      if (
        redactSecretLike(raw) !== raw ||
        planned.some((p) => p.shape?.unclosedSingleQuote === true)
      ) {
        cx.collect("out of the domain");
        return;
      }
      const [name, escape] = ESCAPINGS[e];
      cx.collect(name);
      const out = redactSecretLike(escape(text));
      expect(redactSecretLike(out), `redacted again: ${JSON.stringify(out)}`).toBe(out);
    }
  )
);

// "escaped guards refuse what raw refuses" (the oracle's
// memory-redaction-escaped-guards-refuse-what-raw-refuses; Option A on PR 8699, the decision of
// 2026-12-15): for every edit of the guard law's files (keep, move, copy or delete lines, rename a
// pair's key, add lines) and both files JSON-escaped the same way, each guard that refuses the raw
// files refuses the escaped ones. Only refusal carries over (its limit).
type Edit =
  | { op: "keep"; at: number }
  | { op: "add"; line: Line }
  | { op: "rename"; at: number; key: number };
const RENAMED_KEYS = ["password pair", "api key pair", "db password pair", "client secret pair"];
const RENAMES_FROM = new Set([...RENAMED_KEYS, "password pair of symbols"]);
// Only the decoded reading takes a value on the line under its key out of an escaped file (the
// oracle's constructed history): an added line is one in five times such a value, which drawn
// lines reach by chance (one shape of the table's).
const VALUE_UNDER_ITS_KEY = SHAPES.findIndex(
  (x) => x.name === "password with its value on the next line"
);
const addedLine: Gen<Line> = gen.frequency<Line>([
  [4, anyLine],
  [1, body.map((b): Line => ({ kind: "cred", s: VALUE_UNDER_ITS_KEY, body: b, lead: 0 }))],
]);
const edit: Gen<Edit> = gen.frequency<Edit>([
  [3, gen.int({ min: 0, max: 7 }).map((at): Edit => ({ op: "keep", at }))],
  [1, addedLine.map((line): Edit => ({ op: "add", line }))],
  [
    1,
    gen
      .record({
        at: gen.int({ min: 0, max: 7 }),
        key: gen.int({ min: 0, max: RENAMED_KEYS.length - 1 }),
      })
      .map((r): Edit => ({ op: "rename", ...r })),
  ],
]);
/** The line with its pair's key renamed, its lead and secret kept. */
function renamed(p: Planned, key: number): Planned {
  if (!p.shape || !RENAMES_FROM.has(p.shape.name)) return p;
  const shape = SHAPES.find((x) => x.name === RENAMED_KEYS[key])!;
  return { ...p, shape, text: (p.lead ?? "") + shape.render(p.secret!) };
}
// A key that ends its line takes the next line's first word: in a file, where every line ends in a
// line break, it stands only as the last line (the oracle's keysWhereTheyStay).
const keysWhereTheyStay = (lines: Planned[]): Planned[] =>
  lines.map((p, i) => (i < lines.length - 1 && ENDS_IN_KEY(p) ? { text: PROSE[0] } : p));
const fileOf = (lines: Planned[]) => lines.map((p) => `${p.text}\n`).join("");
const GUARDS: Array<[string, (previous: string, updated: string) => boolean]> = [
  ["containsSecretLike(previous)", (previous) => containsSecretLike(previous)],
  ["containsSecretLike(updated)", (_previous, updated) => containsSecretLike(updated)],
  ["addsSecretLike", (previous, updated) => addsSecretLike(previous, updated)],
];
propTest(
  "escaped guards refuse what raw refuses",
  SEED,
  property(
    anyNote,
    gen.array(edit, { maxLength: 10 }),
    gen.int({ min: 0, max: ESCAPINGS.length - 1 }),
    ({ lines }, edits, e, cx) => {
      const previous = plan(lines, 0);
      // A kept or renamed line keeps its secret; an added line's secret is new.
      const updated = edits.map((op, i) => {
        if (op.op === "add") return planLine(op.line, 100 + i, 0);
        const p = previous[op.at % previous.length];
        return op.op === "rename" ? renamed(p, op.key) : p;
      });
      const raw: [string, string] = [
        fileOf(keysWhereTheyStay(previous)),
        fileOf(keysWhereTheyStay(updated)),
      ];
      const [name, escape] = ESCAPINGS[e];
      const escaped: [string, string] = [escape(raw[0]), escape(raw[1])];
      for (const [guard, call] of GUARDS) {
        if (!call(...raw)) continue;
        cx.collect(`${guard} refuses`);
        expect(call(...escaped), `${guard}, ${name}: refused raw, so refused escaped`).toBe(true);
      }
    }
  )
);

// "guards agree on edits", its false-refusal half over JSON-escaped files: files of the raw
// property's grammar, as the oracle wrote them escaped (escaped renders, the escaping witnesses as
// raw, a cookie header behind a key's value of punctuation as prose, keys that end a line only
// last), escaped once or twice, and edits that keep, move, copy or delete lines and add ordinary
// lines. Where no credential is more often, addsSecretLike is false, unless a limit excuses it.
const WITNESSES = [
  "shell value glued behind markup in double quotes",
  "password with its value on the next line",
];
const escapedFileLine = (p: Planned): Planned => {
  if (!p.shape) return p;
  if (COOKIE_BEHIND_KEY.has(shapeIndex(p.shape))) return { text: PROSE[0] };
  if (WITNESSES.includes(p.shape.name))
    return { ...p, text: (p.lead ?? "") + p.shape.render(p.secret!) };
  return p;
};
type KeptOrAdded = { op: "keep"; at: number } | { op: "add"; prose: number };
const keptOrAdded: Gen<KeptOrAdded> = gen.frequency<KeptOrAdded>([
  [3, gen.int({ min: 0, max: 7 }).map((at): KeptOrAdded => ({ op: "keep", at }))],
  [
    1,
    gen.int({ min: 0, max: PROSE.length - 1 }).map((prose): KeptOrAdded => ({ op: "add", prose })),
  ],
]);
const counts = (lines: Planned[]) => {
  const m = new Map<string, number>();
  for (const p of lines) if (p.secret !== undefined) m.set(p.secret, (m.get(p.secret) ?? 0) + 1);
  return m;
};
/**
 * The limit on a value in a single-quoted shell argument that no `'` closes on its line: escaped
 * once, where such a line is either file's last; escaped twice, where the text below the first such
 * line differs between the files.
 */
function unclosedQuoteExcuses(previous: Planned[], updated: Planned[], layers: number): boolean {
  const unclosed = (p: Planned) => p.shape?.unclosedSingleQuote === true;
  if (layers === 1)
    return [previous, updated].some((f) => f.length > 0 && unclosed(f[f.length - 1]));
  return [previous, updated].some((f) => {
    const at = f.findIndex(unclosed);
    if (at === -1) return false;
    const below = (g: Planned[]) => {
      const i = g.findIndex((p) => p.text === f[at].text);
      return i === -1 ? null : fileOf(g.slice(i + 1));
    };
    return below(previous) !== below(updated);
  });
}
propTest(
  "guards agree on escaped edits: an edit that adds no credential is let through",
  SEED,
  property(
    note,
    gen.array(keptOrAdded, { maxLength: 10 }),
    gen.int({ min: 1, max: 2 }),
    ({ lines }, edits, layers, cx) => {
      const previous = plan(lines, layers).map(escapedFileLine);
      const updated = edits.map((op) =>
        op.op === "add" ? { text: PROSE[op.prose] } : previous[op.at % previous.length]
      );
      const [before, after] = [keysWhereTheyStay(previous), keysWhereTheyStay(updated)];
      const held = counts(before);
      if ([...counts(after)].some(([secret, n]) => n > (held.get(secret) ?? 0))) {
        cx.collect("a credential more often");
        return;
      }
      const raw = [fileOf(before), fileOf(after)];
      const refused = addsSecretLike(enc(raw[0], layers), enc(raw[1], layers));
      if (!refused) {
        cx.collect("let through");
        return;
      }
      const excused =
        unclosedQuoteExcuses(before, after, layers) ||
        readOnOverEscapedBreaks(raw[0], raw[1], layers);
      cx.collect(excused ? "refused, excused by a limit" : "refused");
      expect(excused, `refused, escaped ${layers}: ${JSON.stringify(raw)}`).toBe(true);
    }
  )
);
