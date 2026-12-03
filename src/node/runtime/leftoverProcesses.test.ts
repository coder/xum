import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";

import { shellQuote } from "@/common/utils/shell";
import { execBuffered } from "@/node/utils/runtime/helpers";
import { LocalRuntime } from "./LocalRuntime";
import { buildLeftoverProcessScript, parseLeftoverProcesses } from "./leftoverProcesses";

/** Processes this file started; afterEach kills them, as the check never does. */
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

function newWorkspaceId(): string {
  return `left${randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

/** A command whose environment holds `XUM_WORKSPACE_ID=<workspaceId>`. */
function spawnWithWorkspaceId(workspaceId: string, command = ["sleep", "300"]) {
  const child = Bun.spawn(command, {
    env: { ...process.env, XUM_WORKSPACE_ID: workspaceId },
    stdio: ["ignore", "ignore", "ignore"],
  });
  started.push(child);
  return child;
}

async function runCheck(dir: string, command: string) {
  return await execBuffered(new LocalRuntime(dir), command, { cwd: dir, timeout: 30 });
}

// /proc is Linux-only; elsewhere the script reports that it cannot check.
describe.skipIf(process.platform !== "linux")("the leftover process script", () => {
  let dir: string;
  afterEach(async () => {
    await fsPromises.rm(dir, { recursive: true, force: true });
  });

  test("lists the workspace's process and leaves it running, and skips itself, its ancestors and other workspaces", async () => {
    dir = await fsPromises.mkdtemp(`${os.tmpdir()}/leftover-`);
    const workspaceId = newWorkspaceId();
    const leftover = spawnWithWorkspaceId(workspaceId);
    // A workspace whose id starts with this one's: only the exact entry matches.
    const other = spawnWithWorkspaceId(`${workspaceId}0`);
    // The check runs with the workspace's entry in its own environment, under a parent shell
    // that started with it too (/proc shows the environment a process started with, not a later
    // `export`): neither may be listed.
    const check = `bash -c ${shellQuote(buildLeftoverProcessScript(workspaceId))}`;
    const result = await runCheck(
      dir,
      `env XUM_WORKSPACE_ID=${shellQuote(workspaceId)} bash -c ${shellQuote(`${check}; echo parent-alive`)}`
    );

    expect(result.stdout).toContain("parent-alive");
    expect(parseLeftoverProcesses(result.stdout, new Map())).toEqual({
      processes: [{ pid: leftover.pid }],
    });
    expect(isAlive(leftover.pid)).toBe(true);
    expect(isAlive(other.pid)).toBe(true);
  }, 30_000);

  test("lists only the first processes and counts the rest, stopping none", async () => {
    dir = await fsPromises.mkdtemp(`${os.tmpdir()}/leftover-`);
    const workspaceId = newWorkspaceId();
    const leftovers = [spawnWithWorkspaceId(workspaceId), spawnWithWorkspaceId(workspaceId)];
    const result = await runCheck(
      dir,
      `bash -c ${shellQuote(buildLeftoverProcessScript(workspaceId, 1))}`
    );

    const check = parseLeftoverProcesses(result.stdout, new Map());
    expect(check.processes).toHaveLength(1);
    expect(leftovers.map((child) => child.pid)).toContain(check.processes[0]?.pid);
    expect(check.processesOmitted).toBe(1);
    expect(check.processCheck).toBeUndefined();
    for (const leftover of leftovers) expect(isAlive(leftover.pid)).toBe(true);
  }, 30_000);

  test("a host without grep cannot be checked", async () => {
    dir = await fsPromises.mkdtemp(`${os.tmpdir()}/leftover-`);
    const workspaceId = newWorkspaceId();
    spawnWithWorkspaceId(workspaceId);
    // An empty PATH leaves bash's builtins only, as on a runtime image without grep.
    const result = await runCheck(
      dir,
      `env PATH= ${Bun.which("bash") ?? "/bin/bash"} -c ${shellQuote(buildLeftoverProcessScript(workspaceId))}`
    );

    expect(parseLeftoverProcesses(result.stdout, new Map())).toEqual({
      processes: [],
      processCheck: "unavailable",
    });
  }, 30_000);

  // prctl needs a process that can call it on itself; python3 can.
  test.skipIf(Bun.which("python3") == null)(
    "names a process's task by its real group when the process's name imitates /proc stat fields",
    async () => {
      dir = await fsPromises.mkdtemp(`${os.tmpdir()}/leftover-`);
      const workspaceId = newWorkspaceId();
      const fakeGroup = 4242;
      // A process can set its own name (comm) to anything: this one ends a fake stat line
      // (`) S 1 4242`) at a newline. It leads its own group, so its pid is its group.
      const script = [
        "import ctypes, os, time",
        "os.setsid()",
        `ctypes.CDLL(None).prctl(15, b"x) S 1 ${fakeGroup}\\nz", 0, 0, 0)`,
        "print(os.getpid(), flush=True)",
        "time.sleep(300)",
      ].join("\n");
      const leftover = Bun.spawn(["python3", "-c", script], {
        env: { ...process.env, XUM_WORKSPACE_ID: workspaceId },
        stdio: ["ignore", "pipe", "ignore"],
      });
      started.push(leftover);
      const reader = leftover.stdout.getReader();
      const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
      reader.releaseLock();
      const taskIds = new Map([
        [pid, "bash:real"],
        [fakeGroup, "bash:fake"],
      ]);

      const result = await runCheck(
        dir,
        `bash -c ${shellQuote(buildLeftoverProcessScript(workspaceId))}`
      );

      expect(parseLeftoverProcesses(result.stdout, taskIds)).toEqual({
        processes: [{ pid, taskId: "bash:real" }],
      });
    },
    30_000
  );
});

describe("parseLeftoverProcesses", () => {
  test("names a process's task by its group, and a check without DONE as unavailable", () => {
    const output = ["P\t41\t40", "P\t52\t52"].join("\n");

    // No DONE line: the check was cut off, so it is incomplete.
    expect(parseLeftoverProcesses(output, new Map([[40, "bash:dev"]]))).toEqual({
      processes: [{ pid: 41, taskId: "bash:dev" }, { pid: 52 }],
      processCheck: "unavailable",
    });
  });

  test("reports how many processes the script left out of its list", () => {
    const output = ["P\t41\t40", "O\t7", "DONE"].join("\n");

    expect(parseLeftoverProcesses(output, new Map())).toEqual({
      processes: [{ pid: 41 }],
      processesOmitted: 7,
    });
  });

  test("a host without /proc cannot be checked", () => {
    expect(parseLeftoverProcesses("NOPROC\n", new Map())).toEqual({
      processes: [],
      processCheck: "unavailable",
    });
  });
});
