import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import {
  DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
  type WorktreeArchiveBehavior,
} from "@/common/config/worktreeArchiveBehavior";
import { Err, Ok } from "@/common/types/result";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { createWorktreeArchiveHook } from "@/node/runtime/worktreeLifecycleHooks";
import { HistoryService } from "@/node/services/historyService";
import {
  createTaskServiceStack,
  createTestConfig,
  createTestProject,
  findWorkspaceInConfig,
  saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { WorkspaceLifecycleHooks } from "@/node/services/workspaceLifecycleHooks";
import { WorktreeArchiveSnapshotService } from "@/node/services/worktreeArchiveSnapshotService";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";
import { workspaceUseLeasesFor } from "@/node/services/workspaceUseLeases";

/**
 * A task(kind: "workspace") target with isolation "none" lives in its owner's checkout. Removing
 * the owner, or deleting its archived worktree, is refused while the target exists, archived or
 * not. Archiving the owner archives the target first, and is refused if a target still lives when
 * it would delete the checkout. Each refusal names the target. Real git worktrees, a real
 * TaskService for the sub-agent cascades, and the archive hook production registers.
 */

const LENDER_ID = "lender";
const ROOT_ID = "root";
const CHILD_ID = "child";

/** One backend on a config: its WorkspaceService, the TaskService cascades, the archive hook. */
function createBackend(config: Config, historyService: HistoryService): WorkspaceService {
  const aiService = createMockAIService({
    getWorkspaceMetadata: mock(async (workspaceId: string) => {
      const metadata = await config.getWorkspaceMetadataById(workspaceId);
      return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
    }),
  });
  const workspaceService = createWorkspaceServiceForTest({ config, historyService, aiService });
  const { taskService } = createTaskServiceStack(config, {
    historyService,
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  workspaceService.setAgentTaskIntegration(
    taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
  );
  const hooks = new WorkspaceLifecycleHooks();
  hooks.registerAfterArchive(
    createWorktreeArchiveHook({
      getWorktreeArchiveBehavior: () =>
        config.loadConfigOrDefault().worktreeArchiveBehavior ?? DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
    })
  );
  workspaceService.setWorkspaceLifecycleHooks(hooks);
  return workspaceService;
}

describe("the owner of a living shared workspace", () => {
  let cleanupFixture: () => Promise<void>;
  let config: Config;
  let workspaceService: WorkspaceService;
  const checkouts = new Map<string, string>();

  beforeEach(async () => {
    const fixture = await createTestHistoryService();
    cleanupFixture = fixture.cleanup;
    config = fixture.config;
    const projectPath = await createTestProject(fixture.tempDir, "repo");
    const srcBaseDir = path.join(fixture.tempDir, "src");
    const row = (id: string, extra: Partial<WorkspaceConfigEntry> = {}): WorkspaceConfigEntry => {
      const checkout = path.join(srcBaseDir, "repo", id);
      execFileSync("git", ["worktree", "add", "-q", "-b", id, checkout], { cwd: projectPath });
      checkouts.set(id, checkout);
      return {
        id,
        name: id,
        path: checkout,
        runtimeConfig: { type: "worktree", srcBaseDir },
        createdAt: "2026-12-15T00:00:00.000Z",
        ...extra,
      };
    };
    await saveWorkspaces(
      config,
      projectPath,
      [
        row(LENDER_ID),
        row(ROOT_ID),
        row(CHILD_ID, {
          parentWorkspaceId: ROOT_ID,
          creatorWorkspaceId: ROOT_ID,
          agentType: "exec",
          agentId: "exec",
          taskStatus: "reported",
          taskModelString: "anthropic:claude-opus-5-5",
        }),
      ],
      testTaskSettings()
    );
    workspaceService = createBackend(config, fixture.historyService);
  });

  afterEach(async () => {
    checkouts.clear();
    mock.restore();
    await cleanupFixture();
  });

  /** A workspace in the owner's checkout, made the way task(isolation: "none") makes it. */
  async function lendCheckout(ownerWorkspaceId: string): Promise<string> {
    const created = await workspaceService.createSharedCheckout(ownerWorkspaceId, {
      title: "Reader",
      tags: {},
      trunkBranch: ownerWorkspaceId,
      defaultUnrelatedConsent: "none",
      delegatedCreation: { handleId: `wst_${ownerWorkspaceId}`, ownerWorkspaceId },
    });
    if (!created.success) throw new Error(created.error);
    expect(created.data.metadata.namedWorkspacePath).toBe(checkouts.get(ownerWorkspaceId) ?? "");
    return created.data.metadata.id;
  }

  async function setArchiveBehavior(behavior: WorktreeArchiveBehavior): Promise<void> {
    await config.editConfig((cfg) => ({ ...cfg, worktreeArchiveBehavior: behavior }));
  }

  function expectCheckoutIntact(workspaceId: string): void {
    expect(existsSync(path.join(checkouts.get(workspaceId) ?? "", "README.md"))).toBe(true);
  }

  test.each([
    { force: false, archived: false },
    { force: true, archived: false },
    { force: false, archived: true },
    { force: true, archived: true },
  ])(
    "removing it is refused and names the shared workspace (force=$force, shared workspace archived=$archived)",
    async ({ force, archived }) => {
      const borrowerId = await lendCheckout(LENDER_ID);
      if (archived) expect((await workspaceService.archive(borrowerId)).success).toBe(true);

      const removed = await workspaceService.remove(LENDER_ID, force);

      expect(removed.success).toBe(false);
      expect(removed.success ? "" : removed.error).toContain(borrowerId);
      expect(findWorkspaceInConfig(config, LENDER_ID)?.pendingRemoval).toBeUndefined();
      expectCheckoutIntact(LENDER_ID);
    }
  );

  function isArchived(workspaceId: string): boolean {
    const row = findWorkspaceInConfig(config, workspaceId);
    return isWorkspaceArchived(row?.archivedAt, row?.unarchivedAt);
  }

  // The cascade archives the shared workspace first, so nothing works in the checkout any more
  // when its owner's archive deletes it.
  test.each<WorktreeArchiveBehavior>(["delete", "snapshot"])(
    "archiving it with the %s behavior archives its shared workspace first, then deletes the checkout",
    async (behavior) => {
      await setArchiveBehavior(behavior);
      workspaceService.setWorktreeArchiveSnapshotService(
        new WorktreeArchiveSnapshotService(config)
      );
      const borrowerId = await lendCheckout(LENDER_ID);

      const archived = await workspaceService.archive(LENDER_ID);

      expect(archived).toEqual(Ok({ kind: "archived" }));
      expect([LENDER_ID, borrowerId].map(isArchived)).toEqual([true, true]);
      expect(existsSync(checkouts.get(LENDER_ID) ?? "")).toBe(false);
    }
  );

  test("a snapshot archive of it and its shared workspace restores both, the owner first", async () => {
    await setArchiveBehavior("snapshot");
    workspaceService.setWorktreeArchiveSnapshotService(new WorktreeArchiveSnapshotService(config));
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(LENDER_ID)).success).toBe(true);

    const early = await workspaceService.unarchive(borrowerId);
    expect(early.success ? "" : early.error).toContain(LENDER_ID);

    expect(await workspaceService.unarchive(LENDER_ID)).toEqual(Ok(undefined));
    expect(await workspaceService.unarchive(borrowerId)).toEqual(Ok(undefined));
    expect([LENDER_ID, borrowerId].map(isArchived)).toEqual([false, false]);
    expectCheckoutIntact(LENDER_ID);
  });

  test("archiving it with the keep behavior archives it with its shared workspace and keeps the checkout", async () => {
    await setArchiveBehavior("keep");
    const borrowerId = await lendCheckout(LENDER_ID);

    const archived = await workspaceService.archive(LENDER_ID);

    expect(archived.success).toBe(true);
    // The creator tree's cascade (#8700) archives the workspace the owner created.
    const borrower = findWorkspaceInConfig(config, borrowerId);
    expect(isWorkspaceArchived(borrower?.archivedAt, borrower?.unarchivedAt)).toBe(true);
    expectCheckoutIntact(LENDER_ID);
  });

  test("deleting the checkout of the archived owner is refused while its shared workspace is archived too", async () => {
    await setArchiveBehavior("keep");
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(borrowerId)).success).toBe(true);
    expect((await workspaceService.archive(LENDER_ID)).success).toBe(true);

    const deleted = await workspaceService.deleteWorktree(LENDER_ID);

    expect(deleted.success).toBe(false);
    expect(deleted.success ? "" : deleted.error).toContain(borrowerId);
    expectCheckoutIntact(LENDER_ID);
  });

  test("deleting the checkout of the archived owner is refused", async () => {
    await setArchiveBehavior("keep");
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(LENDER_ID)).success).toBe(true);

    const deleted = await workspaceService.deleteWorktree(LENDER_ID);

    expect(deleted.success).toBe(false);
    expect(deleted.success ? "" : deleted.error).toContain(borrowerId);
    expectCheckoutIntact(LENDER_ID);
  });

  test.each([{ archived: false }, { archived: true }])(
    "a sub-agent removal cascade stops at a sub-agent whose checkout is lent (shared workspace archived=$archived)",
    async ({ archived }) => {
      const borrowerId = await lendCheckout(CHILD_ID);
      if (archived) expect((await workspaceService.archive(borrowerId)).success).toBe(true);

      const removed = await workspaceService.remove(ROOT_ID, true, {
        acknowledgedDescendantIds: [CHILD_ID],
      });

      expect(removed.success).toBe(false);
      expect(removed.success ? "" : removed.error).toContain(borrowerId);
      expect(findWorkspaceInConfig(config, CHILD_ID)).toBeDefined();
      expect(findWorkspaceInConfig(config, borrowerId)).toBeDefined();
      expectCheckoutIntact(CHILD_ID);
    }
  );

  test("a delete archive cascade covers a sub-agent whose checkout is lent, and its shared workspace", async () => {
    await setArchiveBehavior("delete");
    const borrowerId = await lendCheckout(CHILD_ID);

    const archived = await workspaceService.archive(ROOT_ID);

    expect(archived).toEqual(Ok({ kind: "archived" }));
    expect([ROOT_ID, CHILD_ID, borrowerId].map(isArchived)).toEqual([true, true, true]);
    expect(existsSync(checkouts.get(CHILD_ID) ?? "")).toBe(false);
  });

  test("after a delete archive and an unarchive of its owner, an archived shared workspace stays archived instead of unarchiving into the deleted checkout", async () => {
    await setArchiveBehavior("delete");
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(borrowerId)).success).toBe(true);
    // With no living borrower, the owner's delete archive removes the checkout they shared.
    expect((await workspaceService.archive(LENDER_ID)).success).toBe(true);
    expect(existsSync(checkouts.get(LENDER_ID) ?? "")).toBe(false);
    expect((await workspaceService.unarchive(LENDER_ID)).success).toBe(true);

    const unarchived = await workspaceService.unarchive(borrowerId);

    expect(unarchived.success).toBe(false);
    expect(unarchived.success ? "" : unarchived.error).toContain(LENDER_ID);
    const borrower = findWorkspaceInConfig(config, borrowerId);
    expect(isWorkspaceArchived(borrower?.archivedAt, borrower?.unarchivedAt)).toBe(true);
  });

  test("an unarchive that another backend's delete archive of the owner overtakes before its lease stays archived", async () => {
    await setArchiveBehavior("delete");
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(borrowerId)).success).toBe(true);
    const otherConfig = await createTestConfig(config.rootDir);
    const otherBackend = createBackend(otherConfig, new HistoryService(otherConfig));
    // The other backend archives the owner after this unarchive checked it and before its lease.
    const leases = workspaceUseLeasesFor(config);
    const hold = leases.hold.bind(leases);
    let otherArchive: Awaited<ReturnType<WorkspaceService["archive"]>> | undefined;
    spyOn(leases, "hold").mockImplementation(async (workspaceId, kind) => {
      if (workspaceId === borrowerId && kind === "unarchive" && otherArchive == null) {
        otherArchive = await otherBackend.archive(LENDER_ID);
      }
      return hold(workspaceId, kind);
    });

    const unarchived = await workspaceService.unarchive(borrowerId);

    expect(otherArchive?.success).toBe(true);
    expect(existsSync(checkouts.get(LENDER_ID) ?? "")).toBe(false);
    expect(unarchived.success).toBe(false);
    expect(unarchived.success ? "" : unarchived.error).toContain(LENDER_ID);
    const borrower = findWorkspaceInConfig(config, borrowerId);
    expect(isWorkspaceArchived(borrower?.archivedAt, borrower?.unarchivedAt)).toBe(true);
    expect(leases.heldCount(borrowerId)).toBe(0);
  });

  test("a delete archive of the owner is refused when another backend unarchives the shared workspace before the archive's gate", async () => {
    await setArchiveBehavior("delete");
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.archive(borrowerId)).success).toBe(true);
    const otherConfig = await createTestConfig(config.rootDir);
    const otherBackend = createBackend(otherConfig, new HistoryService(otherConfig));
    // The other backend unarchives it after this archive counted it as archived, before the gate.
    const leases = workspaceUseLeasesFor(config);
    const acquireMutationGate = leases.acquireMutationGate.bind(leases);
    let otherUnarchive: Awaited<ReturnType<WorkspaceService["unarchive"]>> | undefined;
    spyOn(leases, "acquireMutationGate").mockImplementation(async (workspaceIds, options) => {
      if (workspaceIds.includes(LENDER_ID) && otherUnarchive == null) {
        otherUnarchive = await otherBackend.unarchive(borrowerId);
      }
      return acquireMutationGate(workspaceIds, options);
    });

    const archived = await workspaceService.archive(LENDER_ID);

    expect(otherUnarchive?.success).toBe(true);
    expect(archived.success).toBe(false);
    expect(archived.success ? "" : archived.error).toContain(borrowerId);
    expect(findWorkspaceInConfig(config, LENDER_ID)?.archivedAt).toBeUndefined();
    expectCheckoutIntact(LENDER_ID);
  });

  test("once the shared workspace is removed, its owner and checkout can be removed", async () => {
    const borrowerId = await lendCheckout(LENDER_ID);
    expect((await workspaceService.remove(borrowerId, false)).success).toBe(true);

    const removed = await workspaceService.remove(LENDER_ID, false);

    expect(removed.success).toBe(true);
    expect(existsSync(checkouts.get(LENDER_ID) ?? "")).toBe(false);
  });
});
