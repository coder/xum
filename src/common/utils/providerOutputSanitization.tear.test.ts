// Property tests (tear pbt under bun test) for the sanitizer every provider-bound tool result
// passes through. Authority: providerOutputSanitization.ts, the docs of sanitizeString and
// sanitizeUnknownForProviderOutput ("The next turn must repeat the exact bytes the previous turn's
// steps sent ... so a second pass changes nothing", "No length cut and no depth cap", "Plain records
// and arrays are copied only when something in them changes; other objects pass as they are", "A
// container met again maps to its output, so shared ones stay shared and a cycle ends");
// providerOutputSanitization.test.ts; #6268 ("keeps every other string whole"); #3287 (tool output
// must not poison transcript history); AGENTS.md (invalid persisted state never bricks a workspace
// or reaches a provider request). Decisions by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06:
// DQ1 B (a lone surrogate becomes U+FFFD in place), DQ2 B (escape unsafe characters in place, strip
// ANSI sequences, replace the whole string only when unsafe characters dominate it), DQ3 B (clean
// data keeps its full length at any depth), DQ5 (keys are sanitized like values), DQ6 B (media
// records are sanitized like any record), DQ7 (the marker's preview: at most 64 code points with
// escapes counted). Decisions by the oracle program lead under delegation from Thomas Kosiewski,
// 2026-12-08: Q1 A (a lone surrogate counts as the U+FFFD it becomes), Q2 B (every CSI sequence is
// removed, not only SGR), Q3 A (two keys that sanitize alike keep the first one's place and the last
// one's value), and the 10% line: unsafe characters dominate when they are more than a tenth of the
// code points of the string's text, the text being the string without its ECMA-48 CSI sequences.
//
// Every string is built from pieces (providerOutputSanitization.tear.testUtils.ts), so the test knows its text from how it was built (a CSI piece
// adds nothing to it) and judges that text by the rule's character classes.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Property, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { sanitizeUnknownForProviderOutput } from "./providerOutputSanitization";
import {
  type BuildContext,
  type Built,
  CONTROLS,
  CYCLE_EXAMPLES,
  ESC,
  Holder,
  LONE_UNITS,
  MARKER_PREFIX,
  type Plan,
  SEED,
  STRING_EXAMPLES,
  TREE_EXAMPLES,
  build,
  escapeOf,
  expectedOf,
  isPlainContainer,
  newContext,
  range,
  stringGen,
  treeGen,
} from "./providerOutputSanitization.tear.testUtils";

/** The property with each pinned example run first. */
function withExamples<T>(base: Property<[T]>, examples: readonly T[]): Property<[T]> {
  return examples.reduce((prop, example) => prop.example([example]), base);
}

// ---------------------------------------------------------------------------------------------
// Rows: a value flattened without recursion, so a 100,000-level output is observable and a cycle
// ends. With `ids`, every object and symbol is named by identity, so a write into the input shows.
// ---------------------------------------------------------------------------------------------

type Row = readonly [path: string, kind: string, detail: string];
function rows(root: unknown, ids?: Map<unknown, number>): Row[] {
  const out: Row[] = [];
  const seen = new Set<object>();
  const idOf = (value: unknown): string => {
    if (ids === undefined) return "";
    const id = ids.get(value) ?? ids.size;
    ids.set(value, id);
    return `#${id}`;
  };
  const stack: Array<[string, unknown]> = [["$", root]];
  while (stack.length > 0) {
    const [path, value] = stack.pop() ?? ["", undefined];
    if (typeof value === "string") out.push([path, "string", value]);
    else if (typeof value === "bigint") out.push([path, "bigint", `${value}n`]);
    else if (typeof value === "number")
      out.push([path, "number", Object.is(value, -0) ? "-0" : `${value}`]);
    else if (typeof value === "symbol" || typeof value === "function")
      out.push([path, typeof value, idOf(value)]);
    else if (typeof value !== "object" || value === null) out.push([path, String(value), ""]);
    else if (seen.has(value)) out.push([path, "again", idOf(value)]);
    else if (isPlainContainer(value)) {
      seen.add(value);
      const keys = Object.keys(value);
      out.push([
        path,
        Array.isArray(value) ? "array" : "record",
        `${idOf(value)} ${JSON.stringify(keys)}`,
      ]);
      for (let index = keys.length - 1; index >= 0; index -= 1)
        stack.push([`${path}/${JSON.stringify(keys[index])}`, value[keys[index]]]);
    } else {
      // A non-plain object passes whole: its identity, and what it holds, so a write shows.
      seen.add(value);
      out.push([path, "object", `${idOf(value)} ${describeNonPlain(value)}`]);
    }
  }
  return out;
}

