/**
 * Integration tests for the git init banner on the New Workspace screen.
 *
 * Tests cover:
 * - Banner appears when project is not a git repository
 * - Banner does not appear for git repositories
 * - Clicking "Run git init" initializes the repo and refreshes branch list
 * - An untrusted project is trusted (after the user confirms) before git init runs
 * - A sub-project's parent, the owner of its trust, is the project trusted
 */

import "../dom";
import { fireEvent, waitFor } from "@testing-library/react";

import { shouldRunIntegrationTests } from "../../testUtils";
import { installDom } from "../dom";
import { renderApp } from "../renderReviewPanel";
import { cleanupView, openProjectCreationView } from "../helpers";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import type { ProjectConfig } from "@/node/config";
import { expandProjects } from "@/browser/stories/helpers/uiState";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";

const describeIntegration = shouldRunIntegrationTests() ? describe : describe.skip;

/** Helper to create a project config for a path with no workspaces */

function projectWithNoWorkspaces(path: string, trusted?: boolean): [string, ProjectConfig] {
  return [path, { workspaces: [], trusted }];
}

const NON_GIT_PROJECT = "/Users/dev/non-git-project";

const NON_GIT_SUB_PROJECT = `${NON_GIT_PROJECT}/packages/app`;

/**
 * The creation view of an untrusted non-git project, with every git init call recorded as the
 * server sees trust: a sub-project inherits its parent's.
 */
async function renderUntrustedNonGitProject(
  openPath: string = NON_GIT_PROJECT,
  extraProjects: [string, ProjectConfig][] = []
) {
  const projects = new Map([projectWithNoWorkspaces(NON_GIT_PROJECT), ...extraProjects]);
  const gitInitCalls: { trusted: boolean }[] = [];
  expandProjects([NON_GIT_PROJECT]);
  const client = createMockORPCClient({
    projects,
    workspaces: [],
    listBranches: async () =>
      gitInitCalls.length > 0
        ? { branches: ["main"], recommendedTrunk: "main" }
        : { branches: [], recommendedTrunk: null },
    gitInit: async (input) => {
      const ownerPath = projects.get(input.projectPath)?.parentProjectPath ?? input.projectPath;
      gitInitCalls.push({ trusted: projects.get(ownerPath)?.trusted === true });
      return { success: true };
    },
  });
  // The sidebar lists no sub-project row, but a /project?path= link opens a sub-project's page.
  if (openPath !== NON_GIT_PROJECT) {
    window.history.replaceState(null, "", `/project?path=${encodeURIComponent(openPath)}`);
  }
  const view = renderApp({
    apiClient: client,
    metadata: {
      id: "test-ws",
      name: "test-workspace",
      projectPath: NON_GIT_PROJECT,
      projectName: "non-git-project",
      namedWorkspacePath: NON_GIT_PROJECT,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    },
  });
  await view.waitForReady();
  if (openPath === NON_GIT_PROJECT) await openProjectCreationView(view, openPath);
  return { view, projects, gitInitCalls };
}

async function clickRunGitInit(view: ReturnType<typeof renderApp>) {
  const button = await waitFor(
    () => {
      const el = view.container.querySelector<HTMLElement>('[data-testid="git-init-button"]');
      if (!el) throw new Error("Git init button not found");
      return el;
    },
    { timeout: 5_000 }
  );
  fireEvent.click(button);
}

async function findTrustDialog(view: ReturnType<typeof renderApp>) {
  return waitFor(
    () => {
      const dialog =
        view.container.ownerDocument.body.querySelector<HTMLElement>('[role="dialog"]');
      if (!dialog) throw new Error("Trust dialog not found");
      return dialog;
    },
    { timeout: 5_000 }
  );
}

