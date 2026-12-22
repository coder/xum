import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import { KNOWN_AND_RETIRED_MODEL_IDS } from "@/common/constants/knownModels";
import { THINKING_LEVELS, type ThinkingLevel } from "@/common/types/thinking";
import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";

/**
 * The speeds an agent or a CLI caller can pick; AGENT_SPEED_SERVICE_TIERS maps them to the chat
 * speed (ServiceTier) values. No Ultrafast: at about 6x Standard, an agent (possibly steered by
 * repository content) must not pick it for children. The user can still set it in Settings or in
 * the child's chat.
 */
export const AGENT_SPEEDS = ["standard", "fast"] as const;
export type AgentSpeed = (typeof AGENT_SPEEDS)[number];

/**
 * Standard is "default", the value the chat stores when the user turns Fast off
 * (toggleServiceTier), so it also overrides a Fast default instead of inheriting it. Fast is
 * "priority": the model factory maps it to Anthropic `speed: "fast"` and the xAI and OpenAI
 * priority tiers where the model and route support them.
 */
export const AGENT_SPEED_SERVICE_TIERS: Record<AgentSpeed, ServiceTier> = {
  standard: "default",
  fast: "priority",
};

export interface ModelSelection {
  model: string;
  thinkingLevel?: ThinkingLevel;
  serviceTier?: ServiceTier;
}

// `<base>[-<thinking level>][-fast]`; the lazy base leaves both suffixes to the groups.
const EFFORT_SLUG_PATTERN = new RegExp(`^(.+?)(?:-(${THINKING_LEVELS.join("|")}))?(-fast)?$`);

/**
 * Map a `<model>-<effort>[-fast]` slug (pstack's form, e.g. `claude-opus-5-5-xhigh`,
 * `grok-4.7-xhigh-fast`) to a known model ID plus thinking level. The base must be a
 * Xum alias or a known provider model ID. `-fast` asks for Fast mode, which stays inert
 * on models and routes without it. Returns null when the slug does not map.
 */
export function mapEffortSlug(raw: string): ModelSelection | null {
  const match = EFFORT_SLUG_PATTERN.exec(raw.trim().toLowerCase());
  if (match == null) return null;
  const [, base, effortToken, fastSuffix] = match;
  const thinkingLevel = THINKING_LEVELS.find((level) => level === effortToken);
  const model =
    normalizeModelInput(base).model ??
    KNOWN_AND_RETIRED_MODEL_IDS.find((id) => id.endsWith(`:${base}`));
  if (model == null) return null;
  return {
    model,
    ...(thinkingLevel != null ? { thinkingLevel } : {}),
    ...(fastSuffix != null ? { serviceTier: AGENT_SPEED_SERVICE_TIERS.fast } : {}),
  };
}

/**
 * Resolve a model the user typed: an alias or `provider:model` as the UI does, else an effort
 * slug. A valid `provider:model` keeps its literal meaning even if it ends in a level.
 */
export function parseModelSelection(raw: string): ModelSelection | null {
  const { model } = normalizeModelInput(raw);
  return model != null ? { model } : mapEffortSlug(raw);
}
