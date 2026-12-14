// Cases for scripts/oracles/affected.mjs, which picks the oracle gap checks a diff needs.
import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import {
  makefileOracleParts,
  parseCli,
  parseHunks,
  plannerArgv,
  planRuns,
  runtimeImports,
} from "./affected.mjs";

const A = "tests/oracles/a.oracle.ts";
const B = "tests/oracles/b.oracle.ts";
const C = "tests/oracles/c.oracle.ts";
const X = "src/x.ts";
const Y = "src/y.ts";
const Z = "src/z.ts";

interface Mutant {
  id: string;
  source: string;
  line: number;
  endLine: number;
  owners: string[];
}
const mutant = (source: string, line: number, owners: string[], endLine = line): Mutant => ({
  id: `${source}:L${line}`,
  source,
  line,
  endLine,
  owners,
});

// A owns all of x.ts and shares y.ts:20 with B; B owns the rest of y.ts; C owns z.ts.
const mutants = [
  mutant(X, 10, [A]),
  mutant(X, 11, [A]),
  mutant(Y, 20, [A, B]),
  mutant(Y, 30, [B]),
  mutant(Y, 40, [], 42),
  mutant(Z, 50, [C], 52),
];

/** A plan that judges by diff; a full-check plan fails the test. */
function scoped(result: ReturnType<typeof planRuns>) {
  if ("full" in result)
    throw new Error(`expected a scoped plan, got the full check: ${String(result.full)}`);
  return result;
}

function plan(change: {
  changedFiles?: string[];
  changedLines?: [string, number[]][];
  deletions?: { source: string; line: number; owners: string[] }[];
  reads?: [string, string[]][];
  globalReasons?: string[];
  named?: string[];
  onlyLimit?: number;
}) {
  return planRuns({
    sources: [X, Y, Z],
    oracles: [A, B, C],
    mutants,
    changedFiles: change.changedFiles ?? [],
    changedLines: new Map((change.changedLines ?? []).map(([s, lines]) => [s, new Set(lines)])),
    deletions: change.deletions ?? [],
    reads: new Map((change.reads ?? []).map(([o, files]) => [o, new Set([o, ...files])])),
    globalReasons: change.globalReasons ?? [],
    named: change.named,
    // Most cases check the source-scoped fallback; the --only cases raise the limit.
    onlyLimit: change.onlyLimit ?? 0,
  });
}

test("a changed oracle judges every mutant of its sources, with every owner of those mutants", () => {
  const result = scoped(plan({ changedFiles: [A] }));
  // y.ts:20 is A's and B's, so B judges with A, and B's other y.ts mutant comes with the source.
  expect(result.runs).toEqual([
    { kind: "every-line", oracles: [A, B], sources: [X, Y], mutants: 4 },
  ]);
});

test("changed lines judge only the mutants on them, with only their owners", () => {
  // Line 41 is inside the unowned y.ts:40-42 mutant; line 51 is inside C's z.ts:50-52 mutant.
  const result = scoped(
    plan({
      changedFiles: [Y, Z],
      changedLines: [
        [Y, [30, 41]],
        [Z, [51]],
      ],
    })
  );
  expect(result.runs).toEqual([
    { kind: "changed-lines", oracles: [B, C], sources: [Y, Z], mutants: 2 },
  ]);
  expect(result.unownedOnChangedLines).toBe(1);
});

test("a source judged on every line is not judged again by its changed lines", () => {
  const result = scoped(
    plan({
      changedFiles: [A, Y, Z],
      changedLines: [
        [Y, [30]],
        [Z, [50]],
      ],
    })
  );
  expect(result.runs.map((run) => [run.kind, run.sources])).toEqual([
    ["every-line", [X, Y]],
    ["changed-lines", [Z]],
  ]);
});

test("a changed test-side file rewrites the oracles that read it; a changed src file only runs laws", () => {
  const driver = "tests/oracles/cDriver.ts";
  const helper = "src/helper.ts";
  const result = scoped(
    plan({
      changedFiles: [driver, helper],
      reads: [
        [C, [driver]],
        [B, [helper]],
      ],
    })
  );
  expect([...result.rewritten.keys()]).toEqual([C]);
  expect(result.runs).toEqual([{ kind: "every-line", oracles: [C], sources: [Z], mutants: 1 }]);
  expect(result.lawsOnly.map(([oracle]) => oracle)).toEqual([B]);
});

test("an oracle that judges in a run is not listed again for its laws", () => {
  const result = scoped(
    plan({
      changedFiles: [Y],
      changedLines: [[Y, [30]]],
      reads: [
        [B, [Y]],
        [C, [Y]],
      ],
    })
  );
  expect(result.runs).toEqual([{ kind: "changed-lines", oracles: [B], sources: [Y], mutants: 1 }]);
  expect(result.lawsOnly.map(([oracle]) => oracle)).toEqual([C]);
});

test("a deletion-only hunk rewrites the owners of the code around it", () => {
  const result = scoped(
    plan({ changedFiles: [Z], deletions: [{ source: Z, line: 51, owners: [C] }] })
  );
  expect(result.runs).toEqual([{ kind: "every-line", oracles: [C], sources: [Z], mutants: 1 }]);
});

