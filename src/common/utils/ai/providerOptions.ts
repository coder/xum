/**
 * Provider-specific request configuration for AI SDK
 *
 * Builds both `providerOptions` (thinking, reasoning) and per-request HTTP
 * `headers` (e.g. Anthropic 1M context beta) for streamText(). Both builders
 * share the same gateway-normalization logic and provider branching.
 */

import type { AnthropicProviderOptions } from "@ai-sdk/anthropic";
import type { GoogleGenerativeAIProviderOptions } from "@ai-sdk/google";
import type { OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import type { OpenAICompatibleLanguageModelChatOptions } from "@ai-sdk/openai-compatible";
import type { JSONObject, JSONValue } from "@ai-sdk/provider";
import type { DeepSeekLanguageModelChatOptions } from "@ai-sdk/deepseek";
import type { ZaiLanguageModelChatOptions } from "@ai-sdk/zai";
import type {
  XaiProviderOptions,
  // Chat options alias does not include store; Responses options do (frontier Grok / ZDR).
  XaiResponsesProviderOptions,
} from "@ai-sdk/xai";
import type { ProviderName } from "@/common/constants/providers";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import { assertNever } from "@/common/utils/assertNever";
import type {
  AnthropicEffortLevel,
  OpenAIReasoningMode,
  ThinkingLevel,
} from "@/common/types/thinking";
import {
  getAnthropicEffort,
  anthropicBindsThinkingToPrefix,
  anthropicRejectsDisabledThinking,
  anthropicSupportsBetweenToolsThinking,
  anthropicSupportsNativeXhigh,
  anthropicThinksUnlessDisabled,
  ANTHROPIC_THINKING_BUDGETS,
  GEMINI_THINKING_BUDGETS,
  GEMINI_THINKING_LEVELS,
  geminiSupportsXhigh,
  getOpenAIReasoningEffort,
  isGpt6LunaModel,
  grokSupportsNativeXhigh,
  isGrokFrontierModel,
  isGlm53Model,
  isDeepSeekV4Model,
  isKimiK3Model,
  isMuseWonderModel,
  openaiSupportsProMode,
  OPENROUTER_REASONING_EFFORT,
  stripModelProviderPrefixes,
} from "@/common/types/thinking";
import {
  enforceThinkingPolicy,
  isGeminiFlashThinkingLevelModelName,
  assistantThinkingLevels,
  resolveBetweenToolsThinkingLevel,
} from "@/common/utils/thinking/policy";
import {
  isOfficialProviderBaseUrl,
  openaiExplicitPromptCachingAvailable,
} from "@/common/utils/ai/cacheStrategy";
import {
  openaiModelSupportsServiceTier,
  openaiServiceTierAvailable,
} from "./openaiProviderOptionsAvailability";
import { isFirstPartyAnthropicBaseUrl } from "./anthropicFastMode";
import { openaiCyberAccessProgram } from "./cyberMode";
import { openaiProModeAvailable } from "./proMode";
import { resolveCoderGatewayMetadataModel } from "@/common/utils/providers/coderGatewayMetadata";
import { resolveCoderRouteGatewayModelId } from "@/common/utils/providers/gatewayModelCatalog";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";
import { sessionHeaderNameError } from "@/common/utils/providers/sessionHeader";
import { log } from "@/node/services/log";
import type { MuxMessage } from "@/common/types/message";
import {
  isGoogleFamilyProvider,
  normalizeToCanonical,
  resolveProviderOptionsNamespaceKey,
  supports1MContext,
} from "./models";
import {
  bedrockOpenAIModelId,
  CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE,
  resolveCoderWireCanonicalModel,
} from "@/common/constants/coderOAuth";
import {
  customProviderWireOrigin,
  isCustomProviderConfig,
} from "@/common/utils/providers/customProviders";

// Re-export for existing consumers (aiService, providerModelFactory, tests):
// the implementations moved to browser-safe modules because this module
// imports node-only logging.
export { resolveProviderOptionsNamespaceKey } from "./models";
export { openaiProModeAvailable } from "./proMode";

/**
 * Canonical model string for OPTION/HEADER building. Same as
 * normalizeToCanonical, except Coder gateway strings
 * (coder:<instance>/<model>) are translated to the WIRE origin derived from
 * the instance's type. The request bytes for coder:prod-anthropic/<model> are
 * Anthropic-shaped, so thinking, cache, and beta-header decisions must run
 * against anthropic:<model> — keying them on the "coder" prefix silently
 * drops them, diverging from the identical model on a default-named instance.
 * Routing identity is NOT affected: only the builders in this module use this
 * translation.
 *
 * The RAW Coder identity is inspected BEFORE generic normalization: a valid
 * instance can use a canonical route name with a different type (e.g.
 * {name: "openai", type: "anthropic"}), and normalizeToCanonical would
 * rewrite coder:openai/<model> to openai:<model> from the name alone —
 * emitting OpenAI options for an Anthropic-wire request. Metadata-aware wire
 * resolution must win over the name convention (which it still falls back to
 * for unknown instances). Mirrors resolveAndCreateModel's raw-prefix shadow
 * check: a custom provider named "coder" owns the prefix,
 * and its model IDs must not get gateway wire treatment.
 *
 * A canonical model routed onto Coder sends the bytes of the instance
 * canonicalRoutes selects (a google-typed instance speaks OpenAI chat), so
 * it resolves like the explicit gateway string the factory builds for it.
 */
function resolveOptionsCanonicalModel(
  modelString: string,
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName
): string {
  const colonIndex = modelString.indexOf(":");
  if (colonIndex === -1) {
    return normalizeToCanonical(modelString);
  }
  const prefix = modelString.slice(0, colonIndex);
  const prefixEntry = providersConfig?.[prefix];
  if (isCustomProviderConfig(prefixEntry)) {
    // Custom providers (including ones shadowing built-in ids) speak the wire
    // their providerType selects, so thinking/cache/header decisions must key
    // on that origin. Generic chat-completions providers keep their own
    // identity. Must mirror resolveAndCreateModel's wireProviderName remap.
    const wireOrigin = customProviderWireOrigin(prefixEntry.providerType);
    return wireOrigin ? `${wireOrigin}:${modelString.slice(colonIndex + 1)}` : modelString;
  }
  const wire = resolveOptionsCoderWire(modelString, providersConfig, routeProvider);
  return wire ? `${wire.origin}:${wire.modelId}` : normalizeToCanonical(modelString);
}

/** The Coder instance wire a non-custom model string speaks, or null off the Coder route. */
function resolveOptionsCoderWire(
  modelString: string,
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName
): ReturnType<typeof resolveCoderWireCanonicalModel> {
  if (!modelString.startsWith("coder:") && routeProvider !== "coder") {
    return null;
  }
  const gatewayModelId = resolveCoderRouteGatewayModelId(modelString, providersConfig ?? null);
  return gatewayModelId == null
    ? null
    : resolveCoderWireCanonicalModel(gatewayModelId, providersConfig?.coder);
}

/** Whether a request goes to a google-typed Coder instance (see CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE). */
function isCoderGoogleWire(
  modelString: string,
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName
): boolean {
  const rawPrefix = modelString.slice(0, Math.max(modelString.indexOf(":"), 0));
  return (
    !isCustomProviderConfig(providersConfig?.[rawPrefix]) &&
    resolveOptionsCoderWire(modelString, providersConfig, routeProvider)?.providerType === "google"
  );
}

/**
 * The providerOptions namespace buildProviderOptions writes for a request: the
 * one its SDK client reads, so model-parameter extras must merge there too.
 */
export function resolveRequestProviderOptionsNamespaceKey(
  wireProviderName: string,
  modelString: string,
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName
): string {
  return isCoderGoogleWire(modelString, providersConfig, routeProvider)
    ? CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE
    : resolveProviderOptionsNamespaceKey(wireProviderName, routeProvider);
}

/**
 * Gemini thinking config for a Xum level, shared by the native Google payload
 * and Gemini's OpenAI compatibility layer behind google-typed Coder instances.
 */
function geminiThinkingConfig(
  capModelName: string,
  level: ThinkingLevel
): GoogleGenerativeAIProviderOptions["thinkingConfig"] {
  const capBareModelName = capModelName.slice(capModelName.lastIndexOf("/") + 1);
  // A caller bypassing the policy (branchSummary sends "off") gets what the policy's clamp
  // sends: a model with no off level (Gemini 3 Pro, 3.7 and 3.8 Flash, Gemini 4) runs at "low",
  // not at its default level, and never at "minimal", which 3.7 and 3.8 Flash reject with a 400.
  const effectiveThinking =
    level === "off" ? enforceThinkingPolicy(`google:${capBareModelName}`, level) : level;
  if (effectiveThinking === "off") {
    // Gemini Flash chat models default to medium and do not support true thinking-off;
    // send minimal explicitly so Xum's "off" setting means lowest-effort behavior.
    return isGeminiFlashThinkingLevelModelName(capBareModelName)
      ? { thinkingLevel: "minimal" }
      : undefined;
  }
  if (/gemini-[34]/.test(capBareModelName)) {
    return {
      includeThoughts: true,
      thinkingLevel: geminiThinkingLevel(capBareModelName, effectiveThinking),
    };
  }
  // Gemini 2.5 uses thinkingBudget; "off" returned above, so every budget here is positive.
  return { includeThoughts: true, thinkingBudget: GEMINI_THINKING_BUDGETS[effectiveThinking] };
}

/**
 * A Gemini 3 or 4 model's thinking level for a Xum level other than off. Policy enforcement
 * should clamp to the model's levels before this adapter runs; a caller that bypasses it must
 * still not send a level the model lacks: xhigh only where native, never max, and medium on
 * Gemini 3 Pro (which takes only low and high) as low, the level the policy clamps it to.
 */
function geminiThinkingLevel(
  capBareModelName: string,
  level: Exclude<ThinkingLevel, "off">
): "low" | "medium" | "high" | "xhigh" {
  if (level === "xhigh" && geminiSupportsXhigh(capBareModelName)) return "xhigh";
  if (level === "medium" && /^gemini-3-pro(?:-|$)/.test(capBareModelName)) return "low";
  return GEMINI_THINKING_LEVELS[level];
}

/**
 * OpenRouter reasoning options
 * @see https://openrouter.ai/docs/use-cases/reasoning-tokens
 */
interface OpenRouterReasoningOptions {
  [key: string]: JSONValue | undefined;
  service_tier?: OpenAIResponsesProviderOptions["serviceTier"];
  reasoning?: {
    enabled?: boolean;
    effort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  };
}

type OpenAICompatibleGatewayProviderOptions = Pick<
  OpenAIResponsesProviderOptions,
  "reasoningEffort" | "serviceTier"
>;

/**
 * Moonshot AI provider options (@ai-sdk/moonshotai). Kimi K3 accepts only the
 * literal "max" reasoning effort, matching the SDK's typed options schema.
 */
interface MoonshotAIProviderOptions {
  [key: string]: JSONValue | undefined;
  reasoningEffort?: "max";
}

/**
 * xAI providerOptions payload. Chat models use XaiProviderOptions; frontier Grok
 * Responses also accepts store (ZDR). Union keeps both families assignable.
 */
type XaiBuiltProviderOptions = XaiProviderOptions & Pick<XaiResponsesProviderOptions, "store">;

/**
 * Provider-specific options structure for AI SDK
 */
type ProviderOptions =
  | { anthropic: AnthropicProviderOptions }
  | { openai: OpenAIResponsesProviderOptions }
  | { google: GoogleGenerativeAIProviderOptions }
  | { googleVertex: GoogleGenerativeAIProviderOptions }
  | { openrouter: OpenRouterReasoningOptions }
  | { trustedrouter: OpenAICompatibleGatewayProviderOptions }
  | { moonshotai: MoonshotAIProviderOptions }
  | { zai: ZaiLanguageModelChatOptions }
  | { deepseek: DeepSeekLanguageModelChatOptions }
  | { xai: XaiBuiltProviderOptions }
  | { "github-copilot": OpenAICompatibleGatewayProviderOptions }
  | { bedrock: BedrockProviderOptions }
  | { openaiCompatible: OpenAICompatibleLanguageModelChatOptions }
  | { [CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE]: JSONObject }
  | Record<string, never>; // Empty object for unsupported providers

/**
 * DeepSeek V4's thinking fields for a level: off disables thinking, and the levels
 * take DeepSeek's three efforts (its docs run medium as high).
 */
function deepseekV4Thinking(thinking: ThinkingLevel): DeepSeekLanguageModelChatOptions {
  if (thinking === "off") return { thinking: { type: "disabled" } };
  return { reasoningEffort: thinking === "low" ? "low" : thinking === "max" ? "max" : "high" };
}

/** GLM 5.3's reasoning effort for a level, on Z.ai and on OpenAI-compatible hosts alike. */
function glm53ReasoningEffort(thinking: ThinkingLevel): "low" | "high" | "max" {
  return thinking === "max" ? "max" : thinking === "high" || thinking === "xhigh" ? "high" : "low";
}

// Simple direct providers have self-contained reasoning controls. Keep these
// separate from the gateway/OpenAI branches so vendor-only settings cannot leak.
const DIRECT_REASONING_BUILDERS: Record<
  string,
  ((model: string, thinking: ThinkingLevel) => ProviderOptions) | undefined
> = {
  meta: (_model, thinking) => ({
    // Meta uses the OpenAI Responses wire format. Stateless encrypted replay
    // preserves reasoning across agent tool turns under the existing SDK namespace.
    openai: {
      forceReasoning: true, // The OpenAI SDK does not recognize Meta's model IDs.
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoningEffort: thinking === "off" ? "low" : thinking,
      reasoningSummary: "auto",
    },
  }),
  // DeepSeek V4 thinks at its default effort unless told otherwise, so "off" and
  // every level must be sent (https://api-docs.deepseek.com/guides/thinking_mode).
  deepseek: (model, thinking): ProviderOptions =>
    isDeepSeekV4Model(model) ? { deepseek: deepseekV4Thinking(thinking) } : {},
  moonshotai: (model): ProviderOptions => {
    // Kimi K3 always reasons and supports only max; do not rely on the API default.
    return isKimiK3Model(model) ? { moonshotai: { reasoningEffort: "max" } } : {};
  },
  zai: (model, thinking): ProviderOptions => {
    if (!isGlm53Model(model)) return {};
    return {
      zai: {
        thinking: { type: "enabled" },
        reasoningEffort: glm53ReasoningEffort(thinking),
        toolStream: true,
      },
    };
  },
};

/** The subset of @ai-sdk/amazon-bedrock options Xum sends. */
interface BedrockProviderOptions {
  [key: string]: JSONValue | undefined;
  additionalModelRequestFields?: Record<string, JSONValue>;
  reasoningConfig?: {
    type?: "adaptive";
    maxReasoningEffort?: AnthropicEffortLevel;
    display?: "summarized";
  };
}

/**
 * The thinking fields one Claude model takes at one level, independent of the
 * wire (direct Anthropic or Bedrock). `effort` is set only for models with the
 * effort parameter; `thinking` is undefined when the request omits it.
 */
type AnthropicThinkingShape =
  | {
      /** Adaptive thinking: the effort always goes out; `thinking` is omitted for the default. */
      kind: "adaptive";
      effort: AnthropicEffortLevel;
      thinking?:
        | { type: "adaptive"; summarized: boolean }
        | { type: "disabled" }
        | { type: "between_tools" };
    }
  | {
      /** Manual budget thinking (Claude 4.5 and older); only Opus 4.5 also takes an effort. */
      kind: "budget";
      effort?: AnthropicEffortLevel;
      thinking?: { type: "enabled"; budgetTokens: number };
    };
type AdaptiveThinkingShape = Extract<AnthropicThinkingShape, { kind: "adaptive" }>;

/**
 * Per-model Anthropic thinking rules, shared by the direct and Bedrock routes so
 * they cannot drift (#5839).
 *
 * - Opus 4.6+ / Sonnet 4.6 / Sonnet 5+ / Haiku 5+ / Mythos-class: adaptive thinking
 *   (the model decides when and how much) plus effort. Native-xhigh models (Opus
 *   4.7+, Sonnet 5+, Haiku 5+, Mythos) get the native "xhigh" effort and need
 *   `display: "summarized"` to return thinking; Opus 4.6 / Sonnet 4.6 keep
 *   xhigh -> "max" and must not get `display`. Haiku 5.5 must land here: it
 *   rejects `budget_tokens` (400).
 * - Opus 4.5: enabled thinking with a budgetTokens ceiling, plus effort.
 * - Older Claude: enabled thinking with budgetTokens, no effort.
 *
 * "off" on adaptive models: Sonnet 5.5 "off" is `between_tools` only for the
 * Anthropic payload on an eligible route (the caller resolves that); Mythos-class
 * and Opus 5.5 reject `{ type: "disabled" }`. The thinking policy excludes "off"
 * for them and AIService clamps the effective level, but if a stray path gets
 * here, omit `thinking` (the API defaults to adaptive) rather than hard-erroring.
 * Opus 5 rejects disabled thinking above high effort; "off" maps to low, so this
 * cannot produce that combination.
 * See https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking#summarized-thinking
 */
function resolveAnthropicThinkingShape(
  capabilityModel: string,
  capModelName: string,
  level: ThinkingLevel
): AnthropicThinkingShape {
  if (!anthropicUsesAdaptiveThinking(capabilityModel, capModelName)) {
    return budgetThinkingShape(capabilityModel, capModelName, level);
  }
  const thinking =
    level === "off"
      ? adaptiveModelOffThinking(capabilityModel)
      : ({
          type: "adaptive",
          summarized: anthropicAdaptiveGeneration(capabilityModel),
        } as const);
  return {
    kind: "adaptive",
    effort: getAnthropicEffort(level, capabilityModel),
    ...(thinking && { thinking }),
  };
}

/** Whether a Claude capability model thinks adaptively; the others take a manual budget. */
export function anthropicModelUsesAdaptiveThinking(capabilityModel: string): boolean {
  const [, capModelName = capabilityModel] = capabilityModel.split(":", 2);
  return anthropicUsesAdaptiveThinking(capabilityModel, capModelName);
}

function anthropicUsesAdaptiveThinking(capabilityModel: string, capModelName: string): boolean {
  return (
    capModelName.includes("opus-4-6") ||
    capModelName.includes("sonnet-4-6") ||
    anthropicAdaptiveGeneration(capabilityModel)
  );
}

/**
 * The Claude models that think adaptively and return their thinking only with
 * `display: "summarized"`: the native-xhigh models, and Claude Mythos Preview,
 * which always thinks but stops at effort max.
 */
function anthropicAdaptiveGeneration(capabilityModel: string): boolean {
  return (
    anthropicSupportsNativeXhigh(capabilityModel) ||
    anthropicRejectsDisabledThinking(capabilityModel)
  );
}

/**
 * Opus 4.5 and older Claude: a thinking budget; only Opus 4.5 has effort, and only low, medium
 * and high ("Requests using max on unsupported models return an error"), so the xhigh and max
 * a caller bypassing policy can send go out as high.
 */
function budgetThinkingShape(
  capabilityModel: string,
  capModelName: string,
  level: ThinkingLevel
): AnthropicThinkingShape {
  const budgetTokens = ANTHROPIC_THINKING_BUDGETS[level];
  const effort = getAnthropicEffort(level, capabilityModel);
  return {
    kind: "budget",
    ...(capModelName.includes("opus-4-5") && { effort: effort === "max" ? "high" : effort }),
    ...(budgetTokens > 0 && { thinking: { type: "enabled" as const, budgetTokens } }),
  };
}

/** The "off" thinking field of an adaptive model; undefined omits `thinking`. */
function adaptiveModelOffThinking(capabilityModel: string): AdaptiveThinkingShape["thinking"] {
  if (anthropicSupportsBetweenToolsThinking(capabilityModel)) {
    return { type: "between_tools" };
  }
  return anthropicRejectsDisabledThinking(capabilityModel) ? undefined : { type: "disabled" };
}

/**
 * The canonical `anthropic:claude-*` id of a Claude model on Bedrock, or undefined for
 * other models. Cross-region inference profiles (`us.`, `global.` ...) keep the
 * `bedrock:` origin, and Bedrock ids end in -vN[:M]; both defeat the anchored
 * capability matchers (a missed "rejects disabled" match would send a 400).
 */
function bedrockClaudeCapabilityModel(
  formatProvider: string | undefined,
  capabilityModel: string
): string | undefined {
  if (formatProvider !== "bedrock") return undefined;
  const match = /(?:^|[.:])(claude-[a-z0-9-]+?)(?:-v\d+(?::\d+)?)?$/i.exec(capabilityModel);
  return match ? `anthropic:${match[1].toLowerCase()}` : undefined;
}

/**
 * Bedrock Converse fields for one thinking shape. Adaptive thinking and effort go
 * through the SDK's typed `reasoningConfig`. The SDK serializes
 * `reasoningConfig: { type: "disabled" }` as nothing for Claude, so "disabled"
 * goes through additionalModelRequestFields verbatim.
 *
 * Budget-thinking models (Opus 4.5, Sonnet 4.5, Haiku 4.5 and older) keep the
 * Bedrock default, which is no thinking, at every level (#7180). A budget there
 * must fit the request's max_tokens, which the SDK's reasoningConfig budget
 * overshoots, and Bedrock reasoning signatures are not yet kept for replay.
 */
function buildBedrockClaudeOptions(shape: AnthropicThinkingShape): ProviderOptions {
  switch (shape.kind) {
    case "adaptive":
      return bedrockAdaptiveClaudeOptions(shape);
    case "budget":
      return {};
    default:
      return assertNever(shape);
  }
}

function bedrockAdaptiveClaudeOptions(shape: AdaptiveThinkingShape): ProviderOptions {
  const effort = shape.effort;
  if (shape.thinking?.type === "disabled") {
    return {
      bedrock: {
        additionalModelRequestFields: {
          thinking: { type: "disabled" },
          output_config: { effort },
        },
      },
    };
  }
  // between_tools needs the Anthropic payload (resolveBetweenToolsThinkingLevel
  // never yields it here); like an omitted `thinking`, send the effort alone.
  const adaptive = shape.thinking?.type === "adaptive" ? shape.thinking : undefined;
  return {
    bedrock: {
      reasoningConfig: {
        ...(adaptive && {
          type: "adaptive" as const,
          ...(adaptive.summarized && { display: "summarized" as const }),
        }),
        maxReasoningEffort: effort,
      },
    },
  };
}

function resolveAnthropic1MCapabilityModel(
  modelString: string,
  providersConfig?: ProvidersConfigMap | null
): {
  normalizedModel: string;
  capabilityModel: string;
} {
  const normalizedModel = normalizeToCanonical(modelString);
  return {
    normalizedModel,
    // Metadata resolves from the RAW identity for Coder strings: name-based
    // canonicalization rewrites cross-typed instances (coder:openai/x, type
    // anthropic) to a direct-provider string before the instance metadata
    // can map them to their real upstream.
    capabilityModel: resolveModelForMetadata(
      modelString.startsWith("coder:") ? modelString : normalizedModel,
      providersConfig ?? null
    ),
  };
}

function hasAnthropic1MIntentForModel(
  modelString: string,
  capabilityModel: string,
  muxProviderOptions?: MuxProviderOptions
): boolean {
  const anthropicOptions = muxProviderOptions?.anthropic;
  if (!anthropicOptions) {
    return false;
  }

  if (anthropicOptions.use1MContext === true) {
    return true;
  }

  const enabledModels = anthropicOptions.use1MContextModels;
  if (!enabledModels || enabledModels.length === 0) {
    return false;
  }

  const normalizedModel = normalizeToCanonical(modelString);
  const candidateModels = new Set([modelString, normalizedModel, capabilityModel]);
  return enabledModels.some((enabledModel) => candidateModels.has(enabledModel));
}

/**
 * Shared Anthropic 1M beta eligibility check used by request headers, retries, and compaction.
 *
 * Native 1M models expose their larger context through model metadata, so this helper only
 * covers the older Anthropic models that still need explicit beta intent plus the beta header.
 */
export function isAnthropic1MEffectivelyEnabled(
  modelString: string,
  muxProviderOptions?: MuxProviderOptions,
  providersConfig?: ProvidersConfigMap | null
): boolean {
  const anthropicOptions = muxProviderOptions?.anthropic;
  if (!anthropicOptions || anthropicOptions.disableBetaFeatures === true) {
    return false;
  }

  // providersConfig also flows into the gate itself: an unmappable Coder
  // instance keeps its gateway-scoped string, and only the config-aware gate
  // rejects it conclusively instead of name-normalizing it to anthropic:*.
  const { capabilityModel } = resolveAnthropic1MCapabilityModel(modelString, providersConfig);
  // Coder strings go through the gate RAW: getAnthropic1MContextMode resolves
  // the instance conclusively AND rejects wires that cannot carry the
  // anthropic-beta header (vercel/google-typed instances fronting Claude).
  // The pre-resolved capabilityModel (anthropic:*) would bypass that wire gate.
  const gateModel = modelString.startsWith("coder:") ? modelString : capabilityModel;
  if (!supports1MContext(gateModel, providersConfig)) {
    return false;
  }

  return hasAnthropic1MIntentForModel(modelString, capabilityModel, muxProviderOptions);
}

/** The provider options with Anthropic 1M context turned on for `modelString`. */
export function withAnthropic1MContextIntent(
  modelString: string,
  muxProviderOptions: MuxProviderOptions | undefined
): MuxProviderOptions {
  const existingModels = muxProviderOptions?.anthropic?.use1MContextModels ?? [];
  return {
    ...muxProviderOptions,
    anthropic: {
      ...muxProviderOptions?.anthropic,
      use1MContext: true,
      use1MContextModels: existingModels.includes(modelString)
        ? existingModels
        : [...existingModels, modelString],
    },
  };
}

/**
 * True when 1M context is off for `modelString` and turning it on would take effect. This is
 * the case in which AgentSession.resolveCompactionRetryPlan retries a compaction request with
 * 1M context, so resolveCompactionInputBudgetTokens leaves its first attempt untrimmed.
 */
export function canSwitchToAnthropic1MContext(
  modelString: string,
  muxProviderOptions: MuxProviderOptions | undefined,
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  return (
    !isAnthropic1MEffectivelyEnabled(modelString, muxProviderOptions, providersConfig) &&
    isAnthropic1MEffectivelyEnabled(
      modelString,
      withAnthropic1MContextIntent(modelString, muxProviderOptions),
      providersConfig
    )
  );
}

/**
 * Route-aware eligibility for Anthropic's thinking block-binding control.
 *
 * The SDK pairs `thinking.blockBinding` with the
 * `thinking-binding-controls-2026-08-01` beta header. Bedrock and Vertex reject
 * that header until they support it per model, and a proxy that forwards the body
 * without the header turns `block_binding` into a 400, so every check fails closed:
 * - the backend-resolved route must be the direct `anthropic` provider, reached
 *   through the built-in `anthropic:` namespace (no gateway or custom provider);
 * - beta features must not be disabled (strict ZDR proxies);
 * - a configured base URL (config or env) must be the official endpoint.
 */
function anthropicThinkingBlockBindingAvailable(
  modelString: string,
  routeProvider: ProviderName | undefined,
  providersConfig: ProvidersConfigMap | null | undefined,
  muxProviderOptions: MuxProviderOptions | undefined
): boolean {
  if (routeProvider !== "anthropic" || !modelString.startsWith("anthropic:")) {
    return false;
  }
  const anthropicConfig = providersConfig?.anthropic;
  if (anthropicConfig == null || isCustomProviderConfig(anthropicConfig)) {
    return false;
  }
  if (
    anthropicConfig.disableBetaFeatures === true ||
    muxProviderOptions?.anthropic?.disableBetaFeatures === true
  ) {
    return false;
  }
  const activeBaseUrl = anthropicConfig.baseUrl ?? anthropicConfig.baseUrlResolved;
  return activeBaseUrl == null || isOfficialProviderBaseUrl(activeBaseUrl, "api.anthropic.com");
}

/**
 * Block-binding eligibility on every route: the direct Anthropic API (checked by
 * anthropicThinkingBlockBindingAvailable), or the `coder` route to an
 * anthropic-typed AI Gateway instance. The Coder AI Gateway forwards the beta
 * header and block_binding to such an instance's upstream (its Bedrock path
 * converts or strips both together). Live probe through dogfood (2026-10-15):
 * Opus/Sonnet/Haiku 5.5 and Fable 5.1 drop the stale block (200) instead of
 * a 400, and adding block_binding keeps the prompt cache. Without it, every
 * prefix change, such as an app restart that changes the MCP tool list, costs
 * each conversation a rejected request and a retry.
 */
function anthropicBlockBindingRouteAvailable(
  modelString: string,
  routeProvider: ProviderName | undefined,
  providersConfig: ProvidersConfigMap | null | undefined,
  muxProviderOptions: MuxProviderOptions | undefined
): boolean {
  if (routeProvider !== "coder") {
    return anthropicThinkingBlockBindingAvailable(
      modelString,
      routeProvider,
      providersConfig,
      muxProviderOptions
    );
  }
  // The backend's `providers.anthropic.disableBetaFeatures` (ZDR) is authoritative for
  // Coder Anthropic instances too (the coder provider has no opt-out of its own), and
  // a persisted request `false` must not override it: check both sources, as the
  // direct route does.
  return (
    providersConfig?.anthropic?.disableBetaFeatures !== true &&
    muxProviderOptions?.anthropic?.disableBetaFeatures !== true &&
    anthropicTypedCoderRoute(modelString, providersConfig)
  );
}

/**
 * Route-aware eligibility for Anthropic's `thinking: { type: "between_tools" }`.
 * It needs no beta header but must reach the API verbatim, which only
 * @ai-sdk/anthropic 4.0.67+ does: the direct `anthropic` route (a base URL proxy
 * forwards the body) and the `coder` route (Coder AI gateway, anthropic type).
 * Everything else fails closed: Bedrock pins an older @ai-sdk/anthropic, and custom providers
 * may validate the enum.
 * On the coder route only an instance whose type is exactly "anthropic" qualifies:
 * a bedrock-typed instance also speaks the Anthropic wire, but its upstream is
 * Bedrock, and any other or unknown type may reject the enum.
 */
export function anthropicBetweenToolsRouteAvailable(
  modelString: string,
  routeProvider: ProviderName | undefined,
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  // Each route checks the Anthropic origin itself: an `anthropic:` string on the built-in
  // provider, the canonical model inside anthropicTypedCoderRoute on Coder.
  if (routeProvider === "anthropic") {
    const anthropicConfig = providersConfig?.anthropic;
    return (
      modelString.startsWith("anthropic:") &&
      anthropicConfig != null &&
      !isCustomProviderConfig(anthropicConfig)
    );
  }
  return routeProvider === "coder" && anthropicTypedCoderRoute(modelString, providersConfig);
}

/**
 * Whether Anthropic's native web_fetch (a server tool) can go on this route (#2922). Only the
 * first-party API runs it: Vertex, Bedrock and Anthropic-compatible proxies (LiteLLM and
 * others) reject the whole request on the unknown tool type. Unlike between_tools, a proxy
 * that forwards fields verbatim is not enough, so a non-first-party base URL withholds it, and
 * the model gets Xum's own web_fetch instead. A `coder` instance typed exactly "anthropic"
 * forwards to the first-party API, so it keeps it.
 */
export function anthropicNativeWebFetchRouteAvailable(
  modelString: string,
  routeProvider: ProviderName | undefined,
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  const prefix = modelString.split(":", 1)[0];
  if (isCustomProviderConfig(providersConfig?.[prefix])) return false;
  if (routeProvider === "coder") return anthropicTypedCoderRoute(modelString, providersConfig);
  // No resolved route is the built-in provider; any other gateway transforms the request.
  return isBuiltInAnthropicRoute(routeProvider) && anthropicBaseUrlIsFirstParty(providersConfig);
}

function isBuiltInAnthropicRoute(routeProvider: ProviderName | undefined): boolean {
  return routeProvider === undefined || routeProvider === "anthropic";
}

/** True when the built-in Anthropic provider has no base URL or the first-party one. */
function anthropicBaseUrlIsFirstParty(
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  const anthropicConfig = providersConfig?.anthropic;
  const baseUrl = anthropicConfig?.baseUrlResolved ?? anthropicConfig?.baseUrl;
  return baseUrl == null || baseUrl.trim() === "" || isFirstPartyAnthropicBaseUrl(baseUrl);
}

/**
 * Whether a Claude model on the `coder` route reaches an instance whose type is
 * exactly "anthropic": a bedrock-typed instance also speaks the Anthropic wire,
 * but its upstream is Bedrock, and any other or unknown type may reject fields.
 */
function anthropicTypedCoderRoute(
  modelString: string,
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  if (
    !resolveOptionsCanonicalModel(modelString, providersConfig).startsWith("anthropic:") ||
    isCustomProviderConfig(providersConfig?.coder)
  ) {
    return false;
  }
  // A model routed onto Coder from its canonical id (anthropic:x) goes to the
  // instance canonicalRoutes selects, the same id the factory builds.
  const gatewayModelId = resolveCoderRouteGatewayModelId(modelString, providersConfig ?? null);
  return (
    gatewayModelId != null &&
    resolveCoderWireCanonicalModel(gatewayModelId, providersConfig?.coder)?.providerType ===
      "anthropic"
  );
}

/**
 * Whether a Coder request reaches Bedrock Mantle's OpenAI Responses wire.
 *
 * Bedrock Mantle keeps openai.<model> on the wire, which @ai-sdk/openai
 * does not classify as a reasoning model (it anchors on gpt-* and o* IDs) and
 * would drop the ENTIRE reasoning object (effort, summary, and pro mode).
 * Force the classification; Mantle rejects every reasoning.summary value
 * except "auto" with HTTP 400. Mantle is reachable through two Coder
 * instance types: bedrock (whose OpenAI-namespaced IDs already select the
 * Responses wire) and openai (Mantle speaks OpenAI Responses natively).
 * Key on the wire model ID's namespace, not the instance type alone, so
 * the real OpenAI upstream on an openai-typed instance keeps the SDK's
 * own detection and "detailed" summaries.
 */
function coderBedrockOpenAIWire(
  modelString: string,
  routeProvider: ProviderName | undefined,
  providersConfig: ProvidersConfigMap | null | undefined
): boolean {
  const coderWire =
    routeProvider === "coder"
      ? resolveOptionsCoderWire(modelString, providersConfig, routeProvider)
      : null;
  return (
    coderWire != null &&
    (coderWire.providerType === "bedrock" || coderWire.providerType === "openai") &&
    bedrockOpenAIModelId(coderWire.modelId) != null
  );
}

/**
 * Whether @ai-sdk/openai treats a bare model id as a reasoning model: the o-series,
 * and GPT-5 and later apart from the undotted chat variants (`gpt-5-chat-latest`).
 * The SDK drops the whole `reasoning` object for any other id, a mapped name's own
 * id (`team-sol`) included.
 */
function openaiSdkReasoningModel(modelId: string): boolean {
  const gpt = /^gpt-(\d+)(\.\d+)?(?:-(.+))?$/.exec(modelId);
  return (
    /^o\d+(?:-|$)/.test(modelId) ||
    (gpt != null && Number(gpt[1]) >= 5 && (gpt[2] != null || !gpt[3]?.startsWith("chat")))
  );
}

/**
 * The thinking fields of an OpenAI-wire request for one level.
 *
 * Model-aware: native-max models (the GPT-6 tiers and the GPT-5.6 family, see
 * openaiSupportsNativeMaxEffort) map ThinkingLevel "max" to the native "max"
 * effort; other OpenAI models keep the max -> "xhigh" downgrade. Use
 * capabilityModel so mapped aliases (mappedToModel) inherit their target's
 * native effort, and force the SDK's reasoning classification from it so the
 * alias's request reasons as its target's does. GPT-6 Luna and GPT-5.6 "off"
 * must be explicit "none" because omission defaults to medium; the other GPT-6
 * tiers instead clamp "off" to "low".
 */
function openaiReasoningOptions(
  capabilityModel: string,
  thinking: ThinkingLevel,
  isResponses: boolean,
  bedrockOpenAIWire: boolean
): Pick<
  OpenAIResponsesProviderOptions,
  "forceReasoning" | "reasoningEffort" | "reasoningSummary" | "include"
> {
  // Luna only supports Chat Completions function calls at effort none.
  // Xum turns are tool-driven, so keep tools working on this opt-in route;
  // Responses (the default) preserves the selected reasoning effort.
  const reasoningEffort =
    !isResponses && isGpt6LunaModel(capabilityModel)
      ? "none"
      : getOpenAIReasoningEffort(thinking, capabilityModel);
  const forceReasoning =
    bedrockOpenAIWire || openaiSdkReasoningModel(stripModelProviderPrefixes(capabilityModel));
  return {
    ...(forceReasoning && { forceReasoning: true }),
    ...(reasoningEffort && {
      reasoningEffort,
      ...(isResponses && {
        reasoningSummary: bedrockOpenAIWire ? ("auto" as const) : ("detailed" as const),
        // Include reasoning encrypted content to preserve reasoning context across conversation steps
        // Required when using reasoning models (gpt-5, o3, o4-mini) with tool calls
        // See: https://sdk.vercel.ai/providers/ai-sdk-providers/openai#responses-models
        include: ["reasoning.encrypted_content"],
      }),
    }),
  };
}

/**
 * OpenRouter's unified `reasoning` field for one level, or undefined to omit it.
 * The effort alone is enough: OpenRouter infers `enabled` from it, and returns the
 * reasoning tokens (which the UI shows) unless `exclude` asks it not to.
 * @see https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 */
function openRouterReasoning(
  capabilityModel: string,
  thinking: ThinkingLevel
): OpenRouterReasoningOptions["reasoning"] {
  // Kimi K3 always reasons and supports only the max reasoning effort. Send it
  // explicitly: without an effort OpenRouter falls back to its default (medium),
  // which the model does not support.
  const effort = isKimiK3Model(capabilityModel) ? "max" : OPENROUTER_REASONING_EFFORT[thinking];
  return effort ? { effort } : openRouterOffReasoning(capabilityModel);
}

/**
 * OpenRouter's "off" for one model, or undefined to omit `reasoning`. Claude turns
 * reasoning off with `enabled: false` (it rejects effort "none"); a model whose own
 * API takes effort "none" gets it, which OpenRouter documents as disabling reasoning
 * entirely. Omitting `reasoning` would leave a model that thinks by default thinking.
 */
function openRouterOffReasoning(capabilityModel: string): OpenRouterReasoningOptions["reasoning"] {
  if (stripModelProviderPrefixes(capabilityModel).startsWith("claude-")) {
    // Models that cannot turn thinking off keep their default (the policy offers no "off").
    return anthropicRejectsDisabledThinking(capabilityModel) ? undefined : { enabled: false };
  }
  return getOpenAIReasoningEffort("off", capabilityModel) === "none" ||
    isDeepSeekV4Model(capabilityModel)
    ? { effort: "none" }
    : undefined;
}

/**
 * TrustedRouter's `reasoning_effort` for one level, or undefined to omit it. Its model list
 * names the efforts each model takes, and its docs ask not to send others. So only the
 * families Xum knows get one, from that list; every other model runs at its own default.
 * @see https://trustedrouter.com/docs
 */
function trustedRouterReasoningEffort(
  capabilityModel: string,
  thinking: ThinkingLevel
): string | undefined {
  const model = stripModelProviderPrefixes(capabilityModel);
  if (model.startsWith("claude-")) {
    if (thinking === "off") return trustedRouterClaudeOffEffort(model);
    const effort = getAnthropicEffort(thinking, capabilityModel);
    // Haiku's efforts end at high there, on every generation.
    return model.startsWith("claude-haiku-") && effort !== "low" && effort !== "medium"
      ? "high"
      : effort;
  }
  if (/^gpt-(?:[5-9]|oss-)/.test(model)) return getOpenAIReasoningEffort(thinking, capabilityModel);
  if (/^gemini-(?:2\.5|[34])/.test(model)) {
    // Gemini 2.5 has a token budget and no level: the effort is mapped to one there.
    const config = geminiThinkingConfig(model, thinking);
    return config?.thinkingLevel ?? (config && OPENROUTER_REASONING_EFFORT[thinking]);
  }
  if (isGrokFrontierModel(model)) return xaiReasoningEffort(capabilityModel, thinking);
  if (isMuseWonderModel(model)) return thinking === "off" ? "low" : thinking;
  // DeepSeek V4 takes only high and max there, and has no "none".
  if (isDeepSeekV4Model(model)) {
    return thinking === "off" ? undefined : thinking === "max" ? "max" : "high";
  }
  if (isKimiK3Model(model)) return "max";
  return isGlm53Model(model) ? glm53ReasoningEffort(thinking) : undefined;
}

/**
 * "Off" for a Claude model on TrustedRouter: "none" for the models that think unless told not to
 * and accept it. The others do not think without an effort, or cannot stop thinking.
 */
function trustedRouterClaudeOffEffort(model: string): "none" | undefined {
  return anthropicThinksUnlessDisabled(model) || /^claude-(?:opus|sonnet)-5(?:-\d{8})?$/.test(model)
    ? "none"
    : undefined;
}

/** A frontier Grok's reasoning effort for one level; undefined for other xAI models. */
function xaiReasoningEffort(
  capabilityModel: string,
  thinking: ThinkingLevel
): XaiProviderOptions["reasoningEffort"] {
  if (!isGrokFrontierModel(capabilityModel)) return undefined;
  // Grok 4.6/4.7 support native xhigh effort; Grok 4.5 tops out at high.
  if (thinking === "xhigh" || thinking === "max") {
    return grokSupportsNativeXhigh(capabilityModel) ? "xhigh" : "high";
  }
  return thinking === "off" ? "low" : thinking;
}

/**
 * The reasoning effort an OpenAI model takes through an OpenAI-compatible gateway
 * (Copilot). capabilityModel keeps mapped aliases consistent with raw ids on the
 * same route. Copilot's Chat Completions upstream has not published native-max or
 * explicit-none support, so degrade native-max models' (the GPT-6 tiers and
 * GPT-5.6) "max" to xhigh (the older top effort) and "none" back to omission
 * instead of risking a rejection. Explicit Copilot IDs (another origin) gain the
 * tier only; don't reinterpret their reasoning capabilities.
 */
function copilotReasoningEffort(
  origin: string,
  capabilityModel: string,
  thinking: ThinkingLevel
): string | undefined {
  if (origin !== "openai") return undefined;
  const nativeReasoningEffort = getOpenAIReasoningEffort(thinking, capabilityModel);
  return nativeReasoningEffort === "max"
    ? "xhigh"
    : nativeReasoningEffort === "none"
      ? undefined
      : nativeReasoningEffort;
}

/**
 * Build provider-specific options for AI SDK based on thinking level
 *
 * This function configures provider-specific options for supported providers:
 * 1. Enable reasoning traces (transparency into model's thought process)
 * 2. Set reasoning level (control depth of reasoning based on task complexity)
 * 3. Enable parallel tool calls (allow concurrent tool execution)
 * 4. Keep provider-specific request knobs consistent with Xum's explicit history model
 *
 * @param modelString - Full model string (e.g., "anthropic:claude-opus-4-1")
 * @param thinkingLevel - Unified thinking level (must be pre-clamped via enforceThinkingPolicy)
 * @param messages - Conversation history being sent to the provider
 * @param _lostResponseIds - Reserved for OpenAI response-state recovery filtering
 * @param muxProviderOptions - Optional provider overrides from config
 * @param workspaceId - Optional for non-OpenAI providers
 * @param openaiTruncationMode - Optional truncation mode for OpenAI responses (auto/disabled)
 * @param providersConfig - Optional providers config for mapped model capability detection
 * @param routeProvider - Optional route provider (gateway/direct) for SDK format selection
 * @param promptCacheScope - Optional stable project-scoped cache routing key
 * @param reasoningMode - Optional OpenAI Responses reasoning mode
 * @returns Provider options object for AI SDK
 */
export function buildProviderOptions(
  modelString: string,
  thinkingLevel: ThinkingLevel,
  messages?: MuxMessage[],
  _lostResponseIds?: (id: string) => boolean,
  muxProviderOptions?: MuxProviderOptions,
  workspaceId?: string, // Optional for non-OpenAI providers
  openaiTruncationMode?: OpenAIResponsesProviderOptions["truncation"],
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName,
  promptCacheScope?: string,
  reasoningMode?: OpenAIReasoningMode
): ProviderOptions {
  // Caller is responsible for enforcing thinking policy before calling this function.
  // agentSession.ts is the canonical enforcement point.
  // Parse origin from normalized model string
  const normalizedModel = resolveOptionsCanonicalModel(modelString, providersConfig, routeProvider);
  const [origin, modelName] = normalizedModel.split(":", 2);

  if (!origin || !modelName) {
    log.debug("buildProviderOptions: No origin or model name found, returning empty");
    return {};
  }

  const providerOptionsNamespaceKey = resolveProviderOptionsNamespaceKey(origin, routeProvider);

  // SDK payload-family selection: passthrough gateways use origin payloads,
  // while transforming gateways use the route provider's payload schema.
  const formatProvider =
    providerOptionsNamespaceKey === resolveProviderOptionsNamespaceKey(origin)
      ? origin
      : (routeProvider ?? origin);

  // Fast mode follows the actual route/wire, not capability aliases or thinking.
  // Ultrafast (and Flex on GPT-6.2 and GPT-6.3 Astra) is additionally model-gated;
  // unsupported models drop the tier.
  const requestedServiceTier = muxProviderOptions?.openai?.serviceTier;
  const serviceTierRouteOptions = {
    providersConfig,
    resolvedRouteProvider: routeProvider === origin ? "direct" : routeProvider,
    openaiWireFormat: muxProviderOptions?.openai?.wireFormat,
  };
  const serviceTier =
    requestedServiceTier != null &&
    openaiServiceTierAvailable(modelString, serviceTierRouteOptions) &&
    openaiModelSupportsServiceTier(modelString, requestedServiceTier, serviceTierRouteOptions)
      ? requestedServiceTier
      : undefined;

  // Resolve aliases to their base model for capability detection while keeping
  // the original modelString for provider routing and metadata lookups.
  // Custom-provider model entries (mappedToModel aliases) live under the raw
  // custom prefix; the wire-remapped identity above is only for namespace and
  // payload-format selection, so metadata must resolve from the raw identity.
  // Coder strings likewise resolve from the raw identity whenever the instance
  // type maps them to an upstream model: the wire identity keeps Bedrock's
  // openai.<model> namespace, which the GPT-6 effort matchers miss. A canonical
  // model routed onto Coder keeps its own identity, not the instance's wire.
  const rawPrefixForMetadata = modelString.slice(0, Math.max(modelString.indexOf(":"), 0));
  const rawPrefixConfig = providersConfig?.[rawPrefixForMetadata];
  const metadataModel =
    isCustomProviderConfig(rawPrefixConfig) ||
    resolveCoderGatewayMetadataModel(modelString, providersConfig) != null
      ? modelString
      : resolveOptionsCanonicalModel(modelString, providersConfig);
  const capabilityModel = resolveModelForMetadata(metadataModel, providersConfig ?? null);
  const [, resolvedCapabilityModelName] = capabilityModel.split(":", 2);
  const capModelName = resolvedCapabilityModelName || modelName;
  // Sonnet 5.5 "off" is `between_tools` only for the Anthropic payload on an eligible
  // route and with the effort pinned; elsewhere it runs as "low" adaptive. The turn
  // path already resolved this; the pass covers headless callers (e.g. compaction).
  // Claude on Bedrock resolves its rules from the canonical id (see
  // bedrockClaudeCapabilityModel), the "off" clamp included.
  const bedrockClaudeModel = bedrockClaudeCapabilityModel(formatProvider, capabilityModel);
  const effectiveThinking = resolveBetweenToolsThinkingLevel(
    bedrockClaudeModel ?? capabilityModel,
    thinkingLevel,
    formatProvider === "anthropic" &&
      anthropicBetweenToolsRouteAvailable(modelString, routeProvider, providersConfig),
    assistantThinkingLevels(messages ?? [])
  );

  log.debug("buildProviderOptions", {
    modelString,
    origin,
    routeProvider,
    providerOptionsNamespaceKey,
    formatProvider,
    modelName,
    capabilityModel,
    capModelName,
    thinkingLevel,
  });

  // Build Anthropic-specific options
  if (formatProvider === "anthropic") {
    // Anthropic prompt caching is already applied on Xum's manual cache markers
    // (cached system message, conversation tail, last tool) deeper in the
    // request pipeline. Do not also send top-level cacheControl here: the SDK
    // serializes it to a top-level cache_control block, which adds an extra
    // breakpoint on direct Anthropic requests.

    const shape = resolveAnthropicThinkingShape(capabilityModel, capModelName, effectiveThinking);
    // Replayed history is not yet append-only (model-only tool-result fields are
    // stripped before replay), which invalidates later thinking blocks on models
    // that bind them to the prefix. Ask the API to drop those blocks instead of
    // rejecting the whole request.
    const blockBinding =
      shape.thinking?.type === "adaptive" &&
      shape.thinking.summarized &&
      anthropicBindsThinkingToPrefix(capabilityModel) &&
      anthropicBlockBindingRouteAvailable(
        modelString,
        routeProvider,
        providersConfig,
        muxProviderOptions
      )
        ? ({ prefixMismatchBehavior: "drop_block" } as const)
        : undefined;
    const thinking: AnthropicProviderOptions["thinking"] =
      shape.thinking?.type === "adaptive"
        ? shape.thinking.summarized
          ? { type: "adaptive", display: "summarized", ...(blockBinding && { blockBinding }) }
          : { type: "adaptive" }
        : shape.thinking;

    log.debug("buildProviderOptions: Anthropic config", {
      effort: shape.effort,
      thinking,
      thinkingLevel: effectiveThinking,
    });

    const options = {
      anthropic: {
        disableParallelToolUse: false, // Always enable concurrent tool execution
        sendReasoning: true, // Include reasoning traces in requests sent to the model
        ...(thinking && { thinking }),
        ...(shape.effort && { effort: shape.effort }),
      },
    } satisfies { anthropic: AnthropicProviderOptions };
    log.debug("buildProviderOptions: Returning Anthropic options", options);
    return options;
  }

  // A google-typed Coder instance fronts Gemini's OpenAI compatibility layer,
  // which ignores reasoning_effort for thoughts (they need include_thoughts)
  // and rejects it alongside thinking_config. The factory's compatible client
  // copies this namespace's extra_body into the request verbatim.
  if (
    formatProvider === "openai" &&
    isCoderGoogleWire(modelString, providersConfig, routeProvider)
  ) {
    const thinkingConfig = geminiThinkingConfig(capModelName, effectiveThinking);
    const options = {
      [CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE]: thinkingConfig
        ? {
            extra_body: {
              google: {
                thinking_config: {
                  include_thoughts: thinkingConfig.includeThoughts,
                  thinking_level: thinkingConfig.thinkingLevel,
                  thinking_budget: thinkingConfig.thinkingBudget,
                },
              },
            },
          }
        : {},
    };
    log.debug("buildProviderOptions: Coder Google options", options);
    return options;
  }

  // Build OpenAI-specific options
  if (formatProvider === "openai") {
    // Xum always sends the latest conversation history explicitly. OpenAI's
    // previous_response_id is an alternative state-management path, not an additive one.
    // Chaining it on top of explicit history double-counts prior turns and caused GPT-5.4
    // requests to hit context_exceeded far below the documented native window.

    // Prompt cache key: prefer a unique project-scoped routing key over the
    // workspace-scoped fallback so sibling workspaces (parent + subagents) on
    // the same project share OpenAI's server-side KV cache without colliding
    // with unrelated repos that happen to share the same basename.
    const cacheScope = promptCacheScope ?? workspaceId;
    const promptCacheKey = cacheScope ? `mux-v1-${cacheScope}` : undefined;

    const wireFormat = muxProviderOptions?.openai?.wireFormat ?? "responses";
    const store = muxProviderOptions?.openai?.store;
    const isResponses = wireFormat === "responses";
    const routeIsDirect = routeProvider == null || routeProvider === origin;
    const shouldUseProMode =
      isResponses &&
      reasoningMode === "pro" &&
      (routeIsDirect
        ? openaiSupportsProMode(capabilityModel)
        : routeProvider === "coder" &&
          // The route-aware gate preserves scoped aliases without treating an
          // alias's capability identity as the Coder instance's wire type.
          openaiProModeAvailable(modelString, {
            providersConfig,
            resolvedRouteProvider: routeProvider,
          }));
    const cyberAccessProgram =
      isResponses && reasoningMode === "cyber"
        ? openaiCyberAccessProgram(modelString, {
            providersConfig,
            resolvedRouteProvider: routeProvider === origin ? "direct" : routeProvider,
            openaiWireFormat: muxProviderOptions?.openai?.wireFormat,
          })
        : undefined;
    const truncationMode = openaiTruncationMode ?? "disabled";
    const reasoning = openaiReasoningOptions(
      capabilityModel,
      effectiveThinking,
      isResponses,
      coderBedrockOpenAIWire(modelString, routeProvider, providersConfig)
    );

    log.debug("buildProviderOptions: OpenAI config", {
      reasoning,
      thinkingLevel: effectiveThinking,
      historyMessages: messages?.length ?? 0,
      promptCacheKey,
      reasoningMode: shouldUseProMode ? "pro" : undefined,
      cyberAccessProgram,
      truncation: truncationMode,
      wireFormat,
    });

    const options = {
      openai: {
        parallelToolCalls: true, // Always enable concurrent tool execution
        ...(serviceTier != null && { serviceTier }),
        ...(store != null && { store }), // ZDR: pass store flag through to OpenAI SDK
        ...(isResponses && {
          // Default to disabled; allow auto truncation for compaction to avoid context errors
          truncation: truncationMode,
          // Pro mode is a native Responses option in @ai-sdk/openai 4.0.11.
          // Direct OpenAI and Coder Responses forward it; Codex OAuth strips it.
          ...(shouldUseProMode && { reasoningMode: "pro" as const }),
          // Private per-call key the SDK ignores; providerModelFactory serializes
          // it as access_programs.cyber on direct OpenAI only.
          ...(cyberAccessProgram != null && { cyberAccessProgram }),
          // Stable prompt cache key to improve OpenAI cache hit rates
          // See: https://sdk.vercel.ai/providers/ai-sdk-providers/openai#responses-models
          ...(promptCacheKey && { promptCacheKey }),
        }),
        // Chat Completions gets the same stable routing key only for the GPT-6
        // tiers on the direct official OpenAI API (the stricter explicit-caching
        // gate). The broader legacy Responses behavior above stays unchanged.
        ...(!isResponses &&
          promptCacheKey &&
          openaiExplicitPromptCachingAvailable(
            modelString,
            routeProvider,
            providersConfig ?? null,
            {
              openaiWireFormat: wireFormat,
            }
          ) && { promptCacheKey }),
        ...reasoning,
      },
    } satisfies { openai: OpenAIResponsesProviderOptions };
    log.info("buildProviderOptions: Returning OpenAI options", options);
    return options;
  }

  // Build Google-specific options (Gemini API and Vertex AI share the Gemini payload)
  if (isGoogleFamilyProvider(formatProvider)) {
    const thinkingConfig = geminiThinkingConfig(capModelName, effectiveThinking);
    const googleOptions = { thinkingConfig } satisfies GoogleGenerativeAIProviderOptions;
    const options =
      formatProvider === "google-vertex"
        ? { googleVertex: googleOptions }
        : { google: googleOptions };
    log.debug("buildProviderOptions: Google options", options);
    return options;
  }

  const directReasoningBuilder = DIRECT_REASONING_BUILDERS[formatProvider];
  if (Object.hasOwn(DIRECT_REASONING_BUILDERS, formatProvider) && directReasoningBuilder) {
    const options = directReasoningBuilder(capabilityModel, effectiveThinking);
    log.debug("buildProviderOptions: Returning direct provider options", {
      formatProvider,
      options,
    });
    return options;
  }

  // Build OpenRouter-specific options
  if (formatProvider === "openrouter") {
    const reasoning = openRouterReasoning(capabilityModel, effectiveThinking);
    log.debug("buildProviderOptions: OpenRouter config", {
      reasoning,
      thinkingLevel: effectiveThinking,
    });

    // OpenRouter spreads this namespace directly into the HTTP body.
    if (reasoning || serviceTier != null) {
      const options = {
        openrouter: {
          ...(serviceTier != null && { service_tier: serviceTier }),
          ...(reasoning && { reasoning }),
        },
      } satisfies { openrouter: OpenRouterReasoningOptions };
      log.debug("buildProviderOptions: Returning OpenRouter options", options);
      return options;
    }

    // No reasoning config needed when thinking is off
    log.debug("buildProviderOptions: OpenRouter (thinking off, no provider options)");
    return {};
  }

  // Build TrustedRouter-specific options
  if (formatProvider === "trustedrouter") {
    const reasoningEffort = trustedRouterReasoningEffort(capabilityModel, effectiveThinking);
    log.debug("buildProviderOptions: TrustedRouter config", { reasoningEffort });
    return reasoningEffort ? { trustedrouter: { reasoningEffort } } : {};
  }

  // Build xAI-specific options
  if (formatProvider === "xai") {
    // serviceTier is applied by providerModelFactory's fetch wrapper because the
    // current xAI AI SDK provider does not expose service_tier as a typed option.
    const {
      serviceTier: _serviceTier,
      searchParameters,
      store,
      ...overrides
    } = muxProviderOptions?.xai ?? {};
    const isGrokFrontier = isGrokFrontierModel(capabilityModel);
    const reasoningEffort = xaiReasoningEffort(capabilityModel, effectiveThinking);

    const defaultSearchParameters: XaiProviderOptions["searchParameters"] = {
      mode: "auto",
      returnCitations: true,
    };

    // Frontier Grok Responses: always prefer store=false.
    // Xum already resends full history explicitly and persists encrypted reasoning
    // client-side, so server storage is unnecessary. Forcing store=false means ZDR
    // and non-ZDR orgs share one code path and one quality bar (no settings surface).
    // Explicit muxProviderOptions.xai.store still wins for tests/escapes.
    const effectiveStore = isGrokFrontier ? (store ?? false) : store;

    const options = {
      xai: {
        ...overrides,
        ...(reasoningEffort != null && { reasoningEffort }),
        ...(effectiveStore != null && { store: effectiveStore }),
        // Frontier Grok uses xAI's modern Responses tools; getToolsForModel translates
        // legacy Live Search settings instead of sending deprecated search_parameters.
        ...(!isGrokFrontier && {
          searchParameters: searchParameters ?? defaultSearchParameters,
        }),
      },
    } satisfies { xai: XaiBuiltProviderOptions };
    log.debug("buildProviderOptions: Returning xAI options", options);
    return options;
  }

  if (
    (origin === "openai" && formatProvider !== origin) ||
    (providerOptionsNamespaceKey === "github-copilot" && serviceTier != null)
  ) {
    const reasoningEffort = copilotReasoningEffort(origin, capabilityModel, effectiveThinking);
    if (!reasoningEffort && serviceTier == null) {
      log.debug(
        "buildProviderOptions: OpenAI-compatible gateway (thinking off, no provider options)",
        {
          formatProvider,
          origin,
          routeProvider,
          providerOptionsNamespaceKey,
        }
      );
      return {};
    }

    const options = {
      "github-copilot": {
        ...(reasoningEffort && { reasoningEffort }),
        ...(serviceTier != null && { serviceTier }),
      },
    } satisfies { "github-copilot": OpenAICompatibleGatewayProviderOptions };
    log.debug("buildProviderOptions: Returning OpenAI-compatible gateway options", options);
    return options;
  }

  // Claude on Bedrock gets the same per-model thinking shape as the direct route
  // (#5839); without it the level picker did nothing there.
  if (bedrockClaudeModel != null) {
    const options = buildBedrockClaudeOptions(
      resolveAnthropicThinkingShape(
        bedrockClaudeModel,
        bedrockClaudeModel.slice("anthropic:".length),
        effectiveThinking
      )
    );
    log.debug("buildProviderOptions: Returning Bedrock options", options);
    return options;
  }

  // No provider-specific options for unsupported providers
  log.debug("buildProviderOptions: Unsupported format provider", {
    formatProvider,
    origin,
    routeProvider,
    providerOptionsNamespaceKey,
  });
  return openaiCompatibleGlm53Options(rawPrefixConfig, capabilityModel, effectiveThinking);
}

/**
 * Custom OpenAI-compatible endpoints get no reasoning field by default, since a
 * strict server may reject unknown fields. GLM 5.3's chat template runs at max
 * effort unless reasoning_effort is exactly "low" or "high", so a model Xum
 * recognizes as GLM 5.3 (by id or mappedToModel) gets it. Every OpenAI-compatible
 * chat model reads the `openaiCompatible` key, whatever the custom provider's id.
 */
function openaiCompatibleGlm53Options(
  providerConfig: ProvidersConfigMap[string] | undefined,
  capabilityModel: string,
  thinking: ThinkingLevel
): ProviderOptions {
  if (
    !isCustomProviderConfig(providerConfig) ||
    providerConfig.providerType !== "openai-compatible" ||
    !isGlm53Model(capabilityModel)
  ) {
    return {};
  }
  const options = {
    openaiCompatible: { reasoningEffort: glm53ReasoningEffort(thinking) },
  } satisfies { openaiCompatible: OpenAICompatibleLanguageModelChatOptions };
  log.debug("buildProviderOptions: Returning OpenAI-compatible GLM 5.3 options", options);
  return options;
}

// ---------------------------------------------------------------------------
// Per-request HTTP headers
// ---------------------------------------------------------------------------

/** Header value for Anthropic 1M context beta */
export const ANTHROPIC_1M_CONTEXT_HEADER = "context-1m-2025-08-07";

/**
 * HTTP header sent on AI requests for workspace-level observability.
 * The JS symbol can stay Xum-branded; the wire value remains X-Mux-Workspace-Id
 * so existing correlation pipelines keep matching.
 */
export const MUX_WORKSPACE_ID_HEADER = "X-Mux-Workspace-Id";

const HTTP_HEADER_VALUE_SAFE_PATTERN = /^[\t\x20-\x7E\x80-\xFF]+$/;

/**
 * Encode workspace IDs that contain non-header-safe bytes.
 *
 * Legacy workspace IDs may include non-Latin-1 characters (e.g., emoji from
 * project/workspace names). Fetch rejects such header values, which would abort
 * the request before it reaches the provider. We keep safe IDs unchanged for
 * readability and encode unsafe ones into a stable URL-safe base64 form.
 */
function toWorkspaceHeaderValue(workspaceId: string): string {
  if (HTTP_HEADER_VALUE_SAFE_PATTERN.test(workspaceId)) {
    return workspaceId;
  }

  return `b64:${Buffer.from(workspaceId, "utf8").toString("base64url")}`;
}

/**
 * The session header name of the custom provider in `modelString` (custom
 * providers are always their own direct route). Names that fail validation (a
 * hand-edited providers.jsonc) are skipped, so they never replace credentials
 * or make fetch reject the request.
 */
function resolveSessionHeaderName(
  modelString: string,
  providersConfig: ProvidersConfigMap | null | undefined
): string | null {
  const providerConfig = providersConfig?.[modelString.split(":", 1)[0]];
  const name = isCustomProviderConfig(providerConfig) ? providerConfig.sessionHeader : undefined;
  return name != null && sessionHeaderNameError(name) == null ? name : null;
}

/**
 * Build per-request HTTP headers for provider-specific features.
 *
 * These flow through streamText({ headers }) to the provider SDK, which merges
 * them with provider-creation-time headers via combineHeaders(). This is the
 * single injection site for headers like the workspace correlation header and
 * Anthropic's 1M context beta header, regardless of direct vs gateway routing.
 */
export function buildRequestHeaders(
  modelString: string,
  muxProviderOptions?: MuxProviderOptions,
  workspaceId?: string,
  providersConfig?: ProvidersConfigMap | null,
  routeProvider?: ProviderName
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};

  if (workspaceId != null) {
    headers[MUX_WORKSPACE_ID_HEADER] = toWorkspaceHeaderValue(workspaceId);
    const sessionHeader = resolveSessionHeaderName(modelString, providersConfig);
    if (sessionHeader != null) {
      headers[sessionHeader] = headers[MUX_WORKSPACE_ID_HEADER];
    }
  }

  const normalized = resolveOptionsCanonicalModel(modelString, providersConfig, routeProvider);
  const [origin] = normalized.split(":", 2);

  // 1M context header — only when origin supports it AND route is passthrough (or direct)
  const routePassesHeaders =
    origin != null && resolveProviderOptionsNamespaceKey(origin, routeProvider) === origin;

  if (
    origin === "anthropic" &&
    routePassesHeaders &&
    // Wire origin gates WHICH header can be attached; capability is
    // evaluated on the RAW identity. The wire-canonical string mangles
    // metadata-divergent instances (coder:bedrock/anthropic.claude-* becomes
    // anthropic:anthropic.claude-*, which the anchored Claude patterns
    // reject), while the raw string resolves through the provider-type-aware
    // metadata identity — matching the UI/compaction gates AND the raw-keyed
    // per-model 1M intent toggles.
    isAnthropic1MEffectivelyEnabled(modelString, muxProviderOptions, providersConfig)
  ) {
    headers["anthropic-beta"] = ANTHROPIC_1M_CONTEXT_HEADER;
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}
