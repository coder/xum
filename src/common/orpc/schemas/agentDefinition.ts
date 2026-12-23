import { z } from "zod";
import { AgentIdSchema } from "@/common/schemas/ids";
import { ThinkingLevelSchema } from "../../types/thinking";
import { CacheTtlSchema } from "../../config/schemas/providersConfig";

export const AgentDefinitionScopeSchema = z.enum(["built-in", "project", "global"]);

export { AgentIdSchema } from "@/common/schemas/ids";

const AgentDefinitionUiSchema = z
  .object({
    // Opt out of the agent picker. Hidden agents can still run as subagents
    // (set `subagent.runnable: true`).
    hidden: z.boolean().optional(),

    // UI color (CSS color value). Inherited from base agent if not specified.
    color: z.string().min(1).optional(),
  })
  .strip();

const AgentDefinitionSubagentSchema = z
  .object({
    runnable: z.boolean().optional(),
    // Workflow-owned child tasks may opt into subagent execution without being generally runnable.
    workflow_runnable: z.boolean().optional(),
    // Instructions appended when this agent runs as a subagent (child workspace)
    append_prompt: z.string().min(1).optional(),
    // When true, do not run the project's .xum/init hook for this sub-agent.
    // NOTE: This skips only the hook execution, not runtime provisioning (e.g. SSH sync, Docker setup).
    skip_init_hook: z.boolean().optional(),
    // A hint in the task tool's agent list, not enforced: the parent still picks run_in_background.
    background_hint: z.boolean().optional(),
  })
  .strip();

const AgentDefinitionAiDefaultsSchema = z
  .object({
    // Model identifier: full string (e.g. "anthropic:claude-sonnet-4-5") or abbreviation (e.g. "sonnet")
    model: z.string().min(1).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    // Anthropic prompt-cache TTL; Settings > Agents overrides it, and it overrides the global TTL.
    cacheTtl: CacheTtlSchema.optional(),
    // Resolve these AI settings through this agent's chain instead of `base`'s (tools keep `base`).
    settingsBase: AgentIdSchema.optional(),
  })
  .strip();

const AgentDefinitionPromptSchema = z
  .object({
    // When true, append this agent's body to the base agent's body (default: false = replace)
    append: z.boolean().optional(),
  })
  .strip();

// Tool configuration:
// - add/remove are regex patterns
// - require is a concrete tool name (single-tool require semantics)
// Layers are processed in order during inheritance (base first, then child).
const AgentDefinitionToolsSchema = z
  .object({
    // Patterns to add (enable). Processed before remove and require.
    add: z.array(z.string().min(1)).optional(),
    // Patterns to remove (disable). Processed after add.
    remove: z.array(z.string().min(1)).optional(),
    // Tool names to require (last entry wins). Processed after add/remove so agents
    // can force a single concrete tool for this turn.
    require: z.array(z.string().min(1)).optional(),
  })
  .strip();

/** UTF-16 units: what Zod's `.max()` counts. */
export const MAX_AGENT_DESCRIPTION_LENGTH = 1024;

export const AgentDefinitionFrontmatterSchema = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().min(1).max(MAX_AGENT_DESCRIPTION_LENGTH).optional(),

    // Inheritance: reference a built-in or custom agent ID
    base: AgentIdSchema.optional(),

    // When true, this agent is hidden from discovery — useful for shipping an
    // opt-in agent or for disabling a built-in by creating a same-name override.
    disabled: z.boolean().optional(),

    // UI metadata (color, visibility, etc.)
    ui: AgentDefinitionUiSchema.optional(),

    // Prompt behavior configuration
    prompt: AgentDefinitionPromptSchema.optional(),

    subagent: AgentDefinitionSubagentSchema.optional(),

    ai: AgentDefinitionAiDefaultsSchema.optional(),

    // Tool configuration: add/remove/require patterns (regex).
    // If omitted and no base, no tools are available.
    tools: AgentDefinitionToolsSchema.optional(),
  })
  .strip();

export const AgentDefinitionDescriptorSchema = z
  .object({
    id: AgentIdSchema,
    scope: AgentDefinitionScopeSchema,
    name: z.string().min(1).max(128),
    description: z.string().min(1).max(MAX_AGENT_DESCRIPTION_LENGTH).optional(),
    uiSelectable: z.boolean(),
    uiColor: z.string().min(1).optional(),
    subagentRunnable: z.boolean(),
    backgroundHint: z.boolean().optional(),
    // Base agent ID for inheritance (e.g., "exec", "plan", or custom agent)
    base: AgentIdSchema.optional(),
    // The applied ai.settingsBase; absent when unset or ignored, so AI-settings walks follow `base`.
    aiSettingsBase: AgentIdSchema.optional(),
    aiDefaults: AgentDefinitionAiDefaultsSchema.optional(),
    // The `ai` layers a run of this agent resolves (collectDefinitionLayers): its own, with
    // same-ID hops merged, which the per-agent AI resolvers rank above base agents' Settings,
    // then each different-ID base's, child to root. The bases' descriptors cannot stand in: a
    // same-ID hop hides its base's base, and a global agent's base skips project agents.
    // Absent when aiDefaults is unmerged (the definition did not resolve).
    aiLayers: z
      .object({
        targetDefinitionAiDefaults: AgentDefinitionAiDefaultsSchema.optional(),
        ancestors: z.array(
          z.object({
            agentId: AgentIdSchema,
            definitionAiDefaults: AgentDefinitionAiDefaultsSchema.optional(),
          })
        ),
      })
      .optional(),
    // Tool configuration (for UI display / inheritance computation)
    tools: AgentDefinitionToolsSchema.optional(),
    // Agent Plugins: contributing plugin name (absent for non-plugin agents)
    pluginName: z.string().min(1).optional(),
    // Set on a plugin agent that this workspace cannot run (its plugin folder is unreachable
    // here): why, and the agent file. The `task` tool list leaves it out and the composition
    // inspector reports it as a diagnostic.
    unavailableReason: z.string().min(1).optional(),
    unavailablePath: z.string().min(1).optional(),
    // Set in a root chat of a bash-only workspace on an agent it cannot run (a plan-like agent,
    // or one whose own policy disables bash): why. The picker shows the agent disabled.
    bashOnlyRefusal: z.string().min(1).optional(),
  })
  .strict();

export const AgentDefinitionPackageSchema = z
  .object({
    id: AgentIdSchema,
    scope: AgentDefinitionScopeSchema,
    frontmatter: AgentDefinitionFrontmatterSchema,
    body: z.string(),
    /**
     * Exact source identity of the winning candidate: "built-in" for embedded
     * definitions, otherwise the discovery root the file was read from (per-plugin
     * agents dirs are unique per plugin). Scope alone is not a provenance
     * identifier — project files and project plugins both report "project" — so
     * strict explicit-agent sends pin this to detect a different definition
     * taking over the same id between launch validation and streaming.
     */
    source: z.string().optional(),
  })
  .strict();