function describeNonPlain(value: object): string {
  if (value instanceof Holder) return `Holder ${JSON.stringify(value.text)}`;
  if (value instanceof Date) return `Date ${value.getTime()}`;
  if (value instanceof Uint8Array) return `Uint8Array ${value.join(",")}`;
  if (value instanceof Map) return `Map ${JSON.stringify([...value])}`;
  return Object.prototype.toString.call(value);
}

const LONE_SURROGATE = /\p{Cs}/u;
/**
 * Every key and string of an acyclic output: none may hold a NUL or a lone surrogate. It reads the
 * keys themselves: a row's path writes them through JSON.stringify, which escapes both.
 */
function expectNothingUnsafe(output: unknown): void {
  const seen = new Set<object>();
  const stack: unknown[] = [output];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") {
      expect(
        value.includes("\u0000"),
        `no-nul-in-string ${JSON.stringify(value).slice(0, 80)}`
      ).toBe(false);
      expect(
        LONE_SURROGATE.test(value),
        `no-lone-surrogate-in-string ${JSON.stringify(value).slice(0, 80)}`
      ).toBe(false);
      continue;
    }
    if (!isPlainContainer(value) || seen.has(value)) continue;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (!Array.isArray(value)) {
        expect(key.includes("\u0000"), `no-nul-in-key ${JSON.stringify(key).slice(0, 80)}`).toBe(
          false
        );
        expect(
          LONE_SURROGATE.test(key),
          `no-lone-surrogate-in-key ${JSON.stringify(key).slice(0, 80)}`
        ).toBe(false);
      }
      stack.push(value[key]);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// One string, as a value and as a key.
// ---------------------------------------------------------------------------------------------

propTest(
  "each string reaches the provider as its readable text or as one marker, the same on a second pass",
  { seed: SEED, maxRuns: 300 },
  withExamples(
    property(stringGen, (piece, cx) => {
      const expected = expectedOf(piece.text);
      cx.collect(
        expected.startsWith(MARKER_PREFIX) && !piece.raw.startsWith(MARKER_PREFIX)
          ? "marker"
          : expected === piece.raw
            ? "kept"
            : "rewritten"
      );
      const output = sanitizeUnknownForProviderOutput(piece.raw);
      expect(output, "string-by-the-rule").toBe(expected);
      expectNothingUnsafe(output);
      expect(sanitizeUnknownForProviderOutput(output), "second-pass-changes-nothing").toBe(output);
      // Keys are sanitized like values (DQ5).
      const keyed = sanitizeUnknownForProviderOutput({ [piece.raw]: 1, next: piece.raw });
      expectNothingUnsafe(keyed);
      expect(Object.keys(keyed as object), "key-by-the-rule").toEqual(
        expected === "next" ? ["next"] : [expected, "next"]
      );
      expect((keyed as Record<string, unknown>).next, "value-next-to-a-key").toBe(expected);
    }),
    STRING_EXAMPLES
  )
);

// The 10% line, for every unsafe character: one in 10 code points stays readable, one in 9 does not.
test("the 10% line holds for every unsafe character", () => {
  const unsafe = [...CONTROLS, "\ufffd", ...LONE_UNITS.map((unit) => String.fromCharCode(unit))];
  for (const char of unsafe) {
    const atTheLine = `${"a".repeat(9)}${char}`;
    const over = `${"a".repeat(8)}${char}`;
    const name = escapeOf(char);
    const kept = sanitizeUnknownForProviderOutput(atTheLine) as string;
    expect(kept.startsWith(MARKER_PREFIX), `at-the-line-readable ${name}`).toBe(false);
    expect(kept, `at-the-line-text ${name}`).toBe(expectedOf(atTheLine));
    expect(sanitizeUnknownForProviderOutput(over), `just-over-the-line-marker ${name}`).toBe(
      expectedOf(over)
    );
    expect(expectedOf(over).startsWith(MARKER_PREFIX), `just-over-is-a-marker ${name}`).toBe(true);
  }
});

