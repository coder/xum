#!/usr/bin/env bun
/**
 * Rewrites scripts/test-unit-timings.tsv, the seconds per test file that
 * scripts/test-unit-ci.sh balances the Test / Unit shards with, from the job logs of one CI run.
 * Usage: bun scripts/update-test-unit-timings.ts [run id]   (needs an authenticated gh)
 * Without a run id it reads the latest green merge-queue run that ran the unit shards.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const TIMINGS_PATH = "scripts/test-unit-timings.tsv";
// The slowest files carry most of the time. A limit of 1 s, with three times the rows, made
// the slowest shard 11 s faster on five CI runs.
const MIN_LISTED_SECONDS = 5;
const HEADER = `# Seconds each slow Test / Unit file took in CI. scripts/test-unit-ci.sh balances its shards
# with them; a file not listed goes to a shard by its path. Do not edit: when the shards drift
# apart, run \`make update-test-unit-timings\`.`;

/**
 * Seconds per test file in one Test / Unit job log. Bun prints `<file>:` when a file starts and
 * `Ran N tests across M files.` when its process ends, and the runner stamps every line. A file
 * can run twice in a job (a crash retry, or a later step that reruns it): its longest run counts.
 */
export function fileSecondsFromJobLog(log: string): Map<string, number> {
  const seconds = new Map<string, number>();
  let running: { file: string; startedMs: number } | undefined;
  for (const line of log.split("\n")) {
    const match =
      /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})\d*Z (?:##\[group\](\S+\.test\.tsx?):\r?$|Ran \d+ tests? across \d+ files?\.)/.exec(
        line
      );
    if (!match) continue;
    const atMs = Date.parse(`${match[1]}Z`);
    if (running) {
      const took = (atMs - running.startedMs) / 1000;
      seconds.set(running.file, Math.max(took, seconds.get(running.file) ?? 0));
    }
    running = match[2] ? { file: match[2], startedMs: atMs } : undefined;
  }
  return seconds;
}

/** One row per lane file that took MIN_LISTED_SECONDS or more. */
export function formatTimings(seconds: Map<string, number>, laneFiles: string[]): string {
  const rows = laneFiles
    .toSorted()
    .filter((file) => (seconds.get(file) ?? 0) >= MIN_LISTED_SECONDS)
    .map((file) => `${Math.round(seconds.get(file) ?? 0)}\t${file}`);
  if (rows.length === 0) throw new Error("the run has no lane file that slow");
  return [HEADER, ...rows, ""].join("\n");
}

if (import.meta.main) {
  const run = (cmd: string, ...args: string[]) =>
    execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30 })
      .split("\n")
      .filter(Boolean);
  const unitJobs = (runId: string) =>
    run(
      "gh",
      "api",
      "--paginate",
      `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`,
      "--jq",
      '.jobs[] | select(.conclusion == "success" and (.name | startswith("Test / Unit ("))) | .id'
    );
  // A merge-queue run tests the commit that lands on main, but one for a docs-only change
  // skips the unit shards.
  const candidates = process.argv[2]
    ? [process.argv[2]]
    : run(
        "gh",
        "run",
        "list",
        ...["--workflow", "pr.yml", "--event", "merge_group", "--status", "success"],
        ...["--limit", "20", "--json", "databaseId", "--jq", ".[].databaseId"]
      );
  const runId = candidates.find((id) => unitJobs(id).length > 0);
  if (!runId) throw new Error("no run with green Test / Unit jobs; pass a run id");

  const seconds = new Map<string, number>();
  for (const job of unitJobs(runId)) {
    const log = run("gh", "run", "view", runId, "--job", job, "--log").join("\n");
    for (const [file, took] of fileSecondsFromJobLog(log)) {
      seconds.set(file, Math.max(took, seconds.get(file) ?? 0));
    }
  }
  // The script names files outside src/ with a ./ prefix; Bun prints them without it.
  const laneFiles = run("./scripts/test-unit-ci.sh", "--list-all").map((file) =>
    file.replace(/^\.\//, "")
  );
  writeFileSync(TIMINGS_PATH, formatTimings(seconds, laneFiles));
  const timed = laneFiles.filter((file) => seconds.has(file)).length;
  console.log(`${TIMINGS_PATH}: run ${runId} timed ${timed} of ${laneFiles.length} files`);
}
