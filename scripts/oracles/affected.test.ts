// Cases for scripts/oracles/affected.mjs, which picks the oracle gap checks a diff needs.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import {
  gapCheckPackageChanges,
  loadAnalysis,
  makefileOracleParts,
  onlyArgs,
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
  });
}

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
  expect(result.run).toEqual({ oracles: [B, C], sources: [Y, Z], ids: [`${Y}:L30`, `${Z}:L50`] });
  expect(result.unownedOnChangedLines).toBe(1);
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
  expect(result.run).toEqual({ oracles: [C], sources: [Z], ids: [`${Z}:L50`] });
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
  expect(result.run).toEqual({ oracles: [B], sources: [Y], ids: [`${Y}:L30`] });
  expect(result.lawsOnly.map(([oracle]) => oracle)).toEqual([C]);
});

test("a deletion-only hunk rewrites the owners of the code around it", () => {
  const result = scoped(
    plan({ changedFiles: [Z], deletions: [{ source: Z, line: 51, owners: [C] }] })
  );
  expect(result.run).toEqual({ oracles: [C], sources: [Z], ids: [`${Z}:L50`] });
});

test("one run judges exactly the rewritten oracle's mutants and the changed lines, with every owner of them", () => {
  // A owns x.ts:10, x.ts:11 and (with B) y.ts:20, so B judges with A; z.ts:50 is on a changed
  // line. B's own y.ts:30 cannot change verdict: no rewritten oracle owns it and its line did not change.
  const result = scoped(plan({ changedFiles: [A, Z], changedLines: [[Z, [50]]] }));
  expect(result.run).toEqual({
    oracles: [A, B, C],
    sources: [X, Y, Z],
    ids: [`${X}:L10`, `${X}:L11`, `${Y}:L20`, `${Z}:L50`],
  });
});

test("--only values hold at most 120,000 bytes each, and every id once", () => {
  // "é" is 2 bytes: 60,000 bytes, a comma and 59,999 bytes fill one value exactly.
  const wide = "é".repeat(30_000);
  expect(onlyArgs([wide, "y".repeat(59_999)])).toEqual(["--only", `${wide},${"y".repeat(59_999)}`]);
  // One byte more starts a second value.
  expect(onlyArgs([wide, "y".repeat(60_000), "z"])).toEqual([
    "--only",
    wide,
    "--only",
    `${"y".repeat(60_000)},z`,
  ]);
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
  expect(result.run).toBeNull();
  expect(result.lawsOnly.map(([oracle]) => oracle)).toEqual([D]);
});

test("a change every run sees runs the full check", () => {
  expect(plan({ changedFiles: [A], globalReasons: ["tsconfig.json changed"] })).toEqual({
    full: ["tsconfig.json changed"],
  });
});

