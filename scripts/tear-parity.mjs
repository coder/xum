#!/usr/bin/env node
// Which mutants of an oracle gap report does a tear test catch? The gate of every move of a flow
// law from an oracle to a tear test: the law may go only once its tear test catches every mutant of
// its parity bar.
//
// Each selected mutant is applied to a scratch copy of the tree (never the working tree), and
// judged by `tear test <file> --runs N --seed S --json`. The gate decides whether a law may go, so
// every doubt counts against a catch:
//
// - caught: an invariant failed (`assert:<name>`, any of the test's invariants), and its token
//   replays --replays times each way, in turns: on the mutated tree as `--replay --twice`, the same
//   failure and two identical traces each time, then a pass on the unchanged tree. The turns make a
//   bad stretch of the host (load, a lock, a full disk) fail an unchanged replay too. The row names
//   the invariant and the token.
// - missed: every trial passed.
// - error: the mutant does not parse or build, tear itself fails (exit 2 or 3), the run passes
//   --timeout, a catch does not replay the same every time, or the failure is no invariant's: the
//   host threw, exited or hung (`error:act`, `error:open`, ...), which oracle-gaps files as
//   `crashed`, a gap. An error is never a catch.
//
// The report must come from the tree under test. --commit names the commit it ran on: every row of
// the report must be the mutant of its id there, and each selected mutant's source must be byte
// for byte the same there and in the tree under test. Otherwise the run stops (exit 2) and asks for
// a fresh report. A mutant runs at its recorded position, where its original text must sit. The
// tool never places a mutant on another tree: every placement rule tried (by key, by twin count,
// by `git diff`) had a refactor that put a mutant on the wrong statement, and so a false catch.
// The approved migration plan measures each bar on a fresh scoped report of the migration branch.
// Other files may differ (a module the source imports): the run warns and counts them in --out,
// since a law may kill mutants on this tree that the report's bar lacks.
//
// Every scratch copy is the working tree's tracked and untracked files (git ls-files), so an
// uncommitted tear file is the one judged, with node_modules linked. Each job owns one copy and
// restores the mutated file after each mutant. One tear run takes about one CPU (history.tear.ts:
// 46 s of CPU in 62 s at 200 trials), so the default of 4 jobs leaves room on a host whose agents
// share one CPU quota, as `make test-oracles-affected`'s 4 workers do.
//
// The table goes to stdout, every row to the --out JSON file for later diffs. Exit 0 only when every
// mutant is caught, 1 when one is not, 2 when the run cannot judge (usage, an unreadable report, a
// report of another tree, a tear file that fails on the unchanged tree in either baseline run).
//
// Usage: node scripts/tear-parity.mjs --report <results.json|results.jsonl> --commit <rev>
//          (--ids <id,...> | --outcome <outcome> [--source <file>] [--function <name>] [--by <prefix>])
//          [--runs 200] [--seed 1] [--replays 5] [--jobs 4] [--timeout <seconds>] [--out <file.json>]
//          <file.tear.ts>...

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORACLE_GAPS = path.join(ROOT, "node_modules/@tanstack/oracles/oracle-gaps");
const DEFAULTS = { runs: 200, seed: "1", jobs: 4, replays: 5 };
// Baseline runs before any mutant: a test that fails on the unchanged tree, even once, stops the run.
const BASELINES = 2;
// A run longer than this many baselines is a hang (an infinite loop, a lock that never frees): a
// missed mutant runs the baseline's trials, and a catch stops at its first failing trial.
const TIMEOUT_BASELINES = 5;
const MIN_TIMEOUT_SECONDS = 300;
const USAGE = 2;

const log = (line) => console.log(`tear-parity: ${line}`);

/**
 * A mutant as oracle-gaps generates it, and as a gap report keeps it (`sitesOf` adds `rank` to an
 * optional-chain site).
 *
 * @typedef {{id: string, source: string, line: number, endLine: number, position: number,
 *   operator: string, original: string, replacement: string, anchor: string, function?: string,
 *   key?: string, rank?: number}} Site
 * @typedef {Site & {outcome?: string, by?: string[]}} ReportMutant
 * @typedef {import("typescript")} TypeScript
 */

/**
 * oracle-gaps' mutant generator and the TypeScript it parses with. Internal API: fails loudly if
 * it moves.
 *
 * @returns {Promise<{ts: TypeScript, sitesOf: (text: string, source: string) => Site[]}>}
 */
