// Tests for scripts/test-unit-ci.sh. For the stall watchdog (#4957) and the crash retry,
// the real script runs against a fake `bun` on PATH, so a hang costs seconds instead of
// CI minutes. For the shard split, it only lists its files.
//
// Runs in CI's unit lane (scripts/test-unit-ci.sh); locally:
// bun test ./scripts/test-unit-ci.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "test-unit-ci.sh");
// The first isolated file on shard 1/1; the fake bun misbehaves only for it so the
// rest of the lane (other isolated files, tooling tests, the shared shard) is instant.
const FIRST_ISOLATED_FILE = "src/node/services/workflows/WorkflowRunner.test.ts";
// An isolated file that runs with coverage (no `no-coverage:` marker).
const COVERED_ISOLATED_FILE = "src/node/services/coderOauthService.test.ts";

let fakeBinDir: string;

beforeEach(async () => {
  fakeBinDir = await mkdtemp(path.join(tmpdir(), "test-unit-ci-"));
});

afterEach(async () => {
  await rm(fakeBinDir, { recursive: true, force: true });
});

async function writeFakeBun(misbehavior: string, file = FIRST_ISOLATED_FILE): Promise<void> {
  const fakeBun = path.join(fakeBinDir, "bun");
  await writeFile(
    fakeBun,
    [
      "#!/usr/bin/env bash",
      `case " $* " in *" ${file} "*) ;; *) exit 0 ;; esac`,
      misbehavior,
      "",
    ].join("\n")
  );
  await chmod(fakeBun, 0o755);
}

