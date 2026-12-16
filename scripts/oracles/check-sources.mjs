#!/usr/bin/env node
// Fails when an oracle's owns entry names a file that ORACLE_SOURCES leaves out.
//
// The gap check mutates only the files `make test-oracles` passes as --source (the Makefile's
// ORACLE_SOURCES), so an owns entry outside that list is never judged: no gap check would see a
// change to that file that no law notices. The owns lists are read as oracle-gaps reads them
// (oracle-gaps/owners.mjs readOwns, paths through oracle-gaps/args.mjs packagePath), so a path
// in a doc example or a test value is no entry.
//
// Usage: node scripts/oracles/check-sources.mjs --sources <a.ts,b.ts>

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadAnalysis } from "./affected.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GAPS = "node_modules/@tanstack/oracles/oracle-gaps";
// The oracle files: vitest.oracle.config.mts includes tests/oracles/**/*.oracle.ts.
const ORACLE_DIR = "tests/oracles";
const ORACLE_SUFFIX = ".oracle.ts";

/** oracle-gaps' owns reader and path rule. Internal API: fails loudly if it moves. */
export async function loadOwnsReader() {
  const owners = await import(pathToFileURL(path.join(ROOT, GAPS, "owners.mjs")).href);
  const args = await import(pathToFileURL(path.join(ROOT, GAPS, "args.mjs")).href);
  if (
    typeof owners.readOwns !== "function" ||
    typeof owners.splitEntry !== "function" ||
    typeof args.packagePath !== "function"
  )
    throw new Error(
      `@tanstack/oracles no longer exports readOwns and splitEntry from ${GAPS}/owners.mjs, or packagePath from ${GAPS}/args.mjs`
    );
  const { ts } = await loadAnalysis();
  return {
    ts,
    readOwns: owners.readOwns,
    splitEntry: owners.splitEntry,
    packagePath: args.packagePath,
  };
}

/** The oracle files under `root`, relative to it, sorted. */
export function oracleFiles(root) {
  return fs
    .readdirSync(path.join(root, ORACLE_DIR), { recursive: true })
    .map((file) => path.posix.join(ORACLE_DIR, String(file).split(path.sep).join("/")))
    .filter((file) => file.endsWith(ORACLE_SUFFIX))
    .sort();
}

/**
 * The owns lists of `files` (relative to `root`) against `sources`: each owned file that
 * `sources` leaves out, with the distinct entries that name it (`<oracle file>: <entry>`), and
 * each list oracle-gaps cannot read.
 */
export function ownsOutsideSources(reader, root, files, sources) {
  const { ts, readOwns, splitEntry, packagePath } = reader;
  const listed = new Set(sources.map((source) => packagePath(root, source)));
  const outside = new Map();
  const unreadable = [];
  for (const file of files) {
    const declared = readOwns(ts, file, fs.readFileSync(path.join(root, file), "utf8"));
    if (declared.problem) unreadable.push(`${file}: ${declared.problem}`);
    for (const entry of declared.entries) {
      const source = packagePath(root, splitEntry(entry)[0]);
      if (listed.has(source)) continue;
      if (!outside.has(source)) outside.set(source, new Set());
      outside.get(source).add(`${file}: ${entry}`);
    }
  }
  return {
    outside: [...outside].map(([source, entries]) => ({ source, entries: [...entries] })),
    unreadable,
  };
}

async function main() {
  const at = process.argv.indexOf("--sources");
  const sources = at < 0 ? [] : (process.argv[at + 1] ?? "").split(",").filter(Boolean);
  if (sources.length === 0) {
    console.error("check-oracle-sources: pass --sources <ORACLE_SOURCES>");
    return 2;
  }
  const { outside, unreadable } = ownsOutsideSources(
    await loadOwnsReader(),
    ROOT,
    oracleFiles(ROOT),
    sources
  );
  for (const problem of unreadable) console.error(`check-oracle-sources: ${problem}`);
  if (outside.length > 0)
    console.error(
      "check-oracle-sources: the gap check never mutates these owned files; add each to ORACLE_SOURCES in the Makefile:"
    );
  for (const { source, entries } of outside) {
    console.error(`  ${source}`);
    for (const entry of entries) console.error(`    ${entry}`);
  }
  return outside.length + unreadable.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((status) => process.exit(status));
}
