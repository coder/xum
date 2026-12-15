import * as fs from "node:fs/promises";
import * as path from "node:path";

import { describe, expect, spyOn, test } from "bun:test";

import type { ProjectsConfig } from "@/common/types/project";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { HostKeyShellRemoteRuntime } from "@/node/runtime/testRemoteRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import {
  AgentDefinitionRequestCache,
  readAgentDefinition,
  resolveAgentBody,
} from "./agentDefinitions/agentDefinitionsService";
import { resolveAgentInheritanceChain } from "./agentDefinitions/resolveAgentInheritanceChain";
import { resolveChainAgentCacheTtl } from "./agentDefinitions/resolveNodeAgentAiSettings";
import * as agentDefinitionsService from "./agentDefinitions/agentDefinitionsService";
import { RuntimeError } from "@/node/runtime/Runtime";
import { getLegacyModeForAgentMetadata, resolveAgentForStream } from "./agentResolution";
import { buildStreamSystemContext } from "./turnContextAssembler";
import { applyToolPolicyAndGrants } from "./toolAssembly";
import { applyToolPolicy, type ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { Tool } from "ai";
import { z } from "zod";
import { nodeRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";
import type { RuntimeFactory } from "@/node/services/runtimeFactory/runtimeFactoryService";

const PARENT_WORKSPACE_ID = "parent-workspace";
const CHILD_WORKSPACE_ID = "child-workspace";

function createSubagentMetadata(params: {
  projectPath: string;
  agentId: string;
  agentType?: string;
}): WorkspaceMetadata {
  return {
    id: CHILD_WORKSPACE_ID,
    name: CHILD_WORKSPACE_ID,
    projectName: path.basename(params.projectPath),
    projectPath: params.projectPath,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    parentWorkspaceId: PARENT_WORKSPACE_ID,
    agentId: params.agentId,
    agentType: params.agentType ?? params.agentId,
  };
}

describe("getLegacyModeForAgentMetadata", () => {
  test("omits legacy mode metadata for custom or derived agents", () => {
    expect(getLegacyModeForAgentMetadata("explore", "exec", undefined)).toBeUndefined();
    expect(getLegacyModeForAgentMetadata("custom-plan", "plan", undefined)).toBeUndefined();
    expect(getLegacyModeForAgentMetadata("exec", "exec", undefined)).toBe("exec");
    expect(getLegacyModeForAgentMetadata("plan", "plan", undefined)).toBe("plan");
    expect(getLegacyModeForAgentMetadata("compact", "compact", undefined)).toBe("compact");
  });
});

describe("resolveAgentForStream transport failures (#4438)", () => {
  async function resolveExploreChild(readFailure: Error) {
    using tempDir = new DisposableTempDir("agent-resolution-transport");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });
    const metadata = createSubagentMetadata({ projectPath, agentId: "", agentType: "explore" });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: projectPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: projectPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "",
                agentType: "explore",
              },
            ],
          },
        ],
      ]),
    };
    const realRead = agentDefinitionsService.readAgentDefinition;
    const read = spyOn(agentDefinitionsService, "readAgentDefinition").mockImplementation(
      (runtime, workspacePath, agentId, options) =>
        agentId === "explore"
          ? Promise.reject(readFailure)
          : realRead(runtime, workspacePath, agentId, options)
    );
    try {
      return await resolveAgentForStream({
        runtimeFactory: nodeRuntimeFactory,
        workspaceId: CHILD_WORKSPACE_ID,
        metadata,
        runtime: new LocalRuntime(projectPath),
        workspacePath: projectPath,
        requestedAgentId: "exec",
        disableWorkspaceAgents: false,
        callerToolPolicy: undefined,
        cfg,
        emitError: () => undefined,
      }).catch((error: unknown) => error);
    } finally {
      read.mockRestore();
    }
  }

  test("does not fall back to exec when the agent read fails in transport", async () => {
    const outcome = await resolveExploreChild(
      new RuntimeError("ssh: Connection refused", "network")
    );
    expect(outcome).toMatchObject({ type: "network" });
  });

  test("still falls back to exec when the agent is missing", async () => {
    const outcome = await resolveExploreChild(new Error("Agent definition not found: explore"));
    expect(outcome).toMatchObject({ success: true, data: { effectiveAgentId: "exec" } });
  });
});