// The probe's real outputs: colored diff and grep (SGR plus erase-line sequences), npm progress,
// a log with one bad byte read as UTF-8, and binaries read as UTF-8 and latin1.
test("real tool outputs: colored text stays readable, binaries become one marker", () => {
  const colored = (on: boolean): Record<string, string> => {
    const sgr = (code: string): string => (on ? `${ESC}[${code}` : "");
    const diff =
      [
        `${sgr("1m")}diff --git a/a.txt b/a.txt${sgr("m")}`,
        `${sgr("1m")}--- a/a.txt${sgr("m")}`,
        `${sgr("36m")}@@ -1,39 +1,39 @@${sgr("m")}`,
      ].join("\n") +
      "\n" +
      range(0, 38)
        .map((index) =>
          index % 5 === 0
            ? `${sgr("31m")}-line ${index}${sgr("m")}\n${sgr("32m")}+LINE ${index}${sgr("m")}\n`
            : ` line ${index}${sgr("m")}\n`
        )
        .join("");
    const grep = range(1, 39)
      .map(
        (index) =>
          `${sgr("32m")}${sgr("K")}${index}${sgr("m")}${sgr("K")}:${sgr("01;31m")}${sgr("K")}line${sgr("m")}${sgr("K")} ${index}\n`
      )
      .join("");
    const npm = `${range(0, 99)
      .map((index) => `\r${sgr("K")}fetching package ${index}/100`)
      .join("")}\n`;
    return { diff, grep, npm };
  };
  const raw = colored(true);
  const text = colored(false);
  for (const name of Object.keys(raw)) {
    expect(sanitizeUnknownForProviderOutput(raw[name]), `colored-${name}-is-its-text`).toBe(
      text[name]
    );
  }

  const log = new TextDecoder().decode(
    Buffer.concat([
      Buffer.from("INFO ok\n".repeat(50)),
      Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
      Buffer.from("INFO ok\n".repeat(49)),
    ])
  );
  expect(sanitizeUnknownForProviderOutput(log), "log-with-one-bad-byte-kept").toBe(log);

  const png = readFileSync(new URL("../../../public/icon-192.png", import.meta.url));
  const gzip = Buffer.from(
    "H4sIAAAAAAAAA6tWSi0qyi9SsqpWyk0tLk5MT1WyUnJKTFFITyxJLU+sVNJRSs5PSVWyMjUwqq2tHlU9Giaj6USJ9rkBAK8m/wqYAwAA",
    "base64"
  );
  for (const binary of [png, gzip]) {
    for (const decoded of [new TextDecoder().decode(binary), binary.toString("latin1")]) {
      // These fixtures hold no ESC [, so their text is the whole string.
      expect(decoded.includes(`${ESC}[`), "fixture-has-no-csi").toBe(false);
      const output = sanitizeUnknownForProviderOutput(decoded) as string;
      expect(output.startsWith(MARKER_PREFIX), "binary-is-a-marker").toBe(true);
      expect(output, "binary-marker-by-the-rule").toBe(expectedOf(decoded));
      expect(sanitizeUnknownForProviderOutput(output), "binary-marker-second-pass").toBe(output);
    }
  }
});

/** The output against the rules' output: same containers where nothing changed, fresh copies elsewhere. */
function expectOutput(actual: unknown, expected: unknown, cx: BuildContext): void {
  const copies = new Map<object, unknown>();
  const stack: Array<[string, unknown, unknown]> = [["$", actual, expected]];
  while (stack.length > 0) {
    const [path, got, want] = stack.pop() ?? ["", undefined, undefined];
    if (
      typeof want !== "object" ||
      want === null ||
      !isPlainContainer(want) ||
      cx.inputs.has(want)
    ) {
      // A leaf, a non-plain object, or a container with nothing to change: the same value.
      if (typeof want === "string") expect(got, `string-at ${path}`).toBe(want);
      else expect(Object.is(got, want), `same-value-at ${path}`).toBe(true);
      continue;
    }
    expect(isPlainContainer(got), `container-at ${path}`).toBe(true);
    expect(cx.inputs.has(got as object), `changed-container-is-a-copy ${path}`).toBe(false);
    // A container met again maps to its output, so a shared container stays shared.
    if (copies.has(want)) {
      expect(got === copies.get(want), `shared-container-stays-shared ${path}`).toBe(true);
      continue;
    }
    copies.set(want, got);
    const container = got as Record<string, unknown>;
    const keys = Object.keys(want);
    expect(Array.isArray(got), `array-stays-array ${path}`).toBe(Array.isArray(want));
    expect(Object.keys(container), `keys-at ${path}`).toEqual(keys);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      stack.push([`${path}/${JSON.stringify(key).slice(0, 80)}`, container[key], want[key]]);
    }
  }
}

