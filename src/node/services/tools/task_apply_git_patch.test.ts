import { expect, it, mock, spyOn } from "bun:test";

import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { taskGitPatchEngine } from "@/node/services/taskGitPatchEngine";
import { createTaskApplyGitPatchTool } from "@/node/services/tools/task_apply_git_patch";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { createTestConfig, workspaceTurnRecord } from "@/node/services/taskService.testHarness";
import { getTestDeps, mockToolCallOptions, TestTempDir } from "@/node/services/tools/testHelpers";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";

const result = { success: true as const, taskId: "task_1", projectResults: [] };

it("locks and delegates task patch application", async () => {
  const applyPatch = spyOn(taskGitPatchEngine, "applyPatch").mockResolvedValue(result);
  const withGitPatchArtifactOperationLock = mock(
    async <T>(taskId: string, operation: () => Promise<T>): Promise<T> => {
      expect(taskId).toBe("task_1");
      return await operation();
    }
  );
  const config = {
    ...getTestDeps(),
    taskService: { withGitPatchArtifactOperationLock },
  } as unknown as ToolConfiguration;
  const tool = createTaskApplyGitPatchTool(config);

  try {
    expect(
      await tool.execute!({ task_id: "task_1", three_way: true }, mockToolCallOptions)
    ).toEqual(result);
    expect(withGitPatchArtifactOperationLock).toHaveBeenCalledTimes(1);
    expect(applyPatch).toHaveBeenCalledWith(
      config,
      { task_id: "task_1", three_way: true },
      { abortSignal: undefined }
    );
  } finally {
    applyPatch.mockRestore();
  }
});

it("delegates directly without a task service", async () => {
  const applyPatch = spyOn(taskGitPatchEngine, "applyPatch").mockResolvedValue(result);
  const config = getTestDeps() as unknown as ToolConfiguration;
  const tool = createTaskApplyGitPatchTool(config);

  try {
    expect(
      await tool.execute!({ task_id: "task_1", three_way: true }, mockToolCallOptions)
    ).toEqual(result);
    expect(applyPatch).toHaveBeenCalledTimes(1);
  } finally {
    applyPatch.mockRestore();
  }
});

it("applies a workspace turn's patch by the task ID its result shows", async () => {
  using tempDir = new TestTempDir("task-apply-turn-patch");
  const config = await createTestConfig(tempDir.path);
  await new TaskHandleStore(config).upsertWorkspaceTurn(
    workspaceTurnRecord("owner", "turn-target", "wst_step", "completed")
  );
  const { taskService: workspaceTurnManager } = createWorkspaceTurnManagerHarness(config);
  const applyPatch = spyOn(taskGitPatchEngine, "applyPatch").mockImplementation((_config, args) =>
    Promise.resolve({ success: true as const, taskId: args.task_id, projectResults: [] })
  );
  const lockedTaskIds: string[] = [];
  const toolConfig = {
    ...getTestDeps(),
    workspaceId: "owner",
    workspaceTurnManager,
    taskService: {
      withGitPatchArtifactOperationLock: async <T>(taskId: string, operation: () => Promise<T>) => {
        lockedTaskIds.push(taskId);
        return await operation();
      },
    },
  } as unknown as ToolConfiguration;
  const tool = createTaskApplyGitPatchTool(toolConfig);

  try {
    const applied: unknown = await tool.execute!(
      { task_id: "wst_step", three_way: true },
      mockToolCallOptions
    );
    // The turn's patch is kept under its target workspace in the owner's store.
    expect(applyPatch).toHaveBeenCalledWith(
      toolConfig,
      { task_id: "turn-target", three_way: true },
      { abortSignal: undefined }
    );
    expect(lockedTaskIds).toEqual(["turn-target"]);
    expect(applied).toMatchObject({ success: true, taskId: "wst_step" });
  } finally {
    applyPatch.mockRestore();
  }
});