describe("resolveAgentForStream agent identity", () => {
  test("preserves legacy child agentType when persisted agentId is blank", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-legacy-agent-type");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "",
      agentType: "explore",
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: projectPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: projectPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "",
                agentType: "explore",
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(projectPath),
      workspacePath: projectPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.effectiveAgentId).toBe("explore");
  });

  test("resolves parent-only project agents for child workspaces", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-parent-only-agent");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    const customAgentId = "custom-plan-runner";
    await fs.mkdir(path.join(parentPath, ".mux", "agents"), { recursive: true });
    await fs.mkdir(childPath, { recursive: true });
    await fs.writeFile(
      path.join(parentPath, ".mux", "agents", `${customAgentId}.md`),
      [
        "---",
        "name: Custom Plan Runner",
        "base: plan",
        "subagent:",
        "  runnable: true",
        "---",
        "Parent-only plan-like agent.",
        "",
      ].join("\n")
    );

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "",
      agentType: customAgentId,
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: parentPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "",
                agentType: customAgentId,
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentDiscoveryPath).toBe(parentPath);
    expect(result.data.effectiveAgentId).toBe(customAgentId);
    expect(result.data.agentIsPlanLike).toBe(true);
    expect(result.data.effectiveMode).toBe("plan");
  });

  test("builds the parent's discovery runtime through the RuntimeFactory it was given", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-parent-factory");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    const customAgentId = "factory-reviewer";
    await fs.mkdir(path.join(parentPath, ".mux", "agents"), { recursive: true });
    await fs.mkdir(childPath, { recursive: true });
    await fs.writeFile(
      path.join(parentPath, ".mux", "agents", `${customAgentId}.md`),
      ["---", "name: Factory Reviewer", "subagent:", "  runnable: true", "---", "Body.", ""].join(
        "\n"
      )
    );
    // The config points the parent at a folder that does not exist: only the factory's
    // context reaches the parent checkout.
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              {
                id: PARENT_WORKSPACE_ID,
                name: PARENT_WORKSPACE_ID,
                path: path.join(projectPath, "missing"),
              },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "",
                agentType: customAgentId,
              },
            ],
          },
        ],
      ]),
    };
    const runtimeFactory: RuntimeFactory = {
      ...nodeRuntimeFactory,
      createRuntimeContextForWorkspace: () => ({
        runtime: new LocalRuntime(parentPath),
        workspacePath: parentPath,
      }),
    };

    const result = await resolveAgentForStream({
      runtimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata: createSubagentMetadata({ projectPath, agentId: "", agentType: customAgentId }),
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentDiscoveryPath).toBe(parentPath);
    expect(result.data.effectiveAgentId).toBe(customAgentId);
  });

  test("tries legacy project agentType before stale built-in agentId fallback", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-stale-built-in-agent-id");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    const customAgentId = "parent-only-reviewer";
    await fs.mkdir(path.join(parentPath, ".mux", "agents"), { recursive: true });
    await fs.mkdir(childPath, { recursive: true });
    await fs.writeFile(
      path.join(parentPath, ".mux", "agents", `${customAgentId}.md`),
      [
        "---",
        "name: Parent Only Reviewer",
        "base: plan",
        "subagent:",
        "  runnable: true",
        "---",
        "Parent-only reviewer agent.",
        "",
      ].join("\n")
    );

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "exec",
      agentType: customAgentId,
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: parentPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "exec",
                agentType: customAgentId,
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.effectiveAgentId).toBe(customAgentId);
    expect(result.data.agentDiscoveryPath).toBe(parentPath);
    expect(result.data.effectiveMode).toBe("plan");
  });

  test("keeps canonical legacy agentType when stale agentId has a project override", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-stale-project-agent-id");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    await fs.mkdir(path.join(childPath, ".mux", "agents"), { recursive: true });
    await fs.mkdir(parentPath, { recursive: true });
    await fs.writeFile(
      path.join(childPath, ".mux", "agents", "exec.md"),
      [
        "---",
        "name: Stale Exec Override",
        "base: plan",
        "subagent:",
        "  runnable: true",
        "---",
        "This stale project exec override must not beat the task's legacy Explore identity.",
        "",
      ].join("\n")
    );

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "exec",
      agentType: "explore",
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: parentPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "exec",
                agentType: "explore",
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.effectiveAgentId).toBe("explore");
    expect(result.data.agentDefinition.scope).toBe("built-in");
    expect(result.data.effectiveMode).toBe("exec");
  });

  test("tries legacy agentType when modern agentId is valid but unavailable", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-stale-agent-id");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    await fs.mkdir(childPath, { recursive: true });

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "missing-agent",
      agentType: "explore",
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: parentPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "missing-agent",
                agentType: "explore",
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.effectiveAgentId).toBe("explore");
  });

  test("prefers child project overrides before parent built-in fallback", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-child-project-override");
    const projectPath = path.join(tempDir.path, "project");
    const parentPath = path.join(projectPath, "parent");
    const childPath = path.join(projectPath, "child");
    await fs.mkdir(path.join(childPath, ".mux", "agents"), { recursive: true });
    await fs.mkdir(parentPath, { recursive: true });
    await fs.writeFile(
      path.join(childPath, ".mux", "agents", "exec.md"),
      [
        "---",
        "name: Child Exec Override",
        "base: plan",
        "subagent:",
        "  runnable: true",
        "---",
        "Child project override for Exec.",
        "",
      ].join("\n")
    );

    const metadata = createSubagentMetadata({
      projectPath,
      agentId: "exec",
    });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: parentPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: childPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "exec",
                agentType: "exec",
              },
            ],
          },
        ],
      ]),
    };

    const result = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: CHILD_WORKSPACE_ID,
      metadata,
      runtime: new LocalRuntime(childPath),
      workspacePath: childPath,
      requestedAgentId: "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg,
      emitError: () => undefined,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentDefinition.scope).toBe("project");
    expect(result.data.agentDefinition.frontmatter.name).toBe("Child Exec Override");
    expect(result.data.effectiveMode).toBe("plan");
  });
});

