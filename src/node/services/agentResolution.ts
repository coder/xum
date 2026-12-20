/**
 * Agent resolution: resolves the active agent and computes tool policy for a stream.
 *
 * Extracted from `streamMessage()` to make the agent resolution logic
 * explicit and testable. Contains:
 * - Agent ID normalization & fallback to exec
 * - Agent definition loading with error recovery
 * - Disabled-agent enforcement (subagent workspaces error, top-level falls back)
 * - Inheritance chain resolution + plan-like detection
 * - Task nesting depth enforcement
 * - Tool policy composition (agent → caller)
 */

import { isWorkspaceProjectTrustedIn } from "@/node/utils/projectTrust";
import { AgentIdSchema } from "@/common/orpc/schemas";
import type { SendMessageError } from "@/common/types/errors";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { Result } from "@/common/types/result";
import { Err, Ok } from "@/common/types/result";
import type { ErrorEvent } from "@/common/types/stream";
import { DEFAULT_TASK_SETTINGS } from "@/common/types/tasks";
import type { ProjectsConfig, Workspace as WorkspaceConfigEntry } from "@/common/types/project";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { isPlanLikeInResolvedChain } from "@/common/utils/agentTools";
import { resolvePersistedAgentIdCandidates } from "@/common/utils/agentIds";
import { getErrorMessage } from "@/common/utils/errors";
import {
  applyToolPolicyToNames,
  buildRequiredToolPatterns,
  type ToolPolicy,
} from "@/common/utils/tools/toolPolicy";
import type { RuntimeFactory } from "@/node/services/runtimeFactory/runtimeFactoryService";
import { isRuntimeReadFailure, type Runtime } from "@/node/runtime/Runtime";
import {
  discoverAgentDefinitions,
  getSkipScopesAboveForKnownScope,
  readAgentDefinition,
  resolveAgentFrontmatter,
  type AgentDefinitionRequestCache,
} from "@/node/services/agentDefinitions/agentDefinitionsService";
import { isAgentEffectivelyDisabled } from "@/node/services/agentDefinitions/agentEnablement";
import { resolveAgentVisibility } from "@/node/services/agentDefinitions/agentVisibility";
import { resolveAgentInheritanceChain } from "@/node/services/agentDefinitions/resolveAgentInheritanceChain";
import { resolveAgentAiSettingsChain } from "@/node/services/agentDefinitions/resolveNodeAgentAiSettings";
import { resolveToolPolicyForAgent } from "@/node/services/agentDefinitions/resolveToolPolicy";
import { log } from "./log";
import { bashOnlyAgentTraits } from "./toolMode";
import { getTaskDepthFromConfig } from "./taskUtils";
import { createAssistantMessageId } from "./utils/messageIds";
import { isCompactionRequestMetadata } from "./contextManagement/compactionRequests";
import type { MuxMessage } from "@/common/types/message";
import { createErrorEvent } from "./utils/sendMessageError";

function disableTaskToolsForDepth(
  atLimit: boolean,
  opts: ResolveAgentOptions,
  chain: AgentResolutionResult["agentInheritanceChain"]
): boolean {
  if (!atLimit) return false;
  if (!opts.bashOnlyWorkspace) return true;
  const traits = bashOnlyAgentTraits(chain, Boolean(opts.metadata.parentWorkspaceId));
  return (
    traits.desktop ||
    traits.planLike ||
    traits.agentDisablesBash ||
    applyToolPolicyToNames(["bash"], opts.callerToolPolicy).length === 0
  );
}

