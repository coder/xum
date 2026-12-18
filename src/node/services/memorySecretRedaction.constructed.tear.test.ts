// Tear tests of memorySecretRedaction.ts on the constructed notes of the retired
// tests/oracles/memorySecretRedaction.oracle.ts (its `constructed` histories of "secrets go",
// "guards agree", "a quoted marker is no credential" and "cap shows only its own text"), each
// checked against the rule of its law. Pinned inputs: a tear property over the layer and the cap's
// lookahead.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  addsSecretLike,
  containsSecretLike,
  redactSecretLike,
  redactWithinCap,
} from "./memorySecretRedaction";
import {
  COOKIE_BEHIND_KEYS,
  NAME_AT_ARGUMENT_QUOTE,
  READS_ON_BELOW,
  SHAPES,
  readOnOverEscapedBreaks,
  secretFor,
} from "./memorySecretRedaction.tear.testUtils";

const SEED = { seed: 1, maxRuns: 10 };
const M = "[redacted]";
const PROSE0 = "Notes from the deploy run.";
const enc = (t: string, layers: number) => {
  for (let i = 0; i < layers; i++) t = JSON.stringify(t);
  return t;
};
const inside = (t: string, layers: number) => {
  for (let i = 0; i < layers; i++) t = JSON.stringify(t).slice(1, -1);
  return t;
};
const runs = (s: string) => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6));
const leak = (out: string, secrets: string[]) => secrets.flatMap(runs).find((r) => out.includes(r));
const shape = (name: string) => SHAPES.find((s) => s.name === name)!;
const SHELL_WORD_NOTES = [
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
const BODIES = [
  "BCDFGHJKLMNPQRSTVWXYZ0123",
  "bcdfghjklmnpqrstvwxyz012",
  "QRSTVWXYZ0123BCDFGHJKLMNP",
  "pqrstvwxyz012bcdfghjklmn",
];
const SYMBOLS = "!#$%+?^@(";

// The secret of a line (its body and a tag of its index) and the template of "ordinary text stays" (one marker with at most the credential's own text around it).
const TAG = (index: number) =>
  [0, 1, 2, 3].map((d) => "BCDFGHJKLMNPQRSTVWXZ"[Math.floor(index / 20 ** d) % 20]).join("");
const SECRET_CHARS = "BCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789";
const symbolsFor = (body: string, index: number) => {
  const sym = (n: number) => SYMBOLS[n % SYMBOLS.length];
  return (
    [...body].map((c) => sym(SECRET_CHARS.indexOf(c))).join("") +
    [0, 1, 2, 3, 4, 5].map((d) => sym(Math.floor(index / SYMBOLS.length ** d))).join("")
  );
};
const secretOf = (name: string, body: string, index: number) =>
  name === "password pair of symbols" ? symbolsFor(body, index) : body + TAG(index);
const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const anyOf = (ts: string[]) => `(?:${ts.map(esc).join("|")})`;
const SLOT = "\uE000";
interface L {
  text: string;
  name?: string;
  secret?: string;
}
function template(lines: L[], layers: number): RegExp {
  const slots: string[] = [];
  const t = lines
    .map((l) => {
      if (!l.name) return l.text;
      const sh = shape(l.name);
      const kept = sh.kept ?? { before: "", after: "" };
      const at = l.text.indexOf(l.secret!);
      const before = inside(l.text.slice(kept.before.length, at), layers);
      const after = inside(
        l.text.slice(at + l.secret!.length, l.text.length - kept.after.length),
        layers
      );
      slots.push(
        `${anyOf(Array.from({ length: before.length + 1 }, (_, n) => before.slice(0, n)))}${esc(M)}${anyOf(Array.from({ length: after.length + 1 }, (_, n) => after.slice(n)))}`
      );
      return `${kept.beforeAs ?? kept.before}${SLOT}${kept.after}`;
    })
    .join("\n");
  const pieces = enc(t, layers).split(SLOT).map(esc);
  return new RegExp(
    `^${pieces.map((piece, i) => (i === 0 ? piece : slots[i - 1] + piece)).join("")}$`
  );
}
const linesOfShapes = (names: string[], layers: number): L[] =>
  names.flatMap((name, i) => {
    const sh = shape(name);
    const secret = secretOf(name, BODIES[i], 2 * i);
    return [
      { text: (layers > 0 && sh.escaped ? sh.escaped : sh.render)(secret), name, secret },
      { text: PROSE0 },
    ];
  });
const GROUPS: string[][] = [
  ...SHELL_WORD_NOTES,
  [
    "cookie header holding a key whose quoted value spans a line break",
    "curl cookie holding a key whose single-quoted value spans a line break",
    "single-quoted curl cookie holding a key whose quoted value spans a line break",
  ],
  [
    "curl cookie holding a key whose quoted value opens at its argument's close",
    "curl cookie holding a key quoted like its argument whose value spans a line break",
    "key whose quoted value holds a cookie header across a line break",
  ],
  [
    "curl cookie holding a key whose quoted value opens at its argument's close",
    "curl cookie holding a key whose quoted value opens behind its argument's close",
    "curl cookie holding a key whose quoted value opens at its argument's close behind a single-quoted quote",
    "curl cookie holding a key whose quoted value opens behind its argument's close and an escaped quote",
  ],
  [
    "curl cookie holding a key whose quoted value opens inside a single-quoted segment behind its argument's close",
    "curl cookie holding a key whose quoted value opens behind its argument's close and single quotes",
  ],
  [
    "curl cookie holding a key whose quoted value closes behind its argument's close before a double-quoted segment",
    "curl cookie holding a key whose quoted value closes behind its argument's close before a single-quoted segment",
    "curl cookie holding a key whose quoted value closes behind its argument's close before a quoted segment and a word",
  ],
  [
    "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind a double-quoted segment",
    "single-quoted curl cookie holding a key whose quoted value opens behind its argument's close and a double quote",
  ],
  [
    "single-quoted curl cookie holding a key whose quoted value opens at its argument's close behind an escaped quote",
    "single-quoted curl cookie holding a key whose quoted value opens behind a backslash and its argument's close",
  ],
  [
    "curl cookie holding a key whose quoted value opens at its argument's close behind a quoted cookie header and a single quote",
  ],
  // Key names inside a key's quoted value and glued behind it (#8757, #8758): drawn notes reach each
  // shape only by chance.
  [
    "key pair behind a key name glued to a key's quoted value",
    "key pair inside a key's quoted value behind a closing quote",
  ],
  ["curl cookie holding a key pair inside a key's quoted value across a line break"],
];

propTest(
  "constructed groups: every secret goes and every line keeps its template",
  SEED,
  property(gen.int({ min: 0, max: 2 }), (layers) => {
    for (const [g, names] of GROUPS.entries()) {
      if (!names.every((n) => SHAPES.some((x) => x.name === n)))
        throw new Error(`unknown shape in group ${g}`);
      const lines = linesOfShapes(names, layers);
      const out = redactSecretLike(enc(lines.map((l) => l.text).join("\n"), layers));
      expect(
        leak(
          out,
          lines.flatMap((l) => (l.secret ? [l.secret] : []))
        ),
        `group ${g} escaped ${layers}: secrets go`
      ).toBeUndefined();
      const limited =
        layers > 0 &&
        names.some(
          (n) => shape(n).unclosedSingleQuote === true || shape(n).nameAtArgumentQuote === true
        );
      if (!limited)
        expect(
          template(lines, layers).test(out),
          `group ${g} escaped ${layers}: ${JSON.stringify(out)}`
        ).toBe(true);
    }
  })
);

propTest(
  "constructed: a value first on the next line, and a key pair indented under a key at a line's end",
  SEED,
  property(gen.constant(0), () => {
    const s0 = secretOf("x", BODIES[0], 0);
    const next = [
      {
        text: shape("password with its value on the next line").render(s0),
        name: "password with its value on the next line",
        secret: s0,
      },
      { text: PROSE0 },
    ];
    const outNext = redactSecretLike(next.map((l) => l.text).join("\n"));
    expect(leak(outNext, [s0]), "value on the next line goes").toBeUndefined();
    expect(outNext.endsWith(`\n${PROSE0}`), "the prose below stays").toBe(true);
    const s1 = secretOf("x", BODIES[0], 1);
    const yaml = redactSecretLike(`## Deploy token:\n  API_KEY: ${s1}\n${PROSE0}`);
    expect(leak(yaml, [s1]), "nested key goes").toBeUndefined();
    expect(yaml, "nested key: its marker, the rest stays").toMatch(
      new RegExp(`^## Deploy token:\\n  API_KEY: ${esc(M)}\\n${esc(PROSE0)}$`)
    );
  })
);

propTest(
  "constructed: a password of symbols over a key pair, escaped once",
  SEED,
  property(gen.constant(1), (layers) => {
    const a = symbolsFor(BODIES[0], 0),
      b = secretOf("password pair", "bcdfghjklmnpqrstvwxyz012", 1);
    const lines: L[] = [
      { text: `password=${a}`, name: "password pair of symbols", secret: a },
      { text: `password=${b}`, name: "password pair", secret: b },
      { text: PROSE0 },
    ];
    const out = redactSecretLike(enc(lines.map((l) => l.text).join("\n"), layers));
    expect(leak(out, [a, b]), "both go").toBeUndefined();
    expect(template(lines, layers).test(out), `template: ${out}`).toBe(true);
  })
);

propTest(
  "constructed notes: secrets go and the prose between them stays",
  SEED,
  property(gen.int({ min: 0, max: 2 }), (layers) => {
    // Shell words behind a cookie header's close, before an ordinary line they must not take.
    const names = SHELL_WORD_NOTES[layers];
    const lines = names.flatMap((n, i) => [shape(n).render(BODIES[i]), PROSE0]);
    const out = redactSecretLike(enc(lines.join("\n"), layers));
    expect(leak(out, BODIES), `shell words, escaped ${layers}`).toBeUndefined();
    expect(out.split(inside(PROSE0, layers)).length - 1, "every prose line stays").toBe(
      names.length
    );
    // A key pair indented under a key at the end of a line (a YAML nested key).
    const yaml = redactSecretLike(`## Deploy token:\n  API_KEY: ${BODIES[0]}\n${PROSE0}`);
    expect(leak(yaml, [BODIES[0]]), "nested key").toBeUndefined();
    // A password of symbols over a key pair: the escaped break must not glue the second key on.
    const sym = [...BODIES[0]]
      .map((c, i) => SYMBOLS[(c.charCodeAt(0) + i) % SYMBOLS.length])
      .join("");
    const two = enc(`password=${sym}\npassword=${BODIES[1]}\n${PROSE0}`, layers);
    const twoOut = redactSecretLike(two);
    expect(leak(twoOut, [sym, BODIES[1]]), "symbols over a pair").toBeUndefined();
    expect(twoOut, "symbols over a pair: one marker each, prose stays").toBe(
      enc(`password=${M}\npassword=${M}\n${PROSE0}`, layers)
    );
  })
);

propTest(
  "constructed edits: a value under its key added to an escaped file, tails moved, a signed URL's marker",
  SEED,
  property(gen.int({ min: 1, max: 2 }), (layers) => {
    const file = enc(`${PROSE0}\n`, layers);
    const edited = enc(`${PROSE0}\npassword:\n${BODIES[0]} # rotate monthly\n`, layers);
    expect(addsSecretLike(file, edited), `value under its key, escaped ${layers}`).toBe(true);
    expect(containsSecretLike(edited), "the guard refuses it").toBe(true);
    // Tails behind markers, moved, none added: what the file held, counting repeats, lets it through.
    const tails = [
      `password=${M}SKRT0`,
      `API_KEY: ${M}SKRT0`,
      `Use \`DB_PASSWORD=${M}SKRT0\` in CI.`,
    ];
    const prev = [...tails, PROSE0, tails[0]].join("\n");
    const moved = [PROSE0, tails[0], tails[2], tails[0], tails[1]].join("\n");
    expect(addsSecretLike(prev, moved), "tails moved, none added").toBe(false);
    expect(addsSecretLike(prev, `${moved}\n${tails[1]}`), "one tail more").toBe(true);
    // A signed URL's marker before more lines comes back, and main's guard refuses it.
    const signed = `https://acct.blob.test/f.txt?sv=1&sig=${M}, then rotate it\n${PROSE0}`;
    expect(redactSecretLike(signed), "signed URL marker stays").toBe(signed);
    expect(containsSecretLike(signed), "refused as main refuses it").toBe(true);
    expect(addsSecretLike(signed, `${PROSE0}\n${signed.split("\n")[0]}`), "moved, not added").toBe(
      false
    );
  })
);

// An escaped cookie header with a key's open quote over a curl cookie that the cap cuts.
propTest(
  "constructed windows: a curl cookie below an open quote that the cap cuts shows none of its secret",
  SEED,
  property(
    gen.constantFrom("\n", "\u2028", "\u2029"),
    gen.int({ min: 0, max: 30 }),
    gen.bool(),
    (br, extra, cut) => {
      const head = ['\\"', "Cookie: ", "x", "'", "password=", '"'].join("");
      const secret = BODIES[0];
      const text = `${head}${br}${shape("curl cookie with a word glued behind its quote").render(secret)}`;
      const cap = Math.min(40 + extra, text.indexOf(secret) + secret.length - 1);
      const shown = redactWithinCap(text, cap, { cut });
      expect(redactSecretLike(text).startsWith(shown), "prefix").toBe(true);
      if (text.indexOf(secret) < cap)
        expect(leak(shown, [secret]), "no part of the secret").toBeUndefined();
    }
  )
);

// Two notes of the oracle's "secrets go" histories at its fixed seed, cut to the lines that matter
// (each found a mutant no other note did): a set-cookie header under a nested key, over a set-cookie
// header glued behind a "-" (ordinary text, law "a credential glued to a word is ordinary"), in a
// note escaped twice; and a JSON cookie key with escaped quotes in its value over a prose line, raw
// and escaped. Every secret goes, and the ordinary lines stay as they were.
propTest(
  "constructed: a set-cookie header under a nested key over a glued one, escaped twice",
  SEED,
  property(gen.constant(2), (layers) => {
    // The glued value shares no six-character run with the secrets, so its staying shows no leak.
    const [api, session, glued] = [
      secretOf("x", BODIES[0], 0),
      secretOf("x", BODIES[1], 1),
      "w".repeat(24),
    ];
    const gluedLine = `-${shape("set-cookie header").render(glued)}`;
    for (const lines of [
      [
        `## Deploy token:`,
        `  API_KEY: ${api}`,
        `\t${shape("set-cookie header").render(session)}`,
        gluedLine,
      ],
      [`\t${shape("set-cookie header").render(session)}`, gluedLine],
    ]) {
      const out = redactSecretLike(enc(lines.join("\n"), layers));
      expect(
        leak(out, lines.length === 4 ? [api, session] : [session]),
        "secrets go"
      ).toBeUndefined();
      expect(out.includes(inside(gluedLine, layers)), "the glued line stays").toBe(true);
    }
  })
);

propTest(
  "constructed: a JSON cookie key with escaped quotes in its value over a prose line",
  SEED,
  property(gen.int({ min: 0, max: 2 }), (layers) => {
    const secret = secretOf("x", BODIES[0], 0);
    const out = redactSecretLike(
      enc(
        `${shape("json cookie key with escaped quotes in its value").render(secret)}\n${PROSE0}`,
        layers
      )
    );
    expect(leak(out, [secret]), "the secret goes").toBeUndefined();
    expect(out.includes(inside(PROSE0, layers)), "the prose line stays").toBe(true);
  })
    .example([0])
    .example([1])
    .example([2])
);

// Escaping hides what raw hides, at a cut inside an escape: a JSON-escaped note cut right after the
// backslash in its escaped line break hides the value that the raw text through the same character
// (`password=_"<value>"\`) hides. The oracle's "escaping hides what raw hides" history "shell value
// glued behind markup in double quotes", escaped once, twice and as a JSON object's value.
propTest(
  "constructed: an escaped note cut inside an escape hides what the raw text hides",
  SEED,
  property(gen.int({ min: 0, max: 2 }), (escaping) => {
    const secret = secretOf("x", BODIES[0], 0);
    const raw = `password=_"${secret}"\n${PROSE0}`;
    expect(
      leak(redactSecretLike(`password=_"${secret}"\\`), [secret]),
      "the raw text hides it"
    ).toBeUndefined();
    const escaped = [enc(raw, 1), enc(raw, 2), `{"output":${JSON.stringify(raw)}}`][escaping];
    const cut = escaped.slice(
      0,
      escaped.indexOf(`\\n${inside(PROSE0, escaping === 1 ? 2 : 1)}`) + 1
    );
    expect(cut.endsWith("\\"), "the cut ends inside an escape").toBe(true);
    expect(leak(redactSecretLike(cut), [secret]), "the escaped cut hides it too").toBeUndefined();
  })
    .example([0])
    .example([1])
    .example([2])
);

// The cap shows only its own text: a cookie header whose single-quoted value opens over a U+2028 or
// U+2029 (a line break only in the decoded reading) reads on to the next line, so a value that starts
// behind an escaped key there goes from the whole redaction and from every window the cap cuts. The
// oracle's "cap shows only its own text" history "an escaped cookie header with an open quote over a
// U+2028 and a cookie header behind a key's value of punctuation that the cap cuts".
propTest(
  "constructed: a value behind an open quote over a U+2028 goes from every window",
  SEED,
  property(gen.constantFrom("\u2028", "\u2029"), gen.bool(), (br, cutJwt) => {
    const secret = secretOf("x", BODIES[0], 0);
    const text = `\\'Set-Cookie: token='${br}password=:'Cookie:\\n${secret} token=:${br}`;
    expect(leak(redactSecretLike(text), [secret]), "the whole redaction hides it").toBeUndefined();
    for (let cap = text.indexOf(secret) + 1; cap <= text.length; cap++) {
      expect(
        leak(redactWithinCap(text, cap, { cut: cutJwt }), [secret]),
        "no window shows it"
      ).toBeUndefined();
    }
  })
    .example(["\u2028", false])
    .example(["\u2029", true])
);

// #8356's class (the oracle's ABOVE_A_NAME_AT_ARGUMENT_QUOTE histories of "secrets go"): a curl
// cookie whose single-quoted argument opens right before the header's name, below a cookie header
// behind a key's value of punctuation or below another such curl cookie, at every layer, and below
// READS_ON_BELOW escaped once: there its value must go (PR 8682 ended the key's value above before
// its line). Escaped twice below READS_ON_BELOW, the value above reads on to the argument's quote
// and takes the header's name; the law does not promise that curl cookie's value (its limit), and
// every other secret must still go.
const ABOVE_A_NAME_AT_ARGUMENT_QUOTE: Array<{ above: string; layers: number; readsOn: boolean }> = [
  ...[...COOKIE_BEHIND_KEYS, NAME_AT_ARGUMENT_QUOTE].flatMap((above) =>
    [0, 1, 2].map((layers) => ({ above, layers, readsOn: false }))
  ),
  { above: READS_ON_BELOW, layers: 2, readsOn: true },
  { above: READS_ON_BELOW, layers: 1, readsOn: false },
];
propTest(
  "constructed: a curl cookie whose argument opens at its header's name below a value goes",
  SEED,
  property(gen.constant(0), () => {
    for (const { above, layers, readsOn } of ABOVE_A_NAME_AT_ARGUMENT_QUOTE) {
      const lines = linesOfShapes([above, NAME_AT_ARGUMENT_QUOTE], layers);
      const [aboveSecret, curlSecret] = lines.flatMap((l) => (l.secret ? [l.secret] : []));
      const out = redactSecretLike(enc(lines.map((l) => l.text).join("\n"), layers));
      // An unpromised secret that stays is not read as a run of a promised one.
      const shown = readsOn ? out.split(curlSecret).join(" ") : out;
      expect(
        leak(shown, readsOn ? [aboveSecret] : [aboveSecret, curlSecret]),
        `below ${above}, escaped ${layers}: ${JSON.stringify(out)}`
      ).toBeUndefined();
    }
  })
);

// The escaped laws' constructed histories, escaped once, twice and as a JSON object's value.
const ESCAPE: Array<[string, (t: string) => string]> = [
  ["escaped once", (t) => JSON.stringify(t)],
  ["escaped twice", (t) => JSON.stringify(JSON.stringify(t))],
  ["a JSON object's value", (t) => JSON.stringify({ output: t })],
];

// "escaped redaction stays": a curl cookie with a header name glued behind its quote, over another
// curl cookie. The marker that the decoded reading writes joins the two lines' frames, and a second
// reading takes more of them, which the rounds of redactSecretLike take at once.
propTest(
  "constructed: an escaped glued header over a curl cookie redacts to a text a second redaction keeps",
  SEED,
  property(gen.int({ min: 0, max: ESCAPE.length - 1 }), (e) => {
    const text = [
      shape("curl cookie with a header name glued behind its quote").render(
        secretOf("x", BODIES[0], 0)
      ),
      shape("curl cookie").render(secretOf("x", BODIES[1], 1)),
    ].join("\n");
    const raw = redactSecretLike(text);
    expect(redactSecretLike(raw), "the raw note is in the domain").toBe(raw);
    const [name, escape] = ESCAPE[e];
    const out = redactSecretLike(escape(text));
    expect(redactSecretLike(out), `${name}: ${JSON.stringify(out)}`).toBe(out);
  })
    .example([0])
    .example([1])
    .example([2])
);

// "escaped guards refuse what raw refuses": a value on the line under its key added to a file. Only
// the decoded reading takes it out of the escaped file.
propTest(
  "constructed: a value under its key added to a file is refused raw and escaped",
  SEED,
  property(gen.int({ min: 0, max: ESCAPE.length - 1 }), (e) => {
    const previous = `${PROSE0}\n`;
    const updated = `${PROSE0}\n${shape("password with its value on the next line").render(secretOf("x", BODIES[0], 9))}\n`;
    expect(addsSecretLike(previous, updated), "refused raw").toBe(true);
    expect(containsSecretLike(updated), "the raw file is refused").toBe(true);
    const [name, escape] = ESCAPE[e];
    expect(addsSecretLike(escape(previous), escape(updated)), `${name}: refused`).toBe(true);
    expect(containsSecretLike(escape(updated)), `${name}: the file is refused`).toBe(true);
  })
    .example([0])
    .example([1])
    .example([2])
);

// The cap law's histories of #8791 ("cap shows only its own text"): a password pair on a line of its
// own that the cap cuts, below a key whose quoted value holds an auth scheme (a key name that opens
// no pair of its own), and above an open JWT run that a cut window stops before. The oracle drew the
// cap; here it falls at every character inside the credential. The window is a prefix of the whole
// redaction, shows no part of the secret, and keeps what the whole and the text's first cap
// characters agree on, except that with cut it may stop where a run that could start a JWT ends
// the redacted text.
const OPEN_JWT_RUN = /^eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?$/;
const CAP_CUTS: Array<{ name: string; head: string; tail: string; cuts: boolean[] }> = [
  { name: "above an open JWT run", head: "", tail: "eyJhbGciOi", cuts: [true] },
  {
    name: "below a bearer value inside a key's quoted value",
    head: 'token="Bearer "',
    tail: "",
    cuts: [false, true],
  },
];
propTest(
  "constructed windows: a key pair that the cap cuts shows none of its secret and keeps the agreed text",
  SEED,
  property(gen.constant(0), () => {
    const pair = shape("password pair");
    const secret = secretFor(pair, "bcdfghjklmnpqrstvwxyz012", 0);
    const credential = pair.render(secret);
    for (const { name, head, tail, cuts } of CAP_CUTS) {
      const text = `${head}\n${credential}\n${tail}`;
      const start = head.length + 1;
      const whole = redactSecretLike(text);
      for (let cap = start + 1; cap < start + credential.length; cap++) {
        const agreed = redactSecretLike(text.slice(0, cap));
        let common = 0;
        while (common < agreed.length && agreed[common] === whole[common]) common++;
        for (const cut of cuts) {
          const shown = redactWithinCap(text, cap, { cut });
          const at = `${name}, cap ${cap}, cut ${String(cut)}: ${JSON.stringify(shown)}`;
          expect(whole.startsWith(shown), `prefix of the whole, ${at}`).toBe(true);
          expect(leak(shown, [secret]), `no part of the secret, ${at}`).toBeUndefined();
          if (shown.length < common)
            expect(
              cut && OPEN_JWT_RUN.test(whole.slice(shown.length)),
              `keeps the agreed text, ${at}`
            ).toBe(true);
        }
      }
    }
  })
);

// "guards agree on edits": deleting a line adds no credential. The tear property found this file at
// seed 36: a key pair inside a key's quoted value, a curl cookie holding one across a line break,
// and a quoted credential pair. The reader's read of the first line's inner value read on to the
// quote of the last line, and the key pass skipped the curl cookie's inner key while that quote
// stood, so deleting the first line or the last one made it take one more value.
propTest(
  "constructed edits: deleting a line below or above a key pair inside a key's quoted value adds none",
  SEED,
  property(gen.constant(0), () => {
    const lines = [
      "key pair inside a key's quoted value behind a closing quote",
      "curl cookie holding a key pair inside a key's quoted value across a line break",
      "quoted credential pair",
    ].map((name, i) => shape(name).render(secretFor(shape(name), BODIES[i], i)));
    const file = (texts: string[]) => texts.map((t) => `${t}\n`).join("");
    for (let deleted = 0; deleted < lines.length; deleted++) {
      const kept = lines.filter((_, i) => i !== deleted);
      expect(addsSecretLike(file(lines), file(kept)), `deleting line ${deleted}`).toBe(false);
    }
  })
);

// "guards agree on edits" over JSON-escaped files: the same file escaped. Deleting its first line
// escaped once or twice, or its last line escaped once, is refused (it fails closed): the value of
// the key inside the first line's quoted value reads on over the escaped line breaks to the last
// line's quote, and the key pass skips the keys inside the curl cookie's quoted value while it
// does. The law's limit on such a read-on excuses these three; deleting the last line escaped
// twice is the limit's on a value in a single-quoted argument that no `'` closes on its line, as on
// main. Raw, each deletion is let through (the guard fix). A file with no such read-on is let
// through escaped too.
propTest(
  "constructed edits: escaped deletions around a read-on value are what the limits excuse",
  SEED,
  property(gen.constant(0), () => {
    const lines = [
      "key pair inside a key's quoted value behind a closing quote",
      "curl cookie holding a key pair inside a key's quoted value across a line break",
      "quoted credential pair",
    ].map((name, i) => shape(name).render(secretFor(shape(name), BODIES[i], i)));
    const file = (texts: string[]) => texts.map((t) => `${t}\n`).join("");
    const without = (i: number) => file(lines.filter((_, j) => j !== i));
    for (const [layers, deleted] of [
      [1, 0],
      [1, 2],
      [2, 0],
    ]) {
      const at = `escaped ${layers}, deleting line ${deleted}`;
      expect(readOnOverEscapedBreaks(file(lines), without(deleted), layers), at).toBe(true);
      expect(readOnOverEscapedBreaks(file(lines), without(deleted), 0), `raw: ${at}`).toBe(false);
      expect(addsSecretLike(file(lines), without(deleted)), `raw: ${at}`).toBe(false);
    }
    const plain = [
      shape("password pair").render(secretFor(shape("password pair"), BODIES[0], 0)),
      shape("quoted credential pair").render(
        secretFor(shape("quoted credential pair"), BODIES[1], 1)
      ),
      PROSE0,
    ];
    for (const layers of [1, 2]) {
      const [previous, updated] = [file(plain), file(plain.slice(1))];
      expect(readOnOverEscapedBreaks(previous, updated, layers), "no read-on").toBe(false);
      expect(
        addsSecretLike(enc(previous, layers), enc(updated, layers)),
        `escaped ${layers}: deleting a line adds none`
      ).toBe(false);
    }
  })
);