describeIntegration("Git Init Banner (UI)", () => {
  test("shows git init banner when project is not a git repository", async () => {
    const cleanupDom = installDom();

    // Set up project in sidebar
    expandProjects(["/Users/dev/non-git-project"]);

    // Create mock client with empty branches (indicates non-git repo)
    const client = createMockORPCClient({
      projects: new Map([projectWithNoWorkspaces("/Users/dev/non-git-project")]),
      workspaces: [],
      listBranches: async () => ({ branches: [], recommendedTrunk: null }),
    });

    const view = renderApp({
      apiClient: client,
      metadata: {
        id: "test-ws",
        name: "test-workspace",
        projectPath: "/Users/dev/non-git-project",
        projectName: "non-git-project",
        namedWorkspacePath: "/Users/dev/non-git-project",
        runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      },
    });

    try {
      await view.waitForReady();
      await openProjectCreationView(view, "/Users/dev/non-git-project");

      // Wait for the git init banner to appear
      await waitFor(
        () => {
          const banner = view.container.querySelector('[data-testid="git-init-banner"]');
          if (!banner) {
            throw new Error("Git init banner not found");
          }
        },
        { timeout: 5_000 }
      );

      // Verify banner content
      const banner = view.container.querySelector('[data-testid="git-init-banner"]');
      expect(banner?.textContent).toContain("git init");
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);

  test("does not show git init banner for git repositories", async () => {
    const cleanupDom = installDom();

    // Set up project in sidebar
    expandProjects(["/Users/dev/git-project"]);

    // Create mock client with branches (indicates git repo)
    const client = createMockORPCClient({
      projects: new Map([projectWithNoWorkspaces("/Users/dev/git-project")]),
      workspaces: [],
      // Default mock has branches, so it's a git repo
    });

    const view = renderApp({
      apiClient: client,
      metadata: {
        id: "test-ws",
        name: "test-workspace",
        projectPath: "/Users/dev/git-project",
        projectName: "git-project",
        namedWorkspacePath: "/Users/dev/git-project",
        runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      },
    });

    try {
      await view.waitForReady();
      await openProjectCreationView(view, "/Users/dev/git-project");

      // Wait for creation controls to load (branches need to load first)
      await waitFor(
        () => {
          const runtimeGroup = view.container.querySelector('[data-component="RuntimeTypeGroup"]');
          if (!runtimeGroup) {
            throw new Error("Runtime controls not found");
          }
        },
        { timeout: 5_000 }
      );

      // Banner should NOT be present
      const banner = view.container.querySelector('[data-testid="git-init-banner"]');
      expect(banner).toBeNull();
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);

  test("clicking git init button runs git init and reloads branches", async () => {
    const cleanupDom = installDom();

    // Set up project in sidebar
    expandProjects(["/Users/dev/non-git-project"]);

    let gitInitCalled = false;
    let branchesRefreshed = false;

    // Create mock client with empty branches initially, then return branches after git init
    const client = createMockORPCClient({
      projects: new Map([projectWithNoWorkspaces("/Users/dev/non-git-project", true)]),
      workspaces: [],
      listBranches: async () => {
        if (gitInitCalled) {
          branchesRefreshed = true;
          return { branches: ["main"], recommendedTrunk: "main" };
        }
        return { branches: [], recommendedTrunk: null };
      },
      gitInit: async () => {
        gitInitCalled = true;
        return { success: true };
      },
    });

    const view = renderApp({
      apiClient: client,
      metadata: {
        id: "test-ws",
        name: "test-workspace",
        projectPath: "/Users/dev/non-git-project",
        projectName: "non-git-project",
        namedWorkspacePath: "/Users/dev/non-git-project",
        runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      },
    });

    try {
      await view.waitForReady();
      await openProjectCreationView(view, "/Users/dev/non-git-project");

      // Wait for the git init banner to appear
      const banner = await waitFor(
        () => {
          const el = view.container.querySelector('[data-testid="git-init-banner"]');
          if (!el) throw new Error("Git init banner not found");
          return el as HTMLElement;
        },
        { timeout: 5_000 }
      );

      // Find and click the git init button
      const initButton = banner.querySelector("button");
      expect(initButton).toBeTruthy();
      fireEvent.click(initButton!);

      // Wait for git init to complete and branches to reload
      await waitFor(
        () => {
          if (!gitInitCalled) throw new Error("git init not called");
          if (!branchesRefreshed) throw new Error("branches not refreshed");
        },
        { timeout: 5_000 }
      );

      // Banner should disappear after successful git init
      await waitFor(
        () => {
          const bannerAfter = view.container.querySelector('[data-testid="git-init-banner"]');
          if (bannerAfter) throw new Error("Banner should be gone after git init");
        },
        { timeout: 5_000 }
      );
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);

  test("trusts an untrusted project the user confirms before running git init", async () => {
    const cleanupDom = installDom();
    const { view, projects, gitInitCalls } = await renderUntrustedNonGitProject();

    try {
      await clickRunGitInit(view);
      const dialog = await findTrustDialog(view);
      expect(gitInitCalls).toEqual([]);

      fireEvent.keyDown(dialog, { key: "y" });

      await waitFor(
        () => {
          if (gitInitCalls.length === 0) throw new Error("git init not called after trusting");
        },
        { timeout: 5_000 }
      );
      expect(gitInitCalls).toEqual([{ trusted: true }]);
      expect(projects.get(NON_GIT_PROJECT)?.trusted).toBe(true);
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);

  test("trusts a sub-project's parent, whose trust the server checks, before running git init", async () => {
    const cleanupDom = installDom();
    const { view, projects, gitInitCalls } = await renderUntrustedNonGitProject(
      NON_GIT_SUB_PROJECT,
      [[NON_GIT_SUB_PROJECT, { workspaces: [], parentProjectPath: NON_GIT_PROJECT }]]
    );

    try {
      await clickRunGitInit(view);
      fireEvent.keyDown(await findTrustDialog(view), { key: "y" });

      await waitFor(
        () => {
          if (gitInitCalls.length === 0) throw new Error("git init not called after trusting");
        },
        { timeout: 5_000 }
      );
      expect(gitInitCalls).toEqual([{ trusted: true }]);
      expect(projects.get(NON_GIT_PROJECT)?.trusted).toBe(true);
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);

  test("runs no git init when the user declines to trust the project", async () => {
    const cleanupDom = installDom();
    const { view, projects, gitInitCalls } = await renderUntrustedNonGitProject();

    try {
      await clickRunGitInit(view);
      fireEvent.keyDown(await findTrustDialog(view), { key: "n" });

      await waitFor(
        () => {
          if (view.container.ownerDocument.body.querySelector('[role="dialog"]')) {
            throw new Error("Trust dialog still open after declining");
          }
        },
        { timeout: 5_000 }
      );
      expect(gitInitCalls).toEqual([]);
      expect(projects.get(NON_GIT_PROJECT)?.trusted).not.toBe(true);
      expect(view.container.querySelector('[data-testid="git-init-banner"]')).not.toBeNull();
    } finally {
      await cleanupView(view, cleanupDom);
    }
  }, 30_000);
});