/** Options for agent resolution. */
export interface ResolveAgentOptions {
  /** Task depth must not disable background job tools on a bash-only turn. */
  bashOnlyWorkspace?: boolean;
  workspaceId: string;
  metadata: WorkspaceMetadata;
  runtime: Runtime;
  workspacePath: string;
  /** Builds the parent workspace's runtime for agent discovery (the session's RuntimeFactory). */
  runtimeFactory: RuntimeFactory;
  /** Requested agent ID from the frontend (may be undefined → defaults to exec). */
  requestedAgentId: string | undefined;
  /** When true, skip workspace-specific agents (for "unbricking" broken agent files). */
  disableWorkspaceAgents: boolean;
  /**
   * When truthy, a top-level requested agent that cannot be resolved (or is
   * hidden or disabled) fails the stream loudly instead of silently falling back
   * to exec. Set by workspace-turn launches with explicit agent overrides: their
   * pre-dispatch validation races init hooks and user edits, so this post-init
   * resolution is the last sound gate against running a different agent than
   * the caller asked for. The object form additionally pins the validated
   * definition's provenance (scope) — see SendMessageOptionsSchema. Sub-agent
   * workspaces already fail loudly.
   */
  strictAgentResolution?: SendMessageOptions["strictAgentResolution"];
  /**
   * Internal: an automatic goal turn fails closed instead of falling back to exec when its agent
   * is missing or disabled (#5402). Unlike `strictAgentResolution` it skips the selectability
   * check (explore can be the saved selection) and pins no provenance. Sub-agents resolve only
   * their pinned (first) candidate.
   */
  automaticGoalTurn?: boolean;
  /**
   * The workspace's launch policy this send runs within (launchBoundFor), or null for a send that
   * launches its turn (a user's send, a task's start or a delegated turn's start) or when none is
   * stored. Every other send (goal continuations, completion and finish prompts, retries) runs
   * with at most these tools, whatever agent it resolves, so an edit to a definition cannot add
   * tools. Required, never defaulted: a caller that left it out would run unbounded.
   */
  launchBound: ToolPolicy | null;
  /** Caller-supplied tool policy (applied AFTER agent policy for further restriction). */
  callerToolPolicy: ToolPolicy | undefined;
  /** Loaded config from Config.loadConfigOrDefault(). */
  cfg: ProjectsConfig;
  /** Emit an error event on the AIService EventEmitter (for disabled-agent subagent errors). */
  emitError: (event: ErrorEvent) => void;
  /**
   * Per-request definition reuse. The stream pipeline passes the same cache to
   * system-context assembly so one turn reads each definition once.
   */
  agentDefinitionCache?: AgentDefinitionRequestCache;
  /** The project's secrets, for a turn whose agent reaches the model (ReadAgentDefinitionOptions). */
  sandboxEnv?: NodeJS.ProcessEnv;
}

/** Result of agent resolution — all computed values needed by the stream pipeline. */
export interface AgentResolutionResult {
  effectiveAgentId: string;
  agentDefinition: Awaited<ReturnType<typeof readAgentDefinition>>;
  /** Runtime used for agent discovery (child workspace or parent fallback for untracked agents). */
  agentDiscoveryRuntime: Runtime;
  /** Path used for agent discovery (workspace path or project path if agents disabled). */
  agentDiscoveryPath: string;
  isSubagentWorkspace: boolean;
  /** Resolved inheritance chain in child → base order for capability checks. */
  agentInheritanceChain: Awaited<ReturnType<typeof resolveAgentInheritanceChain>>;
  /** The chain the agent's AI settings resolve over (ai.settingsBase applied); see resolveAgentAiSettingsChain. */
  agentAiSettingsChain: Awaited<ReturnType<typeof resolveAgentInheritanceChain>>;
  /** Whether the resolved agent inherits plan-like behavior (has propose_plan in tool chain). */
  agentIsPlanLike: boolean;
  effectiveMode: "plan" | "exec" | "compact";
  taskSettings: ProjectsConfig["taskSettings"] & {};
  taskDepth: number;
  shouldDisableTaskToolsForDepth: boolean;
  /** The agent's own tool policy, before the caller's: what a launch records. */
  agentToolPolicy: ToolPolicy;
  /**
   * The launch policy this send runs within, applied apart from effectiveToolPolicy: a tool is
   * enabled only where both enable it (applyBoundedToolPolicyToNames). Null for a launch.
   */
  launchBound: ToolPolicy | null;
  /** Composed tool policy: agent → caller (in application order). */
  effectiveToolPolicy: ToolPolicy | undefined;
  /**
   * #5253: the policy of every agent the user can switch this workspace to, the
   * active one included. Tool assembly advertises their union and refuses calls
   * the active policy denies, so a mode switch keeps the tools block, and with
   * it the prompt cache, byte-identical. Sub-agents (their agent is fixed) and
   * hidden agents such as compaction get
   * their own policy only. These policies carry only the caller's `require`
   * rules: its enable/disable rules stay on `effectiveToolPolicy`, so they
   * refuse calls instead of changing the tools block. Undefined only when no
   * policy applies at all.
   */
  switchableAgents: SwitchableAgent[] | undefined;
  /** #6426: whether this workspace may load project plugin agents (later reads reuse it). */
  projectPluginsTrusted: boolean;
}

