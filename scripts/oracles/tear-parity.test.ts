// Cases for scripts/tear-parity.mjs: which reports it accepts, what an applied mutant does, what a
// `tear test --json` run says about it, and when a catch counts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  applyMutant,
  changedSince,
  checkBaseline,
  classify,
  judge,
  loadInstrument,
  placeMutants,
  syntaxError,
} from "../tear-parity.mjs";

type Instrument = Awaited<ReturnType<typeof loadInstrument>>;
let ts: Instrument["ts"];
let sitesOf: Instrument["sitesOf"];
let scratch: string;
beforeAll(async () => {
  ({ ts, sitesOf } = await loadInstrument());
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tear-parity-test-"));
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const SOURCE = "src/sample.ts";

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

describe("placeMutants", () => {
  const OTHER_SOURCE = "src/other.ts";
  /** Every mutant of `text`, as a report on it holds them. */
  const rowsOf = (text: string, source = SOURCE) =>
    sitesOf(text, source).map((site) => ({ ...site, outcome: "killed" }));
  /** The sources' bytes, as --commit or the tree under test holds them. */
  const tree = (files: Record<string, string>) => (source: string) =>
    source in files ? Buffer.from(files[source]) : undefined;

  // The verifier's two refactors of #8739: each keeps the function's output for every input, and
  // each put a cross-tree placement on the wrong twin.
  const GUARD_BEFORE = `export function twin(p: number, log: string[]): void {
  log.push("x");
  if (p > 0) return;
  log.push("x");
}
`;
  const GUARD_AFTER = `export function twin(p: number, log: string[]): void {
  if (p <= 0) {
    log.push("x");
  }
  log.push("x");
}
`;
  const TWIN = "if (a === b) return 1;";
  const twins = (statements: string[]) =>
    `export function f(a: number, b: number) {\n${statements.map((x) => `  ${x}\n`).join("")}  return 0;\n}\n`;

  test("a report of the tree under test runs each mutant at its recorded site", () => {
    const rows = rowsOf(GUARD_BEFORE);
    const same = tree({ [SOURCE]: GUARD_BEFORE });
    const sites = placeMutants(rows, rows, sitesOf, same, same);
    expect(sites.map((site) => [site.id, site.position])).toEqual(
      rows.map((row) => [row.id, row.position])
    );
    for (const site of sites)
      expect(GUARD_BEFORE.slice(site.position, site.position + site.original.length)).toBe(
        site.original
      );
  });

  test("a source that changed since --commit stops the run, however little moved", () => {
    const changes = [
      [GUARD_BEFORE, GUARD_AFTER],
      [twins([TWIN, "const c = a;", TWIN]), twins(["const c = a;", TWIN, TWIN])],
      [GUARD_BEFORE, `${GUARD_BEFORE}\n`],
    ];
    for (const [before, after] of changes) {
      const rows = rowsOf(before);
      expect(() =>
        placeMutants(
          rows,
          rows.slice(-1),
          sitesOf,
          tree({ [SOURCE]: before }),
          tree({ [SOURCE]: after })
        )
      ).toThrow(/src\/sample\.ts differs between --commit and the tree under test/);
    }
  });

  test("a row that is not the mutant of its id at --commit stops the run, selected or not", () => {
    const rows = [...rowsOf(GUARD_BEFORE), ...rowsOf(TWIN, OTHER_SOURCE)];
    const selected = rows.filter((row) => row.source === SOURCE);
    // --commit holds another version of the source no mutant is selected from.
    const atCommit = tree({ [SOURCE]: GUARD_BEFORE, [OTHER_SOURCE]: `// moved\n${TWIN}` });
    const now = tree({ [SOURCE]: GUARD_BEFORE, [OTHER_SOURCE]: TWIN });
    expect(() => placeMutants(rows, selected, sitesOf, atCommit, now)).toThrow(
      /other\.ts:M1 is not the report's mutant at --commit/
    );
    expect(() =>
      placeMutants(rows, selected, sitesOf, tree({ [SOURCE]: GUARD_BEFORE }), now)
    ).toThrow(/src\/other\.ts of the report is not in --commit/);
  });
});

describe("changedSince", () => {
  test("names every file the tree changed since --commit, committed or not, but the tear files", () => {
    const repo = fs.mkdtempSync(path.join(scratch, "repo-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), text);
    };
    git("init", "-q");
    for (const file of ["src/target.ts", "src/dep.ts", "src/other.ts", "tests/t.tear.ts"])
      write(file, "export {};\n");
    git("add", "-A");
    git("commit", "-qm", "report");
    const commit = String(git("rev-parse", "HEAD")).trim();
    expect(changedSince(commit, ["tests/t.tear.ts"], repo)).toEqual([]);

    write("src/dep.ts", "export const changed = 1;\n");
    git("commit", "-qam", "since");
    write("src/other.ts", "export const uncommitted = 1;\n");
    write("src/new.ts", "export {};\n");
    write("tests/t.tear.ts", "export const edited = 1;\n");
    write("src/target.ts", "export const back = 1;\n");
    write("src/target.ts", "export {};\n");
    expect(changedSince(commit, ["./tests/t.tear.ts"], repo)).toEqual([
      "src/dep.ts",
      "src/new.ts",
      "src/other.ts",
    ]);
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
  /** A tear run in its --json form: a pass, or a failure; a `--twice` replay says `identical`. */
  const tearRun = (failure?: { identity?: string; message?: string; identical?: boolean }) => ({
    status: failure ? 1 : 0,
    timedOut: false,
    stderr: "",
    seconds: 1,
    stdout: JSON.stringify({
      testId: "t",
      runs: failure ? 3 : 200,
      verdict: failure ? "fail" : "pass",
      ...(failure?.identical !== undefined && { identical: failure.identical }),
      failure: failure
        ? {
            kind: { kind: "assert", message: failure.message ?? "m" },
            origin: { operator: failure.identity ?? "assert:adds one" },
            replayToken: "tpbt1_T",
          }
        : null,
    }),
  });

  type Script = (run: {
    mutated: boolean;
    call: number;
    order: number;
    twice: boolean;
  }) => { identity?: string; message?: string; identical?: boolean } | undefined;

  /**
   * Judges the sample's `+` swap with a scripted tear: `script` gives the failure of the call-th
   * run on the mutated (or unchanged) tree, the order-th of all, or undefined for a pass. Returns
   * the verdict and the runs made.
   */
  async function judged(script: Script, replays = 5) {
    const dir = fs.mkdtempSync(path.join(scratch, "copy-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, SOURCE), SAMPLE);
    const site = sitesOf(SAMPLE, SOURCE).find((s) => s.operator === "arithmetic-swap");
    if (!site) throw new Error("the sample has no + site");
    const calls = { mutated: 0, unchanged: 0 };
    let order = 0;
    const verdict = await judge({
      dir,
      ts,
      site,
      pristine: SAMPLE,
      tearFiles: ["t.tear.ts"],
      runs: 200,
      seed: "1",
      replays,
      tear: (argv) => {
        const mutated = fs.readFileSync(path.join(dir, SOURCE), "utf8") !== SAMPLE;
        const call = (calls[mutated ? "mutated" : "unchanged"] += 1);
        const twice = argv.includes("--twice");
        const failure = script({ mutated, call, order: (order += 1), twice });
        return Promise.resolve(
          tearRun(failure && { ...failure, ...(twice && { identical: failure.identical ?? true }) })
        );
      },
    });
    expect(fs.readFileSync(path.join(dir, SOURCE), "utf8")).toBe(SAMPLE);
    return { verdict, calls };
  }
  const deterministic: Script = ({ mutated }) => (mutated ? {} : undefined);

  test("a catch that replays the same five times each way is caught", async () => {
    const { verdict, calls } = await judged(deterministic);
    expect(verdict).toMatchObject({ kind: "caught", invariant: "assert:adds one" });
    expect(calls).toEqual({ mutated: 6, unchanged: 5 });
  });

  test("a flaky failure that replays once but not every time is an error", async () => {
    // It fails on the trials and the first replay, then passes: a test that fails at random.
    const flaky: Script = ({ mutated, call }) => (mutated && call <= 2 ? {} : undefined);
    expect((await judged(flaky)).verdict).toMatchObject({ kind: "error" });
    // The unchanged tree fails on its third replay.
    expect(
      (await judged(({ mutated, call }) => (mutated || call === 3 ? {} : undefined))).verdict
    ).toMatchObject({ kind: "error" });
    // One replay each way, as --replays 1 asks, lets the first flake through.
    expect((await judged(flaky, 1)).verdict).toMatchObject({ kind: "caught" });
  });

  test("a bad stretch that fails every run while it lasts is never a catch, however long", async () => {
    // A load spike, a held lock or a full disk: every run fails until the stretch ends, on either
    // tree. One that covers the first run and every mutated replay must still fail an unchanged
    // replay; a stretch that starts later leaves the first run passing, a miss.
    for (let runs = 1; runs <= 12; runs += 1) {
      const { verdict } = await judged(({ order }) => (order <= runs ? {} : undefined));
      expect(`${runs}: ${verdict.kind}`).not.toBe(`${runs}: caught`);
    }
  });

  test("a replay whose two traces differ, or that fails another way, is a nondeterministic catch", async () => {
    const variants: Script[] = [
      ({ mutated, call }) => (mutated ? { identical: call !== 3 } : undefined),
      ({ mutated, call }) => (mutated ? { message: call === 4 ? "m2" : "m" } : undefined),
      ({ mutated, call }) =>
        mutated ? { identity: call === 2 ? "assert:other" : undefined } : undefined,
    ];
    for (const script of variants) {
      const { verdict } = await judged(script);
      expect(verdict.kind).toBe("error");
      expect((verdict as { reason?: string }).reason).toStartWith("nondeterministic catch");
    }
  });

  test("a catch through another invariant than the one a law names still counts", async () => {
    const other: Script = ({ mutated }) =>
      mutated ? { identity: "assert:no row twice" } : undefined;
    expect((await judged(other)).verdict).toMatchObject({
      kind: "caught",
      invariant: "assert:no row twice",
    });
  });
});

describe("checkBaseline", () => {
  const pass = { status: 0, timedOut: false, stderr: "", seconds: 2 };
  const passing = {
    ...pass,
    stdout: JSON.stringify({ runs: 200, verdict: "pass", failure: null }),
  };
  const failing = {
    ...pass,
    status: 1,
    stdout: JSON.stringify({
      testId: "t",
      runs: 7,
      verdict: "fail",
      failure: {
        kind: { kind: "assert" },
        origin: { operator: "assert:x" },
        replayToken: "tpbt1_T",
      },
    }),
  };
  const baseline = (runs: (typeof passing)[]) => {
    let call = 0;
    return checkBaseline({
      tearFiles: ["t.tear.ts"],
      runs: 200,
      seed: "1",
      times: 2,
      tear: () => Promise.resolve(runs[call++]),
    });
  };

  test("a tear test that passes both baseline runs is judged", async () => {
    expect(await baseline([passing, passing])).toBe(2);
  });

  test("a tear test that fails either baseline run stops the run", async () => {
    const stopped = (runs: (typeof passing)[]) =>
      baseline(runs).then(String, (error: Error) => error.message);
    expect(await stopped([passing, failing])).toMatch(/run 2 of 2/);
    expect(await stopped([failing, passing])).toMatch(/run 1 of 2/);
  });
});
