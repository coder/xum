/**
 * Thinking/Reasoning level types and mappings for AI models
 *
 * This module provides a unified interface for controlling reasoning across
 * different AI providers (Anthropic, OpenAI, etc.)
 */

import { z } from "zod";

/** Match the versioned Wonder family without treating similarly named custom models as Wonder. */
export function isMuseWonderModel(modelString: string): boolean {
  return /^muse-wonder-\d+(?:\.\d+)*$/.test(stripModelProviderPrefixes(modelString));
}

export const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const ThinkingLevelSchema = z.enum(THINKING_LEVELS);

/**
 * User-facing display labels for thinking levels.
 * Used in CLI help text and UI display.
 */
export const THINKING_DISPLAY_LABELS: Record<ThinkingLevel, string> = {
  off: "OFF",
  low: "LOW",
  medium: "MED",
  high: "HIGH",
  xhigh: "MAX",
  max: "MAX",
};

/** OpenAI ids: `openai:` or a gateway's `openai/` model. */
function isOpenAIModelString(modelString: string): boolean {
  const normalized = modelString.trim().toLowerCase();
  return (
    normalized.startsWith("openai:") ||
    normalized.replace(/^[a-z0-9_-]+:\s*/, "").startsWith("openai/")
  );
}

/**
 * Display label for thinking levels, with provider-aware xhigh labeling.
 *
 * Models with a native "xhigh" effort level (OpenAI, Anthropic Opus 4.7+,
 * Anthropic Sonnet 5+) show "XHIGH" for the xhigh ThinkingLevel. OpenAI models
 * without native max send max as xhigh too, so both read "XHIGH". On
 * Opus/Sonnet 4.6 (where xhigh maps to max effort), it shows "MAX".
 * Medium always displays as "MED".
 */
export function getThinkingDisplayLabel(level: ThinkingLevel, modelString?: string): string {
  if ((level === "xhigh" || level === "max") && modelString) {
    // Native-max models (the GPT-6 tiers and the GPT-5.6 family) have "max" as a
    // distinct effort above xhigh. Match them by name like the thinking policy does,
    // whatever the prefix (bare mappedToModel targets, azure:, github-copilot:).
    if (openaiSupportsNativeMaxEffort(modelString)) return level === "max" ? "MAX" : "XHIGH";
    // Other OpenAI models send both xhigh and max as the "xhigh" effort.
    if (isOpenAIModelString(modelString)) return "XHIGH";

    // These models expose native xhigh, distinct from max where max is supported.
    if (
      level === "xhigh" &&
      [
        anthropicSupportsNativeXhigh,
        grokSupportsNativeXhigh,
        isMuseWonderModel,
        geminiSupportsXhigh,
      ].some((supportsNativeXhigh) => supportsNativeXhigh(modelString))
    )
      return "XHIGH";
  }
  return THINKING_DISPLAY_LABELS[level];
}

/**
 * UI option label for thinking levels.
 *
 * Settings dropdowns use lowercase labels for most levels, but xhigh/max should
 * remain provider-aware to match the model's terminology.
 */
export function getThinkingOptionLabel(level: ThinkingLevel, modelString?: string): string {
  if (level !== "xhigh" && level !== "max") {
    return level;
  }

  return getThinkingDisplayLabel(level, modelString) === "XHIGH" ? "xhigh" : "max";
}

/**
 * Reverse mapping from display labels/aliases to internal ThinkingLevel values.
 * Accepts both canonical names and shorthand aliases (e.g., "med" → "medium").
 */
const DISPLAY_LABEL_TO_LEVEL: Record<string, ThinkingLevel> = {
  off: "off",
  low: "low",
  med: "medium",
  high: "high",
  max: "max",
  xhigh: "xhigh",
  medium: "medium",
};

/**
 * Result of parsing a thinking level input. Named levels resolve to a
 * ThinkingLevel string immediately; numeric indices are deferred and
 * resolved against the target model's thinking policy at send time
 * (since different models have different allowed level sets).
 */
