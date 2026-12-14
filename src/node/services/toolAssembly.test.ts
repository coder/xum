import { resolveToolPolicyForAgent } from "./agentDefinitions/resolveToolPolicy";
import { isSessionHistoryDisabled } from "@/common/utils/tools/toolPolicy";
import { resolveAgentFrontmatter } from "./agentDefinitions/agentDefinitionsService";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { Tool } from "ai";

import { applyToolPolicyAndGrants } from "./toolAssembly";
import { DisposableTempDir } from "@/node/services/tempDir";
// The Node layer: these tests read through host runtimes.
import { nodeRuntimeFactory as runtimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";

function executableTool(description: string): Tool {
  return {
    description,
    inputSchema: z.object({}),
    execute: () => Promise.resolve({ success: true }),
  } as unknown as Tool;
}

describe("applyToolPolicyAndGrants", () => {
  test("grant-denied tools are hidden from the model", () => {
    const result = applyToolPolicyAndGrants({
      allTools: {
        bash: executableTool("Run a command"),
        file_read: executableTool("Read a file"),
      },
      effectiveToolPolicy: undefined,
      capabilityGrants: {
        version: 1,
        bridgeTools: { allow: ["file_read"] },
        vars: false,
        hostEvents: false,
      },
    });
    expect(Object.keys(result)).toEqual(["file_read"]);
  });
});

describe("one tool set across agent-mode switches (#5253)", () => {
  const planPolicy = [
    { regex_match: ".*", action: "disable" as const },
    { regex_match: "file_read", action: "enable" as const },
  ];
  const execPolicy = [
    { regex_match: ".*", action: "disable" as const },
    { regex_match: "file_read|mutate", action: "enable" as const },
  ];

  function toolsWithSideEffect() {
    const calls: unknown[] = [];
    const allTools: Record<string, Tool> = {
      mutate: {
        description: "Change something",
        inputSchema: z.object({}),
        execute: (input: unknown) => {
          calls.push(input);
          return Promise.resolve({ success: true });
        },
      } as unknown as Tool,
      file_read: executableTool("Read a file"),
      secret_admin: executableTool("Allowed by no switchable agent"),
    };
    return { allTools, calls };
  }

  const assemble = (
    allTools: Record<string, Tool>,
    active: typeof planPolicy,
    activeAgentId: string
  ) =>
    applyToolPolicyAndGrants({
      allTools,
      effectiveToolPolicy: active,
      switchableAgentToolPolicies: [active, planPolicy, execPolicy],
      activeAgentId,
    });

  test("advertises the same tools in every mode and refuses the active mode's denied tools", async () => {
    const { allTools, calls } = toolsWithSideEffect();
    const inPlan = assemble(allTools, planPolicy, "plan");
    const inExec = assemble(allTools, execPolicy, "exec");

    const shape = (tools: Record<string, Tool>) =>
      JSON.stringify(Object.entries(tools).map(([name, tool]) => [name, tool.description]));
    expect(shape(inPlan)).toBe(shape(inExec));
    // Tools no switchable agent allows stay out, as before.
    expect(Object.keys(inPlan)).toEqual(["mutate", "file_read"]);

    const options = { toolCallId: "call-1", messages: [], context: undefined };
    expect(await inPlan.mutate.execute!({}, options)).toEqual({
      success: false,
      error: "Tool 'mutate' is not allowed in plan mode. Switch agents to use it.",
    });
    expect(calls).toEqual([]);
    expect(await inExec.mutate.execute!({}, options)).toEqual({ success: true });
    expect(calls).toHaveLength(1);
  });

  test("a denied provider-executed tool stays absent instead of getting a local refusal", () => {
    const { allTools } = toolsWithSideEffect();
    // Provider-executed: the provider runs it server-side, never a local execute.
    allTools.native_search = { type: "provider", id: "test.search", args: {} } as unknown as Tool;
    const nativePolicy = [
      ...execPolicy,
      { regex_match: "native_search", action: "enable" as const },
    ];
    const tools = applyToolPolicyAndGrants({
      allTools,
      effectiveToolPolicy: planPolicy,
      switchableAgentToolPolicies: [planPolicy, nativePolicy],
      activeAgentId: "plan",
    });
    expect(tools.native_search).toBeUndefined();
    expect(tools.mutate).toBeDefined();
  });

  test("a caller deny keeps the tool block and refuses with the caller's text", async () => {
    const { allTools, calls } = toolsWithSideEffect();
    const callerDeny = [{ regex_match: "mutate", action: "disable" as const }];
    // Agent resolution keeps the caller's disable rules out of the union (#5253).
    const assembleWithCaller = (callerToolPolicy?: typeof callerDeny) =>
      applyToolPolicyAndGrants({
        allTools,
        effectiveToolPolicy: [...execPolicy, ...(callerToolPolicy ?? [])],
        switchableAgentToolPolicies: [execPolicy, planPolicy],
        callerToolPolicy,
        activeAgentId: "exec",
      });
    const plain = assembleWithCaller();
    const denied = assembleWithCaller(callerDeny);

    const shape = (tools: Record<string, Tool>) =>
      JSON.stringify(Object.entries(tools).map(([name, tool]) => [name, tool.description]));
    expect(shape(denied)).toBe(shape(plain));
    const options = { toolCallId: "call-1", messages: [], context: undefined };
    expect(await denied.mutate.execute!({}, options)).toEqual({
      success: false,
      error: "Tool 'mutate' is disabled for this turn.",
    });
    expect(calls).toEqual([]);
  });

  test("a refused tool_catalog_search stays absent, so MCP tools are not deferred behind it", () => {
    const { allTools } = toolsWithSideEffect();
    allTools.tool_catalog_search = executableTool("Search the tool catalog");
    const denySearch = [{ regex_match: "tool_catalog_search", action: "disable" as const }];
    const tools = applyToolPolicyAndGrants({
      allTools,
      effectiveToolPolicy: denySearch,
      switchableAgentToolPolicies: [[]],
      callerToolPolicy: denySearch,
      activeAgentId: "exec",
    });
    expect(tools.tool_catalog_search).toBeUndefined();
    expect(tools.mutate).toBeDefined();
  });

  test("a caller policy that leaves no tools sends no tools, not refusal stubs", () => {
    const { allTools } = toolsWithSideEffect();
    const denyAll = [{ regex_match: ".*", action: "disable" as const }];
    const tools = applyToolPolicyAndGrants({
      allTools,
      effectiveToolPolicy: [...execPolicy, ...denyAll],
      switchableAgentToolPolicies: [execPolicy, planPolicy],
      callerToolPolicy: denyAll,
      activeAgentId: "exec",
    });
    expect(Object.keys(tools)).toEqual([]);
  });
});

describe("token budget history policy", () => {
  test.each([
    { add: [], allowed: false },
    { add: ["file_read"], allowed: false },
    { add: ["session_history"], allowed: true },
    { add: ["session_.*"], allowed: true },
    { add: [".*"], allowed: true },
  ])("recovery follows the agent allowlist: $add", ({ add, allowed }) => {
    const policy = resolveToolPolicyForAgent({
      agents: [{ tools: { add } }],
      isSubagent: false,
      disableTaskToolsForDepth: false,
    });
    expect(isSessionHistoryDisabled(policy)).toBe(!allowed);
    const history = executableTool("History");
    const result = applyToolPolicyAndGrants({
      allTools: { session_history: history, file_read: executableTool("Read") },
      effectiveToolPolicy: policy,
    });
    if (allowed) {
      expect(result.session_history).toBe(history);
    } else {
      expect(result.session_history).toBeUndefined();
    }
  });

  test.each(["exec", "plan", "explore"])(
    "%s retains recovery through its built-in inherited policy",
    async (agentId) => {
      using tempDir = new DisposableTempDir("history-policy");
      const agent = await resolveAgentFrontmatter(
        new LocalRuntime(tempDir.path),
        tempDir.path,
        agentId,
        { runtimeFactory }
      );
      const policy = resolveToolPolicyForAgent({
        agents: [agent],
        isSubagent: agentId === "explore",
        disableTaskToolsForDepth: false,
      });
      const history = executableTool("History");
      const result = applyToolPolicyAndGrants({
        allTools: { session_history: history },
        effectiveToolPolicy: policy,
      });
      expect(isSessionHistoryDisabled(policy)).toBe(false);
      expect(result.session_history).toBe(history);
    }
  );

  test.each(["session_history", "^session_history$", "session_.*", ".*"])(
    "explicit %s disable blocks assembly and rollover gate",
    (name) => {
      const policy = resolveToolPolicyForAgent({
        agents: [{ tools: { remove: [name] } }, { tools: { add: [".*"] } }],
        isSubagent: false,
        disableTaskToolsForDepth: false,
      });
      expect(isSessionHistoryDisabled(policy)).toBe(true);
      const result = applyToolPolicyAndGrants({
        allTools: { session_history: executableTool("History") },
        effectiveToolPolicy: policy,
      });
      expect(result.session_history).toBeUndefined();
    }
  );

  test("the last matching regex rule controls history access", () => {
    const policy = [
      { regex_match: "session_history", action: "disable" as const },
      { regex_match: ".*", action: "enable" as const },
    ];
    const assemble = (effectiveToolPolicy: typeof policy) =>
      applyToolPolicyAndGrants({
        allTools: { session_history: executableTool("History") },
        effectiveToolPolicy,
      });
    expect(isSessionHistoryDisabled(policy)).toBe(false);
    expect(assemble(policy).session_history).toBeDefined();
    const disabledAgain = [...policy, { regex_match: "session_.*", action: "disable" as const }];
    expect(isSessionHistoryDisabled(disabledAgain)).toBe(true);
    expect(assemble(disabledAgain).session_history).toBeUndefined();
  });
});

describe("models_list exposure", () => {
  // Built-in agents use `tools.add: [".*"]` with explicit removes, so the read-only
  // catalog must survive every built-in policy, the sub-agent hard-deny and the
  // depth-limit denial (which covers task* only).
  test.each([
    { agentId: "exec", isSubagent: false, disableTaskToolsForDepth: false },
    { agentId: "plan", isSubagent: false, disableTaskToolsForDepth: false },
    { agentId: "explore", isSubagent: true, disableTaskToolsForDepth: false },
    { agentId: "explore", isSubagent: true, disableTaskToolsForDepth: true },
  ])(
    "$agentId (subagent=$isSubagent, depthDenied=$disableTaskToolsForDepth) keeps models_list",
    async ({ agentId, isSubagent, disableTaskToolsForDepth }) => {
      using tempDir = new DisposableTempDir("models-list-policy");
      const agent = await resolveAgentFrontmatter(
        new LocalRuntime(tempDir.path),
        tempDir.path,
        agentId,
        { runtimeFactory }
      );
      const policy = resolveToolPolicyForAgent({
        agents: [agent],
        isSubagent,
        disableTaskToolsForDepth,
      });
      const modelsList = executableTool("List models");
      const result = applyToolPolicyAndGrants({
        allTools: { models_list: modelsList, ask_user_question: executableTool("Ask") },
        effectiveToolPolicy: policy,
      });
      expect(result.models_list).toBe(modelsList);
      // Sanity: the sub-agent hard-deny is active in the sub-agent rows (exec removes
      // ask_user_question through its own definition, so only assert where the deny applies).
      if (isSubagent) {
        expect(result.ask_user_question).toBeUndefined();
      }
    }
  );
});
