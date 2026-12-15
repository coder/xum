// scripts/test-tear.sh deals the *.tear.ts files over TEAR_SHARD=<i>/<n> shares, so CI can split
// them over jobs: every file runs in exactly one share, and a share with no file runs nothing
// (`tear test` with no file would run every test it finds).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "test-tear.sh");
const FILES = ["a/one.tear.ts", "b.tear.ts", "c/d/two.tear.ts"];
let repo = "";

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "test-tear-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  for (const file of [...FILES, "not-a-tear.ts"]) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), "");
  }
});

afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

/** What the script hands `tear test`, with `echo` standing in for tear. */
function run(shard?: string, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, TEAR: "echo" };
  if (shard == null) delete env.TEAR_SHARD;
  else env.TEAR_SHARD = shard;
  const result = spawnSync("bash", [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env });
  return { status: result.status, words: result.stdout.trim().split(/\s+/) };
}

describe("test-tear.sh shares", () => {
  test("no shard runs every tear file, sorted, with 200 trials, host output and the extra flags", () => {
    expect(run(undefined, "--seed", "7")).toEqual({
      status: 0,
      words: ["test", ...FILES, "--runs", "200", "--host-stderr", "--seed", "7"],
    });
  });

  test("the shares deal the sorted files, each file to exactly one share", () => {
    const shares = ["1/2", "2/2"].map((shard) =>
      run(shard).words.filter((w) => w.endsWith(".tear.ts"))
    );
    expect(shares).toEqual([["a/one.tear.ts", "c/d/two.tear.ts"], ["b.tear.ts"]]);
  });

  test("a share with no file runs nothing and passes", () => {
    const result = run("4/4");
    expect(result.status).toBe(0);
    expect(result.words).not.toContain("test");
  });

  test("a malformed shard fails instead of running everything", () => {
    for (const shard of ["0/2", "3/2", "2", "a/b"]) expect(run(shard).status).toBe(2);
  });
});
