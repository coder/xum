// `make test-oracles` runs the gap check on a fixed seed whatever ORACLE_GAPS_ARGS adds, so a
// scoped (--diff-base) or --only run draws the same histories as a full run. oracle-gaps keeps
// the last value of a repeated option, so a caller's own --seed still wins.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/** The --seed the gap check would get: the last one in the command `make -n` prints. */
function seedOf(gapsArgs?: string): string | undefined {
  const env: Record<string, string | undefined> = { ...process.env };
  // A parent make's flags (-j, -k) would change the dry run's output.
  delete env.MAKEFLAGS;
  delete env.MAKELEVEL;
  const vars = gapsArgs == null ? [] : [`ORACLE_GAPS_ARGS=${gapsArgs}`];
  const run = spawnSync("make", ["-n", "test-oracles", ...vars], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
  expect(run.status).toBe(0);
  const command = run.stdout.slice(run.stdout.indexOf("node_modules/.bin/oracle-gaps"));
  const words = command.split(/\s+/);
  const at = words.lastIndexOf("--seed");
  return at === -1 ? undefined : words[at + 1];
}

describe("make test-oracles seed", () => {
  test("a plain run uses seed 1", () => {
    expect(seedOf()).toBe("1");
  });

  test("a --diff-base run keeps seed 1", () => {
    expect(seedOf("--diff-base HEAD")).toBe("1");
  });

  test("an --only run keeps seed 1", () => {
    expect(seedOf("--only some-mutant-id")).toBe("1");
  });

  test("a caller's own --seed wins", () => {
    expect(seedOf("--seed 7 --diff-base HEAD")).toBe("7");
  });
});
