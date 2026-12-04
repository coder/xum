import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { Err, Ok } from "@/common/types/result";
import type { BashToolResult } from "@/common/types/tools";
import type { Config } from "@/node/config";
import { getXumEnv } from "@/node/runtime/initHook";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { localBgWorkspaceDir } from "./backgroundProcessExecutor";
import type { BackgroundProcessManager } from "./backgroundProcessManager";
import { HistoryService } from "./historyService";
import {
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "./taskService.shared.testHarness";
import {
  createTaskServiceStack,
  createTestConfig,
  createTestProject,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  testTaskSettings,
} from "./taskService.testHarness";
import type { WorkspaceHost } from "./taskWorkspaceSeam";
import { createBashTool } from "./tools/bash";
import { createTaskRemoveTool } from "./tools/task_remove";
import { createTestToolConfig, mockToolCallOptions } from "./tools/testHelpers";
import type { WorkspaceService } from "./workspaceService";
import {
  createMockAIService,
  createTestBackgroundProcessManager,
  createWorkspaceServiceForTest,
} from "./workspaceService.testHarness";

// Repro: `task_remove` removed a sub-agent and left processes the sub-agent started running,
// with no owner and no mention in its result. Removal's background cleanup stops only the
// process groups of running tasks, so a sub-agent removal also lists what the sub-agent left
// running outside them (leftoverProcesses.ts). It does not stop them, so each test checks the
// process is still running and then kills it itself.
//
// Real stack: TaskService, WorkspaceService and BackgroundProcessManager, a worktree checkout the
// removal deletes, and the sub-agent's processes started through the real bash tool with the
// XUM_ env a turn gives it. Only the model call is absent.

const ROOT = "root";
const ATTEMPT_ID = "att_00000000000000b2";

/** The note says the listed processes still run; the tests never assert prose. */
const ANY_NOTE: unknown = expect.any(String);

/** Processes this file started; afterEach kills them, as removal does not. */
const startedPids: number[] = [];
const cleanups: Array<() => Promise<unknown>> = [];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

/** The pid a script wrote, once written (a shell redirect creates the file before it writes). */
async function readPid(file: string): Promise<number> {
  let pid = 0;
  await waitFor(async () => {
    pid = Number.parseInt(
      await fsPromises.readFile(file, "utf-8").then(
        (text) => text.trim(),
        () => ""
      ),
      10
    );
    return pid > 0;
  }, `the pid in ${file}`);
  startedPids.push(pid);
  return pid;
}

// The leftover list reads /proc, so elsewhere (macOS) removal reports the check unavailable.
const noProc = process.platform !== "linux";

describe("task_remove and the processes its sub-agent started", () => {
  let rootDir: string;
  let configs: Config[];
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
    configs = [];
  });
  afterEach(async () => {
    for (const pid of startedPids.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
    mock.restore();
    for (const config of configs.splice(0)) await config.editConfig((cfg) => cfg);
    await removeTaskServiceTestRoot(rootDir);
  });

  /**
   * A reported (inactive) worktree sub-agent of ROOT, its bash tool as a turn wires it, and
   * ROOT's task_remove tool. The child's id is unique per run: background records live in /tmp.
   */
  async function setup(options: { metadataFails?: boolean } = {}) {
    const config = await createTestConfig(rootDir);
    configs.push(config);
    const historyService = new HistoryService(config);
    const projectPath = await createTestProject(rootDir, "repo");
    const srcBaseDir = path.join(rootDir, "src");
    const childId = `rmproc${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    cleanups.push(() =>
      fsPromises.rm(localBgWorkspaceDir(childId), { recursive: true, force: true })
    );
    const checkout = path.join(srcBaseDir, "repo", childId);
    execFileSync("git", ["worktree", "add", "-q", "-b", childId, checkout], { cwd: projectPath });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf-8" });
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, ROOT, ROOT),
        {
          ...{ id: childId, name: childId, path: checkout },
          ...{ runtimeConfig: { type: "worktree", srcBaseDir }, parentWorkspaceId: ROOT },
          ...{ agentType: "exec", agentId: "exec", taskStatus: "reported" },
          ...{ taskBaseCommitSha: base.trim(), taskAttemptId: ATTEMPT_ID },
        },
      ],
      testTaskSettings()
    );
    // Metadata is answered from the Config, as AIService does, so the removal deletes the checkout.
    const aiService = createMockAIService({
      getWorkspaceMetadata: mock(async (id: string) => {
        if (options.metadataFails === true) return Err(`metadata unreadable for ${id}`);
        const metadata = await config.getWorkspaceMetadataById(id);
        return metadata ? Ok(metadata) : Err(`no metadata for ${id}`);
      }),
    });
    const backgroundProcessManager: BackgroundProcessManager = createTestBackgroundProcessManager();
    cleanups.push(() => backgroundProcessManager.cleanup(childId));
    const workspaceService = createWorkspaceServiceForTest({
      config,
      historyService,
      aiService,
      backgroundProcessManager,
    });
    const { taskService } = createTaskServiceStack(config, {
      historyService,
      workspaceService: workspaceService as unknown as WorkspaceHost,
    });
    workspaceService.setAgentTaskIntegration(
      taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
    );

    // The child's bash tool: its checkout, the shared manager, and the env a turn exports.
    const childTools = createTestToolConfig(checkout, {
      workspaceId: childId,
      runtime: new LocalRuntime(checkout),
    });
    childTools.backgroundProcessManager = backgroundProcessManager;
    childTools.xumEnv = getXumEnv(projectPath, "worktree", childId, { workspaceId: childId });
    const childBash = (script: string, runInBackground: boolean) =>
      createBashTool(childTools).execute!(
        { script, timeout_secs: 60, run_in_background: runInBackground, display_name: "daemon" },
        { ...mockToolCallOptions, toolCallId: randomUUID() }
      ) as Promise<BashToolResult>;

    const taskRemove = createTaskRemoveTool({
      ...createTestToolConfig(rootDir, { workspaceId: ROOT }),
      taskService,
    });
    const removeChild = async (): Promise<unknown> =>
      await taskRemove.execute!({ task_ids: [childId] }, mockToolCallOptions);

    const pidFile = path.join(rootDir, `${childId}.pid`);
    const checkoutExists = () =>
      fsPromises.access(checkout).then(
        () => true,
        () => false
      );
    return {
      config,
      childId,
      backgroundProcessManager,
      childBash,
      removeChild,
      pidFile,
      checkoutExists,
      taskService,
    };
  }

  test.skipIf(noProc)(
    "removal lists a daemon that a finished background task left running, and leaves it running",
    async () => {
      const s = await setup();
      // A server started the usual way from a background task: the task's script ends at once.
      const started = await s.childBash(`sleep 300 & echo $! > ${JSON.stringify(s.pidFile)}`, true);
      if (!("backgroundProcessId" in started)) throw new Error(JSON.stringify(started));
      const daemonPid = await readPid(s.pidFile);
      // Xum calls the task exited once its script ended, while the daemon it started still runs.
      await waitFor(
        async () =>
          (await s.backgroundProcessManager.getProcess(started.backgroundProcessId))?.status ===
          "exited",
        "the background task's exit"
      );
      expect(isAlive(daemonPid)).toBe(true);

      expect(await s.removeChild()).toEqual({
        results: [
          {
            status: "removed",
            taskId: s.childId,
            workspaceId: s.childId,
            // The daemon is still in the finished task's process group, so the result names it.
            processes: [{ pid: daemonPid, taskId: started.taskId }],
            processNote: ANY_NOTE,
          },
        ],
      });
      expect(findWorkspaceInConfig(s.config, s.childId)).toBeUndefined();
      expect(await s.checkoutExists()).toBe(false);
      // Listed, not stopped: afterEach kills it.
      expect(isAlive(daemonPid)).toBe(true);
    },
    30_000
  );

  // `setsid` is util-linux; a host without it cannot start this job.
  test.skipIf(noProc || Bun.which("setsid") == null)(
    "removal lists a job that a foreground bash call detached with setsid, and leaves it running",
    async () => {
      const s = await setup();
      // The detach recipe agents use for jobs that must outlive the call: the call returns at once.
      const detached = await s.childBash(
        `setsid -f bash -c 'echo $$ > ${JSON.stringify(s.pidFile)}; exec sleep 300' ` +
          "</dev/null >/dev/null 2>&1",
        false
      );
      expect(detached.success).toBe(true);
      const jobPid = await readPid(s.pidFile);
      expect(isAlive(jobPid)).toBe(true);

      expect(await s.removeChild()).toEqual({
        results: [
          {
            status: "removed",
            taskId: s.childId,
            workspaceId: s.childId,
            // Xum never tracked this job: no task ID.
            processes: [{ pid: jobPid }],
            processNote: ANY_NOTE,
          },
        ],
      });
      expect(findWorkspaceInConfig(s.config, s.childId)).toBeUndefined();
      expect(await s.checkoutExists()).toBe(false);
      // Listed, not stopped: afterEach kills it.
      expect(isAlive(jobPid)).toBe(true);
    },
    30_000
  );

  test("removal without metadata says it could not check for the sub-agent's processes", async () => {
    const s = await setup({ metadataFails: true });
    const started = await s.childBash(`sleep 300 & echo $! > ${JSON.stringify(s.pidFile)}`, true);
    if (!("backgroundProcessId" in started)) throw new Error(JSON.stringify(started));
    await readPid(s.pidFile);
    await waitFor(
      async () =>
        (await s.backgroundProcessManager.getProcess(started.backgroundProcessId))?.status ===
        "exited",
      "the background task's exit"
    );

    expect(await s.removeChild()).toEqual({
      results: [
        {
          status: "removed",
          taskId: s.childId,
          workspaceId: s.childId,
          // No metadata, so no runtime to list the daemon with: the result must not read clean.
          processCheck: "unavailable",
          processNote: ANY_NOTE,
        },
      ],
    });
    expect(findWorkspaceInConfig(s.config, s.childId)).toBeUndefined();
  }, 30_000);

  test.skipIf(noProc)(
    "the user's removal warns that a leftover daemon is still running",
    async () => {
      const s = await setup();
      const started = await s.childBash(`sleep 300 & echo $! > ${JSON.stringify(s.pidFile)}`, true);
      if (!("backgroundProcessId" in started)) throw new Error(JSON.stringify(started));
      const daemonPid = await readPid(s.pidFile);
      // Exited first: cleanup would otherwise stop the daemon with its running task's group.
      await waitFor(
        async () =>
          (await s.backgroundProcessManager.getProcess(started.backgroundProcessId))?.status ===
          "exited",
        "the background task's exit"
      );

      const removed = await s.taskService.removeSubagentForUser(s.childId, {
        summary: null,
        paths: [],
      });

      expect(removed.success).toBe(true);
      if (!removed.success) throw new Error(removed.error);
      // One warning for the processes still running; it names the daemon's pid.
      expect(removed.data.warnings).toHaveLength(1);
      expect(removed.data.warnings?.[0]?.description).toContain(String(daemonPid));
      expect(findWorkspaceInConfig(s.config, s.childId)).toBeUndefined();
      // Listed, not stopped: afterEach kills it.
      expect(isAlive(daemonPid)).toBe(true);
    },
    30_000
  );
});
