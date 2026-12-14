#!/usr/bin/env node
// Picks the oracle gap checks a change needs, from the diff since a base commit, and runs them.
//
// A full `make test-oracles` judges every owned mutant of every source (hours), and even a
// `--diff-base` run reruns every oracle file twice before it judges one mutant. This script asks
// oracle-gaps' own static analysis which oracle files own which mutants, and narrows each run to
// the oracle files that can change a verdict (XUM_ORACLE_FILES, read by vitest.oracle.config.mts)
// and to the sources that hold those mutants:
//
// - Rewritten oracle: the oracle file changed, or a test-side file it reads (a driver, a model,
//   a fixture). Every mutant it owns is judged again, on every line.
// - A deletion-only hunk in an owned source: a deletion leaves no changed line for --diff-base to
//   select, and can leave a mutant on an unchanged line unkilled, so the owners of the code around
//   the deletion are rewritten oracles too.
// - Changed lines of an owned source: the mutants on those lines, as --diff-base selects them.
// - Named: ORACLES=<name,...> (--oracles) rewrites those oracles whatever the diff says.
// - Laws only: an oracle that reads a changed file (imports it, transitively) but judges nothing
//   in either run runs its laws once, as `make check-oracles` does, without a gap check.
//
// The selected mutants run as one `--only` check when their ids fit in one argument, else as two
// checks scoped by source (every line of the rewritten oracles' sources, then --diff-base for the
// rest). Each check's oracle files are closed over ownership: every owner of every mutant it
// judges is in it, so no verdict loses an owner that would have killed the mutant. Each check
// starts 4 workers (CONTEXTS). The plan is computed in a child process, whose analysis memory is
// gone before the first check starts.
//
// A change the static view cannot place (the oracle config, tsconfig, the gap check's recipe or
// dependencies, a deleted oracle) needs the full check, which takes hours: the script names the
// reason and exits FULL_CHECK_NEEDED instead of starting it, unless --oracles names what to check.
//
// Usage: node scripts/oracles/affected.mjs --base <rev> --sources <a.ts,b.ts> [--oracles <names>]
//          [--dry-run] [-- <extra oracle-gaps args>]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isTestSupportPath } from "../lib/testSupportPaths.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = "scripts/oracles/affected.mjs";
const ORACLE_DIR = "tests/oracles";
const ORACLE_SUFFIX = ".oracle.ts";
const ORACLE_CONFIG = "vitest.oracle.config.mts";
export const ORACLE_FILES_ENV = "XUM_ORACLE_FILES";
// Files whose change moves what every oracle run sees: how Vitest loads the oracles, how the
// type checker resolves ownership, and this script.
const GLOBAL_FILES = [ORACLE_CONFIG, "tsconfig.json", SELF];
// Dependencies that decide how the gap check runs or judges.
const GAP_CHECK_PACKAGES = [
  "@tanstack/oracles",
  "vitest",
  "fast-check",
  "typescript-for-tanstack-oracles",
];
// The longest --only argument a run passes: Linux refuses one argument of 128 KiB (131,072 bytes) or more.
const ONLY_LIMIT = 120_000;
// Workers per gap check: oracle-gaps' default (cores - 2, up to 16) starts 16 in every workspace
// at once on a host whose agents share one CPU quota. Last value wins, so ORACLE_GAPS_ARGS can raise it.
const CONTEXTS = "4";
// The exit status when only a full check can judge the change. oracle-gaps' own statuses (0, 2, 3,
// 130, 143) pass through, so this one must differ from them.
const FULL_CHECK_NEEDED = 4;
// oracle-gaps options this script sets per run: from ORACLE_GAPS_ARGS they would silently replace
// the planned scope, since oracle-gaps keeps an option's last value.
const PLANNED_OPTIONS = ["--package", "--source", "--config", "--only", "--diff-base", "--sample"];
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;

const log = (line) => console.log(`oracle-affected: ${line}`);
const base = (file) => path.posix.basename(file);

