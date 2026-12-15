// Cases for scripts/tear-parity.mjs: where a gap report's mutant sits in the tree as it is now,
// what the applied mutant does, and what a `tear test --json` run says about it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyMutant, classify, loadInstrument, locate, syntaxError } from "../tear-parity.mjs";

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

describe("locate", () => {
  test("a report from the same tree places each mutant at its own position", () => {
    const text = sample();
    const report = sitesOf(text, SOURCE);
    for (const mutant of report) {
      const where = locate(mutant, sitesOf(text, SOURCE), report);
      expect(where).toMatchObject({ kind: "found", how: "position" });
      if (where.kind === "found") expect(where.site.id).toBe(mutant.id);
    }
  });

  test("a mutant moved by lines above it is placed in its own function by its key", () => {
    const report = sitesOf(sample(), SOURCE);
    const mutant = swapInFirst(sample());
    const where = locate(mutant, sitesOf(MOVED + sample(), SOURCE), report);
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

  test("an identical statement inserted beside the mutant's leaves it ambiguous", () => {
    const before = twins([TWIN]);
    const mutant = swapInFirst(before);
    const after = twins(["const c = a;", TWIN, TWIN]);
    expect(locate(mutant, sitesOf(after, SOURCE), sitesOf(before, SOURCE))).toEqual({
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
    expect(locate(mutant, sitesOf(after, SOURCE), sitesOf(before, SOURCE))).toMatchObject({
      kind: "ambiguous",
    });
  });

  test("the twin left after the mutant's own statement was removed is not the mutant", () => {
    const before = twins([TWIN, TWIN]);
    const mutant = swapInFirst(before);
    const after = twins(["const c = a;", TWIN]);
    expect(locate(mutant, sitesOf(after, SOURCE), sitesOf(before, SOURCE))).toMatchObject({
      kind: "ambiguous",
    });
  });

  test("a mutant whose statement changed, or whose function is gone, is gone", () => {
    const report = sitesOf(sample(), SOURCE);
    const mutant = swapInFirst(sample());
    const edited = sample().replace("if (a === b) return a + 1;", "if (a === b + 2) return a;");
    expect(locate(mutant, sitesOf(edited, SOURCE), report)).toMatchObject({ kind: "gone" });
    // `same` still holds the identical statement, and it is another mutant.
    const renamed = sample(["total", "same"]);
    expect(locate(mutant, sitesOf(renamed, SOURCE), report)).toMatchObject({ kind: "gone" });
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

  test("the app throwing in a trial catches it under tear's error identity", () => {
    const kind = { kind: "error", phase: "act", message: "host error (defect): TypeError" };
    expect(classify(run(1, failure(kind, "error:act")))).toMatchObject({
      kind: "caught",
      invariant: "error:act",
    });
  });

  test("a host step that tear cuts after 10 s is a hang, never a catch", () => {
    const kind = { kind: "error", phase: "act", message: "act (id 5): host timed out after 10s" };
    expect(classify(run(1, failure(kind, "error:act")))).toEqual({
      kind: "error",
      reason: "act (id 5): host timed out after 10s",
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