export type ParsedThinkingInput = ThinkingLevel | number;

/**
 * Maximum numeric thinking index (inclusive). Indices 0–N map to
 * the model's allowed levels sorted from lowest to highest.
 * Kept generous — out-of-range indices are clamped to the model's max.
 */
export const MAX_THINKING_INDEX = 9;

/**
 * Parse a thinking level from user input — accepts both named levels
 * ("off", "low", "med", "medium", "high", "max", "xhigh") and numeric
 * indices (0–N). Named levels resolve immediately; numeric indices are
 * returned as numbers for model-aware resolution later via
 * `resolveThinkingInput()` in policy.ts.
 *
 * Used by both `mux run --thinking` and `/model+level` oneshot.
 */
export function parseThinkingInput(value: string): ParsedThinkingInput | undefined {
  const normalized = value.trim().toLowerCase();

  // Named level first (e.g., "off", "low", "med", "high", "max", "xhigh")
  const named = DISPLAY_LABEL_TO_LEVEL[normalized];
  if (named) return named;

  // Numeric index — resolved later against the model's thinking policy
  // (e.g., 0 = lowest allowed level, which is "low" for gpt-6-astra)
  const num = parseInt(normalized, 10);
  if (!Number.isNaN(num) && String(num) === normalized && num >= 0 && num <= MAX_THINKING_INDEX) {
    return num;
  }

  return undefined;
}

/**
 * Active thinking levels (excludes "off")
 * Used for storing/restoring the last-used thinking level per model
 */
export type ThinkingLevelOn = Exclude<ThinkingLevel, "off">;

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);
}

/**
 * Synonym aliases for CLI/UI input: "med" → "medium".
 * "xhigh" and "max" are both first-class ThinkingLevel values (not synonyms).
 */
export const THINKING_LEVEL_SYNONYMS: Readonly<Record<string, ThinkingLevel>> = {
  med: "medium",
};

export function coerceThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (typeof value !== "string") return undefined;
  const synonym = THINKING_LEVEL_SYNONYMS[value];
  if (synonym) return synonym;
  return isThinkingLevel(value) ? value : undefined;
}

/**
 * Anthropic thinking token budget mapping
 *
 * These heuristics balance thinking depth with response time and cost.
 * Used for models that support extended thinking with budgetTokens
 * (e.g., Sonnet 4.5, Haiku 4.5, Opus 4.1, etc.)
 *
 * - off: No extended thinking
 * - low: Quick thinking for straightforward tasks (4K tokens)
 * - medium: Standard thinking for moderate complexity (10K tokens)
 * - high: Deep thinking for complex problems (20K tokens)
 */
export const ANTHROPIC_THINKING_BUDGETS: Record<ThinkingLevel, number> = {
  off: 0,
  low: 4000,
  medium: 10000,
  high: 20000,
  xhigh: 20000, // Same as high - budget ceiling; effort: "max" controls depth
  max: 20000,
};

/**
 * Anthropic effort type - matches SDK's AnthropicProviderOptions["effort"].
 */
