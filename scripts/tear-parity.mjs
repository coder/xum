#!/usr/bin/env node
// Which mutants of an oracle gap report does a tear test catch? The gate of every move of a flow
// law from an oracle to a tear test: the law may go only once its tear test catches every mutant of
// its parity bar.
//
// Each mutant of the report is placed in the tree as it is now, applied to a scratch copy of the
// tree (never the working tree), and judged by `tear test <file> --runs N --seed S --json`:
//
// - caught: a trial failed, its token replays that failure on the mutated tree, and the same replay
//   passes on the unchanged tree, so the failure is the mutant's. The row names the failure's
//   identity (`assert:<invariant>`, or `error:act` when the app threw) and the token.
// - missed: every trial passed.
// - ambiguous: sites fit the mutant (its function, operator, text and statement), but no evidence
//   picks one. gone: none fits. Neither is run: a guess would judge another mutant.
// - error: the mutant does not parse or build, tear itself fails (exit 2 or 3), a host step hangs
//   (tear cuts it after 10 s; oracle-gaps counts a timeout as no kill), the run passes --timeout, or
//   a catch's replay does not hold. An error is never a catch.
//
// Positions in a report hold only for the tree it ran on, and a report from another commit is
// common (the positions of a #8709 report match 8 of 464 mutants on main). So a mutant is placed
// among oracle-gaps' own mutants of the source as it is now: at its own id and position, or by its
// key (function, operator, statement and rank among identical statements), as `--gaps-of` follows
// gaps across commits, while the report and the tree hold as many statements with that key.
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
// Usage: node scripts/tear-parity.mjs --report <results.json|results.jsonl>
//          (--ids <id,...> | --outcome <outcome> [--source <file>] [--function <name>] [--by <prefix>])
//          [--runs 200] [--seed 1] [--jobs 4] [--timeout <seconds>] [--out <file.json>] <file.tear.ts>...

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORACLE_GAPS = path.join(ROOT, "node_modules/@tanstack/oracles/oracle-gaps");
const DEFAULTS = { runs: 200, seed: "1", jobs: 4 };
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

/** A key without its rank among identical statements (`~n`, oracle-gaps' report.mjs). */
const keyBase = (key) => key?.replace(/~\d+$/, "");

/**
 * Where a report's mutant sits in the source as it is now, among `sites` (oracle-gaps' mutants of
 * that source). `reported` is every mutant of the report in that source. Pure.
 *
 * Found only on evidence, and only while the report and the tree hold as many statements with the
 * mutant's key (function, operator, statement, and rank among that function's identical
 * statements): the same site at the same position under the same id (the report's own tree), or
 * the same key. Anything else that fits is ambiguous, and nothing that fits is gone:
 * an identical statement in another function, or one inserted or removed beside it, is another
 * mutant.
 *
 * @param {ReportMutant} mutant
 * @param {Site[]} sites
 * @param {ReportMutant[]} reported
 * @returns {{kind: "found", site: Site, how: "position" | "key"}
 *   | {kind: "ambiguous", lines: number[]} | {kind: "gone", reason: string}}
 */
