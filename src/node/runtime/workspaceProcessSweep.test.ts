import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
        processes: [{ pid: leftover.pid, name: "sleep", outcome: "stopped" }],
      });
      expect(isAlive(other.pid)).toBe(true);
      // Exited, not a zombie: `leftover` is this process's child, so wait for its exit.
      expect(await leftover.exited).not.toBe(0);
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("stops every match but lists only the first ones, and counts the rest", async () => {
    const workspaceId = `sweep${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const leftovers = [sleepWithWorkspaceId(workspaceId), sleepWithWorkspaceId(workspaceId)];
    const dir = await fsPromises.mkdtemp(`${os.tmpdir()}/sweep-`);
    try {
      const result = await execBuffered(
        new LocalRuntime(dir),
        `bash -c ${shellQuote(buildWorkspaceProcessSweepScript(workspaceId, 1))}`,
        { cwd: dir, timeout: 30 }
      );

      const sweep = parseWorkspaceProcessSweep(result.stdout, new Map());
      expect(sweep.processes).toHaveLength(1);
      expect(sweep.processesOmitted).toBe(1);
      expect(sweep.processCheck).toBeUndefined();
      for (const leftover of leftovers) expect(await leftover.exited).not.toBe(0);
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a host without grep cannot be checked, and leaves the process alone", async () => {
    const workspaceId = `sweep${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const leftover = sleepWithWorkspaceId(workspaceId);
    const dir = await fsPromises.mkdtemp(`${os.tmpdir()}/sweep-`);
    try {
      // An empty PATH leaves bash's builtins only, as on a runtime image without grep.
      const result = await execBuffered(
        new LocalRuntime(dir),
        `env PATH= ${Bun.which("bash") ?? "/bin/bash"} -c ${shellQuote(buildWorkspaceProcessSweepScript(workspaceId))}`,
        { cwd: dir, timeout: 30 }
      );

      expect(parseWorkspaceProcessSweep(result.stdout, new Map())).toEqual({
        processes: [],
        processCheck: "unavailable",
      });
      expect(isAlive(leftover.pid)).toBe(true);
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("stops a child that a process starts from its SIGTERM handler", async () => {
    const workspaceId = `sweep${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const dir = await fsPromises.mkdtemp(`${os.tmpdir()}/sweep-`);
    const childPidFile = `${dir}/child.pid`;
    let childPid: number | undefined;
    try {
      // A daemon that restarts its worker on SIGTERM: the worker is born after the first scan.
      // `read -t` on a FIFO it holds open waits without starting a process of its own.
      const daemon = Bun.spawn(
        [
          "bash",
          "-c",
          `mkfifo ${shellQuote(`${dir}/fifo`)}; exec 3<>${shellQuote(`${dir}/fifo`)}; ` +
            `trap 'sleep 300 & echo $! > ${shellQuote(childPidFile)}; exit 0' TERM; ` +
            "echo ready; while :; do read -r -t 0.2 -u 3; done",
        ],
        {
          env: { ...process.env, XUM_WORKSPACE_ID: workspaceId },
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      started.push(daemon);
      const reader = daemon.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      reader.releaseLock();

      const result = await execBuffered(
        new LocalRuntime(dir),
        `bash -c ${shellQuote(buildWorkspaceProcessSweepScript(workspaceId))}`,
        { cwd: dir, timeout: 30 }
      );
      childPid = Number((await fsPromises.readFile(childPidFile, "utf8")).trim());

      expect(parseWorkspaceProcessSweep(result.stdout, new Map())).toEqual({
        processes: [
          { pid: daemon.pid, name: "bash", outcome: "stopped" },
          { pid: childPid, name: "sleep", outcome: "stopped" },
        ],
      });
      // The child is not this process's own, so a zombie of it is not ours to reap.
      expect(isRunning(childPid)).toBe(false);
    } finally {
      if (childPid != null && isAlive(childPid)) process.kill(childPid, "SIGKILL");
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/** Alive and not a zombie. */
function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

describe("parseWorkspaceProcessSweep", () => {
  test("names a process's task by its group, and a missing verdict as still running", () => {
    const output = ["P\t41\t40\tnode", "P\t52\t52\tsleep", "S\t41"].join("\n");

    // No DONE line: the sweep was cut off, so the check is incomplete.
    expect(parseWorkspaceProcessSweep(output, new Map([[40, "bash:dev"]]))).toEqual({
      processes: [
        { pid: 41, name: "node", taskId: "bash:dev", outcome: "stopped" },
        { pid: 52, name: "sleep", outcome: "still_running" },
      ],
      processCheck: "unavailable",
    });
  });

  test("reports how many processes the script left out of its list", () => {
    const output = ["P\t41\t40\tnode", "S\t41", "O\t7", "DONE"].join("\n");

    expect(parseWorkspaceProcessSweep(output, new Map())).toEqual({
      processes: [{ pid: 41, name: "node", outcome: "stopped" }],
      processesOmitted: 7,
    });
  });

  test("a host without /proc cannot be checked", () => {
    expect(parseWorkspaceProcessSweep("NOPROC\n", new Map())).toEqual({
      processes: [],
      processCheck: "unavailable",
    });
  });
});