export async function loadInstrument() {
  const load = async (file) => import(pathToFileURL(path.join(ORACLE_GAPS, file)).href);
  const { cliTypeScript } = await load("analysis.mjs");
  const { instrument } = await load("schemata.mjs");
  if ([cliTypeScript, instrument].some((f) => typeof f !== "function"))
    throw new Error(
      "@tanstack/oracles moved cliTypeScript or instrument (oracle-gaps/analysis.mjs, schemata.mjs)"
    );
  const ts = cliTypeScript();
  return {
    ts,
    /**
     * Every mutant site oracle-gaps generates for `text`, the source `source`. An optional-chain
     * site sits at its whole access (`a?.b?.c` holds two, outer first), so each carries its
     * `rank` among the sites at its position.
     */
    sitesOf(text, source) {
      /** @type {Site[]} */
      const sites = instrument(ts, path.join(ROOT, source), text, source).mutants;
      const ranks = new Map();
      for (const site of sites.filter((s) => s.operator === "optional-chain")) {
        site.rank = ranks.get(site.position) ?? 0;
        ranks.set(site.position, site.rank + 1);
      }
      return sites;
    },
  };
}

/** The fields that name a mutant's site: a report row and oracle-gaps' site agree on all of them. */
const SITE_FIELDS = ["position", "line", "operator", "original", "replacement", "anchor"];

/**
 * The site of each selected mutant, after two checks that stop the run (they throw). Every row of
 * the report is the mutant of its id in the tree of --commit: the report ran on that commit. And
 * each selected mutant's source is byte for byte the same in the tree under test: a mutant is
 * judged only where the report found it, never placed on another tree. Each refactor shape that a
 * cross-tree placement survives (a moved twin, a moved guard) opens the next one that it does not,
 * and a gate that decides whether a law may go must not guess. Pure: `atCommit(source)` and
 * `now(source)` give the source's bytes at --commit and in the tree under test (undefined when
 * there is none).
 *
 * @param {ReportMutant[]} rows
 * @param {ReportMutant[]} selected
 * @param {(text: string, source: string) => Site[]} sitesOf
 * @param {(source: string) => Buffer | undefined} atCommit
 * @param {(source: string) => Buffer | undefined} now
 * @returns {Site[]}
 */
