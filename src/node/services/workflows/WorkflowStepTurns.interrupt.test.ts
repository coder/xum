/* eslint-disable @typescript-eslint/await-thenable */
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { createTaskServiceHarness } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  stubStableIds,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import { AgentReportWaitTimeoutError } from "@/node/services/taskWaiters";
import { WorkflowTaskServiceAdapter } from "./WorkflowTaskServiceAdapter";

const RUN_ID = "wfr_interrupt";

// Stopping a run stops every agent it started: a step on a turn and the sub-agents that step's
// agent started in its target, as stopping a sub-agent step stops its subtree. A step's target has
// no parent, so the run's parent does not reach those sub-agents through its own descendants.
describe("stopping a run whose step runs on a turn", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-step-turn-interrupt-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  test("stops the sub-agents of the step's target before the run's children read as settled", async () => {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
      isExperimentEnabled: mock(() => true),
    });
    const { taskService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const adapter = new WorkflowTaskServiceAdapter({
      taskService,
      parentWorkspaceId: parentId,
      workflowRunId: RUN_ID,
      defaultAgentId: "exec",
    });
    const step = { id: "step", prompt: "Run the step" };
    expect(await adapter.createAgentTasks([step])).toEqual([
      { taskId: "wst_handle", status: expect.any(String) as unknown as "running" },
    ]);
    // A wait bounded at 1 ms runs out only once the step's turn runs.
    await expect(
      adapter.waitForAgentTask("wst_handle", step, { timeoutMs: 1 })
    ).rejects.toBeInstanceOf(AgentReportWaitTimeoutError);
    // The step's agent started a sub-agent in its target, which still runs.
    await config.editConfig((cfg) => {
      const project = cfg.projects.get(projectPath);
      if (project == null) throw new Error("test project must exist");
      project.workspaces.push({
        path: path.join(projectPath, "step-child"),
        id: "stepchild01",
        name: "step-child",
        parentWorkspaceId: "childworkspace",
        agentType: "explore",
        taskStatus: "running",
      });
      return cfg;
    });

    const atSettled: unknown[] = [];
    await adapter.interruptRun({
      onChildrenSettled: () => {
        atSettled.push(findWorkspaceInConfig(config, "stepchild01")?.taskStatus);
        return Promise.resolve();
      },
    });

    expect(atSettled).toEqual(["interrupted"]);
    expect((await workspaceTurnSnapshot(taskService, parentId))?.status).toBe("interrupted");
  });
});
