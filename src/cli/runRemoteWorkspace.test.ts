import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { describe, expect, test } from "bun:test";
import { DisposableTempDir } from "@/node/services/tempDir";
import { detectRunTrunkBranch } from "./runRemoteWorkspace";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "pipe",
  });
}

async function repoOn(dir: string, branch: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  await fs.writeFile(path.join(dir, "README.md"), "# trunk\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

describe("detectRunTrunkBranch", () => {
  test("follows origin's HEAD even when no local branch has its name", async () => {
    using tmp = new DisposableTempDir("run-trunk-origin");
    const upstream = await repoOn(path.join(tmp.path, "upstream"), "main");
    const clone = path.join(tmp.path, "clone");
    git(tmp.path, "clone", "-q", upstream, clone);
    git(clone, "checkout", "-q", "-b", "feature");
    git(clone, "branch", "-q", "-D", "main");

    expect(await detectRunTrunkBranch(clone)).toBe("main");
  });

  test("uses the repo's trunk when there is no origin", async () => {
    using tmp = new DisposableTempDir("run-trunk-master");
    const repo = await repoOn(path.join(tmp.path, "repo"), "master");
    git(repo, "checkout", "-q", "-b", "feature");

    expect(await detectRunTrunkBranch(repo)).toBe("master");
  });

  test("uses the checked-out branch when no trunk name exists", async () => {
    using tmp = new DisposableTempDir("run-trunk-current");
    const repo = await repoOn(path.join(tmp.path, "repo"), "work");

    expect(await detectRunTrunkBranch(repo)).toBe("work");
  });
});