/** An agent the root mode picker offers (see AgentResolutionResult.switchableAgents). */
export interface SwitchableAgent {
  id: string;
  toolPolicy: ToolPolicy;
  /** A bash-only root chat refuses a plan-like agent, so its tools stay out of that chat's block. */
  planLike: boolean;
}

/**
 * Resolve the active agent and compute tool policy for a stream request.
 *
 * This is the first major phase of `streamMessage()` after workspace/runtime setup.
 * It determines which agent definition to use, whether plan mode is active, and what
 * tools are available (via policy). The result feeds into system prompt construction
 * and tool assembly.
 *
 * Returns `Err` only when a disabled agent is requested in a subagent workspace
 * (top-level workspaces silently fall back to exec).
 */
// Derived agents (for example Explore, which uses Exec as its tool-policy base) should not
// be labeled as their base mode in persisted/public metadata; `agentId` is the source of truth.
// A compaction request is the exception: a sub-agent streams it under its task agent, not
// "compact", so the mode is what names that stream a compaction for TaskService,
// WorkspaceTurnManager and the chat view. The request check is AgentSession's: a
// compaction-request row without its parsed request starts an ordinary turn there.
export function getLegacyModeForAgentMetadata(
  effectiveAgentId: string,
  effectiveMode: "plan" | "exec" | "compact",
  latestUserMessage: MuxMessage | undefined
): "plan" | "exec" | "compact" | undefined {
  if (isCompactionRequestMetadata(latestUserMessage?.metadata?.muxMetadata)) return "compact";
  return effectiveAgentId === effectiveMode ? effectiveMode : undefined;
}

function coerceNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRequestedAgentId(value: unknown, fallback: "exec" = "exec"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : fallback;
  const parsed = AgentIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : fallback;
}

interface AgentDiscoveryCandidate {
  runtime: Runtime;
  workspacePath: string;
}

function findWorkspaceById(
  cfg: ProjectsConfig,
  workspaceId: string
): { projectPath: string; workspace: WorkspaceConfigEntry } | undefined {
  for (const [projectPath, project] of cfg.projects) {
    const workspace = project.workspaces.find((candidate) => candidate.id === workspaceId);
    if (workspace != null) {
      return { projectPath, workspace };
    }
  }
  return undefined;
}

function getAgentDiscoveryCandidates(params: {
  metadata: WorkspaceMetadata;
  runtime: Runtime;
  workspacePath: string;
  runtimeFactory: RuntimeFactory;
  disableWorkspaceAgents: boolean;
  cfg: ProjectsConfig;
}): AgentDiscoveryCandidate[] {
  if (params.disableWorkspaceAgents) {
    return [{ runtime: params.runtime, workspacePath: params.metadata.projectPath }];
  }

  // Child project definitions must keep normal project > global > built-in precedence.
  // Parent discovery is a fallback for untracked project agents that never reached the child worktree.
  const candidates: AgentDiscoveryCandidate[] = [
    { runtime: params.runtime, workspacePath: params.workspacePath },
  ];

  const parentWorkspace = params.metadata.parentWorkspaceId
    ? findWorkspaceById(params.cfg, params.metadata.parentWorkspaceId)
    : undefined;
  const parentWorkspaceName = coerceNonEmptyString(parentWorkspace?.workspace.name);
  if (parentWorkspace != null && parentWorkspaceName != null) {
    try {
      candidates.push(
        params.runtimeFactory.createRuntimeContextForWorkspace({
          runtimeConfig: parentWorkspace.workspace.runtimeConfig ?? params.metadata.runtimeConfig,
          projectPath: parentWorkspace.projectPath,
          name: parentWorkspaceName,
          namedWorkspacePath: coerceNonEmptyString(parentWorkspace.workspace.path),
        })
      );
    } catch (error) {
      log.debug("Failed to build parent agent-discovery runtime", {
        parentWorkspaceId: params.metadata.parentWorkspaceId,
        error: getErrorMessage(error),
      });
    }
  }

  return candidates;
}

