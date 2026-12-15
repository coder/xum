import * as path from "path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import assert from "node:assert";
import { Ok, type Result } from "@/common/types/result";
import { DEFAULT_TASK_SETTINGS } from "@/common/types/tasks";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  stubStableIds,
} from "@/node/services/taskService.testHarness";

// R7 (maxTaskNestingDepth) walks the creator chain: a workspace that task(kind: "workspace")
// creates sits one level below its creator, so it no longer resets the depth to 0.
describe("WorkspaceTurnManager new workspace depth", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-creator-depth-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /** An owner `depth` creator hops below a top-level workspace, with a nesting limit of 2. */
  async function ownerAtDepth(depth: number) {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle0001", "turn000001"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    await config.editConfig((cfg) => {
      cfg.taskSettings = { ...DEFAULT_TASK_SETTINGS, maxTaskNestingDepth: 2 };
      const project = cfg.projects.get(projectPath);
      assert(project, "test project must exist");
      let creatorId: string | undefined;
      for (let level = depth; level > 0; level -= 1) {
        const id = `creator-${level}`;
        project.workspaces.push({
          path: path.join(projectPath, id),
          id,
          name: id,
          runtimeConfig: { type: "local" },
          ...(creatorId != null ? { creatorWorkspaceId: creatorId } : {}),
        });
        creatorId = id;
      }
      const owner = project.workspaces.find((workspace) => workspace.id === parentId);
      assert(owner, "owner row must exist");
      if (creatorId != null) owner.creatorWorkspaceId = creatorId;
      return cfg;
    });
    const create = makeWorkspaceTurnCreateMock(config, projectPath);
    const sendMessage = mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined)));
    const workspaceMocks = createWorkspaceServiceMocks({ create, sendMessage });
    const { taskService } = createWorkspaceTurnManagerHarness(config, {
      workspaceService: workspaceMocks.workspaceService,
    });
    return { taskService, parentId, create };
  }

  test("an owner at the limit cannot create a workspace", async () => {
    const { taskService, parentId, create } = await ownerAtDepth(2);

    const result = await taskService.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Go deeper",
      title: "Too deep",
      workspace: { mode: "new" },
    });

    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toContain("maxTaskNestingDepth exceeded");
    expect(create).not.toHaveBeenCalled();
  });

  test("an owner one level above the limit still can", async () => {
    const { taskService, parentId, create } = await ownerAtDepth(1);

    const result = await taskService.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "One more level",
      title: "Deep enough",
      workspace: { mode: "new" },
    });

    expect(result.success).toBe(true);
    expect(create).toHaveBeenCalled();
  });
});