/**
 * The runs a change needs. Pure: every input is plain data, so tests build them by hand.
 *
 * @param {object} input
 * @param {string[]} input.sources ORACLE_SOURCES, in order.
 * @param {string[]} input.oracles Every oracle file, repo-relative.
 * @param {{id: string, source: string, line: number, endLine: number, owners: string[]}[]} input.mutants
 *   Every mutant of every source, with the oracle files that own it.
 * @param {string[]} input.changedFiles Every repo-relative path the diff touches.
 * @param {Map<string, Set<number>>} input.changedLines Per source, the lines added or changed.
 * @param {{source: string, line: number, owners: string[]}[]} input.deletions Deletion-only hunks
 *   in sources, with the owners of the code at the deletion.
 * @param {Map<string, Set<string>>} input.reads Per oracle file, every repo file it imports or
 *   names through `new URL(..., import.meta.url)`, transitively, itself included.
 * @param {string[]} input.globalReasons Why the full check must run, if it must.
 * @param {string[]} [input.named] Oracle files named on the command line: rewritten.
 * @param {number} [input.onlyLimit] The longest --only argument (tests force the fallback).
 */
export function planRuns(input) {
  if (input.globalReasons.length > 0) return { full: input.globalReasons };
  const sourceSet = new Set(input.sources);
  const changed = new Set(input.changedFiles);
  const owned = input.mutants.filter((m) => m.owners.length > 0);

  /** @type {Map<string, string>} oracle file -> why it is rewritten */
  const rewritten = new Map();
  for (const oracle of input.named ?? []) rewritten.set(oracle, "named");
  for (const oracle of input.oracles) {
    if (rewritten.has(oracle)) continue;
    if (changed.has(oracle)) {
      rewritten.set(oracle, "its file changed");
      continue;
    }
    // Test-side inputs: anything it reads outside src/, and the test support inside it (harnesses,
    // fixtures). Any other src/ file is an owned source (judged by line) or code its laws run
    // through (laws only).
    const testSide = [...(input.reads.get(oracle) ?? [])].filter(
      (file) => changed.has(file) && (!file.startsWith("src/") || isTestSupportPath(file))
    );
    if (testSide.length > 0) rewritten.set(oracle, `reads ${testSide.sort().join(", ")}`);
  }
  for (const deletion of input.deletions)
    for (const oracle of deletion.owners)
      if (!rewritten.has(oracle))
        rewritten.set(oracle, `owns code at a deletion in ${deletion.source}:${deletion.line}`);

  /** @type {{kind: "only" | "every-line" | "changed-lines", oracles: string[], sources: string[], mutants: number, ids?: string[]}[]} */
  const runs = [];
  /** @type {(mutants: {owners: string[]}[]) => string[]} */
  const closeOver = (mutants) => [...new Set(mutants.flatMap((m) => m.owners))].sort();
  /** @type {(m: {source: string, line: number, endLine: number}) => boolean} */
  const onLines = (m) => {
    const lines = input.changedLines.get(m.source);
    if (!lines) return false;
    for (let at = m.line; at <= m.endLine; at += 1) if (lines.has(at)) return true;
    return false;
  };
  /** @type {(set: Set<string>) => string[]} */
  const inOrder = (set) => input.sources.filter((source) => set.has(source));

  const allOnChangedLines = input.mutants.filter(onLines);
  /** @type {(m: {owners: string[]}) => boolean} */
  const rewrittenOwns = (m) => m.owners.some((o) => rewritten.has(o));

  // One --only run when the ids fit in one argument (Linux caps one at 128 KiB): every mutant
  // of the rewritten oracles and every owned mutant on a changed line, with their owners.
  const selected = owned.filter((m) => rewrittenOwns(m) || onLines(m));
  const idsLength = selected.reduce((sum, m) => sum + m.id.length + 1, 0);
  if (selected.length > 0 && idsLength <= (input.onlyLimit ?? ONLY_LIMIT))
    runs.push({
      kind: "only",
      oracles: closeOver(selected),
      sources: inOrder(new Set(selected.map((m) => m.source))),
      mutants: selected.length,
      ids: selected.map((m) => m.id),
    });

  // Otherwise two runs scoped by source. Run 1: every mutant of the sources that hold the
  // rewritten oracles' mutants, with every owner of every owned mutant in them.
  let fullSources = new Set();
  if (runs.length === 0 && rewritten.size > 0) {
    fullSources = new Set(owned.filter(rewrittenOwns).map((m) => m.source));
    const judged = owned.filter((m) => fullSources.has(m.source));
    if (judged.length > 0)
      runs.push({
        kind: "every-line",
        oracles: closeOver(judged),
        sources: inOrder(fullSources),
        mutants: judged.length,
      });
  }
  // Run 2: the mutants on changed lines of the other sources (--diff-base).
  const lineJudged = owned.filter((m) => !fullSources.has(m.source) && onLines(m));
  if (!runs.some((run) => run.kind === "only") && lineJudged.length > 0)
    runs.push({
      kind: "changed-lines",
      oracles: closeOver(lineJudged),
      sources: inOrder(new Set(lineJudged.map((m) => m.source))),
      mutants: lineJudged.length,
    });

  // Laws only: an oracle that reads a changed file, or was rewritten, but judges in no run.
  const covered = new Set(runs.flatMap((run) => run.oracles));
  /** @type {Map<string, string>} oracle file -> why its laws must run */
  const lawsOnly = new Map();
  for (const oracle of input.oracles) {
    if (covered.has(oracle)) continue;
    const read = [...(input.reads.get(oracle) ?? [])].filter((file) => changed.has(file));
    if (rewritten.has(oracle))
      lawsOnly.set(oracle, `${rewritten.get(oracle)}, and it owns no mutant`);
    else if (read.length > 0) lawsOnly.set(oracle, `reads ${read.sort().join(", ")}`);
  }
  return {
    rewritten,
    lawsOnly: [...lawsOnly].sort(([a], [b]) => a.localeCompare(b)),
    unownedOnChangedLines: allOnChangedLines.filter((m) => m.owners.length === 0).length,
    changedSources: input.sources.filter((s) => input.changedLines.has(s) && sourceSet.has(s)),
    runs,
  };
}

