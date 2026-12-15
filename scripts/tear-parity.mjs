#!/usr/bin/env node
// Which mutants of an oracle gap report does a tear test catch? The gate of every move of a flow
// law from an oracle to a tear test: the law may go only once its tear test catches every mutant of
// its parity bar.
//
// Each mutant of the report is placed in the tree as it is now, applied to a scratch copy of the
// tree (never the working tree), and judged by `tear test <file> --runs N --seed S --json`. The gate
// decides whether a law may go, so every doubt counts against a catch:
//
// - caught: an invariant failed (`assert:<name>`), and its token replays --replays times each way:
//   the same failure on the mutated tree, and a pass on the unchanged tree. The row names the
//   invariant and the token.
// - missed: every trial passed.
// - ambiguous: sites fit the mutant (its function, operator, text and statement), but the evidence
//   does not settle one. gone: none fits. Neither is run: a guess would judge another mutant.
// - error: the mutant does not parse or build, tear itself fails (exit 2 or 3), the run passes
//   --timeout, a catch does not replay every time, or the failure is no invariant's: the host threw,
//   exited or hung (`error:act`, `error:open`, ...), which oracle-gaps files as `crashed`, a gap.
//   An error is never a catch.
//
// Positions in a report hold only for the tree it ran on (--commit), and a report from another
// commit is common (the positions of a #8709 report match 8 of 464 mutants on main). So a mutant is
// placed among oracle-gaps' own mutants of the source as it is now: at its own id and position, or
// by its key (function, operator, statement and rank among identical statements), as `--gaps-of`
// follows gaps across commits. Both trees must hold as many statements with that key, and
// `git diff <commit>` must put the report's line where the site is.
//
// Every scratch copy is the working tree's tracked and untracked files (git ls-files), so an
// uncommitted tear file is the one judged, with node_modules linked. Each job owns one copy and
// restores the mutated file after each mutant. One tear run takes about one CPU (history.tear.ts:
// 46 s of CPU in 62 s at 200 trials), so the default of 4 jobs leaves room on a host whose agents
// share one CPU quota, as `make test-oracles-affected`'s 4 workers do.
//
// The table goes to stdout, every row to the --out JSON file for later diffs. Exit 0 only when every
// mutant is caught, 1 when one is not, 2 when the run cannot judge (usage, an unreadable report, a
// tear file that fails on the unchanged tree).
//
// Usage: node scripts/tear-parity.mjs --report <results.json|results.jsonl> --commit <rev>
//          (--ids <id,...> | --outcome <outcome> [--source <file>] [--function <name>] [--by <prefix>])
//          [--runs 200] [--seed 1] [--replays 3] [--jobs 4] [--timeout <seconds>] [--out <file.json>]
//          <file.tear.ts>...

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORACLE_GAPS = path.join(ROOT, "node_modules/@tanstack/oracles/oracle-gaps");
const DEFAULTS = { runs: 200, seed: "1", jobs: 4, replays: 3 };
// A run longer than this many baselines is a hang (an infinite loop, a lock that never frees): a
// missed mutant runs the baseline's trials, and a catch stops at its first failing trial.
const TIMEOUT_BASELINES = 5;
const MIN_TIMEOUT_SECONDS = 300;
const USAGE = 2;

const log = (line) => console.log(`tear-parity: ${line}`);

/**
 * A mutant as oracle-gaps generates it, and as a gap report keeps it (`function` and `key` are
 * the report's; `sitesOf` adds them to a site, and `rank` to an optional-chain site).
 *
 * @typedef {{id: string, source: string, line: number, endLine: number, position: number,
 *   operator: string, original: string, replacement: string, anchor: string, function?: string,
 *   key?: string, rank?: number}} Site
 * @typedef {Site & {outcome?: string, by?: string[]}} ReportMutant
 * @typedef {import("typescript")} TypeScript
 */