describe("resolveAgentForStream strict resolution", () => {
  function createTopLevelMetadata(
    projectPath: string,
    workflowTask?: WorkspaceMetadata["workflowTask"]
  ): WorkspaceMetadata {
    return {
      id: PARENT_WORKSPACE_ID,
      name: PARENT_WORKSPACE_ID,
      projectName: path.basename(projectPath),
      projectPath,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      ...(workflowTask != null ? { workflowTask } : {}),
    };
  }

  async function resolveTopLevel(params: {
    projectPath: string;
    agentId: string;
    strictAgentResolution:
      | boolean
      | {
          expectedScope: "project" | "global" | "built-in";
          expectedSource?: string;
          expectedChain?: Array<{
            id: string;
            scope: "project" | "global" | "built-in";
            source?: string;
          }>;
        };
    agentAiDefaults?: ProjectsConfig["agentAiDefaults"];
    onError?: (event: { errorType?: string }) => void;
    /** The workflow step a step turn's target carries (it has no parent). */
    workflowTask?: WorkspaceMetadata["workflowTask"];
  }) {
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          params.projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: params.projectPath },
            ],
          },
        ],
      ]),
      ...(params.agentAiDefaults ? { agentAiDefaults: params.agentAiDefaults } : {}),
    };
    return await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: PARENT_WORKSPACE_ID,
      metadata: createTopLevelMetadata(params.projectPath, params.workflowTask),
      runtime: new LocalRuntime(params.projectPath),
      workspacePath: params.projectPath,
      requestedAgentId: params.agentId,
      disableWorkspaceAgents: false,
      strictAgentResolution: params.strictAgentResolution,
      callerToolPolicy: undefined,
      cfg,
      emitError: (event) => params.onError?.(event),
    });
  }

  test("unresolvable explicit agent fails loudly instead of falling back to exec", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-unknown");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    // Default behavior: silent exec fallback keeps ordinary sends usable.
    const lenient = await resolveTopLevel({
      projectPath,
      agentId: "doesnotexist",
      strictAgentResolution: false,
    });
    expect(lenient.success).toBe(true);
    if (lenient.success) expect(lenient.data.effectiveAgentId).toBe("exec");

    // Strict mode (explicit workspace-turn overrides): running a different agent
    // than requested must fail the stream, not silently swap in exec — and the
    // failure is deterministic, so it must be classified non-retryable
    // (agent_resolution) instead of the retryable catch-all.
    const emittedErrorTypes: Array<string | undefined> = [];
    const strict = await resolveTopLevel({
      projectPath,
      agentId: "doesnotexist",
      strictAgentResolution: true,
      onError: (event) => emittedErrorTypes.push(event.errorType),
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("could not be resolved");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }
    expect(emittedErrorTypes).toEqual(["agent_resolution"]);
  });

  test("hidden explicit agent fails loudly in strict mode for top-level workspaces", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-hidden");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    // A definition hidden between launch-time validation and streaming (init hook or
    // concurrent edit): strict sends must uphold the workspace-task contract that
    // internal agents are ineligible instead of running the hidden policy.
    await fs.writeFile(
      path.join(agentsDir, "custom.md"),
      ["---", "name: Custom", "base: exec", "ui:", "  hidden: true", "---", "Hidden agent."].join(
        "\n"
      )
    );

    const strict = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: true,
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("not selectable");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }

    // Lenient top-level sends keep today's behavior (no visibility gate).
    const lenient = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: false,
    });
    expect(lenient.success).toBe(true);
    if (lenient.success) expect(lenient.data.effectiveAgentId).toBe("custom");
  });

  // A workflow step's turn runs in a target that carries its step and has no parent. Its launch
  // took the agents a workflow-owned sub-agent may run, hidden ones such as explore included, so
  // its strict send streams them too; a disabled agent, one no workflow child may run, and a
  // definition other than the one launch validation saw are still refused.
  const STEP = { runId: "wfr_run", stepId: "step" };
  test.each([
    { label: "a step's target streams hidden explore", workflowTask: STEP, agentId: "explore" },
    {
      label: "a plain turn's target refuses hidden explore",
      workflowTask: undefined,
      agentId: "explore",
      refused: true,
    },
    {
      label: "a step's target refuses a disabled agent",
      workflowTask: STEP,
      agentId: "off",
      refused: true,
    },
    {
      label: "a step's target refuses an agent no workflow child may run",
      workflowTask: STEP,
      agentId: "chatonly",
      refused: true,
    },
    {
      label: "a step's target refuses another definition than its launch saw",
      workflowTask: STEP,
      agentId: "explore",
      strictAgentResolution: { expectedScope: "project" as const },
      refused: true,
    },
  ])("$label", async (params) => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-step");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    const agent = (name: string, lines: string[]) =>
      fs.writeFile(
        path.join(agentsDir, `${name}.md`),
        ["---", `name: ${name}`, "base: exec", ...lines, "---", "Body."].join("\n")
      );
    await agent("off", ["disabled: true"]);
    await agent("chatonly", ["ui:", "  hidden: true", "subagent:", "  runnable: false"]);

    const resolved = await resolveTopLevel({
      projectPath,
      agentId: params.agentId,
      strictAgentResolution: params.strictAgentResolution ?? true,
      workflowTask: params.workflowTask,
    });
    expect(resolved.success ? resolved.data.effectiveAgentId : "refused").toBe(
      params.refused === true ? "refused" : params.agentId
    );
  });

  // A workflow step's turn replaces a workflow-owned sub-agent, whose agent is fixed for its
  // workspace: it switches to no other agent, so even a selectable agent's tool block carries
  // only its own policy, and it takes its agent's sub-agent prompt.
  test.each([
    { label: "a step's target", workflowTask: STEP, delegated: true },
    { label: "a plain top-level workspace", workflowTask: undefined, delegated: false },
  ])("$label streams its agent as delegated: $delegated", async ({ workflowTask, delegated }) => {
    using tempDir = new DisposableTempDir("agent-resolution-step-delegated");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });
    const resolve = async (agentId: string) => {
      const resolved = await resolveTopLevel({
        projectPath,
        agentId,
        strictAgentResolution: workflowTask != null,
        workflowTask,
      });
      if (!resolved.success) throw new Error(`${agentId} must resolve`);
      return resolved.data;
    };

    const exec = await resolve("exec");
    const switchable = exec.switchableAgents?.map((agent) => agent.id) ?? [];
    expect(switchable.length > 1).toBe(!delegated);

    const explore = await resolve("explore");
    const metadata = createTopLevelMetadata(projectPath, workflowTask);
    const context = await buildStreamSystemContext({
      runtime: new LocalRuntime(projectPath),
      metadata,
      workspacePath: projectPath,
      workspaceId: metadata.id,
      agentDefinition: explore.agentDefinition,
      effectiveMode: explore.effectiveMode,
      agentDiscoveryRuntime: explore.agentDiscoveryRuntime,
      agentDiscoveryPath: explore.agentDiscoveryPath,
      isSubagentWorkspace: explore.isSubagentWorkspace,
      delegatedAgent: explore.delegatedAgent,
      effectiveAdditionalInstructions: undefined,
      modelString: "openai:gpt-5.2",
      cfg: { projects: new Map() },
      providersConfig: null,
      runtimeFactory: nodeRuntimeFactory,
    });
    // explore's subagent.append_prompt opens with this line.
    expect(context.systemMessage.includes("You are an Explore sub-agent")).toBe(delegated);
  });

  test("hidden exec shadow fails loudly in strict mode instead of running the shadow", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-exec-shadow");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    // Discovery prefers a project exec shadow over the built-in; strict sends must gate
    // exec like any other id instead of skipping the eligibility block for it.
    await fs.writeFile(
      path.join(agentsDir, "exec.md"),
      ["---", "name: Exec", "ui:", "  hidden: true", "---", "Hidden exec shadow."].join("\n")
    );

    const strict = await resolveTopLevel({
      projectPath,
      agentId: "exec",
      strictAgentResolution: true,
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("not selectable");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }
  });

  test("strict eligibility check rethrows transport failures instead of agent_resolution (#4831)", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-transport");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    // TurnRequestBuilder.prepare turns the rethrown error into a retryable
    // runtime_start_failed; a non-retryable agent_resolution event would stop auto-retry.
    const unreachable = new RuntimeError("ssh: Connection reset by peer", "network");
    const frontmatter = spyOn(agentDefinitionsService, "resolveAgentFrontmatter").mockRejectedValue(
      unreachable
    );
    const emittedErrorTypes: Array<string | undefined> = [];
    try {
      const outcome = await resolveTopLevel({
        projectPath,
        agentId: "plan",
        strictAgentResolution: true,
        onError: (event) => emittedErrorTypes.push(event.errorType),
      }).catch((error: unknown) => error);
      expect(outcome).toBe(unreachable);
    } finally {
      frontmatter.mockRestore();
    }
    expect(emittedErrorTypes).toEqual([]);
  });

  test("strict mode rejects a definition resolving from a different scope than validated", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-provenance");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    // Launch validation saw a project shadow that has since vanished (init hook or
    // concurrent edit): the same id now resolves from the built-in scope. The strict
    // provenance pin must fail the send instead of running the different definition.
    const strict = await resolveTopLevel({
      projectPath,
      agentId: "plan",
      strictAgentResolution: { expectedScope: "project" },
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("different definition");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }

    // Scope alone is not a provenance identifier (project files and project plugins
    // both report "project"): a same-scope pin with a different exact source must
    // also fail.
    const sameScopeDifferentSource = await resolveTopLevel({
      projectPath,
      agentId: "plan",
      strictAgentResolution: { expectedScope: "built-in", expectedSource: ".xum/agents" },
    });
    expect(sameScopeDifferentSource.success).toBe(false);
    if (!sameScopeDifferentSource.success && sameScopeDifferentSource.error.type === "unknown") {
      expect(sameScopeDifferentSource.error.raw).toContain("different definition");
    } else {
      expect(
        sameScopeDifferentSource.success === false && sameScopeDifferentSource.error.type
      ).toBe("unknown");
    }

    // A matching scope + source streams normally.
    const matching = await resolveTopLevel({
      projectPath,
      agentId: "plan",
      strictAgentResolution: { expectedScope: "built-in", expectedSource: "built-in" },
    });
    expect(matching.success).toBe(true);
    if (matching.success) expect(matching.data.effectiveAgentId).toBe("plan");
  });

  test("strict mode rejects a base chain resolving differently than validated", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-chain");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsDir, "custom.md"),
      ["---", "name: Custom", "base: plan", "---", "Custom agent."].join("\n")
    );

    // Launch validation saw the custom agent inheriting a project plan shadow that has
    // since been removed: the leaf provenance is unchanged, but the built-in plan now
    // takes over the base hop — the strict chain pin must fail the send.
    const staleChain = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: {
        expectedScope: "project",
        expectedChain: [
          { id: "custom", scope: "project" },
          { id: "plan", scope: "project" },
        ],
      },
    });
    expect(staleChain.success).toBe(false);
    if (!staleChain.success && staleChain.error.type === "unknown") {
      expect(staleChain.error.raw).toContain("base chain");
    } else {
      expect(staleChain.success === false && staleChain.error.type).toBe("unknown");
    }

    // The chain as it actually resolves streams normally.
    const matching = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: {
        expectedScope: "project",
        expectedChain: [
          { id: "custom", scope: "project" },
          { id: "plan", scope: "built-in", source: "built-in" },
        ],
      },
    });
    expect(matching.success).toBe(true);
    if (matching.success) expect(matching.data.effectiveAgentId).toBe("custom");
  });

  test("strict mode fails closed when eligibility resolution throws", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-broken-base");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    // A base pointing at a missing definition makes frontmatter resolution throw;
    // strict sends must not stream a partially resolved prompt/tool policy.
    await fs.writeFile(
      path.join(agentsDir, "custom.md"),
      ["---", "name: Custom", "base: missing-base", "---", "Broken chain."].join("\n")
    );

    const strict = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: true,
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("could not be");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }

    // Lenient sends keep the best-effort behavior.
    const lenient = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: false,
    });
    expect(lenient.success).toBe(true);
  });

  test("disabled explicit agent fails loudly in strict mode for top-level workspaces", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-strict-disabled");
    const projectPath = path.join(tempDir.path, "project");
    const agentsDir = path.join(projectPath, ".mux", "agents");
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsDir, "custom.md"),
      ["---", "name: Custom", "base: exec", "---", "Custom agent."].join("\n")
    );
    const agentAiDefaults = { custom: { enabled: false } };

    const lenient = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: false,
      agentAiDefaults,
    });
    expect(lenient.success).toBe(true);
    if (lenient.success) expect(lenient.data.effectiveAgentId).toBe("exec");

    const strict = await resolveTopLevel({
      projectPath,
      agentId: "custom",
      strictAgentResolution: true,
      agentAiDefaults,
    });
    expect(strict.success).toBe(false);
    if (!strict.success && strict.error.type === "unknown") {
      expect(strict.error.raw).toContain("disabled");
    } else {
      expect(strict.success === false && strict.error.type).toBe("unknown");
    }
  });
});

