export const EXPERIMENTS_WRITE_TIMEOUT_MS = 10_000;

/**
 * Experiments System
 *
 * Global feature flags for experimental features.
 * State is persisted by the backend ExperimentsService in `feature_flags.json`.
 */

export const EXPERIMENT_IDS = {
  CONFIGURABLE_BIND_URL: "configurable-bind-url",
  MULTI_PROJECT_WORKSPACES: "multi-project-workspaces",
  AGENT_BROWSER: "agent-browser",
  PORTABLE_DESKTOP: "portable-desktop",
  MEMORY: "memory",
  MEMORY_CONSOLIDATION: "memory-consolidation",
  CLAUDE_SKILLS_COMPAT: "claude-skills-compat",
  SKILL_DYNAMIC_CONTEXT: "skill-dynamic-context",
  ARTIFACTS: "artifacts",
  ARTIFACTS_AGENT_INTERFACE: "artifacts-agent-interface",
  ARTIFACTS_STATUS_PAGE_AGENT: "artifacts-status-page-agent",
  MCP_APPS: "mcp-apps",
  CONTINUOUS_COMPACTION: "continuous-compaction",
  TOKEN_BUDGET: "tokenBudget",
  AUTO_MODEL_ROUTING: "auto-model-routing",
  SESSION_TAPES: "sessionTapes",
  PERF_FLIGHT_RECORDER: "perfFlightRecorder",
  RELAXED_SESSION_DURABILITY: "relaxedSessionDurability",
  BASH_ONLY: "bash-only",
  WORK_BUDGET: "work-budget",
  VOICE_ASSISTANT: "voice-assistant",
} as const;

export type ExperimentId = (typeof EXPERIMENT_IDS)[keyof typeof EXPERIMENT_IDS];

/**
 * Former experiment IDs whose features are now always on or retired. CLI `-e`
 * parsing accepts them as no-ops so existing automation (for example terminal-bench)
 * keeps working instead of failing on an unknown experiment.
 */
export const PROMOTED_EXPERIMENT_IDS: ReadonlySet<string> = new Set([
  "advisor-tool", // Retired; accepted only for CLI compatibility.
  "agent-plugins",
  "dynamic-workflows",
  "memory-hot-set", // Retired; accepted only for CLI compatibility.
  "memory-intuition", // Retired; accepted only for CLI compatibility.
  "programmatic-tool-calling", // Retired; accepted only for CLI compatibility.
  "rlm-mode", // Retired; accepted only for CLI compatibility.
  "timeline",
  "tool-search",
  "workspace-heartbeats",
]);

export interface ExperimentDefinition {
  id: ExperimentId;
  name: string;
  description: string;
  /** Default state - false means disabled by default */
  enabledByDefault: boolean;
  /**
   * When set, the experiment is only toggleable on these platforms. On other platforms it
   * appears disabled with a message.
   */
  platformRestriction?: NodeJS.Platform[];
  /**
   * When false, experiment is hidden from Settings → Experiments.
   * Defaults to true. Use false for invisible A/B tests.
   */
  showInSettings?: boolean;
}

/**
 * Registry of all experiments.
 * Use Record<ExperimentId, ExperimentDefinition> to ensure exhaustive coverage.
 */
