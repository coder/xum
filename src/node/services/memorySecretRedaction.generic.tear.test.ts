// Generic tear properties for memorySecretRedaction.ts:
// no throw, the cap window's prefix relation, and consistency between redaction and the two write
// guards. No credential shape or ordinary line is stated here: the texts are token soup over the
// characters the passes read.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  addsSecretLike,
  containsSecretLike,
  redactSecretLike,
  redactWithinCap,
} from "./memorySecretRedaction";

const SEED = { seed: 1 };
const TOKENS = [
  "password",
  "API_KEY",
  "token",
  "secret",
  "Bearer",
  "Cookie:",
  "Set-Cookie:",
  "curl -H",
  "?sig=",
  "&sig=",
  "://",
  "@",
  "sk-",
  "ghp_",
  "eyJ",
  ".",
  "-----BEGIN RSA PRIVATE KEY-----",
  "-----END RSA PRIVATE KEY-----",
  "hooks.slack.com/services/",
  ":",
  "=",
  " ",
  "  ",
  "\n",
  "\t",
  "\\n",
  '"',
  "'",
  '\\"',
  "`",
  ",",
  ";",
  "{",
  "}",
  "[",
  "]",
  "(",
  "*",
  "#",
  "-",
  "[redacted]",
  "BCDFGHJKLMNPQRST",
  "bcdfghjklmnp9876",
  "x",
  "sid=",
  "é",
  "\u2028",
  // The pieces of the retired oracle's "no throw" texts, lone surrogate halves and odd code units.
  "api_key: ",
  "token=",
  "Authorization: Bearer ",
  "AKIA",
  "eyJhbGciOi",
  "\\",
  "; ",
  "https://h.test/p?sig=",
  "postgres://u:",
  "@h",
  "ZZZZZZZZZZ",
  "-----BEGIN PRIVATE KEY-----",
  "-----END PRIVATE KEY-----",
  "xoxb-",
  "\ud800",
  "\udfff",
  "\u0000",
  "\u000b",
  "\u007f",
  "\u00ff",
  "\u2029",
  "\ufeff",
];
const soup = gen
  .record({
    parts: gen.array(gen.constantFrom(...TOKENS), { minLength: 0, maxLength: 30 }),
    layers: gen.int({ min: 0, max: 2 }),
  })
  .map(({ parts, layers }) => {
    let t = parts.join("");
    for (let i = 0; i < layers; i++) t = JSON.stringify(t);
    return t;
  });

propTest(
  "none of the four throws on any text",
  SEED,
  property(soup, soup, gen.int({ min: 0, max: 200 }), gen.bool(), (a, b, cap, cut) => {
    expect(typeof redactSecretLike(a), "redact").toBe("string");
    expect(typeof containsSecretLike(a), "contains").toBe("boolean");
    expect(typeof addsSecretLike(a, b), "adds").toBe("boolean");
    expect(typeof redactWithinCap(a, cap, { cut }), "cap").toBe("string");
  })
);

propTest(
  "a capped window is a prefix of the whole redaction, and all of it when the text fits",
  SEED,
  property(soup, gen.int({ min: 0, max: 120 }), gen.bool(), (t, cap, cut, cx) => {
    cx.collect(t.length <= cap ? "fits" : "cut");
    const whole = redactSecretLike(t);
    const shown = redactWithinCap(t, cap, { cut });
    expect(whole.startsWith(shown), "prefix of the whole").toBe(true);
    if (t.length <= cap) expect(shown, "fits: all of it").toBe(whole);
  })
);

propTest(
  "the guards agree with redaction",
  SEED,
  property(soup, (t, cx) => {
    const red = redactSecretLike(t);
    const holds = containsSecretLike(t);
    cx.collect(holds ? "holds" : "clean");
    // An edit that changes nothing adds nothing.
    expect(addsSecretLike(t, t), "no-op edit adds nothing").toBe(false);
    // Writing a note into an empty file adds a credential exactly when the note holds one.
    expect(addsSecretLike("", t), "from empty = contains").toBe(holds);
    // What redaction takes out the guard refuses.
    if (red !== t) expect(holds, "redacted => contains").toBe(true);
  })
);

propTest(
  "emptying a file adds no credential",
  SEED,
  property(soup, (a) => {
    expect(addsSecretLike(a, ""), "emptying adds nothing").toBe(false);
  })
);