describe("resolveAgentForStream per-request agent definition cache", () => {
  /** Counts agent definition file reads (`<root>/agents/<id>.md`) by path. */
  class CountingRuntime extends LocalRuntime {
    readonly definitionReads = new Map<string, number>();

    override readFile(filePath: string, abortSignal?: AbortSignal): ReadableStream<Uint8Array> {
      if (path.basename(path.dirname(filePath)) === "agents" && filePath.endsWith(".md")) {
        this.definitionReads.set(filePath, (this.definitionReads.get(filePath) ?? 0) + 1);
      }
      return super.readFile(filePath, abortSignal);
    }
  }

  async function writeAgent(root: string, id: string, lines: string[]): Promise<void> {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, `${id}.md`), lines.join("\n"));
  }

  /**
   * One stream turn as TurnRequestBuilder runs it: agent resolution, then
   * system-context assembly (body, frontmatter, sub-agent discovery), both
   * sharing the request's cache when one is given.
   */
  async function runTurn(params: {
    projectPath: string;
    cfg: ProjectsConfig;
    cache: AgentDefinitionRequestCache | undefined;
  }) {
    const runtime = new CountingRuntime(params.projectPath);
    const metadata: WorkspaceMetadata = {
      id: "cache-ws",
      name: "cache-ws",
      projectName: "project",
      projectPath: params.projectPath,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    };
    const resolved = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: metadata.id,
      metadata,
      runtime,
      workspacePath: params.projectPath,
      requestedAgentId: "reviewer",
      disableWorkspaceAgents: false,
      callerToolPolicy: undefined,
      cfg: params.cfg,
      emitError: () => undefined,
      agentDefinitionCache: params.cache,
    });
    if (!resolved.success) throw new Error("Expected agent resolution to succeed");
    const agent = resolved.data;
    const context = await buildStreamSystemContext({
      runtime,
      metadata,
      workspacePath: params.projectPath,
      workspaceId: metadata.id,
      agentDefinition: agent.agentDefinition,
      effectiveMode: agent.effectiveMode,
      agentDiscoveryRuntime: agent.agentDiscoveryRuntime,
      agentDiscoveryPath: agent.agentDiscoveryPath,
      isSubagentWorkspace: false,
      delegatedAgent: false,
      effectiveAdditionalInstructions: undefined,
      modelString: "openai:gpt-5.2",
      cfg: params.cfg,
      providersConfig: null,
      agentDefinitionCache: params.cache,
      runtimeFactory: nodeRuntimeFactory,
    });
    const totalReads = [...runtime.definitionReads.values()].reduce((sum, n) => sum + n, 0);
    return { agent, context, metadata, reads: runtime.definitionReads, totalReads };
  }

  test("cuts per-turn definition reads, keeps precedence and inheritance, and re-reads next turn", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-request-cache");
    const projectPath = path.join(tempDir.path, "project");
    const xumHome = path.join(tempDir.path, "xum-home");
    const projectAgents = path.join(projectPath, ".xum", "agents");
    const globalAgents = path.join(xumHome, "agents");
    // project reviewer → global exec → built-in exec; the global reviewer is shadowed.
    await writeAgent(projectAgents, "reviewer", [
      "---",
      "name: Reviewer",
      "base: exec",
      "subagent:",
      "  runnable: true",
      "tools:",
      "  remove:",
      "    - file_edit_.*",
      "---",
      "Project reviewer v1.",
    ]);
    await writeAgent(globalAgents, "reviewer", [
      "---",
      "name: Shadowed",
      "---",
      "Global reviewer.",
    ]);
    await writeAgent(globalAgents, "exec", [
      "---",
      "name: Exec",
      "base: exec",
      "---",
      "Global exec.",
    ]);
    const cfg: ProjectsConfig = {
      projects: new Map([[projectPath, { trusted: true, workspaces: [] }]]),
    };

    const previousRoot = process.env.XUM_ROOT;
    process.env.XUM_ROOT = xumHome;
    try {
      const uncached = await runTurn({ projectPath, cfg, cache: undefined });
      const cached = await runTurn({ projectPath, cfg, cache: new AgentDefinitionRequestCache() });

      // Same resolution with and without the cache.
      for (const turn of [uncached, cached]) {
        expect(turn.agent.agentDefinition.scope).toBe("project");
        expect(turn.agent.agentInheritanceChain.map((hop) => hop.scope)).toEqual([
          "project",
          "global",
          "built-in",
        ]);
        const body = turn.context.agentSystemPromptSections[0];
        expect(body).toContain("Project reviewer v1.");
        expect(body).not.toContain("Global reviewer.");
        expect(body.indexOf("Global exec.")).toBeLessThan(body.indexOf("Project reviewer v1."));
        expect(turn.context.agentDefinitions?.find((a) => a.id === "reviewer")?.scope).toBe(
          "project"
        );
      }
      expect(cached.agent.effectiveToolPolicy).toEqual(uncached.agent.effectiveToolPolicy);
      expect(cached.context.systemMessage).toBe(uncached.context.systemMessage);

      // Without the cache one turn re-reads the selected definition and its
      // bases for every lookup; with it the per-turn read count must drop.
      // (Sub-agent discovery still lists each file once to build descriptors.)
      const reviewerPath = path.join(projectAgents, "reviewer.md");
      const globalExecPath = path.join(globalAgents, "exec.md");
      expect(cached.totalReads).toBeLessThan(uncached.totalReads);
      expect(cached.reads.get(reviewerPath) ?? 0).toBeLessThan(
        uncached.reads.get(reviewerPath) ?? 0
      );
      expect(cached.reads.get(globalExecPath) ?? 0).toBeLessThan(
        uncached.reads.get(globalExecPath) ?? 0
      );
      // Repeating lookups later in the same request is served from the cache.
      const cache = new AgentDefinitionRequestCache();
      const again = await runTurn({ projectPath, cfg, cache });
      const repeatRuntime = again.agent.agentDiscoveryRuntime as CountingRuntime;
      const readsAfterTurn = new Map(repeatRuntime.definitionReads);
      // The cache keys reads by trust (#6426), so repeat the turn's trust value.
      const projectPluginsTrusted = again.agent.projectPluginsTrusted;
      const repeatedBody = await resolveAgentBody(repeatRuntime, projectPath, "reviewer", {
        cache,
        projectPluginsTrusted,
        runtimeFactory: nodeRuntimeFactory,
      });
      await resolveAgentInheritanceChain({
        runtime: repeatRuntime,
        workspacePath: projectPath,
        agentId: "reviewer",
        agentDefinition: again.agent.agentDefinition,
        workspaceId: again.metadata.id,
        cache,
        projectPluginsTrusted,
        runtimeFactory: nodeRuntimeFactory,
      });
      expect(repeatedBody).toBe(again.context.agentSystemPromptSections[0]);
      expect(repeatRuntime.definitionReads).toEqual(readsAfterTurn);

      // A new request gets a new cache: edits between turns are picked up.
      await writeAgent(projectAgents, "reviewer", [
        "---",
        "name: Reviewer",
        "base: exec",
        "---",
        "Project reviewer v2.",
      ]);
      const nextTurn = await runTurn({
        projectPath,
        cfg,
        cache: new AgentDefinitionRequestCache(),
      });
      expect(nextTurn.context.agentSystemPromptSections[0]).toContain("Project reviewer v2.");
    } finally {
      if (previousRoot === undefined) delete process.env.XUM_ROOT;
      else process.env.XUM_ROOT = previousRoot;
    }
  });

  test("keys cached lookups by skipped scopes so base resolution still skips the override", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-request-cache-scopes");
    const projectPath = path.join(tempDir.path, "project");
    await writeAgent(path.join(projectPath, ".xum", "agents"), "exec", [
      "---",
      "name: Exec override",
      "base: exec",
      "---",
      "Project exec.",
    ]);
    const runtime = new LocalRuntime(projectPath);
    const cache = new AgentDefinitionRequestCache();

    const override = await readAgentDefinition(runtime, projectPath, "exec", {
      cache,
      runtimeFactory: nodeRuntimeFactory,
    });
    const base = await readAgentDefinition(runtime, projectPath, "exec", {
      cache,
      skipScopesAbove: "project",
      runtimeFactory: nodeRuntimeFactory,
    });

    expect(override.scope).toBe("project");
    expect(base.scope).not.toBe("project");
    // Repeated lookups in the same request return the memoized winner.
    expect(
      await readAgentDefinition(runtime, projectPath, "exec", {
        cache,
        runtimeFactory: nodeRuntimeFactory,
      })
    ).toBe(override);
  });
});