/**
 * The added or changed lines of a `git diff -U0` and its deletion-only hunks, each at the
 * new-file line it follows (0 before the first line).
 */
export function parseHunks(diff) {
  const lines = new Set();
  const deletions = [];
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = Number(match[2] ?? 1);
    if (count === 0) deletions.push(start);
    for (let line = start; line < start + count; line += 1) lines.add(line);
  }
  return { lines, deletions };
}

/** The value of `ORACLE_SOURCES` and the `test-oracles` recipe in a Makefile's text. */
export function makefileOracleParts(text) {
  const sources = /^ORACLE_SOURCES := (.*)$/m.exec(text)?.[1]?.trim() ?? "";
  const recipe = /^test-oracles:.*\n((?:\t.*\n)*)/m.exec(text)?.[1] ?? "";
  return { sources: sources ? sources.split(",") : [], recipe };
}

// ---------------------------------------------------------------------------------------------
// Reading the repository
// ---------------------------------------------------------------------------------------------

function git(args, { allowFail = false } = {}) {
  const child = spawnSync("git", ["--literal-pathspecs", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (child.status !== 0 && !allowFail)
    throw new Error(`git ${args.join(" ")} failed: ${child.stderr}`);
  return child.status === 0 ? child.stdout : undefined;
}

function changedFilesSince(commit) {
  const tracked = git(["diff", "--name-only", "--no-renames", "-z", commit]).split("\0");
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

function globalReasons(commit, changedFiles) {
  const reasons = [];
  const changed = new Set(changedFiles);
  for (const file of GLOBAL_FILES) if (changed.has(file)) reasons.push(`${file} changed`);
  for (const file of changedFiles)
    if (
      file.startsWith(`${ORACLE_DIR}/`) &&
      file.endsWith(ORACLE_SUFFIX) &&
      !fs.existsSync(path.join(ROOT, file))
    )
      reasons.push(`oracle ${file} was deleted`);
  for (const file of ["package.json", "bun.lock"]) {
    if (!changed.has(file)) continue;
    const diff = git(["diff", "-U0", commit, "--", file]);
    const touched = GAP_CHECK_PACKAGES.filter((name) =>
      diff.split("\n").some((line) => /^[+-][^+-]/.test(line) && line.includes(`"${name}`))
    );
    if (touched.length > 0) reasons.push(`${file} changes ${touched.join(", ")}`);
  }
  if (changed.has("Makefile")) {
    const before = makefileOracleParts(
      git(["show", `${commit}:Makefile`], { allowFail: true }) ?? ""
    );
    const now = makefileOracleParts(fs.readFileSync(path.join(ROOT, "Makefile"), "utf8"));
    if (before.recipe !== now.recipe)
      reasons.push("the test-oracles recipe in the Makefile changed");
  }
  return reasons;
}

function sourcesAtBase(commit) {
  return new Set(
    makefileOracleParts(git(["show", `${commit}:Makefile`], { allowFail: true }) ?? "").sources
  );
}

/** The added or changed lines and the deletion-only hunks of each source, as oracle-gaps reads them. */
function sourceChanges(commit, sources, changedFiles) {
  const changed = new Set(changedFiles);
  const listed = sourcesAtBase(commit);
  const changedLines = new Map();
  const deletionLines = [];
  for (const source of sources) {
    const text = fs.readFileSync(path.join(ROOT, source), "utf8");
    const everyLine = () => new Set(text.split("\n").map((_, i) => i + 1));
    // A source new to the list was never judged: every line of it is new to the gap check.
    if (!listed.has(source) || git(["ls-files", "-z", "--", source]) === "") {
      changedLines.set(source, everyLine());
      continue;
    }
    if (!changed.has(source)) continue;
    const diff = git([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "-U0",
      "--inter-hunk-context=0",
      commit,
      "--",
      source,
    ]);
    const { lines, deletions } = parseHunks(diff);
    if (lines.size > 0) changedLines.set(source, lines);
    for (const line of deletions) deletionLines.push({ source, line, text });
  }
  return { changedLines, deletionLines };
}

/** oracle-gaps' own analysis: every mutant and its owners. Internal API: fails loudly if it moves. */
async function ownership(sources, oracles) {
  const gapsDir = path.join(ROOT, "node_modules/@tanstack/oracles/oracle-gaps");
  const ts = createRequire(path.join(gapsDir, "check.mjs"))("typescript-for-tanstack-oracles");
  const { analyze } = await import(pathToFileURL(path.join(gapsDir, "analysis.mjs")).href);
  if (typeof analyze !== "function")
    throw new Error(
      "@tanstack/oracles no longer exports analyze from oracle-gaps/analysis.mjs; run `make test-oracles`"
    );
  const { mutants, owned } = analyze(
    ts,
    ROOT,
    sources,
    oracles.map((o) => path.join(ROOT, o))
  );
  const rel = (file) => path.relative(ROOT, file).split(path.sep).join("/");
  const ownersAt = (source, position) => [...owned.at(source, position).owners].map(rel).sort();
  return {
    ts,
    ownersAt,
    mutants: mutants.map((m) => ({
      id: m.id,
      source: m.source,
      line: m.line,
      endLine: m.endLine,
      owners: ownersAt(m.source, m.position),
    })),
  };
}

/** The first non-blank character of a 1-based line (line 0 is the file's start). */
function positionOfLine(text, line) {
  if (line <= 0) return 0;
  let at = 0;
  for (let i = 1; i < line; i += 1) {
    const next = text.indexOf("\n", at);
    if (next < 0) break;
    at = next + 1;
  }
  while (at < text.length && /[ \t]/.test(text[at])) at += 1;
  return at;
}

/**
 * The module specifiers a file loads at run time: imports and re-exports that are not type-only,
 * `import()` and `require()` of a literal. A type-only import is erased, so a change behind it
 * cannot reach the oracle (most of src/ is one `import type` away from everything).
 */
export function runtimeImports(ts, fileName, text) {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const specs = [];
  const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);
  const allTypes = (elements) => elements.length > 0 && elements.every((e) => e.isTypeOnly);
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          allTypes(clause.namedBindings.elements));
      if (!typeOnly) specs.push(literal(node.moduleSpecifier));
      return;
    }
    if (ts.isExportDeclaration(node)) {
      const typeOnly =
        node.isTypeOnly ||
        (node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          allTypes(node.exportClause.elements));
      if (node.moduleSpecifier && !typeOnly) specs.push(literal(node.moduleSpecifier));
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference))
        specs.push(literal(node.moduleReference.expression));
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require")
      )
        specs.push(literal(node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specs.filter((spec) => spec !== undefined);
}

/** Every repo file each oracle reads: runtime imports, transitively, and URL literals. */
function oracleReads(ts, oracles) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.join(ROOT, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    }
  );
  const options = parsed?.options ?? {};
  const edges = new Map();
  const inRepo = (abs) => {
    const rel = path.relative(ROOT, abs);
    return (
      !rel.startsWith("..") &&
      !path.isAbsolute(rel) &&
      !rel.split(path.sep).includes("node_modules")
    );
  };
  const depsOf = (rel) => {
    if (edges.has(rel)) return edges.get(rel);
    const abs = path.join(ROOT, rel);
    const out = new Set();
    edges.set(rel, out);
    if (!CODE_FILE.test(rel) || !fs.existsSync(abs)) return out;
    const text = fs.readFileSync(abs, "utf8");
    for (const spec of runtimeImports(ts, rel, text)) {
      const bare = spec.replace(/\?.*$/, "");
      let target = ts.resolveModuleName(bare, abs, options, ts.sys).resolvedModule
        ?.resolvedFileName;
      if (!target && bare.startsWith(".")) target = path.resolve(path.dirname(abs), bare);
      if (target && inRepo(target) && fs.existsSync(target) && fs.statSync(target).isFile())
        out.add(path.relative(ROOT, target).split(path.sep).join("/"));
    }
    for (const match of text.matchAll(
      /new URL\(\s*["'`]([^"'`$]+)["'`]\s*,\s*import\.meta\.url\s*\)/g
    )) {
      const target = path.resolve(path.dirname(abs), match[1]);
      if (inRepo(target) && fs.existsSync(target) && fs.statSync(target).isFile())
        out.add(path.relative(ROOT, target).split(path.sep).join("/"));
    }
    return out;
  };
  const reads = new Map();
  for (const oracle of oracles) {
    const seen = new Set([oracle]);
    const stack = [oracle];
    while (stack.length > 0)
      for (const next of depsOf(stack.pop()))
        if (!seen.has(next)) (seen.add(next), stack.push(next));
    reads.set(oracle, seen);
  }
  return reads;
}

/**
 * The planner child's arguments: the caller's, with --plan-json ahead of any `--`, since
 * everything after `--` goes to oracle-gaps (and a planner that misses it would plan again).
 */
export function plannerArgv(argv) {
  return ["--plan-json", ...argv];
}

export function parseCli(argv) {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const extra = split < 0 ? [] : argv.slice(split + 1);
  const args = { extra, dryRun: false, planJson: false };
  for (let i = 0; i < own.length; i += 1) {
    const key = own[i];
    if (key === "--dry-run") args.dryRun = true;
    else if (key === "--plan-json") args.planJson = true;
    else if (key === "--base" || key === "--sources" || key === "--oracles")
      args[key.slice(2)] = own[++i];
    else throw new Error(`unknown option ${key}`);
  }
  const planned = extra.find((arg) => PLANNED_OPTIONS.includes(arg.split("=")[0]));
  if (planned)
    throw new Error(
      `${planned.split("=")[0]} sets the scope this script plans; leave it out of ORACLE_GAPS_ARGS`
    );
  if (!args.base) throw new Error("--base <rev> is required");
  if (!args.sources) throw new Error("--sources <a.ts,b.ts> is required");
  return args;
}

function resolveNamed(names, oracles) {
  return names.map((name) => {
    const match = oracles.find(
      (o) => o === name || base(o) === name || base(o) === `${name}${ORACLE_SUFFIX}`
    );
    if (!match) throw new Error(`no oracle file is named ${name}`);
    return match;
  });
}

function gapCheck(args, sources, extra, oracles) {
  const argv = [
    "--package",
    ".",
    "--config",
    ORACLE_CONFIG,
    "--source",
    sources.join(","),
    "--seed",
    "1",
    "--contexts",
    CONTEXTS,
    ...args,
    ...extra,
  ];
  const env = { ...process.env, [ORACLE_FILES_ENV]: oracles.join(",") };
  const child = spawnSync(path.join(ROOT, "node_modules/.bin/oracle-gaps"), argv, {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  return child.status ?? 1;
}

/** The laws of `oracles`, once, as `make check-oracles` runs them: no gap check. */
function laws(oracles) {
  const env = { ...process.env, [ORACLE_FILES_ENV]: oracles.join(",") };
  const vitest = path.join(ROOT, "node_modules/.bin/vitest");
  const child = spawnSync(vitest, ["run", "--config", ORACLE_CONFIG], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  log(`laws ${child.status === 0 ? "pass" : "fail"}: ${oracles.map(base).join(", ")}`);
  return child.status ?? 1;
}

/** The plan for the diff since `commit`, as plain JSON. Loads oracle-gaps' analysis. */
async function computePlan(args, commit, sources, oracles, changedFiles) {
  const reasons = globalReasons(commit, changedFiles);
  if (reasons.length > 0 && !args.oracles) return { full: reasons };
  if (changedFiles.length === 0 && !args.oracles)
    return { rewritten: [], changedSources: [], lawsOnly: [], unownedOnChangedLines: 0, runs: [] };
  const { ts, mutants, ownersAt } = await ownership(sources, oracles);
  const { changedLines, deletionLines } = sourceChanges(commit, sources, changedFiles);
  const plan = planRuns({
    sources,
    oracles,
    mutants,
    changedFiles,
    changedLines,
    deletions: deletionLines.map(({ source, line, text }) => ({
      source,
      line,
      // The code on both sides of the deletion.
      owners: [
        ...new Set([
          ...ownersAt(source, positionOfLine(text, line)),
          ...ownersAt(source, positionOfLine(text, line + 1)),
        ]),
      ].sort(),
    })),
    reads: oracleReads(ts, oracles),
    globalReasons: [],
    named: resolveNamed(args.oracles ? args.oracles.split(",").filter(Boolean) : [], oracles),
  });
  return "full" in plan ? plan : { ...plan, rewritten: [...plan.rewritten], overridden: reasons };
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  const commit = git(["rev-parse", "--verify", `${args.base}^{commit}`]).trim();
  const sources = args.sources.split(",").filter(Boolean);
  const oracles = fs
    .readdirSync(path.join(ROOT, ORACLE_DIR))
    .filter((f) => f.endsWith(ORACLE_SUFFIX))
    .map((f) => `${ORACLE_DIR}/${f}`)
    .sort();
  const changedFiles = changedFilesSince(commit);
  if (args.planJson) {
    process.stdout.write(
      JSON.stringify(await computePlan(args, commit, sources, oracles, changedFiles))
    );
    return 0;
  }
  log(`base ${commit.slice(0, 12)} (${args.base}), ${changedFiles.length} changed files`);
  // The analysis keeps its TypeScript program and instrumented sources (about 600 MB for every
  // oracle) for the life of its process, so a child plans and exits before any gap check starts.
  const planner = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), ...plannerArgv(process.argv.slice(2))],
    {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
    }
  );
  if (planner.status !== 0) return planner.status ?? 2;
  const plan = JSON.parse(planner.stdout);

  if (plan.full) {
    // A full check takes hours, so it never starts on its own.
    for (const reason of plan.full) log(`full check needed: ${reason}`);
    log(
      "no scoped check can judge this change; run make test-oracles (hours) or name oracles with ORACLES=<name,...>"
    );
    return FULL_CHECK_NEEDED;
  }
  for (const reason of plan.overridden ?? [])
    log(`full check skipped for the named oracles: ${reason}`);
  for (const [oracle, why] of plan.rewritten) log(`rewritten ${base(oracle)}: ${why}`);
  for (const source of plan.changedSources) log(`changed lines in ${source}`);
  for (const [oracle, why] of plan.lawsOnly) log(`laws only ${base(oracle)}: ${why}`);
  if (plan.unownedOnChangedLines > 0)
    log(
      `${plan.unownedOnChangedLines} mutants on changed lines have no owner (oracle-gaps reports these as warnings in a full run)`
    );
  const steps = plan.runs.length + (plan.lawsOnly.length > 0 ? 1 : 0);
  if (steps === 0) {
    log("no oracle judges or reads this change: nothing to run");
    return 0;
  }
  plan.runs.forEach((run, i) =>
    log(
      `step ${i + 1} of ${steps}: gap check (${run.kind}) of ${run.mutants} mutants in ${run.sources.length} sources, oracles ${run.oracles.map(base).join(", ")}`
    )
  );
  if (plan.lawsOnly.length > 0)
    log(`step ${steps} of ${steps}: laws of ${plan.lawsOnly.map(([o]) => base(o)).join(", ")}`);
  if (args.dryRun) return 0;
  let status = 0;
  for (const run of plan.runs) {
    const scope =
      run.kind === "only"
        ? ["--only", run.ids.join(",")]
        : run.kind === "changed-lines"
          ? ["--diff-base", commit]
          : [];
    status = Math.max(status, gapCheck(scope, run.sources, args.extra, run.oracles));
  }
  if (plan.lawsOnly.length > 0) status = Math.max(status, laws(plan.lawsOnly.map(([o]) => o)));
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (status) => process.exit(status),
    (error) => {
      console.error(`oracle-affected: error: ${error.message}`);
      process.exit(2);
    }
  );
}