function checkTree(plan: Plan): Built {
  const cx = newContext();
  const built = build(plan, cx);
  const ids = new Map<unknown, number>();
  const before = rows(built.input, ids);
  const output = sanitizeUnknownForProviderOutput(built.input);
  expect(rows(built.input, ids), "the-input-never-changes").toEqual(before);
  // No NUL and no lone surrogate first, so a break names the rule that guards the request.
  expectNothingUnsafe(output);
  expectOutput(output, built.expected, cx);
  // The next turn sends what this turn sent: a second pass gives the same JSON.
  expect(rows(sanitizeUnknownForProviderOutput(output)), "second-pass-same-json").toEqual(
    rows(output)
  );
  return built;
}

propTest(
  "every key and value of a tool output is sanitized in place; everything else stays as it was",
  { seed: SEED, maxRuns: 200 },
  withExamples(
    property(treeGen(false), (plan, cx) => {
      const built = checkTree(plan);
      cx.collect(built.changed ? "changed" : "unchanged");
    }),
    TREE_EXAMPLES
  )
);

// Cycles and shared containers in a plain value: the call returns (AGENTS.md: persisted state never
// bricks a workspace), and a clean cyclic output is the same object. After a change, a cycle's back
// edge points to the original container, so the rows of a changed cyclic output are not compared
// (the oracle's limit: JSON.stringify throws on any cycle, so none reaches a request).
propTest(
  "a cyclic tool output returns, and stays the same object when nothing in it changes",
  { seed: SEED, maxRuns: 100 },
  withExamples(
    property(treeGen(true), (plan, cx) => {
      const context = newContext();
      const built = build(plan, context);
      cx.collect(context.cyclic ? "cyclic" : "acyclic");
      const ids = new Map<unknown, number>();
      const before = rows(built.input, ids);
      const output = sanitizeUnknownForProviderOutput(built.input);
      expect(rows(built.input, ids), "the-input-never-changes").toEqual(before);
      if (!built.changed) expect(output === built.input, "clean-cycle-same-object").toBe(true);
      else if (isPlainContainer(built.input))
        expect(output !== built.input, "changed-cycle-is-a-copy").toBe(true);
    }),
    CYCLE_EXAMPLES
  )
);

// A 100,000-level tree: the walk keeps its own stack, with no depth cap (DQ3 B).
test("a 100,000-level output returns whole", () => {
  const DEEPEST = 100_000;
  let clean: unknown = "plain text";
  for (let level = 0; level < DEEPEST; level += 1) clean = { k: clean };
  expect(sanitizeUnknownForProviderOutput(clean) === clean, "deep-clean-same-object").toBe(true);

  const levels: unknown[][] = [];
  let dirty: unknown = `${"x".repeat(20)}\u0000`;
  for (let level = 0; level < DEEPEST; level += 1) {
    dirty = [dirty];
    levels.push(dirty as unknown[]);
  }
  let node = sanitizeUnknownForProviderOutput(dirty);
  for (let level = DEEPEST - 1; level >= 0; level -= 1) {
    expect(Array.isArray(node) && node.length === 1, `deep-level-${level}-array`).toBe(true);
    expect(node === levels[level], `deep-level-${level}-copied`).toBe(false);
    node = (node as unknown[])[0];
  }
  expect(node, "deep-leaf-escaped").toBe(`${"x".repeat(20)}\\u{0}`);
  expect(levels[0][0], "deep-input-unchanged").toBe(`${"x".repeat(20)}\u0000`);
});