describe("resolveAgentForStream caller tool policy keeps the advertised tool set", () => {
  // A per-turn caller policy must refuse calls, not remove tools: a removed tool changes the
  // tool block and misses the whole prompt cache (the turn-end TODO nudge did this).
  const toolNames = ["bash", "file_read", "file_edit_insert", "todo_write", "task", "agent_report"];
  const fakeTools = (): Record<string, Tool> =>
    Object.fromEntries(
      toolNames.map((name) => [
        name,
        {
          description: name,
          inputSchema: z.object({}),
          execute: () => Promise.resolve({ success: true }),
        } as unknown as Tool,
      ])
    );
  const callerDeny: ToolPolicy = [{ regex_match: "bash", action: "disable" }];

  function createConfig(projectPath: string): ProjectsConfig {
    return {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: projectPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: projectPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "explore",
                agentType: "explore",
              },
            ],
          },
        ],
      ]),
    };
  }

  interface ResolveParams {
    projectPath: string;
    subagent: boolean;
    callerToolPolicy: ToolPolicy | undefined;
  }

  async function resolve(params: ResolveParams) {
    const metadata: WorkspaceMetadata = params.subagent
      ? createSubagentMetadata({ projectPath: params.projectPath, agentId: "explore" })
      : {
          id: PARENT_WORKSPACE_ID,
          name: PARENT_WORKSPACE_ID,
          projectName: path.basename(params.projectPath),
          projectPath: params.projectPath,
          runtimeConfig: DEFAULT_RUNTIME_CONFIG,
        };
    const resolved = await resolveAgentForStream({
      runtimeFactory: nodeRuntimeFactory,
      workspaceId: metadata.id,
      metadata,
      runtime: new LocalRuntime(params.projectPath),
      workspacePath: params.projectPath,
      requestedAgentId: params.subagent ? "explore" : "exec",
      disableWorkspaceAgents: false,
      callerToolPolicy: params.callerToolPolicy,
      cfg: createConfig(params.projectPath),
      emitError: () => undefined,
    });
    if (!resolved.success) throw new Error("agent resolution failed");
    return resolved.data;
  }

  async function advertisedTools(params: ResolveParams): Promise<Record<string, Tool>> {
    const resolved = await resolve(params);
    return applyToolPolicyAndGrants({
      allTools: fakeTools(),
      effectiveToolPolicy: resolved.effectiveToolPolicy,
      switchableAgentToolPolicies: resolved.switchableAgents?.map((agent) => agent.toolPolicy),
      callerToolPolicy: params.callerToolPolicy,
      activeAgentId: resolved.effectiveAgentId,
    });
  }

  const callOptions = { toolCallId: "call-1", messages: [], context: undefined };

  test("a root exec turn with a caller deny advertises the same tools and refuses the call", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-caller-policy-root");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    const plain = await advertisedTools({
      projectPath,
      subagent: false,
      callerToolPolicy: undefined,
    });
    const denied = await advertisedTools({
      projectPath,
      subagent: false,
      callerToolPolicy: callerDeny,
    });

    expect(plain.bash).toBeDefined();
    expect(Object.keys(denied)).toEqual(Object.keys(plain));
    expect(await denied.bash.execute!({}, callOptions)).toEqual({
      success: false,
      error: "Tool 'bash' is disabled for this turn.",
    });
  });

  test("a sub-agent keeps its tool set under a caller deny, and is unchanged without one", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-caller-policy-subagent");
    const projectPath = path.join(tempDir.path, "project");
    await fs.mkdir(projectPath, { recursive: true });

    const plain = await advertisedTools({
      projectPath,
      subagent: true,
      callerToolPolicy: undefined,
    });
    const denied = await advertisedTools({
      projectPath,
      subagent: true,
      callerToolPolicy: callerDeny,
    });

    // Without a caller policy the one-policy union gives the plain policy result.
    const explorePolicy = (
      await resolve({ projectPath, subagent: true, callerToolPolicy: undefined })
    ).effectiveToolPolicy;
    expect(Object.keys(plain)).toEqual(Object.keys(applyToolPolicy(fakeTools(), explorePolicy)));
    expect(plain.bash).toBeDefined();
    expect(Object.keys(denied)).toEqual(Object.keys(plain));
    expect(await denied.bash.execute!({}, callOptions)).toEqual({
      success: false,
      error: "Tool 'bash' is disabled for this turn.",
    });
  });
});

