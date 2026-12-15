import type { AgentDefinitionFrontmatter } from "@/common/types/agentDefinition";

/**
 * Resolved visibility for an agent.
 *
 * - `selectable` controls whether the agent appears in the human picker, the
 *   ACP `agentMode` option list, and `agents.list` (subject to capability gating).
 *
 * This is the single source of truth for the rule; do not re-implement it
 * inline. Use {@link resolveAgentVisibility} everywhere this boolean is needed.
 */
export interface AgentVisibility {
  selectable: boolean;
}

export function resolveAgentVisibility(
  ui: AgentDefinitionFrontmatter["ui"] | undefined
): AgentVisibility {
  return { selectable: ui?.hidden !== true };
}

/**
 * Whether an agent may run as a sub-agent: `subagent.runnable`, or `subagent.workflow_runnable`
 * for a child a workflow step owns. A workflow step's workspace turn takes the same agents.
 */
export function isAgentRunnableAsChild(
  frontmatter: { subagent?: { runnable?: boolean; workflow_runnable?: boolean } },
  params: { workflowOwned: boolean }
): boolean {
  if (frontmatter.subagent?.runnable === true) {
    return true;
  }
  return params.workflowOwned && frontmatter.subagent?.workflow_runnable === true;
}