/**
 * oracle-gaps' mutant generator, the names and keys it gives each mutant, and the TypeScript it
 * parses with. Internal API: fails loudly if it moves.
 *
 * @returns {Promise<{ts: TypeScript, sitesOf: (text: string, source: string) => Site[]}>}
 */
export async function loadInstrument() {
  const load = async (file) => import(pathToFileURL(path.join(ORACLE_GAPS, file)).href);
  const { cliTypeScript } = await load("analysis.mjs");
  const { instrument } = await load("schemata.mjs");
  const { functionsIn } = await load("owners.mjs");
  const { assignKeys } = await load("report.mjs");
  if ([cliTypeScript, instrument, functionsIn, assignKeys].some((f) => typeof f !== "function"))
    throw new Error(
      "@tanstack/oracles moved cliTypeScript, instrument, functionsIn or assignKeys (oracle-gaps/analysis.mjs, schemata.mjs, owners.mjs, report.mjs)"
    );
  const ts = cliTypeScript();
  return {
    ts,
    /**
     * Every mutant site oracle-gaps generates for `text`, the source `source` as it is now, with
     * the function and key a report gives it (analysis.mjs names the innermost unit that holds
     * the site). An optional-chain site sits at its whole access (`a?.b?.c` holds two, outer
     * first), so each carries its `rank` among the sites at its position.
     */
    sitesOf(text, source) {
      const file = path.join(ROOT, source);
      /** @type {Site[]} */
      const sites = instrument(ts, file, text, source).mutants;
      const units = functionsIn(ts, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
      const ranks = new Map();
      for (const site of sites) {
        let unit;
        for (const fn of units)
          if (
            fn.start <= site.position &&
            site.position < fn.end &&
            (!unit || fn.start > unit.start)
          )
            unit = fn;
        site.function = unit?.name ?? "<module>";
        if (site.operator !== "optional-chain") continue;
        site.rank = ranks.get(site.position) ?? 0;
        ranks.set(site.position, site.rank + 1);
      }
      assignKeys(sites);
      return sites;
    },
  };
}

/**
 * Where each line of a file moved, from `git diff -U0 <old> <new>`: a line outside every hunk
 * shifts by the lines added and removed above it, and a line inside a hunk may be any line of the
 * hunk's new side (none, when the hunk only deletes). Pure.
 *
 * @param {string} diff
 * @returns {(line: number) => {from: number, to: number}}
 */
export function lineMap(diff) {
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
    oldStart: Number(m[1]),
    oldCount: Number(m[2] ?? 1),
    newStart: Number(m[3]),
    newCount: Number(m[4] ?? 1),
  }));
  return (line) => {
    let shift = 0;
    for (const hunk of hunks) {
      // A hunk that only adds lines sits after its oldStart.
      const oldEnd = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart + hunk.oldCount - 1;
      if (line > oldEnd) shift += hunk.newCount - hunk.oldCount;
      else if (hunk.oldCount > 0 && line >= hunk.oldStart)
        return { from: hunk.newStart, to: hunk.newStart + hunk.newCount - 1 };
      else break;
    }
    return { from: line + shift, to: line + shift };
  };
}

/**
 * The `git diff` flags of a line map. `-w`: an anchor is a statement's tokens, so a statement that
 * was only reindented is the same statement, and a diff that saw whitespace would call it rewritten.
 */
export const DIFF_FLAGS = ["-U0", "-w", "--no-color", "--no-ext-diff"];

/** A key without its rank among identical statements (`~n`, oracle-gaps' report.mjs). */
const keyBase = (key) => key?.replace(/~\d+$/, "");