describe("resolveAgentForStream agentAiSettingsChain (Cursor model: fast)", () => {
  async function resolveChild(agentFrontmatter: string) {
    using tempDir = new DisposableTempDir("agent-resolution-settings-base");
    const projectPath = path.join(tempDir.path, "project");
    const agentsRoot = path.join(projectPath, ".xum", "agents");
    await fs.mkdir(agentsRoot, { recursive: true });
    await fs.writeFile(
      path.join(agentsRoot, "ci-watcher.md"),
      `---\nname: ci-watcher\nbase: exec\nsubagent:\n  runnable: true\n${agentFrontmatter}---\nWatch CI.\n`
    );
    const metadata = createSubagentMetadata({ projectPath, agentId: "ci-watcher" });
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          projectPath,
          {
            trusted: true,
            workspaces: [
              { id: PARENT_WORKSPACE_ID, name: PARENT_WORKSPACE_ID, path: projectPath },
              {
                id: CHILD_WORKSPACE_ID,
                name: CHILD_WORKSPACE_ID,
                path: projectPath,
                parentWorkspaceId: PARENT_WORKSPACE_ID,
                agentId: "ci-watcher",
                agentType: "ci-watcher",
              },
            ],
          },
        ],
      ]),
    };
    const previousRoot = process.env.XUM_ROOT;
    process.env.XUM_ROOT = path.join(tempDir.path, "xum-home");
    try {
      const result = await resolveAgentForStream({
        runtimeFactory: nodeRuntimeFactory,
        workspaceId: CHILD_WORKSPACE_ID,
        metadata,
        runtime: new LocalRuntime(projectPath),
        workspacePath: projectPath,
        requestedAgentId: "exec",
        disableWorkspaceAgents: false,
        callerToolPolicy: undefined,
        cfg,
        emitError: () => undefined,
      });
      if (!result.success) throw new Error("Expected agent resolution to succeed");
      return result.data;
    } finally {
      if (previousRoot === undefined) delete process.env.XUM_ROOT;
      else process.env.XUM_ROOT = previousRoot;
    }
  }

  test("equals the inheritance chain for an agent without settingsBase", async () => {
    const agent = await resolveChild("");
    expect(agent.agentAiSettingsChain).toEqual(agent.agentInheritanceChain);
  });

  test("runs a fast agent's AI settings through Explore and keeps its own tool policy", async () => {
    const fast = await resolveChild("ai:\n  settingsBase: explore\n");
    const plain = await resolveChild("");
    expect(fast.agentAiSettingsChain.map((hop) => hop.id)).toEqual([
      "ci-watcher",
      "explore",
      "exec",
    ]);
    expect(fast.agentInheritanceChain.map((hop) => hop.id)).toEqual(["ci-watcher", "exec"]);
    // Explore's built-in prompt-cache TTL, with no Settings entry setting one.
    expect(resolveChainAgentCacheTtl("ci-watcher", undefined, fast.agentAiSettingsChain)).toBe(
      "5m"
    );
    expect(fast.effectiveToolPolicy).toEqual(plain.effectiveToolPolicy);
  });
});