/**
 * How a caller's per-turn tool policy combines with agent policies.
 * - `composeWithCallerPolicy`: the active policy, agent rules then all caller rules.
 * - `composeForUnion`: a switchable (advertised) policy, agent rules then only the caller's
 *   `require` rules. The caller's enable and disable rules stay on the active policy, so tool
 *   assembly refuses those calls at execution time instead of removing the tools: a per-turn
 *   caller policy (the turn-end TODO nudge used a todo_write-only one) then keeps the tool
 *   block, and with it the prompt cache, unchanged.
 * Caller require policies (e.g. task completion enforcement) take precedence in both: agent
 * require filters are dropped then, to avoid multiple-required-tool conflicts.
 */
function createCallerPolicyComposers(callerToolPolicy: ToolPolicy | undefined) {
  const callerRequireRules =
    callerToolPolicy?.filter((filter) => filter.action === "require") ?? [];
  const withoutAgentRequires = (policy: ToolPolicy): ToolPolicy =>
    callerRequireRules.length > 0 ? policy.filter((filter) => filter.action !== "require") : policy;
  return {
    composeWithCallerPolicy: (policy: ToolPolicy): ToolPolicy | undefined => {
      const forComposition = withoutAgentRequires(policy);
      return callerToolPolicy || forComposition.length > 0
        ? [...forComposition, ...(callerToolPolicy ?? [])]
        : undefined;
    },
    composeForUnion: (policy: ToolPolicy): ToolPolicy => [
      ...withoutAgentRequires(policy),
      ...callerRequireRules,
    ],
  };
}

