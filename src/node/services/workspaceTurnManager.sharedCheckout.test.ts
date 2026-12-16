import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { configFilePath, type Config, type Workspace } from "@/node/config";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import { Ok, type Result } from "@/common/types/result";
import {
  DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
  type WorktreeArchiveBehavior,
} from "@/common/config/worktreeArchiveBehavior";
import { createCoderArchiveHook } from "@/node/runtime/coderLifecycleHooks";
import { createWorktreeArchiveHook } from "@/node/runtime/worktreeLifecycleHooks";
import type { CoderService } from "@/node/services/coderService";
import { WorkspaceLifecycleHooks } from "@/node/services/workspaceLifecycleHooks";
import { WorktreeArchiveSnapshotService } from "@/node/services/worktreeArchiveSnapshotService";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import type { WorkspaceService } from "@/node/services/workspaceService";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import {
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "@/node/services/workspaceService.testHarness";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";
import {
  createTestProject,
  saveWorkspaces,
  stubStableIds,
} from "@/node/services/taskService.testHarness";

/**
 * task(kind: "workspace", isolation: "none") against a real WorkspaceService and a real git
 * worktree, with the archive hook production registers: the target shares its creator's checkout,
 * and no way of removing the target deletes that checkout or its branch. Only the send is stubbed,
 * as no model runs here.
 */

const OWNER_ID = "owner-shared";
const OWNER_BRANCH = "owner-branch";

/** The real service, with sends accepted and recorded instead of streamed. */
function hostWithAcceptedSends(service: WorkspaceService): {
  host: WorkspaceHost;
  sendMessage: ReturnType<typeof mock>;
} {
  const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
    const internal = args[3] as { onAccepted?: () => Promise<void> | void } | undefined;
    await internal?.onAccepted?.();
    return Ok(undefined);
  });
  const host = new Proxy(service, {
    get(target, property) {
      if (property === "sendMessage") return sendMessage;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  }) as unknown as WorkspaceHost;
  return { host, sendMessage };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

describe("task(kind: workspace) with isolation none", () => {
  let harness: WorkspaceServiceHarness;
  let config: Config;
  let projectPath: string;
  let ownerPath: string;

  beforeEach(async () => {
    harness = await createWorkspaceServiceHarness();
    config = harness.config;
    const hooks = new WorkspaceLifecycleHooks();
    hooks.registerAfterArchive(
      createWorktreeArchiveHook({
        getWorktreeArchiveBehavior: () =>
          config.loadConfigOrDefault().worktreeArchiveBehavior ?? DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
      })
    );
    harness.service.setWorkspaceLifecycleHooks(hooks);
    projectPath = await createTestProject(config.rootDir);
    const runtimeConfig = { type: "worktree" as const, srcBaseDir: config.srcDir };
    const runtime = runtimeFactory.createRuntime(runtimeConfig, { projectPath });
    const created = await runtime.createWorkspace({
      projectPath,
      branchName: OWNER_BRANCH,
      trunkBranch: "main",
      directoryName: "owner",
      initLogger: {
        logStep: () => undefined,
        logStdout: () => undefined,
        logStderr: () => undefined,
        logComplete: () => undefined,
        enterHookPhase: () => undefined,
      },
    });
    expect(created.success).toBe(true);
    ownerPath = runtime.getWorkspacePath(projectPath, "owner");
    // Uncommitted work in the owner's checkout: a shared target sees it, and nothing may lose it.
    await fsPromises.writeFile(path.join(ownerPath, "draft.txt"), "uncommitted");
    await saveWorkspaces(config, projectPath, [
      {
        id: OWNER_ID,
        name: "owner",
        path: ownerPath,
        runtimeConfig,
        createdAt: "2026-12-15T00:00:00.000Z",
      },
    ]);
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  function startManager(): {
    manager: WorkspaceTurnManager;
    sendMessage: ReturnType<typeof mock>;
  } {
    const { host, sendMessage } = hostWithAcceptedSends(harness.service);
    const { taskService } = createWorkspaceTurnManagerHarness(config, { workspaceService: host });
    return { manager: taskService, sendMessage };
  }

  async function createSharedTarget(
    manager: WorkspaceTurnManager,
    options: { disposable?: boolean } = {}
  ): Promise<{ taskId: string; workspaceId: string }> {
    const created = await manager.createWorkspaceTurn({
      ownerWorkspaceId: OWNER_ID,
      prompt: "Read the draft",
      title: "Reader",
      isolation: "none",
      workspace: { mode: "new", ...(options.disposable === true ? { disposable: true } : {}) },
    });
    if (!created.success) throw new Error(created.error);
    return created.data;
  }

  /** The owner's checkout, its uncommitted file and its branch are all still there. */
  function expectOwnerCheckoutIntact(checkoutPath = ownerPath): void {
    expect(existsSync(path.join(checkoutPath, "README.md"))).toBe(true);
    expect(existsSync(path.join(checkoutPath, "draft.txt"))).toBe(true);
    expect(git(projectPath, "branch", "--list", OWNER_BRANCH)).toContain(OWNER_BRANCH);
    expect(git(projectPath, "worktree", "list")).toContain(checkoutPath);
  }

  test("the new workspace works in its creator's checkout and creates none of its own", async () => {
    stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
    const { manager, sendMessage } = startManager();
    const worktreesBefore = git(projectPath, "worktree", "list");

    const target = await createSharedTarget(manager);

    const row = config.findWorkspace(target.workspaceId);
    expect(row?.workspacePath).toBe(ownerPath);
    const entry = config
      .loadConfigOrDefault()
      .projects.get(projectPath)
      ?.workspaces.find((workspace) => workspace.id === target.workspaceId);
    expect(entry).toMatchObject({ taskIsolation: "none", creatorWorkspaceId: OWNER_ID });
    expect(git(projectPath, "worktree", "list")).toBe(worktreesBefore);
    expect(sendMessage.mock.calls.map((call: unknown[]) => call[0])).toEqual([target.workspaceId]);
  });

  test.each([{ force: false }, { force: true }])(
    "removing the shared workspace keeps its creator's checkout (force=$force)",
    async ({ force }) => {
      stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
      const { manager } = startManager();
      const target = await createSharedTarget(manager);
      expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);

      const removed = await harness.service.remove(target.workspaceId, force);

      expect(removed.success).toBe(true);
      expect(config.findWorkspace(target.workspaceId)).toBeNull();
      expectOwnerCheckoutIntact();
    }
  );

  test.each<WorktreeArchiveBehavior>(["keep", "delete", "snapshot"])(
    "archiving the shared workspace keeps its creator's checkout (worktree archive behavior %s)",
    async (behavior) => {
      stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
      await config.editConfig((cfg) => ({ ...cfg, worktreeArchiveBehavior: behavior }));
      const { manager } = startManager();
      const target = await createSharedTarget(manager);
      expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);

      const archived = await harness.service.archive(target.workspaceId);

      expect(archived.success).toBe(true);
      expectOwnerCheckoutIntact();
    }
  );

  test("a disposable shared workspace removed when its turn ends keeps the checkout", async () => {
    stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
    const { manager } = startManager();
    const target = await createSharedTarget(manager, { disposable: true });
    expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);

    const interrupted = await manager.interruptWorkspaceTurn(OWNER_ID, target.taskId);

    expect(interrupted.success).toBe(true);
    expect(config.findWorkspace(target.workspaceId)).toBeNull();
    expectOwnerCheckoutIntact();
  });

  test("restart recovery of a disposable shared workspace keeps the checkout", async () => {
    stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
    const before = startManager();
    const target = await createSharedTarget(before.manager, { disposable: true });
    expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);
    // The process that ran the turn is gone: its live-owner lock goes with it.
    await (
      before.manager as unknown as { releaseTurnOwnerLock(handleId: string): Promise<void> }
    ).releaseTurnOwnerLock(target.taskId);

    const after = startManager();
    // A count starts the restart pass over disposable targets (the turn ran before this
    // manager started); the pass settles the turn it cannot continue (it has no anchor row
    // here), then removes its disposable target.
    await after.manager.countActiveWorkspaceTurns();
    await after.manager.redriveRestartedDisposableTurns();

    expect(config.findWorkspace(target.workspaceId)).toBeNull();
    expectOwnerCheckoutIntact();
  });

  test("the shared workspace follows its creator's rename, and removing it keeps the renamed checkout", async () => {
    stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
    const { manager } = startManager();
    const target = await createSharedTarget(manager);
    expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);

    const renamed = await harness.service.rename(OWNER_ID, "renamed-owner");
    expect(renamed.success).toBe(true);
    const renamedOwnerPath = config.findWorkspace(OWNER_ID)?.workspacePath;
    if (renamedOwnerPath == null) throw new Error("renamed owner is missing from config");
    expect(renamedOwnerPath).not.toBe(ownerPath);
    expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(renamedOwnerPath);

    const removed = await harness.service.remove(target.workspaceId, true);

    expect(removed.success).toBe(true);
    expectOwnerCheckoutIntact(renamedOwnerPath);
  });

  test("a shared workspace that another shared workspace works through is removed after it", async () => {
    stubStableIds(config, [
      "sharedhandle",
      "sharedturn",
      "sharedtarget",
      "nestedhandle",
      "nestedturn",
      "nestedtarget",
    ]);
    const { manager } = startManager();
    const middle = await createSharedTarget(manager);
    const nested = await manager.createWorkspaceTurn({
      ownerWorkspaceId: middle.workspaceId,
      prompt: "Read the draft too",
      title: "Nested reader",
      isolation: "none",
      workspace: { mode: "new" },
    });
    if (!nested.success) throw new Error(nested.error);
    expect(config.findWorkspace(nested.data.workspaceId)?.workspacePath).toBe(ownerPath);

    // The nested workspace reaches the owner's checkout only through the middle one.
    const refused = await harness.service.remove(middle.workspaceId, true);
    expect(refused.success ? "" : refused.error).toContain(nested.data.workspaceId);
    expect(config.findWorkspace(middle.workspaceId)).not.toBeNull();

    expect((await harness.service.remove(nested.data.workspaceId, true)).success).toBe(true);
    expect((await harness.service.remove(middle.workspaceId, true)).success).toBe(true);
    expectOwnerCheckoutIntact();
  });

  test("a shared workspace is unarchived only after the workspace whose checkout it works in, into the restored checkout", async () => {
    stubStableIds(config, ["sharedhandle", "sharedturn", "sharedtarget"]);
    await config.editConfig((cfg) => ({ ...cfg, worktreeArchiveBehavior: "snapshot" }));
    harness.service.setWorktreeArchiveSnapshotService(new WorktreeArchiveSnapshotService(config));
    const { manager } = startManager();
    const target = await createSharedTarget(manager);
    expect((await harness.service.archive(target.workspaceId)).success).toBe(true);
    // With no living borrower left, the owner's archive snapshots and removes its checkout. The
    // snapshot keeps no untracked file, so the user confirms losing draft.txt.
    const archived = await harness.service.archive(OWNER_ID, ["draft.txt"]);
    expect(archived.success ? archived.data : archived.error).toEqual({ kind: "archived" });
    expect(existsSync(ownerPath)).toBe(false);

    const refused = await harness.service.unarchive(target.workspaceId);
    expect(refused.success ? "" : refused.error).toContain(OWNER_ID);

    expect((await harness.service.unarchive(OWNER_ID)).success).toBe(true);
    expect((await harness.service.unarchive(target.workspaceId)).success).toBe(true);
    expect(config.findWorkspace(target.workspaceId)?.workspacePath).toBe(ownerPath);
    expect(existsSync(path.join(ownerPath, "README.md"))).toBe(true);
  });

  test("archiving the shared workspace of a dedicated Coder workspace neither stops nor deletes it, read as this build or an older one reads it", async () => {
    stubStableIds(config, ["coderhandle", "coderturn", "codertarget"]);
    const coderOwnerId = "coder-owner";
    await config.editConfig((cfg) => {
      cfg.projects.get(projectPath)?.workspaces.push({
        id: coderOwnerId,
        name: "coder-owner",
        path: "/home/coder/xum/repo/coder-owner",
        runtimeConfig: {
          type: "ssh",
          host: "coder://",
          srcBaseDir: "/home/coder/xum",
          coder: { workspaceName: "mux-coder-owner" },
        },
        createdAt: "2026-12-15T00:00:00.000Z",
      });
      return cfg;
    });
    const { manager } = startManager();
    const created = await manager.createWorkspaceTurn({
      ownerWorkspaceId: coderOwnerId,
      prompt: "Read the draft",
      title: "Reader",
      isolation: "none",
      workspace: { mode: "new" },
    });
    if (!created.success) throw new Error(created.error);
    expect(config.findWorkspace(created.data.workspaceId)?.workspacePath).toBe(
      "/home/coder/xum/repo/coder-owner"
    );
    const deleteWorkspace = mock(() => Promise.resolve());
    const stopWorkspace = mock(() => Promise.resolve(Ok(undefined)));
    const archiveHook = createCoderArchiveHook({
      coderService: {
        deleteWorkspace,
        stopWorkspace,
        getWorkspaceStatus: mock(() => Promise.resolve({ kind: "ok", status: "running" })),
      } as unknown as CoderService,
      getArchiveBehavior: () => "delete",
    });
    const targetMetadata = await config.getWorkspaceMetadataById(created.data.workspaceId);
    if (targetMetadata == null) throw new Error("shared target is missing from config");
    // Builds before #8688 (v0.32.5 among them) read the row's runtime as config.json stores it,
    // without the heal this build applies to every shared row, so the stored row must not own
    // the Coder workspace either.
    const stored = JSON.parse(
      await fsPromises.readFile(configFilePath(config.rootDir), "utf-8")
    ) as {
      projects: Array<[string, { workspaces: Workspace[] }]>;
    };
    const storedRow = stored.projects
      .flatMap(([, project]) => project.workspaces)
      .find((row) => row.id === created.data.workspaceId);
    if (storedRow?.runtimeConfig == null)
      throw new Error("shared target is missing from config.json");

    for (const workspaceMetadata of [
      targetMetadata,
      { ...targetMetadata, runtimeConfig: storedRow.runtimeConfig },
    ]) {
      for (const behavior of ["stop", "delete"] as const) {
        const archived = await archiveHook({
          workspaceId: created.data.workspaceId,
          workspaceMetadata,
          coderWorkspaceArchiveBehavior: behavior,
        });
        expect(archived.success).toBe(true);
      }
    }

    expect(deleteWorkspace).not.toHaveBeenCalled();
    expect(stopWorkspace).not.toHaveBeenCalled();
  });

  test.each([{ archived: false }, { archived: true }])(
    "restart recovery of a disposable owner keeps the checkout its shared workspace lives in (shared workspace archived=$archived)",
    async ({ archived }) => {
      stubStableIds(config, [
        "ownerhandle",
        "ownerturn",
        "lendertarget",
        "sharedhandle",
        "sharedturn",
        "sharedtarget",
      ]);
      const before = startManager();
      // A disposable workspace turn of the owner, which itself lends its checkout.
      const lender = await before.manager.createWorkspaceTurn({
        ownerWorkspaceId: OWNER_ID,
        prompt: "Draft it",
        title: "Drafter",
        workspace: { mode: "new", disposable: true },
      });
      if (!lender.success) throw new Error(lender.error);
      const lenderPath = config.findWorkspace(lender.data.workspaceId)?.workspacePath;
      if (lenderPath == null) throw new Error("the disposable owner is missing from config");
      const borrower = await before.manager.createWorkspaceTurn({
        ownerWorkspaceId: lender.data.workspaceId,
        prompt: "Read the draft",
        title: "Reader",
        isolation: "none",
        workspace: { mode: "new" },
      });
      if (!borrower.success) throw new Error(borrower.error);
      expect(config.findWorkspace(borrower.data.workspaceId)?.workspacePath).toBe(lenderPath);
      if (archived) {
        expect((await harness.service.archive(borrower.data.workspaceId)).success).toBe(true);
      }
      await (
        before.manager as unknown as { releaseTurnOwnerLock(handleId: string): Promise<void> }
      ).releaseTurnOwnerLock(lender.data.taskId);

      // The next process settles the disposable owner's turn and tries to remove it.
      const after = startManager();
      await after.manager.countActiveWorkspaceTurns();

      expect(config.findWorkspace(lender.data.workspaceId)?.workspacePath).toBe(lenderPath);
      expect(config.findWorkspace(borrower.data.workspaceId)?.workspacePath).toBe(lenderPath);
      expect(existsSync(path.join(lenderPath, "README.md"))).toBe(true);
    }
  );
});
