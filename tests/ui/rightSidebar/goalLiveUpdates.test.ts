/**
 * #8454: with the Goal tab open, a change another client makes to this workspace's goal board
 * or goal defaults shows up without a reload, as a change to the goal itself already does.
 */

import "../dom";

import { fireEvent, waitFor } from "@testing-library/react";

import {
  cleanupTestEnvironment,
  createTestEnvironment,
  preloadTestModules,
  type TestEnvironment,
} from "../../ipc/setup";
import {
  cleanupTempGitRepo,
  createTempGitRepo,
  generateBranchName,
  trustProject,
} from "../../ipc/helpers";

import { detectDefaultTrunkBranch } from "@/node/git";
import {
  getRightSidebarCollapsedKey,
  RIGHT_SIDEBAR_TAB_KEY,
  getRightSidebarLayoutKey,
} from "@/common/constants/storage";
import { updatePersistedState } from "@/browser/hooks/usePersistedState";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";

import { installDom } from "../dom";
import { cleanupView, setupWorkspaceView } from "../helpers";
import { renderApp, type RenderedApp } from "../renderReviewPanel";

interface GoalTabScenario {
  env: TestEnvironment;
  workspace: FrontendWorkspaceMetadata;
  view: RenderedApp;
}

/** Opens the Goal tab of a fresh workspace (no goal set), after `setup` ran against it. */
async function withGoalTabOpen(
  setup: (env: TestEnvironment, workspaceId: string) => Promise<void>,
  run: (scenario: GoalTabScenario) => Promise<void>
): Promise<void> {
  const env = await createTestEnvironment();
  const repoPath = await createTempGitRepo();
  let view: RenderedApp | undefined;
  let cleanupDom: (() => void) | undefined;
  let workspaceId: string | undefined;
  try {
    await trustProject(env, repoPath);
    const created = await env.orpc.workspace.create({
      projectPath: repoPath,
      branchName: generateBranchName("goal-live"),
      trunkBranch: await detectDefaultTrunkBranch(repoPath),
    });
    if (!created.success) throw new Error(`create failed: ${created.error}`);
    const workspace = created.metadata;
    workspaceId = workspace.id;
    await setup(env, workspace.id);

    cleanupDom = installDom();
    updatePersistedState(getRightSidebarCollapsedKey(workspace.id), false);
    updatePersistedState(RIGHT_SIDEBAR_TAB_KEY, "goal");
    updatePersistedState(getRightSidebarLayoutKey(workspace.id), null);
    view = renderApp({ apiClient: env.orpc, metadata: workspace });
    await setupWorkspaceView(view, workspace, workspace.id);
    const rendered = view;
    await waitFor(
      () => {
        const goalTab = rendered.container.querySelector<HTMLElement>(
          '[role="tab"][aria-controls*="goal"]'
        );
        if (!goalTab) throw new Error("Goal tab not found");
        fireEvent.click(goalTab);
        if (!rendered.container.querySelector('[aria-label="Goal objective"]')) {
          throw new Error("Goal create form not shown");
        }
      },
      { timeout: 10_000 }
    );
    await run({ env, workspace, view: rendered });
  } finally {
    if (view && cleanupDom) await cleanupView(view, cleanupDom);
    else cleanupDom?.();
    if (workspaceId) {
      try {
        await env.orpc.workspace.remove({ workspaceId, options: { force: true } });
      } catch {
        // Best-effort cleanup.
      }
    }
    await cleanupTestEnvironment(env);
    await cleanupTempGitRepo(repoPath);
  }
}

/** The board's section headers as shown, e.g. ["Upcoming (0)", "Archived (1)"]. */
function sectionHeaders(view: RenderedApp): string[] {
  return Array.from(view.container.querySelectorAll("section > button[aria-expanded]")).map(
    (button) => (button.textContent ?? "").replace(/\s+/g, " ").trim()
  );
}

describe("Goal tab follows changes from another client (UI)", () => {
  beforeAll(async () => {
    await preloadTestModules();
  });

  test("a goal revived by another client leaves Archived without a reload", async () => {
    let archivedGoalId = "";
    await withGoalTabOpen(
      async (env, workspaceId) => {
        const queued = await env.orpc.workspace.addUpcomingGoal({
          workspaceId,
          objective: "Revive me from the phone",
        });
        archivedGoalId = queued.goalId;
        await env.orpc.workspace.archiveGoal({ workspaceId, goalId: archivedGoalId });
      },
      async ({ env, workspace, view }) => {
        await waitFor(() => {
          expect(sectionHeaders(view)).toContain("Archived(1)");
        });

        await env.orpc.workspace.reviveArchivedGoal({
          workspaceId: workspace.id,
          goalId: archivedGoalId,
        });

        await waitFor(
          () => {
            const headers = sectionHeaders(view);
            expect(headers).toContain("Upcoming(1)");
            expect(headers.some((header) => header.startsWith("Archived"))).toBe(false);
          },
          { timeout: 5_000 }
        );
      }
    );
  }, 60_000);

  test("goal defaults changed by another client update the create form without a reload", async () => {
    await withGoalTabOpen(
      async () => {},
      async ({ env, workspace, view }) => {
        const turnCapInput = () =>
          view.container.querySelector<HTMLInputElement>('[aria-label="Goal turn cap"]');
        await waitFor(() => {
          expect(turnCapInput()?.placeholder).toBe("no cap (default)");
        });

        const result = await env.orpc.workspace.goalDefaults.set({
          workspaceId: workspace.id,
          defaultBudgetCents: null,
          defaultTurnCap: 7,
          alwaysRequireExplicitBudget: null,
        });
        expect(result.success).toBe(true);

        await waitFor(
          () => {
            expect(turnCapInput()?.placeholder).toBe("7 (default)");
          },
          { timeout: 5_000 }
        );
      }
    );
  }, 60_000);
});
