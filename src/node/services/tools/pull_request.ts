import { tool } from "ai";
import assert from "@/common/utils/assert";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import type { ToolFactory } from "@/common/utils/tools/tools";
import { requireWorkspaceId } from "./toolUtils";

export const createPullRequestTool: ToolFactory = (config) =>
  tool({
    description: TOOL_DEFINITIONS.pull_request.description,
    inputSchema: TOOL_DEFINITIONS.pull_request.schema,
    execute: async ({ action, url }) => {
      const workspaceId = requireWorkspaceId(config, "pull_request");
      const service = config.workspacePullRequestService;
      assert(service, "pull_request requires workspacePullRequestService");

      if (action === "list") {
        return { success: true as const, pullRequests: service.getPullRequests(workspaceId) };
      }
      if (url == null) {
        return { success: false as const, error: `${action} needs the pull request's url` };
      }
      const result = await service.updatePullRequests(workspaceId, action, url);
      return result.success
        ? { success: true as const, pullRequests: result.data }
        : { success: false as const, error: result.error };
    },
  });
