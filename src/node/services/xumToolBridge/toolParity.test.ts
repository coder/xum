import { expect, test } from "bun:test";
import { asSchema, type Tool } from "ai";
import { mapToolSubschemas } from "@/common/utils/tools/schemaSanitizer";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { getToolsForModel, type ToolConfiguration } from "@/common/utils/tools/tools";
import { inThreadJsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { splitBashOnlyTools } from "@/node/services/toolMode";
import { compactToolInputSchema } from "@/node/services/toolSchemaCompactionMiddleware";
import { createTestToolConfig, getTestDeps, TestTempDir } from "@/node/services/tools/testHelpers";
import { bridgedToolNames, describeBridgedTool } from "./bridgedTools";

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
  // Service presence gates the optional tools. No handler runs in this schema check.
  const config = {
    ...createTestToolConfig(dir.path),
    experiments: { memory: true, tokenBudget: true, artifacts: true },
    xumEnv: { XUM_SCRATCH_DIR: dir.path },
    artifactShelfRoot: dir.path,
    memoryService: {},
    historyService: {},
    goalService: {},
    workspaceHeartbeatService: {},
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
  // A new gated tool must join the fixture or explicitly account for why it cannot run here.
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
    "tool_catalog_search",
  ]);
  // Plan and desktop agents run flat. Tool search is replaced by the CLI catalog.
  const expected = Object.keys(flat).filter((name) => name !== "propose_plan");
  expect([...new Set([...Object.keys(modelTools), ...commands])].sort()).toEqual(expected.sort());

  for (const name of expected) {
    const reference = await modelSchema(name, flat[name]);
    const properties = { ...reference.properties };
    // The shell backgrounds blocking calls, and a send can optionally wait for a reply.
    if (["task", "workflow_run", "workflow_resume"].includes(name))
      delete properties.run_in_background;
    if (name === "task_send_message") properties.wait = { type: "boolean" };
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
    if (commands.includes(name)) {
      const cli = await describeBridgedTool(name, bridged[name]);
      expect(contract(cli.inputSchema), name).toEqual(wanted);
    }
  }
});
