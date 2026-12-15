/**
 * A delegated workspace turn (task(kind: "workspace"), and after PR 7 every task call) creates a
 * real workspace, and its creation runs the trusted project's .xum/init hook with the
 * workspace's secrets in the environment. It must agree with a sub-agent: an agent whose
 * definition sets subagent.skip_init_hook gets no hook, and an agent the turn may not use is
 * refused before any workspace, checkout or hook exists.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Err, Ok } from "@/common/types/result";
import type { Config } from "@/node/config";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import {
  createTaskServiceStack,
  createTestConfig,
  createTestProject,
  saveWorkspaces,
  testTaskSettings,
  writeCustomAgentDefinition,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import type { WorkspaceService } from "@/node/services/workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
} from "@/node/services/workspaceService.testHarness";

const OWNER_ID = "owner00001";
/** The project-automation kill switch skips every hook; only the agent may decide here. */
const KILL_SWITCH_NAMES = ["XUM_DISABLE_PROJECT_AUTOMATION", "MUX_DISABLE_PROJECT_AUTOMATION"];

describe("a workspace turn's new workspace and the project's init hook", () => {
  let rootDir: string;
  let savedKillSwitch: Array<readonly [string, string | undefined]>;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
    savedKillSwitch = KILL_SWITCH_NAMES.map((name) => [name, process.env[name]] as const);
    for (const name of KILL_SWITCH_NAMES) delete process.env[name];
  });
  afterEach(async () => {
    for (const [name, value] of savedKillSwitch) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await removeTaskServiceTestRoot(rootDir);
  });

  /** A trusted worktree project whose committed init hook logs each checkout it runs in. */
  async function setUp() {
    const config = await createTestConfig(rootDir);
    const projectPath = await createTestProject(rootDir, "repo");
    const hookLog = path.join(rootDir, "init-hook-runs.log");
    await fs.mkdir(path.join(projectPath, ".xum"), { recursive: true });
    const hookPath = path.join(projectPath, ".xum", "init");
    await fs.writeFile(
      hookPath,
      `#!/usr/bin/env bash\necho "$PWD" >> ${JSON.stringify(hookLog)}\n`
    );
    await fs.chmod(hookPath, 0o755);
    // A selectable agent that asks for no init hook, as the built-in explore does.
    await writeCustomAgentDefinition(projectPath, ["  skip_init_hook: true"]);
    // A selectable agent that config disables (agentAiDefaults below).
    await fs.writeFile(
      path.join(projectPath, ".mux", "agents", "plain.md"),
      [
        "---",
        "name: Plain",
        "description: Disabled in config",
        "base: exec",
        "---",
        "Body.",
        "",
      ].join("\n")
    );
    execFileSync("git", ["add", "."], { cwd: projectPath });
    execFileSync("git", ["commit", "-q", "-m", "hook and agent"], { cwd: projectPath });

    const srcBaseDir = path.join(rootDir, "src");
    const ownerCheckout = path.join(srcBaseDir, "repo", "owner");
    execFileSync("git", ["worktree", "add", "-q", "-b", "owner", ownerCheckout], {
      cwd: projectPath,
    });
    await saveWorkspaces(
      config,
      projectPath,
      [
        {
          id: OWNER_ID,
          name: "owner",
          path: ownerCheckout,
          runtimeConfig: { type: "worktree", srcBaseDir },
        },
      ],
      { taskSettings: testTaskSettings(), agentAiDefaults: { plain: { enabled: false } } }
    );
    const services = createServices(config);
    return { config, ...services, hookLog, projectPath, ownerCheckout };
  }

  function createServices(config: Config) {
    const historyService = new HistoryService(config);
    const initStateManager = new InitStateManager(config);
    const aiService = createMockAIService({
      getWorkspaceMetadata: mock(async (workspaceId: string) => {
        const metadata = await config.getWorkspaceMetadataById(workspaceId);
        return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
      }),
    });
    const workspaceService = createWorkspaceServiceForTest({
      config,
      historyService,
      aiService,
      initStateManager,
    });
    const { taskService, workspaceTurnManager } = createTaskServiceStack(config, {
      historyService,
      workspaceService: workspaceService as unknown as WorkspaceHost,
      initStateManager,
    });
    workspaceService.setAgentTaskIntegration(
      taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
    );
    return { workspaceTurnManager, initStateManager };
  }

  async function hookRuns(hookLog: string): Promise<string[]> {
    const text = await fs.readFile(hookLog, "utf-8").catch(() => "");
    return text.split("\n").filter((line) => line.length > 0);
  }

  function branches(projectPath: string): string[] {
    return execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: projectPath })
      .toString()
      .split("\n")
      .filter((line) => line.length > 0);
  }

  function workspaceIds(config: Config): string[] {
    return [...config.loadConfigOrDefault().projects.values()].flatMap((project) =>
      project.workspaces.map((workspace) => workspace.id ?? "")
    );
  }

  test.each([
    ["exec", 1],
    ["custom", 0],
  ] as const)(
    "a new workspace for agent %s runs the init hook %p time(s)",
    async (agentId, runs) => {
      const { workspaceTurnManager, initStateManager, hookLog } = await setUp();

      const created = await workspaceTurnManager.createWorkspaceTurn({
        ownerWorkspaceId: OWNER_ID,
        agentId,
        prompt: "go",
        title: `Turn for ${agentId}`,
        workspace: { mode: "new" },
      });

      expect(created.success).toBe(true);
      if (!created.success) return;
      await initStateManager.waitForInit(created.data.workspaceId);
      expect(await hookRuns(hookLog)).toHaveLength(runs);
    }
  );

  test("an agent the turn may not use is refused before any workspace or hook exists", async () => {
    const { config, workspaceTurnManager, hookLog } = await setUp();

    // explore is runnable as a sub-agent but hidden, so no workspace turn may select it.
    const created = await workspaceTurnManager.createWorkspaceTurn({
      ownerWorkspaceId: OWNER_ID,
      agentId: "explore",
      prompt: "go",
      title: "Turn for explore",
      workspace: { mode: "new" },
    });

    expect(created).toMatchObject({ success: false });
    expect(created.success ? "" : created.error).toContain("not selectable");
    expect(workspaceIds(config)).toEqual([OWNER_ID]);
    expect(await fs.readdir(path.join(rootDir, "src", "repo"))).toEqual(["owner"]);
    expect(await hookRuns(hookLog)).toEqual([]);
  });

  // An explicit branchName keeps the owner's checkout from vouching for the target, so the agent
  // check runs in the created workspace. A hidden or disabled agent there is final: the refusal
  // must not invite a retry, and the workspace made only for this turn goes, disposable or not.
  describe("a final refusal in the created workspace", () => {
    test.each([
      ["compact", "not selectable"],
      ["plain", "disabled"],
    ] as const)("of %s says so and removes that workspace", async (agentId, verdict) => {
      const { config, workspaceTurnManager, projectPath } = await setUp();

      const created = await workspaceTurnManager.createWorkspaceTurn({
        ownerWorkspaceId: OWNER_ID,
        agentId,
        prompt: "go",
        title: `Turn for ${agentId}`,
        workspace: { mode: "new", branchName: "turn-branch" },
      });

      const error = created.success ? "" : created.error;
      expect(error).toContain(verdict);
      expect(error).not.toContain("could not be verified yet");
      expect(error).not.toContain("retried");
      expect(workspaceIds(config)).toEqual([OWNER_ID]);
      expect(await fs.readdir(path.join(rootDir, "src", "repo"))).toEqual(["owner"]);
      expect(branches(projectPath)).not.toContain("turn-branch");
    });

    test("keeps a branch the workspace only reused", async () => {
      const { config, workspaceTurnManager, projectPath } = await setUp();
      execFileSync("git", ["branch", "existing"], { cwd: projectPath });

      const created = await workspaceTurnManager.createWorkspaceTurn({
        ownerWorkspaceId: OWNER_ID,
        agentId: "compact",
        prompt: "go",
        title: "Turn for compact",
        workspace: { mode: "new", branchName: "existing" },
      });

      expect(created).toMatchObject({ success: false });
      expect(workspaceIds(config)).toEqual([OWNER_ID]);
      expect(branches(projectPath)).toContain("existing");
    });

    // isolation "none": the target shares the owner's checkout, which its removal must keep.
    test("on the owner's own checkout removes only the turn's row", async () => {
      const { config, workspaceTurnManager, projectPath, ownerCheckout } = await setUp();

      const created = await workspaceTurnManager.createWorkspaceTurn({
        ownerWorkspaceId: OWNER_ID,
        agentId: "compact",
        prompt: "go",
        title: "Turn for compact",
        isolation: "none",
        workspace: { mode: "new", branchName: "turn-branch" },
      });

      expect(created.success ? "" : created.error).toContain("not selectable");
      expect(workspaceIds(config)).toEqual([OWNER_ID]);
      expect(await fs.readdir(ownerCheckout)).toContain("README.md");
      expect(branches(projectPath)).toContain("owner");
    });
  });
});
