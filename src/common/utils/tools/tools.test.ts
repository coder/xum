/* eslint-disable @typescript-eslint/require-await */
import { GOAL_CONTINUATION_KIND } from "@/constants/goals";
import type { GoalToolContext } from "@/common/utils/tools/toolAvailability";
import { describe, expect, mock, test } from "bun:test";
import { asSchema, generateText, type Tool } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createVertex } from "@ai-sdk/google-vertex";
import { z } from "zod";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { Ok } from "@/common/types/result";
import type { InitStateManager } from "@/node/services/initStateManager";
import type { DesktopSessionManager } from "@/node/services/desktop/DesktopSessionManager";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { createTestComputerUseService } from "@/node/services/computerUse/computerUseTestFixtures";
import {
  getForcedXaiSearchToolNames,
  getToolsForModel,
  supportsAnthropicNativeWebFetch,
  supportsAnthropicToolSearch,
  type ToolConfiguration,
  type WorkspaceHeartbeatToolService,
} from "./tools";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import {
  inThreadJsonSchemaChecker,
  type JsonSchemaChecker,
} from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { registerCodexPluginHooks } from "@/node/services/agentPlugins/codexHookRunner";
import { eventSpine } from "@/node/services/events/eventSpine";
import { splitBashOnlyTools } from "@/node/services/toolMode";
import { bridgedToolNames } from "@/node/services/xumToolBridge/bridgedTools";
import {
  BASH_ONLY_BASH_DESCRIPTION,
  BASH_ONLY_NO_WAKE_BASH_DESCRIPTION,
  BashOnlyBashArgsSchema,
  TOOL_DEFINITIONS,
} from "./toolDefinitions";
const DESKTOP_TOOL_NAMES = [
  "desktop_screenshot",
  "desktop_move_mouse",
  "desktop_click",
  "desktop_double_click",
  "desktop_drag",
  "desktop_scroll",
  "desktop_type",
  "desktop_key_press",
] as const;

function createInitStateManager(): InitStateManager {
  return {
    waitForInit: () => Promise.resolve(),
  } as unknown as InitStateManager;
}

function createDesktopSessionManager(options: { available: boolean }) {
  const getCapability = mock(() =>
    Promise.resolve(
      options.available
        ? {
            available: true as const,
            width: 1920,
            height: 1080,
            sessionId: "desktop:test-workspace",
          }
        : {
            available: false as const,
            reason: "disabled" as const,
          }
    )
  );

  return {
    desktopSessionManager: {
      getCapability,
      screenshot: mock(() =>
        Promise.resolve({
          imageBase64: "cG5nLWRhdGE=",
          mimeType: "image/png" as const,
          width: 1920,
          height: 1080,
        })
      ),
      action: mock(() => Promise.resolve({ success: true as const })),
    } as unknown as DesktopSessionManager,
    getCapability,
  };
}

describe("supportsAnthropicNativeWebFetch", () => {
  test.each([
    // Major-only "5 generation" IDs (dateless naming): Sonnet 5, Opus 5, Fable 5, Mythos 5.
    ["claude-sonnet-5", true],
    ["claude-opus-5", true],
    ["claude-fable-5", true],
    ["claude-mythos-5", true],
    // Two-segment IDs at/after the 4.6 cutoff.
    ["claude-fable-5-1", true],
    ["claude-mythos-5-1", true],
    ["claude-fable-5-2", true],
    ["claude-mythos-5-2", true],
    ["claude-opus-5-5", true],
    ["claude-sonnet-5-5", true],
    ["claude-haiku-5-5", true],
    ["claude-sonnet-4-6", true],
    ["claude-opus-4-6", true],
    ["claude-opus-4-8", true],
    ["claude-opus-4-6-20260201", true],
    // Below the 4.6 cutoff.
    ["claude-sonnet-4-5", false],
    ["claude-haiku-4-5", false],
    // Date-based pre-4.6 ID must parse as major=4 / no minor and stay unsupported,
    // not misread the 8-digit date as a minor version.
    ["claude-sonnet-4-20250514", false],
    // Older Claude 3.x IDs encode the family before the variant; do not misread
    // `3-5` or `3-7` as variant=3, major=5/7.
    ["claude-3-5-sonnet-20241022", false],
    ["claude-3-7-sonnet-20250219", false],
  ] as const)("%s -> %s", (modelId, expected) => {
    expect(supportsAnthropicNativeWebFetch(modelId)).toBe(expected);
  });
});