/**
 * Where a report's mutant sits in the source as it is now, among `sites` (oracle-gaps' mutants of
 * that source). `before` holds the same source's sites in the report's tree, and `mapLine` maps a
 * line of that tree to this one (lineMap). Pure.
 *
 * Found only on evidence, three pieces of it. Both trees hold as many statements with the
 * mutant's key (function, operator, statement, and rank among that function's identical
 * statements). The site is the report's own (same id, position and line) or holds the same key.
 * And `git diff` puts the report's line where the site is: an identical statement that moved past
 * its twin takes the twin's rank, and only the diff tells them apart. Anything else that fits is
 * ambiguous, and nothing that fits is gone.
 *
 * @param {ReportMutant} mutant
 * @param {Site[]} sites
 * @param {Site[]} before
 * @param {(line: number) => {from: number, to: number}} mapLine
 * @returns {{kind: "found", site: Site, how: "position" | "key"}
 *   | {kind: "ambiguous", lines: number[], reason: string} | {kind: "gone", reason: string}}
 */
export function locate(mutant, sites, before, mapLine) {
  if (!sites.some((site) => site.function === mutant.function))
    return { kind: "gone", reason: `its function ${mutant.function} is gone` };
  const fits = sites.filter(
    (site) =>
      site.function === mutant.function &&
      site.operator === mutant.operator &&
      site.original === mutant.original &&
      site.replacement === mutant.replacement &&
      site.anchor === mutant.anchor
  );
  if (fits.length === 0) return { kind: "gone", reason: "its statement changed" };
  const ambiguous = (reason) => ({ kind: "ambiguous", lines: fits.map((s) => s.line), reason });
  const base = keyBase(mutant.key);
  const count = (list) => list.filter((m) => keyBase(m.key) === base).length;
  if (count(sites) !== count(before))
    return ambiguous(
      `${count(before)} statements hold its key in the report's tree, ${count(sites)} now`
    );
  const unmoved = fits.find(
    (site) =>
      site.id === mutant.id && site.position === mutant.position && site.line === mutant.line
  );
  const keyed = fits.find((site) => site.key === mutant.key);
  const placed = unmoved
    ? { site: unmoved, how: /** @type {const} */ ("position") }
    : keyed && { site: keyed, how: /** @type {const} */ ("key") };
  if (!placed) return ambiguous("no site holds its key");
  const { from, to } = mapLine(mutant.line);
  if (placed.site.line < from || placed.site.line > to)
    return ambiguous(
      to < from
        ? `git diff deletes its line ${mutant.line}`
        : `git diff puts its line ${mutant.line} at ${from === to ? from : `${from}-${to}`}, not ${placed.site.line}`
    );
  return { kind: "found", ...placed };
}

/**
 * The source with `site`'s mutant applied, as oracle-gaps' mutation switch runs it
 * (oracle-gaps/schemata.mjs lists each operator's meaning).
 *
 * @param {TypeScript} ts
 * @param {string} text
 * @param {Site} site
 * @returns {string}
 */
export function applyMutant(ts, text, site) {
  if (site.operator === "optional-chain") return dropQuestionDot(ts, text, site);
  const end = site.position + site.original.length;
  if (text.slice(site.position, end) !== site.original)
    throw new Error(
      `${site.id}: the source does not hold ${JSON.stringify(site.original)} at ${site.position}`
    );
  const splice = (replacement, to = end, from = site.position) =>
    text.slice(0, from) + replacement + text.slice(to);
  switch (site.operator) {
    case "return-undefined":
      // The returned expression still runs; only its value is lost.
      return splice(`void (${site.original})`);
    case "if-true":
    case "if-false":
      // The switch forces the branch after the condition runs (`cond(...)` takes its value).
      return splice(`((${site.original}), ${site.replacement})`);
    case "field-drop": {
      // The property and the comma after it: `{ a: 1, b }` keeps `{ b }`.
      const next = ts.skipTrivia(text, end);
      return splice("", text[next] === "," ? next + 1 : end);
    }
    case "binary-swap":
      // A logical operator's swap keeps its own operands: `a || b || c` swapped at its second `||`
      // is `(a || b) && c`, and `??` cannot sit beside `&&` unparenthesized.
      if (LOGICAL.has(site.original)) return swapLogical(ts, text, site, splice);
      return splice(site.replacement);
    default:
      return splice(site.replacement);
  }
}

const LOGICAL = new Set(["&&", "||", "??"]);

