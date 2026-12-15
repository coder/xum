import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts as saveWorkspaces,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";

// Damaged config can give two sub-agents each other as parent. The creator links still form a
// tree (root → a → b), so sends route there, but no walk up a parent chain ends. Self-healing
// (AGENTS.md): such a send is refused, and it never throws out of the request.
describe("TaskService sends in a parent cycle", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  async function setUp() {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const local = { runtimeConfig: { type: "local" as const } };
    const running = { ...local, taskStatus: "running" as const };
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "root", "root", local),
        projectWorkspace(projectPath, "a", "a", {
          ...running,
          parentWorkspaceId: "b",
          creatorWorkspaceId: "root",
        }),
        projectWorkspace(projectPath, "b", "b", {
          ...running,
          parentWorkspaceId: "a",
          creatorWorkspaceId: "a",
        }),
        projectWorkspace(projectPath, "healthy", "healthy", {
          ...running,
          parentWorkspaceId: "root",
          creatorWorkspaceId: "root",
        }),
      ],
      testTaskSettings()
    );
    const { workspaceService } = createWorkspaceServiceMocks();
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return { taskService };
  }

  test.each([
    ["a", "b"],
    ["b", "a"],
    ["root", "b"],
    ["b", "healthy"],
    ["healthy", "a"],
  ])("a send from %s to %s is refused", async (sender, target) => {
    const { taskService } = await setUp();

    const result = await taskService.sendAgentTreeMessage(sender, target, `hi from ${sender}`);

    expect(result).toMatchObject({ success: false, error: { code: "refused" } });
  });

  test("a send outside the cycle still goes through", async () => {
    const { taskService } = await setUp();

    const result = await taskService.sendAgentTreeMessage("root", "healthy", "hi");

    expect(result).toMatchObject({ success: true });
  });
});