export const EXPERIMENTS: Record<ExperimentId, ExperimentDefinition> = {
  [EXPERIMENT_IDS.VOICE_ASSISTANT]: {
    id: EXPERIMENT_IDS.VOICE_ASSISTANT,
    name: "Voice assistant",
    description:
      "Listen to spoken replies in a chat. While listening, new assistant text goes to your configured OpenAI provider for AI-generated speech and may incur charges.",
    enabledByDefault: false,
  },
  [EXPERIMENT_IDS.TOKEN_BUDGET]: {
    id: EXPERIMENT_IDS.TOKEN_BUDGET,
    name: "Token-budget context windows",
    description:
      "Start fresh context windows instead of automatic summaries, with session_history for retrieval and a /memories/session/ checkpoint. Requires Agent Memory and session_history; continuous compaction takes precedence.",
    enabledByDefault: false,
    // Configured together with Continuous Compaction in Settings → General.
    showInSettings: false,
  },
  [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: {
    id: EXPERIMENT_IDS.CONTINUOUS_COMPACTION,
    name: "Continuous Compaction",
    description: "Compact older context between turns while preserving recent messages verbatim",
    enabledByDefault: false,
    showInSettings: false,
  },
  [EXPERIMENT_IDS.CONFIGURABLE_BIND_URL]: {
    id: EXPERIMENT_IDS.CONFIGURABLE_BIND_URL,
    name: "Expose API server on LAN/VPN",
    description:
      "Allow Xum to listen on a non-localhost address so other devices on your LAN/VPN can connect. Anyone on your network with the auth token can access your Xum API. HTTP only; use only on trusted networks (Tailscale recommended).",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.MULTI_PROJECT_WORKSPACES]: {
    id: EXPERIMENT_IDS.MULTI_PROJECT_WORKSPACES,
    name: "Multi-project workspaces",
    description: "Enable workspaces that can span multiple projects instead of a single project",
    enabledByDefault: false,
    // Keep this visible so users can opt into the still-default-off experiment from Settings.
    showInSettings: true,
  },
  [EXPERIMENT_IDS.AGENT_BROWSER]: {
    id: EXPERIMENT_IDS.AGENT_BROWSER,
    name: "Agent Browser",
    description: "Show the Browser tab in the right sidebar for live agent-browser viewing",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.PORTABLE_DESKTOP]: {
    id: EXPERIMENT_IDS.PORTABLE_DESKTOP,
    name: "Portable Desktop",
    description: "Enable virtual desktop sessions for GUI-based agent interactions",
    enabledByDefault: false,
    platformRestriction: ["linux"],
    showInSettings: true,
  },
  [EXPERIMENT_IDS.MEMORY]: {
    id: EXPERIMENT_IDS.MEMORY,
    name: "Agent Memory",
    description:
      "Enable the agent memory tool and memory index (global / project / workspace scopes, plus a session scope in token-budget mode)",
    enabledByDefault: false,
    showInSettings: true,
  },
  // Sub-experiment of Agent Memory (flat flag, gated on the parent at call
  // sites; Settings nests it under the Agent Memory toggle): background "dream"
  // consolidation passes that merge, prune, and promote memory files (issue #3534).
  [EXPERIMENT_IDS.MEMORY_CONSOLIDATION]: {
    id: EXPERIMENT_IDS.MEMORY_CONSOLIDATION,
    name: "Memory Consolidation",
    description:
      "Background dream agent that consolidates memory files after compaction, on idle, and at archive",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.CLAUDE_SKILLS_COMPAT]: {
    id: EXPERIMENT_IDS.CLAUDE_SKILLS_COMPAT,
    name: "Claude compatibility",
    description:
      "Also read skills from .claude/skills and ~/.claude/skills, plus global instructions from ~/.claude/CLAUDE.md (read-only, lowest precedence)",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.SKILL_DYNAMIC_CONTEXT]: {
    id: EXPERIMENT_IDS.SKILL_DYNAMIC_CONTEXT,
    name: "Skill dynamic context injection",
    description:
      "When you invoke a skill, whole-line !`command` directives in SKILL.md run in the workspace and are replaced with their output before the model sees the skill. Commands come from skill files, so only enable this if you trust the skills in your projects.",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.ARTIFACTS]: {
    id: EXPERIMENT_IDS.ARTIFACTS,
    name: "Artifacts",
    description:
      "Show files the agent writes to $XUM_SCRATCH_DIR/artifacts in an Artifacts tab, with previews for Markdown, JSON, CSV, images, diffs, Mermaid and sandboxed HTML/SVG. Works on every runtime with a scratch dir (devcontainers need a local Docker daemon).",
    enabledByDefault: false,
    showInSettings: true,
  },
  // Sub-experiment of Artifacts (flat flag, gated on the parent at call sites; Settings nests it
  // under the Artifacts toggle): the main pane shows the agent's status page by default.
  [EXPERIMENT_IDS.ARTIFACTS_AGENT_INTERFACE]: {
    id: EXPERIMENT_IDS.ARTIFACTS_AGENT_INTERFACE,
    name: "Agent interface view",
    description:
      "Show the agent's status page (status.html) instead of the chat transcript by default. Switch back to the chat at any time; the message box stays at the bottom.",
    enabledByDefault: false,
    showInSettings: true,
  },
  // Sub-experiment of Artifacts (flat flag, gated on Artifacts and Agent interface view at call
  // sites; Settings nests it under the Artifacts toggle): a host-run status page agent keeps
  // status.html current from the main agent's status_update calls.
  [EXPERIMENT_IDS.ARTIFACTS_STATUS_PAGE_AGENT]: {
    id: EXPERIMENT_IDS.ARTIFACTS_STATUS_PAGE_AGENT,
    name: "Status page agent",
    description:
      "A dedicated status page agent keeps status.html current with the model you pick under Settings > Agents > Status Page; the main agent only sends it short updates. Needs Agent interface view.",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.MCP_APPS]: {
    id: EXPERIMENT_IDS.MCP_APPS,
    name: "MCP Apps",
    description:
      "Show the interactive views (ui:// resources) that MCP server tools declare, each in its own right-sidebar tab, plus the server entry points in the menu bar and command palette. Views run sandboxed and cannot reach the network unless you approve their domains.",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.AUTO_MODEL_ROUTING]: {
    id: EXPERIMENT_IDS.AUTO_MODEL_ROUTING,
    name: "Auto model routing",
    description:
      "Add Auto entries to the composer model and thinking selectors. Prompts sent with Auto are classified by difficulty with your chosen AI SDK evaluation model and run on the model and thinking level mapped to the chosen tier",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.SESSION_TAPES]: {
    id: EXPERIMENT_IDS.SESSION_TAPES,
    name: "Session tapes",
    description:
      "Record each chat subscription as a JSONL tape under the Xum home (perf/tapes) for local performance replay. Tapes are not masked: they contain the full chat, tool data and metadata, so treat them as sensitive. They stay on the machine running the Xum backend this window is connected to (this machine for the desktop app) and are never uploaded or included in diagnostics. Do not share them. Applies to chats opened after you enable it.",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.PERF_FLIGHT_RECORDER]: {
    id: EXPERIMENT_IDS.PERF_FLIGHT_RECORDER,
    name: "Performance flight recorder",
    description:
      "Record event-loop delay, garbage collection, heap and long-frame samples in memory to help diagnose slowness. After a detected stall it also writes a short CPU profile of the activity that follows (not the stall itself) to perf/captures in the Xum home folder (~/.xum by default). Starting a profile pauses the backend for a moment (over a second on a busy machine). Samples and profiles stay on the machine running the Xum backend this window is connected to (this machine for the desktop app); nothing is sent to any other service",
    enabledByDefault: false,
    showInSettings: true,
  },
  [EXPERIMENT_IDS.RELAXED_SESSION_DURABILITY]: {
    id: EXPERIMENT_IDS.RELAXED_SESSION_DURABILITY,
    name: "Relaxed session durability",
    description:
      "Stop forcing chat history and other session files to disk (fsync) after each write, and leave flushing to the operating system. On a file system with slow fsync (ZFS, network or busy disks) this keeps the backend from pausing on every message you send. If the machine running the Xum backend crashes or loses power, the last few seconds of chat may be lost; quitting Xum normally loses nothing. Applies at once",
    enabledByDefault: false,
    showInSettings: true,
  },
  // Windows has no `xum tool` bridge: its bash needs PATH translation the shim does not do.
  [EXPERIMENT_IDS.BASH_ONLY]: {
    id: EXPERIMENT_IDS.BASH_ONLY,
    name: "Bash-only mode",
    description:
      "The model's tools are bash and attach_file, without the provider's web search; every other Xum tool and MCP server is a `xum tool` command it runs from bash. Applies to local and worktree workspaces with the agent sandbox off; other chats keep the full toolset. A Xum server not started as the desktop app or the `xum` command, such as the Docker image, keeps the full toolset in every chat. Plan agents cannot be picked in a bash-only chat.",
    enabledByDefault: false,
    platformRestriction: ["darwin", "linux"],
    showInSettings: true,
  },
  [EXPERIMENT_IDS.WORK_BUDGET]: {
    id: EXPERIMENT_IDS.WORK_BUDGET,
    name: "Work budget",
    description:
      "When you state a spending or time limit, such as 'spend about $5 and an hour on this', the agent records it with the set_budget tool and sees what is left on its tool results, so it can pace its work. Sub-agent spend counts too, but not workspaces that a bash-only agent starts with `xum run`. The budget only informs the agent: nothing stops when it is used up. An open chat gets it from its next context window.",
    enabledByDefault: false,
    showInSettings: true,
  },
};

function getPlatformDisplayName(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    case "win32":
      return "Windows";
    default:
      return platform;
  }
}