test("with room for --only, one run judges exactly the rewritten oracle's mutants and the changed lines", () => {
  // A owns x.ts:10, x.ts:11 and (with B) y.ts:20; z.ts:50 is on a changed line. B's own y.ts:30
  // cannot change verdict: no rewritten oracle owns it and its line did not change.
  const result = scoped(
    plan({ changedFiles: [A, Z], changedLines: [[Z, [50]]], onlyLimit: 10_000 })
  );
  expect(result.runs).toEqual([
    {
      kind: "only",
      oracles: [A, B, C],
      sources: [X, Y, Z],
      mutants: 4,
      ids: [`${X}:L10`, `${X}:L11`, `${Y}:L20`, `${Z}:L50`],
    },
  ]);
});

test("ids longer than one argument fall back to runs scoped by source", () => {
  const ids = [`${X}:L10`, `${X}:L11`, `${Y}:L20`].join(",");
  // The limit counts each id and its comma; one byte short of the three ids forces the fallback.
  const fits = scoped(plan({ changedFiles: [A], onlyLimit: ids.length + 1 }));
  const over = scoped(plan({ changedFiles: [A], onlyLimit: ids.length }));
  expect(fits.runs.map((run) => run.kind)).toEqual(["only"]);
  expect(over.runs.map((run) => run.kind)).toEqual(["every-line"]);
});

test("a rewritten oracle that owns no mutant still runs its laws", () => {
  const D = "tests/oracles/d.oracle.ts";
  const result = scoped(
    planRuns({
      sources: [X],
      oracles: [A, D],
      mutants: [mutant(X, 10, [A])],
      changedFiles: [D],
      changedLines: new Map(),
      deletions: [],
      reads: new Map(),
      globalReasons: [],
    })
  );
  expect(result.runs).toEqual([]);
  expect(result.lawsOnly.map(([oracle]) => oracle)).toEqual([D]);
});

test("a change every run sees runs the full check", () => {
  expect(plan({ changedFiles: [A], globalReasons: ["tsconfig.json changed"] })).toEqual({
    full: ["tsconfig.json changed"],
  });
});

test("an unrelated change runs nothing", () => {
  const result = scoped(plan({ changedFiles: ["docs/readme.md"], reads: [[A, ["src/other.ts"]]] }));
  expect(result.runs).toEqual([]);
  expect(result.lawsOnly).toEqual([]);
});

test("hunks: added and changed lines, and deletion-only hunks at the line they follow", () => {
  const diff = ["@@ -3 +3 @@", "@@ -7,2 +7,3 @@", "@@ -20,4 +21,0 @@", "@@ -1 +0,0 @@"].join("\n");
  const { lines, deletions } = parseHunks(diff);
  expect([...lines].sort((a, b) => a - b)).toEqual([3, 7, 8, 9]);
  expect(deletions).toEqual([21, 0]);
});

test("Makefile parts: the source list and the test-oracles recipe", () => {
  const text = [
    "ORACLE_SOURCES := src/a.ts,src/b.ts",
    "test-oracles: deps ## help",
    "\t@run --source $(ORACLE_SOURCES)",
    "\t\t--seed 1",
    "",
    "next: x",
    "\t@other",
  ].join("\n");
  expect(makefileOracleParts(text)).toEqual({
    sources: ["src/a.ts", "src/b.ts"],
    recipe: "\t@run --source $(ORACLE_SOURCES)\n\t\t--seed 1\n",
  });
});

test("runtime imports leave out type-only imports and re-exports", () => {
  const require = createRequire(
    path.join(import.meta.dir, "../../node_modules/@tanstack/oracles/oracle-gaps/check.mjs")
  );
  const ts = require("typescript-for-tanstack-oracles") as unknown;
  const text = [
    'import type { T } from "./typeOnly";',
    'import { type U, type V } from "./allTypes";',
    'import { type W, value } from "./mixed";',
    'import fallback from "./default";',
    'import "./sideEffect";',
    'export type { R } from "./reexportType";',
    'export { s } from "./reexport";',
    'const lazy = () => import("./dynamic");',
    'const legacy = require("./required");',
    'type Q = import("./importType").Q;',
  ].join("\n");
  expect(runtimeImports(ts, "x.ts", text)).toEqual([
    "./mixed",
    "./default",
    "./sideEffect",
    "./reexport",
    "./dynamic",
    "./required",
  ]);
});

test("the planner child plans instead of spawning another planner, and oracle-gaps keeps its arguments", () => {
  const caller = ["--base", "HEAD", "--sources", X, "--", "--contexts", "8"];
  const child = parseCli(plannerArgv(caller)) as { planJson: boolean; extra: string[] };
  expect(child.planJson).toBe(true);
  expect(child.extra).toEqual(["--contexts", "8"]);
});

test("test support under src/ is a test-side input, like a driver outside it", () => {
  const fixture = "src/node/services/__fixtures__/turn.json";
  const harness = "src/node/services/streamManager.testHarness.ts";
  const production = "src/node/services/streamManager.ts";
  const result = scoped(
    plan({
      changedFiles: [fixture, harness, production],
      reads: [
        [C, [fixture]],
        [B, [harness]],
        [A, [production]],
      ],
    })
  );
  // A reads production code it does not own: it is not rewritten.
  expect([...result.rewritten.keys()].sort()).toEqual([B, C]);
});

test("an oracle-gaps option that sets the planned scope is refused", () => {
  const caller = ["--base", "HEAD", "--sources", X, "--"];
  expect(() => parseCli([...caller, "--only", "x.ts:M1"])).toThrow("--only");
  expect(() => parseCli([...caller, "--diff-base=HEAD"])).toThrow("--diff-base");
  expect(() => parseCli([...caller, "--contexts", "8"])).not.toThrow();
});