test("an unrelated change runs nothing", () => {
  const result = scoped(plan({ changedFiles: ["docs/readme.md"], reads: [[A, ["src/other.ts"]]] }));
  expect(result.run).toBeNull();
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

type Deps = Record<string, string>;
type Packages = Record<string, unknown[]>;
const ORACLE_DEPS: Deps = {
  "@tanstack/oracles": "0.0.7",
  "fast-check": "4.11.0",
  vitest: "4.1.12",
};
const ORACLE_PACKAGES: Packages = {
  "@tanstack/oracles": [
    "@tanstack/oracles@0.0.7",
    "",
    { peerDependencies: { "fast-check": "^4.0.0", vitest: "^4.1.0 || ^5.0.0" } },
    "sha512-o",
  ],
  "fast-check": ["fast-check@4.11.0", "", { dependencies: { "pure-rand": "^8.0.0" } }, "sha512-f"],
  vitest: ["vitest@4.1.12", "", { dependencies: { "@vitest/expect": "4.1.12" } }, "sha512-v"],
  "vitest/@vitest/expect": ["@vitest/expect@4.1.12", "", {}, "sha512-e"],
};
// @anomaly/tear@0.3.1 as #8721 locks it: vitest is one of its optional peers.
const TEAR: Packages = {
  "@anomaly/tear": [
    "@anomaly/tear@0.3.1",
    "",
    { peerDependencies: { vitest: ">=1.0.0" }, optionalPeers: ["vitest"] },
    "sha512-t",
  ],
};

const packageJson = (devDependencies: Deps) =>
  `${JSON.stringify({ name: "xum", devDependencies }, null, 2)}\n`;
/** A bun.lock as bun writes it: JSONC with trailing commas, one package per line. */
function bunLock(devDependencies: Deps, packages: Packages, patches: Deps = {}) {
  const entries = (map: Record<string, unknown>, indent: string) =>
    Object.entries(map)
      .map(([key, value]) => `${indent}${JSON.stringify(key)}: ${JSON.stringify(value)},`)
      .join("\n");
  return [
    "{",
    '  "lockfileVersion": 1,',
    '  "workspaces": {',
    '    "": {',
    '      "name": "xum",',
    '      "devDependencies": {',
    entries(devDependencies, "        "),
    "      },",
    "    },",
    "  },",
    '  "patchedDependencies": {',
    entries(patches, "    "),
    "  },",
    '  "packages": {',
    entries(packages, "    "),
    "  },",
    "}",
    "",
  ].join("\n");
}
const baseLock = bunLock(ORACLE_DEPS, ORACLE_PACKAGES);

test("a package that lists vitest as a peer leaves the gap check's packages alone", () => {
  const deps = { "@anomaly/tear": "0.3.1", ...ORACLE_DEPS };
  expect(
    gapCheckPackageChanges("package.json", packageJson(ORACLE_DEPS), packageJson(deps))
  ).toEqual([]);
  expect(
    gapCheckPackageChanges("bun.lock", baseLock, bunLock(deps, { ...TEAR, ...ORACLE_PACKAGES }))
  ).toEqual([]);
});

test("a new version or spec of vitest changes vitest", () => {
  const bumped: Packages = {
    ...ORACLE_PACKAGES,
    vitest: ["vitest@4.1.13", "", { dependencies: { "@vitest/expect": "4.1.13" } }, "sha512-w"],
    "vitest/@vitest/expect": ["@vitest/expect@4.1.13", "", {}, "sha512-x"],
  };
  const spec = { ...ORACLE_DEPS, vitest: "^4.1.12" };
  expect(gapCheckPackageChanges("bun.lock", baseLock, bunLock(ORACLE_DEPS, bumped))).toEqual([
    "vitest",
  ]);
  expect(
    gapCheckPackageChanges("package.json", packageJson(ORACLE_DEPS), packageJson(spec))
  ).toEqual(["vitest"]);
  expect(gapCheckPackageChanges("bun.lock", baseLock, bunLock(spec, ORACLE_PACKAGES))).toEqual([
    "vitest",
  ]);
  // What vitest runs moves with the copies nested under it and with a patch of it.
  const nested: Packages = {
    ...ORACLE_PACKAGES,
    "vitest/@vitest/expect": ["@vitest/expect@4.1.11", "", {}, "sha512-y"],
  };
  expect(gapCheckPackageChanges("bun.lock", baseLock, bunLock(ORACLE_DEPS, nested))).toEqual([
    "vitest",
  ]);
  const patch = { "vitest@4.1.12": "patches/vitest@4.1.12.patch" };
  expect(
    gapCheckPackageChanges("bun.lock", baseLock, bunLock(ORACLE_DEPS, ORACLE_PACKAGES, patch))
  ).toEqual(["vitest"]);
});

test("a change to @tanstack/oracles' own entry changes only @tanstack/oracles", () => {
  // Its entry lists vitest and fast-check as peers: they are its, not theirs.
  const peers: Packages = {
    ...ORACLE_PACKAGES,
    "@tanstack/oracles": [
      "@tanstack/oracles@0.0.8",
      "",
      { peerDependencies: { "fast-check": "^4.0.0", vitest: "^4.1.0" } },
      "sha512-p",
    ],
  };
  expect(gapCheckPackageChanges("bun.lock", baseLock, bunLock(ORACLE_DEPS, peers))).toEqual([
    "@tanstack/oracles",
  ]);
});

// A package file that does not parse stops the run (exit 2), naming the file and its copy.
const vitestLine = baseLock.split("\n").find((line) => line.startsWith('    "vitest": ['))!;

test("a bun.lock cut off at the base commit does not parse", () => {
  const cut = baseLock.slice(0, baseLock.indexOf(vitestLine));
  expect(() => gapCheckPackageChanges("bun.lock", cut, baseLock)).toThrow(
    /^bun\.lock at the base commit does not parse/
  );
});

test("a bun.lock with merge-conflict markers in the working tree does not parse", () => {
  const theirs = vitestLine.replaceAll("4.1.12", "4.1.13");
  const conflicted = baseLock.replace(
    vitestLine,
    ["<<<<<<< HEAD", vitestLine, "=======", theirs, ">>>>>>> main"].join("\n")
  );
  expect(() => gapCheckPackageChanges("bun.lock", baseLock, conflicted)).toThrow(
    /^bun\.lock in the working tree does not parse/
  );
});

test("runtime imports leave out type-only imports and re-exports", async () => {
  // The TypeScript the planner loads from oracle-gaps.
  const { ts } = (await loadAnalysis()) as { ts: unknown };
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

test("a run ends with its done line even when it fails, and a dry run prints none", () => {
  // A base that does not resolve fails before any planning, so this spawns no planner.
  const cli = (...extra: string[]) =>
    spawnSync(
      "node",
      [
        path.join(import.meta.dir, "affected.mjs"),
        "--base",
        "no-such-rev",
        "--sources",
        X,
        ...extra,
      ],
      { encoding: "utf8" }
    );
  const run = cli();
  expect(run.status).toBe(2);
  expect(run.stdout.trimEnd().split("\n").at(-1)).toBe("oracle-affected: done 2");
  const dry = cli("--dry-run");
  expect(dry.status).toBe(2);
  expect(dry.stdout).not.toContain("oracle-affected: done");
});
