/**
 * Centralized model metadata. Update model versions here and everywhere else will follow.
 */

import { formatModelDisplayName } from "../utils/ai/modelDisplay";

type ModelProvider =
  | "anthropic"
  | "openai"
  | "google"
  | "xai"
  | "meta"
  | "deepseek"
  | "moonshotai"
  | "zai";

interface KnownModelDefinition {
  /** Provider identifier used by SDK factories */
  provider: ModelProvider;
  /** Provider-specific model name (no provider prefix) */
  providerModelId: string;
  /**
   * Aliases that should resolve to this model. User-facing family aliases are
   * pinned by family (not exact id) in knownModels.test.ts, so moving one to a
   * newer tier of the same family needs no test change.
   */
  aliases?: string[];
  /** Preload tokenizer encodings at startup */
  warm?: boolean;
  /** Optional tokenizer override for ai-tokenizer */
  tokenizerOverride?: string;
}

interface KnownModel extends KnownModelDefinition {
  /** Full model id string in the format provider:model */
  id: `${ModelProvider}:${string}`;
}

// Model definitions. Note we avoid listing legacy models here. These represent the focal models
// of the community.
const MODEL_DEFINITIONS = {
  // Claude Fable 5.2 - Mythos-class model (a tier above Opus), released November 9,
  // 2026 as the successor to Fable 5.1 (the generally-available safeguarded variant).
  // $8/M input, $40/M output (20% below Fable 5.1), cache reads still 0.025x input.
  // API id `claude-fable-5-2`; Fable 5.1 and Fable 5 stay usable as the custom model
  // strings `anthropic:claude-fable-5-1` and `anthropic:claude-fable-5`.
  // https://platform.claude.com/docs/en/models/fable-5-2/overview
  FABLE: {
    provider: "anthropic",
    providerModelId: "claude-fable-5-2",
    aliases: ["fable"],
    warm: true,
    // Fable/Mythos use the newer Opus 4.7+ tokenizer, which isn't published upstream;
    // reuse Opus 4.5 (the newest Anthropic tokenizer in ai-tokenizer) for approximate
    // counting. Anthropic says the newer tokenizer produces ~30% more tokens for the
    // same text, so real usage can run ~1.0-1.3x higher than this estimate.
    tokenizerOverride: "anthropic/claude-opus-4.5",
  },
  // Claude Mythos 5.2 - released November 9, 2026 alongside Fable 5.2 as its
  // restricted-access, safeguards-lifted twin, with identical specs and pricing ($8/M
  // input, $40/M output, 0.025x-input cache reads). Available only to organizations
  // verified through Anthropic's verification programs (no self-serve sign-up).
  // API id `claude-mythos-5-2`; Mythos 5.1 and Mythos 5 stay usable as the custom model
  // strings `anthropic:claude-mythos-5-1` and `anthropic:claude-mythos-5`.
  // https://platform.claude.com/docs/en/models/mythos-5-2/overview
  // Not warmed: most users cannot access it, and its tokenizer override is already
  // warmed via FABLE.
  MYTHOS: {
    provider: "anthropic",
    providerModelId: "claude-mythos-5-2",
    aliases: ["mythos"],
    // Same tokenizer situation as FABLE above: reuse Opus 4.5 for
    // approximate counting; real usage can run ~1.0-1.3x higher.
    tokenizerOverride: "anthropic/claude-opus-4.5",
  },
  // Claude Opus 5.5 - released September 22, 2026, successor to Opus 5. $4/M input,
  // $20/M output, 20% below Opus 5. API id `claude-opus-5-5`; Opus 5 stays usable
  // as the custom model string `anthropic:claude-opus-5`. Unlike Opus 5, thinking
  // cannot be disabled (see anthropicRejectsDisabledThinking).
  OPUS: {
    provider: "anthropic",
    providerModelId: "claude-opus-5-5",
    aliases: ["opus"],
    warm: true,
    // Opus 5.5 uses the newer Opus 4.7+ tokenizer (~30% more tokens for the same text),
    // which isn't published upstream; reuse Opus 4.5 for approximate counting. Real
    // usage can run ~1.0-1.3x higher than this estimate (same situation as FABLE above).
    tokenizerOverride: "anthropic/claude-opus-4.5",
  },
  // Claude Sonnet 5.5 - released September 28, 2026, successor to Sonnet 5 at the same
  // pricing ($2/M input, $10/M output). API id `claude-sonnet-5-5`; Sonnet 5 stays usable as
  // the custom model string `anthropic:claude-sonnet-5`. Unlike Sonnet 5, thinking cannot be
  // disabled: "off" maps to `between_tools` (see anthropicSupportsBetweenToolsThinking). The
  // bare `sonnet` alias tracks the latest Sonnet tier.
  SONNET: {
    provider: "anthropic",
    providerModelId: "claude-sonnet-5-5",
    aliases: ["sonnet"],
    warm: true,
    // Sonnet 5.5 keeps Sonnet 5's updated tokenizer, which isn't published upstream;
    // reuse Sonnet 4.5 for approximate counting. Real usage can run ~1.0-1.35x higher than this
    // estimate depending on content type.
    tokenizerOverride: "anthropic/claude-sonnet-4.5",
  },
  // Claude Haiku 5.5 - released October 7, 2026, successor to Haiku 4.5. Tiered pricing:
  // $0.10/M input, $0.50/M output up to 100K prompt tokens, 5x above. API id
  // `claude-haiku-5-5`; Haiku 4.5 stays usable as the custom model string
  // `anthropic:claude-haiku-4-5`. Unlike Haiku 4.5 it uses adaptive thinking only
  // (`budget_tokens` returns 400), but it still accepts `disabled` at effort high or
  // below, so "off" stays available.
  HAIKU: {
    provider: "anthropic",
    providerModelId: "claude-haiku-5-5",
    aliases: ["haiku"],
    // Haiku 5.5 uses the newer Claude 4.7+ tokenizer (~30% more tokens than Haiku 4.5 for
    // the same text), which isn't published upstream; reuse Opus 4.5 for approximate
    // counting (same situation as OPUS above).
    tokenizerOverride: "anthropic/claude-opus-4.5",
  },
  // GPT-6.2 Sol - released November 17, 2026, successor to GPT-6.1 Sol at the same
  // Standard pricing ($2/M input, $10/M output, $0.10/M cache reads). Like Astra, it
  // cannot disable reasoning. Keep the durable gpt/sol aliases on the latest Sol tier
  // without moving users to the more expensive Astra tier. GPT-6.1 Sol stays usable as
  // the custom model string `openai:gpt-6.1-sol`. OpenAI GPT models older than GPT-6
  // (and GPT-6 Sol) are no longer supported: Pro reasoning mode on the GPT-6 tiers
  // supersedes the separate gpt-5.5-pro model id.
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  GPT: {
    provider: "openai",
    providerModelId: "gpt-6.2-sol",
    aliases: ["gpt", "sol"],
    warm: true,
    // GPT-6's tokenizer is not published upstream; reuse gpt-5 for approximate counting.
    tokenizerOverride: "openai/gpt-5",
  },
  // GPT-6 Luna - the latest cost-efficient tier, released September 22, 2026.
  GPT_6_LUNA: {
    provider: "openai",
    providerModelId: "gpt-6-luna",
    aliases: ["luna"],
    tokenizerOverride: "openai/gpt-5",
  },
  // GPT-6.3 Astra - released December 11, 2026, successor to GPT-6.2 Astra at the same
  // Standard pricing ($8/M input, $40/M output). Astra stays a separate frontier-tier
  // choice rather than taking over `gpt`, which stays on GPT-6.2 Sol (there is no
  // GPT-6.3 Sol). The version alias follows the version, as `grok-4.7` did: GPT-6.2
  // Astra stays usable as the custom model string `openai:gpt-6.2-astra`. Not warmed:
  // its tokenizer override is already warmed via GPT.
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  GPT_6_ASTRA: {
    provider: "openai",
    providerModelId: "gpt-6.3-astra",
    aliases: ["astra", "gpt-6.3-astra"],
    // GPT-6 tokenizer not published upstream; reuse gpt-5 for approximate counting.
    tokenizerOverride: "openai/gpt-5",
  },
  // Gemini 3.1 Pro supersedes Gemini 3 Pro; keep bare aliases pointed at the latest Pro tier.
  GEMINI_31_PRO: {
    provider: "google",
    providerModelId: "gemini-3.1-pro-preview",
    aliases: ["gemini", "gemini-pro"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Gemini Flash alias tracks the latest stable Flash tier (3.8 Flash, GA September 2, 2026).
  // Older Flash tiers stay usable as custom model strings (e.g. `google:gemini-3.7-flash`).
  GEMINI_FLASH: {
    provider: "google",
    providerModelId: "gemini-3.8-flash",
    aliases: ["gemini-flash"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Gemini 4 Argon - Google's flagship reasoning model, GA on the paid Gemini API on
  // October 13, 2026 (stable ID `gemini-4-argon`; not on the free tier). See
  // models-extra for limits and pricing.
  GEMINI_4_ARGON: {
    provider: "google",
    providerModelId: "gemini-4-argon",
    aliases: ["argon", "gemini-argon", "gemini-4"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Gemini 4 Carbon - GA on the paid Gemini API and Vertex AI on November 10, 2026
  // (stable ID `gemini-4-carbon`; not on the free tier). `gemini-4` stays on Argon, which
  // Google recommends for most work. See models-extra for limits and pricing.
  GEMINI_4_CARBON: {
    provider: "google",
    providerModelId: "gemini-4-carbon",
    aliases: ["carbon", "gemini-carbon"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Gemini 4 Neon - GA on the paid Gemini API on November 18, 2026 (stable ID
  // `gemini-4-neon`; not on the free tier). Adapted from Carbon; Google places it
  // between Hydrogen and Carbon. `gemini-4` stays on Argon. See models-extra for limits
  // and pricing.
  GEMINI_4_NEON: {
    provider: "google",
    providerModelId: "gemini-4-neon",
    aliases: ["neon", "gemini-neon"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Gemini 4 Hydrogen - GA on the free and paid Gemini API tiers in November 2026
  // (stable ID `gemini-4-hydrogen`; default thinking high, native xhigh as Neon).
  // `gemini-4` stays on Argon, which Google recommends for most work. See models-extra
  // for limits and pricing.
  GEMINI_4_HYDROGEN: {
    provider: "google",
    providerModelId: "gemini-4-hydrogen",
    aliases: ["hydrogen", "gemini-hydrogen"],
    tokenizerOverride: "google/gemini-2.5-pro",
  },
  // Grok 4.7 - xAI's frontier coding and knowledge-work model, released September 21,
  // 2026. Supersedes Grok 4.6 at identical pricing and specs ($2/M in, $6/M out, 500K
  // context, native xhigh); Grok 4.6 remains usable as the custom model string
  // `xai:grok-4.6`. The Grok 4.7 Fast variant is Cursor/Grok Build-only (not on the
  // public xAI API), so it is intentionally not listed.
  GROK_47: {
    provider: "xai",
    providerModelId: "grok-4.7",
    aliases: ["grok", "grok-4.7"],
  },
  // DeepSeek V4 Pro is the flagship V4 tier (1.6T total / 49B active params, 1M context,
  // 384K max output). Bare `deepseek` alias points here per the convention that the
  // shortest alias tracks each provider's flagship model (mirrors `gemini` → Gemini Pro,
  // `grok` → Grok 4.7).
  DEEPSEEK_V4_PRO: {
    provider: "deepseek",
    providerModelId: "deepseek-v4-pro",
    aliases: ["deepseek", "deepseek-pro", "deepseek-v4", "deepseek-v4-pro"],
    // V4 ships a custom `encoding_dsv4` tokenizer that isn't published upstream yet;
    // reuse v3.1 (the latest available DeepSeek tokenizer in ai-tokenizer) for
    // approximate token counting until V4 weights land in the registry.
    tokenizerOverride: "deepseek/deepseek-v3.1",
  },
  // DeepSeek V4 Flash is the fast/economical V4 tier (284B total / 13B active params).
  // Same 1M context + 384K output as Pro; lower cost, smaller scale.
  DEEPSEEK_V4_FLASH: {
    provider: "deepseek",
    providerModelId: "deepseek-v4-flash",
    aliases: ["deepseek-flash", "deepseek-v4-flash"],
    tokenizerOverride: "deepseek/deepseek-v3.1",
  },
  // Kimi K3 - Moonshot AI's flagship open-weight multimodal reasoning model (released
  // July 16, 2026; 1M context, text+image input; $3/M in, $15/M out).
  // Bare `kimi` alias tracks Moonshot's flagship per the shortest-alias convention.
  KIMI_K3: {
    provider: "moonshotai",
    providerModelId: "kimi-k3",
    aliases: ["kimi", "k3", "kimi-k3"],
    // K3's tokenizer isn't published in ai-tokenizer yet; reuse Kimi K2 (the newest
    // Moonshot tokenizer available) for approximate counting.
    tokenizerOverride: "moonshotai/kimi-k2",
  },
  // Only the public Muse Wonder API model, not Muse Code's Wonder Full variant.
  MUSE_WONDER: {
    provider: "meta",
    providerModelId: "muse-wonder-1.0",
    aliases: ["muse", "wonder", "muse-wonder"],
  },
  GLM_53_FLASH: {
    provider: "zai",
    providerModelId: "glm-5.3-flash",
    aliases: ["glm", "glm-flash", "glm-5.3-flash"],
    // GLM 5.3 is not in ai-tokenizer yet; use the closest published GLM encoding.
    tokenizerOverride: "zai/glm-4.5",
  },
} as const satisfies Record<string, KnownModelDefinition>;

export type KnownModelKey = keyof typeof MODEL_DEFINITIONS;
const MODEL_DEFINITION_ENTRIES = Object.entries(MODEL_DEFINITIONS) as Array<
  [KnownModelKey, KnownModelDefinition]
>;

export const KNOWN_MODELS = Object.fromEntries(
  MODEL_DEFINITION_ENTRIES.map(([key, definition]) => toKnownModelEntry(key, definition))
);
function toKnownModelEntry<K extends KnownModelKey>(
  key: K,
  definition: KnownModelDefinition
): [K, KnownModel] {
  return [
    key,
    {
      ...definition,
      id: `${definition.provider}:${definition.providerModelId}`,
    },
  ];
}

export function getKnownModel(key: KnownModelKey): KnownModel {
  return KNOWN_MODELS[key];
}

// ------------------------------------------------------------------------------------
// Derived collections
// ------------------------------------------------------------------------------------

/**
 * The default known model key.
 *
 * Keep this local (non-exported) to avoid confusion with storage keys.
 */
const DEFAULT_KNOWN_MODEL_KEY: KnownModelKey = "OPUS";

export const DEFAULT_MODEL = KNOWN_MODELS[DEFAULT_KNOWN_MODEL_KEY].id;

export const DEFAULT_WARM_MODELS = Object.values(KNOWN_MODELS)
  .filter((model) => model.warm)
  .map((model) => model.id);

export const MODEL_ABBREVIATIONS: Record<string, string> = Object.fromEntries(
  Object.values(KNOWN_MODELS)
    .flatMap((model) => (model.aliases ?? []).map((alias) => [alias, model.id] as const))
    .sort(([a], [b]) => a.localeCompare(b))
);

// Retired first-class models stay documented as custom model strings (see the
// FABLE/OPUS comments); keep their approximate-tokenizer overrides so exact-id
// lookup does not fall back to the generic per-provider tokenizer.
const LEGACY_TOKENIZER_MODEL_OVERRIDES: Record<string, string> = {
  "anthropic:claude-fable-5-1": "anthropic/claude-opus-4.5",
  "anthropic:claude-fable-5": "anthropic/claude-opus-4.5",
  "anthropic:claude-mythos-5-1": "anthropic/claude-opus-4.5",
  "anthropic:claude-mythos-5": "anthropic/claude-opus-4.5",
  "anthropic:claude-opus-5": "anthropic/claude-opus-4.5",
  "anthropic:claude-sonnet-5": "anthropic/claude-sonnet-4.5",
  "anthropic:claude-haiku-4-5": "anthropic/claude-3.5-haiku",
  "anthropic:claude-opus-4-8": "anthropic/claude-opus-4.5",
  "openai:gpt-6.2-astra": "openai/gpt-5",
  "openai:gpt-6.1-sol": "openai/gpt-5",
  "openai:gpt-6-astra": "openai/gpt-5",
  "openai:daybreak-blue-latest": "openai/gpt-5",
  "openai:daybreak-red-latest": "openai/gpt-5",
};

/**
 * Ids of retired first-class models. The model catalogue keeps offering them so users can
 * still find a model a newer built-in replaced, even when only models-extra describes it
 * (Fable 5.1 and Mythos 5.1 are not in LiteLLM's models.json).
 */
export const RETIRED_KNOWN_MODEL_IDS: readonly string[] = Object.keys(
  LEGACY_TOKENIZER_MODEL_OVERRIDES
);

export const TOKENIZER_MODEL_OVERRIDES: Record<string, string> = {
  ...LEGACY_TOKENIZER_MODEL_OVERRIDES,
  // Spread current models last so a returning id always wins over its legacy entry.
  ...Object.fromEntries(
    Object.values(KNOWN_MODELS)
      .filter((model) => Boolean(model.tokenizerOverride))
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      .map((model) => [model.id, model.tokenizerOverride!])
  ),
};

/** Tooltip-friendly abbreviation examples: show representative shortcuts */
export const MODEL_ABBREVIATION_EXAMPLES = (["opus", "sonnet"] as const).map((abbrev) => ({
  abbrev,
  displayName: formatModelDisplayName(MODEL_ABBREVIATIONS[abbrev]?.split(":")[1] ?? abbrev),
}));