export async function resolveAgentForStream(
  opts: ResolveAgentOptions
): Promise<Result<AgentResolutionResult, SendMessageError>> {
  const {
    workspaceId,
    metadata,
    runtime,
    workspacePath,
    requestedAgentId: rawAgentId,
    disableWorkspaceAgents,
    strictAgentResolution,
    automaticGoalTurn = false,
    callerToolPolicy,
    cfg,
    emitError,
    agentDefinitionCache: cache,
    runtimeFactory,
    sandboxEnv,
  } = opts;

  const workspaceLog = log.withFields({ workspaceId, workspaceName: metadata.name });
  // #6426: project plugin agents load only in a trusted project. From the loaded config: no read.
  const projectPluginsTrusted = isWorkspaceProjectTrustedIn(cfg.projects, metadata);
  const readOptions = { cache, projectPluginsTrusted, runtimeFactory, sandboxEnv };

  // --- Agent ID resolution ---
  // Precedence:
  // - Child workspaces (tasks) use their persisted agentId/agentType.
  // - Main workspaces use the requested agentId (frontend), falling back to exec.
  // Automatic goal turns in a child never fall through to a later candidate or exec: the
  // first candidate is the pinned agent, the same one the set_goal gate compares against.
  const requestedAgentIds = metadata.parentWorkspaceId
    ? automaticGoalTurn
      ? [resolvePersistedAgentIdCandidates(metadata)[0] ?? ("exec" as const)]
      : [...resolvePersistedAgentIdCandidates(metadata), "exec"].filter(
          (agentId, index, candidates) => candidates.indexOf(agentId) === index
        )
    : [normalizeRequestedAgentId(rawAgentId)];
  const requestedAgentId = requestedAgentIds[0] ?? ("exec" as const);
  let effectiveAgentId = requestedAgentId;

  // When disableWorkspaceAgents is true, skip workspace-specific agents entirely.
  // Use project path so only built-in/global agents are available. This allows "unbricking"
  // when iterating on agent files — a broken agent in the worktree won't affect message sending.
  const agentDiscoveryCandidates = getAgentDiscoveryCandidates({
    metadata,
    runtime,
    workspacePath,
    runtimeFactory,
    disableWorkspaceAgents,
    cfg,
  });
  let agentDiscoveryRuntime = agentDiscoveryCandidates[0]?.runtime ?? runtime;
  let agentDiscoveryPath = agentDiscoveryCandidates[0]?.workspacePath ?? workspacePath;

  const isSubagentWorkspace = Boolean(metadata.parentWorkspaceId);
  // Strict explicit-agent gating applies only to top-level sends: sub-agent workspaces
  // already fail loudly and legitimately run hidden agents (explore, compact).
  const strictTopLevel =
    strictAgentResolution != null && strictAgentResolution !== false && !isSubagentWorkspace;
  const strictExpectedScope =
    typeof strictAgentResolution === "object" ? strictAgentResolution.expectedScope : undefined;
  // Missing, disabled and unverifiable agents fail instead of falling back to exec.
  const failClosed = strictTopLevel || automaticGoalTurn;
  const failResolution = (strictMessage: string, goalTurnDetail: string) => {
    // A sub-agent resolves its task-pinned agentType, which the agent picker does not repin
    // (#5452), so its recovery is restoring that agent, not selecting another one.
    const errorMessage = strictTopLevel
      ? strictMessage
      : isSubagentWorkspace
        ? `This sub-agent's agent '${requestedAgentId}' is unavailable: ${goalTurnDetail}. Automatic goal turns never fall back to exec; restore or enable agent '${requestedAgentId}' before reactivating this task.`
        : `Selected agent '${requestedAgentId}' is unavailable: ${goalTurnDetail}. Automatic goal turns never fall back to exec; select an available agent and resume the goal.`;
    emitError(
      createErrorEvent(workspaceId, {
        messageId: createAssistantMessageId(),
        error: errorMessage,
        errorType: "agent_resolution",
      })
    );
    return Err<SendMessageError>({ type: "unknown", raw: errorMessage });
  };

  // --- Load agent definition (with fallback to exec) ---
  let agentDefinition: Awaited<ReturnType<typeof readAgentDefinition>> | undefined;
  for (const candidateAgentId of requestedAgentIds) {
    let fallbackDefinition:
      | {
          definition: Awaited<ReturnType<typeof readAgentDefinition>>;
          discovery: AgentDiscoveryCandidate;
        }
      | undefined;

    for (const discovery of agentDiscoveryCandidates) {
      try {
        const definition = await readAgentDefinition(
          discovery.runtime,
          discovery.workspacePath,
          candidateAgentId,
          readOptions
        );
        if (definition.scope === "project") {
          agentDefinition = definition;
          agentDiscoveryRuntime = discovery.runtime;
          agentDiscoveryPath = discovery.workspacePath;
          break;
        }
        fallbackDefinition ??= { definition, discovery };
      } catch (error) {
        // An unreadable agent (unreachable host, permission) is not an absent agent:
        // fail instead of trying the next context or falling back to exec (#4438, #4827).
        if (isRuntimeReadFailure(error)) throw error;
        // Parent-only project agents may be untracked and absent from child worktrees.
        // Try the next discovery context before moving to the next persisted agent id.
      }
    }

    if (agentDefinition != null) {
      break;
    }
    if (fallbackDefinition != null) {
      agentDefinition = fallbackDefinition.definition;
      agentDiscoveryRuntime = fallbackDefinition.discovery.runtime;
      agentDiscoveryPath = fallbackDefinition.discovery.workspacePath;
      break;
    }
  }

  if (agentDefinition == null) {
    if (failClosed) {
      return failResolution(
        `Agent '${requestedAgentId}' could not be resolved in this workspace; refusing to fall back to exec for an explicit agent request.`,
        "its definition was not found"
      );
    }
    workspaceLog.warn("Failed to load agent definition; falling back", {
      requestedAgentIds,
      agentDiscoveryPaths: agentDiscoveryCandidates.map((candidate) => candidate.workspacePath),
      disableWorkspaceAgents,
    });
    agentDefinition = await readAgentDefinition(
      agentDiscoveryRuntime,
      agentDiscoveryPath,
      "exec",
      readOptions
    );
  }

  // Strict provenance pin: launch validation approved a specific definition, not just
  // an id. If that definition vanished (e.g. an init hook or edit deleted a validated
  // project shadow) and a different candidate now resolves the same id — a lower
  // scope, or a same-scope sibling like a project plugin taking over for a removed
  // project file — the turn would run a different prompt/tool policy with AI settings
  // derived from the validated one. Scope alone is not a provenance identifier, so
  // the exact source (discovery root / "built-in") is compared when pinned.
  if (strictTopLevel && strictExpectedScope != null) {
    const expectedSource =
      typeof strictAgentResolution === "object" ? strictAgentResolution.expectedSource : undefined;
    const scopeMismatch = agentDefinition.scope !== strictExpectedScope;
    const sourceMismatch = expectedSource != null && agentDefinition.source !== expectedSource;
    if (scopeMismatch || sourceMismatch) {
      const errorMessage = `Agent '${requestedAgentId}' now resolves from a different definition than launch validation saw (expected ${strictExpectedScope}${expectedSource != null ? ` @ ${expectedSource}` : ""}, found ${agentDefinition.scope}${agentDefinition.source != null ? ` @ ${agentDefinition.source}` : ""}); refusing to stream an explicit agent request.`;
      emitError(
        createErrorEvent(workspaceId, {
          messageId: createAssistantMessageId(),
          error: errorMessage,
          errorType: "agent_resolution",
        })
      );
      return Err({ type: "unknown", raw: errorMessage });
    }
  }

  // Keep agent ID aligned with the actual definition used (may fall back to exec).
  effectiveAgentId = agentDefinition.id;

  // --- Disabled-agent enforcement ---
  // Disabled agents should never run as sub-agents, even if a task workspace already exists
  // on disk (e.g., config changed since creation).
  // For top-level workspaces, fall back to exec to keep the workspace usable.
  // Strict sends also verify exec itself: discovery can select a project/global exec
  // shadow, and a hidden shadow must hit the selectability gate below like any other id.
  if (agentDefinition.id !== "exec" || failClosed) {
    try {
      const resolvedFrontmatter = await resolveAgentFrontmatter(
        agentDiscoveryRuntime,
        agentDiscoveryPath,
        agentDefinition.id,
        {
          ...readOptions,
          skipScopesAbove: getSkipScopesAboveForKnownScope(agentDefinition.scope),
        }
      );

      // Strict explicit-agent sends must also reject definitions that are no longer
      // selectable: the workspace-task contract excludes internal (ui.hidden) agents,
      // and an init hook or concurrent edit could hide the definition between
      // launch-time validation and this stream. Sub-agent workspaces legitimately run
      // hidden agents (explore, compact), so only strict top-level sends are gated.
      if (strictTopLevel && !resolveAgentVisibility(resolvedFrontmatter.ui).selectable) {
        const errorMessage = `Agent '${agentDefinition.id}' is not selectable for explicit agent requests.`;
        emitError(
          createErrorEvent(workspaceId, {
            messageId: createAssistantMessageId(),
            error: errorMessage,
            errorType: "agent_resolution",
          })
        );
        return Err({ type: "unknown", raw: errorMessage });
      }

      const effectivelyDisabled = isAgentEffectivelyDisabled({
        cfg,
        agentId: agentDefinition.id,
        resolvedFrontmatter,
      });

      if (effectivelyDisabled) {
        const errorMessage = `Agent '${agentDefinition.id}' is disabled.`;

        if (automaticGoalTurn && !isSubagentWorkspace) {
          return failResolution(errorMessage, "it is disabled");
        }
        if (isSubagentWorkspace || strictAgentResolution) {
          const errorMessageId = createAssistantMessageId();
          emitError(
            createErrorEvent(workspaceId, {
              messageId: errorMessageId,
              error: errorMessage,
              errorType: strictTopLevel ? "agent_resolution" : "unknown",
            })
          );
          return Err({ type: "unknown", raw: errorMessage });
        }

        workspaceLog.warn("Selected agent is disabled; falling back to exec", {
          agentId: agentDefinition.id,
          requestedAgentId,
        });
        agentDefinition = await readAgentDefinition(
          agentDiscoveryRuntime,
          agentDiscoveryPath,
          "exec",
          readOptions
        );
        effectiveAgentId = agentDefinition.id;
      }
    } catch (error: unknown) {
      // An unreadable definition is neither an ineligible agent nor a skippable check:
      // TurnRequestBuilder.prepare reports it as a startup failure (#4831, #4827).
      if (isRuntimeReadFailure(error)) throw error;
      // Strict sends fail closed when eligibility cannot be verified: a hook or edit
      // that breaks the definition (e.g. a base pointing at a missing definition) after
      // launch validation would otherwise stream a partially resolved prompt/tool policy.
      if (failClosed) {
        return failResolution(
          `Agent '${agentDefinition.id}' eligibility could not be verified (${getErrorMessage(error)}); refusing to stream an explicit agent request.`,
          `its eligibility could not be verified (${getErrorMessage(error)})`
        );
      }
      // Best-effort only — do not fail a stream due to disablement resolution.
      workspaceLog.debug("Failed to resolve agent enablement; continuing", {
        agentId: agentDefinition.id,
        error: getErrorMessage(error),
      });
    }
  }

  // --- Inheritance chain & plan-like detection ---
  const agentsForInheritance = await resolveAgentInheritanceChain({
    runtime: agentDiscoveryRuntime,
    workspacePath: agentDiscoveryPath,
    agentId: agentDefinition.id,
    agentDefinition,
    workspaceId,
    ...readOptions,
  });

  // Strict chain pin: inheritance resolution reloads every base independently, so a
  // vanished base shadow could otherwise silently swap a different definition into
  // the chain's prompt/tool policy even though the validated leaf is unchanged.
  const strictExpectedChain =
    typeof strictAgentResolution === "object" ? strictAgentResolution.expectedChain : undefined;
  if (strictTopLevel && strictExpectedChain != null) {
    const chainMatches =
      agentsForInheritance.length === strictExpectedChain.length &&
      strictExpectedChain.every((expected, index) => {
        const actual = agentsForInheritance[index];
        return (
          actual != null &&
          actual.id === expected.id &&
          actual.scope === expected.scope &&
          (expected.source == null || actual.source === expected.source)
        );
      });
    if (!chainMatches) {
      const describeChain = (
        entries: ReadonlyArray<{ id: string; scope: string; source?: string }>
      ) =>
        entries
          .map(
            (entry) =>
              `${entry.id}(${entry.scope}${entry.source != null ? ` @ ${entry.source}` : ""})`
          )
          .join(" -> ");
      const errorMessage = `Agent '${requestedAgentId}' base chain now resolves differently than launch validation saw (expected ${describeChain(strictExpectedChain)}, found ${describeChain(agentsForInheritance)}); refusing to stream an explicit agent request.`;
      emitError(
        createErrorEvent(workspaceId, {
          messageId: createAssistantMessageId(),
          error: errorMessage,
          errorType: "agent_resolution",
        })
      );
      return Err({ type: "unknown", raw: errorMessage });
    }
  }

  const agentAiSettingsChain = await resolveAgentAiSettingsChain(
    agentDefinition.id,
    agentsForInheritance,
    {
      runtime: agentDiscoveryRuntime,
      workspacePath: agentDiscoveryPath,
      workspaceId,
      cache,
      projectPluginsTrusted,
      runtimeFactory,
    }
  );

  const agentIsPlanLike = isPlanLikeInResolvedChain(agentsForInheritance);
  const effectiveMode =
    agentDefinition.id === "compact" ? "compact" : agentIsPlanLike ? "plan" : "exec";

  // --- Task nesting depth enforcement ---
  const taskSettings = cfg.taskSettings ?? DEFAULT_TASK_SETTINGS;
  const taskDepth = getTaskDepthFromConfig(cfg, workspaceId);
  const shouldDisableTaskToolsForDepth = disableTaskToolsForDepth(
    taskDepth >= taskSettings.maxTaskNestingDepth,
    opts,
    agentsForInheritance
  );

  // --- Tool policy composition ---
  // Agent policy establishes baseline (deny-all + enable whitelist + runtime restrictions).
  // Caller policy then narrows further if needed.
  const definitionToolPolicy = resolveToolPolicyForAgent({
    agents: agentsForInheritance,
    isSubagent: isSubagentWorkspace,
    disableTaskToolsForDepth: shouldDisableTaskToolsForDepth,
  });
  const agentToolPolicy = definitionToolPolicy;
  // A send that launches no turn runs with at most its launch's tools (see launchBound).
  const launchBound = opts.launchBound;

  const { composeWithCallerPolicy, composeForUnion } =
    createCallerPolicyComposers(callerToolPolicy);
  const effectiveToolPolicy = composeWithCallerPolicy(agentToolPolicy);

  let switchableAgents: SwitchableAgent[] | undefined;
  // Visibility can be inherited from a base, so check the resolved frontmatter
  // like the mode picker does.
  const activeSelectable =
    !isSubagentWorkspace &&
    effectiveToolPolicy !== undefined &&
    resolveAgentVisibility(
      (
        await resolveAgentFrontmatter(
          agentDiscoveryRuntime,
          agentDiscoveryPath,
          agentDefinition.id,
          {
            ...readOptions,
            skipScopesAbove: getSkipScopesAboveForKnownScope(agentDefinition.scope),
          }
        ).catch(() => undefined)
      )?.ui
    ).selectable;
  if (activeSelectable && effectiveToolPolicy !== undefined) {
    const descriptors = await discoverAgentDefinitions(agentDiscoveryRuntime, agentDiscoveryPath, {
      projectPluginsTrusted,
      runtimeFactory,
      sandboxEnv,
    }).catch(() => []);
    // Parallel, like sub-agent discovery: on SSH runtimes each read is a round trip.
    const policies = await Promise.all(
      descriptors.map(async (descriptor): Promise<SwitchableAgent | undefined> => {
        if (descriptor.id === agentDefinition.id) return undefined;
        try {
          const descriptorReadOptions = {
            ...readOptions,
            skipScopesAbove: getSkipScopesAboveForKnownScope(descriptor.scope),
          };
          const frontmatter = await resolveAgentFrontmatter(
            agentDiscoveryRuntime,
            agentDiscoveryPath,
            descriptor.id,
            descriptorReadOptions
          );
          // Same filter as the mode picker (listAgentDefinitions).
          if (
            !resolveAgentVisibility(frontmatter.ui).selectable ||
            isAgentEffectivelyDisabled({
              cfg,
              agentId: descriptor.id,
              resolvedFrontmatter: frontmatter,
            })
          ) {
            return undefined;
          }
          const definition = await readAgentDefinition(
            agentDiscoveryRuntime,
            agentDiscoveryPath,
            descriptor.id,
            descriptorReadOptions
          );
          const chain = await resolveAgentInheritanceChain({
            runtime: agentDiscoveryRuntime,
            workspacePath: agentDiscoveryPath,
            agentId: definition.id,
            agentDefinition: definition,
            workspaceId,
            ...readOptions,
          });
          const toolPolicy = composeForUnion(
            resolveToolPolicyForAgent({
              agents: chain,
              isSubagent: false,
              disableTaskToolsForDepth: shouldDisableTaskToolsForDepth,
            })
          );
          // An invalid tools.add/remove regex would otherwise throw in tool
          // assembly and abort every send, not just a switch to this agent.
          applyToolPolicyToNames([], toolPolicy);
          buildRequiredToolPatterns(toolPolicy);
          return { id: descriptor.id, toolPolicy, planLike: isPlanLikeInResolvedChain(chain) };
        } catch (error) {
          // An unreadable agent cannot be switched to either; its tools just stay out.
          workspaceLog.debug("Skipping agent for the stable tool set", {
            agentId: descriptor.id,
            error: getErrorMessage(error),
          });
          return undefined;
        }
      })
    );
    switchableAgents = [
      {
        id: agentDefinition.id,
        toolPolicy: composeForUnion(agentToolPolicy),
        planLike: agentIsPlanLike,
      },
      ...policies.filter((agent): agent is SwitchableAgent => agent !== undefined),
    ];
  } else if (effectiveToolPolicy !== undefined) {
    // Sub-agents and hidden agents: a union of their own policy only, so a caller policy
    // refuses calls instead of removing tools there too. With no caller policy the union
    // equals the active policy, and the tool block is the same as before.
    switchableAgents = [
      {
        id: agentDefinition.id,
        toolPolicy: composeForUnion(agentToolPolicy),
        planLike: agentIsPlanLike,
      },
    ];
  }

  return Ok({
    effectiveAgentId,
    agentToolPolicy,
    launchBound,
    agentDefinition,
    agentDiscoveryRuntime,
    agentDiscoveryPath,
    isSubagentWorkspace,
    agentInheritanceChain: agentsForInheritance,
    agentAiSettingsChain,
    agentIsPlanLike,
    effectiveMode,
    taskSettings,
    taskDepth,
    shouldDisableTaskToolsForDepth,
    effectiveToolPolicy,
    switchableAgents,
    projectPluginsTrusted,
  });
}
