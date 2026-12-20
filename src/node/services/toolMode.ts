/**
 * Which tools a turn's model sees (design 12). Bash-only: bash and attach_file, with every other
 * tool a `xum tool` command and no provider-native tool (getToolsForModel builds none); flat:
 * today's toolset; none: XUM_DISABLE_AGENT_TOOLS sends no tools.
 *
 * The bash-only conditions guard bash-only alone: a turn that misses one runs as it would with
 * the experiment off.
 */
import type { Tool } from "ai";
import type { RuntimeMode } from "@/common/types/runtime";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { getRuntimeType } from "@/node/runtime/initHook";
import { agentSandboxApplies } from "@/node/runtime/sandbox/agentSandboxTargets";
import { isAgentToolsDisabled } from "@/node/utils/agentToolsDisabled";
import {
  collectToolConfigsFromResolvedChain,
  isPlanLikeInResolvedChain,
} from "@/common/utils/agentTools";
import {
  applyToolPolicyToNames,
  buildRequiredToolPatterns,
  type ToolPolicy,
} from "@/common/utils/tools/toolPolicy";
import {
  resolveToolPolicyForAgent,
  type AgentLikeForPolicy,
} from "@/node/services/agentDefinitions/resolveToolPolicy";

export type ToolMode = "none" | "flat" | "bashOnly";

/** What decides bash-only for any agent of a workspace. */
export interface BashOnlyWorkspaceInput {
  experimentEnabled: boolean;
  platform: NodeJS.Platform;
  runtimeType: RuntimeMode;
  sideChat: boolean;
  /** The macOS agent sandbox gives each bash call its own sandbox: one call cannot signal another's process. */
  agentSandboxOn: boolean;
  agentToolsDisabled: boolean;
  /** This process can start its own CLI for `xum tool` (XumToolBridgeService.available). */
  bridgeAvailable: boolean;
}

/** One workspace's bash-only inputs, the same for each of its turns and for its agent list. */
export function bashOnlyWorkspaceInputOf(input: {
  experimentEnabled: boolean;
  metadata: Pick<WorkspaceMetadata, "runtimeConfig" | "sideChatParentWorkspaceId">;
  runtime: Parameters<typeof agentSandboxApplies>[0];
  workspacePath: string;
  bridgeAvailable: boolean;
}): BashOnlyWorkspaceInput {
  return {
    experimentEnabled: input.experimentEnabled,
    platform: process.platform,
    runtimeType: getRuntimeType(input.metadata.runtimeConfig),
    sideChat: input.metadata.sideChatParentWorkspaceId != null,
    agentSandboxOn: agentSandboxApplies(input.runtime, { cwd: input.workspacePath }),
    agentToolsDisabled: isAgentToolsDisabled(),
    bridgeAvailable: input.bridgeAvailable,
  };
}

/**
 * Whether the workspace runs bash-only for an agent that can. Windows has no bridge, other
 * runtimes cannot reach the host's loopback listener or run its `xum`, and a process that cannot
 * start its own CLI (the server bundle) gives bash no `xum`.
 */
export function isBashOnlyWorkspace(input: BashOnlyWorkspaceInput): boolean {
  return input.experimentEnabled && supportsWorkspaceCli(input);
}

export function supportsWorkspaceCli(input: BashOnlyWorkspaceInput): boolean {
  return (
    input.platform !== "win32" &&
    (input.runtimeType === "local" || input.runtimeType === "worktree") &&
    !input.sideChat &&
    !input.agentSandboxOn &&
    !input.agentToolsDisabled &&
    input.bridgeAvailable
  );
}

/**
 * Whether no user can answer this turn's question or approval card: its caller policy turns
 * ask_user_question off. A headless process (`xum run`, `xum workflow`) adds that rule to every
 * turn, children included (TurnRequestBuilderBindings.noInteractiveUser), and an ACP root adds it
 * to its own turns. A child of an interactive process asks its user like any other workspace.
 */
export function hasNoInteractiveUser(toolPolicy?: ToolPolicy): boolean {
  return applyToolPolicyToNames(["ask_user_question"], toolPolicy).length === 0;
}

export interface ToolModeInput extends BashOnlyWorkspaceInput {
  /** A plan-like agent's turn runs flat: propose_plan cannot be bridged. */
  planLike: boolean;
  /** A desktop agent's turn runs flat: the desktop tools are not bridged (see bashOnlyAgentTraits). */
  desktop: boolean;
  /** The turn's effective tool policy keeps bash (compaction's disables every tool). */
  bashAllowed: boolean;
}

export function resolveToolMode(input: ToolModeInput): ToolMode {
  if (input.agentToolsDisabled) return "none";
  if (input.sideChat) return "flat";
  if (isBashOnlyWorkspace(input) && !input.planLike && !input.desktop && input.bashAllowed) {
    return "bashOnly";
  }
  return "flat";
}

/**
 * Why a root chat of a bash-only workspace cannot run this agent, or null. Its tools block must
 * not change between turns, so an agent that would run flat there is refused instead. Children
 * run flat in their own workspace; a caller policy that removes bash (compaction) is not the
 * agent's choice and runs flat too.
 */
export function bashOnlyAgentRefusal(input: {
  agentId: string;
  planLike: boolean;
  desktop: boolean;
  /** The agent's own policy removes bash, which the caller's keeps. */
  agentDisablesBash: boolean;
}): string | null {
  if (input.planLike) {
    return `Bash-only mode has no plan mode: the ${input.agentId} agent cannot run in this chat. Switch to an agent that runs bash, or turn bash-only mode off in Settings > Experiments.`;
  }
  if (input.desktop) {
    return `Bash-only mode runs the desktop tools only in a sub-agent: the ${input.agentId} agent cannot run in this chat. Spawn it as a task, switch agents, or turn bash-only mode off in Settings > Experiments.`;
  }
  if (input.agentDisablesBash) {
    return `The ${input.agentId} agent disables bash, which bash-only mode needs for every tool but attach_file. Switch agents, or turn bash-only mode off in Settings > Experiments.`;
  }
  return null;
}