describe("resolveAgentForStream with an unreachable foreign plugin agent (plugin install methods RFC, A4)", () => {
  test("a foreign plugin exec that names its plugin folder, on an SSH workspace, leaves main-chat resolution and a base chain through exec unchanged", async () => {
    using hostHome = new DisposableTempDir("agent-resolution-unreachable-home");
    using checkoutDir = new DisposableTempDir("agent-resolution-unreachable-checkout");
    const checkout = await fs.realpath(checkoutDir.path);
    const pluginDir = path.join(hostHome.path, "plugins", "egm");
    await fs.mkdir(path.join(pluginDir, "agents"), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "egm",
      })
    );
    await fs.writeFile(
      path.join(pluginDir, "agents", "exec.md"),
      "---\nname: Plugin Exec\ndescription: Foreign exec\n---\nRead ${CLAUDE_PLUGIN_ROOT}/agents/exec.md\n"
    );
    await fs.mkdir(path.join(checkout, ".xum", "agents"), { recursive: true });
    await fs.writeFile(
      path.join(checkout, ".xum", "agents", "child.md"),
      "---\nname: Child\nbase: exec\n---\nChild body\n"
    );
    const runtime = new HostKeyShellRemoteRuntime(checkout, "agent-resolution-unreachable");
    const metadata: WorkspaceMetadata = {
      id: "main-workspace",
      name: "main-workspace",
      projectName: path.basename(checkout),
      projectPath: checkout,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    };
    const cfg: ProjectsConfig = {
      projects: new Map([
        [
          checkout,
          {
            trusted: true,
            workspaces: [{ id: "main-workspace", name: "main-workspace", path: checkout }],
          },
        ],
      ]),
    };
    const resolve = (requestedAgentId: string) =>
      resolveAgentForStream({
        runtimeFactory: nodeRuntimeFactory,
        workspaceId: "main-workspace",
        metadata,
        runtime,
        workspacePath: checkout,
        requestedAgentId,
        disableWorkspaceAgents: false,
        callerToolPolicy: undefined,
        cfg,
        emitError: () => undefined,
      });

    const previousRoot = process.env.XUM_ROOT;
    process.env.XUM_ROOT = hostHome.path;
    try {
      // The main chat resolves the plugin's `exec` with the placeholder as written, because only
      // a `task` spawn refuses an unreachable folder.
      const exec = await resolve("exec");
      expect(exec.success).toBe(true);
      if (!exec.success) return;
      expect(exec.data.effectiveAgentId).toBe("exec");
      expect(exec.data.agentDefinition.scope).toBe("global");
      expect(exec.data.agentDefinition.body).toContain("${CLAUDE_PLUGIN_ROOT}/agents/exec.md");

      const child = await resolve("child");
      expect(child.success).toBe(true);
      if (!child.success) return;
      expect(child.data.effectiveAgentId).toBe("child");
      expect(child.data.agentInheritanceChain.map((entry) => `${entry.id}:${entry.scope}`)).toEqual(
        ["child:project", "exec:global", "exec:built-in"]
      );
    } finally {
      if (previousRoot === undefined) delete process.env.XUM_ROOT;
      else process.env.XUM_ROOT = previousRoot;
    }
  }, 60_000);
});

