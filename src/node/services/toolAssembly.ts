/**
 * Tool assembly: applies tool policy and capability grants.
 *
 * Extracted from `streamMessage()`. The function takes pre-assembled tools
 * from `getToolsForModel()` and returns the final tool set after policy and
 * grants filtering.
 */

import type { Tool } from "ai";
import { cloneToolPreservingDescriptors } from "@/common/utils/tools/cloneToolPreservingDescriptors";
import {
  applyToolPolicy,
  applyToolPolicyToNames,
  type ToolPolicy,
} from "@/common/utils/tools/toolPolicy";
import { applyCapabilityGrants } from "@/common/utils/tools/capabilityGrants";
import { TOOL_SEARCH_TOOL_NAME } from "@/common/utils/tools/toolCatalog";
import type { CapabilityGrants } from "@/common/types/capabilityGrants";
import { log } from "./log";
import type { MCPWorkspaceStats } from "@/node/services/mcpServerManager";
import type { TelemetryService } from "@/node/services/telemetryService";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { getRuntimeTypeForTelemetry, roundToBase2 } from "@/common/telemetry/utils";

// ---------------------------------------------------------------------------
// Tool Policy Application
// ---------------------------------------------------------------------------

/** Options for applying tool policy and capability grants. */
export interface ApplyToolPolicyAndGrantsOptions {
  /** Tools from `getToolsForModel()` (before policy). */
  allTools: Record<string, Tool>;
  /** CLI-injected extra tools (bypass policy since they're runtime-provided). */
  extraTools?: Record<string, Tool>;
  /** Composed tool policy (agent → caller → system workspace). */
  effectiveToolPolicy: ToolPolicy | undefined;
  /**
   * The launch policy this send runs within, applied apart from `effectiveToolPolicy`: a tool is
   * active only where both enable it (launchToolPolicy.ts).
   */
  launchBound?: ToolPolicy | null;
  /**
   * #5253: when set, advertise the union of these policies (every agent the
   * workspace can switch to) and refuse, at execution time, calls that
   * `effectiveToolPolicy` denies. See AgentResolutionResult.
   */
  switchableAgentToolPolicies?: ToolPolicy[];
  /**
   * The caller's own per-turn policy (SendMessageOptions.toolPolicy), already
   * composed into `effectiveToolPolicy`. Only names a refusal as the caller's
   * and detects a no-tools contract: the switchable union does not carry its
   * enable/disable rules, so a caller-denied tool is refused, not removed.
   */
  callerToolPolicy?: ToolPolicy;
  /** Active agent id, named in the refusal of a disallowed call. */
  activeAgentId?: string;
  /**
   * Capability grants for this assembly (registry-with-filters posture).
   * Omitted = session-scope full grants (identical to pre-grants behavior).
   * Enforced here as a tool-visibility ceiling.
   */
  capabilityGrants?: CapabilityGrants;
}

/** Marks a refusal stub (refuseToolForAgent); enumerable, so clones and spreads keep it. */
const REFUSED_FOR_TURN = Symbol.for("xum.refusedForTurn");

/** Whether the tool is a stub that refuses every call this turn (the agent or caller denies it). */
export function isRefusedForTurn(tool: Tool): boolean {
  return REFUSED_FOR_TURN in tool;
}

/** Same name, description and schema; execute refuses before any side effect (#5253). */
function refuseToolForAgent(
  name: string,
  tool: Tool,
  activeAgentId: string,
  callerToolPolicy: ToolPolicy | undefined
): Tool {
  const refused = cloneToolPreservingDescriptors(tool);
  // A caller denial lasts for this turn only; switching agents does not lift it.
  const deniedByCaller =
    callerToolPolicy !== undefined && applyToolPolicyToNames([name], callerToolPolicy).length === 0;
  const error = deniedByCaller
    ? `Tool '${name}' is disabled for this turn.`
    : `Tool '${name}' is not allowed in ${activeAgentId} mode. Switch agents to use it.`;
  refused.execute = () => Promise.resolve({ success: false, error });
  Object.defineProperty(refused, REFUSED_FOR_TURN, { value: true, enumerable: true });
  return refused;
}

