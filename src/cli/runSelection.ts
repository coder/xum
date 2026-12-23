import type { ServiceTier } from "@/common/config/schemas/providersConfig";
import {
  DEFAULT_THINKING_LEVEL,
  parseThinkingInput,
  type ParsedThinkingInput,
  type ThinkingLevel,
} from "@/common/types/thinking";
import { AGENT_SPEED_SERVICE_TIERS, parseModelSelection } from "@/common/utils/ai/modelEffortSlug";
import { resolveThinkingInput } from "@/common/utils/thinking/policy";
import { THINKING_LABELS_LIST, type RunOptions } from "./runCommand";

function parseThinkingLevel(value: string | undefined): ParsedThinkingInput {
  if (!value) return DEFAULT_THINKING_LEVEL; // Default for xum run

  // Accepts named levels (off, low, med, high, max, xhigh) and numeric (0–N)
  const level = parseThinkingInput(value);
  if (level != null) {
    return level;
  }
  throw new Error(`Invalid thinking level "${value}". Expected: ${THINKING_LABELS_LIST}, or 0–N`);
}

/**
 * A standalone run's model, thinking and speed. Shared parsing (alias resolution + gateway
 * migration + format validation + effort slugs) makes an unrecognized -m value fail up front
 * instead of inside the stream. Explicit --thinking and --speed win over the slug's parts.
 */
export function resolveRunSelection(
  opts: Pick<RunOptions, "model" | "thinking" | "speed" | "serviceTier">
): { model: string; thinkingLevel: ThinkingLevel; serviceTier?: ServiceTier } {
  const selection = parseModelSelection(opts.model);
  if (selection == null) {
    throw new Error(
      `Invalid model "${opts.model}". Expected "provider:model-id", a known alias, or "<model>-<effort>[-fast]"`
    );
  }
  // The chat speed overrides providerOptions (getSendProviderOptions), so accepting both
  // would silently drop --service-tier.
  const serviceTier =
    opts.speed != null ? AGENT_SPEED_SERVICE_TIERS[opts.speed] : selection.serviceTier;
  if (serviceTier != null && opts.serviceTier != null) {
    throw new Error("Specify either --speed (or a -fast model) or --service-tier.");
  }
  // Numeric thinking indices map to the model's allowed levels (0 = lowest).
  const thinkingLevel = resolveThinkingInput(
    parseThinkingLevel(opts.thinking ?? selection.thinkingLevel),
    selection.model
  );
  return { model: selection.model, thinkingLevel, serviceTier };
}
