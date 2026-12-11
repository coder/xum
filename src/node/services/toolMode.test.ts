import { describe, expect, it } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import {
  bashOnlyAgentRefusal,
  bashOnlyModelTools,
  resolveToolMode,
  type ToolModeInput,
} from "./toolMode";

const bashOnlyTurn: ToolModeInput = {
  experimentEnabled: true,
  platform: "linux",
  runtimeType: "worktree",
  sideChat: false,
  agentSandboxOn: false,
  agentToolsDisabled: false,
  planLike: false,
  bashAllowed: true,
  ptcEnabled: false,
};

describe("resolveToolMode", () => {
  it("runs bash-only when every condition holds, on local and worktree runtimes", () => {
    expect(resolveToolMode(bashOnlyTurn)).toBe("bashOnly");
    expect(resolveToolMode({ ...bashOnlyTurn, runtimeType: "local" })).toBe("bashOnly");
    // Bash-only and PTC are exclusive: bash-only wins.
    expect(resolveToolMode({ ...bashOnlyTurn, ptcEnabled: true })).toBe("bashOnly");
  });

  it("falls back to the mode the turn has with the experiment off when a condition fails", () => {
    const misses: Array<Partial<ToolModeInput>> = [
      { experimentEnabled: false },
      { platform: "win32" },
      { runtimeType: "ssh" },
      { runtimeType: "docker" },
      { runtimeType: "devcontainer" },
      { agentSandboxOn: true },
      { planLike: true },
      { bashAllowed: false },
    ];
    for (const miss of misses) {
      expect(resolveToolMode({ ...bashOnlyTurn, ...miss })).toBe("flat");
      expect(resolveToolMode({ ...bashOnlyTurn, ...miss, ptcEnabled: true })).toBe("ptc");
    }
  });

  it("gives side chats flat tools and XUM_DISABLE_AGENT_TOOLS no tools, whatever else holds", () => {
    expect(resolveToolMode({ ...bashOnlyTurn, sideChat: true, ptcEnabled: true })).toBe("flat");
    expect(resolveToolMode({ ...bashOnlyTurn, agentToolsDisabled: true, sideChat: true })).toBe(
      "none"
    );
  });
});

describe("bashOnlyAgentRefusal", () => {
  it("refuses plan-like agents and agents that disable bash, naming the agent", () => {
    expect(
      bashOnlyAgentRefusal({ agentId: "plan", planLike: true, agentDisablesBash: false })
    ).toContain("plan agent");
    expect(
      bashOnlyAgentRefusal({ agentId: "reviewer", planLike: false, agentDisablesBash: true })
    ).toContain("reviewer agent");
    expect(
      bashOnlyAgentRefusal({ agentId: "exec", planLike: false, agentDisablesBash: false })
    ).toBeNull();
  });
});

describe("bashOnlyModelTools", () => {
  const local = (description: string): Tool =>
    tool({ description, inputSchema: z.object({}), execute: () => Promise.resolve({}) });
  const provider = {
    type: "provider",
    id: "anthropic.web_search_20250305",
    args: {},
  } as unknown as Tool;

  it("keeps bash, provider tools, computer and required tools; leaves the rest to the bridge", () => {
    const tools: Record<string, Tool> = {
      bash: local("bash"),
      file_read: local("read"),
      task: local("task"),
      web_search: provider,
      computer: local("computer"),
      propose_name: local("name"),
    };
    expect(Object.keys(bashOnlyModelTools(tools, [/^propose_name$/])).sort()).toEqual([
      "bash",
      "computer",
      "propose_name",
      "web_search",
    ]);
  });
});