/**
 * Whether a denied tool can stay advertised as a refusal stub. If not, it stays
 * absent: the tool block then changes on that switch (one cache miss), but the
 * policy still holds.
 * - Provider-executed tools (native web_search) and tools without a local
 *   execute never run the refusal.
 * - Memory's description carries the memory index, so an agent denied memory
 *   must not see it.
 * - A refused tool_catalog_search would still make tool search defer the MCP
 *   tools (prepareToolSearch reads presence), and every search would then be
 *   refused, leaving those allowed tools unreachable.
 */
function canRefuseAtExecution(name: string, tool: Tool): boolean {
  if (tool.type === "provider" || tool.execute == null) return false;
  return name !== "memory" && name !== TOOL_SEARCH_TOOL_NAME;
}

/**
 * One tool set across agent-mode switches (#5253, user decision): every tool
 * some switchable agent allows stays advertised, so switching between exec,
 * plan or a custom agent keeps the tools block and the prompt cache
 * byte-identical. The active agent's policy moves to execution time: a
 * disallowed tool keeps its name, description and schema, but its execute
 * returns a refusal before any side effect. Every channel (direct calls, MCP)
 * runs this execute, so this is the security boundary that the
 * missing tool used to be. A caller policy's denials ride the same refusal:
 * the switchable policies do not carry them (see AgentResolutionResult).
 */
function applySwitchableAgentPolicies(
  tools: Record<string, Tool>,
  activePolicy: { policy: ToolPolicy | undefined; bound: ToolPolicy | null | undefined },
  switchablePolicies: ToolPolicy[],
  activeAgentId: string,
  callerToolPolicy: ToolPolicy | undefined
): Record<string, Tool> {
  const active = applyToolPolicy(tools, activePolicy.policy, activePolicy.bound);
  const result: Record<string, Tool> = {};
  for (const policy of switchablePolicies) {
    for (const [name, tool] of Object.entries(applyToolPolicy(tools, policy))) {
      if (name in active || name in result || !canRefuseAtExecution(name, tool)) continue;
      result[name] = refuseToolForAgent(name, tool, activeAgentId, callerToolPolicy);
    }
  }
  // Keep the input record's order so the advertised order does not depend on
  // which agent is active.
  return Object.fromEntries(
    Object.keys(tools).flatMap((name) => {
      const tool = active[name] ?? result[name];
      return tool === undefined ? [] : [[name, tool] as const];
    })
  );
}

/**
 * Whether `policy` leaves none of `tools`. Such a policy is a no-tools
 * contract. An undefined policy allows everything, so it never leaves no tools.
 */
function policyLeavesNoTools(tools: Record<string, Tool>, policy: ToolPolicy | undefined): boolean {
  return Object.keys(applyToolPolicy(tools, policy)).length === 0;
}

/**
 * Apply capability grants, then tool policy.
 *
 * Steps:
 * 1. Merge extra tools (CLI tools bypass policy — injected by runtime, not user)
 * 2. Apply capability grants (a ceiling policy can narrow but never widen)
 * 3. Apply tool policy (agent → caller → system workspace deny/enable rules)
 *
 * @returns The final tool set ready for the AI model.
 */
