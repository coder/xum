/**
 * Shared contract for the unified agent AI-settings resolver.
 *
 * One field-wise precedence order (implemented in
 * src/common/utils/ai/resolveAgentAiSettings.ts) covers every execution
 * surface: interactive turns, delegated tasks, goals, heartbeats, compaction,
 * startup recovery, ACP, and CLI. Adapters gather these inputs from their
 * environment; the pure resolver only chooses values.
 */

import { ServiceTierSchema, type ServiceTier } from "@/common/config/schemas/providersConfig";
import type { AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import assert from "@/common/utils/assert";
import type { AgentAiDefaults } from "./agentAiDefaults";
import {
  coerceOpenAIReasoningMode,
  coerceThinkingLevel,
  type OpenAIReasoningMode,
  type ParsedThinkingInput,
  type ThinkingLevel,
} from "./thinking";

/**
 * Which configured profile applies: "subagent" (delegated task runs) reads an
 * agent's sparse `subagent` override profile before its base fields;
 * "interactive" ignores the delegated profile entirely.
 */
export type AgentAiProfile = "interactive" | "subagent";

/** One candidate layer's field values, already gathered by an adapter. */
export interface AgentAiSettingsLayerValues {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  reasoningMode?: OpenAIReasoningMode;
  serviceTier?: ServiceTier;
  /** Only config and definition layers carry it (see resolveAgentCacheTtl). */
  cacheTtl?: AnthropicCacheTtl;
}

/** Agent-definition frontmatter `ai` block defaults. */
export interface AgentAiDefinitionDefaults {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  cacheTtl?: AnthropicCacheTtl;
}

/**
 * Maps a persisted target-workspace AI-settings bucket into a tier-2 layer.
 * Buckets always carry model + thinkingLevel, and an absent reasoningMode
 * means "standard" (see WorkspaceAISettingsSchema), so an existing bucket owns
 * the reasoning choice outright: lower tiers must not re-inject a configured
 * pro default over a workspace deliberately running standard. Calling-chat Exec
 * inheritance also preserves this choice. Generic fallback (tier 7) layers must
 * not use this mapping; there, absent reasoning falls through to the next layer.
 */
export function targetWorkspaceBucketToLayer(bucket: {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  reasoningMode?: OpenAIReasoningMode;
  serviceTier?: ServiceTier;
}): AgentAiSettingsLayerValues {
  return {
    model: bucket.model,
    thinkingLevel: bucket.thinkingLevel,
    reasoningMode: coerceOpenAIReasoningMode(bucket.reasoningMode) ?? "standard",
    ...(bucket.serviceTier != null ? { serviceTier: bucket.serviceTier } : {}),
  };
}

/**
 * Agent-task AI fields pinned by explicit `task` arguments or by deliberate user
 * picks sent from the task's chat (persisted as `taskAiPins`). Unpinned fields
 * re-resolve from current defaults when an ancestor reawakens the task.
 */
export interface TaskAiPins {
  model?: string;
  thinkingLevel?: ThinkingLevel;
  reasoningMode?: OpenAIReasoningMode;
  serviceTier?: ServiceTier;
}

/** Per-field flags marking which AI fields a user deliberately picked before a send. */
export interface AiSelectionIntent {
  model?: true;
  thinkingLevel?: true;
  reasoningMode?: true;
  serviceTier?: true;
}

/**
 * Maps persisted `taskAiPins` into a tier-2 layer. Config entries are not
 * schema-parsed on load, so each field is coerced and malformed fields are
 * dropped. Unlike targetWorkspaceBucketToLayer, an omitted reasoning mode stays
 * undefined: it is unpinned, not "standard".
 */
export function taskAiPinsToLayer(raw: unknown): AgentAiSettingsLayerValues {
  if (raw == null || typeof raw !== "object") return {};
  const record = raw as Record<string, unknown>;
  const model =
    typeof record.model === "string" && record.model.trim().length > 0
      ? record.model.trim()
      : undefined;
  const serviceTier = ServiceTierSchema.safeParse(record.serviceTier).data;
  const layer: AgentAiSettingsLayerValues = {
    ...(serviceTier != null ? { serviceTier } : {}),
    ...(model != null ? { model } : {}),
    ...(coerceThinkingLevel(record.thinkingLevel) != null
      ? { thinkingLevel: coerceThinkingLevel(record.thinkingLevel) }
      : {}),
    ...(coerceOpenAIReasoningMode(record.reasoningMode) != null
      ? { reasoningMode: coerceOpenAIReasoningMode(record.reasoningMode) }
      : {}),
  };
  assert(
    Object.values(layer).every((value) => value !== undefined),
    "taskAiPinsToLayer: layer must not carry undefined fields"
  );
  return layer;
}

/**
 * Pins each intended field to the value that was actually sent. A deliberate
 * same-value pick still pins. Idempotent: returns the same reference when
 * nothing changes, so callers can detect "no write needed" by identity.
 */
export function applyAiSelectionIntentToPins(
  pins: TaskAiPins,
  intent: AiSelectionIntent,
  sent: {
    model: string;
    thinkingLevel: ThinkingLevel;
    reasoningMode?: OpenAIReasoningMode;
    serviceTier?: ServiceTier;
  }
): TaskAiPins {
  assert(pins != null && typeof pins === "object", "applyAiSelectionIntentToPins: pins required");
  assert(sent.model.trim().length > 0, "applyAiSelectionIntentToPins: sent model required");
  const next: TaskAiPins = { ...pins };
  if (intent.model === true) next.model = sent.model;
  if (intent.thinkingLevel === true) next.thinkingLevel = sent.thinkingLevel;
  // A saved bucket's absent reasoning mode means standard, so pin that choice explicitly.
  if (intent.reasoningMode === true) next.reasoningMode = sent.reasoningMode ?? "standard";
  if (intent.serviceTier === true && sent.serviceTier != null) next.serviceTier = sent.serviceTier;
  const changed =
    next.serviceTier !== pins.serviceTier ||
    next.model !== pins.model ||
    next.thinkingLevel !== pins.thinkingLevel ||
    next.reasoningMode !== pins.reasoningMode;
  return changed ? next : pins;
}

export type AiSettingTier =
  | "explicit"
  | "workspace"
  | "config-subagent"
  | "parent-workspace-exec"
  | "config"
  | "definition"
  | "parent-runtime"
  | "fallback"
  | "default";

/** Tiers that carry the calling chat's own choice (or a stale copy) rather than one for sub-agents. */
const PARENT_CHOICE_AI_TIERS: ReadonlySet<AiSettingTier> = new Set([
  "parent-workspace-exec",
  "parent-runtime",
  "fallback",
]);

/**
 * A delegated run's speed, at creation and on every reawakening. Ultrafast (about 6x Standard)
 * reaches a sub-agent only when the user chose it for sub-agents (Settings), in the sub-agent's
 * own chat (a pin), or a caller passed it explicitly (never the task tool, whose schema refuses
 * it). A calling chat's own Ultrafast runs its sub-agents at Standard, so a prompt-injected
 * `task` or `task_send_message` call cannot multiply that cost across many children.
 */
export function delegatedServiceTier(resolved: ResolvedAgentAiSettings): ServiceTier | undefined {
  const source = resolved.sources.serviceTier?.tier;
  return resolved.selected.serviceTier === "ultrafast" &&
    source != null &&
    PARENT_CHOICE_AI_TIERS.has(source)
    ? "default"
    : resolved.selected.serviceTier;
}

export interface AiSettingSource {
  tier: AiSettingTier;
  /** For config/definition tiers: the agent whose entry supplied the value. */
  agentId?: string;
}

/**
 * One declared ancestor from the target agent's `base` chain. Adapters pass
 * declared ancestors only; the resolver itself appends the implicit fallback
 * base (plan -> plan, otherwise exec) as a reasoningMode-only layer.
 */
export interface AgentAiAncestorLayer {
  agentId: string;
  definitionAiDefaults?: AgentAiDefinitionDefaults;
}

export interface ResolveAgentAiSettingsInput {
  targetAgentId: string;
  profile: AgentAiProfile;
  /** Tier 1: explicit invocation overrides (tool args, CLI flags, slash commands). */
  explicit?: {
    model?: string;
    thinkingLevel?: ParsedThinkingInput;
    reasoningMode?: OpenAIReasoningMode;
    serviceTier?: ServiceTier;
  };
  /** Tier 2: the target workspace's per-agent bucket (existing target workspaces only). */
  targetWorkspaceSettings?: AgentAiSettingsLayerValues;
  /**
   * Calling-workspace Exec context for Exec sub-agents only: below explicit
   * sub-agent defaults, above global Exec defaults. Not an invocation override
   * or the active parent runtime model (which may be Plan).
   */
  parentWorkspaceExecSettings?: AgentAiSettingsLayerValues;
  /** Tiers 3 and 5: canonical configured defaults map. */
  agentAiDefaults?: AgentAiDefaults;
  /** Tier 4: the target agent's definition frontmatter `ai` block. */
  targetDefinitionAiDefaults?: AgentAiDefinitionDefaults;
  /** Tier 5: declared ancestors ordered child to root, excluding the target itself. */
  ancestors?: readonly AgentAiAncestorLayer[];
  /** Tier 6: ephemeral parent runtime settings for a newly spawned task or continuation. */
  parentRuntime?: AgentAiSettingsLayerValues;
  /** Tier 7: root workspace or activity fallbacks, highest priority first. */
  fallbacks?: readonly AgentAiSettingsLayerValues[];
  /** Tier 8: system fallback model; DEFAULT_MODEL when omitted. */
  defaultModel?: string;
  providersConfig?: ProvidersConfigMap | null;
  /** Per-model minimum thinking floors (config.minThinkingLevelByModel). */
  minThinkingLevelByModel?: Record<string, ThinkingLevel>;
  /**
   * Route-aware pro-mode availability computed by the adapter. When omitted the
   * resolver falls back to providersConfig-based capability gating.
   */
  proModeAvailable?: boolean;
}

export interface ResolvedAgentAiSettings {
  /** The user's or inherited preference; what persistence stores. */
  selected: {
    model: string;
    thinkingLevel: ThinkingLevel;
    reasoningMode?: OpenAIReasoningMode;
    serviceTier?: ServiceTier;
  };
  /** Provider-safe values after normalization, clamping, and capability gating. */
  effective: {
    model: string;
    thinkingLevel: ThinkingLevel;
    reasoningMode?: OpenAIReasoningMode;
    serviceTier?: ServiceTier;
  };
  sources: {
    model: AiSettingSource;
    thinkingLevel: AiSettingSource;
    reasoningMode?: AiSettingSource;
    serviceTier?: AiSettingSource;
  };
  /** Skipped-candidate notes for adapters to log; never logged here. */
  diagnostics: string[];
}