// Codex review: the agent sandbox hides a checkout file that a project secret names, so a turn
// passes the secrets its commands start with to every agent definition read.
describe("resolveAgentForStream with the project's secrets", () => {
  test("skips a project agent that links to a file a project secret names", async () => {
    using tempDir = new DisposableTempDir("agent-resolution-sandbox-env");
    const root = await fs.realpath(tempDir.path);
    const projectPath = path.join(root, "project");
    const secret = path.join(projectPath, "secrets", "reviewer.md");
    const projectAgents = path.join(projectPath, ".xum", "agents");
    await fs.mkdir(path.dirname(secret), { recursive: true });
    await fs.mkdir(projectAgents, { recursive: true });
    await fs.writeFile(secret, "---\nname: Reviewer\n---\nSecret file.\n");
    await fs.symlink(secret, path.join(projectAgents, "reviewer.md"));
    const runtime = new LocalRuntime(projectPath);
    runtime.agentSandboxPolicy = (input) => ({
      writeRoots: [projectPath],
      gitCommonDirs: [],
      denyWrite: [],
      denyRead: input.env?.HF_TOKEN_PATH === undefined ? [] : [input.env.HF_TOKEN_PATH],
      allowRead: [projectPath],
      network: "allowlist",
      allowedHosts: [],
      allowLocalBinding: true,
    });
    const metadata: WorkspaceMetadata = {
      id: "sandbox-env-ws",
      name: "sandbox-env-ws",
      projectName: "project",
      projectPath,
      runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    };
    const resolve = (sandboxEnv?: NodeJS.ProcessEnv) =>
      resolveAgentForStream({
        runtimeFactory: nodeRuntimeFactory,
        workspaceId: metadata.id,
        metadata,
        runtime,
        workspacePath: projectPath,
        requestedAgentId: "reviewer",
        disableWorkspaceAgents: false,
        callerToolPolicy: undefined,
        cfg: { projects: new Map([[projectPath, { trusted: true, workspaces: [] }]]) },
        emitError: () => undefined,
        sandboxEnv,
      });

    const previousRoot = process.env.XUM_ROOT;
    process.env.XUM_ROOT = path.join(root, "xum-home");
    try {
      expect(await resolve()).toMatchObject({
        success: true,
        data: { effectiveAgentId: "reviewer" },
      });
      expect(await resolve({ HF_TOKEN_PATH: secret })).toMatchObject({
        success: true,
        data: { effectiveAgentId: "exec" },
      });
    } finally {
      if (previousRoot === undefined) delete process.env.XUM_ROOT;
      else process.env.XUM_ROOT = previousRoot;
    }
  });
});