export type AnthropicEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Anthropic effort parameter mapping (Opus 4.5+)
 *
 * The effort parameter controls how much computational work the model applies.
 * - Opus 4.5 supports: low, medium, high (policy clamps xhigh → high)
 * - Opus 4.6 supports: low, medium, high, max (xhigh maps to "max" effort)
 * - Opus 4.7+, Sonnet 5+ and Haiku 5+ support: low, medium, high, xhigh, max (native xhigh)
 *
 * The table keeps `xhigh: "max"` as the non-native fallback; `getAnthropicEffort`
 * upgrades it to the native "xhigh" wire value on models that support it.
 *
 * SDK coupling note: explicit `providerOptions.anthropic.effort` values flow
 * verbatim into `output_config.effort` as of @ai-sdk/anthropic 4.0.11 (its Zod
 * schema accepts "xhigh"; its `supportsXhighEffort` model gating applies only to
 * the SDK's top-level `reasoning` CallOption mapping, which Xum does not use).
 * Re-verify this pass-through on major SDK upgrades.
 */
const ANTHROPIC_EFFORT: Record<ThinkingLevel, AnthropicEffortLevel> = {
  off: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "max", // Non-native fallback; native-xhigh models get "xhigh" via getAnthropicEffort
  max: "max",
};

/**
 * Model-aware Anthropic effort resolution: `xhigh` maps to the native "xhigh"
 * wire value only on models that support it (Opus 4.7+, Sonnet 5+, Mythos);
 * everywhere else it falls back to "max" per the table above.
 */
export function getAnthropicEffort(
  level: ThinkingLevel,
  capabilityModel: string
): AnthropicEffortLevel {
  if (level === "xhigh" && anthropicSupportsNativeXhigh(capabilityModel)) {
    return "xhigh";
  }
  return ANTHROPIC_EFFORT[level];
}

/**
 * Normalize a model string to its bare model id for capability matching:
 * trims, lowercases, and strips both a `provider:` prefix (e.g. `anthropic:`)
 * and a `namespace/` segment (e.g. gateway-wrapped `openai/gpt-5.5-pro`).
 *
 * Kept in one place so capability predicates that key off the bare id
 * (see `anthropicSupportsNativeXhigh` and the thinking policy resolver) stay
 * consistent about how provider prefixes and gateway namespaces are removed.
 */
export function stripModelProviderPrefixes(modelString: string): string {
  return modelString
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+:\s*/, "")
    .replace(/^[a-z0-9_-]+\//, "");
}

/**
 * Whether the given Anthropic model supports the native "xhigh" API effort level
 * (distinct from "max").
 *
 * Matches:
 * - `claude-opus-4-7`, `claude-opus-4-8`, ... `claude-opus-4-99`, and any Opus 5+. A dated
 *   Opus 4 snapshot (`claude-opus-4-20250514`) is Opus 4, not Opus 4.20.
 * - `claude-sonnet-5` and any future Sonnet 5+ (Sonnet 5 introduced native xhigh effort for
 *   the Sonnet tier; Sonnet 4.6 and earlier did not).
 * - Mythos-class models (`claude-fable-*`, `claude-mythos-*`), the tier above Opus, except
 *   Claude Mythos Preview: the effort docs list `max` for it and not `xhigh`.
 * - `claude-haiku-5-5` and any future Haiku 5+ (Haiku 5.5 supports all five effort levels
 *   with adaptive thinking only; Haiku 4.5 uses `budget_tokens` and has no effort).
 * See https://platform.claude.com/docs/en/build-with-claude/effort
 */
export function anthropicSupportsNativeXhigh(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  // Opus 4.7+ (4-7, 4-8, 4-9, 4-10, 4-11 ... but no 8-digit date) or any Opus 5+, Sonnet 5+
  // (5, 6, ... 10+), plus the Mythos-class Fable / Mythos models that sit above Opus.
  return (
    /claude-opus-(?:4-(?:[7-9]|\d{2})(?!\d)|[5-9]|\d{2,})/.test(withoutPrefix) ||
    /claude-sonnet-(?:[5-9]|\d{2,})/.test(withoutPrefix) ||
    /claude-haiku-(?:[5-9]|\d{2,})/.test(withoutPrefix) ||
    /claude-(?:fable|mythos)-(?!preview)/.test(withoutPrefix)
  );
}

/** What OpenAI documents for one supported GPT model id. */
interface OpenAIGptTier {
  /**
   * The API returns HTTP 400 for `reasoning.effort: "none"` and lists no
   * `minimal`, so reasoning cannot be turned off (see openaiRejectsDisabledReasoning).
   */
  readonly rejectsNoneEffort: boolean;
  /** OpenAI serves `service_tier: "ultrafast"` (https://developers.openai.com/api/docs/guides/ultrafast-mode). */
  readonly ultrafast: boolean;
  /** The Flex table of https://developers.openai.com/api/docs/pricing lists the model. */
  readonly flex: boolean;
}

/**
 * The supported OpenAI GPT tiers, keyed by API id. Older GPT models are not built
 * in. Every tier has the native "max" reasoning effort, Pro reasoning mode on the
 * same model id, and explicit prompt-cache breakpoints (GPT-5.6 and later). GPT-6
 * Astra, GPT-6.1 Sol and GPT-6.2 Astra keep their rows after the aliases moved on:
 * they stay usable as custom model strings.
 */
const OPENAI_GPT_TIERS: Readonly<Record<string, OpenAIGptTier>> = {
  // GPT-6 Astra (September 3, 2026). https://developers.openai.com/api/docs/models/gpt-6-astra
  "gpt-6-astra": { rejectsNoneEffort: true, ultrafast: true, flex: true },
  // GPT-6 Luna (September 22, 2026) takes `none` through `max`; Chat Completions
  // function calls require `none` (see isGpt6LunaModel).
  "gpt-6-luna": { rejectsNoneEffort: false, ultrafast: false, flex: true },
  // GPT-6.1 Sol (September 29, 2026; Ultrafast since 2026-10-08). Unlike GPT-6 Sol
  // (no longer supported) it shares Astra's reasoning surface.
  "gpt-6.1-sol": { rejectsNoneEffort: true, ultrafast: true, flex: true },
  // GPT-6.2 Astra and Sol (November 17, 2026). Both reject `none`. Neither is in the
  // pricing page's Flex table (the model pages list Standard, Batch, Fast and
  // Ultrafast), so Xum drops a Flex tier for them instead of sending it.
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  "gpt-6.2-astra": { rejectsNoneEffort: true, ultrafast: true, flex: false },
  "gpt-6.2-sol": { rejectsNoneEffort: true, ultrafast: true, flex: false },
  // GPT-6.3 Astra (December 11, 2026) takes low through max, so it rejects `none`. Its
  // page says it "supports Fast mode but doesn't support Ultrafast mode", and the
  // pricing page says it does not "support Flex processing".
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  "gpt-6.3-astra": { rejectsNoneEffort: true, ultrafast: false, flex: false },
};

/**
 * The OpenAI GPT tier a model string names, or undefined. Accepts provider and
 * gateway prefixes and a dated snapshot suffix (`-YYYY-MM-DD` / `-YYYYMMDD`,
 * e.g. gpt-6-astra-2026-09-30). Any other qualifier, named (`gpt-6-astra-mini`)
 * or numeric (`gpt-6-astra-2-mini`, `gpt-6-astra-2026-preview`), stays outside
 * it: a false match would apply a reasoning surface (native `max`, no `none`)
 * to a model that may reject it.
 */
export function openaiGptTier(modelString: string): OpenAIGptTier | undefined {
  const modelId = stripModelProviderPrefixes(modelString).replace(
    /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/,
    ""
  );
  return Object.hasOwn(OPENAI_GPT_TIERS, modelId) ? OPENAI_GPT_TIERS[modelId] : undefined;
}

/**
 * GPT-6 Luna matcher (released September 22, 2026). Unlike the other GPT tiers it
 * supports `none` through `max`; Chat Completions function calls require `none`.
 */
export function isGpt6LunaModel(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /^gpt-6-luna(?:-\d{4}-\d{2}-\d{2}|-\d{8})?$/.test(withoutPrefix);
}

/** Whether the model is one of the supported OpenAI GPT tiers (see OPENAI_GPT_TIERS). */
export function isGpt6FamilyModel(modelString: string): boolean {
  return openaiGptTier(modelString) !== undefined;
}

/**
 * GPT-5.6 family matcher (`gpt-5.6`, `gpt-5.6-sol`, `gpt-5.6-terra`,
 * `gpt-5.6-luna`, plus dated snapshots). GPT-5.6 is no longer a built-in model
 * (#5258), but the Settings → Models catalogue still offers it, and OpenAI serves
 * `none` through native `max` and Pro mode on the whole family. Anchored like
 * openaiGptTier so `gpt-5.6-cyber` (a separate Daybreak model with an unknown
 * reasoning surface) and unannounced variants (`gpt-5.6-sol-mini`, `gpt-5.61`)
 * stay outside it.
 */
function isGpt56FamilyModel(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /^gpt-5\.6(?:-(?:sol|terra|luna))?(?:-\d{4}-\d{2}-\d{2}|-\d{8})?$/.test(withoutPrefix);
}

/**
 * GPT-5.5 (`gpt-5.5` and its dated snapshots). It takes `none` through `xhigh`, with no
 * native `max`. https://developers.openai.com/api/docs/models/gpt-5.5
 */
function isGpt55Model(modelString: string): boolean {
  return /^gpt-5\.5(?:-\d{4}-\d{2}-\d{2}|-\d{8})?$/.test(stripModelProviderPrefixes(modelString));
}

/**
 * Whether the given OpenAI model supports the native "max" reasoning effort
 * (every GPT-6 tier and the GPT-5.6 family). Every GPT-6 tier but Luna rejects
 * `none` (see openaiRejectsDisabledReasoning); Luna and GPT-5.6 support none
 * through max. Pro mode is independent of that effort ladder.
 */
export function openaiSupportsNativeMaxEffort(modelString: string): boolean {
  return isGpt6FamilyModel(modelString) || isGpt56FamilyModel(modelString);
}

/**
 * Whether the given OpenAI model rejects `reasoning.effort: "none"`.
 *
 * GPT-6 Astra returns HTTP 400 for `none` and lists no `minimal`; reasoning
 * cannot be turned off. The GPT-6.1 Sol, GPT-6.2 and GPT-6.3 Astra model pages
 * likewise reject `none` (see OPENAI_GPT_TIERS). OpenAI's migration guidance for callers of
 * either value is to send `low`, so the thinking policy drops "off" and clamps
 * it to "low".
 */
export function openaiRejectsDisabledReasoning(modelString: string): boolean {
  return openaiGptTier(modelString)?.rejectsNoneEffort === true;
}

/**
 * OpenAI Responses API reasoning mode (orthogonal to reasoning effort).
 * Absent/"standard" is the API default; "pro" enables the slower, more
 * thorough pro-mode serving (see openaiSupportsProMode). "cyber" instead sends
 * the model's documented Daybreak access program (see openaiCyberAccessProgram);
 * one mode value keeps Pro and Cyber mutually exclusive.
 */
export const OPENAI_REASONING_MODES = ["standard", "pro", "cyber"] as const;
export type OpenAIReasoningMode = (typeof OPENAI_REASONING_MODES)[number];
export const OpenAIReasoningModeSchema = z.enum(OPENAI_REASONING_MODES);

/** Coerce an untrusted persisted value to an OpenAIReasoningMode (or undefined). */
export function coerceOpenAIReasoningMode(value: unknown): OpenAIReasoningMode | undefined {
  return OPENAI_REASONING_MODES.includes(value as OpenAIReasoningMode)
    ? (value as OpenAIReasoningMode)
    : undefined;
}

/**
 * Whether the given OpenAI model supports `reasoning.mode: "pro"` on the
 * Responses API. Pro is not a separate model id: every GPT-6 tier and the GPT-5.6
 * family are served with `reasoning.mode: "pro"` (this superseded ids like
 * gpt-5.5-pro). Keep it independent of effort so choosing native max does not
 * silently opt users into Pro serving.
 */
export function openaiSupportsProMode(modelString: string): boolean {
  return isGpt6FamilyModel(modelString) || isGpt56FamilyModel(modelString);
}

/**
 * Whether the model is a frontier Grok (4.5, 4.6, or 4.7, including provider/gateway
 * prefixes and aliases). These models always reason and are served over xAI's
 * Responses API.
 */
export function isGrokFrontierModel(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /^grok-4\.[567](?:$|-)/.test(withoutPrefix);
}

/**
 * Whether the model is Grok 4.6 or 4.7, which support native xhigh reasoning
 * effort (Grok 4.5 tops out at high).
 */
export function grokSupportsNativeXhigh(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /^grok-4\.[67](?:$|-)/.test(withoutPrefix);
}

/**
 * Gemini models with a native XHIGH thinking level (Google's Gemini 4 Neon and Hydrogen
 * developer guides list LOW/MEDIUM/HIGH/XHIGH). @ai-sdk/google's option schema accepts an
 * explicit "xhigh" from 4.0.119; older versions reject it before the request is sent.
 */
export function geminiSupportsXhigh(modelString: string): boolean {
  return /^gemini-4-(?:neon|hydrogen)(?:$|-)/.test(stripModelProviderPrefixes(modelString));
}

/**
 * GLM 5.3 and GLM 5.3 Flash always reason with low, high, or max effort.
 *
 * Self-hosted deployments append quantization and format tags to the id
 * (`GLM-5.3-Flash-oQ4e-mtp`, `glm-5.3-flash:q4_k_m`, `GLM-5.3-Flash-MLX-4bit`).
 * Those tags carry a digit or name a packaging format, while Z.ai's named
 * variants (FlashX, Air, Turbo) are plain words, so the variants stay unmatched.
 */
export function isGlm53Model(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /^glm-5\.3(?:-flash)?(?:$|[-:](?:latest|gguf|mlx|awq|gptq|mtp|[a-z]*\d))/.test(
    withoutPrefix
  );
}

/**
 * DeepSeek V4 (`deepseek-v4-pro`, `deepseek-v4-flash`): thinking on by default, off with
 * `thinking: { type: "disabled" }`, effort low, high or max.
 * https://api-docs.deepseek.com/guides/thinking_mode
 */
export function isDeepSeekV4Model(modelString: string): boolean {
  return /^deepseek-v4-(?:pro|flash)$/.test(stripModelProviderPrefixes(modelString));
}

/**
 * Kimi K3 (Moonshot AI) always reasons and supports only the max reasoning
 * effort; the thinking policy and the Moonshot/OpenRouter provider-options
 * branches key off this predicate.
 */
export function isKimiK3Model(modelString: string): boolean {
  return stripModelProviderPrefixes(modelString) === "kimi-k3";
}

/**
 * The end of an exact Claude model id: an optional snapshot date, then an optional Bedrock
 * version (`anthropic.claude-sonnet-5-5-v1:0`), and nothing more, so one model resolves the
 * same way in every id form while `claude-sonnet-5-5-foo` stays a different model.
 */
const CLAUDE_ID_END = String.raw`(?:-(?:\d{8}|\d{4}-\d{2}-\d{2}))?(?:-v\d+(?::\d+)?)?(?![\w-])`;
const OPUS_OR_SONNET_WITHOUT_DISABLED_THINKING = new RegExp(
  `claude-(?:opus|sonnet)-5-[56]${CLAUDE_ID_END}`
);
const SONNET_5_5 = new RegExp(`claude-sonnet-5-5${CLAUDE_ID_END}`);

/**
 * Whether the given Anthropic model rejects `thinking: { type: "disabled" }`.
 *
 * Mythos-class models (Fable/Mythos) cannot turn thinking off: the API errors with
 * '"thinking.type.disabled" is not supported for this model. Thinking defaults to
 * adaptive mode when not specified'. Callers must either clamp "off" away via the
 * thinking policy or omit the `thinking` field entirely (letting the API default
 * to adaptive).
 *
 * Opus and Sonnet 5.6 require adaptive thinking. Unlike Sonnet 5.5, Sonnet 5.6
 * rejects `between_tools` too.
 * https://platform.claude.com/docs/en/models/sonnet-5-6/whats-new-sonnet-5-6
 *
 * Claude Opus 5.5 inherits this restriction (a documented breaking change from
 * Opus 5, which still accepts `disabled` at effort high or below): both
 * `{ type: "disabled" }` and `{ type: "enabled", budget_tokens }` return 400.
 * See https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5
 * Matched as the exact id (plus an optional date suffix, tolerating Bedrock's
 * `anthropic.` prefix and bracket suffixes) rather than as "Opus 5+", so
 * `claude-opus-5` keeps its "off" level.
 *
 * Claude Sonnet 5.5 rejects `disabled` too (breaking change from Sonnet 5). Its
 * lowest setting is `thinking: { type: "between_tools" }` instead, so it keeps
 * its "off" level; see {@link anthropicSupportsBetweenToolsThinking}.
 * See https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5
 */
export function anthropicRejectsDisabledThinking(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return (
    /claude-(?:fable|mythos)-/.test(withoutPrefix) ||
    OPUS_OR_SONNET_WITHOUT_DISABLED_THINKING.test(withoutPrefix)
  );
}

/**
 * Whether the given Anthropic model thinks (adaptively) when the request omits
 * `thinking`, while still accepting `{ type: "disabled" }`. Callers that want a
 * thinking-free request must send `disabled` explicitly for these models.
 *
 * Claude Haiku 5.5 (and any future Haiku 5+) does this; Haiku 4.5 does not think
 * unless asked. See https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide
 */
export function anthropicThinksUnlessDisabled(modelString: string): boolean {
  return /(?:^|\.)claude-haiku-(?:[5-9]|\d{2,})/.test(stripModelProviderPrefixes(modelString));
}

/**
 * Whether the given Anthropic model accepts `thinking: { type: "between_tools" }`,
 * which turns off up-front thinking; the model still writes short progress notes
 * between tool calls. Xum maps the "off" level to it (#5086). Only Claude Sonnet
 * 5.5 supports it so far, and it still rejects `disabled`.
 *
 * The API accepts it only at low..high effort, with no `display`,
 * `budget_tokens` or `block_binding` field, and without a mid-conversation
 * effort change. See `resolveBetweenToolsThinkingLevel` for how Xum keeps to that.
 * https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5#turn-off-up-front-thinking
 */
export function anthropicSupportsBetweenToolsThinking(modelString: string): boolean {
  return SONNET_5_5.test(stripModelProviderPrefixes(modelString));
}

/**
 * Whether the given Anthropic model binds each replayed thinking block to the
 * conversation prefix (system prompt, tools, and earlier messages) that produced it.
 *
 * On enforced accounts, Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5, and
 * Claude Fable 5.1 reject a request that replays a block whose prefix has since changed.
 * On the Claude API, Claude Fable 5.2, Claude Mythos 5.2 and Claude Mythos 5.1 reject such
 * a request on every account, whatever its age. The preserved-thinking docs (fetched
 * 2026-11-10) list a 400 for Mythos 5.1 on accounts created both before and after August 31,
 * 2026, replacing the older "Mythos 5.1 ... don't run the prefix check" line that #5957
 * relied on. The Fable 5.2 migration guide says Mythos 5.1 on Bedrock still accepts such a
 * request. `block_binding` goes out only on the direct Claude API and anthropic-typed Coder
 * instances, and a model that skips the check accepts it. The "off" history strip keys on the
 * anthropic wire instead, which Bedrock routes use too (direct or through a Bedrock-typed Coder
 * instance). The thinking policy raises Mythos 5.1's "off" to "low", so that strip only runs
 * for a caller that skips the policy, and it then costs reasoning context Bedrock would have
 * accepted, never a failed request.
 * See https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
 */
export function anthropicBindsThinkingToPrefix(modelString: string): boolean {
  const withoutPrefix = stripModelProviderPrefixes(modelString);
  return /claude-(?:(?:opus|sonnet)-5-[56]|haiku-5-5|fable-5-1|fable-5-2|mythos-5-1|mythos-5-2)(?:-(?:\d{8}|\d{4}-\d{2}-\d{2}))?(?![\w-])/.test(
    withoutPrefix
  );
}

/**
 * Default thinking level when no value is set (UI initial state, backend fallback).
 * Semantically different from DEFAULT_THINKING_LEVEL which is the level used
 * when a user opts *into* thinking (e.g., CLI `--thinking` with no explicit level).
 */
export const THINKING_LEVEL_OFF: ThinkingLevel = "off";

/**
 * Default thinking level to use when toggling thinking on
 * if no previous value is stored for the model
 */
export const DEFAULT_THINKING_LEVEL: ThinkingLevelOn = "medium";

/**
 * OpenAI reasoning_effort mapping
 *
 * Maps our unified levels to OpenAI's reasoningEffort parameter
 * (used by o1, o3-mini, gpt-5, etc.)
 */
export const OPENAI_REASONING_EFFORT: Record<ThinkingLevel, string | undefined> = {
  off: undefined,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh", // Maps 1:1 to OpenAI's reasoning effort value
  max: "xhigh",
};

/**
 * Model-aware OpenAI reasoning effort resolution.
 *
 * Most OpenAI models top out at "xhigh", so the ThinkingLevel "max" downgrades to
 * "xhigh" (see OPENAI_REASONING_EFFORT). The GPT-6 tiers and the GPT-5.6 family
 * ship a distinct native effort above xhigh with the wire value "max" on the
 * Responses API (live-verified on GPT-5.6: the response echoes `effort: max`;
 * not yet in the SDK's typed union).
 *
 * GPT-6 Luna, GPT-5.6 and GPT-5.5 "off" map to the explicit "none" effort:
 * omitting the field defaults the request to medium (live-verified 2026-07-10 — an
 * effort-less request echoed `effort: medium`), which would silently ignore the
 * user's off selection.
 *
 * Every GPT-6 tier but Luna rejects "none" with a 400 (see
 * openaiRejectsDisabledReasoning). The thinking policy already excludes "off" for
 * them; a stray "off" clamps to "low" here so a caller bypassing policy cannot
 * trigger the error.
 */
export function getOpenAIReasoningEffort(
  level: ThinkingLevel,
  modelString: string
): string | undefined {
  if (openaiSupportsNativeMaxEffort(modelString)) {
    if (level === "max") return "max";
    if (level === "off") return openaiRejectsDisabledReasoning(modelString) ? "low" : "none";
  }
  if (level === "off" && isGpt55Model(modelString)) return "none";
  return OPENAI_REASONING_EFFORT[level];
}

/**
 * Thinking budgets for Gemini 2.5 models (in tokens)
 */
export const GEMINI_THINKING_BUDGETS: Record<ThinkingLevel, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 16384, // Conservative max (some models go to 32k)
  xhigh: 16384, // Same as high - Gemini doesn't support xhigh
  max: 16384,
} as const;

/**
 * Gemini 3+ thinkingLevel per Xum level. xhigh/max map to high; models with native XHIGH
 * (geminiSupportsXhigh) get "xhigh" in the provider-options adapter instead.
 */
export const GEMINI_THINKING_LEVELS: Record<
  Exclude<ThinkingLevel, "off">,
  "low" | "medium" | "high"
> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
};
/**
 * OpenRouter's reasoning.effort per level. OpenRouter documents every effort from
 * "none" to "max" and maps each onto the model's own controls, so each level sends its
 * own value. "off" depends on the model (see openRouterReasoning).
 * https://openrouter.ai/docs/use-cases/reasoning-tokens
 */
export const OPENROUTER_REASONING_EFFORT: Record<
  ThinkingLevel,
  "low" | "medium" | "high" | "xhigh" | "max" | undefined
> = {
  off: undefined,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};
