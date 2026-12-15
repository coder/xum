import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as path from "node:path";

import type { Config, Workspace as WorkspaceConfigEntry } from "@/node/config";
import { Err, Ok } from "@/common/types/result";
import type { TaskService } from "@/node/services/taskService";
import {
  createTaskServiceStack,
  createTestProject,
  findWorkspaceInConfig,
  saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";

/**
 * Removal moves the workspaces a removed creator made up to its own creator (#8700). A shared
 * workspace (task(kind: "workspace"), isolation "none") borrows its checkout from its creator
 * chain, so such a move would change its lender to a workspace whose checkout it does not live
 * in. That never happens: removal of a lender is refused first while the shared workspace exists,
 * archived or not (#8695). The calibration shows the move the refusal prevents.
 */

const GRAND_ID = "grand";
const CREATOR_ID = "creator";

describe("a shared workspace's lender across removals", () => {
  let cleanupFixture: () => Promise<void>;
  let config: Config;
  let workspaceService: WorkspaceService;
  let taskService: TaskService;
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
    // "creator" is a workspace that "grand" created with its own checkout.
    await saveWorkspaces(
      config,
      projectPath,
      [row(GRAND_ID), row(CREATOR_ID, { creatorWorkspaceId: GRAND_ID })],
      testTaskSettings()
    );
    const aiService = createMockAIService({
      getWorkspaceMetadata: mock(async (workspaceId: string) => {
        const metadata = await config.getWorkspaceMetadataById(workspaceId);
        return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
      }),
    });
    workspaceService = createWorkspaceServiceForTest({
      config,
      historyService: fixture.historyService,
      aiService,
    });
    ({ taskService } = createTaskServiceStack(config, {
      historyService: fixture.historyService,
      workspaceService: workspaceService as unknown as WorkspaceHost,
    }));
    workspaceService.setAgentTaskIntegration(
      taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
    );
  });

  afterEach(async () => {
    checkouts.clear();
    mock.restore();
    await cleanupFixture();
  });

  /** A workspace in the owner's checkout, made the way task(isolation: "none") makes it. */
  async function shareCheckout(ownerWorkspaceId: string): Promise<string> {
    const created = await workspaceService.createSharedCheckout(ownerWorkspaceId, {
      title: `Shared from ${ownerWorkspaceId}`,
      tags: {},
      trunkBranch: CREATOR_ID,
      defaultUnrelatedConsent: "none",
      delegatedCreation: { handleId: `wst_${ownerWorkspaceId}`, ownerWorkspaceId },
    });
    if (!created.success) throw new Error(created.error);
    return created.data.metadata.id;
  }

  function linkOf(workspaceId: string) {
    const row = findWorkspaceInConfig(config, workspaceId);
    return { creatorWorkspaceId: row?.creatorWorkspaceId, path: row?.path };
  }

  test("the calibration: a removal that skipped the refusal would move the shared workspace", async () => {
    const sharedId = await shareCheckout(CREATOR_ID);
    expect(linkOf(sharedId)).toEqual({
      creatorWorkspaceId: CREATOR_ID,
      path: checkouts.get(CREATOR_ID),
    });

    // Config.removeWorkspace alone, without WorkspaceService.remove's refusals.
    expect(await config.removeWorkspace(CREATOR_ID)).toEqual([sharedId]);
    expect(linkOf(sharedId).creatorWorkspaceId).toBe(GRAND_ID);
  });

  test.each([
    { force: false, archived: false },
    { force: true, archived: false },
    { force: false, archived: true },
    { force: true, archived: true },
  ])(
    "removing its lender is refused before the move (force=$force, archived=$archived)",
    async ({ force, archived }) => {
      const sharedId = await shareCheckout(CREATOR_ID);
      if (archived) expect((await workspaceService.archive(sharedId)).success).toBe(true);
      const before = linkOf(sharedId);

      const removed = await workspaceService.remove(CREATOR_ID, force);

      expect(removed.success).toBe(false);
      expect(removed.success ? "" : removed.error).toContain(sharedId);
      expect(findWorkspaceInConfig(config, CREATOR_ID)).toBeDefined();
      expect(linkOf(sharedId)).toEqual(before);
      expect(before).toEqual({ creatorWorkspaceId: CREATOR_ID, path: checkouts.get(CREATOR_ID) });
    }
  );

  test("a shared creator in the middle of the chain is never removed under the workspace it made", async () => {
    // "middle" shares the creator's checkout and made "leaf", which shares it too.
    const middleId = await shareCheckout(CREATOR_ID);
    const leafId = await shareCheckout(middleId);
    expect(linkOf(leafId)).toEqual({
      creatorWorkspaceId: middleId,
      path: checkouts.get(CREATOR_ID),
    });

    for (const lenderId of [middleId, CREATOR_ID]) {
      const removed = await workspaceService.remove(lenderId, true);
      expect(removed.success).toBe(false);
      expect(removed.success ? "" : removed.error).toContain(leafId);
    }
    expect(linkOf(leafId)).toEqual({
      creatorWorkspaceId: middleId,
      path: checkouts.get(CREATOR_ID),
    });
    expect(linkOf(middleId).creatorWorkspaceId).toBe(CREATOR_ID);
  });
});