export function applyToolPolicyAndGrants(
  opts: ApplyToolPolicyAndGrantsOptions
): Record<string, Tool> {
  const { allTools, extraTools, effectiveToolPolicy } = opts;

  // Merge in extra tools (e.g., CLI-specific tools like set_exit_code).
  // These bypass policy filtering since they're injected by the runtime, not user config.
  const allToolsWithExtra = extraTools ? { ...allTools, ...extraTools } : allTools;

  // Capability grants are a ceiling applied before policy: policy can narrow
  // further but can never re-add a non-granted tool.
  const grantFilteredTools = opts.capabilityGrants
    ? applyCapabilityGrants(allToolsWithExtra, opts.capabilityGrants)
    : allToolsWithExtra;

  // A caller policy that leaves no tools (compaction's `.*` disable) is a
  // no-tools contract: send no tools, not refusal stubs that carry every
  // schema.
  if (
    opts.switchableAgentToolPolicies === undefined ||
    policyLeavesNoTools(allToolsWithExtra, opts.callerToolPolicy)
  ) {
    return applyToolPolicy(grantFilteredTools, effectiveToolPolicy, opts.launchBound);
  }
  return applySwitchableAgentPolicies(
    grantFilteredTools,
    { policy: effectiveToolPolicy, bound: opts.launchBound },
    opts.switchableAgentToolPolicies,
    opts.activeAgentId ?? "the current",
    opts.callerToolPolicy
  );
}

// ---------------------------------------------------------------------------
// MCP Telemetry
// ---------------------------------------------------------------------------

/** Capture MCP tool configuration telemetry and log the final tool set. */
export function captureMcpToolTelemetry(opts: {
  telemetryService?: TelemetryService;
  mcpStats: MCPWorkspaceStats | undefined;
  mcpTools: Record<string, Tool> | undefined;
  tools: Record<string, Tool>;
  mcpSetupDurationMs: number;
  workspaceId: string;
  modelString: string;
  effectiveAgentId: string;
  metadata: WorkspaceMetadata;
  effectiveToolPolicy: ToolPolicy | undefined;
}): void {
  const {
    telemetryService,
    mcpStats,
    mcpTools,
    tools,
    mcpSetupDurationMs,
    workspaceId,
    modelString,
    effectiveAgentId,
    metadata,
    effectiveToolPolicy,
  } = opts;

  const effectiveMcpStats: MCPWorkspaceStats =
    mcpStats ??
    ({
      enabledServerCount: 0,
      startedServerCount: 0,
      failedServerCount: 0,
      autoFallbackCount: 0,
      failedServerNames: [],
      hasStdio: false,
      hasHttp: false,
      hasSse: false,
      transportMode: "none",
    } satisfies MCPWorkspaceStats);

  const mcpToolNames = new Set(Object.keys(mcpTools ?? {}));
  const toolNames = Object.keys(tools);
  const mcpToolCount = toolNames.filter((name) => mcpToolNames.has(name)).length;
  const totalToolCount = toolNames.length;
  const builtinToolCount = Math.max(0, totalToolCount - mcpToolCount);

  telemetryService?.capture({
    event: "mcp_context_injected",
    properties: {
      workspaceId,
      model: modelString,
      agentId: effectiveAgentId,
      runtimeType: getRuntimeTypeForTelemetry(metadata.runtimeConfig),

      mcp_server_enabled_count: effectiveMcpStats.enabledServerCount,
      mcp_server_started_count: effectiveMcpStats.startedServerCount,
      mcp_server_failed_count: effectiveMcpStats.failedServerCount,

      mcp_tool_count: mcpToolCount,
      total_tool_count: totalToolCount,
      builtin_tool_count: builtinToolCount,

      mcp_transport_mode: effectiveMcpStats.transportMode,
      mcp_has_http: effectiveMcpStats.hasHttp,
      mcp_has_sse: effectiveMcpStats.hasSse,
      mcp_has_stdio: effectiveMcpStats.hasStdio,
      mcp_auto_fallback_count: effectiveMcpStats.autoFallbackCount,
      mcp_setup_duration_ms_b2: roundToBase2(mcpSetupDurationMs),
    },
  });

  log.info("AIService.streamMessage: tool configuration", {
    workspaceId,
    model: modelString,
    toolNames: Object.keys(tools),
    hasToolPolicy: Boolean(effectiveToolPolicy),
  });
}