/** The nodes that `test` accepts and that contain `position`, outermost first, with their file. */
function nodesAt(ts, text, site, test) {
  const file = ts.createSourceFile(site.source, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (node.pos > site.position || node.end <= site.position) return;
    if (test(node, file)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { file, found };
}

function swapLogical(ts, text, site, splice) {
  const { file, found } = nodesAt(
    ts,
    text,
    site,
    (node, f) => ts.isBinaryExpression(node) && node.operatorToken.getStart(f) === site.position
  );
  const [node] = found;
  if (!node) throw new Error(`${site.id}: no ${site.original} expression at ${site.position}`);
  const operand = (part) => `(${part.getText(file)})`;
  return splice(
    `(${operand(node.left)} ${site.replacement} ${operand(node.right)})`,
    node.end,
    node.getStart(file)
  );
}

/** `a?.b` reads `a.b`, and `a?.[k]` reads `a[k]`. */
function dropQuestionDot(ts, text, site) {
  const { found } = nodesAt(
    ts,
    text,
    site,
    (node, file) =>
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      node.questionDotToken !== undefined &&
      node.getStart(file) === site.position
  );
  const node = found[site.rank ?? 0];
  const token = node?.questionDotToken;
  if (!token) throw new Error(`${site.id}: no ?. access at ${site.position}`);
  // `o?. /* c */ [0]` is an element access too: the node says so, not the character after `?.`.
  const dot = ts.isElementAccessExpression(node) ? "" : ".";
  return text.slice(0, token.end - 2) + dot + text.slice(token.end);
}

/**
 * The first syntax error of `text` as the source `source`, if it has one.
 *
 * @param {TypeScript} ts
 * @param {string} text
 * @param {string} source
 * @returns {string | undefined}
 */
export function syntaxError(ts, text, source) {
  const file = ts.createSourceFile(source, text, ts.ScriptTarget.Latest, false);
  // parseDiagnostics is internal to TypeScript, and has held every syntax error since 1.x.
  /** @type {import("typescript").DiagnosticWithLocation[]} */
  const diagnostics = /** @type {any} */ (file).parseDiagnostics;
  const [first] = diagnostics;
  return first && ts.flattenDiagnosticMessageText(first.messageText, " ");
}

/**
 * What one `tear test --json` run says about a mutant. Pure.
 *
 * @param {{status: number | null, timedOut: boolean, stdout: string, stderr: string}} run
 * @returns {{kind: "caught", invariant: string, message: string, replay: string, test: string, trials: number}
 *   | {kind: "missed", trials: number} | {kind: "error", reason: string}}
 */
export function classify(run) {
  const firstLine = run.stderr.trim().split("\n")[0] ?? "";
  if (run.timedOut) return { kind: "error", reason: "timed out" };
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    return { kind: "error", reason: firstLine || `tear exited ${run.status} with no report` };
  }
  // One test prints its report; several print {tests: [{report}]}.
  const reports = Array.isArray(json?.tests) ? json.tests.map((t) => t?.report) : [json];
  const failed = reports.find((report) => report?.failure?.replayToken);
  if (run.status === 1 && failed) {
    const { failure } = failed;
    const identity = failure.origin?.operator ?? "";
    // Only a failed invariant is a catch. A host that throws, exits or hangs (`error:act`,
    // `error:open`, a step cut after 10 s) breaks no invariant: oracle-gaps files a failure that
    // carries no law's verdict as `crashed`, a gap. A throw the test promises against belongs in an
    // invariant.
    if (!identity.startsWith("assert:"))
      return {
        kind: "error",
        reason: `${identity || "a failure"} is no invariant: ${failure.kind?.message ?? ""}`.trim(),
      };
    return {
      kind: "caught",
      invariant: identity,
      message: failure.kind?.message ?? "",
      replay: failure.replayToken,
      test: failed.testId,
      trials: failed.runs,
    };
  }
  if (run.status === 0 && reports.every((report) => report?.verdict === "pass"))
    return { kind: "missed", trials: reports.reduce((sum, report) => sum + (report.runs ?? 0), 0) };
  return {
    kind: "error",
    reason: firstLine || `tear exited ${run.status}: ${json?.verdict ?? "no verdict"}`,
  };
}

function parseCli(argv) {
  const args = { ...DEFAULTS, tearFiles: [] };
  const value = (i, key) => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`${key} needs a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) {
      args.tearFiles.push(key);
      continue;
    }
    const given = value(i, key);
    i += 1;
    if (key === "--ids") args.ids = [...(args.ids ?? []), ...given.split(",").filter(Boolean)];
    else if (["--runs", "--jobs", "--timeout", "--replays"].includes(key)) {
      const number = Number(given);
      if (!Number.isInteger(number) || number < 1)
        throw new Error(`${key} takes a whole number above 0, not ${given}`);
      args[key.slice(2)] = number;
    } else if (
      [
        "--report",
        "--commit",
        "--outcome",
        "--source",
        "--function",
        "--by",
        "--seed",
        "--out",
      ].includes(key)
    )
      args[key === "--function" ? "fn" : key.slice(2)] = given;
    else throw new Error(`unknown option ${key}`);
  }
  if (!args.report) throw new Error("--report <results.json|results.jsonl> is required");
  if (!args.commit)
    throw new Error(
      "--commit <rev> is required: the commit the report ran on (HEAD for a report of this checkout's last commit)"
    );
  if (args.tearFiles.length === 0) throw new Error("name at least one tear file");
  if ((args.ids === undefined) === (args.outcome === undefined))
    throw new Error(
      "select mutants with --ids, or with --outcome (and --source, --function, --by)"
    );
  if (args.ids && (args.source || args.fn || args.by))
    throw new Error(
      "--source, --function and --by narrow --outcome; --ids names the mutants itself"
    );
  return args;
}

/** A gap report's mutants: results.json's `results`, or one per line of results.jsonl. */
function readReport(file) {
  const text = fs.readFileSync(file, "utf8");
  if (file.endsWith(".jsonl"))
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  const results = JSON.parse(text).results;
  if (!Array.isArray(results)) throw new Error(`${file} holds no results list`);
  return results;
}

/** The mutants the filter names, in report order. Pure. */
function selectMutants(mutants, args) {
  if (args.ids) {
    const wanted = new Set(args.ids);
    const selected = mutants.filter((m) => wanted.has(m.id));
    for (const m of selected) wanted.delete(m.id);
    if (wanted.size > 0) throw new Error(`the report has no mutant ${[...wanted].join(", ")}`);
    return selected;
  }
  return mutants.filter(
    (m) =>
      m.outcome === args.outcome &&
      (!args.source || m.source === args.source) &&
      (!args.fn || m.function === args.fn) &&
      (!args.by || (m.by ?? []).some((test) => test.startsWith(args.by)))
  );
}

/** A copy of the working tree's files with node_modules linked, owned by one job. */
function makeCopy(files, dir) {
  for (const file of files) {
    const from = path.join(ROOT, file);
    const to = path.join(dir, file);
    let stat;
    try {
      stat = fs.lstatSync(from);
    } catch {
      continue; // deleted in the working tree
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
}

/** One `tear test` in `dir`, killed with its hosts after `timeoutMs`. */
function runTear(dir, argv, timeoutMs, children) {
  const started = performance.now();
  const tear = path.join(dir, "node_modules/.bin/tear");
  return new Promise((resolve) => {
    // A session of its own (detached), so a timeout can kill tear and every host it starts.
    const child = spawn(tear, [...argv, "--json"], {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killSession(child);
    }, timeoutMs);
    const finish = (status) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ status, timedOut, stdout, stderr, seconds: (performance.now() - started) / 1000 });
    };
    child.on("error", (error) => {
      stderr += String(error);
      finish(null);
    });
    child.on("close", (status) => finish(status));
  });
}

/** Kills tear and its hosts: tear moves each host into a process group of its own, in its session. */
function killSession(child) {
  spawnSync("pkill", ["-KILL", "-s", String(child.pid)]);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

const trialsOf = (file, args) => [
  "test",
  file,
  "--runs",
  String(args.runs),
  "--seed",
  args.seed,
  "--jobs",
  "1",
];

/**
 * Judges one placed mutant in the copy `dir`, where `tear(argv)` runs `tear` (runTear): each tear
 * file in turn, until one catches it. A catch counts only when its token replays `replays` times
 * each way: the failure again on the mutated tree, the same identity each time, and a pass on the
 * unchanged tree (the failure is the mutant's). A test that fails at random in half its processes
 * passes all of that once in 2^(2 * replays + 1) mutants. The gate decides whether a law may go,
 * so a false catch costs coverage, and a false error only costs a look.
 *
 * @param {{dir: string, ts: TypeScript, site: Site, pristine: string, replays: number,
 *   tearFiles: string[], runs: number, seed: string,
 *   tear: (argv: string[]) => Promise<{status: number | null, timedOut: boolean, stdout: string,
 *     stderr: string, seconds: number}>}} job
 */
export async function judge(job) {
  let mutated;
  try {
    mutated = applyMutant(job.ts, job.pristine, job.site);
  } catch (error) {
    return { kind: "error", reason: `cannot apply: ${error.message}`, seconds: 0 };
  }
  const broken = syntaxError(job.ts, mutated, job.site.source);
  if (broken) return { kind: "error", reason: `does not parse: ${broken}`, seconds: 0 };
  const target = path.join(job.dir, job.site.source);
  let seconds = 0;
  const tear = async (argv) => {
    const run = await job.tear(argv);
    seconds += run.seconds;
    return classify(run);
  };
  const replay = (verdict) => [
    "test",
    verdict.file,
    "--test",
    verdict.test,
    "--replay",
    verdict.replay,
  ];
  /** The first of `job.replays` replays of `verdict` that `holds` rejects. */
  const firstBreak = async (verdict, holds) => {
    for (let i = 0; i < job.replays; i += 1) {
      const again = await tear(replay(verdict));
      if (!holds(again)) return again;
    }
    return undefined;
  };
  const what = (v) => v.invariant ?? v.reason ?? v.kind;
  let verdict;
  try {
    fs.writeFileSync(target, mutated);
    for (const file of job.tearFiles) {
      verdict = { ...(await tear(trialsOf(file, job))), file };
      if (verdict.kind !== "missed") break;
    }
    if (verdict.kind === "caught") {
      const again = await firstBreak(
        verdict,
        (v) => v.kind === "caught" && v.invariant === verdict.invariant
      );
      if (again)
        verdict = {
          kind: "error",
          reason: `its failure does not replay every time (${what(again)})`,
        };
    }
  } finally {
    fs.writeFileSync(target, job.pristine);
  }
  if (verdict.kind === "caught") {
    const unchanged = await firstBreak(verdict, (v) => v.kind === "missed");
    if (unchanged)
      verdict = {
        kind: "error",
        reason: `its replay fails without the mutant too (${what(unchanged)})`,
      };
  }
  return { ...verdict, seconds };
}

const shorten = (text, max) => {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The result table, one row per mutant in report order. */
function renderTable(rows) {
  const lines = rows.map((row) => {
    const where = row.at ? `${row.line}→${row.at.line}` : `${row.line}`;
    const what =
      row.result === "caught"
        ? `${row.invariant}  ${row.replay}`
        : row.result === "ambiguous"
          ? `lines ${row.lines.join(", ")}`
          : (row.reason ?? "");
    const seconds = row.seconds === undefined ? "" : `${row.seconds.toFixed(1)}s`;
    return [row.result, row.id, where, row.operator, shorten(row.original, 40), seconds, what];
  });
  const header = ["result", "mutant", "line", "operator", "original", "time", "invariant / reason"];
  const widths = header.map((h, c) => Math.max(h.length, ...lines.map((l) => l[c].length)));
  return [header, ...lines]
    .map((cells) =>
      cells
        .map((cell, c) => (c === cells.length - 1 ? cell : cell.padEnd(widths[c])))
        .join("  ")
        .trimEnd()
    )
    .join("\n");
}

/** Counts by result, and the time per judged mutant. */
function summarize(rows) {
  const counts = { caught: 0, missed: 0, ambiguous: 0, gone: 0, error: 0 };
  for (const row of rows) counts[row.result] += 1;
  const timed = (result) => rows.filter((r) => r.result === result && r.seconds !== undefined);
  const mean = (list) =>
    list.length === 0 ? null : list.reduce((sum, r) => sum + r.seconds, 0) / list.length;
  return {
    counts,
    meanSeconds: {
      caught: mean(timed("caught")),
      missed: mean(timed("missed")),
      error: mean(timed("error")),
    },
  };
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** A source as it is now, beside its sites in the tree of `commit` and the lines that moved since. */
function sourceAt(sitesOf, commit, source, text) {
  return {
    text,
    sites: sitesOf(text, source),
    before: sitesOf(git(["show", `${commit}:${source}`]), source),
    // The working tree, not HEAD: the copies hold the working tree's files.
    mapLine: lineMap(git(["diff", ...DIFF_FLAGS, commit, "--", source])),
  };
}

/** Whether `site` of the report's tree is the report's `mutant`: the check that --commit is that tree. */
const isReported = (site, mutant) =>
  site !== undefined &&
  ["position", "line", "operator", "original", "replacement", "anchor"].every(
    (field) => site[field] === mutant[field]
  ) &&
  (mutant.key === undefined || site.key === mutant.key);

async function run(args, children, scratch) {
  const report = path.resolve(args.report);
  const mutants = readReport(report);
  const selected = selectMutants(mutants, args);
  if (selected.length === 0) throw new Error("no mutant of the report fits the filter");
  for (const file of args.tearFiles)
    if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`no tear file ${file}`);
  const { ts, sitesOf } = await loadInstrument();

  const commit = git(["rev-parse", "--verify", `${args.commit}^{commit}`]).trim();
  /**
   * @type {Map<string, {text: string, sites: Site[], before: Site[],
   *   mapLine: (line: number) => {from: number, to: number}} | null>}
   */
  const sources = new Map();
  const rows = selected.map((m) => {
    if (!sources.has(m.source)) {
      const file = path.join(ROOT, m.source);
      const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      sources.set(m.source, text === null ? null : sourceAt(sitesOf, commit, m.source, text));
    }
    const source = sources.get(m.source);
    if (
      source &&
      !isReported(
        source.before.find((site) => site.id === m.id),
        m
      )
    )
      throw new Error(
        `${m.id} of the report is not the mutant of that id at ${args.commit}: --commit must name the commit the report ran on`
      );
    const location = source
      ? locate(m, source.sites, source.before, source.mapLine)
      : { kind: "gone", reason: "the source is gone" };
    const row = {
      id: m.id,
      key: m.key,
      source: m.source,
      line: m.line,
      operator: m.operator,
      original: m.original,
      replacement: m.replacement,
      reportOutcome: m.outcome,
      result: location.kind === "found" ? "pending" : location.kind,
    };
    if (location.kind === "found")
      row.at = { id: location.site.id, line: location.site.line, how: location.how };
    if (location.kind === "ambiguous")
      Object.assign(row, { lines: location.lines, reason: location.reason });
    if (location.kind === "gone") row.reason = location.reason;
    return { row, site: location.kind === "found" ? location.site : undefined };
  });
  const located = rows.filter((r) => r.site);
  log(
    `${selected.length} mutants from ${report}: ${located.length} placed, ` +
      `${rows.filter((r) => r.row.result === "ambiguous").length} ambiguous, ` +
      `${rows.filter((r) => r.row.result === "gone").length} gone`
  );

  const files = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter((file) => file && file !== "node_modules" && !file.startsWith("node_modules/"));
  const jobs = Math.min(args.jobs, located.length);
  const copies = [];
  for (let i = 0; i < jobs; i += 1) {
    const dir = path.join(scratch, `copy-${i}`);
    makeCopy(files, dir);
    copies.push(dir);
  }
  if (jobs > 0) log(`${jobs} scratch copies of ${files.length} files in ${scratch}`);

  // The baseline: every tear file passes on the unchanged copy, or no verdict means anything.
  let baseline = 0;
  for (const file of jobs > 0 ? args.tearFiles : []) {
    const result = await runTear(
      copies[0],
      trialsOf(file, args),
      (args.timeout ?? 3600) * 1000,
      children
    );
    const verdict = classify(result);
    if (verdict.kind !== "missed")
      throw new Error(
        `${file} does not pass on the unchanged tree (${verdict.kind}: ${verdict.invariant ?? verdict.reason}); fix it before judging mutants`
      );
    baseline = Math.max(baseline, result.seconds);
    log(`baseline ${file}: ${verdict.trials} trials pass in ${result.seconds.toFixed(1)}s`);
  }
  const timeoutSeconds =
    args.timeout ?? Math.max(MIN_TIMEOUT_SECONDS, Math.ceil(TIMEOUT_BASELINES * baseline));

  const queue = [...located];
  let done = 0;
  const started = performance.now();
  await Promise.all(
    copies.map(async (dir) => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { kind, ...verdict } = await judge({
          ...args,
          dir,
          ts,
          site: job.site,
          pristine: sources.get(job.site.source).text,
          tear: (argv) => runTear(dir, argv, timeoutSeconds * 1000, children),
        });
        Object.assign(job.row, verdict, { result: kind });
        done += 1;
        const detail = kind === "caught" ? verdict.invariant : (verdict.reason ?? "");
        log(
          `[${done}/${located.length}] ${kind} ${job.row.id} ${verdict.seconds.toFixed(1)}s ${detail}`.trimEnd()
        );
      }
    })
  );
  const wallSeconds = (performance.now() - started) / 1000;

  const table = rows.map((r) => r.row);
  console.log(renderTable(table));
  const summary = summarize(table);
  const out = path.resolve(
    args.out ??
      path.join(os.tmpdir(), `tear-parity-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  );
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(
    out,
    `${JSON.stringify(
      {
        report,
        tearFiles: args.tearFiles,
        runs: args.runs,
        seed: args.seed,
        replays: args.replays,
        commit,
        jobs,
        timeoutSeconds,
        head: git(["rev-parse", "HEAD"]).trim(),
        uncommitted: git(["status", "--porcelain"]).trim().split("\n").filter(Boolean).length,
        baselineSeconds: baseline,
        wallSeconds,
        ...summary,
        mutants: table,
      },
      null,
      2
    )}\n`
  );
  const { counts, meanSeconds } = summary;
  const per = (s) => (s === null ? "-" : `${s.toFixed(1)}s`);
  log(
    `${table.length} mutants: ${counts.caught} caught, ${counts.missed} missed, ${counts.ambiguous} ambiguous, ` +
      `${counts.gone} gone, ${counts.error} error; mean per mutant ${per(meanSeconds.caught)} caught, ` +
      `${per(meanSeconds.missed)} missed; ${wallSeconds.toFixed(0)}s wall on ${jobs} jobs`
  );
  log(`rows in ${out}`);
  return counts.caught === table.length ? 0 : 1;
}

async function main() {
  const children = new Set();
  let scratch;
  const cleanup = () => {
    for (const child of children) killSession(child);
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  };
  for (const [signal, status] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])
    process.on(signal, () => {
      cleanup();
      process.exit(status);
    });
  let status = USAGE;
  try {
    const args = parseCli(process.argv.slice(2));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tear-parity-"));
    status = await run(args, children, scratch);
  } catch (error) {
    console.error(`tear-parity: error: ${error.message}`);
  } finally {
    cleanup();
  }
  console.log(`tear-parity: done ${status}`);
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((status) => process.exit(status));
}