async function runLane(): Promise<{ exitCode: number; stdout: string }> {
  const proc = Bun.spawn(["bash", SCRIPT], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
      SHARD_INDEX: "1",
      SHARD_TOTAL: "1",
      BUN_TEST_STALL_SECS: "2",
      // The nested lane must not delete the reports of the lane running this test.
      UNIT_COVERAGE_DIR: path.join(fakeBinDir, "coverage"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { exitCode, stdout };
}

test("kills a silent bun, names the stalled test, and retries it like a crash", async () => {
  const pidFile = path.join(fakeBinDir, "pids");
  await writeFakeBun(
    [
      'echo "src/fake/hang.test.ts:"',
      'echo "(pass) fake > before the hang"',
      // A forked child, like a test's subprocess, must die with the stuck parent.
      "sleep 300 &",
      `echo "$$ $!" >> "${pidFile}"`,
      "wait",
    ].join("\n")
  );

  const result = await runLane();

  // SIGKILL (128 + 9) after the third stalled attempt.
  expect(result.exitCode).toBe(137);
  const stallReports = result.stdout.split("::error::bun test printed nothing for 2s").slice(1);
  expect(stallReports).toHaveLength(3);
  for (const report of stallReports) {
    expect(report).toContain("src/fake/hang.test.ts:\n");
    expect(report).toContain("(pass) fake > before the hang");
  }
  expect(result.stdout.match(/retrying \(attempt \d of 3\)/g)).toHaveLength(2);

  const attempts = (await readFile(pidFile, "utf8")).trim().split("\n");
  expect(attempts).toHaveLength(3);
  const pids = attempts.flatMap((line) => line.split(" ").map(Number));
  expect(pids).toHaveLength(6);
  for (const pid of pids) {
    expect(() => process.kill(pid, 0)).toThrow();
  }
}, 60_000);

test("leaves a slow bun alone while it keeps printing", async () => {
  // Quiet gaps of 0.5 s stay well under the 2 s stall limit, but the run lasts longer than it.
  await writeFakeBun(
    ['for i in 1 2 3 4 5 6 7 8; do echo "(pass) slow > step $i"; sleep 0.5; done', "exit 0"].join(
      "\n"
    )
  );

  const result = await runLane();

  expect(result.stdout).not.toContain("::error::");
  expect(result.stdout).toContain("(pass) slow > step 8");
  expect(result.exitCode).toBe(0);
}, 60_000);

test("runs the last crash retry of a covered isolated file without coverage", async () => {
  const argsFile = path.join(fakeBinDir, "args");
  await writeFakeBun(
    [
      `echo "$*" >> "${argsFile}"`,
      'case " $* " in *" --coverage "*) exit 139 ;; esac',
      "exit 0",
    ].join("\n"),
    COVERED_ISOLATED_FILE
  );

  const result = await runLane();

  expect(result.exitCode).toBe(0);
  const coverageDir = `--coverage-dir=${path.join(fakeBinDir, "coverage", "isolated")}/`;
  const attempts = (await readFile(argsFile, "utf8")).trim().split("\n");
  expect(attempts.map((args) => args.includes(coverageDir))).toEqual([true, true, false]);
  expect(result.stdout).toContain("::warning::bun crashed twice under coverage");
  // Quality / CRAP reads this marker to treat the shard's coverage as incomplete.
  const isolated = path.join(fakeBinDir, "coverage", "isolated");
  const [index] = await readdir(isolated);
  const marker = await readFile(path.join(isolated, index, "ran-without-coverage.txt"), "utf8");
  expect(marker.trim()).toBe(COVERED_ISOLATED_FILE);
}, 60_000);

async function listShard(
  index: number,
  total: number,
  cwd = REPO_ROOT,
  mode = "--list"
): Promise<string[]> {
  const proc = Bun.spawn(["bash", SCRIPT, mode], {
    cwd,
    env: { ...process.env, SHARD_INDEX: String(index), SHARD_TOTAL: String(total) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(exitCode).toBe(0);
  return stdout.split("\n").filter(Boolean);
}

// The script reads every path from its working directory, so a tree of its own gives a
// test its own files and timings.
async function writeTree(files: string[], timings: string[]): Promise<string> {
  const tree = path.join(fakeBinDir, "tree");
  for (const file of files) {
    await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
    await writeFile(path.join(tree, file), "x");
  }
  await mkdir(path.join(tree, "scripts"), { recursive: true });
  await writeFile(
    path.join(tree, "scripts", "test-unit-timings.tsv"),
    ["# seconds, then the file", ...timings, ""].join("\n")
  );
  return tree;
}

test("gives every shared file to exactly one shard", async () => {
  const whole = await listShard(1, 1);
  const shards = await Promise.all([1, 2, 3, 4, 5, 6].map((index) => listShard(index, 6)));

  expect(shards.flat().toSorted()).toEqual(whole.toSorted());
  // An even share is a sixth of the files.
  for (const files of shards) expect(files.length).toBeGreaterThan(whole.length / 12);
}, 60_000);

test("balances the slow files by the seconds in the timings file", async () => {
  const [firstIsolated, secondIsolated] = await listShard(1, 1, REPO_ROOT, "--list-isolated");
  const tree = await writeTree(
    ["src/slow.test.ts", "src/medium.test.ts", "scripts/tool.test.ts"],
    [
      `10\t${firstIsolated}`,
      `30\t${secondIsolated}`,
      "40\tscripts/tool.test.ts",
      "30\tsrc/slow.test.ts",
      "10\tsrc/medium.test.ts",
    ]
  );

  const shards = [await listShard(1, 2, tree), await listShard(2, 2, tree)];

  // Outside the shared process, shard 1 runs the first isolated file and the tooling test
  // (50 s) and shard 2 runs the second isolated file (30 s); the tree lacks the isolated
  // files, but the script still counts them. So the slowest shared file goes to shard 2
  // (60 s), and the next one brings shard 1 level with it.
  expect(shards).toEqual([["src/medium.test.ts"], ["src/slow.test.ts"]]);
}, 60_000);

test("keeps every file on its shard when a new test file appears", async () => {
  const files = ["b", "c", "d", "e", "f", "g", "h", "i"].map((name) => `src/${name}.test.ts`);
  const tree = await writeTree(files, []);
  const listShards = () => Promise.all([1, 2, 3].map((index) => listShard(index, 3, tree)));

  const before = await listShards();
  await writeFile(path.join(tree, "src", "a.test.ts"), "x");
  const after = await listShards();

  expect(after.flat()).toHaveLength(files.length + 1);
  expect(after.map((shard) => shard.filter((file) => file !== "src/a.test.ts"))).toEqual(before);
}, 60_000);

test("fails the shard when it cannot read the timings file", async () => {
  const tree = path.join(fakeBinDir, "tree");
  await mkdir(path.join(tree, "src"), { recursive: true });
  await writeFile(path.join(tree, "src", "a.test.ts"), "");

  const proc = Bun.spawn(["bash", SCRIPT, "--list"], { cwd: tree, stdout: "pipe", stderr: "pipe" });

  expect(await proc.exited).not.toBe(0);
}, 60_000);
