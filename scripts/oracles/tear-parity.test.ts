// Cases for scripts/tear-parity.mjs: where a gap report's mutant sits in the tree as it is now,
// what the applied mutant does, and what a `tear test --json` run says about it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DIFF_FLAGS,
  applyMutant,
  classify,
  judge,
  lineMap,
  loadInstrument,
  locate,
  syntaxError,
} from "../tear-parity.mjs";

type Instrument = Awaited<ReturnType<typeof loadInstrument>>;
type Site = ReturnType<Instrument["sitesOf"]>[number];
let ts: Instrument["ts"];
let sitesOf: Instrument["sitesOf"];
let scratch: string;
beforeAll(async () => {
  ({ ts, sitesOf } = await loadInstrument());
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tear-parity-test-"));
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const SOURCE = "src/sample.ts";
// Two functions that hold the same statement, so its text alone places neither.
const sample = (names = ["sum", "same"]) => `export function ${names[0]}(a: number, b: number) {
  if (a === b) return a + 1;
  return a + b;
}
export function ${names[1]}(a: number, b: number) {
  if (a === b) return a + 1;
  return 0;
}
`;
const MOVED = "// one\n// two\n// three\n";

/** The `===` swap in the first function, as a report on `text` holds it. */
function swapInFirst(text: string): Site {
  const site = sitesOf(text, SOURCE).find((s) => s.operator === "binary-swap");
  if (!site) throw new Error("the sample has no === site");
  return site;
}

/** Where each line of `before` went in `after`, by a real `git diff -U0`. */
function mapOf(before: string, after: string) {
  const [a, b] = ["before.ts", "after.ts"].map((name) => path.join(scratch, name));
  fs.writeFileSync(a, before);
  fs.writeFileSync(b, after);
  return lineMap(
    spawnSync("git", ["diff", "--no-index", ...DIFF_FLAGS, a, b], { encoding: "utf8" }).stdout
  );
}

/** Where `mutant`, reported on `before`, sits in `after`. */
const place = (mutant: Site, before: string, after: string) =>
  locate(mutant, sitesOf(after, SOURCE), sitesOf(before, SOURCE), mapOf(before, after));

let modules = 0;
/** The function `name` that `text` exports, run as Bun runs a source file. */
async function exported(text: string, name: string): Promise<(...args: unknown[]) => unknown> {
  const file = path.join(scratch, `m${(modules += 1)}.ts`);
  fs.writeFileSync(file, text);
  const module = (await import(file)) as Record<string, (...args: unknown[]) => unknown>;
  return module[name];
}

function mutated(text: string, operator: string, original: string, rank = 0): string {
  const site = sitesOf(text, SOURCE).filter(
    (s) => s.operator === operator && s.original === original
  )[rank];
  if (!site) throw new Error(`the sample has no ${operator} site of ${original}`);
  return applyMutant(ts, text, site);
}

describe("lineMap", () => {
  test("a line moves by the lines added and removed above it, and lands in its rewritten hunk", () => {
    const before = ["a", "b", "c", "d", "e", "f"].join("\n") + "\n";
    // b removed, x added after c, e rewritten as y and z.
    const after = ["a", "c", "x", "d", "y", "z", "f"].join("\n") + "\n";
    const map = mapOf(before, after);
    expect([1, 3, 4, 6].map(map)).toEqual([
      { from: 1, to: 1 },
      { from: 2, to: 2 },
      { from: 4, to: 4 },
      { from: 7, to: 7 },
    ]);
    expect(map(5)).toEqual({ from: 5, to: 6 });
    // A deleted line maps to no line.
    const { from, to } = map(2);
    expect(to).toBeLessThan(from);
  });
});

describe("locate", () => {
  test("a report from the same tree places each mutant at its own position", () => {
    const text = sample();
    for (const mutant of sitesOf(text, SOURCE)) {
      const where = place(mutant, text, text);
      expect(where).toMatchObject({ kind: "found", how: "position" });
      if (where.kind === "found") expect(where.site.id).toBe(mutant.id);
    }
  });

  test("a mutant moved by lines above it is placed in its own function by its key", () => {
    const mutant = swapInFirst(sample());
    const where = place(mutant, sample(), MOVED + sample());
    expect(where).toMatchObject({ kind: "found", how: "key" });
    if (where.kind !== "found") return;
    expect(where.site.line).toBe(mutant.line + 3);
    const lines = applyMutant(ts, MOVED + sample(), where.site).split("\n");
    expect(lines[mutant.line + 2]).toBe("  if (a !== b) return a + 1;");
    expect(lines[mutant.line + 6]).toBe("  if (a === b) return a + 1;");
  });

  // Twins: one function that holds a statement twice, so only a key's rank tells them apart.
  const twins = (statements: string[]) =>
    `export function f(a: number, b: number) {\n${statements.map((x) => `  ${x}\n`).join("")}  return 0;\n}\n`;
  const TWIN = "if (a === b) return 1;";
  const OTHER = "const c = a;";
  const swaps = (text: string) =>
    sitesOf(text, SOURCE).filter((s) => s.operator === "binary-swap" && s.original === "===");

  test("an identical statement inserted beside the mutant's leaves it ambiguous", () => {
    const before = twins([TWIN]);
    const mutant = swapInFirst(before);
    expect(place(mutant, before, twins([OTHER, TWIN, TWIN]))).toMatchObject({
      kind: "ambiguous",
      lines: [mutant.line + 1, mutant.line + 2],
    });
  });

  test("the twin that took the removed statement's place, id and line is not the mutant", () => {
    const before = twins([TWIN, TWIN]);
    const mutant = swapInFirst(before);
    const after = twins([TWIN]);
    const survivor = swapInFirst(after);
    expect([survivor.id, survivor.position, survivor.line]).toEqual([
      mutant.id,
      mutant.position,
      mutant.line,
    ]);
    expect(place(mutant, before, after)).toMatchObject({ kind: "ambiguous" });
  });

  test("the twin left after the mutant's own statement was removed is not the mutant", () => {
    const before = twins([TWIN, TWIN]);
    expect(place(swapInFirst(before), before, twins([OTHER, TWIN]))).toMatchObject({
      kind: "ambiguous",
    });
  });

  test("a twin that moved past other code takes its twin's rank, and neither is placed", () => {
    // The first twin moves below OTHER: the key's rank now names the other statement.
    const before = twins([TWIN, OTHER, TWIN]);
    const after = twins([OTHER, TWIN, TWIN]);
    for (const mutant of swaps(before))
      expect(place(mutant, before, after)).toMatchObject({ kind: "ambiguous" });
    // Moved together, below a new line, both stay placed.
    for (const mutant of swaps(before))
      expect(place(mutant, before, `// x\n${before}`)).toMatchObject({ kind: "found" });
  });

  test("a statement that was only reindented is still placed", () => {
    // Wrapped in a block, one level deeper. A diff that saw whitespace would pair the loop's `}`
    // with the block's and call the statement deleted, as it did for M1369 of a real report.
    const body = (lines: string[], indent: string) => lines.map((x) => `${indent}${x}\n`).join("");
    const loop = ["for (const x of [a]) {", "  b += x;", "}", TWIN];
    const before = `export function f(a: number, b: number) {\n${body(loop, "  ")}  return 0;\n}\n`;
    const after = `export function f(a: number, b: number) {\n  {\n${body(loop, "    ")}  }\n  return 0;\n}\n`;
    const [mutant] = swaps(before);
    expect(place(mutant, before, after)).toMatchObject({ kind: "found", how: "key" });
  });

  test("a mutant whose statement changed, or whose function is gone, is gone", () => {
    const mutant = swapInFirst(sample());
    const edited = sample().replace("if (a === b) return a + 1;", "if (a === b + 2) return a;");
    expect(place(mutant, sample(), edited)).toMatchObject({ kind: "gone" });
    // `same` still holds the identical statement, and it is another mutant.
    expect(place(mutant, sample(), sample(["total", "same"]))).toMatchObject({ kind: "gone" });
  });
});

describe("applyMutant", () => {
  test("every site of a sample of each operator applies to code that parses", () => {
    const text = `export function f(o: { x?: number[] } | undefined, a: number, b: number, c: number) {
  const n = a + 1;
  if (!o) return { a, b: n, c };
  for (let i = 0; i < 2; i += 1) g(i, true);
  const v = o?.x?.[0] ?? a ?? b;
  return a < b && b >= c ? v : Math.max(a, b);
}
function g(_: number, __: boolean) {}
`;
    const sites = sitesOf(text, SOURCE);
    const operators = new Set(sites.map((s) => s.operator));
    expect(operators.size).toBeGreaterThanOrEqual(11);
    for (const site of sites)
      expect({
        site: site.id,
        error: syntaxError(ts, applyMutant(ts, text, site), SOURCE),
      }).toEqual({
        site: site.id,
        error: undefined,
      });
  });

  test("syntaxError names a mutant that would not parse", () => {
    expect(syntaxError(ts, "export const f = () => ({ , b: 2 });\n", SOURCE)).toBeString();
  });

  test("a swapped && or || keeps the operands the expression had", async () => {
    const text = "export const f = (a: any, b: any, c: any) => a || b || c;\n";
    // (a || b) || c: the outer || is the first site. Swapped, it is (a || b) && c, where the text
    // `a || b && c` would read a || (b && c).
    const swapped = await Promise.all(
      [0, 1].map(async (rank) => exported(mutated(text, "binary-swap", "||", rank), "f"))
    );
    expect(swapped.map((f) => f(true, false, false))).toEqual([false, false]);
    expect((await exported(text, "f"))(true, false, false)).toBe(true);
  });

  test("a forced if still runs its condition", async () => {
    const text =
      "export function f(seen: string[]) {\n  if (seen.push('ran') > 5) return 1;\n  return 0;\n}\n";
    const seen: string[] = [];
    expect((await exported(mutated(text, "if-true", "seen.push('ran') > 5"), "f"))(seen)).toBe(1);
    expect(seen).toEqual(["ran"]);
  });

  test("field-drop takes the comma past a comment", async () => {
    const text = "export const f = () => ({ a: 1 /* why */, b: 2 });\n";
    expect((await exported(mutated(text, "field-drop", "a: 1"), "f"))()).toEqual({ b: 2 });
  });

  test("return-undefined still runs the returned expression", async () => {
    const text = "export function f(log: string[]) {\n  return log.push('ran');\n}\n";
    const f = await exported(mutated(text, "return-undefined", "log.push('ran')"), "f");
    const log: string[] = [];
    expect(f(log)).toBeUndefined();
    expect(log).toEqual(["ran"]);
  });

  test("field-drop leaves the property out, first or last", async () => {
    const text = "export const f = () => ({ a: 1, b: 2 });\n";
    expect((await exported(mutated(text, "field-drop", "a: 1"), "f"))()).toEqual({ b: 2 });
    expect((await exported(mutated(text, "field-drop", "b: 2"), "f"))()).toEqual({ a: 1 });
  });

  test("optional-chain drops one ?. of a chain, outer access first", async () => {
    const text = "export const f = (o: any) => o?.x?.[0];\n";
    const outer = await exported(mutated(text, "optional-chain", "?.", 0), "f");
    expect(() => outer({})).toThrow(TypeError);
    expect(outer(undefined)).toBeUndefined();
    const inner = await exported(mutated(text, "optional-chain", "?.", 1), "f");
    expect(() => inner(undefined)).toThrow(TypeError);
    expect(inner({})).toBeUndefined();
  });

  test("optional-chain on an element access past a comment reads the element", async () => {
    const text = "export const f = (o: any) => o?. /* keep */ [0];\n";
    const f = await exported(mutated(text, "optional-chain", "?."), "f");
    expect(f([5])).toBe(5);
    expect(() => f(undefined)).toThrow(TypeError);
  });

  test("a ?? swap in a chain of ?? keeps the chain's other operator", async () => {
    const text = "export const f = (a: any, b: any, c: any) => a ?? b ?? c;\n";
    // (a ?? b) ?? c: the inner ?? is the second site, the outer the first.
    expect((await exported(mutated(text, "binary-swap", "??", 1), "f"))(1, 2, 3)).toBe(2);
    expect((await exported(mutated(text, "binary-swap", "??", 0), "f"))(1, null, 3)).toBe(3);
    expect((await exported(text, "f"))(1, null, 3)).toBe(1);
  });
});

describe("classify", () => {
  const passed = { testId: "history-flow", runs: 200, passed: 200, failure: null, verdict: "pass" };
  const failure = (kind: object, operator: string) => ({
    testId: "history-flow",
    runs: 4,
    verdict: "fail",
    failure: { kind, origin: { operator }, replayToken: "tpbt1_TOKEN" },
  });
  const run = (status: number | null, report?: object, stderr = "", timedOut = false) => ({
    status,
    timedOut,
    stdout: report ? JSON.stringify(report) : "",
    stderr,
  });

  test("a run whose trials all pass misses the mutant", () => {
    expect(classify(run(0, passed))).toEqual({ kind: "missed", trials: 200 });
  });

  test("a failed invariant catches it, with the invariant and the replay token", () => {
    const kind = { kind: "assert", name: "sequences are fresh", message: "m1 took 1" };
    expect(classify(run(1, failure(kind, "assert:sequences are fresh")))).toEqual({
      kind: "caught",
      invariant: "assert:sequences are fresh",
      message: "m1 took 1",
      replay: "tpbt1_TOKEN",
      test: "history-flow",
      trials: 4,
    });
  });

  test("a host that throws, exits or hangs is an error, never a catch", () => {
    // The messages tear 0.3.1 gives for a mutant that throws in an action, calls process.exit(0)
    // or (1), throws from a timer, throws as the host opens, and hangs a step.
    const crashes = [
      ["error:act", "act (id 11): host error (defect): TypeError: thrown by the action"],
      ["error:act", "act (id 5): host exited with exit status: 0 before replying"],
      ["error:act", "act (id 5): host exited with exit status: 1 before replying"],
      [
        "error:choices",
        "host exited with exit status: 1 before replying: error: boom from a timer",
      ],
      ["error:open", "open: host error (defect): Error: bad module"],
      ["error:settle", "settle (id 2): host timed out after 10s"],
    ];
    for (const [identity, message] of crashes)
      expect(classify(run(1, failure({ kind: "error", message }, identity)))).toEqual({
        kind: "error",
        reason: `${identity} is no invariant: ${message}`,
      });
  });

  test("one failing test of several catches it", () => {
    const report = {
      tests: [{ report: passed }, { report: failure({ kind: "assert" }, "assert:x") }],
    };
    expect(classify(run(1, report))).toMatchObject({ kind: "caught", invariant: "assert:x" });
  });

  test("a mutant that does not build, a timeout, or a broken run is an error, never a catch", () => {
    expect(classify(run(3, undefined, "error: BuildMessage: Unexpected ;\n"))).toEqual({
      kind: "error",
      reason: "error: BuildMessage: Unexpected ;",
    });
    expect(classify(run(null, undefined, "", true))).toEqual({
      kind: "error",
      reason: "timed out",
    });
    expect(classify(run(1, { ...passed, verdict: "fail" }))).toMatchObject({ kind: "error" });
    expect(classify(run(2, { ...passed, verdict: "inconclusive" }))).toMatchObject({
      kind: "error",
    });
    expect(classify(run(0, { ...passed, verdict: "fail" }))).toMatchObject({ kind: "error" });
  });
});

describe("judge", () => {
  const SAMPLE = "export const f = (a: number) => a + 1;\n";
  /** A tear run: a pass, or a failure of `identity`, in tear's --json form. */
  const tearRun = (fails: boolean, identity = "assert:adds one") => ({
    status: fails ? 1 : 0,
    timedOut: false,
    stderr: "",
    seconds: 1,
    stdout: JSON.stringify({
      testId: "t",
      runs: fails ? 3 : 200,
      verdict: fails ? "fail" : "pass",
      failure: fails
        ? {
            kind: { kind: "assert", message: "m" },
            origin: { operator: identity },
            replayToken: "tpbt1_T",
          }
        : null,
    }),
  });

  /**
   * Judges the sample's `+` swap with a scripted tear: `script(mutated, call)` says whether the
   * call-th run on the mutated (or unchanged) tree fails. Returns the verdict and the runs made.
   */
  async function judged(script: (mutated: boolean, call: number) => boolean, replays?: number) {
    const dir = fs.mkdtempSync(path.join(scratch, "copy-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, SOURCE), SAMPLE);
    const site = sitesOf(SAMPLE, SOURCE).find((s) => s.operator === "arithmetic-swap");
    if (!site) throw new Error("the sample has no + site");
    const calls = { mutated: 0, unchanged: 0 };
    const verdict = await judge({
      dir,
      ts,
      site,
      pristine: SAMPLE,
      tearFiles: ["t.tear.ts"],
      runs: 200,
      seed: "1",
      replays: replays ?? 3,
      tear: () => {
        const mutated = fs.readFileSync(path.join(dir, SOURCE), "utf8") !== SAMPLE;
        const call = (calls[mutated ? "mutated" : "unchanged"] += 1);
        return Promise.resolve(tearRun(script(mutated, call)));
      },
    });
    expect(fs.readFileSync(path.join(dir, SOURCE), "utf8")).toBe(SAMPLE);
    return { verdict, calls };
  }

  test("a catch that replays three times each way is caught", async () => {
    const { verdict, calls } = await judged((mutated) => mutated);
    expect(verdict).toMatchObject({ kind: "caught", invariant: "assert:adds one" });
    expect(calls).toEqual({ mutated: 4, unchanged: 3 });
  });

  test("a flaky failure that replays once but not three times is an error", async () => {
    // It fails on the trials and the first replay, then passes: a test that fails at random.
    expect((await judged((mutated, call) => mutated && call <= 2)).verdict).toMatchObject({
      kind: "error",
    });
    // The unchanged tree fails on its third replay.
    expect((await judged((mutated, call) => mutated || call === 3)).verdict).toMatchObject({
      kind: "error",
    });
    // One replay each way, as --replays 1 asks, lets the first flake through.
    expect((await judged((mutated, call) => mutated && call <= 2, 1)).verdict).toMatchObject({
      kind: "caught",
    });
  });
});
