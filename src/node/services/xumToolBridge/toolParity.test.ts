import { expect, test } from "bun:test";
import { asSchema, type Tool } from "ai";
import { mapToolSubschemas } from "@/common/utils/tools/schemaSanitizer";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { getToolsForModel, type ToolConfiguration } from "@/common/utils/tools/tools";
import { inThreadJsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { splitBashOnlyTools } from "@/node/services/toolMode";
import { compactToolInputSchema } from "@/node/services/toolSchemaCompactionMiddleware";
import { createTestToolConfig, getTestDeps, TestTempDir } from "@/node/services/tools/testHelpers";
import { bridgedToolKey, bridgedToolNames, describeBridgedTool } from "./bridgedTools";

function contract(schema: unknown) {
  return mapToolSubschemas(schema, ({ description: _description, ...rest }) => rest);
}

async function modelSchema(name: string, tool: Tool) {
  return compactToolInputSchema(
    { name, inputSchema: await asSchema(tool.inputSchema).jsonSchema, strict: tool.strict },
    { anthropicWire: true }
  );
}

test("bash-only exposes the flat tools and their input contracts, directly or through xum tool", async () => {
  using dir = new TestTempDir("tool-parity");
  const { workspaceId, initStateManager } = getTestDeps();
  // Empty service stubs enable optional tools without invoking their handlers.
  const config = {
    ...createTestToolConfig(dir.path),
    experiments: { memory: true, tokenBudget: true, artifacts: true },
    xumEnv: { XUM_SCRATCH_DIR: dir.path },
    artifactShelfRoot: dir.path,
    memoryService: {},
    historyService: {},
    goalService: {},
    workBudget: {},
    workspaceHeartbeatService: {},
    workspacePullRequestService: {},
    timelineService: {},
    analyticsService: {},
    statusPageAgent: {},
    statusPageAgentActive: true,
    mcpPromptRuntime: { prompts: [] },
    workflowService: {},
    workflowAgentOutputSchema: { type: "object", properties: {} },
    jsonSchemaChecker: inThreadJsonSchemaChecker,
  } as unknown as ToolConfiguration;
  const tools = (bashVariant: "flat" | "bashOnly") =>
    getToolsForModel("noop:model", { ...config, bashVariant }, workspaceId, initStateManager);
  const flat = await tools("flat");
  const { modelTools, bridged } = splitBashOnlyTools("bashOnly", await tools("bashOnly"), {
    switchableAgents: undefined,
    effectiveToolPolicy: undefined,
  });
  if (!bridged) throw new Error("No bash-only bridge");
  const commands = bridgedToolNames(bridged);
  // Guard against silently skipping tools gated on a missing service.
  expect(
    Object.keys(TOOL_DEFINITIONS)
      .filter((name) => !(name in flat))
      .sort()
  ).toEqual([
    "bash_background_list",
    "bash_background_terminate",
    "bash_output",
    "computer",
    "desktop_click",
    "desktop_double_click",
    "desktop_drag",
    "desktop_key_press",
    "desktop_move_mouse",
    "desktop_screenshot",
    "desktop_scroll",
    "desktop_type",
    "file_edit_replace_lines",
    "propose_name",
    "propose_status",
    // Bash-only on purpose: there a tool costs no schema in the request.
    "pull_request",
    "tool_catalog_search",
  ]);
  // Plan agents run flat. Workspace operations use the shared CLI rather than xum tool.
  const workspaceCommands = [
    "task",
    "task_send_message",
    "task_remove",
    "task_workspace_lifecycle",
    "task_retitle",
    "task_apply_git_patch",
  ];
  for (const name of workspaceCommands) expect(flat[name]).toBeDefined();
  const expected = Object.keys(flat).filter(
    (name) => name !== "propose_plan" && !workspaceCommands.includes(name)
  );
  expect(
    [...new Set([...Object.keys(modelTools), ...commands.map(bridgedToolKey)])].sort()
  ).toEqual([...expected, "pull_request"].sort());

  for (const name of expected) {
    const reference = await modelSchema(name, flat[name]);
    const properties = { ...reference.properties };
    // The shell handles backgrounding for blocking CLI calls.
    if (["workflow_run", "workflow_resume"].includes(name)) delete properties.run_in_background;
    // No tree/instance listing or pagination: all workspace discovery goes through xum ls.
    if (name === "task_list") {
      for (const key of ["scope", "query", "limit", "offset", "includeArchived"])
        delete properties[key];
    }
    if (name === "bash") {
      properties.command = properties.script;
      properties.description = properties.display_name;
      delete properties.script;
      delete properties.display_name;
      delete properties.run_in_background;
      properties.async_after_ms = { type: "number", minimum: 0 };
      reference.required = reference.required?.map((key) =>
        key === "script" ? "command" : key === "display_name" ? "description" : key
      );
    }
    const wanted = contract({ ...reference, properties });
    if (modelTools[name])
      expect(contract(await modelSchema(name, modelTools[name])), name).toEqual(wanted);
    const command = commands.find((candidate) => bridgedToolKey(candidate) === name);
    if (command != null) {
      const cli = await describeBridgedTool(command, bridged[name]);
      if (command === "job_await" || command === "job_stop") {
        properties.job_ids = properties.task_ids;
        delete properties.task_ids;
        if (reference.required)
          reference.required = reference.required.map((key) =>
            key === "task_ids" ? "job_ids" : key
          );
      }
      expect(contract(cli.inputSchema), command).toEqual(contract({ ...reference, properties }));
    }
  }
});
