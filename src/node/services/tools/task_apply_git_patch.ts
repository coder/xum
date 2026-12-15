import { tool } from "ai";

import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { taskGitPatchEngine } from "@/node/services/taskGitPatchEngine";

export const createTaskApplyGitPatchTool: ToolFactory = (config: ToolConfiguration) =>
  tool({
    description: TOOL_DEFINITIONS.task_apply_git_patch.description,
    inputSchema: TOOL_DEFINITIONS.task_apply_git_patch.schema,
    execute: async (args, { abortSignal }): Promise<unknown> => {
      // A workspace turn's result shows its handle ID; its patch is kept under its target.
      const patchKey =
        config.workspaceTurnManager != null && config.workspaceId != null
          ? await config.workspaceTurnManager.resolveWorkspaceTurnPatchKey(
              config.workspaceId,
              args.task_id
            )
          : args.task_id;
      const apply = async () => {
        const result = await taskGitPatchEngine.applyPatch(
          config,
          { ...args, task_id: patchKey },
          { abortSignal }
        );
        return { ...result, taskId: args.task_id };
      };
      return config.taskService == null
        ? await apply()
        : await config.taskService.withGitPatchArtifactOperationLock(patchKey, apply);
    },
  });
