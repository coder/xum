// A held job's activity is read where its PIDs and log live: on this host for a local or
// worktree workspace, and not at all for an SSH or Docker one, whose PIDs and paths name the
// remote side (readProcessActivity).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import type { RuntimeConfig } from "@/common/types/runtime";
import type { RunningExitWakeProcess } from "@/node/services/backgroundProcessManager";
import {
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

let harness: WorkspaceServiceHarness;
let pgid: number | undefined;
beforeEach(async () => {
  harness = await createWorkspaceServiceHarness();
});
afterEach(async () => {
  if (pgid != null) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Gone already.
    }
    pgid = undefined;
  }
  await harness.cleanup();
});

/** A busy job in a process group of its own on this host, with a log that has output. */
async function startBusyJob(): Promise<RunningExitWakeProcess & { pid: number }> {
  const logPath = path.join(harness.rootDir, "output.log");
  await fs.writeFile(logPath, "test 3 of 28 passed\n");
  const shell = spawn("bash", ["-c", "while :; do :; done"], { detached: true, stdio: "ignore" });
  if (shell.pid == null) throw new Error("bash did not start");
  pgid = shell.pid;
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { processId: "bash_1", pid: shell.pid, logPath, startTimeMs: Date.now() };
}

async function addWorkspace(id: string, runtimeConfig: RuntimeConfig) {
  const projectPath = path.join(harness.rootDir, "project");
  await harness.config.addWorkspace(projectPath, {
    id,
    name: id,
    projectName: "project",
    projectPath,
    namedWorkspacePath: path.join(harness.rootDir, "src", id),
    runtimeConfig,
  });
}

describe.skipIf(process.platform === "win32")("WorkspaceService.readProcessActivity", () => {
  it("reads a local workspace's job on this host", async () => {
    await addWorkspace("ws-local", { type: "worktree", srcBaseDir: harness.rootDir });
    const job = await startBusyJob();
    const [activity] = await harness.service.readProcessActivity("ws-local", [job]);
    expect([...activity.cpuMsByPid.keys()]).toContain(job.pid);
    expect(activity.fileBytes.get(job.logPath)).toBe(20);
  });

  it.each([
    ["SSH", { type: "ssh", host: "example.com", srcBaseDir: "/tmp/src" }],
    ["Docker", { type: "docker", image: "node:22" }],
  ] as const)(
    "reads nothing for a job whose workspace runs on %s: its PID and log are the remote side's",
    async (_name, runtimeConfig) => {
      await addWorkspace("ws-remote", runtimeConfig);
      // A host process group and file with the job's PID and log path must not count for it.
      const job = await startBusyJob();
      const [activity] = await harness.service.readProcessActivity("ws-remote", [job]);
      expect(activity.cpuMsByPid.size).toBe(0);
      expect(activity.fileBytes.size).toBe(0);
    }
  );
});
