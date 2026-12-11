import { describe, expect, it } from "bun:test";
import { tool, type Tool } from "ai";
import { z } from "zod";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import {
  bashOnlyAgentRefusal,
  bashOnlyAgentTraits,
  bashOnlyModelTools,
  bashOnlySpawnRefusal,
  resolveToolMode,
  resolveTurnToolMode,
  splitBashOnlyTools,
  type ToolModeInput,
} from "./toolMode";

const bashOnlyTurn: ToolModeInput = {
  experimentEnabled: true,
  platform: "linux",
  runtimeType: "worktree",
  sideChat: false,
  agentSandboxOn: false,
  agentToolsDisabled: false,
  bridgeAvailable: true,
  planLike: false,
  desktop: false,
  bashAllowed: true,
  ptcEnabled: false,
};

const local = (description: string): Tool =>
  tool({ description, inputSchema: z.object({}), execute: () => Promise.resolve({}) });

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
      // A process that cannot start its own CLI (the server bundle) gives bash no `xum tool`.
      { bridgeAvailable: false },
      { planLike: true },
      { desktop: true },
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
  const traits = { planLike: false, desktop: false, agentDisablesBash: false };
  it("refuses plan-like and desktop agents and agents that disable bash, naming the agent", () => {
    expect(bashOnlyAgentRefusal({ ...traits, agentId: "plan", planLike: true })).toContain(
      "plan agent"
    );
    expect(bashOnlyAgentRefusal({ ...traits, agentId: "desktop", desktop: true })).toContain(
      "desktop agent"
    );
    expect(
      bashOnlyAgentRefusal({ ...traits, agentId: "reviewer", agentDisablesBash: true })
    ).toContain("reviewer agent");
    expect(bashOnlyAgentRefusal({ ...traits, agentId: "exec" })).toBeNull();
  });
});

// The built-in chains, child first: desktop names its tools, exec adds them only through `.*`.
const execAgent = { tools: { add: [".*"], remove: ["propose_plan"] } };
const desktopAgent = {
  tools: { add: ["desktop_screenshot", "desktop_click"], remove: ["task"] },
};

describe("bashOnlyAgentTraits", () => {
  it("marks an agent that adds a desktop tool by name, through its base too", () => {
    expect(bashOnlyAgentTraits([desktopAgent, execAgent], true).desktop).toBe(true);
    expect(bashOnlyAgentTraits([{}, desktopAgent, execAgent], false).desktop).toBe(true);
    expect(bashOnlyAgentTraits([execAgent], false).desktop).toBe(false);
  });

  it("lets a bash-only turn spawn a desktop child, which runs flat in its own workspace", () => {
    expect(bashOnlySpawnRefusal("desktop", [desktopAgent, execAgent])).toBeNull();
    expect(bashOnlySpawnRefusal("exec", [execAgent])).toBeNull();
  });
});

describe("bashOnlyModelTools", () => {
  const provider = {
    type: "provider",
    id: "anthropic.web_search_20250305",
    args: {},
  } as unknown as Tool;

  it("keeps bash, attach_file, provider tools, computer and required tools; leaves the rest to the bridge", () => {
    const tools: Record<string, Tool> = {
      bash: local("bash"),
      attach_file: local("attach"),
      file_read: local("read"),
      task: local("task"),
      web_search: provider,
      computer: local("computer"),
      propose_name: local("name"),
    };
    expect(Object.keys(bashOnlyModelTools(tools, [/^propose_name$/])).sort()).toEqual([
      "attach_file",
      "bash",
      "computer",
      "propose_name",
      "web_search",
    ]);
  });
});

describe("resolveTurnToolMode", () => {
  const noBash: ToolPolicy = [{ regex_match: "bash", action: "disable" }];
  const turn = (overrides: Partial<Parameters<typeof resolveTurnToolMode>[0]>) =>
    resolveTurnToolMode({
      workspace: bashOnlyTurn,
      agentId: "reviewer",
      planLike: false,
      desktop: false,
      isSubagentWorkspace: false,
      effectiveToolPolicy: undefined,
      callerToolPolicy: undefined,
      ptcEnabled: false,
      ...overrides,
    });

  it("records bash-only on a bash-only turn's message, and nothing on a flat one", () => {
    expect(turn({})).toEqual({
      toolMode: "bashOnly",
      variant: "bashOnly",
      messageMetadata: { toolMode: "bashOnly" },
      refusal: null,
    });
    expect(turn({ workspace: { ...bashOnlyTurn, experimentEnabled: false } })).toEqual({
      toolMode: "flat",
      variant: "flat",
      messageMetadata: {},
      refusal: null,
    });
  });

  it("refuses an agent whose own policy drops bash in a bash-only root chat", () => {
    expect(turn({ effectiveToolPolicy: noBash }).refusal).toContain("reviewer agent");
  });

  // Compaction's caller policy drops every tool: that turn runs flat, it is no agent's choice.
  it("runs a turn flat, unrefused, when the caller's policy drops bash", () => {
    const compaction = turn({ effectiveToolPolicy: noBash, callerToolPolicy: noBash });
    expect(compaction.toolMode).toBe("flat");
    expect(compaction.refusal).toBeNull();
  });

  it("lets a plan-like child run flat, and refuses it in a root chat", () => {
    const child = turn({ planLike: true, isSubagentWorkspace: true });
    expect(child.toolMode).toBe("flat");
    expect(child.refusal).toBeNull();
    expect(turn({ planLike: true }).refusal).toContain("no plan mode");
  });

  // Each desktop action stays its own step the user can stop, as with computer.
  it("lets a desktop child run flat, and refuses it in a root chat", () => {
    const child = turn({ agentId: "desktop", desktop: true, isSubagentWorkspace: true });
    expect(child.toolMode).toBe("flat");
    expect(child.refusal).toBeNull();
    expect(turn({ agentId: "desktop", desktop: true }).refusal).toContain("desktop agent");
  });
});

describe("splitBashOnlyTools", () => {
  const tools: Record<string, Tool> = {
    bash: local("bash"),
    propose_plan: local("plan"),
    agent_report: local("report"),
  };
  const requires = (name: string): ToolPolicy => [{ regex_match: name, action: "require" }];

  it("bridges nothing outside bash-only", () => {
    expect(
      splitBashOnlyTools("flat", tools, { switchableAgents: undefined, effectiveToolPolicy: [] })
    ).toEqual({ modelTools: tools, bridged: undefined });
  });

  it("keeps the required tools of the agents a chat can switch to, but not a plan-like one's", () => {
    const split = splitBashOnlyTools("bashOnly", tools, {
      switchableAgents: [
        { toolPolicy: requires("agent_report"), planLike: false },
        { toolPolicy: requires("propose_plan"), planLike: true },
      ],
      effectiveToolPolicy: requires("propose_plan"),
    });
    expect(Object.keys(split.modelTools).sort()).toEqual(["agent_report", "bash"]);
    expect(split.bridged).toBe(tools);
  });

  it("follows the turn's own policy where the chat switches to no agent", () => {
    const split = splitBashOnlyTools("bashOnly", tools, {
      switchableAgents: undefined,
      effectiveToolPolicy: requires("propose_plan"),
    });
    expect(Object.keys(split.modelTools).sort()).toEqual(["bash", "propose_plan"]);
  });
});
