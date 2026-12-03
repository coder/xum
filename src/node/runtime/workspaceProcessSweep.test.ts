import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";

import { shellQuote } from "@/common/utils/shell";
import { execBuffered } from "@/node/utils/runtime/helpers";
import { LocalRuntime } from "./LocalRuntime";
import {
  buildWorkspaceProcessSweepScript,
  parseWorkspaceProcessSweep,
} from "./workspaceProcessSweep";

/** Processes this file started; afterEach kills the ones a test left running. */
const started: Array<ReturnType<typeof Bun.spawn>> = [];

afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A `sleep` whose environment holds `XUM_WORKSPACE_ID=<workspaceId>`. */
function sleepWithWorkspaceId(workspaceId: string) {
  const child = Bun.spawn(["sleep", "300"], {
    env: { ...process.env, XUM_WORKSPACE_ID: workspaceId },
    stdio: ["ignore", "ignore", "ignore"],
  });
  started.push(child);
  return child;
}

// /proc is Linux-only; elsewhere the script reports that it cannot check.
describe.skipIf(process.platform !== "linux")("the workspace process sweep script", () => {
  test("stops the workspace's processes, and spares itself, its ancestors and other workspaces", async () => {
    const workspaceId = `sweep${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const leftover = sleepWithWorkspaceId(workspaceId);
    // A workspace whose id starts with this one's: only the exact entry matches.
    const other = sleepWithWorkspaceId(`${workspaceId}0`);
    const dir = await fsPromises.mkdtemp(`${os.tmpdir()}/sweep-`);
    try {
      // The sweep runs with the workspace's entry in its own environment, under a parent shell
      // that started with it too (/proc shows the environment a process started with, not a
      // later `export`): the sweep must stop neither, and the parent must live to print.
      const sweep = `bash -c ${shellQuote(buildWorkspaceProcessSweepScript(workspaceId))}`;
      const result = await execBuffered(
        new LocalRuntime(dir),
        `env XUM_WORKSPACE_ID=${shellQuote(workspaceId)} ` +
          `bash -c ${shellQuote(`${sweep}; echo parent-alive`)}`,
        { cwd: dir, timeout: 30 }
      );

      expect(result.stdout).toContain("parent-alive");
      expect(parseWorkspaceProcessSweep(result.stdout, new Map())).toEqual({
        processes: [{ pid: leftover.pid, command: "sleep 300", outcome: "stopped" }],
      });
      expect(isAlive(other.pid)).toBe(true);
      // Exited, not a zombie: `leftover` is this process's child, so wait for its exit.
      expect(await leftover.exited).not.toBe(0);
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("parseWorkspaceProcessSweep", () => {
  test("names a process's task by its group, and a missing verdict as still running", () => {
    const output = ["P\t41\t40\tnode server.js", "P\t52\t52\tsleep 300", "S\t41"].join("\n");

    // No DONE line: the sweep was cut off, so the check is incomplete.
    expect(parseWorkspaceProcessSweep(output, new Map([[40, "bash:dev"]]))).toEqual({
      processes: [
        { pid: 41, command: "node server.js", taskId: "bash:dev", outcome: "stopped" },
        { pid: 52, command: "sleep 300", outcome: "still_running" },
      ],
      processCheck: "unavailable",
    });
  });

  test("a host without /proc cannot be checked", () => {
    expect(parseWorkspaceProcessSweep("NOPROC\n", new Map())).toEqual({
      processes: [],
      processCheck: "unavailable",
    });
  });
});