export function locate(mutant, sites, reported) {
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
  const ambiguous = { kind: "ambiguous", lines: fits.map((site) => site.line) };
  // A twin removed or added beside the statement moves which one an id, a position or a rank
  // names: the twin after a removed one takes its id, position and line.
  const base = keyBase(mutant.key);
  const count = (list) => list.filter((m) => keyBase(m.key) === base).length;
  if (count(sites) !== count(reported)) return ambiguous;
  const unmoved = fits.find(
    (site) =>
      site.id === mutant.id && site.position === mutant.position && site.line === mutant.line
  );
  if (unmoved) return { kind: "found", site: unmoved, how: "position" };
  const keyed = fits.find((site) => site.key === mutant.key);
  if (keyed) return { kind: "found", site: keyed, how: "key" };
  return ambiguous;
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
    // tear cuts a host step after 10 s: a hang (a mutant's endless loop, or a starved host), which
    // oracle-gaps counts as a timeout, never a kill.
    if (failure.kind?.kind === "error" && /host timed out/.test(failure.kind.message ?? ""))
      return { kind: "error", reason: failure.kind.message };
    return {
      kind: "caught",
      invariant: failure.origin?.operator ?? failure.kind?.kind,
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
    else if (key === "--runs" || key === "--jobs" || key === "--timeout") {
      const number = Number(given);
      if (!Number.isInteger(number) || number < 1)
        throw new Error(`${key} takes a whole number above 0, not ${given}`);
      args[key.slice(2)] = number;
    } else if (
      ["--report", "--outcome", "--source", "--function", "--by", "--seed", "--out"].includes(key)
    )
      args[key === "--function" ? "fn" : key.slice(2)] = given;
    else throw new Error(`unknown option ${key}`);
  }
  if (!args.report) throw new Error("--report <results.json|results.jsonl> is required");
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
 * Judges one placed mutant in the copy `dir`: each tear file in turn, until one catches it. A
 * catch counts only when its token replays: the failure again on the mutated tree (a failure that
 * comes and goes, such as a leaked handle's garbage collection, would not gate CI), and a pass on
 * the unchanged tree (the failure is the mutant's).
 */
async function judge(dir, ts, site, pristine, args, timeoutMs, children) {
  let mutated;
  try {
    mutated = applyMutant(ts, pristine, site);
  } catch (error) {
    return { kind: "error", reason: `cannot apply: ${error.message}`, seconds: 0 };
  }
  const broken = syntaxError(ts, mutated, site.source);
  if (broken) return { kind: "error", reason: `does not parse: ${broken}`, seconds: 0 };
  const target = path.join(dir, site.source);
  let seconds = 0;
  const tear = async (argv) => {
    const run = await runTear(dir, argv, timeoutMs, children);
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
  let verdict;
  try {
    fs.writeFileSync(target, mutated);
    for (const file of args.tearFiles) {
      verdict = { ...(await tear(trialsOf(file, args))), file };
      if (verdict.kind !== "missed") break;
    }
    if (verdict.kind === "caught" && (await tear(replay(verdict))).kind !== "caught")
      verdict = { kind: "error", reason: `its failure does not replay (${verdict.invariant})` };
  } finally {
    fs.writeFileSync(target, pristine);
  }
  if (verdict.kind === "caught") {
    const unchanged = await tear(replay(verdict));
    if (unchanged.kind !== "missed")
      verdict = {
        kind: "error",
        reason: `its replay fails without the mutant too (${unchanged.invariant ?? unchanged.reason})`,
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
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
}

async function run(args, children, scratch) {
  const report = path.resolve(args.report);
  const mutants = readReport(report);
  const selected = selectMutants(mutants, args);
  if (selected.length === 0) throw new Error("no mutant of the report fits the filter");
  for (const file of args.tearFiles)
    if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`no tear file ${file}`);
  const { ts, sitesOf } = await loadInstrument();

  /** @type {Map<string, {text: string, sites: Site[], reported: ReportMutant[]} | null>} */
  const sources = new Map();
  const rows = selected.map((m) => {
    if (!sources.has(m.source)) {
      const file = path.join(ROOT, m.source);
      const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      const reported = mutants.filter((each) => each.source === m.source);
      sources.set(
        m.source,
        text === null ? null : { text, sites: sitesOf(text, m.source), reported }
      );
    }
    const source = sources.get(m.source);
    const location = source
      ? locate(m, source.sites, source.reported)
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
    if (location.kind === "ambiguous") row.lines = location.lines;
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
        const { kind, ...verdict } = await judge(
          dir,
          ts,
          job.site,
          sources.get(job.site.source).text,
          args,
          timeoutSeconds * 1000,
          children
        );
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