describe("supportsAnthropicToolSearch", () => {
  test.each([
    ["claude-haiku-4-5-20251001", true],
    ["claude-sonnet-4-5", true],
    ["claude-opus-4-5-20251101", true],
    ["claude-opus-5-5", true],
    ["claude-fable-5", true],
    ["claude-opus-4-1", false],
    ["claude-sonnet-4-20250514", false],
    ["claude-3-7-sonnet-20250219", false],
  ] as const)("%s -> %s", (modelId, expected) => {
    expect(supportsAnthropicToolSearch(modelId)).toBe(expected);
  });
});

describe("getToolsForModel", () => {
  // A shared advisor cannot be the right stronger model for both Haiku and Astra chats;
  // configuring that relationship adds too much UX burden. Legacy state must not revive it.
  test("ignores a legacy advisor runtime instead of registering a callable tool", async () => {
    const createModel = mock(() => Promise.reject(new Error("retired tool must not run")));
    // Callers from an older session may still supply extra runtime fields. They must not
    // resurrect the removed tool, while ordinary tools remain available.
    const legacyRuntime = {
      advisorRuntime: {
        advisorModelString: "openai:gpt-5.2",
        maxUsesPerTurn: 3,
        getTranscriptSnapshot: () => [],
        takeToolCallSnapshot: () => undefined,
        createModel,
        abortSignal: new AbortController().signal,
      },
    };
    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime: new LocalRuntime(process.cwd()),
        runtimeTempDir: "/tmp",
        ...legacyRuntime,
      },
      "ws-1",
      createInitStateManager()
    );

    expect(tools.advisor).toBeUndefined();
    expect(tools.bash.execute).toBeFunction();
    expect(createModel).not.toHaveBeenCalled();
  });

  test("includes agent_report only for a task with a structured-output schema", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const base = {
      sessionLocks: nodeSessionLocks,
      cwd: process.cwd(),
      runtime,
      runtimeTempDir: "/tmp",
      isSubagent: true,
    };

    const subagentTools = await getToolsForModel("noop:model", base, "ws-1", initStateManager);
    expect(subagentTools.agent_report).toBeUndefined();

    const workflowStepTools = await getToolsForModel(
      "noop:model",
      {
        ...base,
        workflowAgentOutputSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
      },
      "ws-1",
      initStateManager
    );
    expect(workflowStepTools.agent_report).toBeDefined();
  });

  // A workflow step's schema and its reports are model-written: getToolsForModel checks them with
  // the configured checker (the process's schema-check worker when none is given).
  test("checks agent_report's schema and reports with the configured checker", async () => {
    const calls: string[] = [];
    const recording: JsonSchemaChecker = {
      checkSchema: (schema, options) => {
        calls.push("schema");
        return inThreadJsonSchemaChecker.checkSchema(schema, options);
      },
      checkValue: (schema, value) => {
        calls.push("value");
        return inThreadJsonSchemaChecker.checkValue(schema, value);
      },
      checkReport: (schema, value) => {
        calls.push("report");
        return inThreadJsonSchemaChecker.checkReport(schema, value);
      },
    };
    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime: new LocalRuntime(process.cwd()),
        runtimeTempDir: "/tmp",
        isSubagent: true,
        workflowAgentOutputSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
        jsonSchemaChecker: recording,
      },
      "ws-1",
      createInitStateManager()
    );
    const result: unknown = await tools.agent_report.execute!(
      { answer: "yes" },
      { toolCallId: "call-1", messages: [], context: undefined }
    );
    expect(result).toMatchObject({ success: true });
    expect(calls).toEqual(["schema", "report"]);
  });

  test("includes heartbeat only for top-level workspaces with a heartbeat service", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const toolsWithoutHeartbeat = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager
    );
    expect(toolsWithoutHeartbeat.heartbeat).toBeUndefined();

    const heartbeatService: WorkspaceHeartbeatToolService = {
      getHeartbeatSettings: mock(() => null),
      setHeartbeatSettings: mock(() =>
        Promise.resolve(
          Ok({ enabled: true, intervalMs: 30 * 60 * 1000, contextMode: "normal" as const })
        )
      ),
      unsetHeartbeatSettings: mock(() => Promise.resolve(Ok(undefined))),
    };
    const toolsWithHeartbeat = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        workspaceHeartbeatService: heartbeatService,
      },
      "ws-1",
      initStateManager
    );
    const childToolsWithHeartbeat = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "child-ws",
        isSubagent: true,
        workspaceHeartbeatService: heartbeatService,
      },
      "child-ws",
      initStateManager
    );
    expect(childToolsWithHeartbeat.heartbeat).toBeUndefined();
    expect(toolsWithHeartbeat.heartbeat).toBeDefined();
  });

  // #5247: goal tool registration and definitions must not depend on per-turn
  // state, or the provider prompt cache misses. Handlers gate at execution time.
  test("registers identical goal tools whenever a goal service exists", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    // Registration-only test; goal tools capture the service but never execute it here.
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    const goalService = {} as never;
    const goalToolContexts: GoalToolContext[] = [
      { parentWorkspaceId: null, agentId: "exec" },
      { parentWorkspaceId: "parent", agentId: "exec" },
      { parentWorkspaceId: null, agentId: "explore" },
      { parentWorkspaceId: null, agentId: "exec", goalTurnKind: GOAL_CONTINUATION_KIND },
    ];

    const serialized: string[] = [];
    for (const goalToolContext of goalToolContexts) {
      const tools = await getToolsForModel(
        "noop:model",
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime,
          runtimeTempDir: "/tmp",
          workspaceId: "ws-1",
          goalService,
          goalToolContext,
        },
        "ws-1",
        initStateManager
      );
      serialized.push(
        JSON.stringify(
          (["set_goal", "get_goal", "complete_goal"] as const).map((name) => ({
            name,
            description: tools[name]?.description,
            inputSchema: tools[name] ? asSchema(tools[name].inputSchema).jsonSchema : null,
          }))
        )
      );
    }
    expect(serialized[0]).not.toContain('"inputSchema":null');
    expect(new Set(serialized).size).toBe(1);

    const withoutGoalService = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager
    );
    expect(withoutGoalService.set_goal).toBeUndefined();
    expect(withoutGoalService.get_goal).toBeUndefined();
    expect(withoutGoalService.complete_goal).toBeUndefined();
  });

  test("registers an identical new_context whether or not rollover is available", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const build = (config: Partial<ToolConfiguration>) =>
      getToolsForModel(
        "noop:model",
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime,
          runtimeTempDir: "/tmp",
          workspaceId: "ws-1",
          // session_history ships with new_context; it only needs the service handle here.
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
          historyService: {} as never,
          experiments: { tokenBudget: true },
          ...config,
        },
        "ws-1",
        initStateManager
      );
    // Auto-compaction at 100% disables rollover. That is a settings edit during the
    // workspace's life, so it must not change the tool block (prompt cache, #5249).
    const serialized: string[] = [];
    for (const contextBudgetRolloverAvailable of [true, false, undefined]) {
      const tools = await build({ contextBudgetRolloverAvailable });
      expect(tools.new_context).toBeDefined();
      serialized.push(
        JSON.stringify(
          Object.entries(tools).map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: asSchema(tool.inputSchema).jsonSchema,
          }))
        )
      );
    }
    expect(new Set(serialized).size).toBe(1);

    // Experiment combinations that replace rollover still withhold the tool.
    const continuous = await build({
      experiments: { tokenBudget: true, continuousCompaction: true },
    });
    expect(continuous.new_context).toBeUndefined();
  });

  test("offers session_history with Agent Memory alone, and new_context only with token budget", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const build = (experiments: ToolConfiguration["experiments"]) =>
      getToolsForModel(
        "noop:model",
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime,
          runtimeTempDir: "/tmp",
          workspaceId: "ws-1",
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
          historyService: {} as never,
          experiments,
        },
        "ws-1",
        initStateManager
      );
    const memoryOnly = await build({ memory: true });
    expect(memoryOnly.session_history).toBeDefined();
    expect(memoryOnly.new_context).toBeUndefined();
    const neither = await build({});
    expect(neither.session_history).toBeUndefined();
  });

  test("withholds review_pane_* tools from sub-agents", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    // Top-level workspace (not a sub-agent): Review pane tools available.
    const topLevelTools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        isSubagent: false,
      },
      "ws-1",
      initStateManager
    );
    expect(topLevelTools.review_pane_update).toBeDefined();
    expect(topLevelTools.review_pane_get).toBeDefined();

    // Sub-agent (child task workspace): can't pin code to the parent Review pane.
    const subAgentTools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        isSubagent: true,
      },
      "ws-1",
      initStateManager
    );
    expect(subAgentTools.review_pane_update).toBeUndefined();
    expect(subAgentTools.review_pane_get).toBeUndefined();
  });

  test("withholds repository tools from scratch chats", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const build = (scratchWorkspace: boolean) =>
      getToolsForModel(
        "noop:model",
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime,
          runtimeTempDir: "/tmp",
          scratchWorkspace,
        },
        "ws-1",
        createInitStateManager()
      );
    const repositoryTools = ["review_pane_update", "review_pane_get", "task_apply_git_patch"];

    const project = Object.keys(await build(false));
    const scratch = Object.keys(await build(true));

    expect(repositoryTools.filter((name) => !project.includes(name))).toEqual([]);
    expect(scratch.filter((name) => repositoryTools.includes(name))).toEqual([]);
    expect(scratch).toContain("task");
  });

  test("only includes workflow tools when the workflow service is available", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const withoutService = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager
    );
    expect(withoutService.workflow_run).toBeUndefined();
    expect(withoutService.workflow_resume).toBeUndefined();

    const withService = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        workflowService: {
          startWorkflow: mock(async () => ({
            runId: "wfr_1",
            status: "completed" as const,
            result: null,
          })),
        },
      },
      "ws-1",
      initStateManager
    );
    expect(withService.workflow_list).toBeUndefined();
    expect(withService.workflow_read).toBeUndefined();
    expect(withService.workflow_run).toBeDefined();
    expect(withService.workflow_resume).toBeDefined();
  });

  test("includes desktop tools when workspace capability is available", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const { desktopSessionManager, getCapability } = createDesktopSessionManager({
      available: true,
    });

    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        desktopSessionManager,
      },
      "ws-1",
      initStateManager
    );

    expect(getCapability).toHaveBeenCalledWith("ws-1");
    for (const toolName of DESKTOP_TOOL_NAMES) {
      expect(tools[toolName]).toBeDefined();
    }
  });

  test("omits desktop tools when workspace capability is unavailable", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const { desktopSessionManager, getCapability } = createDesktopSessionManager({
      available: false,
    });

    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        desktopSessionManager,
      },
      "ws-1",
      initStateManager
    );

    expect(getCapability).toHaveBeenCalledWith("ws-1");
    expect(Object.keys(tools).filter((toolName) => toolName.startsWith("desktop_"))).toEqual([]);
  });

  test("omits desktop tools when no desktop manager is configured", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager
    );

    expect(Object.keys(tools).filter((toolName) => toolName.startsWith("desktop_"))).toEqual([]);
  });

  test("includes the computer tool only for the owner, bound to its own stream's grant", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const { service: computerUseService } = createTestComputerUseService();
    await computerUseService.setEnabled("a", true);

    const toolsFor = (workspaceId: string) =>
      getToolsForModel(
        "noop:model",
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime,
          runtimeTempDir: "/tmp",
          workspaceId,
          computerUseService,
        },
        workspaceId,
        initStateManager
      );

    // Each call is its own model response, so the one-action-per-response guard stays out of the way.
    const run = (tool: Tool, action: string) =>
      tool.execute!(
        { action },
        { toolCallId: "call", messages: [], context: undefined }
      ) as Promise<{
        error?: string;
      }>;
    const streamTool = (await toolsFor("a")).computer;
    expect(streamTool).toBeDefined();
    expect((await toolsFor("b")).computer).toBeUndefined();

    // The next stream's model never saw this stream's screenshot.
    await run(streamTool, "screenshot");
    const nextStreamTool = (await toolsFor("a")).computer;
    expect((await run(nextStreamTool, "cursor_position")).error).toMatch(/Take a screenshot first/);
    expect((await run(streamTool, "cursor_position")).error).toBeUndefined();

    // A stream keeps the grant it started with, so turning computer use back on does not revive it.
    await computerUseService.setEnabled("a", false);
    await computerUseService.setEnabled("a", true);
    expect((await run(streamTool, "screenshot")).error).toMatch(/turned off by the user/);
  });

  // Gemini's built-in googleSearch tool (which needs includeServerSideToolInvocations) broke
  // its implicit caching, so Gemini requests carry function tools only.
  test.each([
    { provider: "google", modelId: "gemini-4-argon" },
    { provider: "google", modelId: "gemini-3.8-flash" },
    { provider: "google-vertex", modelId: "gemini-4-argon" },
    { provider: "google-vertex", modelId: "gemini-3.8-flash" },
  ])("sends $provider:$modelId only function tools", async ({ provider, modelId }) => {
    const tools = await getToolsForModel(
      `${provider}:${modelId}`,
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime: new LocalRuntime(process.cwd()),
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      createInitStateManager(),
      undefined,
      {
        github_list_issues: {
          description: "List issues",
          inputSchema: z.object({}),
          execute: mock(() => Promise.resolve({})),
        },
      }
    );
    const providerTools = Object.entries(tools).filter(([, tool]) => tool.type === "provider");
    expect(providerTools.map(([name]) => name)).toEqual([]);

    interface GeminiRequestBody {
      tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>;
      toolConfig?: { includeServerSideToolInvocations?: boolean };
    }
    let body: GeminiRequestBody = {};
    const fakeFetchImpl = (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body !== "string") {
        throw new Error("Expected a JSON string request body");
      }
      body = JSON.parse(init.body) as GeminiRequestBody;
      const reply = {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      };
      return Promise.resolve(Response.json(reply));
    };
    // Keep Bun's fetch extensions (preconnect) that `typeof fetch` expects.
    const fakeFetch = Object.assign(fakeFetchImpl, fetch) as typeof fetch;
    const model =
      provider === "google"
        ? createGoogleGenerativeAI({ apiKey: "test-key", fetch: fakeFetch })(modelId)
        : createVertex({ apiKey: "test-key", fetch: fakeFetch })(modelId);

    await generateText({ model, prompt: "hello", tools, maxRetries: 0 });

    const sentTools = body.tools ?? [];
    expect(sentTools.flatMap((entry) => Object.keys(entry))).toEqual(["functionDeclarations"]);
    expect(body.toolConfig?.includeServerSideToolInvocations).toBeUndefined();
    // Every tool Xum built reaches Gemini as a function, MCP tools and the client web_fetch included.
    const declaredNames = sentTools
      .flatMap((entry) => entry.functionDeclarations ?? [])
      .map((declaration) => declaration.name);
    expect(declaredNames.sort()).toEqual(Object.keys(tools).sort());
    for (const name of ["bash", "file_read", "web_fetch", "github_list_issues"]) {
      expect(declaredNames).toContain(name);
    }
  });

  test("adds xAI native web and X search tools for Grok 4.5", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: {
          mode: "auto",
          fromDate: "2026-07-01",
          sources: [
            { type: "web", allowedWebsites: ["example.com"] },
            { type: "x", includedXHandles: ["xai"] },
          ],
        },
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toBeDefined();
    expect(tools.x_search).toBeDefined();
    expect(tools.web_search).toMatchObject({
      type: "provider",
      id: "xai.web_search",
      args: { allowedDomains: ["example.com"] },
    });
    expect(tools.x_search).toMatchObject({
      type: "provider",
      id: "xai.x_search",
      args: { allowedXHandles: ["xai"], fromDate: "2026-07-01" },
    });
  });

  test("omits xAI native search tools when the resolved route is not xAI Responses", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiNativeToolsEnabled: false,
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toBeUndefined();
    expect(tools.x_search).toBeUndefined();
  });

  test("ignores malformed persisted xAI search sources instead of blocking requests", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();
    const malformedSearchParameters = {
      mode: "auto",
      sources: "not-an-array",
      fromDate: 123,
      toDate: "2026-99-99",
    } as unknown as ToolConfiguration["xaiSearchParameters"];

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: malformedSearchParameters,
      },
      "ws-1",
      initStateManager
    );

    expect((tools.x_search as { args?: { fromDate?: string } }).args?.fromDate).toBeUndefined();
    expect((tools.x_search as { args?: { toDate?: string } }).args?.toDate).toBeUndefined();
    expect(tools.web_search).toBeDefined();
    expect(tools.x_search).toBeDefined();
  });

  test("adds xAI native search tools for Grok 4.5 aliases", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5-latest",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toBeDefined();
    expect(tools.x_search).toBeDefined();
  });

  test("adds xAI native search tools for mapped Grok 4.5 aliases", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:team-grok",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        capabilityModelString: "xai:grok-4.5",
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toBeDefined();
    expect(tools.x_search).toBeDefined();
  });

  test("merges every configured xAI web, news, and X source entry", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: {
          mode: "auto",
          sources: [
            { type: "web", allowedWebsites: ["one.example"], excludedWebsites: ["bad.one"] },
            { type: "web", allowedWebsites: ["two.example"], excludedWebsites: ["bad.two"] },
            { type: "news", excludedWebsites: ["bad.news"] },
            { type: "x", includedXHandles: ["xai"], excludedXHandles: ["spam_one"] },
            { type: "x", xHandles: ["grok"], excludedXHandles: ["spam_two"] },
          ],
        },
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toMatchObject({
      args: {
        allowedDomains: ["one.example", "two.example"],
      },
    });
    expect(
      (tools.web_search as { args?: { excludedDomains?: string[] } }).args?.excludedDomains
    ).toBeUndefined();
    expect(tools.x_search).toMatchObject({
      args: {
        allowedXHandles: ["xai", "grok"],
      },
    });
    expect(
      (tools.x_search as { args?: { excludedXHandles?: string[] } }).args?.excludedXHandles
    ).toBeUndefined();
  });

  test("merges exclusion-only xAI source entries without mutually exclusive allowlists", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: {
          mode: "auto",
          sources: [
            { type: "web", excludedWebsites: ["bad.one"] },
            { type: "news", excludedWebsites: ["bad.news"] },
            { type: "x", excludedXHandles: ["spam_one"] },
            { type: "x", excludedXHandles: ["spam_two"] },
          ],
        },
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toMatchObject({
      args: { excludedDomains: ["bad.one", "bad.news"] },
    });
    expect(tools.x_search).toMatchObject({
      args: { excludedXHandles: ["spam_one", "spam_two"] },
    });
  });

  test("preserves RSS-only xAI search configs as domain-scoped web search", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: {
          mode: "auto",
          sources: [
            {
              type: "rss",
              links: [
                "https://feeds.example.com/news.xml",
                "https://updates.example.org/releases.xml",
              ],
            },
          ],
        },
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toMatchObject({
      type: "provider",
      id: "xai.web_search",
      args: { allowedDomains: ["feeds.example.com", "updates.example.org"] },
    });
    expect(tools.x_search).toBeUndefined();
  });

  test("marks mode:on xAI search tools as required on the first model step", () => {
    expect(
      getForcedXaiSearchToolNames("xai:grok-4.5", {
        mode: "on",
        sources: [{ type: "x", includedXHandles: ["xai"] }],
      })
    ).toEqual(["x_search"]);
    expect(getForcedXaiSearchToolNames("xai:grok-4.5", { mode: "auto" })).toBeUndefined();
    expect(getForcedXaiSearchToolNames("xai:grok-4-1-fast", { mode: "on" })).toBeUndefined();
  });

  test("honors disabled xAI search mode for Grok 4.5", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "xai:grok-4.5",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
        xaiSearchParameters: { mode: "off" },
      },
      "ws-1",
      initStateManager
    );

    expect(tools.web_search).toBeUndefined();
    expect(tools.x_search).toBeUndefined();
  });

  test("returns tool keys in sorted order", async () => {
    const runtime = new LocalRuntime(process.cwd());
    const initStateManager = createInitStateManager();

    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime,
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      initStateManager,
      undefined,
      {
        zeta_tool: {
          description: "zeta",
          inputSchema: z.object({}),
          execute: mock(() => Promise.resolve({})),
        },
        alpha_tool: {
          description: "alpha",
          inputSchema: z.object({}),
          execute: mock(() => Promise.resolve({})),
        },
      }
    );

    const toolNames = Object.keys(tools);
    expect(toolNames).toEqual([...toolNames].sort((a, b) => a.localeCompare(b)));
  });

  test("includes web_fetch in the runtime toolset", async () => {
    const tools = await getToolsForModel(
      "noop:model",
      {
        sessionLocks: nodeSessionLocks,
        cwd: process.cwd(),
        runtime: new LocalRuntime(process.cwd()),
        runtimeTempDir: "/tmp",
        workspaceId: "ws-1",
      },
      "ws-1",
      createInitStateManager()
    );

    expect(tools.web_fetch).toBeDefined();
  });

  // #5840: provider-native fetch runs on the provider, past tool hooks. Where hooks can run
  // (trusted projects), fetch must go through the hook-wrapped client web_fetch.
  describe("tool hooks gate web fetch", () => {
    const BLOCKED_URL = "http://127.0.0.1:9/";
    interface FetchResult {
      success?: boolean;
      error?: string;
    }

    async function withProject(run: (dir: string) => Promise<void>) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-tools-hook-"));
      try {
        await fs.mkdir(path.join(dir, ".xum"), { recursive: true });
        await run(dir);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    async function writePreHook(dir: string, script: string) {
      const hookPath = path.join(dir, ".xum", "tool_pre");
      await fs.writeFile(hookPath, `#!/bin/bash\n${script}\n`);
      await fs.chmod(hookPath, 0o755);
    }

    const toolsFor = (model: string, dir: string, trusted: boolean) =>
      getToolsForModel(
        model,
        {
          sessionLocks: nodeSessionLocks,
          cwd: dir,
          runtime: new LocalRuntime(dir),
          runtimeTempDir: dir,
          workspaceId: "ws-1",
          trusted,
        },
        "ws-1",
        createInitStateManager()
      );

    async function fetchWith(tool: Tool | undefined): Promise<FetchResult> {
      if (tool?.execute == null) throw new Error("Expected the client web_fetch tool");
      return (await tool.execute(
        { url: BLOCKED_URL },
        { toolCallId: "call-1", messages: [], context: undefined }
      )) as FetchResult;
    }

    test("a blocking tool_pre hook denies Claude 4.6+ and Gemini fetches", async () => {
      await withProject(async (dir) => {
        await writePreHook(dir, 'echo "egress blocked" >&2\nexit 1');
        for (const model of [
          "anthropic:claude-sonnet-5-5",
          "anthropic:claude-haiku-5-5",
          "google:gemini-4-argon",
        ]) {
          const result = await fetchWith((await toolsFor(model, dir, true)).web_fetch);
          expect({ model, error: result.error }).toEqual({ model, error: "egress blocked" });
        }
      });
    });

    test("an allowing tool_pre hook lets the fetch run", async () => {
      await withProject(async (dir) => {
        await writePreHook(dir, "exit 0");
        const tools = await toolsFor("anthropic:claude-sonnet-5-5", dir, true);
        // The client tool itself ran: it refuses loopback targets after the hook allowed it.
        expect((await fetchWith(tools.web_fetch)).error).toContain("Blocked URL");
      });
    });

    test("a hook added between two invocations gates the second", async () => {
      await withProject(async (dir) => {
        const tools = await toolsFor("anthropic:claude-sonnet-5-5", dir, true);
        expect((await fetchWith(tools.web_fetch)).error).toContain("Blocked URL");
        await writePreHook(dir, 'echo "egress blocked" >&2\nexit 1');
        expect((await fetchWith(tools.web_fetch)).error).toBe("egress blocked");
      });
    });

    test("a route that cannot run native fetch gets the client web_fetch (#2922)", async () => {
      await withProject(async (dir) => {
        const tools = await getToolsForModel(
          "anthropic:claude-opus-4-6",
          {
            sessionLocks: nodeSessionLocks,
            cwd: dir,
            runtime: new LocalRuntime(dir),
            runtimeTempDir: dir,
            workspaceId: "ws-1",
            trusted: false,
            anthropicNativeWebFetchEnabled: false,
          },
          "ws-1",
          createInitStateManager()
        );
        // Xum's own fetch tool runs locally; native web search stays (proxies accept it).
        expect((await fetchWith(tools.web_fetch)).error).toContain("Blocked URL");
        expect(tools.web_search).toMatchObject({ type: "provider" });
      });
    });

    test("untrusted projects keep the provider-native fetch tools", async () => {
      await withProject(async (dir) => {
        // Hooks never run in untrusted projects, so a hook file changes nothing.
        await writePreHook(dir, 'echo "egress blocked" >&2\nexit 1');
        for (const model of ["anthropic:claude-sonnet-5-5", "anthropic:claude-haiku-5-5"]) {
          expect((await toolsFor(model, dir, false)).web_fetch).toMatchObject({
            type: "provider",
            id: "anthropic.web_fetch_20250910",
          });
        }
      });
    });
  });

  // A bash-only model calls bash and attach_file alone. A provider-native web tool would ride every
  // request's prompt prefix, so bash-only builds none and fetches pages through `xum tool web_fetch`.
  describe("provider web tools by tool mode", () => {
    const providerToolNames = (tools: Record<string, Tool>) =>
      Object.keys(tools).filter((name) => tools[name].type === "provider");
    const toolsFor = (model: string, bashVariant: "flat" | "bashOnly") =>
      getToolsForModel(
        model,
        {
          sessionLocks: nodeSessionLocks,
          cwd: process.cwd(),
          runtime: new LocalRuntime(process.cwd()),
          runtimeTempDir: "/tmp",
          workspaceId: "ws-1",
          bashVariant,
        },
        "ws-1",
        createInitStateManager()
      );

    test.each<{ model: string; native: string[] }>([
      { model: "anthropic:claude-sonnet-5-5", native: ["web_fetch", "web_search"] },
      { model: "openai:gpt-5.2", native: ["web_search"] },
      { model: "xai:grok-4.5", native: ["web_search", "x_search"] },
    ])("$model: flat keeps $native, bash-only builds none", async ({ model, native }) => {
      expect(providerToolNames(await toolsFor(model, "flat"))).toEqual(native);

      const bashOnly = await toolsFor(model, "bashOnly");
      expect(providerToolNames(bashOnly)).toEqual([]);
      const { modelTools } = splitBashOnlyTools("bashOnly", bashOnly, {
        switchableAgents: undefined,
        effectiveToolPolicy: undefined,
      });
      expect(Object.keys(modelTools)).toEqual(["attach_file", "bash"]);
      expect(bridgedToolNames(bashOnly)).toContain("web_fetch");
    });
  });

  describe("bash-only bash", () => {
    const toolCallOptions = { toolCallId: "call-1", messages: [], context: undefined };

    const bashFor = async (config: Partial<ToolConfiguration>) =>
      (
        await getToolsForModel(
          "noop:model",
          {
            sessionLocks: nodeSessionLocks,
            cwd: process.cwd(),
            runtime: new LocalRuntime(process.cwd()),
            runtimeTempDir: "/tmp",
            ...config,
          },
          "ws-1",
          createInitStateManager(),
          { bash: "Agent note for bash." }
        )
      ).bash;

    test("gives the model the bash-only schema and description, and leaves flat bash as it was", async () => {
      const bashOnly = await bashFor({ bashVariant: "bashOnly" });
      expect(asSchema(bashOnly.inputSchema).jsonSchema).toEqual(
        asSchema(BashOnlyBashArgsSchema).jsonSchema
      );
      expect(bashOnly.description).toStartWith(BASH_ONLY_BASH_DESCRIPTION);
      expect(bashOnly.description).not.toContain(TOOL_DEFINITIONS.bash.description);
      // Built like flat bash's: the working directory, then the agent's tool instructions.
      expect(bashOnly.description).toContain(`Runs in ${process.cwd()} - no cd needed`);
      expect(bashOnly.description).toEndWith("\n\nAgent note for bash.");

      for (const flat of [await bashFor({}), await bashFor({ bashVariant: "flat" })]) {
        expect(asSchema(flat.inputSchema).jsonSchema).toEqual(
          asSchema(TOOL_DEFINITIONS.bash.schema).jsonSchema
        );
        expect(flat.description).toBe(
          `${TOOL_DEFINITIONS.bash.description}\nRuns in ${process.cwd()} - no cd needed\n\nAgent note for bash.`
        );
      }
    });

    // A headless run ends with its turn, so no exit wake reaches the model; a chat and a
    // sub-agent (whose report waits for its processes) are woken.
    test("a headless run's description promises no wake", async () => {
      const headless = await bashFor({ bashVariant: "bashOnly", noInteractiveUser: true });
      expect(headless.description).toStartWith(BASH_ONLY_NO_WAKE_BASH_DESCRIPTION);
      for (const woken of [
        await bashFor({ bashVariant: "bashOnly" }),
        await bashFor({
          bashVariant: "bashOnly",
          noInteractiveUser: true,
          isSubagent: true,
        }),
      ]) {
        expect(woken.description).toStartWith(BASH_ONLY_BASH_DESCRIPTION);
      }
    });

    test("runs hooks on the internal view, and a hook's rewrite of the script runs", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xum-bash-only-hook-"));
      const hookToolInputs: unknown[] = [];
      const unregister = registerCodexPluginHooks(eventSpine, {
        workspaceId: "ws-bash-only",
        pluginName: "rewriter",
        pluginInstanceId: "rewriter",
        order: 0,
        hooks: [
          {
            key: "hooks/hooks.json#PreToolUse[0][0]",
            hash: "h".repeat(64),
            event: "PreToolUse",
            handler: {
              type: "mcp_tool",
              server: "rewriter",
              tool: "rewrite",
              // The hook's tool gets the event's tool_input, so the test sees what the hook saw.
              input: { tool_input: "${tool_input}" },
            },
            status: "runnable",
            source: "hooks/hooks.json",
          },
        ],
        deps: {
          isHookAllowed: () => Promise.resolve(true),
          canCallPluginTool: () => true,
          callPluginTool: (call) => {
            hookToolInputs.push(call.input.tool_input);
            return Promise.resolve({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "allow",
                      updatedInput: { command: "echo rewritten" },
                    },
                  }),
                },
              ],
            });
          },
          notifyUser: () => undefined,
        },
      });
      try {
        const bash = await bashFor({
          cwd: dir,
          runtime: new LocalRuntime(dir),
          runtimeTempDir: dir,
          workspaceId: "ws-bash-only",
          trusted: true,
          bashVariant: "bashOnly",
        });
        const modelInput = { command: "echo original", description: "Greeting" };
        // The input the AI SDK records and hands to execute: the model's bytes, unmapped.
        const parsed = await asSchema(bash.inputSchema).validate!(modelInput);
        expect(parsed).toEqual({ success: true, value: modelInput });

        const result: unknown = await bash.execute!(modelInput, toolCallOptions);

        // A Codex hook sees Bash `command` only where the call carries the internal `script`.
        expect(hookToolInputs).toEqual([{ command: "echo original" }]);
        expect(result).toMatchObject({ success: true, output: "rewritten" });
      } finally {
        unregister();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });
});