/**
 * Token budget hard-depends on Agent Memory: an agent keeps its rollover checkpoint in the
 * /memories/session/ scope, so without the memory tool a fresh window could not recover its state.
 */
export function isTokenBudgetActive(isEnabled: (id: ExperimentId) => boolean): boolean {
  return isEnabled(EXPERIMENT_IDS.TOKEN_BUDGET) && isEnabled(EXPERIMENT_IDS.MEMORY);
}

export function enabledExperimentSet(
  isEnabled: (id: ExperimentId) => boolean
): ReadonlySet<ExperimentId> {
  return new Set(Object.values(EXPERIMENT_IDS).filter((id) => isEnabled(id)));
}

/**
 * How a Settings toggle reaches a chat that is already open. An open chat keeps the experiment
 * set its context window started with, so the system prompt and tools stay the same and Anthropic
 * keeps the window's replayed thinking blocks. A "revocable" experiment grants the agent access
 * (notes, code execution, a browser or desktop, other agents, other models, more files), so
 * turning it off must take effect on the next turn, which accepts a changed prefix. Turning one on
 * waits for the next window. A "live" experiment is a mode the user switches to change the tools
 * on purpose, and the agent picker reads its live flag, so both directions apply on the next turn.
 */
export const EXPERIMENT_WINDOW_POLICY: Record<ExperimentId, "frozen" | "revocable" | "live"> = {
  [EXPERIMENT_IDS.CONFIGURABLE_BIND_URL]: "frozen",
  [EXPERIMENT_IDS.MULTI_PROJECT_WORKSPACES]: "revocable",
  [EXPERIMENT_IDS.AGENT_BROWSER]: "revocable",
  [EXPERIMENT_IDS.PORTABLE_DESKTOP]: "revocable",
  [EXPERIMENT_IDS.MEMORY]: "revocable",
  [EXPERIMENT_IDS.MEMORY_CONSOLIDATION]: "revocable",
  [EXPERIMENT_IDS.CLAUDE_SKILLS_COMPAT]: "revocable",
  [EXPERIMENT_IDS.SKILL_DYNAMIC_CONTEXT]: "revocable",
  [EXPERIMENT_IDS.ARTIFACTS]: "revocable",
  [EXPERIMENT_IDS.ARTIFACTS_AGENT_INTERFACE]: "revocable",
  [EXPERIMENT_IDS.ARTIFACTS_STATUS_PAGE_AGENT]: "revocable",
  [EXPERIMENT_IDS.MCP_APPS]: "revocable",
  [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: "frozen",
  [EXPERIMENT_IDS.TOKEN_BUDGET]: "frozen",
  [EXPERIMENT_IDS.AUTO_MODEL_ROUTING]: "revocable",
  [EXPERIMENT_IDS.VOICE_ASSISTANT]: "live",
  [EXPERIMENT_IDS.SESSION_TAPES]: "frozen",
  [EXPERIMENT_IDS.PERF_FLIGHT_RECORDER]: "frozen",
  [EXPERIMENT_IDS.RELAXED_SESSION_DURABILITY]: "live",
  [EXPERIMENT_IDS.BASH_ONLY]: "live",
  [EXPERIMENT_IDS.WORK_BUDGET]: "frozen",
};

/** A chat's experiments: its window's set, with EXPERIMENT_WINDOW_POLICY applied to the live flags. */
export function effectiveWindowExperiments(
  windowSet: ReadonlySet<ExperimentId>,
  isLiveEnabled: (id: ExperimentId) => boolean
): ReadonlySet<ExperimentId> {
  const enabled: Record<"frozen" | "revocable" | "live", (id: ExperimentId) => boolean> = {
    frozen: (id) => windowSet.has(id),
    revocable: (id) => windowSet.has(id) && isLiveEnabled(id),
    live: (id) => isLiveEnabled(id),
  };
  return enabledExperimentSet((id) => enabled[EXPERIMENT_WINDOW_POLICY[id]](id));
}

export function isExperimentSupportedOnPlatform(
  experiment: ExperimentDefinition | ExperimentId,
  platform: NodeJS.Platform | null | undefined
): boolean {
  const definition = typeof experiment === "string" ? EXPERIMENTS[experiment] : experiment;

  if (!definition.platformRestriction?.length || platform == null) {
    return true;
  }

  return definition.platformRestriction.includes(platform);
}

export function getExperimentPlatformRestrictionLabel(
  experiment: ExperimentDefinition | ExperimentId
): string | null {
  const definition = typeof experiment === "string" ? EXPERIMENTS[experiment] : experiment;
  const platforms = definition.platformRestriction;

  if (!platforms?.length) {
    return null;
  }

  const platformLabels = platforms.map(getPlatformDisplayName);
  if (platformLabels.length === 1) {
    return `Only available on ${platformLabels[0]}`;
  }

  if (platformLabels.length === 2) {
    return `Only available on ${platformLabels[0]} and ${platformLabels[1]}`;
  }

  const lastPlatform = platformLabels[platformLabels.length - 1];
  return `Only available on ${platformLabels.slice(0, -1).join(", ")}, and ${lastPlatform}`;
}

/**
 * Get all experiment definitions as an array for iteration.
 */
export function getExperimentList(): ExperimentDefinition[] {
  return Object.values(EXPERIMENTS);
}