/**
 * Whether an agent of the chain adds a desktop tool by name, as the desktop agent does; exec
 * reaches them only through `.*`. The bridge serves no desktop tool, so such an agent runs flat.
 */
export function isDesktopAgentChain(chain: readonly AgentLikeForPolicy[]): boolean {
  return collectToolConfigsFromResolvedChain(chain).some(
    (config) => config.add?.some((pattern) => pattern.startsWith("desktop_")) === true
  );
}

/**
 * What bash-only asks of an agent, from its inheritance chain: whether it is plan-like or a
 * desktop agent, and whether its own policy (no caller's) removes bash.
 */
export function bashOnlyAgentTraits(
  chain: readonly AgentLikeForPolicy[],
  isSubagent: boolean
): { planLike: boolean; desktop: boolean; agentDisablesBash: boolean } {
  const policy = resolveToolPolicyForAgent({
    agents: chain,
    isSubagent,
    disableTaskToolsForDepth: false,
  });
  return {
    planLike: isPlanLikeInResolvedChain(chain),
    desktop: isDesktopAgentChain(chain),
    agentDisablesBash: applyToolPolicyToNames(["bash"], policy).length === 0,
  };
}

/**
 * Why a bash-only turn cannot spawn this agent, or null. A plan-like or desktop child is
 * allowed: it runs flat in its own workspace.
 */
export function bashOnlySpawnRefusal(
  agentId: string,
  chain: readonly AgentLikeForPolicy[]
): string | null {
  const traits = bashOnlyAgentTraits(chain, true);
  return traits.planLike || traits.desktop ? null : bashOnlyAgentRefusal({ ...traits, agentId });
}

/**
 * The tools a bash-only model calls itself; the bridge serves every other tool of the turn.
 * attach_file stays direct so the model can look at an image it rendered (bridged too); each
 * computer action must be its own step the user can stop (the desktop tools are neither: their
 * agent runs flat); a tool the policy requires needs a top-level result to end the turn.
 */
export function bashOnlyModelTools(
  tools: Readonly<Record<string, Tool>>,
  requiredPatterns: readonly RegExp[]
): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(tools).filter(
      ([name]) =>
        name === "bash" ||
        name === "attach_file" ||
        name === "computer" ||
        requiredPatterns.some((pattern) => pattern.test(name))
    )
  );
}

/** A turn's mode, the variant its prompt and bash take, and why its agent cannot run. */
export interface TurnToolMode {
  toolMode: ToolMode;
  /** Every mode but bash-only describes the flat tools and runs flat bash. */
  variant: "flat" | "bashOnly";
  /** What the turn's assistant message records: a flat turn records nothing. */
  messageMetadata: { toolMode?: "bashOnly" };
  /** Why a bash-only root chat cannot run the agent (bashOnlyAgentRefusal), or null. */
  refusal: string | null;
}

export function resolveTurnToolMode(input: {
  workspace: BashOnlyWorkspaceInput;
  agentId: string;
  planLike: boolean;
  desktop: boolean;
  /**
   * The stream runs delegated work (ToolConfiguration.delegatedWork): a sub-agent or a delegated
   * turn runs flat, so only the root chat's own turns keep the bash-only tools block.
   */
  delegatedWork: boolean;
  /** The agent's policy with the caller's applied. */
  effectiveToolPolicy: ToolPolicy | undefined;
  callerToolPolicy: ToolPolicy | undefined;
}): TurnToolMode {
  const bashAllowed = applyToolPolicyToNames(["bash"], input.effectiveToolPolicy).length > 0;
  const toolMode = resolveToolMode({
    ...input.workspace,
    planLike: input.planLike,
    desktop: input.desktop,
    bashAllowed,
  });
  const refusal =
    isBashOnlyWorkspace(input.workspace) && !input.delegatedWork
      ? bashOnlyAgentRefusal({
          agentId: input.agentId,
          planLike: input.planLike,
          desktop: input.desktop,
          agentDisablesBash:
            !bashAllowed && applyToolPolicyToNames(["bash"], input.callerToolPolicy).length > 0,
        })
      : null;
  if (toolMode !== "bashOnly") return { toolMode, variant: "flat", messageMetadata: {}, refusal };
  return { toolMode, variant: "bashOnly", messageMetadata: { toolMode }, refusal };
}

/**
 * A turn's tools: the model's, and in bash-only the toolset the bridge serves (the turn's whole
 * toolset). A bash-only model's tools are those of bashOnlyModelTools; the required ones follow
 * every agent the chat can switch to, except the plan-like ones it refuses.
 */
export function splitBashOnlyTools(
  toolMode: ToolMode,
  tools: Record<string, Tool>,
  policies: {
    switchableAgents: ReadonlyArray<{ toolPolicy: ToolPolicy; planLike: boolean }> | undefined;
    effectiveToolPolicy: ToolPolicy | undefined;
  }
): { modelTools: Record<string, Tool>; bridged: Record<string, Tool> | undefined } {
  if (toolMode !== "bashOnly") return { modelTools: tools, bridged: undefined };
  const requiredPolicy =
    policies.switchableAgents
      ?.filter((agent) => !agent.planLike)
      .flatMap((agent) => agent.toolPolicy) ?? policies.effectiveToolPolicy;
  return {
    modelTools: bashOnlyModelTools(tools, buildRequiredToolPatterns(requiredPolicy)),
    bridged: tools,
  };
}
