#!/usr/bin/env bun
/**
 * Prints the first-request tokens of a built-in exec sub-agent: its system message and its
 * tool definitions, flat and bash-only, on Opus 5.5. Rerun it on two checkouts to compare
 * them: it loads the code under measurement from the repository root you pass.
 *
 *   bun scripts/subagentFirstRequestTokens.ts [repo-root] [--tools]   # default: this checkout
 *
 * Built the way a turn builds them: the system message by buildStreamSystemContext (no
 * AGENTS.md, memory off, no MCP servers), the tools by getToolsForModel for a child workspace,
 * narrowed by the exec agent's policy and, in bash-only mode, by splitBashOnlyTools. Tool
 * definitions count as {name, description, input_schema} JSON, with Xum's own tokenizer for
 * the model (the one behind systemMessageTokens), not the provider's token-count endpoint. Services whose presence gates a
 * tool (task, workflow, goal, analytics) are stubs, so their tools count; MCP tools, the skill
 * index and the volatile system tail do not.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { asSchema } from "ai";

const MODEL = "anthropic:claude-opus-5-5";
// Count with the tokenizer Xum records systemMessageTokens with, never the approximation.
process.env.XUM_FORCE_REAL_TOKENIZER = "1";
const rootArg = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const root = path.resolve(rootArg ?? path.join(import.meta.dir, ".."));
const load = (relative: string) => import(path.join(root, relative));

const [
  { buildStreamSystemContext },
  { getToolsForModel },
  { resolveToolPolicyForAgent },
  { applyToolPolicyToNames },
  { splitBashOnlyTools },
  { commonXumToolsOf },
  { LocalRuntime },
  { InitStateManager },
  { Config },
  { nodeRuntimeFactory },
  { nodeSessionLocks },
  { countTokens },
  { getBuiltInAgentDefinitions },
] = await Promise.all([
  load("src/node/services/turnContextAssembler.ts"),
  load("src/common/utils/tools/tools.ts"),
  load("src/node/services/agentDefinitions/resolveToolPolicy.ts"),
  load("src/common/utils/tools/toolPolicy.ts"),
  load("src/node/services/toolMode.ts"),
  load("src/node/services/systemMessage.ts"),
  load("src/node/runtime/LocalRuntime.ts"),
  load("src/node/services/initStateManager.ts"),
  load("src/node/config/index.ts"),
  load("src/node/services/runtimeFactory/nodeRuntimeFactory.ts"),
  load("src/node/services/sessionLocks/nodeSessionLocks.ts"),
  load("src/node/utils/main/tokenizer.ts"),
  load("src/node/services/agentDefinitions/builtInAgentDefinitions.ts"),
]);

type ToolMode = "flat" | "bashOnly";
interface ToolLike {
  description?: string;
  inputSchema: unknown;
}

// A fixed path: the prompt and the tool descriptions embed it, so a random one changes the count.
const tempRoot = path.join(os.tmpdir(), "subagent-first-request");
await fs.rm(tempRoot, { recursive: true, force: true });
const projectPath = path.join(tempRoot, "project");
const xumHome = path.join(tempRoot, "xum-home");
await fs.mkdir(projectPath, { recursive: true });
await fs.mkdir(xumHome, { recursive: true });

class HomeRuntime extends LocalRuntime {
  getXumHome(): string {
    return xumHome;
  }
}

const metadata = {
  id: "child-ws",
  name: "child-workspace",
  projectName: "project",
  projectPath,
  runtimeConfig: { type: "local" },
  parentWorkspaceId: "parent-ws",
};
const cfg = {
  projects: new Map([
    [
      projectPath,
      {
        trusted: true,
        workspaces: [
          { id: "parent-ws", name: "parent-workspace" },
          { id: "child-ws", name: "child-workspace", parentWorkspaceId: "parent-ws" },
        ].map((workspace) => ({
          ...workspace,
          path: path.join(projectPath, workspace.name),
          createdAt: "2026-01-01T00:00:00.000Z",
          runtimeConfig: { type: "local" },
        })),
      },
    ],
  ]),
};

const execChain = (getBuiltInAgentDefinitions() as Array<{ id: string; frontmatter: object }>)
  .filter((agent) => agent.id === "exec")
  .map((agent) => agent.frontmatter);
const policy = resolveToolPolicyForAgent({
  agents: execChain,
  isSubagent: true,
  disableTaskToolsForDepth: false,
});

async function toolsFor(toolMode: ToolMode): Promise<{
  modelTools: Record<string, ToolLike>;
  bridged: Record<string, ToolLike> | undefined;
}> {
  const runtime = new HomeRuntime(projectPath);
  const stub = {};
  const all = (await getToolsForModel(
    MODEL,
    {
      cwd: projectPath,
      runtime,
      runtimeTempDir: path.join(tempRoot, "tmp"),
      workspaceId: metadata.id,
      sessionLocks: nodeSessionLocks,
      bashVariant: toolMode,
      // The previous release keyed sub-agent tools on enableAgentReport, this one on isSubagent.
      enableAgentReport: true,
      isSubagent: true,
      taskService: stub,
      workflowService: stub,
      goalService: stub,
      analyticsService: stub,
    },
    metadata.id,
    new InitStateManager(new Config(xumHome))
  )) as Record<string, ToolLike>;
  const allowed = new Set(applyToolPolicyToNames(Object.keys(all), policy) as string[]);
  const tools = Object.fromEntries(Object.entries(all).filter(([name]) => allowed.has(name)));
  return splitBashOnlyTools(toolMode, tools, {
    switchableAgents: undefined,
    effectiveToolPolicy: policy,
  });
}

async function measure(toolMode: ToolMode) {
  const { modelTools, bridged } = await toolsFor(toolMode);
  const runtime = new HomeRuntime(projectPath);
  const context = await buildStreamSystemContext({
    runtime,
    metadata,
    workspacePath: projectPath,
    workspaceId: metadata.id,
    agentDefinition: { id: "exec", scope: "built-in" },
    effectiveMode: "exec",
    agentDiscoveryRuntime: runtime,
    agentDiscoveryPath: projectPath,
    isSubagentWorkspace: true,
    effectiveAdditionalInstructions: undefined,
    modelString: MODEL,
    cfg,
    providersConfig: null,
    runtimeFactory: nodeRuntimeFactory,
    toolMode,
    commonXumTools: bridged === undefined ? [] : commonXumToolsOf(Object.keys(bridged)),
    // A checkout from before the creator line ignores it.
    creatorReachable:
      bridged === undefined ? "task_send_message" in modelTools : "task_send_message" in bridged,
  });
  const perTool = await Promise.all(
    Object.entries(modelTools).map(async ([name, tool]) => ({
      name,
      tokens: (await countTokens(
        MODEL,
        JSON.stringify({
          name,
          description: tool.description ?? "",
          input_schema: asSchema(tool.inputSchema as never).jsonSchema,
        })
      )) as number,
    }))
  );
  const toolTokens = perTool.reduce((sum, tool) => sum + tool.tokens, 0);
  return {
    toolMode,
    systemTokens: context.systemMessageTokens as number,
    toolCount: perTool.length,
    toolTokens,
    total: (context.systemMessageTokens as number) + toolTokens,
    tools: perTool.map((tool) => tool.name).sort(),
  };
}

const rows = [await measure("flat"), await measure("bashOnly")];
await fs.rm(tempRoot, { recursive: true, force: true });

console.log(`repo: ${root}`);
console.log(`model: ${MODEL}`);
console.log("| mode | system message | tools | tool definitions | total |");
console.log("| --- | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  console.log(
    `| ${row.toolMode} | ${row.systemTokens} | ${row.toolCount} | ${row.toolTokens} | ${row.total} |`
  );
}
if (process.argv.includes("--tools")) {
  for (const row of rows) console.log(`${row.toolMode} tools: ${row.tools.join(", ")}`);
}
