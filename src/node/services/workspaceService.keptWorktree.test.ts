import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Ok } from "@/common/types/result";
import type { ProjectConfig } from "@/common/types/project";
import { shellQuote } from "@/common/utils/shell";
import { configFilePath } from "@/node/config";
import { WorktreeRuntime } from "@/node/runtime/WorktreeRuntime";
import { createKeptWorktreeArchiveCleanupHook } from "@/node/runtime/worktreeLifecycleHooks";
import {
  createTestConfig,
  createTestProject,
  findWorkspaceInConfig,
} from "./taskService.testHarness";
import { realpathKeepingBackslash } from "@/node/utils/fs";
import { InitStateManager } from "./initStateManager";
import { WorkspaceLifecycleHooks } from "./workspaceLifecycleHooks";
import {
  createWorkspaceServiceForTest,
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";
import { registerInProcessWorkflowRun } from "./workflows/workflowArchiveAdmission";
import { workspaceUseLeasesFor } from "./workspaceUseLeases";

describe("kept worktree lifecycle", () => {
  let harness: WorkspaceServiceHarness;
  let projectPath: string;
  let checkout: string;
  let workspaceId: string;
  let streaming: string | undefined;
  const row = () => findWorkspaceInConfig(harness.config, workspaceId);
  const generated = () => path.join(checkout, "generated");

  async function editProject(edit: (project: ProjectConfig) => void) {
    await harness.config.editConfig((config) => {
      const project = config.projects.get(projectPath);
      if (!project) throw new Error("Missing test project");
      edit(project);
      return config;
    });
  }

  async function hook(name: "cleanup" | "init", script: string) {
    await fs.writeFile(path.join(checkout, ".xum", name), `#!/bin/sh\nset -e\n${script}\n`, {
      mode: 0o755,
    });
  }

  beforeEach(async () => {
    streaming = undefined;
    harness = await createWorkspaceServiceHarness({
      aiServiceOverrides: { isStreaming: (id) => id === streaming },
    });
    const { config, service } = harness;
    const root = await realpathKeepingBackslash(harness.rootDir);
    projectPath = await createTestProject(root);
    workspaceId = randomUUID();
    const srcBaseDir = path.join(root, "src");
    checkout = new WorktreeRuntime(srcBaseDir).getWorkspacePath(projectPath, "kept");
    execFileSync("git", ["worktree", "add", "--detach", checkout], {
      cwd: projectPath,
      stdio: "ignore",
    });
    await fs.mkdir(path.join(checkout, ".xum"));
    await fs.writeFile(generated(), "original");
    await hook("cleanup", "rm generated");
    await config.editConfig((snapshot) => {
      snapshot.worktreeArchiveBehavior = "keep";
      snapshot.projects.set(projectPath, {
        trusted: true,
        workspaces: [
          {
            id: workspaceId,
            name: "kept",
            path: checkout,
            runtimeConfig: { type: "worktree", srcBaseDir },
            createdAt: "2025-01-01T00:00:00.000Z",
          },
        ],
      });
      return snapshot;
    });
    const hooks = new WorkspaceLifecycleHooks();
    hooks.registerAfterArchive(
      createKeptWorktreeArchiveCleanupHook({
        getWorktreeArchiveBehavior: () => "keep",
        cleanupForArchivedWorkspace: (id, metadata) =>
          service.cleanupForArchivedWorkspace(id, metadata),
      })
    );
    service.setWorkspaceLifecycleHooks(hooks);
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  test("archive defaults to manual only, and idle cannot bypass the project's policy", async () => {
    const { service } = harness;
    expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
    expect(await service.archive(workspaceId)).toEqual(Ok({ kind: "archived" }));
    expect(row()?.cleanupStatus).toBeUndefined();
    expect(await fs.readFile(generated(), "utf8")).toBe("original");
    expect((await service.runKeptWorktreeCleanup(workspaceId, "idle")).success).toBe(false);
    await fs.unlink(path.join(checkout, ".xum/cleanup"));
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(
      Ok({ ran: false, skipped: true })
    );
    expect(row()?.cleanupStatus).toBeUndefined();
    await hook("cleanup", "rm generated");
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(Ok({ ran: true }));
    expect(await Bun.file(generated()).exists()).toBe(false);
    expect(row()?.cleanupStatus).toBe("pending-reinit");
  });

  test("removing a cleaned checkout allows its transcript to be restored without init", async () => {
    const { service } = harness;
    expect((await service.archive(workspaceId)).success).toBe(true);
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(Ok({ ran: true }));
    expect(await service.deleteWorktree(workspaceId)).toEqual(Ok(undefined));
    expect(await service.unarchive(workspaceId)).toEqual(Ok(undefined));
    expect(row()?.cleanupStatus).toBeUndefined();
    expect((await service.getInfo(workspaceId))?.transcriptOnly).toBe(true);
  });

  test("an idle request rechecks last use under the gate before running cleanup", async () => {
    const { service, extensionMetadata } = harness;
    await editProject((project) => {
      project.worktreeCleanupMode = "idle";
      project.idleCleanupHours = 2;
    });
    expect((await service.archive(workspaceId)).success).toBe(true);
    await extensionMetadata.updateRecency(workspaceId, Date.now() - 60 * 60 * 1000);
    expect((await service.runKeptWorktreeCleanup(workspaceId, "idle")).success).toBe(false);
    expect(row()?.cleanupStatus).toBeUndefined();
    expect(await fs.readFile(generated(), "utf8")).toBe("original");
    await extensionMetadata.updateRecency(workspaceId, Date.now() - 3 * 60 * 60 * 1000);
    expect(await service.runKeptWorktreeCleanup(workspaceId, "idle")).toEqual(Ok({ ran: true }));
    expect(await Bun.file(generated()).exists()).toBe(false);
  });

  test("storage batches refuse other runtimes and respect cancellation", async () => {
    const { service } = harness;
    const localId = randomUUID();
    await editProject((project) => {
      project.workspaces.push({
        id: localId,
        name: "local",
        path: checkout,
        runtimeConfig: { type: "local" },
      });
    });
    const statuses = await service.getStorageStatuses([workspaceId, localId, "unknown"]);
    expect(statuses[workspaceId].status).toBe("ok");
    expect(statuses[workspaceId].apparentBytes).toBeGreaterThan(0);
    expect(statuses[localId]).toEqual({ status: "unsupported" });
    expect(statuses.unknown).toEqual({ status: "missing" });
    const signal = AbortSignal.abort(new Error("closed archive"));
    const canceled = await service
      .getStorageStatuses([workspaceId], signal)
      .catch((error: unknown) => error);
    expect(canceled).toBe(signal.reason);
  });

  test("terminated hooks never report success or activate an uninitialized checkout", async () => {
    const { service } = harness;
    await hook("cleanup", "kill -TERM $$");
    await hook("init", "kill -TERM $$");
    expect((await service.archive(workspaceId)).success).toBe(true);
    const cleaned = await service.runKeptWorktreeCleanup(workspaceId);
    const restored = await service.unarchive(workspaceId);
    expect([cleaned.success, restored.success]).toEqual([false, false]);
    expect(row()?.cleanupStatus).toBe("pending-reinit");
  });

  test("manual cleanup reports a nonzero exit and has a durable marker before the first removal", async () => {
    const { service, rootDir } = harness;
    expect((await service.archive(workspaceId)).success).toBe(true);
    const snapshot = path.join(checkout, "at-start");
    await fs.mkdir(snapshot);
    await hook(
      "cleanup",
      `cp ${shellQuote(configFilePath(rootDir))} ${shellQuote(configFilePath(snapshot))}\nrm generated\nexit 17`
    );
    expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
    expect(await Bun.file(generated()).exists()).toBe(false);
    const atStart = await createTestConfig(snapshot);
    expect(findWorkspaceInConfig(atStart, workspaceId)?.cleanupStatus).toBe("pending-reinit");
    expect(row()?.cleanupStatus).toBe("pending-reinit");
  });

  test("refuses live work and other checkout identities before marking or running cleanup", async () => {
    const { service } = harness;
    expect((await service.archive(workspaceId)).success).toBe(true);
    const refuse = async () => {
      expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
      expect(row()?.cleanupStatus).toBeUndefined();
      expect(await fs.readFile(generated(), "utf8")).toBe("original");
    };
    streaming = workspaceId;
    await refuse();
    const childId = randomUUID();
    streaming = childId;
    await editProject((project) =>
      project.workspaces.push({
        ...project.workspaces[0],
        id: childId,
        name: "child",
        taskIsolation: "none",
        parentWorkspaceId: workspaceId,
      })
    );
    await refuse();
    streaming = undefined;
    const session = service.getOrCreateSession(childId);
    session.queueMessage("pending");
    await refuse();
    session.clearQueue();
    const releaseWorkflow = registerInProcessWorkflowRun(childId);
    try {
      await refuse();
    } finally {
      releaseWorkflow();
    }
    const other = await createTestConfig(harness.rootDir);
    const terminal = await workspaceUseLeasesFor(other).hold(childId, "terminal");
    try {
      await refuse();
    } finally {
      await terminal.release();
    }
    const alias = path.join(projectPath, "alias");
    await fs.symlink(checkout, alias, "dir");
    await editProject((project) =>
      project.workspaces.push({
        id: randomUUID(),
        name: "other",
        path: alias,
        runtimeConfig: { type: "local" },
      })
    );
    await refuse();
    await editProject((project) => project.workspaces.pop());
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(Ok({ ran: true }));
    expect(row()?.cleanupStatus).toBe("pending-reinit");
  });

  test("a background command prevents cleanup until it stops", async () => {
    const { service, backgroundProcessManager, config } = harness;
    expect((await service.archive(workspaceId)).success).toBe(true);
    const started = await backgroundProcessManager.spawn(
      new WorktreeRuntime(config.srcDir),
      workspaceId,
      "sleep 60",
      {
        cwd: checkout,
        displayName: "running-command",
      }
    );
    expect(started.success).toBe(true);
    expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
    expect(await fs.readFile(generated(), "utf8")).toBe("original");
    await backgroundProcessManager.terminateAll();
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(Ok({ ran: true }));
  });

  test("untrusted and disabled projects never execute cleanup or silently skip required init", async () => {
    const { service } = harness;
    expect((await service.archive(workspaceId)).success).toBe(true);
    await hook("init", "echo restored > generated");
    await editProject((project) => {
      project.trusted = false;
    });
    expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
    expect(await fs.readFile(generated(), "utf8")).toBe("original");
    expect(row()?.cleanupStatus).toBeUndefined();
    await editProject((project) => {
      project.trusted = true;
    });
    expect(await service.runKeptWorktreeCleanup(workspaceId)).toEqual(Ok({ ran: true }));
    await editProject((project) => {
      project.trusted = false;
    });
    expect((await service.unarchive(workspaceId)).success).toBe(false);
    await editProject((project) => {
      project.trusted = true;
    });
    const previous = process.env.XUM_DISABLE_PROJECT_AUTOMATION;
    try {
      process.env.XUM_DISABLE_PROJECT_AUTOMATION = "1";
      await harness.extensionMetadata.updateRecency(workspaceId, Date.now() - 2 * 60 * 60 * 1000);
      await hook("cleanup", "touch generated");
      expect((await service.runKeptWorktreeCleanup(workspaceId)).success).toBe(false);
      expect((await service.unarchive(workspaceId)).success).toBe(false);
      expect(row()?.cleanupStatus).toBe("pending-reinit");
      expect(await Bun.file(generated()).exists()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.XUM_DISABLE_PROJECT_AUTOMATION;
      else process.env.XUM_DISABLE_PROJECT_AUTOMATION = previous;
    }
    const init = path.join(checkout, ".xum/init");
    const outside = path.join(projectPath, "outside");
    await fs.rename(init, outside);
    await fs.symlink(outside, init);
    expect((await service.unarchive(workspaceId)).success).toBe(false);
    expect(await Bun.file(generated()).exists()).toBe(false);
    await fs.unlink(init);
    await fs.rename(outside, init);
    expect(await service.unarchive(workspaceId)).toEqual(Ok(undefined));
    expect(await fs.readFile(generated(), "utf8")).toBe("restored\n");
  }, 15_000);

  test("failed cleanup keeps archive successful; init failure survives restart and retry restores once before activation", async () => {
    const { service, initStateManager } = harness;
    await editProject((project) => {
      project.worktreeCleanupMode = "on-archive";
    });
    await hook("cleanup", "rm generated\nexit 17");
    await hook("init", "exit 23");
    expect(await service.archive(workspaceId)).toEqual(Ok({ kind: "archived" }));
    expect(await Bun.file(generated()).exists()).toBe(false);
    expect(row()?.cleanupStatus).toBe("pending-reinit");
    await editProject((project) => {
      project.worktreeCleanupMode = "idle";
      project.idleCleanupHours = 1;
    });
    await harness.extensionMetadata.updateRecency(workspaceId, Date.now() - 2 * 60 * 60 * 1000);
    await hook("cleanup", "touch generated");
    expect((await service.runKeptWorktreeCleanup(workspaceId, "idle")).success).toBe(false);
    expect(await Bun.file(generated()).exists()).toBe(false);
    const failed = await service.unarchive(workspaceId);
    expect(failed.success).toBe(false);
    expect((await initStateManager.readInitStatus(workspaceId))?.exitCode).toBe(23);
    expect(service.getWorkflowArchiveRefusal(workspaceId)).not.toBeNull();
    expect(row()?.cleanupStatus).toBe("pending-reinit");

    const config = await createTestConfig(harness.rootDir);
    const nextInit = new InitStateManager(config);
    const restarted = createWorkspaceServiceForTest({ config, initStateManager: nextInit });
    const activation: Array<{ archived: boolean; pending: boolean }> = [];
    nextInit.on("init-end", () => {
      activation.push({
        archived: restarted.getWorkflowArchiveRefusal(workspaceId) !== null,
        pending: findWorkspaceInConfig(config, workspaceId)?.cleanupStatus === "pending-reinit",
      });
    });
    await hook("init", "echo restored >> generated");
    const terminal = await workspaceUseLeasesFor(harness.config).hold(workspaceId, "terminal");
    try {
      expect((await restarted.unarchive(workspaceId)).success).toBe(false);
      expect(await Bun.file(generated()).exists()).toBe(false);
    } finally {
      await terminal.release();
    }
    expect(await restarted.unarchive(workspaceId)).toEqual(Ok(undefined));
    expect(activation).toEqual([{ archived: true, pending: true }]);
    expect(restarted.getWorkflowArchiveRefusal(workspaceId)).toBeNull();
    expect(findWorkspaceInConfig(config, workspaceId)?.cleanupStatus).toBeUndefined();
    expect(await restarted.unarchive(workspaceId)).toEqual(Ok(undefined));
    expect(await fs.readFile(generated(), "utf8")).toBe("restored\n");
  }, 15_000);
});