export function placeMutants(rows, selected, sitesOf, atCommit, now) {
  /** @type {Map<string, Map<string, Site>>} */
  const sitesBySource = new Map();
  for (const source of new Set(rows.map((row) => row.source))) {
    const bytes = atCommit(source);
    if (bytes === undefined) throw new Error(`${source} of the report is not in --commit`);
    const sites = sitesOf(bytes.toString("utf8"), source);
    sitesBySource.set(source, new Map(sites.map((site) => [site.id, site])));
  }
  for (const row of rows) {
    const site = sitesBySource.get(row.source)?.get(row.id);
    const differs = SITE_FIELDS.find((field) => site?.[field] !== row[field]);
    if (differs)
      throw new Error(
        `${row.id} is not the report's mutant at --commit (its ${differs} differs): name the commit the report ran on`
      );
  }
  for (const source of new Set(selected.map((row) => row.source))) {
    const bytes = now(source);
    if (!bytes?.equals(/** @type {Buffer} */ (atCommit(source))))
      throw new Error(
        `${source} differs between --commit and the tree under test: make a fresh report of this tree, and name its commit`
      );
  }
  return selected.map((row) => /** @type {Site} */ (sitesBySource.get(row.source)?.get(row.id)));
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
 * @returns {{kind: "caught", invariant: string, message: string, replay: string, test: string,
 *     trials: number, identical?: boolean}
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
      // A `--replay --twice` run: whether its two replays matched exchange for exchange.
      ...(typeof failed.identical === "boolean" && { identical: failed.identical }),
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
 * Judges one mutant in the copy `dir`, where `tear(argv)` runs `tear` (runTear): each tear file in
 * turn, until one catches it. A catch counts only when its token replays `replays` times each way,
 * in turns: on the mutated tree as `--replay --twice`, each time the same invariant, the same
 * message and two identical traces, then on the unchanged tree a pass (the failure is the
 * mutant's). It stops at the first replay that breaks, an error: a nondeterministic catch, or a
 * failure without the mutant.
 *
 * What the replays rule out, for a failure that is not the mutant's:
 * - one drawn anew in each tear process: each replay halves its chance of passing, to
 *   2^-(2 * replays + 1) for one that fails in half the processes;
 * - a condition that lasts longer than one replay pair (load, a held lock, a full disk): the
 *   turns put an unchanged replay between every two mutated runs, and it fails there too.
 * What is left is a condition that fails each mutated run and passes each unchanged replay, in
 * step with the turns, 2 * replays times in a row. The gate decides whether a law may go, so a
 * false catch costs coverage, and a false error only costs a look.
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
  const replay = (verdict, ...more) => [
    "test",
    verdict.file,
    "--test",
    verdict.test,
    "--replay",
    verdict.replay,
    ...more,
  ];
  const what = (v) =>
    v.kind === "caught"
      ? `${v.invariant}${v.identical === false ? ", traces differ" : ""}`
      : (v.reason ?? v.kind);
  /**
   * The catch, or the error of the first of its replays, in turns, that breaks.
   *
   * @template {Extract<ReturnType<typeof classify>, {kind: "caught"}> & {file: string}} C
   * @param {C} caught
   * @returns {Promise<C | {kind: "error", reason: string}>}
   */
  const replayInTurns = async (caught) => {
    for (let i = 0; i < job.replays; i += 1) {
      fs.writeFileSync(target, mutated);
      const again = await tear(replay(caught, "--twice"));
      const same =
        again.kind === "caught" &&
        again.invariant === caught.invariant &&
        again.message === caught.message &&
        again.identical === true;
      if (!same) return { kind: "error", reason: `nondeterministic catch (${what(again)})` };
      fs.writeFileSync(target, job.pristine);
      const unchanged = await tear(replay(caught));
      if (unchanged.kind !== "missed")
        return {
          kind: "error",
          reason: `its replay fails without the mutant too (${what(unchanged)})`,
        };
    }
    return caught;
  };
  let verdict;
  try {
    fs.writeFileSync(target, mutated);
    for (const file of job.tearFiles) {
      verdict = { ...(await tear(trialsOf(file, job))), file };
      if (verdict.kind !== "missed") break;
    }
    if (verdict.kind === "caught") verdict = await replayInTurns(verdict);
  } finally {
    fs.writeFileSync(target, job.pristine);
  }
  return { ...verdict, seconds };
}

/**
 * Runs each tear file `times` times on the unchanged copy, as `tear(argv)` (runTear) runs it, and
 * stops the run (throws) when any run does not pass: on a test that fails without a mutant, no
 * verdict means anything. Returns the longest run, in seconds.
 *
 * @param {{tearFiles: string[], runs: number, seed: string, times: number,
 *   tear: (argv: string[]) => Promise<{status: number | null, timedOut: boolean, stdout: string,
 *     stderr: string, seconds: number}>}} job
 */
export async function checkBaseline(job) {
  let longest = 0;
  for (const file of job.tearFiles)
    for (let i = 1; i <= job.times; i += 1) {
      const run = await job.tear(trialsOf(file, job));
      const verdict = classify(run);
      if (verdict.kind !== "missed")
        throw new Error(
          `${file} does not pass on the unchanged tree, run ${i} of ${job.times} (${verdict.kind}: ${verdict.invariant ?? verdict.reason}); fix it before judging mutants`
        );
      longest = Math.max(longest, run.seconds);
      log(
        `baseline ${file} ${i}/${job.times}: ${verdict.trials} trials pass in ${run.seconds.toFixed(1)}s`
      );
    }
  return longest;
}

const shorten = (text, max) => {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The result table, one row per mutant in report order. */
function renderTable(rows) {
  const lines = rows.map((row) => {
    const what = row.result === "caught" ? `${row.invariant}  ${row.replay}` : (row.reason ?? "");
    const seconds = row.seconds === undefined ? "" : `${row.seconds.toFixed(1)}s`;
    return [
      row.result,
      row.id,
      `${row.line}`,
      row.operator,
      shorten(row.original, 40),
      seconds,
      what,
    ];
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
  const counts = { caught: 0, missed: 0, error: 0 };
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

/**
 * The files where the tree under test (in `cwd`) differs from `commit`, but for `tearFiles`:
 * tracked files changed since, committed or not, and untracked ones. Each mutated source is the same
 * at both, so no change here can make a false catch; a changed module it imports can make the bar
 * stale, though: a law may kill a mutant on this tree that it did not kill at `commit`, and the
 * report's bar lacks it. A changed tear file cannot, since no law reads one.
 *
 * @param {string} commit @param {string[]} tearFiles @param {string} [cwd]
 */
export function changedSince(commit, tearFiles, cwd = ROOT) {
  const list = (args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  const changed = new Set([
    ...list(["diff", "-z", "--name-only", "--no-renames", commit, "--"]),
    ...list(["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  for (const file of tearFiles) changed.delete(path.relative(cwd, path.resolve(cwd, file)));
  return [...changed].sort();
}

/** A file's bytes at `commit`, or undefined when the commit has none. */
function showAt(commit, source) {
  try {
    return execFileSync("git", ["show", `${commit}:${source}`], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
}

/** A file's bytes in the tree under test, or undefined when it has none. */
const readNow = (source) => {
  const file = path.join(ROOT, source);
  return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
};

async function run(args, children, scratch) {
  const report = path.resolve(args.report);
  const mutants = readReport(report);
  const selected = selectMutants(mutants, args);
  if (selected.length === 0) throw new Error("no mutant of the report fits the filter");
  for (const file of args.tearFiles)
    if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`no tear file ${file}`);
  const { ts, sitesOf } = await loadInstrument();

  const commit = git(["rev-parse", "--verify", `${args.commit}^{commit}`]).trim();
  const sites = placeMutants(
    mutants,
    selected,
    sitesOf,
    (source) => showAt(commit, source),
    readNow
  );
  const rows = selected.map((m, i) => ({
    site: sites[i],
    row: {
      id: m.id,
      key: m.key,
      source: m.source,
      line: m.line,
      operator: m.operator,
      original: m.original,
      replacement: m.replacement,
      reportOutcome: m.outcome,
      result: "pending",
    },
  }));
  /** @type {Map<string, string>} */
  const texts = new Map(
    [...new Set(selected.map((m) => m.source))].map((source) => [source, String(readNow(source))])
  );
  log(
    `${selected.length} mutants from ${report}; its ${mutants.length} rows are the mutants of ${commit.slice(0, 11)}, and the tree under test holds their sources unchanged`
  );
  const changed = changedSince(commit, args.tearFiles);
  if (changed.length > 0)
    log(
      `warning: the tree under test differs from ${commit.slice(0, 11)} in ${changed.length} files besides the tear files (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", ..." : ""}): a law may kill mutants here that the report's bar lacks; a fresh report of this tree has them`
    );

  const files = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter((file) => file && file !== "node_modules" && !file.startsWith("node_modules/"));
  const jobs = Math.min(args.jobs, rows.length);
  const copies = [];
  for (let i = 0; i < jobs; i += 1) {
    const dir = path.join(scratch, `copy-${i}`);
    makeCopy(files, dir);
    copies.push(dir);
  }
  if (jobs > 0) log(`${jobs} scratch copies of ${files.length} files in ${scratch}`);

  const baseline = await checkBaseline({
    ...args,
    times: BASELINES,
    tear: (argv) => runTear(copies[0], argv, (args.timeout ?? 3600) * 1000, children),
  });
  const timeoutSeconds =
    args.timeout ?? Math.max(MIN_TIMEOUT_SECONDS, Math.ceil(TIMEOUT_BASELINES * baseline));

  const queue = [...rows];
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
          pristine: /** @type {string} */ (texts.get(job.site.source)),
          tear: (argv) => runTear(dir, argv, timeoutSeconds * 1000, children),
        });
        Object.assign(job.row, verdict, { result: kind });
        done += 1;
        const detail = kind === "caught" ? verdict.invariant : (verdict.reason ?? "");
        log(
          `[${done}/${rows.length}] ${kind} ${job.row.id} ${verdict.seconds.toFixed(1)}s ${detail}`.trimEnd()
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
        changedSinceCommit: { files: changed.length, paths: changed },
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
    `${table.length} mutants: ${counts.caught} caught, ${counts.missed} missed, ` +
      `${counts.error} error; mean per mutant ${per(meanSeconds.caught)} caught, ` +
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
